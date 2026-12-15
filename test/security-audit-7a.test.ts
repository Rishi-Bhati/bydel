// Regression tests for security verification round 7 (R7-M1 and R7-L1).
// Covers:
// - R7-M1: atomic login failure counter, pre-secret per-subject + global attempt gate,
//   refund on success, IPv6 /64 grouping (incl. ::ffff: and compressed forms),
//   parallel bursts on login, second-factor step, and current-password routes.
// - R7-L1: PATCH /api/admin/projects/:id/subscribers/:sid and legacy PATCH /api/admin/subscribers/:sid
//   refuse 409 suppressed without stamping consent, plus cross-project clash test.

import { beforeEach, describe, expect, it } from "vitest";
import { firstRunCode } from "./helpers";
import { SELF, env } from "cloudflare:test";
import { ADMIN_HEADER } from "../src/http";
import {
  ADMIN_SETTING_KEYS,
  addSuppression,
  applyGlobalBounceOrComplaint,
  isSuppressed,
  scope,
  writeAdminSettings,
} from "../src/data";
import {
  LOCKOUT_GLOBAL_MAX_ATTEMPTS,
  LOCKOUT_MAX_ATTEMPTS,
  requestIpHash,
} from "../src/auth";
import { rateLimitSubject } from "../src/ratelimit";
import { encryptString } from "../src/delivery/secrets";
import { generateTotpCode, generateTotpSecret } from "../src/totp";
import { createClashContext, jsonPost } from "./clash-helpers";
import { setupTestDb } from "./helpers";

const ADMIN_PW = "audit7a-admin-password-2026!";

function extractCookie(res: Response): string {
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function setupAdminPassword(ip = "198.51.100.10"): Promise<string> {
  const first = await SELF.fetch("https://example.com/api/admin/login", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ password: await firstRunCode() }),
  });
  expect(first.status).toBe(200);
  const changed = await SELF.fetch("https://example.com/api/admin/password", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: extractCookie(first),
      [ADMIN_HEADER]: "1",
      "cf-connecting-ip": ip,
    },
    body: JSON.stringify({ current_password: await firstRunCode(), new_password: ADMIN_PW }),
  });
  expect(changed.status).toBe(200);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM admin_login_attempts"),
    env.DB.prepare("DELETE FROM rate_limits"),
  ]);
  return extractCookie(changed);
}

