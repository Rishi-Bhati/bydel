/**
 * H10 / S5 / C6 server additions for the multi-project admin UI:
 * - GET /api/admin/projects/:id/security/monitoring (hourly signups, confirmations, blocked reasons, anomalies)
 * - the public_request_hourly rollup written by every public request and pruned by the cron
 * - GET /api/admin/projects/:id/pages returns the built-in wording as `defaults`
 * Every route is checked against two clashing projects (same email, same ids).
 */
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createClashContext, jsonPatch, jsonPost, jsonPut } from "./clash-helpers";
import { runCron } from "../src/cron";
import { blockedReason, buildMonitoringReport } from "../src/security-monitoring";
import { scope } from "../src/data";

interface Monitoring {
  ok: boolean;
  project_id: string;
  hours: number;
  series: { hour: string; signups: number; confirm_sent: number; confirmed: number; blocked: number }[];
  totals: { requests: number; signups: number; confirm_sent: number; confirmed: number; blocked: number };
  confirmation_rate: { sent: number; confirmed: number; rate: number | null; previous_rate: number | null };
  blocked_by_reason: { reason: string; count: number }[];
  by_endpoint: { endpoint: string; accepted: number; blocked: number }[];
  anomalies: { kind: string; level: string; message: string }[];
  attack_mode: { active: boolean };
}

const hourAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

