// Regression tests for independent security audit findings (1, 2, 3, 5):
// 1. [M] Pending/approved CLI PKCE auth codes and device codes revoked on password change and logout-all
//    (while logout-all with revoke_tokens: false preserves them).
// 2. [M] confirmPost checks global isSuppressed before transitioning a pending subscriber to subscribed.
// 3. [L] importConfig validates reply_to on imported senders and categories.
// 5. [L] Unauthenticated /cli-auth/device/start validates slug syntax only (no project enumeration),
//    while authenticated /cli-auth/device/approve enforces project existence.

import { beforeEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { ADMIN_HEADER } from "../src/http";
import { addSuppression, scope } from "../src/data";
import { pkceS256Challenge } from "../src/routes/cli-auth";
import { exportConfig, importConfig } from "../src/admin-config-io";
import { createClashContext } from "./clash-helpers";
import { firstRunCode, setupTestDb } from "./helpers";

const PW_1 = "audit9-admin-password-one-2026!";
const PW_2 = "audit9-admin-password-two-2026!";

function extractCookie(res: Response): string {
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function loginFreshAdmin(ip = "198.51.100.91"): Promise<string> {
  const code = await firstRunCode();
  const first = await SELF.fetch("https://example.com/api/admin/login", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ password: code }),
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
    body: JSON.stringify({ current_password: code, new_password: PW_1 }),
  });
  expect(changed.status).toBe(200);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM admin_login_attempts"),
    env.DB.prepare("DELETE FROM rate_limits"),
  ]);
  return extractCookie(changed);
}