describe("Security verify 7 fixes (R7-M1 & R7-L1)", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM settings WHERE substr(key, 1, 6) = 'admin_'"),
      env.DB.prepare("DELETE FROM admin_recovery_codes"),
      env.DB.prepare("DELETE FROM admin_sessions"),
      env.DB.prepare("DELETE FROM admin_login_attempts"),
      env.DB.prepare("DELETE FROM rate_limits"),
    ]);
  });

  // -------------------------------------------------------------------------
  // R7-M1: IPv6 /64 grouping unit tests
  // -------------------------------------------------------------------------
  describe("R7-M1: IPv6 /64 grouping and IPv4-mapped normalization", () => {
    it("normalizes IPv4, IPv4-mapped IPv6, compressed IPv6, and /64 prefixes consistently", () => {
      // IPv4 stays as-is
      expect(rateLimitSubject("203.0.113.7")).toBe("203.0.113.7");
      expect(rateLimitSubject("198.51.100.42")).toBe("198.51.100.42");

      // IPv4-mapped IPv6 maps to the embedded IPv4 address (dotted, hex, uppercase, expanded)
      expect(rateLimitSubject("::ffff:203.0.113.7")).toBe("203.0.113.7");
      expect(rateLimitSubject("::FFFF:203.0.113.7")).toBe("203.0.113.7");
      expect(rateLimitSubject("0:0:0:0:0:ffff:203.0.113.7")).toBe("203.0.113.7");
      expect(rateLimitSubject("::ffff:cb00:7107")).toBe("203.0.113.7");

      // Distinct host addresses in one /64 collapse to the same canonical /64 prefix
      expect(rateLimitSubject("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
      expect(rateLimitSubject("2001:0db8:0001:0002:abcd:ef01:2345:6789")).toBe("2001:db8:1:2::/64");
      expect(rateLimitSubject("2001:DB8:1:2::ffff")).toBe("2001:db8:1:2::/64");
      expect(rateLimitSubject("[2001:db8:1:2::99]")).toBe("2001:db8:1:2::/64");

      // Compressed :: in the prefix
      expect(rateLimitSubject("2001:db8::1")).toBe("2001:db8:0:0::/64");
      expect(rateLimitSubject("2001:db8:0:0::2")).toBe("2001:db8:0:0::/64");
      expect(rateLimitSubject("::1")).toBe("0:0:0:0::/64");
      expect(rateLimitSubject("::2")).toBe("0:0:0:0::/64");
      expect(rateLimitSubject("fe80::1%eth0")).toBe("fe80:0:0:0::/64");

      // Different /64 stays distinct
      expect(rateLimitSubject("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
      expect(rateLimitSubject("2001:db8:1:3::1")).not.toBe(rateLimitSubject("2001:db8:1:2::1"));

      // Fallback tokens pass through unchanged
      expect(rateLimitSubject("unknown:abc-123")).toBe("unknown:abc-123");
    });

    it("hashes distinct addresses in the same /64 and ::ffff: IPv4 equivalents identically", async () => {
      const r1 = new Request("https://example.com/", { headers: { "cf-connecting-ip": "2001:db8:1:2::1" } });
      const r2 = new Request("https://example.com/", {
        headers: { "cf-connecting-ip": "2001:0db8:0001:0002:1234:5678:9abc:def0" },
      });
      const rOther = new Request("https://example.com/", { headers: { "cf-connecting-ip": "2001:db8:1:3::1" } });
      const v4 = new Request("https://example.com/", { headers: { "cf-connecting-ip": "203.0.113.7" } });
      const v4Mapped = new Request("https://example.com/", {
        headers: { "cf-connecting-ip": "::ffff:203.0.113.7" },
      });

      expect(await requestIpHash(env, r1)).toBe(await requestIpHash(env, r2));
      expect(await requestIpHash(env, r1)).not.toBe(await requestIpHash(env, rOther));
      expect(await requestIpHash(env, v4)).toBe(await requestIpHash(env, v4Mapped));
    });
  });

  // -------------------------------------------------------------------------
  // R7-M1: Parallel burst & lockout regression tests (re-runs probe logic)
  // -------------------------------------------------------------------------
  describe("R7-M1: parallel burst caps and atomic lockout", () => {
    it("caps a parallel burst (>25) from distinct addresses in one IPv6 /64 at 5 and locks", async () => {
      await setupAdminPassword();

      const N = 40;
      const results = await Promise.all(
        Array.from({ length: N }, (_, i) =>
          SELF.fetch("https://example.com/api/admin/login", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": `2001:db8:1:2::${(i + 1).toString(16)}`,
            },
            body: JSON.stringify({ password: `wrong-guess-${i}-xxxxxxxx` }),
          }).then(async (r) => ({ status: r.status, body: (await r.json()) as { error: string } })),
        ),
      );

      const invalidPw = results.filter((r) => r.status === 401 && r.body.error === "invalid_password");
      const rateLimited = results.filter((r) => r.status === 429);

      expect(invalidPw.length).toBeLessThanOrEqual(LOCKOUT_MAX_ATTEMPTS);
      expect(rateLimited.length).toBeGreaterThanOrEqual(N - LOCKOUT_MAX_ATTEMPTS);
      expect(invalidPw.length + rateLimited.length).toBe(N);

      const globalRow = await env.DB.prepare(
        "SELECT failures, locked_until FROM admin_login_attempts WHERE key = 'global'",
      ).first<{ failures: number; locked_until: number }>();
      expect(globalRow?.failures).toBe(LOCKOUT_MAX_ATTEMPTS);

      // Next request from another address in the same /64 gets 429 account_locked
      const after = await SELF.fetch("https://example.com/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "2001:db8:1:2::ffff" },
        body: JSON.stringify({ password: ADMIN_PW }),
      });
      expect(after.status).toBe(429);
      expect(((await after.json()) as { error: string }).error).toBe("account_locked");
    });

    it("caps a parallel burst (>25) across distinct IPv6 /64 prefixes at the global limit (25) and locks globally", async () => {
      await setupAdminPassword();

      const N = 35;
      const results = await Promise.all(
        Array.from({ length: N }, (_, i) =>
          SELF.fetch("https://example.com/api/admin/login", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": `2001:db8:a:${(i + 1).toString(16)}::1`,
            },
            body: JSON.stringify({ password: `wrong-global-${i}-xxxxxx` }),
          }).then(async (r) => ({ status: r.status, body: (await r.json()) as { error: string } })),
        ),
      );

      const invalidPw = results.filter((r) => r.status === 401 && r.body.error === "invalid_password");
      expect(invalidPw.length).toBeLessThanOrEqual(LOCKOUT_GLOBAL_MAX_ATTEMPTS);

      const globalRow = await env.DB.prepare(
        "SELECT failures, locked_until FROM admin_login_attempts WHERE key = 'global'",
      ).first<{ failures: number; locked_until: number }>();
      expect(globalRow?.failures).toBe(LOCKOUT_GLOBAL_MAX_ATTEMPTS);
      expect(globalRow?.locked_until ?? 0).toBeGreaterThan(Math.floor(Date.now() / 1000));

      // Next request from a brand-new IP gets 429 account_locked
      const after = await SELF.fetch("https://example.com/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.200" },
        body: JSON.stringify({ password: ADMIN_PW }),
      });
      expect(after.status).toBe(429);
      expect(((await after.json()) as { error: string }).error).toBe("account_locked");
    });

    it("caps a single-IPv4 parallel burst at 5 failures and locks", async () => {
      await setupAdminPassword();

      const N = 20;
      const results = await Promise.all(
        Array.from({ length: N }, (_, i) =>
          SELF.fetch("https://example.com/api/admin/login", {
            method: "POST",
            headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
            body: JSON.stringify({ password: `wrong-v4-${i}-xxxxxxxx` }),
          }).then(async (r) => ({ status: r.status, body: (await r.json()) as { error: string } })),
        ),
      );

      const invalidPw = results.filter((r) => r.status === 401 && r.body.error === "invalid_password");
      expect(invalidPw.length).toBeLessThanOrEqual(LOCKOUT_MAX_ATTEMPTS);

      const after = await SELF.fetch("https://example.com/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
        body: JSON.stringify({ password: ADMIN_PW }),
      });
      expect(after.status).toBe(429);
      expect(((await after.json()) as { error: string }).error).toBe("account_locked");
    });

    it("refunds the attempt budget on successful sign-ins", async () => {
      await setupAdminPassword();

      // 8 sequential valid logins from the same IP must all succeed (> LOCKOUT_MAX_ATTEMPTS = 5)
      for (let i = 0; i < 8; i++) {
        const res = await SELF.fetch("https://example.com/api/admin/login", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.55" },
          body: JSON.stringify({ password: ADMIN_PW }),
        });
        expect(res.status).toBe(200);
      }
    });

    it("caps parallel wrong TOTP attempts on the second-factor login step at 5", async () => {
      await setupAdminPassword();
      const secret = generateTotpSecret();
      await writeAdminSettings(env, [
        [ADMIN_SETTING_KEYS.totpEnabled, "1"],
        [ADMIN_SETTING_KEYS.totpSecretEnc, await encryptString(env, secret)],
      ]);

      // Confirm valid TOTP still works and refunds
      const validCode = await generateTotpCode(secret);
      const okLogin = await SELF.fetch("https://example.com/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "2001:db8:2:1::1" },
        body: JSON.stringify({ password: ADMIN_PW, totp_code: validCode }),
      });
      expect(okLogin.status).toBe(200);

      // Parallel burst of wrong TOTP codes from one /64
      const N = 20;
      const results = await Promise.all(
        Array.from({ length: N }, (_, i) =>
          SELF.fetch("https://example.com/api/admin/login", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": `2001:db8:2:2::${(i + 1).toString(16)}`,
            },
            body: JSON.stringify({
              password: ADMIN_PW,
              totp_code: String(100000 + i).slice(0, 6),
            }),
          }).then(async (r) => ({ status: r.status, body: (await r.json()) as { error: string } })),
        ),
      );

      const evaluated = results.filter((r) => r.status === 401);
      expect(evaluated.length).toBeLessThanOrEqual(LOCKOUT_MAX_ATTEMPTS);

      const after = await SELF.fetch("https://example.com/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "2001:db8:2:2::abcd" },
        body: JSON.stringify({ password: ADMIN_PW, totp_code: "000000" }),
      });
      expect(after.status).toBe(429);
      expect(((await after.json()) as { error: string }).error).toBe("account_locked");
    });

    it("caps parallel wrong current-password attempts on PUT /api/admin/security/admin at 5", async () => {
      const cookie = await setupAdminPassword();

      const N = 15;
      const results = await Promise.all(
        Array.from({ length: N }, (_, i) =>
          SELF.fetch("https://example.com/api/admin/security/admin", {
            method: "PUT",
            headers: {
              "content-type": "application/json",
              cookie,
              [ADMIN_HEADER]: "1",
              "cf-connecting-ip": `2001:db8:3:4::${(i + 1).toString(16)}`,
            },
            body: JSON.stringify({
              current_password: `wrong-current-${i}-xxxx`,
              alert_on_signin: false,
            }),
          }).then(async (r) => ({ status: r.status, body: (await r.json()) as { error: string } })),
        ),
      );

      const evaluated = results.filter((r) => r.status === 401);
      expect(evaluated.length).toBeLessThanOrEqual(LOCKOUT_MAX_ATTEMPTS);

      const after = await SELF.fetch("https://example.com/api/admin/security/admin", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          cookie,
          [ADMIN_HEADER]: "1",
          "cf-connecting-ip": "2001:db8:3:4::9999",
        },
        body: JSON.stringify({ current_password: ADMIN_PW, alert_on_signin: false }),
      });
      expect(after.status).toBe(429);
      expect(((await after.json()) as { error: string }).error).toBe("account_locked");
    });
  });

  // -------------------------------------------------------------------------
  // R7-L1: Subscriber PATCH refuses suppressed/bounced/complained reactivation
  // -------------------------------------------------------------------------
  describe("R7-L1: subscriber PATCH refuses re-activating suppressed addresses", () => {
    it("refuses 409 suppressed on project PATCH without stamping consent or changing audience", async () => {
      const ctx = await createClashContext({ withAdmin: true });
      const pid = ctx.fixture.projectA;

      const add = await ctx.adminFetch(
        `/api/admin/projects/${pid}/subscribers`,
        jsonPost({ email: "dead@example.com", status: "pending" }),
      );
      expect(add.status).toBe(201);
      const { id } = (await add.json()) as { id: string };

      await applyGlobalBounceOrComplaint(env, "dead@example.com", "bounced");
      const beforeSub = await scope(env, pid).subscriberById(id);
      expect(beforeSub?.status).toBe("bounced");
      expect(beforeSub?.confirmed_at).toBeNull();
      expect(await isSuppressed(env, "dead@example.com")).toBe(true);
      const audienceBefore = await scope(env, pid).estimateAudience("all", null);

      const patch = await ctx.adminFetch(`/api/admin/projects/${pid}/subscribers/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "subscribed" }),
      });
      expect(patch.status).toBe(409);
      expect(((await patch.json()) as { error: string }).error).toBe("suppressed");

      const afterSub = await scope(env, pid).subscriberById(id);
      expect(afterSub?.status).toBe("bounced");
      expect(afterSub?.confirmed_at).toBeNull();
      expect(afterSub?.consent_at).toBe(beforeSub?.consent_at);
      expect(await scope(env, pid).estimateAudience("all", null)).toBe(audienceBefore);

      // Non-subscribed metadata edits (e.g. name) still work
      const rename = await ctx.adminFetch(`/api/admin/projects/${pid}/subscribers/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ name: "Updated Name" }),
      });
      expect(rename.status).toBe(200);
      expect((await scope(env, pid).subscriberById(id))?.status).toBe("bounced");
    });

    it("refuses 409 suppressed on legacy PATCH /api/admin/subscribers/:sid without stamping consent", async () => {
      const ctx = await createClashContext({ withAdmin: true });
      const dflt = scope(env, "default");
      const lid = crypto.randomUUID();
      await dflt.createSubscriber({
        id: lid,
        email: "legacy-suppressed@example.com",
        name: null,
        status: "complained",
        channel: "stable",
        signupBuildChannel: "unknown",
        source: "admin",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        at: new Date().toISOString(),
      });
      await addSuppression(env, "legacy-suppressed@example.com", "complaint", null);

      const before = await dflt.subscriberById(lid);
      expect(before?.confirmed_at).toBeNull();

      const res = await ctx.adminFetch(`/api/admin/subscribers/${lid}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "subscribed" }),
      });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe("suppressed");

      const after = await dflt.subscriberById(lid);
      expect(after?.status).toBe("complained");
      expect(after?.confirmed_at).toBeNull();
      expect(after?.consent_at).toBe(before?.consent_at);
    });

    it("clash test: two projects with same email and same subscriber ID honor global suppression and project isolation", async () => {
      const ctx = await createClashContext({ withAdmin: true });
      const { projectA, projectB } = ctx.fixture;
      const sharedId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const sharedEmail = "clash-suppressed@example.com";
      const cleanId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const at = new Date().toISOString();

      for (const pid of [projectA, projectB]) {
        await scope(env, pid).createSubscriber({
          id: sharedId,
          email: sharedEmail,
          name: "Shared",
          status: "bounced",
          channel: "stable",
          signupBuildChannel: "unknown",
          source: "admin",
          signupVersion: null,
          confirmHash: null,
          confirmExpiresAt: null,
          at,
        });
      }
      // Clean (non-suppressed) subscriber in projectB only
      await scope(env, projectB).createSubscriber({
        id: cleanId,
        email: "clean-b@example.com",
        name: "Clean B",
        status: "unsubscribed",
        channel: "stable",
        signupBuildChannel: "unknown",
        source: "admin",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        at,
      });

      await addSuppression(env, sharedEmail, "bounce", null);

      // Both projects refuse PATCH -> subscribed for the globally suppressed address
      const resA = await ctx.adminFetch(`/api/admin/projects/${projectA}/subscribers/${sharedId}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "subscribed" }),
      });
      expect(resA.status).toBe(409);
      expect(((await resA.json()) as { error: string }).error).toBe("suppressed");

      const resB = await ctx.adminFetch(`/api/admin/projects/${projectB}/subscribers/${sharedId}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "subscribed" }),
      });
      expect(resB.status).toBe(409);
      expect(((await resB.json()) as { error: string }).error).toBe("suppressed");

      // Project A cannot touch Project B's subscriber
      const cross = await ctx.adminFetch(`/api/admin/projects/${projectA}/subscribers/${cleanId}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "subscribed" }),
      });
      expect(cross.status).toBe(404);

      // Non-suppressed subscriber in Project B can still be updated to subscribed
      const okB = await ctx.adminFetch(`/api/admin/projects/${projectB}/subscribers/${cleanId}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "subscribed" }),
      });
      expect(okB.status).toBe(200);
      expect((await scope(env, projectB).subscriberById(cleanId))?.status).toBe("subscribed");
    });
  });
});
