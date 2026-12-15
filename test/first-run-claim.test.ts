// First-run claim (design 14.3, 17.6): a new instance can only be claimed with its one-time setup code,
// derived from SESSION_SECRET, never with a well-known default password.
//
// Covers: the old default `bydel` no longer signs in; the code works with any spacing or case; it is never
// returned by any endpoint; it is single-use (also under concurrent claims); brute force hits the lockout;
// reset-password makes a fresh code; a missing SESSION_SECRET fails closed; and an unclaimed session sees
// neither of two clashing projects.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SELF, env } from "cloudflare:test";
import { ADMIN_HEADER } from "../src/http";
import { DEFAULT_ADMIN_PASSWORD, LOCKOUT_GLOBAL_MAX_ATTEMPTS, LOCKOUT_MAX_ATTEMPTS } from "../src/auth";
import { checkSetupCode, deriveSetupCode, logSetupCodeOnce, normalizeSetupCode } from "../src/setup-code";
import type { Env } from "../src/env";
import { firstRunCode, seedClashProjects, setupTestDb } from "./helpers";

const ORIGIN = "https://example.com";
const NEW_PW = "first-run-claim-password-2026";
// Fixed vector shared with test/install-scripts.test.mjs (Node crypto and openssl must agree).
const TEST_SECRET = "test-session-secret-0123456789abcdef";
const VECTOR_GEN0 = "974c-8ecc-4f49-0285";

function cookieOf(res: Response): string {
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function login(password: string, ip = "198.51.100.90"): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/api/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ password }),
  });
}

