/**
 * Round-3 security audit regression tests (F5, F6, F7, F8, F9).
 * Each test fails before the corresponding fix and passes after.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env, SELF } from "cloudflare:test";
import { effectivePublicOrigin, normalizePublicOrigin, siteOrigin } from "../src/env";
import { resolveProjectEmailBase } from "../src/email-links";
import { checkConfirmationThrottle, releaseConfirmationThrottle } from "../src/ratelimit";
import {
  ADMIN_SETTING_KEYS,
  getAdminSession,
  getInstance,
  listConfigHistoryPaged,
  recordConfigHistory,
  scope,
  updateInstance,
  writeAdminSettings,
} from "../src/data";
import { issueAdminSession, verifySessionDetailed } from "../src/auth";
import { createClashContext, jsonPatch, jsonPost } from "./clash-helpers";
import { setupTestDb } from "./helpers";

describe("Security audit 3b (F5-F9)", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  // -------------------------------------------------------------------------
  // F5: public_url / SITE_ORIGIN bare-origin validation
  // -------------------------------------------------------------------------
  it("F5: normalizePublicOrigin rejects userinfo, paths, queries, fragments, and non-http schemes", async () => {
    expect(normalizePublicOrigin("https://mail.example.com")).toBe("https://mail.example.com");
    expect(normalizePublicOrigin("https://mail.example.com/")).toBe("https://mail.example.com");
    expect(normalizePublicOrigin("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");

    for (const bad of [
      "https://bydel.example.com@attacker.example",
      "https://user:pass@bydel.example.com",
      "https://bydel.example.com/base",
      "https://bydel.example.com/?x=1",
      "https://bydel.example.com/#frag",
      "javascript:alert(1)",
      "ftp://bydel.example.com",
      "not-a-url",
      "",
    ]) {
      expect(normalizePublicOrigin(bad), `expected null for ${bad}`).toBeNull();
    }

    // Placeholder https://example.com falls through to SITE_ORIGIN
    const envWithSite = { ...env, SITE_ORIGIN: "https://real.example.com/" };
    expect(siteOrigin(envWithSite)).toBe("https://real.example.com");
    expect(effectivePublicOrigin(envWithSite, "https://example.com")).toBe("https://real.example.com");
    expect(effectivePublicOrigin(envWithSite, "https://bydel.example.com@attacker.example")).toBe(
      "https://real.example.com",
    );
    expect(effectivePublicOrigin(envWithSite, "https://custom.example.com/")).toBe("https://custom.example.com");
  });

  it("F5: rejects crafted public_url across PATCH /instance, setup step 2, config import/revert, email-links, and CLI verification_uri", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const badUrls = [
      "https://bydel.example.com@attacker.example",
      "https://bydel.example.com/base?x=1",
      "https://bydel.example.com/#frag",
    ];

    // 1. PATCH /api/admin/instance rejects bad URLs and normalizes trailing slash
    for (const bad of badUrls) {
      const res = await ctx.adminFetch("/api/admin/instance", jsonPatch({ public_url: bad }));
      expect(res.status, `PATCH /instance should reject ${bad}`).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_public_url");
    }
    const okPatch = await ctx.adminFetch(
      "/api/admin/instance",
      jsonPatch({ public_url: "https://good.example.com/" }),
    );
    expect(okPatch.status).toBe(200);
    expect((await getInstance(env))?.public_url).toBe("https://good.example.com");

    // 2. Setup step 2 (POST /api/admin/setup/instance) rejects bad URLs
    await updateInstance(env, { setup_done_at: null });
    for (const bad of badUrls) {
      const res = await ctx.adminFetch(
        "/api/admin/setup/instance",
        jsonPost({ name: "My Instance", public_url: bad }),
      );
      expect(res.status, `setup/instance should reject ${bad}`).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_public_url");
    }

    // 3. Config import rejects bad instance.public_url
    const impRes = await ctx.adminFetch(
      "/api/admin/config/import",
      jsonPost({
        format: "bydel-config-v1",
        instance: { name: "Imported", public_url: "https://bydel.example.com@attacker.example" },
      }),
    );
    expect(impRes.status).toBe(400);
    const impBody = (await impRes.json()) as { problems?: { code: string }[] };
    expect(impBody.problems?.some((p) => p.code === "invalid_public_url")).toBe(true);

    // 4. Config history revert rejects a stored bad public_url with userinfo/path
    await recordConfigHistory(env, {
      projectId: null,
      entity: "instance",
      entityId: "instance",
      before: { instance: { name: "Bad", public_url: "https://bydel.example.com@attacker.example" } },
      after: { instance: { name: "Good", public_url: "https://good.example.com" } },
    });
    const latestHist = await listConfigHistoryPaged(env, { limit: 1 });
    const histId = latestHist.rows[0]!.id;
    const revRes = await ctx.adminFetch(`/api/admin/history/${histId}/revert`, jsonPost({}));
    expect(revRes.status).toBe(400);
    expect(((await revRes.json()) as { error: string }).error).toBe("invalid_public_url");

    // 5. Even if a legacy DB row contains userinfo, resolveProjectEmailBase and device/start ignore it
    await updateInstance(env, { public_url: "https://bydel.example.com@attacker.example" });
    const emailBase = await resolveProjectEmailBase(env, ctx.fixture.projectA);
    expect(emailBase.origin).not.toContain("attacker.example");

    const devRes = await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.51" },
      body: JSON.stringify({ label: "F5 test", scope: "read" }),
    });
    expect(devRes.status).toBe(200);
    const devBody = (await devRes.json()) as { verification_uri: string };
    expect(devBody.verification_uri).not.toContain("attacker.example");
  });

  // -------------------------------------------------------------------------
  // F6: confirmation throttle release safety & pre-flight check
  // -------------------------------------------------------------------------
  it("F6: releaseConfirmationThrottle is window-conditional, idempotent, and bounded across repeated failures", async () => {
    const email = "f6-reader@example.com";
    const t0 = Date.UTC(2026, 11, 14, 10, 0, 0);

    // 1. Consume in window t0, then simulate window rollover to t1 (>24h later)
    const first = await checkConfirmationThrottle(env, "proj-f6", email, t0);
    expect(first.allowed).toBe(true);
    expect(first.token).toBeDefined();

    const t1 = t0 + 90_000_000; // >24h later -> new window_start
    const second = await checkConfirmationThrottle(env, "proj-f6", email, t1);
    expect(second.allowed).toBe(true);

    // Releasing stale token from t0 must NOT decrement the t1 window
    await releaseConfirmationThrottle(env, first.token, t1);
    const blockedAfterStaleRelease = await checkConfirmationThrottle(env, "proj-f6", email, t1 + 1000);
    expect(blockedAfterStaleRelease.allowed).toBe(false);

    // 2. Idempotent release: calling release twice on the same token returns false the second time
    const firstRelease = await releaseConfirmationThrottle(env, second.token, t1 + 2000);
    expect(firstRelease).toBe(true);
    const duplicateRelease = await releaseConfirmationThrottle(env, second.token, t1 + 3000);
    expect(duplicateRelease).toBe(false);

    // 3. Repeated failing sends cannot grant unlimited attempts (refund cap = 2 per 24h)
    const email2 = "f6-repeat@example.com";
    let refundedCount = 0;
    for (let i = 0; i < 5; i++) {
      const attempt = await checkConfirmationThrottle(env, "proj-f6", email2, t0 + i * 1000);
      if (!attempt.allowed) break;
      const didRefund = await releaseConfirmationThrottle(env, attempt.token, t0 + i * 1000 + 500);
      if (didRefund) refundedCount++;
    }
    expect(refundedCount).toBe(2);
    const blockedAfterCap = await checkConfirmationThrottle(env, "proj-f6", email2, t0 + 10_000);
    expect(blockedAfterCap.allowed).toBe(false);
  });

  it("F6: unconfigured project (no sender) does not consume-then-refund throttle buckets in a loop", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const createRes = await ctx.adminFetch(
      "/api/admin/projects",
      jsonPost({ id: "f6-nosender", name: "No Sender Proj", preset: "newsletter" }),
    );
    expect(createRes.status).toBe(201);

    for (let i = 0; i < 3; i++) {
      const res = await SELF.fetch("https://example.com/p/f6-nosender/v1/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": `198.51.100.${60 + i}` },
        body: JSON.stringify({
          email: "nosender@example.com",
          platform: "website",
          source: "website",
          started_at: Date.now() - 10_000,
        }),
      });
      expect(res.status).toBe(200);
    }

    // No ct:* or ctr:* throttle rows should have been created by a deterministically unconfigured project
    const rows = await env.DB.prepare(
      "SELECT bucket FROM rate_limits WHERE bucket LIKE 'ct:%' OR bucket LIKE 'ctr:%'",
    ).all<{ bucket: string }>();
    expect(rows.results ?? []).toHaveLength(0);
    expect(await scope(env, "f6-nosender").listOutbox(10)).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // F7: CLI device/start validation, per-IP pending cap, and label hygiene
  // -------------------------------------------------------------------------
  it("F7: device/start validates project_id and scope, caps pending codes per IP, and sanitizes labels", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    // Invalid project_id syntax -> 400 invalid_project_slug (no existence check at unauthenticated start)
    const badSlug = await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.70" },
      body: JSON.stringify({ label: "Spoof", project_id: "INVALID SLUG!", scope: "read" }),
    });
    expect(badSlug.status).toBe(400);
    expect(((await badSlug.json()) as { error: string }).error).toBe("invalid_project_slug");

    // Syntax-valid unknown project_id -> 200 at unauthenticated start (no slug enumeration), 404 at authenticated approve
    const unknownProjStart = await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.71" },
      body: JSON.stringify({ label: "Spoof", project_id: "does-not-exist", scope: "read" }),
    });
    expect(unknownProjStart.status).toBe(200);
    const unknownProjBody = (await unknownProjStart.json()) as { user_code: string };
    const unknownProjApprove = await ctx.adminFetch("/api/admin/cli-auth/device/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_code: unknownProjBody.user_code, project_id: "does-not-exist", scope: "read" }),
    });
    expect(unknownProjApprove.status).toBe(404);
    expect(((await unknownProjApprove.json()) as { error: string }).error).toBe("unknown_project");

    // Invalid scope -> 400 invalid_scope
    const badScope = await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.72" },
      body: JSON.stringify({ label: "Spoof", scope: "superadmin" }),
    });
    expect(badScope.status).toBe(400);
    expect(((await badScope.json()) as { error: string }).error).toBe("invalid_scope");

    // Per-IP pending cap: 3 allowed, 4th blocked with 429 rate_limited
    const longLabel = "Line1\nLine2\t" + "A".repeat(120);
    for (let i = 0; i < 3; i++) {
      const okRes = await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.73" },
        body: JSON.stringify({ label: longLabel, scope: "read", project_id: ctx.fixture.projectA }),
      });
      expect(okRes.status).toBe(200);
    }
    const capped = await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.73" },
      body: JSON.stringify({ label: "Fourth attempt", scope: "read" }),
    });
    expect(capped.status).toBe(429);
    expect(Number(capped.headers.get("retry-after"))).toBeGreaterThan(0);

    // Label is length-capped (<=80) and stripped of control chars in /cli-auth/pending
    const pendRes = await ctx.adminFetch("/api/admin/cli-auth/pending");
    expect(pendRes.status).toBe(200);
    const pendBody = (await pendRes.json()) as { pending: { label: string }[] };
    expect(pendBody.pending.length).toBeGreaterThanOrEqual(3);
    for (const row of pendBody.pending) {
      expect(row.label.length).toBeLessThanOrEqual(80);
      expect(row.label).not.toMatch(/[\r\n\t]/);
    }
  });

  // -------------------------------------------------------------------------
  // F8: lowering session_absolute_sec takes effect immediately on existing sessions
  // -------------------------------------------------------------------------
  it("F8: lowering session_absolute_sec immediately expires and revokes existing sessions older than the new bound", async () => {
    const tCreated = 1_800_000_000;
    const req = new Request("https://example.com/api/admin/login", {
      headers: { "cf-connecting-ip": "198.51.100.88", "user-agent": "TestBrowser/1.0" },
    });
    const issued = await issueAdminSession(env, req, 1, {
      nowSec: tCreated,
    });

    // 2 hours later, session is still active under the 30-day policy
    const tTwoHoursLater = tCreated + 7_200;
    const beforeLower = await verifySessionDetailed(env, issued.token, 1, {
      nowSec: tTwoHoursLater,
      touch: true,
    });
    expect(beforeLower.valid).toBe(true);

    // Operator lowers session_absolute_sec to 1 hour (3600s) during an incident
    await writeAdminSettings(env, [[ADMIN_SETTING_KEYS.sessionAbsoluteSec, "3600"]]);

    // Same existing session is now rejected and revoked, even though it was just touched (not idle)
    const afterLower = await verifySessionDetailed(env, issued.token, 1, {
      nowSec: tTwoHoursLater + 10,
      touch: false,
    });
    expect(afterLower.valid).toBe(false);
    expect(afterLower.reason).toBe("expired_absolute");

    const row = await getAdminSession(env, issued.jti);
    expect(row?.revoked_at).not.toBeNull();
  });

  // -------------------------------------------------------------------------
  // F9: own-property lookups prevent Object.prototype leaks
  // -------------------------------------------------------------------------
  it("F9: prototype keys (?bydel=constructor, event=constructor, ?period=constructor) do not hit Object.prototype", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    // 1. Hosted subscribe page ?bydel=constructor and ?bydel=__proto__
    for (const key of ["constructor", "__proto__", "toString"]) {
      const res = await SELF.fetch(`https://example.com/p/${ctx.fixture.projectA}/subscribe?bydel=${key}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toContain("function Object()");
      expect(html).not.toContain("[object Object]");
      expect(html).not.toContain("function toString()");
    }

    // 2. Public v1/events rejects prototype property names as invalid_event
    for (const key of ["constructor", "toString", "__proto__"]) {
      const res = await SELF.fetch(`https://example.com/p/${ctx.fixture.projectA}/v1/events`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.81" },
        body: JSON.stringify({
          install_id: "install-f9-1234",
          event: key,
          platform: "website",
        }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_event");
    }

    // 3. Admin email overview ?period=constructor falls back cleanly without prototype hit
    const emailRes = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/email/overview?period=constructor`);
    expect(emailRes.status).toBe(200);
  });
});
