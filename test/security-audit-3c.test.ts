import { env, SELF } from "cloudflare:test";
import { firstRunCode } from "./helpers";
import { beforeEach, describe, expect, it } from "vitest";
import { ADMIN_HEADER } from "../src/http";
import { ADMIN_SETTING_KEYS, scope, writeAdminSettings } from "../src/data";
import { generateTotpCode } from "../src/totp";
import { seedClashProjects, setupTestDb } from "./helpers";

const PASS = "Round3c-Strong-Pass-1!";

function extractCookie(res: Response): string {
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function loginAndSetPassword(newPassword = PASS, ip = "203.0.113.10"): Promise<string> {
  const loginRes = await SELF.fetch("https://example.com/api/admin/login", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ password: await firstRunCode() }),
  });
  expect(loginRes.status).toBe(200);
  const defaultCookie = extractCookie(loginRes);

  const pwRes = await SELF.fetch("https://example.com/api/admin/password", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [ADMIN_HEADER]: "1",
      "cf-connecting-ip": ip,
      cookie: defaultCookie,
    },
    body: JSON.stringify({ current_password: await firstRunCode(), new_password: newPassword }),
  });
  expect(pwRes.status).toBe(200);
  return extractCookie(pwRes);
}

async function mintToken(
  cookie: string,
  opts: { label: string; scope: "read" | "draft" | "admin"; project_id?: string },
): Promise<string> {
  const res = await SELF.fetch("https://example.com/api/admin/tokens", {
    method: "POST",
    headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", cookie },
    body: JSON.stringify(opts),
  });
  expect(res.status).toBe(201);
  const data = (await res.json()) as { token: string };
  return data.token;
}

async function enableTotp(
  cookie: string,
  ip = "203.0.113.20",
): Promise<{ secret: string; recoveryCodes: string[] }> {
  const setupRes = await SELF.fetch("https://example.com/api/admin/security/totp/setup", {
    method: "POST",
    headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", "cf-connecting-ip": ip, cookie },
    body: JSON.stringify({ current_password: PASS }),
  });
  expect(setupRes.status).toBe(200);
  const { secret } = (await setupRes.json()) as { secret: string };
  const code = await generateTotpCode(secret);
  const enableRes = await SELF.fetch("https://example.com/api/admin/security/totp/enable", {
    method: "POST",
    headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", "cf-connecting-ip": ip, cookie },
    body: JSON.stringify({ code, current_password: PASS }),
  });
  expect(enableRes.status).toBe(200);
  const body = (await enableRes.json()) as { recovery_codes: string[] };
  return { secret, recoveryCodes: body.recovery_codes };
}