async function setPassword(cookie: string, current: string, next: string, ip = "198.51.100.90"): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/api/admin/password`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1", "cf-connecting-ip": ip },
    body: JSON.stringify({ current_password: current, new_password: next }),
  });
}

function variants(code: string): string[] {
  const bare = normalizeSetupCode(code);
  return [code, code.toUpperCase(), bare, bare.toUpperCase(), bare.match(/.{4}/g)!.join(" ")];
}

describe("first-run claim with a one-time setup code", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM settings WHERE substr(key, 1, 6) = 'admin_'"),
      env.DB.prepare("DELETE FROM admin_sessions"),
      env.DB.prepare("DELETE FROM admin_login_attempts"),
      env.DB.prepare("DELETE FROM rate_limits"),
      env.DB.prepare("UPDATE instance SET setup_done_at = NULL"),
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("derives the documented code: HMAC-SHA256(SESSION_SECRET, 'bydel-setup-code:v1:<gen>'), 16 hex in groups", async () => {
    expect(env.SESSION_SECRET).toBe(TEST_SECRET);
    expect(await deriveSetupCode(TEST_SECRET, 0)).toBe(VECTOR_GEN0);
    expect(await firstRunCode()).toBe(VECTOR_GEN0);
    expect(await deriveSetupCode(TEST_SECRET, 1797938988)).toBe("e112-e9c9-bdbf-d27b");
    // Another deployment (another secret) has another code: one instance's code never claims another.
    expect(await deriveSetupCode("another-session-secret-0123456789", 0)).toBe("e8d4-4825-849f-9e97");
    expect(VECTOR_GEN0).toMatch(/^[0-9a-f]{4}(-[0-9a-f]{4}){3}$/);
  });

  it("refuses the old well-known default password and wrong codes", async () => {
    for (const guess of [DEFAULT_ADMIN_PASSWORD, "", "0000-0000-0000-0000", VECTOR_GEN0.slice(0, 14), `${VECTOR_GEN0}0`]) {
      const res = await login(guess, "198.51.100.91");
      expect(res.status, guess).toBeGreaterThanOrEqual(400);
      expect(res.headers.get("set-cookie") ?? "").not.toContain("bydel_admin=");
      await env.DB.batch([
        env.DB.prepare("DELETE FROM admin_login_attempts"),
        env.DB.prepare("DELETE FROM rate_limits"),
      ]);
    }
  });

  it("accepts the code with or without dashes, spaces or capitals, and only allows setting a password", async () => {
    const code = await firstRunCode();
    for (const typed of variants(code)) {
      const res = await login(typed);
      expect(res.status, typed).toBe(200);
      const body = (await res.json()) as { must_change_password: boolean };
      expect(body.must_change_password).toBe(true);
    }
    const cookie = cookieOf(await login(code));
    const blocked = await SELF.fetch(`${ORIGIN}/api/admin/projects`, { headers: { cookie } });
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: string }).error).toBe("password_change_required");
  });

  it("never returns the code from any endpoint", async () => {
    const code = await firstRunCode();
    const forms = [code, normalizeSetupCode(code)];
    const cookie = cookieOf(await login(code));
    const paths = [
      "/health",
      "/setup",
      "/setup/setup.js",
      "/admin",
      "/api/admin/session",
      "/api/admin/setup/status",
      "/api/newsletter/admin/session",
    ];
    for (const path of paths) {
      for (const headers of [{}, { cookie }]) {
        const res = await SELF.fetch(`${ORIGIN}${path}`, { headers });
        const text = await res.text();
        for (const form of forms) expect(text, `${path} ${JSON.stringify(headers)}`).not.toContain(form);
      }
    }
    for (const res of [await login("wrong-code-0000"), await login(code)]) {
      const text = await res.text();
      for (const form of forms) expect(text).not.toContain(form);
    }
    const pw = await setPassword(cookie, code, NEW_PW);
    const pwText = await pw.text();
    for (const form of forms) expect(pwText).not.toContain(form);
  });

  it("is single-use: after the first password is set the code no longer signs in or changes the password", async () => {
    const code = await firstRunCode();
    const cookie = cookieOf(await login(code));
    const claimed = await setPassword(cookie, code, NEW_PW);
    expect(claimed.status).toBe(200);
    const newCookie = cookieOf(claimed);

    expect((await login(code, "198.51.100.92")).status).toBe(401);
    // The session issued for the code was revoked by the claim.
    const old = await SELF.fetch(`${ORIGIN}/api/admin/session`, { headers: { cookie } });
    expect(((await old.json()) as { admin: boolean }).admin).toBe(false);
    // The code cannot be used as the current password either.
    const again = await setPassword(newCookie, code, "another-password-2026!!", "198.51.100.93");
    expect(again.status).toBe(401);
    expect((await login(NEW_PW, "198.51.100.94")).status).toBe(200);
  });

  it("refuses the setup code (and 'bydel') as the new password", async () => {
    const code = await firstRunCode();
    const cookie = cookieOf(await login(code));
    const same = await setPassword(cookie, code, code);
    // 19 characters is long enough, so the refusal is password_not_new, not a length error.
    expect(same.status).toBe(400);
    expect(((await same.json()) as { error: string }).error).toBe("password_not_new");
    const weak = await setPassword(cookie, code, DEFAULT_ADMIN_PASSWORD);
    expect(weak.status).toBe(400);
  });

  it("lets exactly one of two concurrent claims win (race)", async () => {
    const code = await firstRunCode();
    const cookieA = cookieOf(await login(code, "198.51.100.95"));
    const cookieB = cookieOf(await login(code, "203.0.113.95"));
    const [a, b] = await Promise.all([
      setPassword(cookieA, code, "racer-a-password-2026", "198.51.100.95"),
      setPassword(cookieB, code, "racer-b-password-2026", "203.0.113.95"),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    const loser = a.status === 200 ? b : a;
    expect([401, 409]).toContain(loser.status);
    const winnerPw = a.status === 200 ? "racer-a-password-2026" : "racer-b-password-2026";
    const loserPw = a.status === 200 ? "racer-b-password-2026" : "racer-a-password-2026";
    expect((await login(winnerPw, "192.0.2.10")).status).toBe(200);
    expect((await login(loserPw, "192.0.2.11")).status).toBe(401);
  });

  it("locks out guessing from one address before the code can be brute-forced", async () => {
    const code = await firstRunCode();
    let locked = false;
    for (let i = 0; i < LOCKOUT_MAX_ATTEMPTS + 1; i++) {
      const res = await login(`0000-0000-0000-${String(i).padStart(4, "0")}`, "198.51.100.96");
      if (res.status === 429) locked = true;
    }
    expect(locked).toBe(true);
    // Even the right code is refused from that address while it is locked.
    expect((await login(code, "198.51.100.96")).status).toBe(429);
  });

  it("caps guessing across many addresses with the global lockout", async () => {
    const code = await firstRunCode();
    for (let i = 0; i < LOCKOUT_GLOBAL_MAX_ATTEMPTS + 2; i++) {
      await login(`1111-0000-0000-${String(i).padStart(4, "0")}`, `203.0.113.${i + 1}`);
    }
    const res = await login(code, "192.0.2.200");
    expect(res.status).toBe(429);
  });

  it("reset-password (deleting the stored hash) makes a fresh code; the old one stays dead", async () => {
    const first = await firstRunCode();
    const cookie = cookieOf(await login(first));
    expect((await setPassword(cookie, first, NEW_PW)).status).toBe(200);
    await env.DB.prepare(
      "DELETE FROM settings WHERE key IN ('admin_password_hash','admin_password_set_at')",
    ).run();
    const second = await firstRunCode();
    expect(second).not.toBe(first);
    expect((await login(first, "198.51.100.97")).status).toBe(401);
    expect((await login(NEW_PW, "198.51.100.98")).status).toBe(401);
    const res = await login(second, "198.51.100.99");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { must_change_password: boolean }).must_change_password).toBe(true);
  });

  it("fails closed without a usable SESSION_SECRET", async () => {
    const weak = { ...env, SESSION_SECRET: "" } as unknown as Env;
    expect(await checkSetupCode(weak, 0, "")).toBe(false);
    expect(await checkSetupCode(weak, 0, VECTOR_GEN0)).toBe(false);
    await expect(deriveSetupCode("short", 0)).rejects.toThrow();
    expect(await checkSetupCode(env as unknown as Env, 0, VECTOR_GEN0)).toBe(true);
  });

  it("prints the code and docs URL to the runtime log once per generation, for the deployer only", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    await logSetupCodeOnce(env as unknown as Env, 424242, "https://mail.example.com");
    await logSetupCodeOnce(env as unknown as Env, 424242, "https://mail.example.com");
    const lines = spy.mock.calls.map((c) => String(c[0]));
    const expected = await deriveSetupCode(TEST_SECRET, 424242);
    const matching = lines.filter((l) => l.includes(expected));
    expect(matching).toHaveLength(1);
    // SITE_ORIGIN wins when set; the request origin is only a fallback.
    expect(matching[0]).toContain("/setup");
    expect(matching[0]).toContain("/docs");
  });

  it("ignores placeholder https://example.com SITE_ORIGIN in logSetupCodeOnce and falls back to requestOrigin", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const placeholderEnv = { ...(env as unknown as Env), SITE_ORIGIN: "https://example.com" };
    await logSetupCodeOnce(placeholderEnv, 424243, "https://bydel-demo.workers.dev");
    const lines = spy.mock.calls.map((c) => String(c[0]));
    const expected = await deriveSetupCode(TEST_SECRET, 424243);
    const matching = lines.filter((l) => l.includes(expected));
    expect(matching).toHaveLength(1);
    expect(matching[0]).toContain("https://bydel-demo.workers.dev/setup");
    expect(matching[0]).toContain("https://bydel-demo.workers.dev/docs");
    expect(matching[0]).not.toContain("https://example.com");
  });

  it("clash: an unclaimed session reads neither of two projects with the same email and ids", async () => {
    const fx = await seedClashProjects();
    const cookie = cookieOf(await login(await firstRunCode()));
    for (const projectId of [fx.projectA, fx.projectB]) {
      for (const path of [`/api/admin/projects/${projectId}/subscribers`, `/api/admin/projects/${projectId}`]) {
        const res = await SELF.fetch(`${ORIGIN}${path}`, { headers: { cookie } });
        expect(res.status, path).toBe(403);
        const text = await res.text();
        expect(text).not.toContain(fx.sharedEmail);
      }
    }
  });
});