describe("S5 security monitoring", () => {
  it("groups blocked results into reasons", () => {
    expect(blockedReason("rate_limited")).toBe("rate_limited");
    expect(blockedReason("too_many_requests")).toBe("rate_limited");
    expect(blockedReason("honeypot")).toBe("honeypot");
    expect(blockedReason("invalid_email")).toBe("invalid_input");
    expect(blockedReason("check_email")).toBeNull();
    expect(blockedReason("ok")).toBeNull();
  });

  it("records real public requests in the hourly rollup, per project", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const r1 = await ctx.fetchA("/v1/subscribe", jsonPost({ email: "first@example.com" }, { "cf-connecting-ip": "198.51.100.40" }));
    expect(r1.status).toBe(200);
    const r2 = await ctx.fetchA("/v1/subscribe", jsonPost({ email: "not-an-email" }, { "cf-connecting-ip": "198.51.100.41" }));
    expect(r2.status).toBe(400);

    const res = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/security/monitoring?hours=24`);
    expect(res.status).toBe(200);
    const a = (await res.json()) as Monitoring;
    expect(a.project_id).toBe(ctx.fixture.projectA);
    expect(a.hours).toBe(24);
    expect(a.series).toHaveLength(24);
    expect(a.totals.signups).toBe(1);
    expect(a.totals.blocked).toBe(1);
    expect(a.blocked_by_reason).toEqual([{ reason: "invalid_input", count: 1 }]);
    expect(a.by_endpoint.find((e) => e.endpoint === "subscribe")).toEqual({ endpoint: "subscribe", accepted: 1, blocked: 1 });

    // Project B saw nothing, although it has the same subscriber email and ids.
    const b = (await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/security/monitoring`)).json()) as Monitoring;
    expect(b.project_id).toBe(ctx.fixture.projectB);
    expect(b.totals.requests).toBe(0);
    expect(b.blocked_by_reason).toEqual([]);

    // Nothing in the report or the rollup carries an address.
    expect(JSON.stringify(a)).not.toContain("@");
    const rows = await env.DB.prepare("SELECT * FROM public_request_hourly").all();
    expect(JSON.stringify(rows.results)).not.toContain("@");
  });

  it("computes confirmation rate against the window before and isolates clashing projects", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    // A: 10 confirmations requested in the last 24 h, 4 confirmed; the 24 h before: 10 requested, 9 confirmed.
    for (let i = 0; i < 10; i++) {
      await ctx.scopeA.recordPublicRequest({ endpoint: "subscribe", result: "check_email", at: hourAgo(2) }, 1000);
      await ctx.scopeA.recordPublicRequest({ endpoint: "subscribe", result: "check_email", at: hourAgo(30) }, 1000);
    }
    await ctx.scopeA.recordPublicRequest({ endpoint: "subscribe", result: "honeypot", at: hourAgo(1) }, 1000);
    await ctx.scopeA.recordPublicRequest({ endpoint: "config", result: "rate_limited", at: hourAgo(1) }, 1000);
    // B: same shapes, different numbers, written in the same hours.
    await ctx.scopeB.recordPublicRequest({ endpoint: "subscribe", result: "check_email", at: hourAgo(2) }, 1000);

    const insertConfirmed = async (projectId: string, n: number, at: string, prefix: string) => {
      for (let i = 0; i < n; i++) {
        await env.DB.prepare(
          `INSERT INTO subscribers (project_id, id, email, status, channel, signup_build_channel, source,
             consent_method, consent_source, confirmed_at, created_at, updated_at)
           VALUES (?, ?, ?, 'subscribed', 'stable', 'website', 'website', 'double_opt_in', 'website', ?, ?, ?)`,
        )
          .bind(projectId, `${prefix}-${i}`, `${prefix}-${i}@example.com`, at, at, at)
          .run();
      }
    };
    await insertConfirmed(ctx.fixture.projectA, 4, hourAgo(1), "rate-now");
    await insertConfirmed(ctx.fixture.projectA, 9, hourAgo(29), "rate-before");
    // Same ids in B: must not count for A.
    await insertConfirmed(ctx.fixture.projectB, 4, hourAgo(1), "rate-now");

    const a = (await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/security/monitoring?hours=24`)).json()) as Monitoring;
    expect(a.totals.confirm_sent).toBe(10);
    expect(a.totals.confirmed).toBe(4);
    expect(a.confirmation_rate.rate).toBeCloseTo(0.4);
    expect(a.confirmation_rate.previous_rate).toBeCloseTo(0.9);
    expect(a.blocked_by_reason).toEqual([
      { reason: "honeypot", count: 1 },
      { reason: "rate_limited", count: 1 },
    ]);

    const b = (await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/security/monitoring?hours=24`)).json()) as Monitoring;
    expect(b.totals.confirm_sent).toBe(1);
    expect(b.totals.confirmed).toBe(4);
    expect(b.totals.blocked).toBe(0);
    expect(b.confirmation_rate.previous_rate).toBeNull();
  });

  it("flags anomalies: spike, confirmation drop, blocked share and attack mode", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const nowMs = Date.now();
    for (let i = 0; i < 30; i++) {
      await ctx.scopeA.recordPublicRequest({ endpoint: "subscribe", result: "check_email", at: new Date(nowMs).toISOString() }, 1000);
      await ctx.scopeA.recordPublicRequest({ endpoint: "subscribe", result: "check_email", at: hourAgo(30) }, 1000);
      await ctx.scopeA.recordPublicRequest({ endpoint: "subscribe", result: "challenge_required", at: hourAgo(3) }, 1000);
      await ctx.scopeA.recordPublicRequest({ endpoint: "subscribe", result: "rate_limited", at: hourAgo(3) }, 1000);
    }
    await env.DB.prepare(
      `INSERT INTO subscribers (project_id, id, email, status, channel, signup_build_channel, source,
         consent_method, consent_source, confirmed_at, created_at, updated_at)
       SELECT ?, 'old-' || value, 'old-' || value || '@example.com', 'subscribed', 'stable', 'website', 'website',
         'double_opt_in', 'website', ?, ?, ?
       FROM json_each('[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25]')`,
    )
      .bind(ctx.fixture.projectA, hourAgo(29), hourAgo(29), hourAgo(29))
      .run();

    const report = await buildMonitoringReport(ctx.scopeA, 24, { nowMs, attackActive: true });
    const kinds = report.anomalies.map((x) => x.kind).sort();
    expect(kinds).toEqual(["attack_mode", "blocked_share", "confirmation_drop", "signup_spike"]);

    // Project B: no anomalies from A's traffic.
    const b = await buildMonitoringReport(ctx.scopeB, 24, { nowMs });
    expect(b.anomalies).toEqual([]);
  });

  it("falls back to 24 hours for unknown windows and needs an admin session", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const res = (await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/security/monitoring?hours=9999`)).json()) as Monitoring;
    expect(res.hours).toBe(24);
    const week = (await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/security/monitoring?hours=168`)).json()) as Monitoring;
    expect(week.series).toHaveLength(168);

    const anon = await ctx.fetchDefault(`/api/admin/projects/${ctx.fixture.projectA}/security/monitoring`);
    expect(anon.status).toBe(401);
    const unknown = await ctx.adminFetch("/api/admin/projects/nope-project/security/monitoring");
    expect(unknown.status).toBe(404);
  });

  it("cron prunes hourly counts older than 90 days and keeps recent ones", async () => {
    const ctx = await createClashContext();
    await ctx.scopeA.recordPublicRequest({ endpoint: "config", result: "ok", at: new Date(Date.now() - 91 * 86_400_000).toISOString() }, 1000);
    await ctx.scopeA.recordPublicRequest({ endpoint: "config", result: "ok", at: hourAgo(1) }, 1000);
    await runCron(env);
    const rows = await env.DB.prepare("SELECT hour FROM public_request_hourly WHERE project_id = ?").bind(ctx.fixture.projectA).all<{ hour: string }>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]!.hour).toBe(hourAgo(1).slice(0, 13));
  });
});

