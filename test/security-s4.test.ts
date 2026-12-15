import { beforeEach, describe, expect, it } from "vitest";
import { firstRunCode } from "./helpers";
import { SELF, env } from "cloudflare:test";
import { ADMIN_HEADER } from "../src/http";
import { adminPasswordState, verifySessionDetailed } from "../src/auth";
import { ADMIN_SETTING_KEYS, scope, writeAdminSettings } from "../src/data";
import { buildTotpUri, generateTotpCode, generateTotpSecret, verifyTotpCode } from "../src/totp";
import { setupTestDb } from "./helpers";

const PASSWORD = "correct-horse-battery-staple-42";

function extractCookie(res: Response): string {
  const raw = res.headers.get("set-cookie") ?? "";
  return raw.split(";")[0] ?? "";
}

async function loginAsAdmin(opts: {
  password?: string;
  totp_code?: string;
  recovery_code?: string;
  ip?: string;
  ua?: string;
} = {}): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.ip) headers["cf-connecting-ip"] = opts.ip;
  if (opts.ua) headers["user-agent"] = opts.ua;
  return SELF.fetch("https://example.com/api/admin/login", {
    method: "POST",
    headers,
    body: JSON.stringify({
      password: opts.password ?? PASSWORD,
      ...(opts.totp_code ? { totp_code: opts.totp_code } : {}),
      ...(opts.recovery_code ? { recovery_code: opts.recovery_code } : {}),
    }),
  });
}

async function bootstrapAdmin(ip = "198.51.100.10"): Promise<string> {
  const first = await loginAsAdmin({ password: await firstRunCode(), ip });
  expect(first.status).toBe(200);
  const cookie = extractCookie(first);
  const changed = await SELF.fetch("https://example.com/api/admin/password", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      [ADMIN_HEADER]: "1",
      "cf-connecting-ip": ip,
    },
    body: JSON.stringify({ current_password: await firstRunCode(), new_password: PASSWORD }),
  });
  expect(changed.status).toBe(200);
  return extractCookie(changed);
}

