import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { DEFAULT_PROJECT_CONFIG, validateProjectConfig, type ProjectConfig } from "../src/config";
import { scope } from "../src/data";
import { encryptString } from "../src/delivery/secrets";
import {
  DEFAULT_ATTACK_MODE_CONFIG,
  evaluateProjectAttackMode,
  getProjectAttackModeStatus,
  recordSignupAndEvaluateAttackMode,
  setManualAttackMode,
  sweepAttackMode,
} from "../src/attack-mode";
import { checkSubscribeRateLimit } from "../src/ratelimit";
import { DEFAULT_DISPOSABLE_DOMAINS, domainCandidates, normalizeDomain } from "../src/disposable";
import { hashApiKey } from "../src/send-api";
import { resetTurnstileTransport, setTurnstileTransport, TURNSTILE_TEST_KEYS } from "../src/turnstile";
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

describe("S3: rate limit tiers, attack mode, and disposable-domain list", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM rate_limits"),
      env.DB.prepare("DELETE FROM project_attack_state"),
      env.DB.prepare("DELETE FROM signup_rate_windows"),
      env.DB.prepare("DELETE FROM project_turnstile"),
      env.DB.prepare("DELETE FROM turnstile_used_tokens"),
      env.DB.prepare("DELETE FROM instance_defaults WHERE key = 'block_disposable_domains'"),
    ]);
  });

  afterEach(() => {
    resetTurnstileTransport();
  });

  // -------------------------------------------------------------------------
  // 1. Config validation for rate_limits, attack_mode, and security
  // -------------------------------------------------------------------------
  it("validates rate_limits, attack_mode, and security project config sections", () => {
    const valid = validateProjectConfig({
      rate_limits: {
        window_seconds: 300,
        subscribe_per_ip: 5,
        subscribe_with_token_per_ip: 25,
        subscribe_per_project: 200,
      },
      attack_mode: {
        enabled: true,
        window_seconds: 60,
        baseline_windows: 10,
        spike_multiplier: 4,
        min_threshold: 15,
        clear_multiplier: 2,
        clear_threshold: 4,
        cooldown_windows: 3,
      },
      security: {
        block_disposable_domains: true,
        disposable_allow: ["allowed.example.com"],
        disposable_block: ["blocked.example.com"],
      },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.rate_limits?.subscribe_with_token_per_ip).toBe(25);
      expect(valid.value.attack_mode?.cooldown_windows).toBe(3);
      expect(valid.value.security?.block_disposable_domains).toBe(true);
      expect(valid.value.security?.disposable_allow).toEqual(["allowed.example.com"]);
    }

    const invalid = validateProjectConfig({
      rate_limits: {
        window_seconds: 5,
        subscribe_per_ip: 20,
        subscribe_with_token_per_ip: 10,
      },
      attack_mode: {
        enabled: "yes",
        cooldown_windows: 0,
      },
      security: {
        block_disposable_domains: "on",
        disposable_allow: ["not a domain"],
      },
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      const paths = invalid.errors.map((e) => e.path);
      expect(paths).toContain("rate_limits.window_seconds");
      expect(paths).toContain("rate_limits.subscribe_with_token_per_ip");
      expect(paths).toContain("attack_mode.enabled");
      expect(paths).toContain("attack_mode.cooldown_windows");
      expect(paths).toContain("security.block_disposable_domains");
      expect(paths).toContain("security.disposable_allow[0]");
    }
  });

  // -------------------------------------------------------------------------
  // 2. Rate limit tiers: no-token stricter than with-token + per-project overall + global per-IP
  // -------------------------------------------------------------------------
  it("enforces stricter no-token limits than with-token limits, plus per-project overall and global per-IP tiers", async () => {
    const clash = await seedClashProjects();
    const cfg = await updateProjectConfig(clash.projectA, {
      rate_limits: {
        window_seconds: 600,
        subscribe_per_ip: 3,
        subscribe_with_token_per_ip: 6,
        subscribe_per_project: 12,
      },
    });

    // No-token requests from one IP hit limit at #4
    const noTokenIp = "10.10.1.1";
    for (let i = 0; i < 3; i++) {
      const r = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
        method: "POST",
        headers: ipHeaders(noTokenIp, { "content-type": "application/json" }),
        body: JSON.stringify({ email: `notok-${i}@example.com` }),
      });
      expect(r.status).toBe(200);
    }
    const noTokenBlocked = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: ipHeaders(noTokenIp, { "content-type": "application/json" }),
      body: JSON.stringify({ email: "notok-3@example.com" }),
    });
    expect(noTokenBlocked.status).toBe(429);

    // With-token requests from a different IP get the higher tier (6 allowed, 7th blocked)
    await scope(env, clash.projectA).setTurnstileSecretEnc(
      await encryptString(env, TURNSTILE_TEST_KEYS.secretPass),
    );
    setTurnstileTransport(async (req) => ({
      success: req.secret === TURNSTILE_TEST_KEYS.secretPass,
      hostname: "bydel.example.com",
    }));
    const tokenIp = "10.10.1.2";
    for (let i = 0; i < 6; i++) {
      const r = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
        method: "POST",
        headers: ipHeaders(tokenIp, { "content-type": "application/json" }),
        body: JSON.stringify({ email: `withtok-${i}@example.com`, turnstile_token: `tok-valid-${i}` }),
      });
      expect(r.status).toBe(200);
    }
    const tokenBlocked = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: ipHeaders(tokenIp, { "content-type": "application/json" }),
      body: JSON.stringify({ email: "withtok-6@example.com", turnstile_token: "tok-valid-6" }),
    });
    expect(tokenBlocked.status).toBe(429);

    // Per-project overall cap (12): 3 + 6 = 9 already counted; 3 more from fresh IPs succeed, 13th hits project_overall
    for (let i = 0; i < 3; i++) {
      const r = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
        method: "POST",
        headers: ipHeaders(`10.10.2.${i + 1}`, { "content-type": "application/json" }),
        body: JSON.stringify({ email: `overall-${i}@example.com` }),
      });
      expect(r.status).toBe(200);
    }
    const overallReq = new Request(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      headers: ipHeaders("10.10.2.99"),
    });
    const overallCheck = await checkSubscribeRateLimit(env, overallReq, clash.projectA, {
      hasTurnstileToken: false,
      config: cfg,
    });
    expect(overallCheck.allowed).toBe(false);
    expect(overallCheck.tier).toBe("project_overall");

    // Global per-IP tier stops spraying across projects
    const sprayIp = ipHeaders("10.10.9.9");
    const r1 = await checkSubscribeRateLimit(
      env,
      new Request("https://bydel.example.com/p/alpha/v1/subscribe", { headers: sprayIp }),
      clash.projectA,
      { hasTurnstileToken: false, globalLimit: 2, globalWindowSeconds: 60 },
    );
    const r2 = await checkSubscribeRateLimit(
      env,
      new Request("https://bydel.example.com/p/beta-proj/v1/subscribe", { headers: sprayIp }),
      clash.projectB,
      { hasTurnstileToken: false, globalLimit: 2, globalWindowSeconds: 60 },
    );
    const r3 = await checkSubscribeRateLimit(
      env,
      new Request("https://bydel.example.com/p/default/v1/subscribe", { headers: sprayIp }),
      "default",
      { hasTurnstileToken: false, globalLimit: 2, globalWindowSeconds: 60 },
    );
    expect(r1.allowed).toBe(true);
    expect(r2.allowed).toBe(true);
    expect(r3.allowed).toBe(false);
    expect(r3.tier).toBe("global_ip");
    // Many sequential subscribe/rate-limit calls: 30 s instead of the default 5 s on a busy machine.
  }, 30_000);

  // -------------------------------------------------------------------------
  // 3. Load-style test: burst trips automatic attack mode and clears after rate falls
  // -------------------------------------------------------------------------
  it("load-style test: signup burst trips automatic attack mode, enforces challenge_required, and clears after rate falls", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const cfgA = await updateProjectConfig(ctx.fixture.projectA, {
      confirmation: {
        ...DEFAULT_PROJECT_CONFIG.confirmation,
        app: "off",
        attack_fallback: true,
      },
      attack_mode: {
        ...DEFAULT_ATTACK_MODE_CONFIG,
        enabled: true,
        window_seconds: 60,
        baseline_windows: 15,
        spike_multiplier: 5,
        min_threshold: 20,
        clear_multiplier: 2,
        clear_threshold: 5,
        cooldown_windows: 3,
      },
    });

    // Fire a burst of 25 authenticated app signups from 25 distinct IPs (no single IP hits per-IP rate limit)
    const rawAppKey = "bydel_sk_test_s3_burst_app_single_opt_in";
    await ctx.scopeA.createApiKey({
      id: "k-s3-burst",
      label: "S3 Burst App Key",
      keyPrefix: rawAppKey.slice(0, 16),
      keyHash: await hashApiKey(rawAppKey),
      categories: [],
      permissions: ["subscribers"],
    });
    let okCount = 0;
    let challengedCount = 0;
    let sampleChallengeUrl = "";
    for (let i = 1; i <= 25; i++) {
      const res = await ctx.fetchA(
        "/v1/subscribe",
        jsonPost(
          {
            email: `burst-${i}@example.com`,
            platform: "linux",
            install_id: `inst-burst-${String(i).padStart(4, "0")}`,
          },
          { "cf-connecting-ip": `10.20.0.${i}`, authorization: `Bearer ${rawAppKey}` },
        ),
      );
      const body = (await res.json()) as { ok: boolean; error?: string; next?: string; challenge_url?: string };
      if (res.status === 200) {
        okCount += 1;
        expect(body.next).toBe("done"); // single opt-in before attack mode trips
      } else {
        expect(res.status).toBe(403);
        expect(body.error).toBe("challenge_required");
        expect(body.challenge_url).toContain(`/p/${ctx.fixture.projectA}/subscribe?`);
        sampleChallengeUrl = body.challenge_url ?? "";
        challengedCount += 1;
      }
    }

    // 19 succeeded, #20 tripped attack mode and #20..#25 (6 requests) got challenge_required
    expect(okCount).toBe(19);
    expect(challengedCount).toBe(6);
    expect(sampleChallengeUrl).toContain("from=app");

    // /v1/config reflects attack mode and forces turnstile.mode = "always"
    const configRes = await ctx.fetchA("/v1/config", { headers: ipHeaders("10.20.1.1") });
    expect(configRes.status).toBe(200);
    const configBody = (await configRes.json()) as {
      attack_mode: boolean;
      turnstile: { mode: string };
    };
    expect(configBody.attack_mode).toBe(true);
    expect(configBody.turnstile.mode).toBe("always");

    // Admin API shows automatic attack mode alert on project A, inactive on project B
    const adminA = await ctx.adminFetch(
      `/api/newsletter/admin/security/attack-mode?project=${ctx.fixture.projectA}`,
    );
    expect(adminA.status).toBe(200);
    const adminABody = (await adminA.json()) as {
      ok: boolean;
      attack_mode: { active: boolean; auto: boolean; manual: boolean; reason: string | null; triggeredAt: string | null };
    };
    expect(adminABody.attack_mode.active).toBe(true);
    expect(adminABody.attack_mode.auto).toBe(true);
    expect(adminABody.attack_mode.manual).toBe(false);
    expect(adminABody.attack_mode.reason).toContain("signup_spike");
    expect(adminABody.attack_mode.triggeredAt).toBeTruthy();

    // Signup WITH a verified Turnstile token during attack mode succeeds, and attack_fallback forces double opt-in ("check_email")
    await scope(env, ctx.fixture.projectA).setTurnstileSecretEnc(
      await encryptString(env, TURNSTILE_TEST_KEYS.secretPass),
    );
    setTurnstileTransport(async (req) => ({
      success: req.secret === TURNSTILE_TEST_KEYS.secretPass,
      hostname: "example.com",
    }));
    const verifiedRes = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "verified-during-attack@example.com", platform: "linux", turnstile_token: "tok-ok-attack" },
        { "cf-connecting-ip": "10.20.1.2" },
      ),
    );
    expect(verifiedRes.status).toBe(200);
    expect(((await verifiedRes.json()) as { next: string }).next).toBe("check_email");

    // Project B is unaffected by project A's spike
    const projBRes = await ctx.fetchB(
      "/v1/subscribe",
      jsonPost({ email: "normal-b@example.com" }, { "cf-connecting-ip": "10.20.1.3" }),
    );
    expect(projBRes.status).toBe(200);

    // Now advance time through calm windows after the spike and verify hysteresis + auto-clear
    const triggeredMs = Date.parse(adminABody.attack_mode.triggeredAt!);
    const winMs = 60_000;

    // +1 window: completed trigger window is NOT calm -> quietWindows = 0, still active
    const t1 = await evaluateProjectAttackMode(env, ctx.fixture.projectA, cfgA, triggeredMs + 1 * winMs);
    expect(t1.auto).toBe(true);
    expect(t1.quietWindows).toBe(0);

    // +2 windows: 1 calm completed window -> quietWindows = 1, still active
    const t2 = await evaluateProjectAttackMode(env, ctx.fixture.projectA, cfgA, triggeredMs + 2 * winMs);
    expect(t2.auto).toBe(true);
    expect(t2.quietWindows).toBe(1);

    // +3 windows: 2 calm completed windows -> quietWindows = 2, still active
    const t3 = await evaluateProjectAttackMode(env, ctx.fixture.projectA, cfgA, triggeredMs + 3 * winMs);
    expect(t3.auto).toBe(true);
    expect(t3.quietWindows).toBe(2);

    // +4 windows: 3 consecutive calm completed windows -> cron sweep clears automatic attack mode!
    const sweep = await sweepAttackMode(env, triggeredMs + 4 * winMs);
    expect(sweep.checked).toBeGreaterThanOrEqual(1);
    expect(sweep.cleared).toBeGreaterThanOrEqual(1);

    const afterClear = await getProjectAttackModeStatus(env, ctx.fixture.projectA, cfgA, triggeredMs + 4 * winMs);
    expect(afterClear.active).toBe(false);
    expect(afterClear.auto).toBe(false);
    expect(afterClear.triggeredAt).toBeNull();

    // Simulate the spike window now being 4 windows in the past so a live HTTP signup at Date.now()
    // lands in a fresh calm window and succeeds without challenge_required.
    await env.DB.prepare("UPDATE signup_rate_windows SET window_start = window_start - ? WHERE project_id = ?")
      .bind(4 * 60, ctx.fixture.projectA)
      .run();

    const recovered = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "after-clear@example.com", platform: "linux" },
        { "cf-connecting-ip": "10.20.1.4", authorization: `Bearer ${rawAppKey}` },
      ),
    );
    expect(recovered.status).toBe(200);
    expect(((await recovered.json()) as { next: string }).next).toBe("done");
    // 25-request signup burst plus window evaluations: 30 s instead of the default 5 s on a busy machine.
  }, 30_000);

  // -------------------------------------------------------------------------
  // 4. Manual attack mode persists across auto-cooldown and can be toggled via Admin API
  // -------------------------------------------------------------------------
  it("supports manual attack mode toggle via admin API and never auto-clears manual mode", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    // Toggle manual attack mode ON for default project and verify overview reports it
    const onRes = await ctx.adminFetch("/api/newsletter/admin/security/attack-mode", jsonPut({ manual: true }));
    expect(onRes.status).toBe(200);
    const onBody = (await onRes.json()) as { ok: boolean; attack_mode: { active: boolean; manual: boolean; auto: boolean } };
    expect(onBody.attack_mode.active).toBe(true);
    expect(onBody.attack_mode.manual).toBe(true);
    expect(onBody.attack_mode.auto).toBe(false);

    const overviewRes = await ctx.adminFetch("/api/newsletter/admin/overview");
    expect(overviewRes.status).toBe(200);
    const overviewBody = (await overviewRes.json()) as { attackMode: { active: boolean; manual: boolean } };
    expect(overviewBody.attackMode.active).toBe(true);
    expect(overviewBody.attackMode.manual).toBe(true);

    // Even far in the future with zero traffic, manual attack mode stays active
    const futureStatus = await evaluateProjectAttackMode(
      env,
      "default",
      DEFAULT_PROJECT_CONFIG,
      Date.now() + 3_600_000,
    );
    expect(futureStatus.active).toBe(true);
    expect(futureStatus.manual).toBe(true);

    // Operator turns manual attack mode OFF
    const offRes = await ctx.adminFetch("/api/newsletter/admin/security/attack-mode", jsonPut({ manual: false }));
    expect(offRes.status).toBe(200);
    expect(((await offRes.json()) as { attack_mode: { active: boolean; manual: boolean } }).attack_mode.active).toBe(
      false,
    );

    // Operator can also force-reset an automatic trigger with reset_auto: true
    const t0 = 1_750_000_000_000;
    const lowCfg: ProjectConfig = {
      ...structuredClone(DEFAULT_PROJECT_CONFIG),
      attack_mode: { ...DEFAULT_ATTACK_MODE_CONFIG, min_threshold: 3 },
    };
    for (let i = 0; i < 3; i++) {
      await recordSignupAndEvaluateAttackMode(env, ctx.fixture.projectA, lowCfg, t0);
    }
    expect((await getProjectAttackModeStatus(env, ctx.fixture.projectA, lowCfg, t0)).auto).toBe(true);

    await setManualAttackMode(env, ctx.fixture.projectA, false, { resetAuto: true, nowMs: t0 });
    expect((await getProjectAttackModeStatus(env, ctx.fixture.projectA, lowCfg, t0)).active).toBe(false);
  });

  // -------------------------------------------------------------------------
  // 5. Disposable-domain list: built-in seeding, editable Admin API, subdomain matching & overrides
  // -------------------------------------------------------------------------
  it("manages the editable disposable-domain list via admin API and enforces exact/subdomain blocking & overrides", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    // Unit helpers
    expect(normalizeDomain("  @Disposable.Example.COM. ")).toBe("disposable.example.com");
    expect(normalizeDomain("not a domain")).toBeNull();
    expect(domainCandidates("a.b.example.com")).toEqual(["a.b.example.com", "b.example.com", "example.com"]);

    // Built-in list is seeded by migration
    const listRes = await ctx.adminFetch("/api/newsletter/admin/security/disposable-domains");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { ok: boolean; total: number; rows: { domain: string; source: string }[] };
    expect(listBody.total).toBe(DEFAULT_DISPOSABLE_DOMAINS.length);

    // Operator adds a custom domain
    const addRes = await ctx.adminFetch(
      "/api/newsletter/admin/security/disposable-domains",
      jsonPost({ domains: ["disposable.example.com", "bad domain!"] }),
    );
    expect(addRes.status).toBe(201);
    const addBody = (await addRes.json()) as { ok: boolean; added: string[]; invalid: string[] };
    expect(addBody.added).toEqual(["disposable.example.com"]);
    expect(addBody.invalid).toEqual(["bad domain!"]);

    // Search filter finds it
    const searchRes = await ctx.adminFetch(
      "/api/newsletter/admin/security/disposable-domains?query=disposable.example.com",
    );
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as { total: number; rows: { domain: string; source: string }[] };
    expect(searchBody.total).toBe(1);
    expect(searchBody.rows[0]?.source).toBe("custom");

    // Disabled by default -> signup succeeds
    const allowedDefault = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost({ email: "user@disposable.example.com" }, { "cf-connecting-ip": "10.30.0.1" }),
    );
    expect(allowedDefault.status).toBe(200);

    // Enable disposable blocking on project A -> blocks exact domain AND subdomain, logs reason
    await updateProjectConfig(ctx.fixture.projectA, {
      security: {
        block_disposable_domains: true,
        disposable_allow: [],
        disposable_block: ["extra-block.example.com"],
      },
    });

    const blockedExact = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost({ email: "u1@disposable.example.com" }, { "cf-connecting-ip": "10.30.0.2" }),
    );
    expect(blockedExact.status).toBe(400);
    expect(((await blockedExact.json()) as { error: string }).error).toBe("disposable_email");

    const blockedSub = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost({ email: "u2@mail.disposable.example.com" }, { "cf-connecting-ip": "10.30.0.2" }),
    );
    expect(blockedSub.status).toBe(400);
    expect(((await blockedSub.json()) as { error: string }).error).toBe("disposable_email");

    const blockedProjectExtra = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost({ email: "u3@extra-block.example.com" }, { "cf-connecting-ip": "10.30.0.2" }),
    );
    expect(blockedProjectExtra.status).toBe(400);

    // Blocked request reason is recorded in public_request_log
    const logsA = await scope(env, ctx.fixture.projectA).listPublicRequests(10);
    expect(logsA.some((l) => l.result === "disposable_email")).toBe(true);

    // Project-level disposable_allow overrides the instance blocklist
    await updateProjectConfig(ctx.fixture.projectA, {
      security: {
        block_disposable_domains: true,
        disposable_allow: ["disposable.example.com"],
        disposable_block: [],
      },
    });
    const allowedOverride = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost({ email: "u4@sub.disposable.example.com" }, { "cf-connecting-ip": "10.30.0.3" }),
    );
    expect(allowedOverride.status).toBe(200);

    // Removing the domain via DELETE unblocks it globally; reset restores built-in list
    const delRes = await ctx.adminFetch("/api/newsletter/admin/security/disposable-domains/disposable.example.com", {
      method: "DELETE",
    });
    expect(delRes.status).toBe(200);

    const delMissing = await ctx.adminFetch(
      "/api/newsletter/admin/security/disposable-domains/disposable.example.com",
      { method: "DELETE" },
    );
    expect(delMissing.status).toBe(404);

    const resetRes = await ctx.adminFetch("/api/newsletter/admin/security/disposable-domains/reset", {
      method: "POST",
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as { ok: boolean; reset: boolean; total: number };
    expect(resetBody.total).toBe(DEFAULT_DISPOSABLE_DOMAINS.length);
  });
});
