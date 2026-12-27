/**
 * H17 email dashboard API (design/21.10): overview figures/series/latency,
 * message log + detail + resend, connection health, domains, problems,
 * retention, and the 1M-row overview performance check (21.9).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env, SELF } from "cloudflare:test";
import { scope } from "../src/data";
import { getDashboardFigures, runDashboardRetention } from "../src/data";
import { createClashContext, jsonPost } from "./clash-helpers";
import { setupTestDb } from "./helpers";

const NOW = Date.now();
function iso(hoursAgo: number): string {
  return new Date(NOW - hoursAgo * 3_600_000).toISOString();
}

let seq = 0;
async function insertMessage(opts: {
  projectId: string;
  status: string;
  connectionId?: string;
  categoryId?: string;
  campaignId?: string | null;
  subscriberId?: string | null;
  to?: string;
  subject?: string;
  createdHoursAgo?: number;
  error?: string | null;
  remoteId?: string | null;
}): Promise<string> {
  seq += 1;
  const id = `bbbbbbbb-0000-4000-8000-${String(seq).padStart(12, "0")}`;
  const created = iso(opts.createdHoursAgo ?? 1);
  const to = opts.to ?? `user${seq}@example.com`;
  const domain = to.slice(to.lastIndexOf("@") + 1).toLowerCase();
  const bucket = `${created.slice(0, 13)}:00:00Z`;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO messages (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
         idempotency_key, remote_id, status, error, attempts, to_address, subject, to_domain, handed_at, delivered_at, last_event_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'news', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      opts.projectId,
      opts.categoryId ?? "updates",
      opts.campaignId ?? null,
      opts.subscriberId ?? null,
      opts.connectionId ?? "outbox-default",
      `idem-${id}`,
      opts.remoteId ?? null,
      opts.status,
      opts.error ?? null,
      to,
      opts.subject ?? "Hello there",
      domain,
      created,
      opts.status === "delivered" ? created : null,
      created,
      created,
      created,
    ),
    env.DB.prepare(
      `INSERT INTO message_stats (bucket_hour, project_id, category_id, connection_id, status, count) VALUES (?, ?, ?, ?, ?, 1)
       ON CONFLICT(bucket_hour, project_id, category_id, connection_id, status) DO UPDATE SET count = count + 1`,
    ).bind(bucket, opts.projectId, opts.categoryId ?? "updates", opts.connectionId ?? "outbox-default", opts.status),
  ]);
  return id;
}

async function insertEvent(opts: { connectionId?: string; projectId?: string; messageId?: string; type: string; bounceKind?: string | null; createdHoursAgo?: number }): Promise<void> {
  const created = iso(opts.createdHoursAgo ?? 1);
  await env.DB.prepare(
    "INSERT INTO delivery_events (connection_id, project_id, message_id, type, bounce_kind, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(opts.connectionId ?? "outbox-default", opts.projectId ?? "alpha", opts.messageId ?? null, opts.type, opts.bounceKind ?? null, "detail", created)
    .run();
}

describe("H17 email dashboard API", () => {
  beforeEach(async () => {
    await setupTestDb();
    seq = 0;
  });

  it("overview: figures with previous period, series, latency and breakdowns", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const a = ctx.fixture.projectA;
    // Current 7d: 3 delivered, 1 bounced(hard), 1 failed, 1 unknown. Previous 7d: 2 delivered.
    await insertMessage({ projectId: a, status: "delivered" });
    await insertMessage({ projectId: a, status: "delivered" });
    await insertMessage({ projectId: a, status: "delivered" });
    const bouncedId = await insertMessage({ projectId: a, status: "bounced" });
    await insertEvent({ projectId: a, messageId: bouncedId, type: "bounced", bounceKind: "hard" });
    await insertMessage({ projectId: a, status: "failed", error: "provider_down" });
    await insertMessage({ projectId: a, status: "unknown" });
    await insertMessage({ projectId: a, status: "delivered", createdHoursAgo: 24 * 10 });
    await insertMessage({ projectId: a, status: "delivered", createdHoursAgo: 24 * 11 });
    // Latency samples for outbox-default (scoped to project a).
    for (let i = 0; i < 10; i++) {
      await env.DB.prepare(
        "INSERT INTO message_latency (bucket_hour, project_id, connection_id, kind, ms) VALUES (?, ?, 'outbox-default', 'handed_to_delivered', ?)",
      )
        .bind(`${iso(1).slice(0, 13)}:00:00Z`, a, 100 + i * 10)
        .run();
    }

    const res = await ctx.adminFetch(`/api/admin/email/overview?period=7d&project=${a}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      current: Record<string, number>;
      previous: Record<string, number>;
      series: { bucket: string; status: string; count: number }[];
      latency: { connection_id: string; kind: string; p50: number | null }[];
      breakdowns: { by_connection: { key: string; handed: number }[]; by_domain: { key: string; handed: number }[] };
    };
    expect(body.current.handed).toBe(6);
    expect(body.current.delivered).toBe(3);
    expect(body.current.delivery_rate).toBe(0.5);
    expect(body.current.bounced_hard).toBe(1);
    expect(body.current.bounced).toBe(1);
    expect(body.current.failed).toBe(1);
    expect(body.current.unknown).toBe(1);
    expect(body.previous.delivered).toBe(2);
    expect(body.series.length).toBeGreaterThan(0);
    expect(body.series.some((s) => s.status === "delivered")).toBe(true);
    const lat = body.latency.find((l) => l.kind === "handed_to_delivered");
    expect(lat?.p50).toBe(150);
    expect(body.breakdowns.by_connection[0]?.key).toBe("outbox-default");
    expect(body.breakdowns.by_domain[0]?.key).toBe("example.com");
  });

  it("messages: keyset pagination, search, state filter, and project isolation", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const a = ctx.fixture.projectA;
    const b = ctx.fixture.projectB;
    const first = await insertMessage({ projectId: a, status: "delivered", to: "findme@example.com", createdHoursAgo: 3 });
    await insertMessage({ projectId: a, status: "failed", to: "other@example.com", createdHoursAgo: 2 });
    await insertMessage({ projectId: a, status: "delivered", to: "third@example.com", createdHoursAgo: 1 });
    await insertMessage({ projectId: b, status: "delivered", to: "findme@example.com", createdHoursAgo: 1 });

    const page1 = await (await ctx.adminFetch(`/api/admin/email/messages?project=${a}&limit=2`)).json() as { rows: { id: string }[]; next_cursor: string | null };
    expect(page1.rows).toHaveLength(2);
    expect(page1.next_cursor).toBeTruthy();
    const page2 = await (await ctx.adminFetch(`/api/admin/email/messages?project=${a}&limit=2&cursor=${encodeURIComponent(page1.next_cursor!)}`)).json() as { rows: { id: string }[] };
    expect(page2.rows.map((r) => r.id)).toContain(first);
    expect(new Set([...page1.rows.map((r) => r.id), ...page2.rows.map((r) => r.id)]).size).toBe(3);

    const found = await (await ctx.adminFetch(`/api/admin/email/messages?project=${a}&q=findme@example.com`)).json() as { rows: unknown[] };
    expect(found.rows).toHaveLength(1);

    const failedOnly = await (await ctx.adminFetch(`/api/admin/email/messages?project=${a}&state=failed`)).json() as { rows: { status: string }[] };
    expect(failedOnly.rows).toHaveLength(1);
    expect(failedOnly.rows[0]?.status).toBe("failed");

    // Project view mount never returns the other project's rows.
    const projView = await (await ctx.adminFetch(`/api/admin/projects/${b}/email/messages?q=findme@example.com`)).json() as { rows: { project_id: string }[] };
    expect(projView.rows).toHaveLength(1);
    expect(projView.rows[0]?.project_id).toBe(b);
  });

  it("message detail, timeline, outbox body preview, and resend rules", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const a = ctx.fixture.projectA;
    // Topic mail only goes to someone who can unsubscribe from it (11.4.2).
    await scope(env, a).createSubscriber({
      id: "sub-retry",
      email: "retry@example.com",
      name: null,
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: iso(3),
    });
    const failedId = await insertMessage({ projectId: a, status: "failed", to: "retry@example.com", remoteId: "outbox-1", error: "boom" });
    await env.DB.prepare(
      "INSERT INTO mail_outbox (id, project_id, category_id, to_address, from_address, subject, headers, html, text, created_at) VALUES ('outbox-1', ?, 'updates', 'retry@example.com', 'news@example.com', 'Hello there', '{}', '<p>hi</p>', 'hi', ?)",
    )
      .bind(a, iso(1))
      .run();
    await insertEvent({ projectId: a, messageId: failedId, type: "failed" });

    const detail = await (await ctx.adminFetch(`/api/admin/email/messages/${failedId}`)).json() as { message: { id: string }; events: unknown[]; body: { text: string } | null };
    expect(detail.message.id).toBe(failedId);
    expect(detail.events).toHaveLength(1);
    expect(detail.body?.text).toBe("hi");

    const resent = await ctx.adminFetch(`/api/admin/email/messages/${failedId}/resend`, jsonPost({}));
    expect(resent.status).toBe(200);

    // Campaign unknown-state resend needs confirm (7.6 warning), then requeues the recipient.
    const campId = "camp-h17";
    await scope(env, a).createCampaign({ id: campId, categoryId: "updates", subject: "News", preview: "", bodyMd: "hello", audience: "all", platform: null, at: iso(2) });
    const subId = ctx.fixture.sharedSubscriberId;
    await env.DB.prepare(
      "INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, message_id, status) VALUES (?, ?, ?, ?, 'unknown')",
    )
      .bind(a, campId, subId, "msg-camp-1")
      .run();
    const campMsgId = await insertMessage({ projectId: a, status: "unknown", campaignId: campId, subscriberId: subId, to: ctx.fixture.sharedEmail });
    const noConfirm = await ctx.adminFetch(`/api/admin/email/messages/${campMsgId}/resend`, jsonPost({}));
    expect(noConfirm.status).toBe(409);
    expect(((await noConfirm.json()) as { error: string }).error).toBe("campaign_unknown_warning");
    const withConfirm = await ctx.adminFetch(`/api/admin/email/messages/${campMsgId}/resend`, jsonPost({ confirm: true }));
    expect(withConfirm.status).toBe(200);
    const recip = await env.DB.prepare(
      "SELECT status FROM campaign_recipients WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ?",
    ).bind(a, campId, subId).first<{ status: string }>();
    expect(recip?.status).toBe("queued");
  });

  it("connections health states, domains, and problems", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const a = ctx.fixture.projectA;
    // outbox-default: last 10 sends all failed within the hour -> failing/degraded.
    for (let i = 0; i < 10; i++) {
      await insertMessage({ projectId: a, status: "failed", error: "down", connectionId: "outbox-default", createdHoursAgo: -0.05 });
    }
    // A second connection with 10 straight failures -> failing.
    await env.DB.prepare(
      "INSERT INTO connections (id, adapter, label, settings, max_per_minute, daily_cap, status, is_default, created_at, updated_at) VALUES ('bad-conn', 'resend', 'Bad', '{}', 100, NULL, 'ok', 0, ?, ?)",
    )
      .bind(iso(5), iso(5))
      .run();
    for (let i = 0; i < 10; i++) {
      await insertMessage({ projectId: a, status: "failed", connectionId: "bad-conn", error: "nope" });
    }
    // Bounce-rate problem: project alpha 7d bounce rate above 2% (1 bounced of 11 handed on bad-conn is per-connection; project also).
    const bouncedId = await insertMessage({ projectId: a, status: "bounced", to: "bouncey@gmail.com" });
    await insertEvent({ projectId: a, messageId: bouncedId, type: "bounced", bounceKind: "hard", connectionId: "bad-conn" });
    await insertMessage({ projectId: a, status: "unknown", to: "stuck@example.com" });

    const health = await (await ctx.adminFetch(`/api/admin/email/connections?project=${a}`)).json() as { rows: { id: string; state: string }[] };
    const byId = Object.fromEntries(health.rows.map((r) => [r.id, r.state]));
    expect(byId["bad-conn"]).toBe("failing");
    expect(["degraded", "failing"]).toContain(byId["outbox-default"]);

    const domains = await (await ctx.adminFetch(`/api/admin/email/domains?project=${a}`)).json() as {
      recipient_domains: { domain: string; bounced: number }[];
      sending_domains: { domain: string; verified: number }[];
    };
    expect(domains.recipient_domains.some((d) => d.domain === "gmail.com" && d.bounced === 1)).toBe(true);
    expect(domains.sending_domains.some((d) => d.domain === "example.com")).toBe(true);

    const problems = await (await ctx.adminFetch(`/api/admin/email/problems?project=${a}`)).json() as {
      problems: { unknown_stuck: { count: number }; high_bounce_rate: { scope: string; key: string }[] };
      count: number;
    };
    expect(problems.problems.unknown_stuck.count).toBeGreaterThanOrEqual(1);
    expect(problems.count).toBeGreaterThan(0);
  });

  it("retention deletes old messages/events in batches and keeps rollups", async () => {
    await createClashContext();
    await insertMessage({ projectId: "alpha", status: "delivered", createdHoursAgo: 24 * 100 });
    const recentId = await insertMessage({ projectId: "alpha", status: "delivered", createdHoursAgo: 1 });
    await insertEvent({ projectId: "alpha", type: "delivered", createdHoursAgo: 24 * 100 });

    const result = await runDashboardRetention(env, { nowIso: new Date(NOW).toISOString() });
    expect(result.retention_days).toBe(90);
    expect(result.messages_deleted).toBeGreaterThanOrEqual(1);
    expect(result.events_deleted).toBeGreaterThanOrEqual(1);

    const recent = await env.DB.prepare("SELECT id FROM messages WHERE id = ?").bind(recentId).first();
    expect(recent).toBeTruthy();
    const rollup = await env.DB.prepare("SELECT SUM(count) AS n FROM message_stats WHERE project_id = 'alpha'").first<{ n: number }>();
    expect(rollup?.n).toBeGreaterThanOrEqual(2);
  });

  it("events live strip returns newest first and then newer-than-after ascending", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    await insertEvent({ projectId: "alpha", type: "sent" });
    await insertEvent({ projectId: "alpha", type: "delivered" });
    const res = await (await ctx.adminFetch(`/api/admin/email/events?project=alpha`)).json() as { events: { type: string; id: number }[]; latest_id: number };
    expect(res.events.length).toBeGreaterThanOrEqual(2);
    expect(res.events[res.events.length - 1]?.type).toBe("delivered");
    const after = await (await ctx.adminFetch(`/api/admin/email/events?project=alpha&after=${res.latest_id}`)).json() as { events: unknown[] };
    expect(after.events).toHaveLength(0);
  });

  it("overview counts handed and outbox statuses across every dashboard metric (B3)", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const a = ctx.fixture.projectA;
    await env.DB.batch([
      env.DB.prepare("DELETE FROM delivery_events"),
      env.DB.prepare("DELETE FROM message_latency"),
      env.DB.prepare("DELETE FROM message_stats"),
      env.DB.prepare("DELETE FROM messages"),
      env.DB.prepare("DELETE FROM suppressions"),
    ]);
    // Handed/terminal statuses: 2 handed, 3 outbox, 1 sent, 2 delivered, 1 bounced (hard),
    // 1 bounced (soft), 1 complained, 1 failed, 1 unknown => total handed = 13.
    await insertMessage({ projectId: a, status: "handed", to: "h1@example.com" });
    await insertMessage({ projectId: a, status: "handed", to: "h2@example.com" });
    await insertMessage({ projectId: a, status: "outbox", to: "o1@example.com" });
    await insertMessage({ projectId: a, status: "outbox", to: "o2@example.com" });
    await insertMessage({ projectId: a, status: "outbox", to: "o3@example.com" });
    await insertMessage({ projectId: a, status: "sent", to: "s1@example.com" });
    await insertMessage({ projectId: a, status: "delivered", to: "d1@example.com" });
    await insertMessage({ projectId: a, status: "delivered", to: "d2@example.com" });
    const hardId = await insertMessage({ projectId: a, status: "bounced", to: "b1@example.com" });
    await insertEvent({ projectId: a, messageId: hardId, type: "bounced", bounceKind: "hard" });
    const softId = await insertMessage({ projectId: a, status: "bounced", to: "b2@example.com" });
    await insertEvent({ projectId: a, messageId: softId, type: "bounced", bounceKind: "soft" });
    await insertMessage({ projectId: a, status: "complained", to: "c1@example.com" });
    await insertMessage({ projectId: a, status: "failed", error: "smtp_err", to: "f1@example.com" });
    await insertMessage({ projectId: a, status: "unknown", to: "u1@example.com" });
    // In-flight statuses must NOT count toward handed.
    await insertMessage({ projectId: a, status: "pending", to: "p1@example.com" });
    await insertMessage({ projectId: a, status: "sending", to: "p2@example.com" });
    await insertMessage({ projectId: a, status: "queued", to: "p3@example.com" });
    // Add one suppression in the period.
    await env.DB.prepare(
      "INSERT INTO suppressions (email, reason, project_id, created_at) VALUES (?, 'bounce', ?, ?)",
    )
      .bind("b1@example.com", a, iso(1))
      .run();

    const res = await ctx.adminFetch(`/api/admin/projects/${a}/email/overview?period=7d`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      current: {
        handed: number;
        delivered: number;
        delivery_rate: number;
        bounced_hard: number;
        bounced_soft: number;
        bounced: number;
        bounce_rate: number;
        complaints: number;
        complaint_rate: number;
        failed: number;
        unknown: number;
        in_flight: { pending: number; sending: number; queued: number };
        suppressions_added: number;
      };
      breakdowns: {
        by_connection: { key: string; handed: number; delivered: number; failed: number; bounced: number; complained: number }[];
        by_project: { key: string; handed: number }[];
        by_category: { key: string; handed: number }[];
        by_domain: { key: string; handed: number }[];
      };
    };

    expect(body.current.handed).toBe(13);
    expect(body.current.delivered).toBe(2);
    expect(body.current.delivery_rate).toBe(Math.round((2 / 13) * 10000) / 10000);
    expect(body.current.bounced_hard).toBe(1);
    expect(body.current.bounced_soft).toBe(1);
    expect(body.current.bounced).toBe(2);
    expect(body.current.bounce_rate).toBe(Math.round((2 / 13) * 10000) / 10000);
    expect(body.current.complaints).toBe(1);
    expect(body.current.complaint_rate).toBe(Math.round((1 / 13) * 10000) / 10000);
    expect(body.current.failed).toBe(1);
    expect(body.current.unknown).toBe(1);
    expect(body.current.in_flight).toEqual({ pending: 1, sending: 1, queued: 1 });
    expect(body.current.suppressions_added).toBe(1);

    expect(body.breakdowns.by_connection[0]).toMatchObject({
      key: "outbox-default",
      handed: 13,
      delivered: 2,
      failed: 1,
      bounced: 2,
      complained: 1,
    });
    expect(body.breakdowns.by_project[0]).toMatchObject({ key: a, handed: 13 });
    expect(body.breakdowns.by_category[0]).toMatchObject({ key: "updates", handed: 13 });
    expect(body.breakdowns.by_domain[0]).toMatchObject({ key: "example.com", handed: 13 });

    // Problems endpoint also uses HANDED_STATUSES for bounce/complaint rates.
    const probsRes = await ctx.adminFetch(`/api/admin/projects/${a}/email/problems`);
    expect(probsRes.status).toBe(200);
    const probs = (await probsRes.json()) as {
      problems: {
        high_bounce_rate: { scope: string; key: string; handed: number; bounce_rate: number }[];
        high_complaint_rate: { scope: string; key: string; handed: number; complaint_rate: number }[];
      };
    };
    const projBounce = probs.problems.high_bounce_rate.find((r) => r.scope === "project" && r.key === a);
    expect(projBounce).toMatchObject({ handed: 13, bounce_rate: Math.round((2 / 13) * 10000) / 10000 });
    const projComplaint = probs.problems.high_complaint_rate.find((r) => r.scope === "project" && r.key === a);
    expect(projComplaint).toMatchObject({ handed: 13, complaint_rate: Math.round((1 / 13) * 10000) / 10000 });
  });

  it("overview figures stay under 200 ms with 1 million messages seeded (21.9)", async () => {
    await createClashContext();
    // Seed 1M physical messages fast: drop secondary indexes, insert in one recursive-CTE
    // statement, recreate indexes, then build the rollup from the seeded rows in SQL.
    await env.DB.batch([
      env.DB.prepare("DROP INDEX IF EXISTS messages_project_created_id_idx"),
      env.DB.prepare("DROP INDEX IF EXISTS messages_status_created_idx"),
      env.DB.prepare("DROP INDEX IF EXISTS messages_to_address_idx"),
      env.DB.prepare("DROP INDEX IF EXISTS messages_to_domain_idx"),
      env.DB.prepare("DROP INDEX IF EXISTS messages_remote_idx"),
      env.DB.prepare("DROP INDEX IF EXISTS messages_project_idx"),
    ]);
    await env.DB.prepare(
      `WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 1000000)
       INSERT INTO messages (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id, idempotency_key, remote_id, status, error, attempts, to_address, subject, to_domain, handed_at, delivered_at, last_event_at, created_at, updated_at)
       SELECT 'perf-' || x, 'alpha', 'updates', NULL, NULL, 'news', 'outbox-default', 'perf-idem-' || x, NULL,
              CASE WHEN x % 20 = 0 THEN 'failed' ELSE 'delivered' END, NULL, 1,
              'perf' || x || '@example.com', 'Perf', 'example.com',
              datetime('now', '-' || (x % 72) || ' hours'), datetime('now', '-' || (x % 72) || ' hours'),
              datetime('now', '-' || (x % 72) || ' hours'), datetime('now', '-' || (x % 72) || ' hours'), datetime('now', '-' || (x % 72) || ' hours')
       FROM cnt`,
    ).run();
    await env.DB.batch([
      env.DB.prepare("CREATE INDEX messages_project_created_id_idx ON messages(project_id, created_at DESC, id)"),
      env.DB.prepare("CREATE INDEX messages_status_created_idx ON messages(status, created_at)"),
      env.DB.prepare("CREATE INDEX messages_to_address_idx ON messages(to_address)"),
      env.DB.prepare("CREATE INDEX messages_to_domain_idx ON messages(to_domain)"),
      env.DB.prepare("CREATE INDEX messages_remote_idx ON messages(connection_id, remote_id)"),
      env.DB.prepare("CREATE INDEX messages_project_idx ON messages(project_id, created_at)"),
    ]);
    await env.DB.prepare(
      `INSERT INTO message_stats (bucket_hour, project_id, category_id, connection_id, status, count)
       SELECT substr(created_at, 1, 13) || ':00:00Z', project_id, category_id, connection_id, status, COUNT(*)
       FROM messages GROUP BY 1, 2, 3, 4, 5`,
    ).run();

    const start = performance.now();
    const figures = await getDashboardFigures(env, {
      fromIso: new Date(NOW - 7 * 86_400_000).toISOString(),
      toIso: new Date(NOW + 3_600_000).toISOString(),
      projectId: "alpha",
    });
    const elapsed = performance.now() - start;
    expect(figures.handed).toBeGreaterThan(900_000);
    expect(figures.failed).toBeGreaterThan(40_000);
    expect(elapsed).toBeLessThan(200);
  }, 300_000);

  // T17
  it("T17: campaign waiting counts busy, limited, uncertain, mixed, returns null for draft/sent, and leaks no PII or raw codes", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const a = ctx.fixture.projectA;
    const mkCamp = async (id: string, status: string) => {
      const at = iso(10);
      await env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, queued_at, created_at, updated_at)
         VALUES (?, ?, 'updates', 'Wait test', '', 'Hi', 'all', ?, 8, ?, ?, ?)`,
      ).bind(a, id, status, at, at, at).run();
    };
    const mkRec = async (campId: string, subId: string, msgId: string | null, status: string, error: string | null, createdH: number, updatedH: number) => {
      const email = `secret-${subId}@example.com`;
      await env.DB.prepare(
        `INSERT OR IGNORE INTO subscribers (project_id, id, email, status, channel, signup_build_channel, source, consent_method, consent_source, confirmed_at, consent_at, created_at, updated_at)
         VALUES (?, ?, ?, 'subscribed', 'stable', 'website', 'website', 'double_opt_in', 'website', ?, ?, ?, ?)`,
      ).bind(a, subId, email, iso(48), iso(48), iso(48), iso(48)).run();
      if (msgId) {
        await env.DB.prepare(
          `INSERT INTO messages (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
             idempotency_key, status, error, attempts, to_address, to_domain, subject, created_at, updated_at)
           VALUES (?, ?, 'updates', ?, ?, 'news', 'outbox-default', ?, ?, ?, 1, ?, 'example.com', 'Wait test', ?, ?)`,
        ).bind(msgId, a, campId, subId, `k-${msgId}`, status, error, email, iso(createdH), iso(updatedH)).run();
      }
      await env.DB.prepare(
        `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status, message_id)
         VALUES (?, ?, ?, 'queued', ?)`,
      ).bind(a, campId, subId, msgId).run();
    };

    const mixedId = "77777777-1111-4111-8111-111111111111";
    await mkCamp(mixedId, "sending");
    await mkRec(mixedId, "w-untried", null, "queued", null, 0, 0);
    await mkRec(mixedId, "w-sending", "m-sending", "sending", null, 1, 1);
    await mkRec(mixedId, "w-busy", "m-busy", "failed", "recipient_busy: 452 mailbox full at mail.secret.example.com", 20, 2);
    await mkRec(mixedId, "w-rate", "m-rate", "failed", "rate_limited: quota used up", 10, 3);
    await mkRec(mixedId, "w-cred", "m-cred", "failed", "bad_credentials: invalid key", 9, 4);
    await mkRec(mixedId, "w-batch", "m-batch", "failed", "batch_refused: rejected", 8, 5);
    await mkRec(mixedId, "w-conn", "m-conn", "failed", "not_connected: dropped", 7, 1);
    await mkRec(mixedId, "w-unc", "m-unc", "failed", "timeout: no reply from server", 15, 6);

    const draftId = "77777777-2222-4222-8222-222222222222";
    const sentId = "77777777-3333-4333-8333-333333333333";
    await mkCamp(draftId, "draft");
    await mkCamp(sentId, "sent");

    const res = await ctx.adminFetch(`/api/admin/projects/${a}/campaigns/${mixedId}`);
    expect(res.status).toBe(200);
    const raw = await res.text();
    const body = JSON.parse(raw) as { waiting: Record<string, unknown> };
    expect(body.waiting).toEqual({
      not_tried: 1,
      sending: 1,
      busy: 1,
      limited: 4,
      uncertain: 1,
      since: iso(20),
      last_try: iso(1),
    });
    expect(raw).not.toContain("secret-w-");
    expect(raw).not.toContain("mailbox full");
    expect(raw).not.toContain("recipient_busy");
    expect(raw).not.toContain("not_connected");

    // Both draft and sent return waiting: null.
    for (const id of [draftId, sentId]) {
      const r = await ctx.adminFetch(`/api/admin/projects/${a}/campaigns/${id}`);
      expect(r.status).toBe(200);
      expect(((await r.json()) as { waiting: unknown }).waiting).toBeNull();
    }

    // Legacy detail endpoint operates on project 'default'; verify it returns the same waiting summary.
    const legId = "77777777-9999-4999-8999-999999999999";
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, queued_at, created_at, updated_at)
         VALUES ('default', ?, 'updates', 'Legacy wait', '', 'Hi', 'all', 'sending', 1, ?, ?, ?)`,
      ).bind(legId, iso(10), iso(10), iso(10)),
      env.DB.prepare(
        `INSERT INTO subscribers (project_id, id, email, status, channel, signup_build_channel, source, consent_method, consent_source, confirmed_at, consent_at, created_at, updated_at)
         VALUES ('default', 'leg-sub', 'leg-secret@example.com', 'subscribed', 'stable', 'website', 'website', 'double_opt_in', 'website', ?, ?, ?, ?)`,
      ).bind(iso(48), iso(48), iso(48), iso(48)),
      env.DB.prepare(
        `INSERT INTO messages (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
           idempotency_key, status, error, attempts, to_address, to_domain, subject, created_at, updated_at)
         VALUES ('leg-msg', 'default', 'updates', ?, 'leg-sub', 'default', 'outbox-default', 'k-leg-msg', 'failed', 'recipient_busy: full', 1, 'leg-secret@example.com', 'example.com', 'Legacy wait', ?, ?)`,
      ).bind(legId, iso(10), iso(1)),
      env.DB.prepare(
        `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status, message_id)
         VALUES ('default', ?, 'leg-sub', 'queued', 'leg-msg')`,
      ).bind(legId),
    ]);
    const legacy = await ctx.adminFetch(`/api/admin/campaigns/${legId}`);
    expect(legacy.status).toBe(200);
    const legRaw = await legacy.text();
    expect(JSON.parse(legRaw).waiting).toEqual({
      not_tried: 0,
      sending: 0,
      busy: 1,
      limited: 0,
      uncertain: 0,
      since: iso(10),
      last_try: iso(1),
    });
    expect(legRaw).not.toContain("leg-secret");
    expect(legRaw).not.toContain("recipient_busy");
  });

  // T19
  it("T19: cancelled campaign keeps its real total when queued before cancel, and estimates when cancelled as draft", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const a = ctx.fixture.projectA;
    const at = iso(2);
    const afterQueue = "77777777-4444-4444-8444-444444444444";
    const beforeQueue = "77777777-5555-4555-8555-555555555555";
    const legAfter = "77777777-6666-4666-8666-666666666666";
    const legBefore = "77777777-7777-4777-8777-777777777777";
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, sent_count, created_at, updated_at)
         VALUES (?, ?, 'updates', 'Cancelled after 9/10', '', 'Hi', 'all', 'cancelled', 10, 9, ?, ?)`,
      ).bind(a, afterQueue, at, at),
      env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, sent_count, created_at, updated_at)
         VALUES (?, ?, 'updates', 'Cancelled before queue', '', 'Hi', 'all', 'cancelled', 0, 0, ?, ?)`,
      ).bind(a, beforeQueue, at, at),
      env.DB.prepare(
        `INSERT INTO subscribers (project_id, id, email, status, channel, signup_build_channel, source, consent_method, consent_source, confirmed_at, consent_at, created_at, updated_at)
         VALUES ('default', 'leg-est-sub', 'leg-est@example.com', 'subscribed', 'stable', 'website', 'website', 'double_opt_in', 'website', ?, ?, ?, ?)`,
      ).bind(at, at, at, at),
      env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, sent_count, created_at, updated_at)
         VALUES ('default', ?, 'updates', 'Legacy cancelled after 9/10', '', 'Hi', 'all', 'cancelled', 10, 9, ?, ?)`,
      ).bind(legAfter, at, at),
      env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, sent_count, created_at, updated_at)
         VALUES ('default', ?, 'updates', 'Legacy cancelled before queue', '', 'Hi', 'all', 'cancelled', 0, 0, ?, ?)`,
      ).bind(legBefore, at, at),
    ]);

    const res = await ctx.adminFetch(`/api/admin/projects/${a}/campaigns`);
    expect(res.status).toBe(200);
    const rows = ((await res.json()) as { rows: { id: string; estimated: number; total: number; sent_count: number }[] }).rows;
    const rowAfter = rows.find((r) => r.id === afterQueue)!;
    const rowBefore = rows.find((r) => r.id === beforeQueue)!;
    expect(rowAfter.estimated).toBe(10);
    expect(rowAfter.sent_count).toBe(9);
    expect(rowAfter.total).toBe(10);
    // Project A has 1 seeded confirmed subscriber -> estimate is 1, not 0.
    expect(rowBefore.total).toBe(0);
    expect(rowBefore.estimated).toBeGreaterThan(0);

    // Same on legacy list endpoint (project 'default').
    const leg = await ctx.adminFetch(`/api/admin/campaigns`);
    expect(leg.status).toBe(200);
    const legRows = ((await leg.json()) as { rows: { id: string; estimated: number }[] }).rows;
    expect(legRows.find((r) => r.id === legAfter)!.estimated).toBe(10);
    expect(legRows.find((r) => r.id === legBefore)!.estimated).toBeGreaterThan(0);
  });
});