async function createPkceCode(cookie: string, label: string): Promise<{
  code: string;
  verifier: string;
  state: string;
  redirectUri: string;
}> {
  const verifier = "audit9-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
  const challenge = await pkceS256Challenge(verifier);
  const state = "audit9-state-1234567890abcdef";
  const redirectUri = "http://127.0.0.1:43210/callback";
  const res = await SELF.fetch("https://example.com/api/admin/cli-auth/approve", {
    method: "POST",
    headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
    body: JSON.stringify({
      redirect_uri: redirectUri,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      label,
      scope: "admin",
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { code: string };
  return { code: body.code, verifier, state, redirectUri };
}

async function startDeviceCode(ip: string, label: string): Promise<{
  device_code: string;
  user_code: string;
}> {
  const res = await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ label, scope: "admin" }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { device_code: string; user_code: string };
}

function extractConfirmTokenFromOutbox(body: string): string {
  const m = /\/subscribe\/confirm\?t=([A-Za-z0-9._~-]+)/.exec(body);
  if (!m) throw new Error("No confirmation link found in outbox body");
  return m[1]!;
}

describe("Independent security audit fixes", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM settings WHERE substr(key, 1, 6) = 'admin_'"),
      env.DB.prepare("DELETE FROM admin_recovery_codes"),
      env.DB.prepare("DELETE FROM admin_sessions"),
      env.DB.prepare("DELETE FROM admin_tokens"),
      env.DB.prepare("DELETE FROM admin_cli_auth_codes"),
      env.DB.prepare("DELETE FROM admin_cli_device_codes"),
      env.DB.prepare("DELETE FROM admin_login_attempts"),
      env.DB.prepare("DELETE FROM rate_limits"),
    ]);
  });

  // -------------------------------------------------------------------------
  // Finding 1 [M]: CLI PKCE auth codes and device codes revoked on password
  // change and global logout ("Log out everywhere")
  // -------------------------------------------------------------------------
  describe("Finding 1: CLI PKCE and device code revocation on password change & logout-all", () => {
    it("revokes unused PKCE codes, pending device codes, and approved device codes on password change", async () => {
      const cookie = await loginFreshAdmin();
      const pkce = await createPkceCode(cookie, "PKCE before pw rotate");
      const approvedDev = await startDeviceCode("198.51.100.11", "Approved dev");
      const pendingDev = await startDeviceCode("198.51.100.12", "Pending dev");

      const approveRes = await SELF.fetch("https://example.com/api/admin/cli-auth/device/approve", {
        method: "POST",
        headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
        body: JSON.stringify({ user_code: approvedDev.user_code, scope: "admin", label: "Approved dev" }),
      });
      expect(approveRes.status).toBe(200);

      // Rotate admin password
      const rotateRes = await SELF.fetch("https://example.com/api/admin/password", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          [ADMIN_HEADER]: "1",
          "cf-connecting-ip": "198.51.100.91",
        },
        body: JSON.stringify({ current_password: PW_1, new_password: PW_2 }),
      });
      expect(rotateRes.status).toBe(200);
      const newCookie = extractCookie(rotateRes);

      // PKCE code exchange must fail immediately with code_expired
      const exchRes = await SELF.fetch("https://example.com/api/admin/cli-auth/exchange", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.13" },
        body: JSON.stringify({
          code: pkce.code,
          code_verifier: pkce.verifier,
          state: pkce.state,
          redirect_uri: pkce.redirectUri,
        }),
      });
      expect(exchRes.status).toBe(400);
      expect(((await exchRes.json()) as { error: string }).error).toBe("code_expired");

      // Approved device code poll must fail immediately with expired_token (never mints a token)
      const pollApproved = await SELF.fetch("https://example.com/api/admin/cli-auth/device/poll", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.14" },
        body: JSON.stringify({ device_code: approvedDev.device_code }),
      });
      expect(pollApproved.status).toBe(400);
      expect(((await pollApproved.json()) as { error: string }).error).toBe("expired_token");

      // Pending device code poll must fail immediately with expired_token
      const pollPending = await SELF.fetch("https://example.com/api/admin/cli-auth/device/poll", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.15" },
        body: JSON.stringify({ device_code: pendingDev.device_code }),
      });
      expect(pollPending.status).toBe(400);
      expect(((await pollPending.json()) as { error: string }).error).toBe("expired_token");

      // Pending device code can no longer be approved even with the new session
      const lateApprove = await SELF.fetch("https://example.com/api/admin/cli-auth/device/approve", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: newCookie, [ADMIN_HEADER]: "1" },
        body: JSON.stringify({ user_code: pendingDev.user_code, scope: "read" }),
      });
      expect(lateApprove.status).toBe(410);
      expect(((await lateApprove.json()) as { error: string }).error).toBe("expired_token");

      // /cli-auth/pending no longer lists the revoked code
      const pendRes = await SELF.fetch("https://example.com/api/admin/cli-auth/pending", {
        headers: { cookie: newCookie },
      });
      expect(pendRes.status).toBe(200);
      const pendBody = (await pendRes.json()) as { pending: { user_code: string }[] };
      expect(pendBody.pending).toHaveLength(0);
    });

    it("revokes CLI PKCE and device codes on logout-all by default, but keeps them when revoke_tokens is false", async () => {
      const cookie = await loginFreshAdmin();

      // Case A: logout-all with revoke_tokens: false keeps PKCE and device codes usable
      const pkceKeep = await createPkceCode(cookie, "PKCE kept");
      const devKeep = await startDeviceCode("198.51.100.21", "Dev kept");
      const approveKeep = await SELF.fetch("https://example.com/api/admin/cli-auth/device/approve", {
        method: "POST",
        headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
        body: JSON.stringify({ user_code: devKeep.user_code, scope: "read", label: "Dev kept" }),
      });
      expect(approveKeep.status).toBe(200);

      const logoutKeep = await SELF.fetch("https://example.com/api/admin/logout-all", {
        method: "POST",
        headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
        body: JSON.stringify({ keep_current: true, revoke_tokens: false }),
      });
      expect(logoutKeep.status).toBe(200);
      const cookie2 = extractCookie(logoutKeep);

      const exchKeep = await SELF.fetch("https://example.com/api/admin/cli-auth/exchange", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.22" },
        body: JSON.stringify({
          code: pkceKeep.code,
          code_verifier: pkceKeep.verifier,
          state: pkceKeep.state,
          redirect_uri: pkceKeep.redirectUri,
        }),
      });
      expect(exchKeep.status).toBe(200);
      expect(((await exchKeep.json()) as { token: string }).token).toMatch(/^bydel_at_/);

      const pollKeep = await SELF.fetch("https://example.com/api/admin/cli-auth/device/poll", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.23" },
        body: JSON.stringify({ device_code: devKeep.device_code }),
      });
      expect(pollKeep.status).toBe(200);
      expect(((await pollKeep.json()) as { token: string }).token).toMatch(/^bydel_at_/);

      // Case B: logout-all with default revoke_tokens (true) revokes all PKCE and device codes
      const pkceRevoke = await createPkceCode(cookie2, "PKCE revoked");
      const devRevokeApproved = await startDeviceCode("198.51.100.24", "Dev approved revoked");
      const devRevokePending = await startDeviceCode("198.51.100.25", "Dev pending revoked");

      const approveRev = await SELF.fetch("https://example.com/api/admin/cli-auth/device/approve", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookie2, [ADMIN_HEADER]: "1" },
        body: JSON.stringify({ user_code: devRevokeApproved.user_code, scope: "read" }),
      });
      expect(approveRev.status).toBe(200);

      const logoutAll = await SELF.fetch("https://example.com/api/admin/logout-all", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookie2, [ADMIN_HEADER]: "1" },
        body: JSON.stringify({}),
      });
      expect(logoutAll.status).toBe(200);

      const exchRev = await SELF.fetch("https://example.com/api/admin/cli-auth/exchange", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.26" },
        body: JSON.stringify({
          code: pkceRevoke.code,
          code_verifier: pkceRevoke.verifier,
          state: pkceRevoke.state,
          redirect_uri: pkceRevoke.redirectUri,
        }),
      });
      expect(exchRev.status).toBe(400);
      expect(((await exchRev.json()) as { error: string }).error).toBe("code_expired");

      const pollRevApproved = await SELF.fetch("https://example.com/api/admin/cli-auth/device/poll", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.27" },
        body: JSON.stringify({ device_code: devRevokeApproved.device_code }),
      });
      expect(pollRevApproved.status).toBe(400);
      expect(((await pollRevApproved.json()) as { error: string }).error).toBe("expired_token");

      const pollRevPending = await SELF.fetch("https://example.com/api/admin/cli-auth/device/poll", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.28" },
        body: JSON.stringify({ device_code: devRevokePending.device_code }),
      });
      expect(pollRevPending.status).toBe(400);
      expect(((await pollRevPending.json()) as { error: string }).error).toBe("expired_token");
    });
  });

  // -------------------------------------------------------------------------
  // Finding 2 [M]: confirmPost checks global isSuppressed before confirming
  // -------------------------------------------------------------------------
  describe("Finding 2: confirmPost enforces global suppression", () => {
    it("rejects confirmation with generic 400 when a pending subscriber was suppressed via another project or admin", async () => {
      const ctx = await createClashContext({ withAdmin: true });
      const projA = ctx.fixture.projectA;
      const projB = ctx.fixture.projectB;
      const dbA = scope(env, projA);

      // 1. User signs up on Project A (pending, receives confirm token in outbox)
      const suppressedEmail = "suppressed-before-confirm@example.com";
      const subRes = await SELF.fetch(`https://example.com/p/${projA}/v1/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.31" },
        body: JSON.stringify({ email: suppressedEmail, name: "Pending Reader", source: "website" }),
      });
      expect(subRes.status).toBe(200);

      const outboxA = await dbA.listOutbox(20);
      const confirmSummary = outboxA.find((m) => m.to_address === suppressedEmail && m.purpose === "confirm");
      expect(confirmSummary).toBeTruthy();
      const confirmMail = (await dbA.getOutboxItem(confirmSummary!.id))!;
      const token = extractConfirmTokenFromOutbox(confirmMail.text);

      // 2. Before clicking confirm, address is globally suppressed via another project (status remains pending on Project A)
      await addSuppression(env, suppressedEmail, "bounce", projB);

      // 3. Submitting POST /subscribe/confirm must return generic 400 invalid page and keep status pending
      const confirmRes = await SELF.fetch(`https://example.com/p/${projA}/subscribe/confirm`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": "198.51.100.32",
        },
        body: new URLSearchParams({ t: token }).toString(),
      });
      expect(confirmRes.status).toBe(400);
      const htmlBody = await confirmRes.text();
      expect(htmlBody.toLowerCase()).not.toContain("suppressed");
      expect(htmlBody).not.toContain("/manage?t=");

      const afterRow = await dbA.subscriberByEmail(suppressedEmail);
      expect(afterRow?.status).toBe("pending");
      expect(afterRow?.confirmed_at).toBeNull();

      // 4. Also verify manual admin suppression blocks confirmation
      const adminSuppressedEmail = "admin-suppressed-before-confirm@example.com";
      const subRes2 = await SELF.fetch(`https://example.com/p/${projA}/v1/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.33" },
        body: JSON.stringify({ email: adminSuppressedEmail, source: "website" }),
      });
      expect(subRes2.status).toBe(200);
      const outboxA2 = await dbA.listOutbox(20);
      const confirmSummary2 = outboxA2.find((m) => m.to_address === adminSuppressedEmail && m.purpose === "confirm");
      const confirmMail2 = (await dbA.getOutboxItem(confirmSummary2!.id))!;
      const token2 = extractConfirmTokenFromOutbox(confirmMail2.text);

      await addSuppression(env, adminSuppressedEmail, "manual", null);

      const confirmRes2 = await SELF.fetch(`https://example.com/p/${projA}/subscribe/confirm`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": "198.51.100.34",
        },
        body: new URLSearchParams({ t: token2 }).toString(),
      });
      expect(confirmRes2.status).toBe(400);
      expect((await dbA.subscriberByEmail(adminSuppressedEmail))?.status).toBe("pending");

      // 5. Unsuppressed subscriber still confirms normally
      const okEmail = "normal-confirm-ok@example.com";
      const subOk = await SELF.fetch(`https://example.com/p/${projA}/v1/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.35" },
        body: JSON.stringify({ email: okEmail, source: "website" }),
      });
      expect(subOk.status).toBe(200);
      const outboxA3 = await dbA.listOutbox(20);
      const confirmSummary3 = outboxA3.find((m) => m.to_address === okEmail && m.purpose === "confirm");
      const confirmMail3 = (await dbA.getOutboxItem(confirmSummary3!.id))!;
      const token3 = extractConfirmTokenFromOutbox(confirmMail3.text);

      const confirmOkForm = await SELF.fetch(`https://example.com/p/${projA}/subscribe/confirm`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": "198.51.100.37",
        },
        body: new URLSearchParams({ t: token3 }).toString(),
      });
      expect(confirmOkForm.status).toBe(200);
      const okRow = await dbA.subscriberByEmail(okEmail);
      expect(okRow?.status).toBe("subscribed");
      expect(okRow?.confirmed_at).not.toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // Finding 3 [L]: importConfig validates reply_to on senders and categories
  // -------------------------------------------------------------------------
  describe("Finding 3: importConfig reply_to validation", () => {
    it("rejects malformed or CR/LF reply_to on imported senders and categories and accepts valid ones", async () => {
      const ctx = await createClashContext({ withAdmin: true });
      const exported = await exportConfig(env);
      const baseBundle = JSON.parse(JSON.stringify(exported)) as {
        projects: Array<{
          id: string;
          senders: Array<Record<string, unknown>>;
          categories: Array<Record<string, unknown>>;
        }>;
      };
      const proj = baseBundle.projects.find((p) => p.id === ctx.fixture.projectA)!;
      expect(proj.senders.length).toBeGreaterThan(0);
      expect(proj.categories.length).toBeGreaterThan(0);

      // Sender with CRLF in reply_to -> rejected
      const badSenderCrlf = structuredClone(baseBundle);
      badSenderCrlf.projects.find((p) => p.id === ctx.fixture.projectA)!.senders[0]!.reply_to =
        "reply@example.com\r\nBcc: evil@example.com";
      const res1 = await importConfig(env, badSenderCrlf);
      expect(res1.ok).toBe(false);
      if (!res1.ok) {
        expect(res1.problems.some((p) => p.code === "invalid_reply_to" && p.path.includes(".senders[0].reply_to"))).toBe(
          true,
        );
      }

      // Sender with malformed email in reply_to -> rejected
      const badSenderEmail = structuredClone(baseBundle);
      badSenderEmail.projects.find((p) => p.id === ctx.fixture.projectA)!.senders[0]!.reply_to = "not-an-email";
      const res2 = await importConfig(env, badSenderEmail);
      expect(res2.ok).toBe(false);
      if (!res2.ok) {
        expect(res2.problems.some((p) => p.code === "invalid_reply_to" && p.path.includes(".senders[0].reply_to"))).toBe(
          true,
        );
      }

      // Category with CRLF in reply_to -> rejected
      const badCatCrlf = structuredClone(baseBundle);
      badCatCrlf.projects.find((p) => p.id === ctx.fixture.projectA)!.categories[0]!.reply_to =
        "cat@example.com\nX-Injected: 1";
      const res3 = await importConfig(env, badCatCrlf);
      expect(res3.ok).toBe(false);
      if (!res3.ok) {
        expect(
          res3.problems.some((p) => p.code === "invalid_reply_to" && p.path.includes(".categories[0].reply_to")),
        ).toBe(true);
      }

      // Category with malformed email in reply_to -> rejected
      const badCatEmail = structuredClone(baseBundle);
      badCatEmail.projects.find((p) => p.id === ctx.fixture.projectA)!.categories[0]!.reply_to =
        "a@example.com, b@example.com";
      const res4 = await importConfig(env, badCatEmail);
      expect(res4.ok).toBe(false);
      if (!res4.ok) {
        expect(
          res4.problems.some((p) => p.code === "invalid_reply_to" && p.path.includes(".categories[0].reply_to")),
        ).toBe(true);
      }

      // Valid reply_to values succeed and are normalized
      const goodBundle = structuredClone(baseBundle);
      const goodProj = goodBundle.projects.find((p) => p.id === ctx.fixture.projectA)!;
      goodProj.senders[0]!.reply_to = "  Replies@Example.COM  ";
      goodProj.categories[0]!.reply_to = "Cat-Reply@Example.com";
      const resOk = await importConfig(env, goodBundle);
      expect(resOk.ok).toBe(true);

      const dbA = scope(env, ctx.fixture.projectA);
      const sender = await dbA.getSender(String(goodProj.senders[0]!.id));
      const cat = await dbA.getCategory(String(goodProj.categories[0]!.id));
      expect(sender?.reply_to).toBe("replies@example.com");
      expect(cat?.reply_to).toBe("cat-reply@example.com");
    });
  });

  // -------------------------------------------------------------------------
  // Finding 5 [L]: Unauthenticated /device/start does not enumerate projects
  // -------------------------------------------------------------------------
  describe("Finding 5: device/start avoids project slug enumeration", () => {
    it("validates slug syntax at /device/start, returns 200 for unknown valid slugs, and rejects at authenticated /device/approve", async () => {
      const ctx = await createClashContext({ withAdmin: true });

      // Invalid slug syntax -> 400 invalid_project_slug
      const invalidSlugs = ["BAD_SLUG", "../escape", "a", "has space"];
      for (let i = 0; i < invalidSlugs.length; i++) {
        const invalidSlug = invalidSlugs[i]!;
        const res = await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": `198.51.100.${60 + i}` },
          body: JSON.stringify({ label: "CLI", scope: "read", project_id: invalidSlug }),
        });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toBe("invalid_project_slug");
      }

      // Syntax-valid unknown project -> 200 (indistinguishable from an existing project)
      const unknownStart = await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.52" },
        body: JSON.stringify({ label: "CLI", scope: "read", project_id: "ghost-project" }),
      });
      expect(unknownStart.status).toBe(200);
      const unknownBody = (await unknownStart.json()) as {
        ok: boolean;
        device_code: string;
        user_code: string;
        verification_uri_complete: string;
      };
      expect(unknownBody.ok).toBe(true);
      expect(unknownBody.verification_uri_complete).toContain("project=ghost-project");

      // Authenticated approval for the unknown project fails cleanly with 404 unknown_project
      const approveUnknown = await ctx.adminFetch("/api/admin/cli-auth/device/approve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          user_code: unknownBody.user_code,
          scope: "read",
          project_id: "ghost-project",
        }),
      });
      expect(approveUnknown.status).toBe(404);
      expect(((await approveUnknown.json()) as { error: string }).error).toBe("unknown_project");

      // Authenticated approval for an existing project succeeds
      const knownStart = await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.53" },
        body: JSON.stringify({ label: "CLI", scope: "read", project_id: ctx.fixture.projectA }),
      });
      expect(knownStart.status).toBe(200);
      const knownBody = (await knownStart.json()) as { user_code: string };

      const approveKnown = await ctx.adminFetch("/api/admin/cli-auth/device/approve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          user_code: knownBody.user_code,
          scope: "read",
          project_id: ctx.fixture.projectA,
        }),
      });
      expect(approveKnown.status).toBe(200);
    });
  });
});