describe("S4: Admin hardening (TOTP, lockout, sign-in alerts, session timeouts, logout-all, security headers)", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM settings WHERE substr(key, 1, 6) = 'admin_'"),
      env.DB.prepare("DELETE FROM admin_recovery_codes"),
      env.DB.prepare("DELETE FROM admin_sessions"),
      env.DB.prepare("DELETE FROM admin_login_attempts"),
      env.DB.prepare("DELETE FROM mail_outbox"),
      env.DB.prepare("DELETE FROM rate_limits"),
    ]);
  });

  it("sets HttpOnly, Secure, SameSite=Strict cookie, enforces CSRF header, and revokes on /logout", async () => {
    const first = await loginAsAdmin({ password: await firstRunCode(), ip: "198.51.100.1" });
    expect(first.status).toBe(200);
    const setCookie = first.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Strict");

    const cookie = extractCookie(first);
    const changed = await SELF.fetch("https://example.com/api/admin/password", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ current_password: await firstRunCode(), new_password: PASSWORD }),
    });
    const sessionCookie = extractCookie(changed);

    // Missing CSRF header on write -> 403
    const noCsrf = await SELF.fetch("https://example.com/api/admin/security/admin", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: sessionCookie },
      body: JSON.stringify({ alert_on_signin: false }),
    });
    expect(noCsrf.status).toBe(403);
    expect(await noCsrf.json()).toEqual({ ok: false, error: "missing_admin_header" });

    // Cookie-authenticated logout also requires the CSRF header
    const logoutNoCsrf = await SELF.fetch("https://example.com/api/admin/logout", {
      method: "POST",
      headers: { cookie: sessionCookie },
    });
    expect(logoutNoCsrf.status).toBe(403);
    expect(await logoutNoCsrf.json()).toEqual({ ok: false, error: "missing_admin_header" });

    // Logout with CSRF header revokes the session row in D1
    const logoutRes = await SELF.fetch("https://example.com/api/admin/logout", {
      method: "POST",
      headers: { cookie: sessionCookie, "x-bydel-admin": "1" },
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("set-cookie")).toContain("SameSite=Strict");
    expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");

    // Reusing the logged-out cookie is rejected
    const afterLogout = await SELF.fetch("https://example.com/api/admin/instance", {
      headers: { cookie: sessionCookie },
    });
    expect(afterLogout.status).toBe(401);
  });

  it("locks out an IP after 5 failed login attempts without storing raw IPs and clears on success", async () => {
    await bootstrapAdmin("198.51.100.20");
    const attackerIp = "203.0.113.55";
    const goodIp = "203.0.113.56";

    for (let i = 0; i < 4; i++) {
      const r = await loginAsAdmin({ password: "wrong-password-123", ip: attackerIp });
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ ok: false, error: "invalid_password" });
    }

    // 5th failure triggers lockout
    const fifth = await loginAsAdmin({ password: "wrong-password-123", ip: attackerIp });
    expect(fifth.status).toBe(429);
    const fifthBody = (await fifth.json()) as { ok: boolean; error: string; retry_after: number };
    expect(fifthBody.error).toBe("account_locked");
    expect(fifthBody.retry_after).toBeGreaterThan(0);
    expect(Number(fifth.headers.get("retry-after"))).toBeGreaterThan(0);

    // Even the correct password from the locked IP is rejected while locked
    const blockedGood = await loginAsAdmin({ password: PASSWORD, ip: attackerIp });
    expect(blockedGood.status).toBe(429);

    // A different IP is unaffected
    const otherIpRes = await loginAsAdmin({ password: PASSWORD, ip: goodIp });
    expect(otherIpRes.status).toBe(200);

    // Verify no raw IP is stored in admin_login_attempts
    const rows = await env.DB.prepare("SELECT key FROM admin_login_attempts").all<{ key: string }>();
    const keys = (rows.results ?? []).map((r) => r.key).join(",");
    expect(keys).not.toContain(attackerIp);
    expect(keys).not.toContain(goodIp);
  });

  it("enrolls TOTP (encrypted at rest), enforces TOTP + replay guard + single-use recovery codes, and disables cleanly", async () => {
    // Unit check for RFC 6238 helpers
    const testSecret = generateTotpSecret();
    const uri = buildTotpUri(testSecret, "Bydel", "admin");
    expect(uri).toContain("otpauth://totp/");
    expect(uri).toContain(`secret=${testSecret}`);
    const t0 = 1_700_000_000;
    const c0 = await generateTotpCode(testSecret, t0);
    expect(c0).toMatch(/^\d{6}$/);
    const v1 = await verifyTotpCode(testSecret, c0, { nowSec: t0 });
    expect(v1.valid).toBe(true);
    // Replay on same step rejected
    const vReplay = await verifyTotpCode(testSecret, c0, { nowSec: t0, lastAcceptedStep: v1.step });
    expect(vReplay.valid).toBe(false);

    const cookie = await bootstrapAdmin("198.51.100.30");

    // Setup TOTP
    const setupRes = await SELF.fetch("https://example.com/api/admin/security/totp/setup", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ current_password: PASSWORD }),
    });
    expect(setupRes.status).toBe(200);
    const setupBody = (await setupRes.json()) as { secret: string; otpauth_url: string };
    expect(setupBody.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(setupBody.otpauth_url).toContain(setupBody.secret);

    // Stored encrypted at rest (not plaintext) and never leaked by /settings or /security/totp
    const storedRow = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
      .bind(ADMIN_SETTING_KEYS.totpPendingEnc)
      .first<{ value: string }>();
    expect(storedRow?.value.startsWith("v1:")).toBe(true);
    expect(storedRow?.value).not.toContain(setupBody.secret);

    const legacySettings = await SELF.fetch("https://example.com/api/admin/settings", {
      headers: { cookie },
    });
    expect(await legacySettings.text()).not.toContain(setupBody.secret);

    // Enable with bad code -> 400
    const badEnable = await SELF.fetch("https://example.com/api/admin/security/totp/enable", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ code: "000000", current_password: PASSWORD }),
    });
    expect(badEnable.status).toBe(400);

    // Enable with valid code
    const liveCode = await generateTotpCode(setupBody.secret);
    const enableRes = await SELF.fetch("https://example.com/api/admin/security/totp/enable", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ code: liveCode, current_password: PASSWORD }),
    });
    expect(enableRes.status).toBe(200);
    const enableBody = (await enableRes.json()) as { enabled: boolean; recovery_codes: string[] };
    expect(enableBody.enabled).toBe(true);
    expect(enableBody.recovery_codes).toHaveLength(8);

    // Login with password only -> 401 totp_required
    const needTotp = await loginAsAdmin({ ip: "198.51.100.31" });
    expect(needTotp.status).toBe(401);
    expect(await needTotp.json()).toEqual({ ok: false, error: "totp_required", totp_required: true });

    // Replaying the same TOTP code used during enable is rejected with generic invalid_credentials
    const replayLogin = await loginAsAdmin({ totp_code: liveCode, ip: "198.51.100.31" });
    expect(replayLogin.status).toBe(401);
    expect(await replayLogin.json()).toEqual({ ok: false, error: "invalid_credentials" });

    // Login with a single-use recovery code succeeds
    const rc0 = enableBody.recovery_codes[0]!;
    const rcLogin = await loginAsAdmin({ recovery_code: rc0, ip: "198.51.100.32" });
    expect(rcLogin.status).toBe(200);

    // Reusing the same recovery code fails with generic invalid_credentials
    const rcReuse = await loginAsAdmin({ recovery_code: rc0, ip: "198.51.100.33" });
    expect(rcReuse.status).toBe(401);
    expect(await rcReuse.json()).toEqual({ ok: false, error: "invalid_credentials" });

    // Remaining recovery codes decremented to 7
    const totpStatus = (await (
      await SELF.fetch("https://example.com/api/admin/security/totp", { headers: { cookie } })
    ).json()) as { enabled: boolean; recovery_codes_remaining: number };
    expect(totpStatus.enabled).toBe(true);
    expect(totpStatus.recovery_codes_remaining).toBe(7);

    // Login with valid TOTP code succeeds when step advances (simulate prior step)
    await writeAdminSettings(env, [[ADMIN_SETTING_KEYS.totpLastStep, "0"]]);
    const validTotpLogin = await loginAsAdmin({ totp_code: liveCode, ip: "198.51.100.34" });
    expect(validTotpLogin.status).toBe(200);

    // Disable TOTP requires password + valid recovery or TOTP code
    const rc1 = enableBody.recovery_codes[1]!;
    const disableRes = await SELF.fetch("https://example.com/api/admin/security/totp/disable", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ password: PASSWORD, recovery_code: rc1 }),
    });
    expect(disableRes.status).toBe(200);

    // Password-only login works again
    const plainLogin = await loginAsAdmin({ ip: "198.51.100.35" });
    expect(plainLogin.status).toBe(200);
  });

  it("enforces idle and absolute session timeouts", async () => {
    const cookie = await bootstrapAdmin("198.51.100.40");
    const token = cookie.replace(/^bydel_admin=/, "");

    // Configure 300s idle and 900s absolute timeout
    const upd = await SELF.fetch("https://example.com/api/admin/security/admin", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ session_idle_sec: 300, session_absolute_sec: 900, current_password: PASSWORD }),
    });
    expect(upd.status).toBe(200);

    // Reject out-of-range values
    const bad = await SELF.fetch("https://example.com/api/admin/security/admin", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ session_idle_sec: 10, current_password: PASSWORD }),
    });
    expect(bad.status).toBe(400);

    // Issue a fresh session under the 900s absolute timeout
    const loginRes = await loginAsAdmin({ ip: "198.51.100.41" });
    const freshToken = extractCookie(loginRes).replace(/^bydel_admin=/, "");
    const state = await adminPasswordState(env);
    const nowSec = Math.floor(Date.now() / 1000);

    // Valid within idle window
    const okCheck = await verifySessionDetailed(env, freshToken, state.generation, {
      nowSec: nowSec + 100,
      touch: false,
    });
    expect(okCheck.valid).toBe(true);

    // Idle timeout fires after 301s of inactivity
    const idleCheck = await verifySessionDetailed(env, token, state.generation, {
      nowSec: nowSec + 305,
      touch: false,
    });
    expect(idleCheck.valid).toBe(false);
    expect(idleCheck.reason).toBe("expired_idle");

    // Absolute timeout fires after 901s even if recently active
    const absCheck = await verifySessionDetailed(env, freshToken, state.generation, {
      nowSec: nowSec + 905,
      touch: false,
    });
    expect(absCheck.valid).toBe(false);
    expect(absCheck.reason).toBe("expired_absolute");
  });

  it("lists sessions, revokes individual sessions, and supports 'log out everywhere'", async () => {
    const cookieA = await bootstrapAdmin("198.51.100.50");
    const loginB = await loginAsAdmin({ ip: "198.51.100.51", ua: "BrowserB/1.0" });
    const cookieB = extractCookie(loginB);
    const loginC = await loginAsAdmin({ ip: "198.51.100.52", ua: "BrowserC/1.0" });
    const cookieC = extractCookie(loginC);

    const listRes = await SELF.fetch("https://example.com/api/admin/sessions", {
      headers: { cookie: cookieA },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      sessions: { jti: string; user_agent: string; current: boolean; ip_hash?: string }[];
    };
    expect(listBody.sessions.length).toBe(3);
    expect(listBody.sessions.every((s) => s.ip_hash === undefined)).toBe(true);
    expect(listBody.sessions.filter((s) => s.current)).toHaveLength(1);

    // Revoke session B individually
    const sessB = listBody.sessions.find((s) => s.user_agent === "BrowserB/1.0")!;
    const delB = await SELF.fetch(`https://example.com/api/admin/sessions/${sessB.jti}`, {
      method: "DELETE",
      headers: { cookie: cookieA, [ADMIN_HEADER]: "1" },
    });
    expect(delB.status).toBe(200);
    expect((await SELF.fetch("https://example.com/api/admin/instance", { headers: { cookie: cookieB } })).status).toBe(
      401,
    );
    expect((await SELF.fetch("https://example.com/api/admin/instance", { headers: { cookie: cookieC } })).status).toBe(
      200,
    );

    // Log out everywhere with keep_current: true
    const revokeAllKeep = await SELF.fetch("https://example.com/api/admin/sessions/revoke-all", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieA, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ keep_current: true }),
    });
    expect(revokeAllKeep.status).toBe(200);
    const newCookieA = extractCookie(revokeAllKeep);
    // Old cookies A and C are both dead; newCookieA works
    expect((await SELF.fetch("https://example.com/api/admin/instance", { headers: { cookie: cookieA } })).status).toBe(
      401,
    );
    expect((await SELF.fetch("https://example.com/api/admin/instance", { headers: { cookie: cookieC } })).status).toBe(
      401,
    );
    expect(
      (await SELF.fetch("https://example.com/api/admin/instance", { headers: { cookie: newCookieA } })).status,
    ).toBe(200);

    // Log out everywhere without keep_current kills even the caller
    const logoutAll = await SELF.fetch("https://example.com/api/admin/logout-all", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: newCookieA, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({}),
    });
    expect(logoutAll.status).toBe(200);
    expect(
      (await SELF.fetch("https://example.com/api/admin/instance", { headers: { cookie: newCookieA } })).status,
    ).toBe(401);
  });

  it("sends a sign-in alert email when alert_email is configured and respects alert_on_signin", async () => {
    const cookie = await bootstrapAdmin("198.51.100.60");
    const setAlert = await SELF.fetch("https://example.com/api/admin/security/admin", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ alert_email: "operator@example.com", alert_on_signin: true, current_password: PASSWORD }),
    });
    expect(setAlert.status).toBe(200);

    const loginRes = await loginAsAdmin({ ip: "198.51.100.61", ua: "OperatorBrowser/2.0" });
    expect(loginRes.status).toBe(200);

    const outbox = await scope(env, "default").listOutbox(10);
    const alert = outbox.find((m) => m.to_address === "operator@example.com" && m.subject.includes("New admin sign-in"));
    expect(alert).toBeDefined();
    const fullAlert = await scope(env, "default").getOutboxItem(alert!.id);
    expect(fullAlert?.text).toContain("OperatorBrowser/2.0");
    expect(fullAlert?.text).not.toContain("198.51.100.61");

    // Disable alerts and verify no second sign-in email is sent
    const offRes = await SELF.fetch("https://example.com/api/admin/security/admin", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ alert_on_signin: false, current_password: PASSWORD }),
    });
    expect(offRes.status).toBe(200);
    await loginAsAdmin({ ip: "198.51.100.62", ua: "QuietBrowser/1.0" });
    const outboxAfter = await scope(env, "default").listOutbox(10);
    expect(
      outboxAfter.filter((m) => m.to_address === "operator@example.com" && m.subject.includes("New admin sign-in")),
    ).toHaveLength(1);
  });

  it("attaches strict CSP and security headers on every /admin/ response, preview frame, hosted public pages, and API responses", async () => {
    for (const adminPath of ["/admin", "/admin/", "/admin/admin.js", "/admin/admin.css"]) {
      const adminRes = await SELF.fetch(`https://example.com${adminPath}`);
      expect(adminRes.status, adminPath).toBe(200);
      const adminCsp = adminRes.headers.get("content-security-policy") ?? "";
      expect(adminCsp, adminPath).toContain("default-src 'self'");
      expect(adminCsp, adminPath).toContain("style-src 'self'");
      expect(adminCsp, adminPath).toContain("frame-ancestors 'none'");
      expect(adminCsp, adminPath).not.toContain("unsafe-inline");
      expect(adminRes.headers.get("x-content-type-options"), adminPath).toBe("nosniff");
      expect(adminRes.headers.get("referrer-policy"), adminPath).toBe("strict-origin-when-cross-origin");
      expect(adminRes.headers.get("x-frame-options"), adminPath).toBe("DENY");
      expect(adminRes.headers.get("x-robots-tag"), adminPath).toBe("noindex, nofollow");
      expect(adminRes.headers.get("cache-control"), adminPath).toBe("no-store");
    }

    const previewRes = await SELF.fetch("https://example.com/admin/preview-frame.html");
    expect(previewRes.status).toBe(200);
    const previewCsp = previewRes.headers.get("content-security-policy") ?? "";
    expect(previewCsp).toContain("script-src 'none'");
    expect(previewCsp).toContain("style-src 'unsafe-inline'");
    expect(previewCsp).toContain("frame-ancestors 'self'");
    expect(previewRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(previewRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(previewRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(previewRes.headers.get("cache-control")).toBe("no-store");

    const pubRes = await SELF.fetch("https://example.com/subscribe");
    expect(pubRes.status).toBe(200);
    const pubCsp = pubRes.headers.get("content-security-policy") ?? "";
    expect(pubCsp).toContain("frame-ancestors 'none'");
    expect(pubRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pubRes.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(pubRes.headers.get("x-frame-options")).toBe("DENY");

    const apiRes = await SELF.fetch("https://example.com/health");
    expect(apiRes.status).toBe(200);
    expect(apiRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(apiRes.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(apiRes.headers.get("x-frame-options")).toBe("DENY");
    expect(apiRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });
});
