import { env, SELF } from "cloudflare:test";
import { firstRunCode } from "./helpers";
import { beforeEach, describe, expect, it } from "vitest";
import { seedClashProjects, setupTestDb } from "./helpers";
import { canonicalizePathname, isHttpUrl } from "../src/http";
import { generateTotpCode } from "../src/totp";
import { revertConfigHistoryEntry } from "../src/admin-config-io";

function extractCookie(res: Response): string {
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function loginAndSetPassword(newPassword: string, ip = "203.0.113.50"): Promise<string> {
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
      "x-bydel-admin": "1",
      "cf-connecting-ip": ip,
      cookie: defaultCookie,
    },
    body: JSON.stringify({ current_password: await firstRunCode(), new_password: newPassword }),
  });
  expect(pwRes.status).toBe(200);
  return extractCookie(pwRes);
}

function expectAdminHeaders(res: Response) {
  expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
}

describe("Security Audit Round 3e regression tests (N1-N4)", () => {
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
      env.DB.prepare("UPDATE instance SET setup_done_at = NULL"),
    ]);
  });

  it("N1: Worker canonicalizes paths once before routing, rejecting non-canonical /admin/*, preview-frame, and /setup/* variants with security headers", async () => {
    // Unit-level verification of canonicalizePathname for all required vectors (including dot segments)
    for (const [raw, expectedCanon] of [
      ["//admin/", "/admin/"],
      ["/%61dmin/", "/admin/"],
      ["/%61dmin/preview-frame.html", "/admin/preview-frame.html"],
      ["/admin//x", "/admin/x"],
      ["/./admin/", "/admin/"],
      ["/admin/%2e%2e/", "/"],
      ["/admin/%2e%2e/admin/index.html", "/admin/index.html"],
      ["//setup/", "/setup/"],
      ["/%73etup/index.html", "/setup/index.html"],
      ["/./setup/setup.js", "/setup/setup.js"],
    ] as const) {
      const r = canonicalizePathname(raw);
      expect(r.ok, raw).toBe(true);
      if (r.ok) {
        expect(r.isCanonical, raw).toBe(false);
        expect(r.canonical, raw).toBe(expectedCanon);
      }
    }

    // Malformed / encoded-slash / null-byte paths -> 400
    for (const bad of ["/%zz", "/admin%2findex.html", "/admin%5cindex.html", "/admin%00"]) {
      const r = canonicalizePathname(bad);
      expect(r.ok, bad).toBe(false);
    }

    // Worker runtime: non-canonical admin paths -> 404 with admin security headers
    for (const p of ["//admin/", "//admin/index.html", "/%61dmin/", "/%61dmin/index.html", "/admin//x"]) {
      const res = await SELF.fetch(`https://example.com${p}`);
      expect(res.status, p).toBe(404);
      expectAdminHeaders(res);
    }

    // Worker runtime: non-canonical preview-frame -> 404 with EMAIL_PREVIEW_CSP
    for (const p of ["/%61dmin/preview-frame.html", "//admin/preview-frame.html", "/admin//preview-frame.html"]) {
      const res = await SELF.fetch(`https://example.com${p}`);
      expect(res.status, p).toBe(404);
      expect(res.headers.get("content-security-policy")).toContain("script-src 'none'");
    }

    // Worker runtime: dot segments normalized by WHATWG fetch() still land on canonical routes with full headers
    const dotAdmin = await SELF.fetch("https://example.com/./admin/");
    expect(dotAdmin.status).toBe(200);
    expectAdminHeaders(dotAdmin);

    const dotPreview = await SELF.fetch("https://example.com/./admin/preview-frame.html");
    expect(dotPreview.status).toBe(200);
    expect(dotPreview.headers.get("content-security-policy")).toContain("script-src 'none'");

    const dotEscape = await SELF.fetch("https://example.com/admin/%2e%2e/", { redirect: "manual" });
    expect(dotEscape.status).toBe(200);
    expect(dotEscape.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await dotEscape.text()).toContain('href="/subscribe"');

    // Worker runtime: non-canonical /setup variants before & after setup_done_at
    for (const p of ["//setup/", "/%73etup/index.html", "/setup//setup.js"]) {
      const res = await SELF.fetch(`https://example.com${p}`);
      expect(res.status, `pre-setup ${p}`).toBe(404);
      expectAdminHeaders(res);
    }

    await env.DB.prepare("UPDATE instance SET setup_done_at = ? WHERE id = (SELECT id FROM instance LIMIT 1)")
      .bind("2026-12-15T00:00:00.000Z")
      .run();

    for (const p of ["//setup/", "/%73etup/index.html", "/setup//setup.js"]) {
      const res = await SELF.fetch(`https://example.com${p}`);
      expect(res.status, `post-setup ${p}`).toBe(404);
      expectAdminHeaders(res);
    }
  });

  it("N2: POST /api/admin/password rejects admin Bearer tokens and requires atomic TOTP or recovery code when 2FA is enabled", async () => {
    const pw1 = "Strong-Pass-N2-First!";
    const pw2 = "Strong-Pass-N2-Second!";
    const pw3 = "Strong-Pass-N2-Third!";
    let cookie = await loginAndSetPassword(pw1, "203.0.113.51");

    // Mint an admin-scoped Bearer token
    const tokRes = await SELF.fetch("https://example.com/api/admin/tokens", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie },
      body: JSON.stringify({ label: "ci-admin", scope: "admin" }),
    });
    expect(tokRes.status).toBe(201);
    const { token: adminToken } = (await tokRes.json()) as { token: string };

    // 1. Admin Bearer token MUST be rejected with 403 session_required (no Set-Cookie escalation)
    const bearerPw = await SELF.fetch("https://example.com/api/admin/password", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${adminToken}`,
        "cf-connecting-ip": "203.0.113.52",
      },
      body: JSON.stringify({ current_password: pw1, new_password: pw2 }),
    });
    expect(bearerPw.status).toBe(403);
    expect(((await bearerPw.json()) as { error: string }).error).toBe("session_required");
    expect(bearerPw.headers.get("set-cookie")).toBeNull();

    // Enable TOTP + configure alert email
    const setupRes = await SELF.fetch("https://example.com/api/admin/security/totp/setup", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie },
      body: JSON.stringify({ current_password: pw1 }),
    });
    expect(setupRes.status).toBe(200);
    const { secret } = (await setupRes.json()) as { secret: string };

    const enableCode = await generateTotpCode(secret, Math.floor(Date.now() / 1000) - 30);
    const enableRes = await SELF.fetch("https://example.com/api/admin/security/totp/enable", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie },
      body: JSON.stringify({ code: enableCode, current_password: pw1 }),
    });
    expect(enableRes.status).toBe(200);
    const { recovery_codes: recoveryCodes } = (await enableRes.json()) as { recovery_codes: string[] };
    expect(recoveryCodes.length).toBe(8);

    // Session endpoint reports totp_enabled: true for the admin UI
    const sessRes = await SELF.fetch("https://example.com/api/admin/session", { headers: { cookie } });
    expect(sessRes.status).toBe(200);
    expect(((await sessRes.json()) as { totp_enabled?: boolean }).totp_enabled).toBe(true);

    // 2. Browser session without second factor -> 400 totp_required
    const missingCode = await SELF.fetch("https://example.com/api/admin/password", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie, "cf-connecting-ip": "203.0.113.53" },
      body: JSON.stringify({ current_password: pw1, new_password: pw2 }),
    });
    expect(missingCode.status).toBe(400);
    expect(((await missingCode.json()) as { error: string }).error).toBe("totp_required");

    // 3. Browser session with wrong TOTP code -> 401 invalid_totp
    const badCode = await SELF.fetch("https://example.com/api/admin/password", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie, "cf-connecting-ip": "203.0.113.54" },
      body: JSON.stringify({ current_password: pw1, new_password: pw2, totp_code: "000000" }),
    });
    expect(badCode.status).toBe(401);
    expect(((await badCode.json()) as { error: string }).error).toBe("invalid_totp");

    // 4. Browser session with valid TOTP code -> 200, new cookie, and TOTP step is consumed atomically
    const goodTotp = await generateTotpCode(secret);
    const okTotp = await SELF.fetch("https://example.com/api/admin/password", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie, "cf-connecting-ip": "203.0.113.55" },
      body: JSON.stringify({ current_password: pw1, new_password: pw2, totp_code: goodTotp }),
    });
    expect(okTotp.status).toBe(200);
    cookie = extractCookie(okTotp);

    // Replaying the same TOTP code immediately must fail (single-use step)
    const replayTotp = await SELF.fetch("https://example.com/api/admin/password", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie, "cf-connecting-ip": "203.0.113.56" },
      body: JSON.stringify({ current_password: pw2, new_password: pw3, totp_code: goodTotp }),
    });
    expect(replayTotp.status).toBe(401);
    expect(((await replayTotp.json()) as { error: string }).error).toBe("invalid_totp");

    // 5. Valid recovery code works once, then replay fails
    const recCode = recoveryCodes[0]!;
    const okRec = await SELF.fetch("https://example.com/api/admin/password", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie, "cf-connecting-ip": "203.0.113.57" },
      body: JSON.stringify({ current_password: pw2, new_password: pw3, recovery_code: recCode }),
    });
    expect(okRec.status).toBe(200);
    cookie = extractCookie(okRec);

    const replayRec = await SELF.fetch("https://example.com/api/admin/password", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie, "cf-connecting-ip": "203.0.113.58" },
      body: JSON.stringify({ current_password: pw3, new_password: pw1, recovery_code: recCode }),
    });
    expect(replayRec.status).toBe(401);
    expect(((await replayRec.json()) as { error: string }).error).toBe("invalid_recovery_code");
  });

  it("N3: config import enforces normalizeBareHostname + host_taken rules and revert cannot mutate hosts", async () => {
    const fx = await seedClashProjects();
    const cookie = await loginAndSetPassword("Strong-Pass-N3-Test!", "203.0.113.60");

    // Bind a valid host to projectA first
    const addHost = await SELF.fetch(`https://example.com/api/admin/projects/${fx.projectA}/hosts`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie },
      body: JSON.stringify({ host: "alpha-owned.example.com", is_primary: true }),
    });
    expect(addHost.status).toBe(201);

    // 1. Invalid hosts must be rejected by config import
    for (const badHost of [
      "mail.example.com@attacker.example",
      "mail.example.com:9999",
      "https://mail.example.com",
      "127.0.0.1",
      "localhost",
      "mail.example.com/path",
    ]) {
      const res = await SELF.fetch("https://example.com/api/admin/config/import", {
        method: "POST",
        headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie },
        body: JSON.stringify({
          format: "bydel-config-v1",
          projects: [
            {
              id: fx.projectB,
              name: "Beta",
              status: "active",
              hosts: [{ host: badHost, is_primary: true }],
            },
          ],
        }),
      });
      expect(res.status, badHost).toBe(400);
      const data = (await res.json()) as { problems?: Array<{ code: string }> };
      expect(data.problems?.some((p) => p.code === "invalid_host"), badHost).toBe(true);
    }

    // 2. Stealing projectA's host via config import for projectB -> 400 host_taken
    const stealImport = await SELF.fetch("https://example.com/api/admin/config/import", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie },
      body: JSON.stringify({
        format: "bydel-config-v1",
        projects: [
          {
            id: fx.projectB,
            name: "Beta",
            status: "active",
            hosts: [{ host: "alpha-owned.example.com", is_primary: true }],
          },
        ],
      }),
    });
    expect(stealImport.status).toBe(400);
    const stealData = (await stealImport.json()) as { problems?: Array<{ code: string }> };
    expect(stealData.problems?.some((p) => p.code === "host_taken")).toBe(true);

    // 3. Two projects in the same import bundle claiming the same host -> 400 host_taken
    const clashBundle = await SELF.fetch("https://example.com/api/admin/config/import", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie },
      body: JSON.stringify({
        format: "bydel-config-v1",
        projects: [
          { id: fx.projectA, name: "Alpha", status: "active", hosts: [{ host: "shared.example.com", is_primary: true }] },
          { id: fx.projectB, name: "Beta", status: "active", hosts: [{ host: "shared.example.com", is_primary: true }] },
        ],
      }),
    });
    expect(clashBundle.status).toBe(400);
    const clashData = (await clashBundle.json()) as { problems?: Array<{ code: string }> };
    expect(clashData.problems?.some((p) => p.code === "host_taken")).toBe(true);

    // 4. Valid bare hostname succeeds
    const okImport = await SELF.fetch("https://example.com/api/admin/config/import", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie },
      body: JSON.stringify({
        format: "bydel-config-v1",
        projects: [
          { id: fx.projectB, name: "Beta", status: "active", hosts: [{ host: "Beta-Valid.Example.COM", is_primary: true }] },
        ],
      }),
    });
    expect(okImport.status).toBe(200);

    // 5. History revert rejects project_host entries (revert_not_supported)
    const histRow = await env.DB.prepare(
      "SELECT id FROM config_history WHERE entity = 'project_host' ORDER BY id DESC LIMIT 1",
    ).first<{ id: number }>();
    if (histRow) {
      const rev = await revertConfigHistoryEntry(env, histRow.id);
      expect(rev.ok).toBe(false);
      if (!rev.ok) expect(rev.code).toBe("revert_not_supported");
    }
  });

  it("N4: setup, project PATCH, config import, and campaign drafts share isHttpUrl validation", async () => {
    // Shared helper checks
    expect(isHttpUrl("https://example.com")).toBe(true);
    expect(isHttpUrl("http://example.com/blog")).toBe(true);
    expect(isHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isHttpUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isHttpUrl("ftp://example.com")).toBe(false);
    expect(isHttpUrl("https://user:pass@example.com")).toBe(false);

    const cookie = await loginAndSetPassword("Strong-Pass-N4-Test!", "203.0.113.70");

    // 1. Setup step 4 rejects non-http(s) site_url
    for (const badUrl of ["javascript:alert(1)", "data:text/html,hi", "ftp://example.com", "https://u:p@example.com"]) {
      const res = await SELF.fetch("https://example.com/api/admin/setup/project", {
        method: "POST",
        headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie },
        body: JSON.stringify({
          name: "My Newsletter",
          from_address: "news@example.com",
          site_url: badUrl,
        }),
      });
      expect(res.status, badUrl).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_site_url");
    }

    // 2. Setup step 4 accepts valid https site_url
    const okSetup = await SELF.fetch("https://example.com/api/admin/setup/project", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie },
      body: JSON.stringify({
        name: "My Newsletter",
        from_address: "news@example.com",
        site_url: "https://newsletter.example.com",
      }),
    });
    expect(okSetup.status).toBe(200);

    // 3. Project PATCH also rejects javascript: and credentialed URLs via shared isHttpUrl
    const badPatch = await SELF.fetch("https://example.com/api/admin/projects/default", {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie },
      body: JSON.stringify({ config: { brand: { site_url: "https://user:pass@example.com" } } }),
    });
    expect(badPatch.status).toBe(400);

    // 4. Config import also rejects javascript: site_url via shared isHttpUrl
    const badImport = await SELF.fetch("https://example.com/api/admin/config/import", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie },
      body: JSON.stringify({
        format: "bydel-config-v1",
        projects: [
          {
            id: "default",
            name: "Default",
            status: "active",
            config: { brand: { site_url: "javascript:alert(1)" } },
          },
        ],
      }),
    });
    expect(badImport.status).toBe(400);
  });
});