describe("Security Audit Round 3c regression tests (F1, F3, F4, project hosts)", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM settings WHERE key LIKE 'admin_%'"),
      env.DB.prepare("DELETE FROM admin_recovery_codes"),
      env.DB.prepare("DELETE FROM admin_sessions"),
      env.DB.prepare("DELETE FROM admin_login_attempts"),
      env.DB.prepare("DELETE FROM admin_tokens"),
      env.DB.prepare("DELETE FROM rate_limits"),
      env.DB.prepare("DELETE FROM mail_outbox"),
      env.DB.prepare("DELETE FROM config_history"),
    ]);
  });

  it("F1: requires browser session (403 session_required) on TOTP, /security/admin writes, session revoke and /logout-all, while keeping /tokens accessible to admin tokens", async () => {
    const cookie = await loginAndSetPassword();
    const adminToken = await mintToken(cookie, { label: "cli-admin", scope: "admin" });
    const bearer = { "content-type": "application/json", authorization: `Bearer ${adminToken}` };

    const sessRes = await SELF.fetch("https://example.com/api/admin/sessions", { headers: { cookie } });
    const { sessions } = (await sessRes.json()) as { sessions: { jti: string }[] };
    const jti = sessions[0]!.jti;

    const blocked: [string, string, unknown][] = [
      ["POST", "/api/admin/security/totp/setup", { current_password: PASS }],
      ["POST", "/api/admin/security/totp/enable", { current_password: PASS, code: "123456" }],
      ["POST", "/api/admin/security/totp/disable", { password: PASS, code: "123456" }],
      ["PUT", "/api/admin/security/admin", { current_password: PASS, alert_on_signin: false }],
      ["PATCH", "/api/admin/security/admin", { current_password: PASS, session_idle_sec: 3600 }],
      ["DELETE", `/api/admin/sessions/${jti}`, undefined],
      ["POST", "/api/admin/sessions/revoke-all", { keep_current: false }],
      ["POST", "/api/admin/logout-all", {}],
    ];

    for (const [method, path, body] of blocked) {
      const res = await SELF.fetch(`https://example.com${path}`, {
        method,
        headers: bearer,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json(), `${method} ${path}`).toEqual({ ok: false, error: "session_required" });
    }

    // /tokens remains token-accessible for documented CLI workflows (`bydel tokens list/create/revoke`)
    const listTok = await SELF.fetch("https://example.com/api/admin/tokens", { headers: bearer });
    expect(listTok.status).toBe(200);
  });

  it("F1: requires current_password (with lockout), TOTP/recovery for alert changes when 2FA is on, and writes config_history + alert emails without secrets", async () => {
    const cookie = await loginAndSetPassword();

    // Missing or wrong current_password on /security/totp/setup and /security/admin
    const noPwSetup = await SELF.fetch("https://example.com/api/admin/security/totp/setup", {
      method: "POST",
      headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", "cf-connecting-ip": "203.0.113.40", cookie },
      body: JSON.stringify({}),
    });
    expect(noPwSetup.status).toBe(400);
    expect(((await noPwSetup.json()) as { error: string }).error).toBe("password_required");

    const badPwAdmin = await SELF.fetch("https://example.com/api/admin/security/admin", {
      method: "PUT",
      headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", "cf-connecting-ip": "203.0.113.41", cookie },
      body: JSON.stringify({ current_password: "wrong-password", session_idle_sec: 3600 }),
    });
    expect(badPwAdmin.status).toBe(401);
    expect(((await badPwAdmin.json()) as { error: string }).error).toBe("invalid_password");

    // Lockout after 5 wrong passwords on /security/admin
    let lockedRes: Response | null = null;
    for (let i = 0; i < 6; i++) {
      const r = await SELF.fetch("https://example.com/api/admin/security/admin", {
        method: "PUT",
        headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", "cf-connecting-ip": "203.0.113.42", cookie },
        body: JSON.stringify({ current_password: "wrong-password", session_idle_sec: 3600 }),
      });
      if (r.status === 429) {
        lockedRes = r;
        break;
      }
    }
    expect(lockedRes?.status).toBe(429);
    expect(((await lockedRes!.json()) as { error: string }).error).toBe("account_locked");

    // Configure alert email with valid current_password
    const setAlert = await SELF.fetch("https://example.com/api/admin/security/admin", {
      method: "PUT",
      headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", "cf-connecting-ip": "203.0.113.43", cookie },
      body: JSON.stringify({ current_password: PASS, alert_email: "sec@example.com", alert_on_signin: true }),
    });
    expect(setAlert.status).toBe(200);

    // Enable TOTP -> writes config_history and sends alert email without leaking secret/recovery codes
    const { secret, recoveryCodes } = await enableTotp(cookie, "203.0.113.44");

    // With TOTP enabled, turning alerts off or changing alert_email requires a TOTP or recovery code
    const offNoCode = await SELF.fetch("https://example.com/api/admin/security/admin", {
      method: "PUT",
      headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", "cf-connecting-ip": "203.0.113.45", cookie },
      body: JSON.stringify({ current_password: PASS, alert_on_signin: false }),
    });
    expect(offNoCode.status).toBe(400);
    expect(((await offNoCode.json()) as { error: string }).error).toBe("totp_required");

    const changeEmailNoCode = await SELF.fetch("https://example.com/api/admin/security/admin", {
      method: "PUT",
      headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", "cf-connecting-ip": "203.0.113.45", cookie },
      body: JSON.stringify({ current_password: PASS, alert_email: "other@example.com" }),
    });
    expect(changeEmailNoCode.status).toBe(400);
    expect(((await changeEmailNoCode.json()) as { error: string }).error).toBe("totp_required");

    // Changing only timeouts still works with current_password
    const timeoutOk = await SELF.fetch("https://example.com/api/admin/security/admin", {
      method: "PUT",
      headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", "cf-connecting-ip": "203.0.113.45", cookie },
      body: JSON.stringify({ current_password: PASS, session_idle_sec: 1800 }),
    });
    expect(timeoutOk.status).toBe(200);

    // Turning alerts off with a valid recovery code succeeds and alerts sec@example.com
    const offWithCode = await SELF.fetch("https://example.com/api/admin/security/admin", {
      method: "PUT",
      headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", "cf-connecting-ip": "203.0.113.45", cookie },
      body: JSON.stringify({ current_password: PASS, alert_on_signin: false, recovery_code: recoveryCodes[0] }),
    });
    expect(offWithCode.status).toBe(200);

    // Disable TOTP -> writes config_history and sends alert email
    const disRes = await SELF.fetch("https://example.com/api/admin/security/totp/disable", {
      method: "POST",
      headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", "cf-connecting-ip": "203.0.113.46", cookie },
      body: JSON.stringify({ password: PASS, recovery_code: recoveryCodes[1] }),
    });
    expect(disRes.status).toBe(200);

    // Verify config_history entries for TOTP enable and disable
    const { results: histRows } = await env.DB.prepare(
      "SELECT entity, entity_id, before_json, after_json FROM config_history WHERE entity = 'admin_security' AND entity_id = 'totp' ORDER BY id ASC",
    ).all<{ entity: string; entity_id: string; before_json: string; after_json: string }>();
    expect(histRows).toHaveLength(2);
    expect(JSON.parse(histRows![0]!.after_json)).toMatchObject({ totp_enabled: true });
    expect(JSON.parse(histRows![1]!.after_json)).toMatchObject({ totp_enabled: false });
    const histDump = JSON.stringify(histRows);
    expect(histDump).not.toContain(secret);
    expect(histDump).not.toContain(recoveryCodes[0]!);

    // Verify alert emails were sent for TOTP enable, timeout/alert changes, and TOTP disable, with no secrets
    const outbox = await scope(env, "default").listOutbox(20);
    const subjects = outbox.map((m) => m.subject);
    expect(subjects.some((s) => s.includes("Two-factor sign-in enabled"))).toBe(true);
    expect(subjects.some((s) => s.includes("Two-factor sign-in disabled"))).toBe(true);
    expect(subjects.some((s) => s.includes("Admin security settings changed"))).toBe(true);
    for (const msg of outbox) {
      const full = await scope(env, "default").getOutboxItem(msg.id);
      expect(full?.text ?? "").not.toContain(secret);
      expect(full?.text ?? "").not.toContain(recoveryCodes[0]!);
    }
  });

  it("F3: login with TOTP enabled never reveals password validity before or with a code, and counts failures toward lockout", async () => {
    const cookie = await loginAndSetPassword();
    const { secret, recoveryCodes } = await enableTotp(cookie, "203.0.113.50");
    // Allow current step for login verification
    await writeAdminSettings(env, [[ADMIN_SETTING_KEYS.totpLastStep, "0"]]);
    const validTotp = await generateTotpCode(secret);

    // 1. Without code: WRONG password and RIGHT password return identical totp_required
    const wrongNoCode = await SELF.fetch("https://example.com/api/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.51" },
      body: JSON.stringify({ password: "completely-wrong-password" }),
    });
    const rightNoCode = await SELF.fetch("https://example.com/api/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.52" },
      body: JSON.stringify({ password: PASS }),
    });
    expect(wrongNoCode.status).toBe(401);
    expect(rightNoCode.status).toBe(401);
    expect(await wrongNoCode.json()).toEqual({ ok: false, error: "totp_required", totp_required: true });
    expect(await rightNoCode.json()).toEqual({ ok: false, error: "totp_required", totp_required: true });

    // 2. With code: wrong password + valid code -> invalid_credentials (and does NOT burn the valid code!)
    const wrongPwValidCode = await SELF.fetch("https://example.com/api/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.53" },
      body: JSON.stringify({ password: "wrong-password", totp_code: validTotp }),
    });
    expect(wrongPwValidCode.status).toBe(401);
    expect(await wrongPwValidCode.json()).toEqual({ ok: false, error: "invalid_credentials" });

    // 3. With code: right password + wrong TOTP -> identical invalid_credentials
    const rightPwWrongCode = await SELF.fetch("https://example.com/api/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.54" },
      body: JSON.stringify({ password: PASS, totp_code: "000000" }),
    });
    expect(rightPwWrongCode.status).toBe(401);
    expect(await rightPwWrongCode.json()).toEqual({ ok: false, error: "invalid_credentials" });

    // 4. With recovery code: right password + wrong recovery code -> identical invalid_credentials
    const rightPwWrongRecovery = await SELF.fetch("https://example.com/api/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.55" },
      body: JSON.stringify({ password: PASS, recovery_code: "AAAAA-BBBBB" }),
    });
    expect(rightPwWrongRecovery.status).toBe(401);
    expect(await rightPwWrongRecovery.json()).toEqual({ ok: false, error: "invalid_credentials" });

    // 5. The valid TOTP code from step 2 was not consumed by the wrong-password attempt
    const goodLogin = await SELF.fetch("https://example.com/api/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.56" },
      body: JSON.stringify({ password: PASS, totp_code: validTotp }),
    });
    expect(goodLogin.status).toBe(200);

    // 6. Repeated wrong password/code combinations trigger lockout
    let locked: Response | null = null;
    for (let i = 0; i < 6; i++) {
      const r = await SELF.fetch("https://example.com/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.57" },
        body: JSON.stringify({ password: "wrong", recovery_code: recoveryCodes[0] }),
      });
      if (r.status === 429) {
        locked = r;
        break;
      }
    }
    expect(locked?.status).toBe(429);
    expect(((await locked!.json()) as { error: string }).error).toBe("account_locked");
  });

  it("F4: concurrent login and totp/disable with the same TOTP step or recovery code succeed at most once", async () => {
    const cookie = await loginAndSetPassword();
    const { secret, recoveryCodes } = await enableTotp(cookie, "203.0.113.60");

    // 1. Two simultaneous login requests with the same TOTP code -> exactly one 200, one 401
    await writeAdminSettings(env, [[ADMIN_SETTING_KEYS.totpLastStep, "0"]]);
    const liveTotp = await generateTotpCode(secret);
    const [totpA, totpB] = await Promise.all([
      SELF.fetch("https://example.com/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.61" },
        body: JSON.stringify({ password: PASS, totp_code: liveTotp }),
      }),
      SELF.fetch("https://example.com/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.62" },
        body: JSON.stringify({ password: PASS, totp_code: liveTotp }),
      }),
    ]);
    expect([totpA.status, totpB.status].sort()).toEqual([200, 401]);

    // 2. Two simultaneous login requests with the same recovery code -> exactly one 200, one 401
    const rc0 = recoveryCodes[0]!;
    const [rcA, rcB] = await Promise.all([
      SELF.fetch("https://example.com/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.63" },
        body: JSON.stringify({ password: PASS, recovery_code: rc0 }),
      }),
      SELF.fetch("https://example.com/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.64" },
        body: JSON.stringify({ password: PASS, recovery_code: rc0 }),
      }),
    ]);
    expect([rcA.status, rcB.status].sort()).toEqual([200, 401]);

    // 3. Two simultaneous totp/disable requests with the same recovery code -> exactly one 200, one rejected (401 or 409)
    const rc1 = recoveryCodes[1]!;
    const [disA, disB] = await Promise.all([
      SELF.fetch("https://example.com/api/admin/security/totp/disable", {
        method: "POST",
        headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", "cf-connecting-ip": "203.0.113.65", cookie },
        body: JSON.stringify({ password: PASS, recovery_code: rc1 }),
      }),
      SELF.fetch("https://example.com/api/admin/security/totp/disable", {
        method: "POST",
        headers: { "content-type": "application/json", [ADMIN_HEADER]: "1", "cf-connecting-ip": "203.0.113.66", cookie },
        body: JSON.stringify({ password: PASS, recovery_code: rc1 }),
      }),
    ]);
    const disStatuses = [disA.status, disB.status].sort();
    expect(disStatuses[0]).toBe(200);
    expect([401, 409]).toContain(disStatuses[1]);
  });

  it("Coordinator: project host writes require admin scope, reject non-bare hostnames, and enforce 409 host_taken across projects", async () => {
    const fx = await seedClashProjects();
    const cookie = await loginAndSetPassword();
    const draftTok = await mintToken(cookie, { label: "draft-host", scope: "draft", project_id: fx.projectA });
    const adminTok = await mintToken(cookie, { label: "admin-host", scope: "admin" });

    const draftHeaders = { "content-type": "application/json", authorization: `Bearer ${draftTok}` };
    const adminHeaders = { "content-type": "application/json", authorization: `Bearer ${adminTok}` };

    // 1. Draft token can read hosts, but cannot POST/DELETE /hosts or PATCH hosts on /projects/:id
    const draftGet = await SELF.fetch(`https://example.com/api/admin/projects/${fx.projectA}/hosts`, {
      headers: { authorization: `Bearer ${draftTok}` },
    });
    expect(draftGet.status).toBe(200);

    const draftPost = await SELF.fetch(`https://example.com/api/admin/projects/${fx.projectA}/hosts`, {
      method: "POST",
      headers: draftHeaders,
      body: JSON.stringify({ host: "hijack.example.com", is_primary: true }),
    });
    expect(draftPost.status).toBe(403);
    expect(((await draftPost.json()) as { error: string }).error).toBe("insufficient_scope");

    const draftDel = await SELF.fetch(`https://example.com/api/admin/projects/${fx.projectA}/hosts/alpha.example.com`, {
      method: "DELETE",
      headers: draftHeaders,
    });
    expect(draftDel.status).toBe(403);
    expect(((await draftDel.json()) as { error: string }).error).toBe("insufficient_scope");

    const draftPatch = await SELF.fetch(`https://example.com/api/admin/projects/${fx.projectA}`, {
      method: "PATCH",
      headers: draftHeaders,
      body: JSON.stringify({ hosts: [{ host: "hijack.example.com", is_primary: true }] }),
    });
    expect(draftPatch.status).toBe(403);
    expect(((await draftPatch.json()) as { error: string }).error).toBe("insufficient_scope");

    // 2. Bare hostname validation rejects schemes, ports, paths, userinfo, IP literals, single-label, trailing dots
    const invalidHosts = [
      "https://evil.example.com",
      "http://evil.example.com",
      "evil.example.com:8443",
      "evil.example.com/path",
      "user@evil.example.com",
      "127.0.0.1",
      "[::1]",
      "localhost",
      "news.example.com.",
      "-bad.example.com",
      "evil.example.com?q=1",
    ];
    for (const badHost of invalidHosts) {
      const res = await SELF.fetch(`https://example.com/api/admin/projects/${fx.projectA}/hosts`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ host: badHost }),
      });
      expect(res.status, `POST /hosts ${badHost}`).toBe(400);
      expect(((await res.json()) as { error: string }).error, `POST /hosts ${badHost}`).toBe("invalid_host");
    }

    // 3. Two-project clash: Project B cannot claim Project A's host via POST /hosts, PATCH /projects/:id, or POST /projects
    const stealPost = await SELF.fetch(`https://example.com/api/admin/projects/${fx.projectB}/hosts`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ host: "alpha.example.com" }),
    });
    expect(stealPost.status).toBe(409);
    expect(((await stealPost.json()) as { error: string }).error).toBe("host_taken");

    const stealPatch = await SELF.fetch(`https://example.com/api/admin/projects/${fx.projectB}`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ hosts: [{ host: "alpha.example.com", is_primary: true }] }),
    });
    expect(stealPatch.status).toBe(409);
    expect(((await stealPatch.json()) as { error: string }).error).toBe("host_taken");

    const stealCreate = await SELF.fetch("https://example.com/api/admin/projects", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ id: "gamma", name: "Gamma", hosts: ["alpha.example.com"] }),
    });
    expect(stealCreate.status).toBe(409);
    expect(((await stealCreate.json()) as { error: string }).error).toBe("host_taken");

    // 4. Admin can add and remove a valid bare hostname on Project A
    const addOk = await SELF.fetch(`https://example.com/api/admin/projects/${fx.projectA}/hosts`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ host: "updates.alpha.example.com", is_primary: false }),
    });
    expect(addOk.status).toBe(201);
  });
});
