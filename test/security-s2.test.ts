import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { DEFAULT_PROJECT_CONFIG, validateProjectConfig, type ProjectConfig } from "../src/config";
import { scope } from "../src/data";
import { SECRET_MASK } from "../src/delivery/secrets";
import {
  DEFAULT_MIN_SUBMIT_MS,
  readSignupTiming,
  parseStartedAt,
  resetTurnstileTransport,
  setTurnstileTransport,
  TURNSTILE_TEST_KEYS,
  type SiteverifyRequest,
} from "../src/turnstile";
import { createClashContext, jsonPost, jsonPut } from "./clash-helpers";
import { seedClashProjects, setupTestDb } from "./helpers";

function ipHeaders(ip: string, extra: Record<string, string> = {}): Record<string, string> {
  return { "cf-connecting-ip": ip, ...extra };
}

async function updateProjectConfig(projectId: string, patch: Partial<ProjectConfig>): Promise<ProjectConfig> {
  const row = await env.DB.prepare("SELECT config FROM projects WHERE id = ?")
    .bind(projectId)
    .first<{ config: string }>();
  const current = JSON.parse(row!.config) as ProjectConfig;
  const next: ProjectConfig = { ...current, ...patch };
  await env.DB.prepare("UPDATE projects SET config = ? WHERE id = ?")
    .bind(JSON.stringify(next), projectId)
    .run();
  return next;
}

/**
 * Simulates Cloudflare's official Turnstile dummy test keys without making outbound network calls.
 */
function createCloudflareTestTransport(opts: {
  hostname?: string;
  calls?: SiteverifyRequest[];
} = {}) {
  const hostname = opts.hostname ?? "bydel.example.com";
  return async (req: SiteverifyRequest) => {
    opts.calls?.push(req);
    if (req.secret === TURNSTILE_TEST_KEYS.secretPass) {
      if (!req.response || req.response === "bad-token") {
        return { success: false, "error-codes": ["invalid-input-response"] };
      }
      return { success: true, hostname, challenge_ts: new Date().toISOString() };
    }
    if (req.secret === TURNSTILE_TEST_KEYS.secretFail) {
      return { success: false, "error-codes": ["invalid-input-response"] };
    }
    if (req.secret === TURNSTILE_TEST_KEYS.secretSpent) {
      return { success: false, "error-codes": ["timeout-or-duplicate"] };
    }
    return { success: false, "error-codes": ["invalid-input-secret"] };
  };
}

