import { env, SELF } from "cloudflare:test";
import { firstRunCode } from "./helpers";
import { beforeEach, describe, expect, it } from "vitest";
import { seedClashProjects, setupTestDb } from "./helpers";
import { generateTotpCode } from "../src/totp";

function extractCookie(res: Response): string {
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function loginAndSetPassword(newPassword: string, ip = "203.0.113.10"): Promise<string> {
  const loginRes = await SELF.fetch("https://example.com/api/admin/login", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": ip,
    },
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

function expectAdminSecurityHeaders(res: Response) {
  const csp = res.headers.get("content-security-policy") ?? "";
  expect(csp).toContain("frame-ancestors 'none'");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
}

describe("Security Audit Round 3 regression tests", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM settings WHERE key LIKE 'admin_%'"),
      env.DB.prepare("DELETE FROM admin_recovery_codes"),
      env.DB.prepare("DELETE FROM admin_sessions"),
      env.DB.prepare("DELETE FROM admin_login_attempts"),
      env.DB.prepare("DELETE FROM admin_tokens"),
      env.DB.prepare("DELETE FROM rate_limits"),
      env.DB.prepare("UPDATE instance SET setup_done_at = NULL"),
    ]);
  });

  it("F1: draft token cannot archive via padded status, pause, or mutate security config (cors_origins/public_signup/daily_share), while allowed draft fields still work", async () => {
    const fx = await seedClashProjects();
    const cookie = await loginAndSetPassword("Round3-Strong-Pass-1!");

    const tokRes = await SELF.fetch("https://example.com/api/admin/tokens", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-bydel-admin": "1",
        cookie,
      },
      body: JSON.stringify({ label: "draft-tok", scope: "draft", project_id: fx.projectA }),
    });
    expect(tokRes.status).toBe(201);
    const { token } = (await tokRes.json()) as { token: string };

    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    };

    // 1. Whitespace-padded archive status must be rejected
    const paddedArchive = await SELF.fetch(`https://example.com/api/admin/projects/${fx.projectA}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ status: " archived " }),
    });
    expect(paddedArchive.status).toBe(403);
    expect(((await paddedArchive.json()) as { error: string }).error).toBe("insufficient_scope");

    // 2. Pausing project status must be rejected for draft tokens
    const pauseRes = await SELF.fetch(`https://example.com/api/admin/projects/${fx.projectA}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ status: "paused" }),
    });
    expect(pauseRes.status).toBe(403);

    // 3. Modifying config.cors_origins must be rejected for draft tokens
    const corsRes = await SELF.fetch(`https://example.com/api/admin/projects/${fx.projectA}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ config: { cors_origins: ["https://untrusted.example"] } }),
    });
    expect(corsRes.status).toBe(403);
    expect(((await corsRes.json()) as { error: string }).error).toBe("insufficient_scope");

    // 4. Modifying config.public_signup or config.daily_share must be rejected for draft tokens
    const signupRes = await SELF.fetch(`https://example.com/api/admin/projects/${fx.projectA}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ config: { public_signup: false } }),
    });
    expect(signupRes.status).toBe(403);

    const shareRes = await SELF.fetch(`https://example.com/api/admin/projects/${fx.projectA}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ config: { daily_share: 1 } }),
    });
    expect(shareRes.status).toBe(403);

    // 5. Allowed draft fields (name, brand) still succeed and project remains active
    const allowedRes = await SELF.fetch(`https://example.com/api/admin/projects/${fx.projectA}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        name: "Alpha Draft Update",
        config: { brand: { wordmark: "Alpha Editorial" } },
      }),
    });
    expect(allowedRes.status).toBe(200);
    const updated = (await allowedRes.json()) as { project: { status: string; name: string } };
    expect(updated.project.status).toBe("active");
    expect(updated.project.name).toBe("Alpha Draft Update");
  });

  it("F2: /setup/* assets enforce security headers and setup token before setup, and return 410 after setup", async () => {
    // Before setup: /setup/index.html and /setup/setup.js carry full admin security headers
    const preIndex = await SELF.fetch("https://example.com/setup/index.html");
    expect(preIndex.status).toBe(200);
    expectAdminSecurityHeaders(preIndex);

    const preSlash = await SELF.fetch("https://example.com/setup/");
    expect(preSlash.status).toBe(200);
    expectAdminSecurityHeaders(preSlash);

    const preJs = await SELF.fetch("https://example.com/setup/setup.js");
    expect(preJs.status).toBe(200);
    expectAdminSecurityHeaders(preJs);

    // Invalid setup token on /setup/index.html must be rejected with 403 + security headers
    const badTokenIndex = await SELF.fetch("https://example.com/setup/index.html?token=bogus-token");
    expect(badTokenIndex.status).toBe(403);
    expectAdminSecurityHeaders(badTokenIndex);

    // Mark setup complete
    await env.DB.prepare("UPDATE instance SET setup_done_at = ? WHERE id = (SELECT id FROM instance LIMIT 1)")
      .bind("2026-12-14T00:00:00.000Z")
      .run();

    // After setup: /setup, /setup/, /setup/index.html, and /setup/setup.js must all be locked (410)
    for (const p of ["/setup", "/setup/", "/setup/index.html", "/setup/setup.js"]) {
      const postRes = await SELF.fetch(`https://example.com${p}`);
      expect(postRes.status).toBe(410);
      expectAdminSecurityHeaders(postRes);
      const body = await postRes.text();
      expect(body).not.toContain("setup-app");
      expect(body).not.toContain("/api/admin/setup");
    }
  });

  it("F3: POST /api/admin/security/totp/disable, totp/enable, and /api/admin/password enforce lockout on repeated failures", async () => {
    const cookie = await loginAndSetPassword("Round3-Strong-Pass-3!", "203.0.113.30");

    // 1. totp/enable lockout after 5 bad codes (from distinct IP)
    const setupRes = await SELF.fetch("https://example.com/api/admin/security/totp/setup", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bydel-admin": "1", cookie },
      body: JSON.stringify({ current_password: "Round3-Strong-Pass-3!" }),
    });
    expect(setupRes.status).toBe(200);
    const { secret } = (await setupRes.json()) as { secret: string };

    let enableLocked: Response | null = null;
    for (let i = 0; i < 6; i++) {
      const res = await SELF.fetch("https://example.com/api/admin/security/totp/enable", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bydel-admin": "1",
          "cf-connecting-ip": "203.0.113.31",
          cookie,
        },
        body: JSON.stringify({ code: "000000", current_password: "Round3-Strong-Pass-3!" }),
      });
      if (res.status === 429) {
        enableLocked = res;
        break;
      }
    }
    expect(enableLocked?.status).toBe(429);
    expect(((await enableLocked!.json()) as { error: string }).error).toBe("account_locked");
    expect(Number(enableLocked!.headers.get("retry-after"))).toBeGreaterThan(0);

    // Enable TOTP cleanly from a fresh IP
    const validCode = await generateTotpCode(secret);
    const enabledRes = await SELF.fetch("https://example.com/api/admin/security/totp/enable", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-bydel-admin": "1",
        "cf-connecting-ip": "203.0.113.32",
        cookie,
      },
      body: JSON.stringify({ code: validCode, current_password: "Round3-Strong-Pass-3!" }),
    });
    expect(enabledRes.status).toBe(200);

    // 2. totp/disable lockout after 5 bad password/code guesses
    let disableLocked: Response | null = null;
    for (let i = 0; i < 6; i++) {
      const res = await SELF.fetch("https://example.com/api/admin/security/totp/disable", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bydel-admin": "1",
          "cf-connecting-ip": "203.0.113.33",
          cookie,
        },
        body: JSON.stringify({ password: "wrong-password", code: "000000" }),
      });
      if (res.status === 429) {
        disableLocked = res;
        break;
      }
    }
    expect(disableLocked?.status).toBe(429);
    expect(((await disableLocked!.json()) as { error: string }).error).toBe("account_locked");
    expect(Number(disableLocked!.headers.get("retry-after"))).toBeGreaterThan(0);

    // 3. /api/admin/password lockout after 5 wrong current_password guesses
    let pwLocked: Response | null = null;
    for (let i = 0; i < 6; i++) {
      const res = await SELF.fetch("https://example.com/api/admin/password", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bydel-admin": "1",
          "cf-connecting-ip": "203.0.113.34",
          cookie,
        },
        body: JSON.stringify({
          current_password: "wrong-current-password",
          new_password: "Another-Strong-Pass-9!",
        }),
      });
      if (res.status === 429) {
        pwLocked = res;
        break;
      }
    }
    expect(pwLocked?.status).toBe(429);
    expect(((await pwLocked!.json()) as { error: string }).error).toBe("account_locked");
    expect(Number(pwLocked!.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