describe("H10 page texts editor data", () => {
  it("returns the built-in wording per project as defaults, isolated between clashing projects", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}`, {
      method: "PATCH",
      body: JSON.stringify({ config: { brand: { wordmark: "Alpha News" } } }),
    });
    const put = await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}/pages`,
      jsonPut({ page: "subscribe", key: "heading", value: "Join Alpha" }),
    );
    expect(put.status).toBe(200);
    const a = (await put.json()) as { pages: Record<string, Record<string, string>>; defaults: Record<string, Record<string, string>> };
    expect(a.pages.subscribe?.heading).toBe("Join Alpha");
    expect(a.defaults.subscribe?.heading).toBe("Subscribe to Alpha News");
    expect(Object.keys(a.defaults).sort()).toEqual(["confirm", "manage", "prompt", "subscribe", "unsubscribe"]);

    const b = (await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/pages`)).json()) as typeof a;
    expect(b.pages.subscribe?.heading).toBeUndefined();
    expect(b.defaults.subscribe?.heading).not.toContain("Alpha News");
  });
});

describe("S5 daily security summary email", () => {
  it("stores, validates, and clears defaults.alert_email on /api/admin/instance", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    const bad = await ctx.adminFetch("/api/admin/instance", jsonPatch({ defaults: { alert_email: "not-an-email" } }));
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("invalid_alert_email");

    const setRes = await ctx.adminFetch("/api/admin/instance", jsonPatch({ defaults: { alert_email: "Ops@Example.COM" } }));
    expect(setRes.status).toBe(200);
    const setBody = (await setRes.json()) as { defaults: { alert_email: string | null } };
    expect(setBody.defaults.alert_email).toBe("ops@example.com");

    const getRes = await ctx.adminFetch("/api/admin/instance");
    expect(getRes.status).toBe(200);
    expect(((await getRes.json()) as { defaults: { alert_email: string | null } }).defaults.alert_email).toBe(
      "ops@example.com",
    );

    const clearRes = await ctx.adminFetch("/api/admin/instance", jsonPatch({ defaults: { alert_email: null } }));
    expect(clearRes.status).toBe(200);
    expect(((await clearRes.json()) as { defaults: { alert_email: string | null } }).defaults.alert_email).toBeNull();
  });

  it("skips when unset or quiet, sends once per UTC day via delivery pipeline when anomalies exist, and repeats next day", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    // Anchor to today (UTC) at 12:30 on the real clock: runCron takes nowMs, but
    // other writes (attack-mode toggles, delivery) use the wall clock, so a fixed
    // date breaks once it has passed. Expected days below derive from these anchors.
    const day1Ms = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 12 * 3_600_000 + 30 * 60_000;
    const day2Ms = day1Ms + 86_400_000;

    // 1. No alert_email set -> skipped even if an anomaly exists.
    const on1 = await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}/security/attack-mode`,
      jsonPut({ manual: true }),
    );
    expect(on1.status).toBe(200);
    const noEmailRun = await runCron(env, { nowMs: day1Ms });
    expect(noEmailRun.securityDigest.sent).toBe(false);
    expect(noEmailRun.securityDigest.skippedReason).toBe("no_alert_email");

    // 2. Configure alert_email, turn off attack mode -> quiet instance, skipped.
    await ctx.adminFetch(
      "/api/admin/instance",
      jsonPatch({ public_url: "https://bydel.example.com", defaults: { alert_email: "ops@example.com" } }),
    );
    const off1 = await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}/security/attack-mode`,
      jsonPut({ manual: false }),
    );
    expect(off1.status).toBe(200);
    const quietRun = await runCron(env, { nowMs: day1Ms });
    expect(quietRun.securityDigest.sent).toBe(false);
    expect(quietRun.securityDigest.skippedReason).toBe("no_anomalies");
    const outboxQuiet = await scope(env, "default").listOutbox(20);
    expect(outboxQuiet.filter((m) => m.to_address === "ops@example.com")).toHaveLength(0);

    // 3. Trigger anomalies on project A (attack mode + signup spike) -> sends 1 email on day 1.
    const on2 = await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}/security/attack-mode`,
      jsonPut({ manual: true }),
    );
    expect(on2.status).toBe(200);
    for (let i = 0; i < 15; i++) {
      await ctx.scopeA.recordPublicRequest(
        { endpoint: "subscribe", result: "check_email", at: new Date(day1Ms - 60_000).toISOString() },
        1000,
      );
    }

    const firstSend = await runCron(env, { nowMs: day1Ms });
    expect(firstSend.securityDigest.sent).toBe(true);
    expect(firstSend.securityDigest.day).toBe(new Date(day1Ms).toISOString().slice(0, 10));
    expect(firstSend.securityDigest.projectsAffected).toBe(1);
    expect(firstSend.securityDigest.anomalyCount).toBeGreaterThanOrEqual(2);

    const outboxAfterFirst = (await scope(env, "default").listOutbox(20)).filter(
      (m) => m.to_address === "ops@example.com",
    );
    expect(outboxAfterFirst).toHaveLength(1);
    const digestMsg = await scope(env, "default").getOutboxItem(outboxAfterFirst[0]!.id);
    expect(digestMsg?.subject).toContain(new Date(day1Ms).toISOString().slice(0, 10));
    expect(digestMsg?.text).toContain(ctx.fixture.projectA);
    expect(digestMsg?.text).toContain("Attack mode is on");
    expect(digestMsg?.text).toContain("https://bydel.example.com/admin/#/p/");
    expect(digestMsg?.text).not.toContain(ctx.fixture.projectB);

    // 4. Running cron again on the same UTC day hits the per-day idempotency key and sends nothing.
    const repeatSameDay = await runCron(env, { nowMs: day1Ms + 300_000 });
    expect(repeatSameDay.securityDigest.sent).toBe(false);
    expect(repeatSameDay.securityDigest.idempotentHit).toBe(true);
    expect(repeatSameDay.securityDigest.skippedReason).toBe("already_sent");
    const outboxAfterRepeat = (await scope(env, "default").listOutbox(20)).filter(
      (m) => m.to_address === "ops@example.com",
    );
    expect(outboxAfterRepeat).toHaveLength(1);

    // 5. Next UTC day sends a fresh digest because the idempotency key includes the UTC day.
    const nextDay = await runCron(env, { nowMs: day2Ms });
    expect(nextDay.securityDigest.sent).toBe(true);
    expect(nextDay.securityDigest.day).toBe(new Date(day2Ms).toISOString().slice(0, 10));
    const outboxNextDay = (await scope(env, "default").listOutbox(20)).filter(
      (m) => m.to_address === "ops@example.com",
    );
    expect(outboxNextDay).toHaveLength(2);
  });
});
