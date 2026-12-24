import { beforeEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { DEFAULT_PROJECT_CONFIG } from "../src/config";
import { addProjectHost, addSuppression, createProject, scope } from "../src/data";
import { checkPublicRateLimit } from "../src/ratelimit";
import { hashApiKey } from "../src/send-api";
import { legacyLinkToken, linkToken, newConfirmToken, nonceHash, parseConfirmToken, parseLinkToken, randomNonce } from "../src/tokens";
import { seedClashProjects, setupTestDb } from "./helpers";

function ipHeaders(ip: string, extra: Record<string, string> = {}): Record<string, string> {
  return { "cf-connecting-ip": ip, ...extra };
}

describe("public API v1, tokens, CORS, rate limits, pages, and clash isolation", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  // -------------------------------------------------------------------------
  // 1. GET /{p}/v1/config + ETag / 304
  // -------------------------------------------------------------------------
  it("serves GET /v1/config on both custom host and /p/<slug>/ with ETag and 304", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);
    await dbA.setPageText("prompt", "prompt_heading", "Alpha News");
    await dbA.createCategory({
      id: "security",
      type: "important",
      label: "Security",
      description: "Critical notices",
      senderId: clash.sharedSenderId,
      layoutId: "default",
    });

    const hostRes = await SELF.fetch("https://alpha.example.com/v1/config", {
      headers: ipHeaders("10.0.1.1"),
    });
    expect(hostRes.status).toBe(200);
    expect(hostRes.headers.get("cache-control")).toBe("public, max-age=300");
    expect(hostRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(hostRes.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    const etag = hostRes.headers.get("etag");
    expect(etag).toBeTruthy();

    const body = (await hostRes.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.api_version).toBe(1);
    expect(body.hosted_subscribe_url).toBe("https://alpha.example.com/subscribe");
    expect((body.project as { id: string }).id).toBe(clash.projectA);
    // Important categories must NOT leak into topics
    const topics = body.topics as { id: string }[];
    expect(topics.map((t) => t.id)).toEqual(["updates"]);
    expect((body.texts as Record<string, string>).prompt_heading).toBe("Alpha News");
    expect(body.prompt_policy).toEqual({
      first_ask_after_days: 0,
      reask_after_days: 30,
      max_asks: 2,
    });
    expect(body.confirmation).toEqual({ app: true, website: true, hosted_page: true });

    // Conditional request with matching ETag returns 304 with empty body
    const notMod = await SELF.fetch("https://alpha.example.com/v1/config", {
      headers: ipHeaders("10.0.1.1", { "if-none-match": etag! }),
    });
    expect(notMod.status).toBe(304);
    expect(await notMod.text()).toBe("");
    expect(notMod.headers.get("etag")).toBe(etag);

    // Path form returns path-form hosted_subscribe_url
    const pathRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/config`, {
      headers: ipHeaders("10.0.1.1"),
    });
    expect(pathRes.status).toBe(200);
    const pathBody = (await pathRes.json()) as { hosted_subscribe_url: string };
    expect(pathBody.hosted_subscribe_url).toBe(`https://bydel.example.com/p/${clash.projectA}/subscribe`);
  });

  // -------------------------------------------------------------------------
  // 2. Subscribe validation, single vs double opt-in, rule 11.4.7, honeypot, Turnstile
  // -------------------------------------------------------------------------
  it("validates subscribe against project config and handles double/single opt-in & rule 11.4.7", async () => {
    const singleConfig = {
      ...structuredClone(DEFAULT_PROJECT_CONFIG),
      confirmation: {
        default: "off" as const,
        website: "on" as const,
        hosted_page: "inherit" as const,
        app: "off" as const,
        api: "inherit" as const,
        attack_fallback: true,
      },
      platforms: ["linux", "android"],
    };
    await createProject(env, {
      id: "single-proj",
      name: "Single Proj",
      status: "active",
      config: JSON.stringify(singleConfig),
    });
    const db = scope(env, "single-proj");
    await db.createSender({
      id: "default",
      label: "Default",
      fromName: "Single",
      fromAddress: "news@example.com",
    });
    await db.createLayout({
      id: "default",
      name: "Default",
      html: "{{content}}<a href=\"{{unsubscribe_url}}\">Unsub</a>{{footer_address}}",
      text: "{{content}}",
    });
    await db.createCategory({ id: "updates", type: "topic", label: "Updates", senderId: "default", layoutId: "default" });
    await db.createCategory({ id: "promos", type: "topic", label: "Promos", senderId: "default", layoutId: "default" });
    await db.createCategory({ id: "notices", type: "important", label: "Notices", senderId: "default", layoutId: "default" });

    const rawAppKey = "bydel_sk_test_public_v1_app_single_opt_in";
    await db.createApiKey({
      id: "k-app-1",
      label: "App key",
      keyPrefix: rawAppKey.slice(0, 16),
      keyHash: await hashApiKey(rawAppKey),
      categories: [],
      permissions: ["subscribers"],
    });

    const post = (payload: unknown, extraHeaders: Record<string, string> = {}, ip = "10.0.2.1") =>
      SELF.fetch("https://bydel.example.com/p/single-proj/v1/subscribe", {
        method: "POST",
        headers: ipHeaders(ip, { "content-type": "application/json", ...extraHeaders }),
        body: JSON.stringify(payload),
      });

    // Validation errors (BUG-12: include human-readable message alongside error code)
    // Use a separate IP for the 7 validation error probes so the happy-path assertions below
    // do not share the same 10/hr pre-validation rate-limit bucket (#8).
    expect((await (await post({ email: "bad" }, {}, "10.0.2.2")).json())).toEqual({
      ok: false,
      error: "invalid_email",
      message: "Enter a valid email address.",
    });
    const badJsonRes = await SELF.fetch("https://bydel.example.com/p/single-proj/v1/subscribe", {
      method: "POST",
      headers: ipHeaders("10.0.2.99", { "content-type": "application/json" }),
      body: "not json",
    });
    expect(badJsonRes.status).toBe(400);
    expect(await badJsonRes.json()).toEqual({
      ok: false,
      error: "invalid_body",
      message: "Invalid request body.",
    });
    expect((await (await post({ email: "ok@example.com", name: "Bad\nName" }, {}, "10.0.2.2")).json())).toEqual({
      ok: false,
      error: "invalid_name",
      message: "Enter your name.",
    });
    expect((await (await post({ email: "ok@example.com", channel: "nonexistent" }, {}, "10.0.2.2")).json())).toMatchObject({
      ok: false,
      error: "invalid_channel",
    });
    expect((await (await post({ email: "ok@example.com", topics: ["notices"] }, {}, "10.0.2.2")).json())).toMatchObject({
      ok: false,
      error: "invalid_topics",
    });
    expect((await (await post({ email: "ok@example.com", install_id: "short" }, {}, "10.0.2.2")).json())).toMatchObject({
      ok: false,
      error: "invalid_install_id",
    });
    expect((await (await post({ email: "ok@example.com", platform: "ios" }, {}, "10.0.2.2")).json())).toMatchObject({
      ok: false,
      error: "invalid_platform",
    });

    // Hosted page error display (BUG-12: specific reason shown on hosted page and no-JS error page)
    const noJsBad = await SELF.fetch("https://bydel.example.com/p/single-proj/v1/subscribe", {
      method: "POST",
      headers: ipHeaders("10.0.2.2", {
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html",
      }),
      body: new URLSearchParams({ email: "not-an-email" }).toString(),
    });
    expect(noJsBad.status).toBe(400);
    expect(await noJsBad.text()).toContain("Enter a valid email address.");

    const hostedWithErr = await SELF.fetch("https://bydel.example.com/p/single-proj/subscribe?bydel=invalid_email");
    expect(hostedWithErr.status).toBe(200);
    expect(await hostedWithErr.text()).toContain("Enter a valid email address.");

    // Authenticated app signup (confirmation.app = "off" with project API key) -> immediate subscribed, next: "done", topic opt-out saved
    const appRes = await post(
      {
        email: "fast@example.com",
        platform: "linux",
        source: "app",
        version: "2.0.0-beta.1",
        topics: ["updates"],
        install_id: "inst-fast-12345678",
      },
      { authorization: `Bearer ${rawAppKey}` },
    );
    expect(appRes.status).toBe(200);
    // It named an install, so the reply also carries the token that can undo the sign-up (16.8).
    expect(await appRes.json()).toEqual({
      ok: true,
      next: "done",
      signup_token: expect.stringMatching(/^v1\.single-proj\./),
    });
    const sub = await db.subscriberByEmail("fast@example.com");
    expect(sub?.status).toBe("subscribed");
    expect(sub?.channel).toBe("beta");
    expect(sub?.consent_method).toBe("single_opt_in");
    expect(await db.listSubscriberOptedOutTopics(sub!.id)).toEqual(["promos"]);

    // Website signup (confirmation.website = "on") -> pending, next: "check_email"
    const webRes = await post({ email: "web@example.com", source: "website" });
    expect(webRes.status).toBe(200);
    expect(await webRes.json()).toEqual({ ok: true, next: "check_email" });
    expect((await db.subscriberByEmail("web@example.com"))?.status).toBe("pending");

    // Rule 11.4.7: unsubscribe fast@example.com, then re-subscribing via app (confirmation off)
    // MUST still require confirmation email (next: "check_email")!
    await db.unsubscribeSubscriber(sub!.id, new Date().toISOString());
    const resub = await post({ email: "fast@example.com", source: "app" });
    expect(resub.status).toBe(200);
    expect(await resub.json()).toEqual({ ok: true, next: "check_email" });
    expect((await db.subscriberByEmail("fast@example.com"))?.status).toBe("pending");

    // Suppressed address returns silent 200 with no email written
    await addSuppression(env, "suppressed@example.com", "bounce", "single-proj");
    const outboxBefore = (await db.listOutbox()).length;
    const supRes = await post({ email: "suppressed@example.com", source: "website" });
    expect(supRes.status).toBe(200);
    expect(await supRes.json()).toEqual({ ok: true, next: "check_email" });
    expect((await db.listOutbox()).length).toBe(outboxBefore);

    // Honeypot returns fake success without creating subscriber
    const hpRes = await post(
      { email: "bot@example.com", hp: "filled-by-bot", source: "app" },
      { authorization: `Bearer ${rawAppKey}` },
    );
    expect(hpRes.status).toBe(200);
    expect(await hpRes.json()).toEqual({ ok: true, next: "done" });
    expect(await db.subscriberByEmail("bot@example.com")).toBeNull();
  });

  // -------------------------------------------------------------------------
  // 3. Events mapping & Status privacy
  // -------------------------------------------------------------------------
  it("maps v1 event names into install_events and never returns email on /v1/status", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);

    for (const ev of ["prompt_shown", "prompt_deferred", "prompt_never", "settings_opened"]) {
      const res = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/events`, {
        method: "POST",
        headers: ipHeaders("10.0.3.1", { "content-type": "application/json" }),
        body: JSON.stringify({
          install_id: "inst-events-123456",
          event: ev,
          platform: "linux",
          version: "1.5.0",
        }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }

    const rows = await env.DB.prepare(
      "SELECT event FROM install_events WHERE project_id = ? AND install_id = ? ORDER BY event",
    )
      .bind(clash.projectA, "inst-events-123456")
      .all<{ event: string }>();
    expect(rows.results.map((r) => r.event)).toEqual([
      "deferred",
      "never",
      "prompt_shown",
      "settings_opened",
    ]);

    // Status for linked subscriber in projectA vs projectB (clash test!)
    const statusA = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/status`, {
      method: "POST",
      headers: ipHeaders("10.0.3.1", { "content-type": "application/json" }),
      body: JSON.stringify({ install_id: clash.sharedInstallId, platform: "linux", version: "2.1.0" }),
    });
    expect(statusA.status).toBe(200);
    const bodyA = (await statusA.json()) as Record<string, unknown>;
    expect(bodyA.state).toBe("subscribed");
    expect(bodyA.channel).toBe("stable");
    expect(bodyA.email).toBeUndefined();
    expect(bodyA.name).toBeUndefined();
    expect(bodyA.prompt_policy).toBeDefined();

    // Mark projectB subscriber bounced -> /v1/status must return "unsubscribed" (not "bounced")
    const dbB = scope(env, clash.projectB);
    await dbB.updateSubscriberFields(clash.sharedSubscriberId, { status: "bounced", at: new Date().toISOString() });
    const statusB = await SELF.fetch(`https://bydel.example.com/p/${clash.projectB}/v1/status`, {
      method: "POST",
      headers: ipHeaders("10.0.3.1", { "content-type": "application/json" }),
      body: JSON.stringify({ install_id: clash.sharedInstallId }),
    });
    const bodyB = (await statusB.json()) as Record<string, unknown>;
    expect(bodyB.state).toBe("unsubscribed");
    expect(bodyB.channel).toBe("beta");
    expect(JSON.stringify(bodyB)).not.toContain(clash.sharedEmail);

    // ProjectA subscriber must still be subscribed
    expect((await dbA.subscriberById(clash.sharedSubscriberId))?.status).toBe("subscribed");
  });

  // -------------------------------------------------------------------------
  // 4. Per-project tokens (Rule 5.5) & cross-project rejection + legacy fallback
  // -------------------------------------------------------------------------
  it("enforces per-project HKDF-signed tokens and rejects cross-project tokens while supporting default legacy fallback", async () => {
    const clash = await seedClashProjects();

    const manageA = await linkToken(env, clash.sharedSubscriberId, "manage", clash.projectA);
    const unsubA = await linkToken(env, clash.sharedSubscriberId, "unsubscribe", clash.projectA);
    const nonce = randomNonce();
    const confirmA = await newConfirmToken(env, clash.projectA, clash.sharedSubscriberId, nonce);

    // Valid in projectA
    expect(await parseLinkToken(env, manageA, "manage", clash.projectA)).toBe(clash.sharedSubscriberId);
    expect(await parseLinkToken(env, unsubA, "unsubscribe", clash.projectA)).toBe(clash.sharedSubscriberId);
    expect(await parseConfirmToken(env, clash.projectA, confirmA)).toEqual({
      id: clash.sharedSubscriberId,
      nonce,
    });

    // Strictly rejected in projectB even though subscriber ID is identical!
    expect(await parseLinkToken(env, manageA, "manage", clash.projectB)).toBeNull();
    expect(await parseLinkToken(env, unsubA, "unsubscribe", clash.projectB)).toBeNull();
    expect(await parseConfirmToken(env, clash.projectB, confirmA)).toBeNull();

    // HTTP-level cross-project rejection on /manage and /unsubscribe
    const crossManage = await SELF.fetch(
      `https://bydel.example.com/p/${clash.projectB}/manage?t=${encodeURIComponent(manageA)}`,
    );
    expect(crossManage.status).toBe(400);
    const crossUnsub = await SELF.fetch(
      `https://bydel.example.com/p/${clash.projectB}/unsubscribe?t=${encodeURIComponent(unsubA)}`,
    );
    expect(crossUnsub.status).toBe(400);

    // Legacy v0 token fallback works ONLY on default project, rejected on non-default projects
    const subId = "33333333-3333-4333-8333-333333333333";
    const oldManage = await legacyLinkToken(env, subId, "manage");
    expect(await parseLinkToken(env, oldManage, "manage", "default")).toBe(subId);
    expect(await parseLinkToken(env, oldManage, "manage", clash.projectA)).toBeNull();

    const oldConfirm = `${subId}.${nonce}`;
    expect(await parseConfirmToken(env, "default", oldConfirm)).toEqual({ id: subId, nonce });
    expect(await parseConfirmToken(env, clash.projectA, oldConfirm)).toBeNull();
  });

  // -------------------------------------------------------------------------
  // 5. CORS per project (Rule 5.7), blocked-origin log & request log (16.4)
  // -------------------------------------------------------------------------
  it("enforces per-project CORS, logs blocked origins, and records ring-buffered request logs without emails", async () => {
    const clash = await seedClashProjects();
    // Allow https://good.example.com ONLY on projectA
    const cfgA = { ...structuredClone(DEFAULT_PROJECT_CONFIG), cors_origins: ["https://good.example.com"] };
    await env.DB.prepare("UPDATE projects SET config = ? WHERE id = ?")
      .bind(JSON.stringify(cfgA), clash.projectA)
      .run();

    // Preflight from allowed origin on projectA -> 204 with CORS headers
    const preflight = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/config`, {
      method: "OPTIONS",
      headers: ipHeaders("10.0.4.1", { origin: "https://good.example.com" }),
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://good.example.com");
    expect(preflight.headers.get("vary")).toBe("Origin");

    // GET from allowed origin on projectA -> 200 with CORS headers
    const okCors = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/config`, {
      headers: ipHeaders("10.0.4.1", { origin: "https://good.example.com" }),
    });
    expect(okCors.status).toBe(200);
    expect(okCors.headers.get("access-control-allow-origin")).toBe("https://good.example.com");

    // Same origin on projectB -> 403 origin_not_allowed, NO ACAO header, logged in blocked_origins for projectB only
    const blocked1 = await SELF.fetch(`https://bydel.example.com/p/${clash.projectB}/v1/config`, {
      headers: ipHeaders("10.0.4.1", { origin: "https://good.example.com" }),
    });
    expect(blocked1.status).toBe(403);
    expect(blocked1.headers.get("access-control-allow-origin")).toBeNull();
    expect(await blocked1.json()).toEqual({ ok: false, error: "origin_not_allowed" });

    // Second blocked attempt increments daily count to 2
    await SELF.fetch(`https://bydel.example.com/p/${clash.projectB}/v1/config`, {
      headers: ipHeaders("10.0.4.1", { origin: "https://good.example.com" }),
    });

    const dbA = scope(env, clash.projectA);
    const dbB = scope(env, clash.projectB);
    expect(await dbA.listBlockedOrigins()).toEqual([]);
    const blockedB = await dbB.listBlockedOrigins();
    expect(blockedB).toHaveLength(1);
    expect(blockedB[0]?.origin).toBe("https://good.example.com");
    expect(blockedB[0]?.count).toBe(2);

    // Subscribe on projectA and verify public_request_log has NO email addresses
    await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: ipHeaders("10.0.4.1", { "content-type": "application/json" }),
      body: JSON.stringify({ email: "secret-person@example.com", platform: "linux", version: "1.0.0" }),
    });
    const reqLogs = await dbA.listPublicRequests(20);
    expect(reqLogs.length).toBeGreaterThanOrEqual(2);
    // The confirmation email is attempted after the reply, so its own entry comes after the request's.
    expect(reqLogs.find((row) => row.result === "check_email")).toMatchObject({
      endpoint: "subscribe",
      platform: "linux",
      version: "1.0.0",
    });
    expect(JSON.stringify(reqLogs)).not.toContain("secret-person@example.com");

    // Ring buffer pruning: inserting 10 rows with maxEntries=5 keeps only 5
    for (let i = 0; i < 10; i++) {
      await dbB.recordPublicRequest({ endpoint: "config", result: `ok-${i}` }, 5);
    }
    expect((await dbB.listPublicRequests(20)).length).toBe(5);
  });

  // -------------------------------------------------------------------------
  // 6. No-JS HTML form 303 redirect rules (§2.2.4)
  // -------------------------------------------------------------------------
  it("redirects no-JS form POSTs with 303 only to allowed cors_origins, and to the hosted result page otherwise", async () => {
    const clash = await seedClashProjects();
    const cfgA = { ...structuredClone(DEFAULT_PROJECT_CONFIG), cors_origins: ["https://site.example.com"] };
    await env.DB.prepare("UPDATE projects SET config = ? WHERE id = ?")
      .bind(JSON.stringify(cfgA), clash.projectA)
      .run();

    // Allowed redirect_to -> 303 See Other
    const allowedForm = new URLSearchParams({
      email: "nojs1@example.com",
      redirect_to: "https://site.example.com/thanks",
    });
    const rAllowed = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: ipHeaders("10.0.5.1", {
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html",
      }),
      body: allowedForm.toString(),
      redirect: "manual",
    });
    expect(rAllowed.status).toBe(303);
    expect(rAllowed.headers.get("location")).toBe("https://site.example.com/thanks?bydel=check_email");

    // Disallowed redirect_to -> MUST NOT redirect there; 303 to the hosted result page instead
    const badForm = new URLSearchParams({
      email: "nojs2@example.com",
      redirect_to: "https://evil.example.com/phish",
    });
    const rBlocked = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: ipHeaders("10.0.5.1", {
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html",
      }),
      body: badForm.toString(),
      redirect: "manual",
    });
    // Post/Redirect/Get to the project's own hosted result page, never to the disallowed target.
    expect(rBlocked.status).toBe(303);
    const blockedLocation = rBlocked.headers.get("location") ?? "";
    expect(blockedLocation).toBe(`https://bydel.example.com/p/${clash.projectA}/subscribe?bydel=check_email`);
    expect(await (await SELF.fetch(blockedLocation)).text()).toContain("Check your inbox");
  });

  // -------------------------------------------------------------------------
  // 7. Rate buckets per project + global per IP (Rule 5.6)
  // -------------------------------------------------------------------------
  it("isolates per-project rate buckets and enforces global per-IP bucket with retry_after", async () => {
    const clash = await seedClashProjects();
    const ip = "10.0.6.99";

    // 10 subscribe calls allowed on projectA, 11th returns 429 rate_limited with retry_after
    for (let i = 0; i < 10; i++) {
      const r = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
        method: "POST",
        headers: ipHeaders(ip, { "content-type": "application/json" }),
        body: JSON.stringify({ email: `rl-${i}@example.com` }),
      });
      expect(r.status).toBe(200);
    }

    const limited = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: ipHeaders(ip, { "content-type": "application/json" }),
      body: JSON.stringify({ email: "rl-10@example.com" }),
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    const limitedBody = (await limited.json()) as { ok: boolean; error: string; retry_after: number };
    expect(limitedBody.ok).toBe(false);
    expect(limitedBody.error).toBe("rate_limited");
    expect(limitedBody.retry_after).toBeGreaterThan(0);

    // Same IP can still hit projectB because project buckets are isolated
    const otherProj = await SELF.fetch(`https://bydel.example.com/p/${clash.projectB}/v1/subscribe`, {
      method: "POST",
      headers: ipHeaders(ip, { "content-type": "application/json" }),
      body: JSON.stringify({ email: "rl-other@example.com" }),
    });
    expect(otherProj.status).toBe(200);

    // Global per-IP bucket stops an IP spraying across projects
    const req = new Request("https://bydel.example.com/p/alpha/v1/config", {
      headers: ipHeaders("10.0.6.100"),
    });
    expect((await checkPublicRateLimit(env, req, "alpha", "config", 10, 60, 2, 60)).allowed).toBe(true);
    expect((await checkPublicRateLimit(env, req, "beta-proj", "config", 10, 60, 2, 60)).allowed).toBe(true);
    const globalHit = await checkPublicRateLimit(env, req, "default", "config", 10, 60, 2, 60);
    expect(globalHit.allowed).toBe(false);
    expect(globalHit.retryAfter).toBeGreaterThan(0);
  });

  // -------------------------------------------------------------------------
  // 8. Public pages (hosted /subscribe, /subscribe/confirm, /manage, /unsubscribe) & embed placeholder
  // -------------------------------------------------------------------------
  it("runs full hosted subscribe -> confirm -> manage -> unsubscribe flow with page_texts & embed placeholder", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);
    await dbA.setPageText("subscribe", "heading", "Join Alpha Updates");
    await dbA.createCategory({
      id: "security",
      type: "important",
      label: "Security Advisories",
      description: "Critical security updates",
      senderId: clash.sharedSenderId,
      layoutId: "default",
    });

    // Hosted signup page with prefill query params
    const pageRes = await SELF.fetch(
      `https://bydel.example.com/p/${clash.projectA}/subscribe?email=flow%40example.com&from=app&install_id=inst-flow-123456`,
    );
    expect(pageRes.status).toBe(200);
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain("Join Alpha Updates");
    expect(pageHtml).toContain('value="flow@example.com"');
    expect(pageHtml).toContain(`action="/p/${clash.projectA}/v1/subscribe"`);

    // Submit signup -> extract confirm link from outbox
    const subRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: ipHeaders("10.0.7.1", { "content-type": "application/json" }),
      body: JSON.stringify({ email: "flow@example.com", name: "Flow User" }),
    });
    expect(subRes.status).toBe(200);

    const outbox = await dbA.listOutbox(5);
    const item = await dbA.getOutboxItem(outbox[0]!.id);
    const match = item!.text.match(/\/p\/alpha\/subscribe\/confirm\?t=([^\s]+)/);
    expect(match).toBeTruthy();
    const confirmToken = decodeURIComponent(match![1]!);

    // GET confirm page
    const confirmGet = await SELF.fetch(
      `https://bydel.example.com/p/${clash.projectA}/subscribe/confirm?t=${encodeURIComponent(confirmToken)}`,
    );
    expect(confirmGet.status).toBe(200);
    expect(await confirmGet.text()).toContain("Confirm subscription");

    // POST confirm
    const confirmPost = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/subscribe/confirm`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: confirmToken }).toString(),
    });
    expect(confirmPost.status).toBe(200);
    const confirmHtml = await confirmPost.text();
    expect(confirmHtml).toContain("You are subscribed");
    expect((await dbA.subscriberByEmail("flow@example.com"))?.status).toBe("subscribed");

    // GET /manage shows topics and "Always sent" important categories
    const sub = (await dbA.subscriberByEmail("flow@example.com"))!;
    const manageTok = await linkToken(env, sub.id, "manage", clash.projectA);
    const manageGet = await SELF.fetch(
      `https://bydel.example.com/p/${clash.projectA}/manage?t=${encodeURIComponent(manageTok)}`,
    );
    expect(manageGet.status).toBe(200);
    const manageHtml = await manageGet.text();
    expect(manageHtml).toContain("Always sent");
    expect(manageHtml).toContain("Security Advisories");

    // POST /manage updates channel & opts out of 'updates' topic
    const managePost = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/manage`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        t: manageTok,
        name: "Updated Flow",
        channel: "beta",
        topics_present: "1",
      }).toString(),
    });
    expect(managePost.status).toBe(200);
    const updated = (await dbA.subscriberById(sub.id))!;
    expect(updated.channel).toBe("beta");
    expect(updated.name).toBe("Updated Flow");
    expect(await dbA.listSubscriberOptedOutTopics(sub.id)).toEqual(["updates"]);

    // POST /unsubscribe
    const unsubTok = await linkToken(env, sub.id, "unsubscribe", clash.projectA);
    const unsubPost = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/unsubscribe`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: unsubTok }).toString(),
    });
    expect(unsubPost.status).toBe(200);
    expect((await dbA.subscriberById(sub.id))?.status).toBe("unsubscribed");

    // Embed script v1 (real bundle with project URL injected)
    const embedRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/embed/v1.js`);
    expect(embedRes.status).toBe(200);
    expect(embedRes.headers.get("content-type")).toContain("application/javascript");
    const embedText = await embedRes.text();
    expect(embedText).toContain(`https://bydel.example.com/p/${clash.projectA}`);
    expect(embedText).toContain("data-bydel-form");
  });

  // -------------------------------------------------------------------------
  // 9. Paused & unknown projects across all v1 endpoints and pages
  // -------------------------------------------------------------------------
  it("returns 404 unknown_project and 503 project_paused across all public routes", async () => {
    await createProject(env, {
      id: "paused-proj",
      name: "Paused",
      status: "paused",
      config: JSON.stringify(DEFAULT_PROJECT_CONFIG),
    });
    await addProjectHost(env, "paused.example.com", "paused-proj", true);

    for (const url of [
      "https://bydel.example.com/p/nope/v1/config",
      "https://bydel.example.com/p/nope/subscribe",
      "https://bydel.example.com/p/nope/embed/v1.js",
      "https://unmapped.example.com/v1/config",
    ]) {
      const r = await SELF.fetch(url);
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ ok: false, error: "unknown_project" });
    }

    for (const url of [
      "https://bydel.example.com/p/paused-proj/v1/config",
      "https://bydel.example.com/p/paused-proj/subscribe",
      "https://bydel.example.com/p/paused-proj/embed/v1.js",
      "https://paused.example.com/v1/config",
    ]) {
      const r = await SELF.fetch(url);
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({ ok: false, error: "project_paused" });
    }
  });
});