describe("S2: Turnstile siteverify, hostname match, honeypot, timing, and challenge_required flow", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM rate_limits"),
      env.DB.prepare("DELETE FROM project_attack_state"),
      env.DB.prepare("DELETE FROM signup_rate_windows"),
      env.DB.prepare("DELETE FROM project_turnstile"),
      env.DB.prepare("DELETE FROM turnstile_used_tokens"),
      env.DB.prepare("DELETE FROM public_request_log"),
      env.DB.prepare("DELETE FROM public_request_hourly"),
    ]);
  });

  afterEach(() => {
    resetTurnstileTransport();
  });

  // -------------------------------------------------------------------------
  // 1. Config validation
  // -------------------------------------------------------------------------
  it("validates turnstile project config and refuses secret_key inside public config", () => {
    const valid = validateProjectConfig({
      turnstile: {
        mode: "always",
        site_key: TURNSTILE_TEST_KEYS.siteKeyPass,
        allowed_hostnames: ["News.Example.com.", "localhost"],
        min_submit_ms: 2000,
      },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.turnstile).toEqual({
        mode: "always",
        site_key: TURNSTILE_TEST_KEYS.siteKeyPass,
        allowed_hostnames: ["news.example.com", "localhost"],
        min_submit_ms: 2000,
      });
    }

    const invalid = validateProjectConfig({
      turnstile: {
        mode: "strict",
        secret_key: TURNSTILE_TEST_KEYS.secretPass,
        allowed_hostnames: ["not a host"],
        min_submit_ms: -1,
      },
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      const paths = invalid.errors.map((e) => e.path);
      expect(paths).toContain("turnstile.secret_key");
      expect(paths).toContain("turnstile.mode");
      expect(paths).toContain("turnstile.allowed_hostnames[0]");
      expect(paths).toContain("turnstile.min_submit_ms");
    }
  });

  // -------------------------------------------------------------------------
  // 2. Admin Turnstile settings: encrypted at rest, masked in responses, never in /v1/config
  // -------------------------------------------------------------------------
  it("stores Turnstile secret encrypted at rest, masks it in admin API, and never exposes it in /v1/config", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    const putRes = await ctx.adminFetch(
      `/api/newsletter/admin/security/turnstile?project=${ctx.fixture.projectA}`,
      jsonPut({
        mode: "always",
        site_key: TURNSTILE_TEST_KEYS.siteKeyPass,
        secret_key: TURNSTILE_TEST_KEYS.secretPass,
        allowed_hostnames: ["alpha.example.com", "bydel.example.com"],
        min_submit_ms: 2500,
      }),
    );
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as {
      ok: boolean;
      turnstile: {
        project_id: string;
        mode: string;
        site_key: string | null;
        has_secret: boolean;
        secret_key_masked: string | null;
        allowed_hostnames: string[];
        min_submit_ms: number;
      };
    };
    expect(putBody.ok).toBe(true);
    expect(putBody.turnstile).toEqual({
      project_id: ctx.fixture.projectA,
      mode: "always",
      site_key: TURNSTILE_TEST_KEYS.siteKeyPass,
      has_secret: true,
      secret_key_masked: SECRET_MASK,
      allowed_hostnames: ["alpha.example.com", "bydel.example.com"],
      min_submit_ms: 2500,
    });
    expect(JSON.stringify(putBody)).not.toContain(TURNSTILE_TEST_KEYS.secretPass);

    // Check D1 directly: secret is encrypted in project_turnstile and absent from projects.config
    const projRow = await env.DB.prepare("SELECT config FROM projects WHERE id = ?")
      .bind(ctx.fixture.projectA)
      .first<{ config: string }>();
    expect(projRow!.config).not.toContain(TURNSTILE_TEST_KEYS.secretPass);

    const encRow = await env.DB.prepare("SELECT secret_key_enc FROM project_turnstile WHERE project_id = ?")
      .bind(ctx.fixture.projectA)
      .first<{ secret_key_enc: string }>();
    expect(encRow!.secret_key_enc.startsWith("v1:")).toBe(true);
    expect(encRow!.secret_key_enc).not.toContain(TURNSTILE_TEST_KEYS.secretPass);

    // Sending masked secret preserves the stored secret
    const keepRes = await ctx.adminFetch(
      `/api/newsletter/admin/security/turnstile?project=${ctx.fixture.projectA}`,
      jsonPut({ mode: "suspicious", secret_key: SECRET_MASK }),
    );
    expect(keepRes.status).toBe(200);
    const keepBody = (await keepRes.json()) as { turnstile: { mode: string; has_secret: boolean } };
    expect(keepBody.turnstile.mode).toBe("suspicious");
    expect(keepBody.turnstile.has_secret).toBe(true);

    // Public /v1/config exposes mode and site_key only
    const pubCfg = await ctx.fetchA("/v1/config", { headers: ipHeaders("10.30.0.1") });
    expect(pubCfg.status).toBe(200);
    const pubText = await pubCfg.text();
    expect(pubText).not.toContain(TURNSTILE_TEST_KEYS.secretPass);
    expect(pubText).not.toContain("secret_key");
    const pubJson = JSON.parse(pubText) as { turnstile: { mode: string; site_key: string | null } };
    expect(pubJson.turnstile).toEqual({
      mode: "suspicious",
      site_key: TURNSTILE_TEST_KEYS.siteKeyPass,
    });

    // Clearing secret with null removes it
    const clearRes = await ctx.adminFetch(
      `/api/newsletter/admin/security/turnstile?project=${ctx.fixture.projectA}`,
      jsonPut({ secret_key: null }),
    );
    expect(clearRes.status).toBe(200);
    expect(((await clearRes.json()) as { turnstile: { has_secret: boolean } }).turnstile.has_secret).toBe(false);
  });

  // -------------------------------------------------------------------------
  // 3. Turnstile token verification: missing, bad, reused, hostname mismatch, good
  // -------------------------------------------------------------------------
  it("verifies Turnstile tokens with test keys: missing, bad, reused, hostname mismatch, and good", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const dbA = scope(env, ctx.fixture.projectA);

    await ctx.adminFetch(
      `/api/newsletter/admin/security/turnstile?project=${ctx.fixture.projectA}`,
      jsonPut({
        mode: "always",
        site_key: TURNSTILE_TEST_KEYS.siteKeyPass,
        secret_key: TURNSTILE_TEST_KEYS.secretPass,
      }),
    );

    const calls: SiteverifyRequest[] = [];
    setTurnstileTransport(createCloudflareTestTransport({ hostname: "example.com", calls }));

    // (a) Missing token -> 403 challenge_required with challenge_url
    const missingRes = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "missing@example.com", platform: "linux", install_id: "inst-miss-123456" },
        { "cf-connecting-ip": "10.31.0.1" },
      ),
    );
    expect(missingRes.status).toBe(403);
    const missingBody = (await missingRes.json()) as { ok: boolean; error: string; challenge_url: string };
    expect(missingBody.error).toBe("challenge_required");
    expect(missingBody.challenge_url).toContain(`/p/${ctx.fixture.projectA}/subscribe?`);
    expect(missingBody.challenge_url).toContain("email=missing%40example.com");
    expect(missingBody.challenge_url).toContain("install_id=inst-miss-123456");
    expect(calls.length).toBe(0);
    expect(await dbA.subscriberByEmail("missing@example.com")).toBeNull();

    // (b) Bad token -> 403 challenge_required
    const badRes = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "bad@example.com", turnstile_token: "bad-token" },
        { "cf-connecting-ip": "10.31.0.2" },
      ),
    );
    expect(badRes.status).toBe(403);
    expect(((await badRes.json()) as { error: string }).error).toBe("challenge_required");
    expect(calls.length).toBe(1);
    expect(calls[0]!.secret).toBe(TURNSTILE_TEST_KEYS.secretPass);
    expect(calls[0]!.remoteip).toBe("10.31.0.2");
    expect(await dbA.subscriberByEmail("bad@example.com")).toBeNull();

    // (c) Good token -> 200 ok
    const goodRes = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "good@example.com", turnstile_token: TURNSTILE_TEST_KEYS.dummyToken },
        { "cf-connecting-ip": "10.31.0.3" },
      ),
    );
    expect(goodRes.status).toBe(200);
    expect(await goodRes.json()).toEqual({ ok: true, next: "check_email" });
    expect(await dbA.subscriberByEmail("good@example.com")).not.toBeNull();

    // (d) Reused token -> rejected locally before hitting siteverify again
    const callsBeforeReuse = calls.length;
    const reuseRes = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "reused@example.com", turnstile_token: TURNSTILE_TEST_KEYS.dummyToken },
        { "cf-connecting-ip": "10.31.0.4" },
      ),
    );
    expect(reuseRes.status).toBe(403);
    expect(((await reuseRes.json()) as { error: string }).error).toBe("challenge_required");
    expect(calls.length).toBe(callsBeforeReuse); // caught by local replay guard
    expect(await dbA.subscriberByEmail("reused@example.com")).toBeNull();

    // (e) Cloudflare always-fail secret key -> 403 challenge_required
    await ctx.adminFetch(
      `/api/newsletter/admin/security/turnstile?project=${ctx.fixture.projectA}`,
      jsonPut({ secret_key: TURNSTILE_TEST_KEYS.secretFail }),
    );
    const failKeyRes = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "failkey@example.com", turnstile_token: "fresh-token-1" },
        { "cf-connecting-ip": "10.31.0.5" },
      ),
    );
    expect(failKeyRes.status).toBe(403);
    expect(((await failKeyRes.json()) as { error: string }).error).toBe("challenge_required");

    // (f) Cloudflare already-spent secret key (timeout-or-duplicate) -> 403 challenge_required
    await ctx.adminFetch(
      `/api/newsletter/admin/security/turnstile?project=${ctx.fixture.projectA}`,
      jsonPut({ secret_key: TURNSTILE_TEST_KEYS.secretSpent }),
    );
    const spentKeyRes = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "spentkey@example.com", turnstile_token: "fresh-token-2" },
        { "cf-connecting-ip": "10.31.0.6" },
      ),
    );
    expect(spentKeyRes.status).toBe(403);
    expect(((await spentKeyRes.json()) as { error: string }).error).toBe("challenge_required");

    // (g) Hostname mismatch -> 403 challenge_required even when siteverify returns success: true
    await ctx.adminFetch(
      `/api/newsletter/admin/security/turnstile?project=${ctx.fixture.projectA}`,
      jsonPut({ secret_key: TURNSTILE_TEST_KEYS.secretPass }),
    );
    setTurnstileTransport(createCloudflareTestTransport({ hostname: "evil.example.com" }));
    const mismatchRes = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "mismatch@example.com", turnstile_token: "fresh-token-3" },
        { "cf-connecting-ip": "10.31.0.7" },
      ),
    );
    expect(mismatchRes.status).toBe(403);
    expect(((await mismatchRes.json()) as { error: string }).error).toBe("challenge_required");
    expect(await dbA.subscriberByEmail("mismatch@example.com")).toBeNull();

    // (h) Unconfigured secret fails closed when mode is "always"
    await ctx.adminFetch(
      `/api/newsletter/admin/security/turnstile?project=${ctx.fixture.projectA}`,
      jsonPut({ secret_key: null }),
    );
    setTurnstileTransport(createCloudflareTestTransport({ hostname: "example.com" }));
    const unconfRes = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "unconfigured@example.com", turnstile_token: "fresh-token-4" },
        { "cf-connecting-ip": "10.31.0.8" },
      ),
    );
    expect(unconfRes.status).toBe(403);
    expect(((await unconfRes.json()) as { error: string }).error).toBe("challenge_required");
  });

  // -------------------------------------------------------------------------
  // 4. Allowed hostnames derivation (project_hosts + cors_origins + explicit override)
  // -------------------------------------------------------------------------
  it("matches Turnstile hostnames against project_hosts, cors_origins, and explicit allowed_hostnames", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    await updateProjectConfig(ctx.fixture.projectA, {
      cors_origins: ["https://blog.example.com"],
    });
    await ctx.adminFetch(
      `/api/newsletter/admin/security/turnstile?project=${ctx.fixture.projectA}`,
      jsonPut({
        mode: "always",
        site_key: TURNSTILE_TEST_KEYS.siteKeyPass,
        secret_key: TURNSTILE_TEST_KEYS.secretPass,
      }),
    );

    // Token minted on allowed CORS origin hostname succeeds
    setTurnstileTransport(createCloudflareTestTransport({ hostname: "blog.example.com" }));
    const corsHostRes = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "cors-host@example.com", turnstile_token: "tok-cors-1" },
        { "cf-connecting-ip": "10.32.0.1", origin: "https://blog.example.com" },
      ),
    );
    expect(corsHostRes.status).toBe(200);

    // Token minted on mapped project host (alpha.example.com) succeeds
    setTurnstileTransport(createCloudflareTestTransport({ hostname: "alpha.example.com" }));
    const mappedHostRes = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "mapped-host@example.com", turnstile_token: "tok-mapped-1" },
        { "cf-connecting-ip": "10.32.0.2" },
      ),
    );
    expect(mappedHostRes.status).toBe(200);

    // Explicit allowed_hostnames restricts strictly to the listed hostnames
    await ctx.adminFetch(
      `/api/newsletter/admin/security/turnstile?project=${ctx.fixture.projectA}`,
      jsonPut({ allowed_hostnames: ["strict.example.com"] }),
    );
    const rejectedMapped = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "strict-reject@example.com", turnstile_token: "tok-strict-1" },
        { "cf-connecting-ip": "10.32.0.3" },
      ),
    );
    expect(rejectedMapped.status).toBe(403);

    setTurnstileTransport(createCloudflareTestTransport({ hostname: "strict.example.com" }));
    const acceptedStrict = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "strict-ok@example.com", turnstile_token: "tok-strict-2" },
        { "cf-connecting-ip": "10.32.0.4" },
      ),
    );
    expect(acceptedStrict.status).toBe(200);
  });

  // -------------------------------------------------------------------------
  // 5. Rate-limit tier integrity: bogus token in mode "off" stays in no-token tier
  // -------------------------------------------------------------------------
  it("does not grant with-token rate limit tier for unverified or bad tokens", async () => {
    const clash = await seedClashProjects();
    await updateProjectConfig(clash.projectA, {
      rate_limits: {
        window_seconds: 600,
        subscribe_per_ip: 2,
        subscribe_with_token_per_ip: 10,
        subscribe_per_project: 50,
      },
    });
    setTurnstileTransport(createCloudflareTestTransport({ hostname: "bydel.example.com" }));

    // Even with turnstile_token supplied, no secret is configured so verification fails -> no-token tier (limit 2)
    for (let i = 0; i < 2; i++) {
      const r = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
        method: "POST",
        headers: ipHeaders("10.33.0.1", { "content-type": "application/json" }),
        body: JSON.stringify({ email: `fake-tier-${i}@example.com`, turnstile_token: `fake-${i}` }),
      });
      expect(r.status).toBe(200);
    }
    const blocked = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: ipHeaders("10.33.0.1", { "content-type": "application/json" }),
      body: JSON.stringify({ email: "fake-tier-2@example.com", turnstile_token: "fake-2" }),
    });
    expect(blocked.status).toBe(429);
  });

  // -------------------------------------------------------------------------
  // 6. Mode "suspicious": risk check triggers challenge_required only when suspicious
  // -------------------------------------------------------------------------
  it("enforces Turnstile in suspicious mode when risk signals fire and allows normal app signups", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    await updateProjectConfig(ctx.fixture.projectA, {
      rate_limits: {
        window_seconds: 600,
        subscribe_per_ip: 4,
        subscribe_with_token_per_ip: 10,
        subscribe_per_project: 100,
      },
    });
    await ctx.adminFetch(
      `/api/newsletter/admin/security/turnstile?project=${ctx.fixture.projectA}`,
      jsonPut({
        mode: "suspicious",
        site_key: TURNSTILE_TEST_KEYS.siteKeyPass,
        secret_key: TURNSTILE_TEST_KEYS.secretPass,
      }),
    );
    setTurnstileTransport(createCloudflareTestTransport({ hostname: "bydel.example.com" }));

    // First app signup from fresh IP: not suspicious -> 200 without token
    const normalApp = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "susp-app-1@example.com", platform: "linux", source: "app" },
        { "cf-connecting-ip": "10.34.0.1" },
      ),
    );
    expect(normalApp.status).toBe(200);

    // Second signup from same IP hits half of subscribe_per_ip (2 of 4) -> suspicious -> 403 challenge_required
    const secondApp = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "susp-app-2@example.com", platform: "linux", source: "app" },
        { "cf-connecting-ip": "10.34.0.1" },
      ),
    );
    expect(secondApp.status).toBe(403);
    expect(((await secondApp.json()) as { error: string }).error).toBe("challenge_required");

    // Website signup omitting started_at -> suspicious -> 403 challenge_required
    const webNoTiming = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "susp-web-notiming@example.com", source: "website" },
        { "cf-connecting-ip": "10.34.0.2" },
      ),
    );
    expect(webNoTiming.status).toBe(403);
    expect(((await webNoTiming.json()) as { error: string }).error).toBe("challenge_required");

    // Website signup WITH valid started_at -> not suspicious -> 200
    const webWithTiming = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "susp-web-ok@example.com", source: "website", started_at: Date.now() - 3000 },
        { "cf-connecting-ip": "10.34.0.3" },
      ),
    );
    expect(webWithTiming.status).toBe(200);

    // Supplying a bad token in suspicious mode -> 403 challenge_required
    const badTok = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "susp-bad-tok@example.com", source: "app", turnstile_token: "bad-token" },
        { "cf-connecting-ip": "10.34.0.4" },
      ),
    );
    expect(badTok.status).toBe(403);
    expect(((await badTok.json()) as { error: string }).error).toBe("challenge_required");
  });

  // -------------------------------------------------------------------------
  // 7. Honeypot & timing check return fake success without DB write or mail
  // -------------------------------------------------------------------------
  it("returns fake success on honeypot and too-fast timing submissions without writing to DB or sending mail", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);

    // Pure timing helper checks
    expect(parseStartedAt(1700000000000)).toBe(1700000000000);
    expect(parseStartedAt("1700000000000")).toBe(1700000000000);
    expect(parseStartedAt("invalid")).toBeNull();
    const timing = (form: Record<string, unknown>, nowMs?: number) =>
      readSignupTiming(form, DEFAULT_PROJECT_CONFIG, nowMs);
    expect(timing({ elapsed_ms: DEFAULT_MIN_SUBMIT_MS - 1 })).toBe("too_fast");
    expect(timing({ elapsed_ms: String(DEFAULT_MIN_SUBMIT_MS) })).toBe("ok");
    // Comparing two clocks proves nothing about a person, so it never counts as "too_fast".
    expect(timing({ started_at: 1000 }, 1000 + DEFAULT_MIN_SUBMIT_MS - 1)).toBe("unclear");
    expect(timing({ started_at: 1000 }, 1000 + DEFAULT_MIN_SUBMIT_MS)).toBe("ok");
    expect(timing({ started_at: 2000 }, 1000)).toBe("unknown"); // clock ahead
    expect(timing({})).toBe("unknown");

    const outboxBefore = (await dbA.listOutbox()).length;

    // Too-fast submission (measured: 200ms after render) -> fake 200, no subscriber, no email
    const fastRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: ipHeaders("10.35.0.1", { "content-type": "application/json" }),
      body: JSON.stringify({
        email: "fast-bot@example.com",
        source: "website",
        elapsed_ms: 200,
      }),
    });
    expect(fastRes.status).toBe(200);
    const fastBody = await fastRes.text();
    expect(JSON.parse(fastBody)).toEqual({ ok: true, next: "check_email" });
    expect(await dbA.subscriberByEmail("fast-bot@example.com")).toBeNull();
    expect((await dbA.listOutbox()).length).toBe(outboxBefore);

    // Honeypot submission -> byte-identical fake 200, no subscriber, no email
    const hpRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: ipHeaders("10.35.0.2", { "content-type": "application/json" }),
      body: JSON.stringify({
        email: "hp-bot@example.com",
        source: "website",
        hp: "spam-value",
        started_at: Date.now() - 5000,
      }),
    });
    expect(hpRes.status).toBe(200);
    expect(await hpRes.text()).toBe(fastBody);
    expect(await dbA.subscriberByEmail("hp-bot@example.com")).toBeNull();
    expect((await dbA.listOutbox()).length).toBe(outboxBefore);

    // Normal human timing (4s after render, empty hp) -> byte-identical 200 AND subscriber created + mail sent
    const humanRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: ipHeaders("10.35.0.3", { "content-type": "application/json" }),
      body: JSON.stringify({
        email: "human@example.com",
        source: "website",
        hp: "",
        started_at: Date.now() - 4000,
      }),
    });
    expect(humanRes.status).toBe(200);
    expect(await humanRes.text()).toBe(fastBody);
    expect((await dbA.subscriberByEmail("human@example.com"))?.status).toBe("pending");
    expect((await dbA.listOutbox()).length).toBe(outboxBefore + 1);

    // Blocked reasons are recorded in public_request_log without email addresses
    const logRows = await dbA.listPublicRequests(10);
    const results = logRows.map((r) => r.result);
    expect(results).toContain("timing_rejected");
    expect(results).toContain("honeypot");
    expect(results).toContain("check_email");
  });

  // -------------------------------------------------------------------------
  // 8. End-to-end challenge_required flow: app -> hosted /subscribe -> cf-turnstile-response -> /v1/status
  // -------------------------------------------------------------------------
  it("completes the end-to-end app challenge_required -> hosted /subscribe -> /v1/status flow", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    await ctx.adminFetch(
      `/api/newsletter/admin/security/turnstile?project=${ctx.fixture.projectA}`,
      jsonPut({
        mode: "always",
        site_key: TURNSTILE_TEST_KEYS.siteKeyPass,
        secret_key: TURNSTILE_TEST_KEYS.secretPass,
      }),
    );
    setTurnstileTransport(createCloudflareTestTransport({ hostname: "bydel.example.com" }));

    const installId = "inst-challenge-e2e-1";

    // 1. App calls /v1/subscribe without Turnstile token -> 403 challenge_required + challenge_url
    const appRes = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        {
          email: "handoff@example.com",
          name: "App User",
          platform: "linux",
          install_id: installId,
          channel: "beta",
        },
        { "cf-connecting-ip": "10.36.0.1" },
      ),
    );
    expect(appRes.status).toBe(403);
    const appBody = (await appRes.json()) as { error: string; challenge_url: string };
    expect(appBody.error).toBe("challenge_required");
    expect(appBody.challenge_url).toContain(`/p/${ctx.fixture.projectA}/subscribe?`);

    // 2. Browser opens challenge_url -> hosted page renders prefilled form, honeypot, started_at, and Turnstile widget
    const pageRes = await SELF.fetch(appBody.challenge_url);
    expect(pageRes.status).toBe(200);
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain('value="handoff@example.com"');
    expect(pageHtml).toContain(`name="install_id" value="${installId}"`);
    expect(pageHtml).toContain('name="source" value="app"');
    expect(pageHtml).toContain('name="hp"');
    expect(pageHtml).toContain('name="started_at"');
    expect(pageHtml).toContain("https://challenges.cloudflare.com/turnstile/v0/api.js");
    expect(pageHtml).toContain(`data-sitekey="${TURNSTILE_TEST_KEYS.siteKeyPass}"`);

    // 3. Browser submits hosted form with cf-turnstile-response (Turnstile widget's standard form field)
    const formBody = new URLSearchParams({
      email: "handoff@example.com",
      name: "App User",
      channel: "beta",
      install_id: installId,
      source: "app",
      hp: "",
      started_at: String(Date.now() - 3000),
      "cf-turnstile-response": "e2e-browser-turnstile-token",
    });
    const submitRes = await SELF.fetch(`https://bydel.example.com/p/${ctx.fixture.projectA}/v1/subscribe`, {
      method: "POST",
      headers: {
        "cf-connecting-ip": "10.36.0.2",
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html",
      },
      body: formBody.toString(),
    });
    expect(submitRes.status).toBe(200);
    expect(submitRes.headers.get("content-type")).toContain("text/html");
    const resultHtml = await submitRes.text();
    expect(resultHtml).toContain("Check your inbox");

    // 4. App later calls /v1/status with install_id -> sees pending + beta channel (no email leaked)
    const statusRes = await ctx.fetchA(
      "/v1/status",
      jsonPost({ install_id: installId, platform: "linux" }, { "cf-connecting-ip": "10.36.0.3" }),
    );
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as { ok: boolean; state: string; channel: string };
    expect(statusBody.ok).toBe(true);
    expect(statusBody.state).toBe("pending");
    expect(statusBody.channel).toBe("beta");
    expect(JSON.stringify(statusBody)).not.toContain("handoff@example.com");
  });
});
