import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { clearTestAdapters, registerTestAdapter } from "../src/adapters/registry";
import type { Adapter } from "../src/adapters/types";
import { createValidatedConnection } from "../src/delivery";
import { setInstanceDefault } from "../src/data";
import { runCron } from "../src/cron";
import { setupTestDb } from "./helpers";

describe("H3 delivery performance (5,000 queued messages)", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM delivery_events"),
      env.DB.prepare("DELETE FROM message_latency"),
      env.DB.prepare("DELETE FROM message_stats"),
      env.DB.prepare("DELETE FROM messages"),
      env.DB.prepare("DELETE FROM campaign_recipients"),
      env.DB.prepare("DELETE FROM campaigns"),
      env.DB.prepare("DELETE FROM subscribers"),
      env.DB.prepare("DELETE FROM send_counts"),
      env.DB.prepare("DELETE FROM connections WHERE id != 'outbox-default'"),
    ]);
  });

  afterEach(() => {
    clearTestAdapters();
  });

  it("sends 5,000 queued campaign messages with batched D1 writes and consistent rollups", async () => {
    const TOTAL = 5000;
    let batchCalls = 0;
    let totalHanded = 0;

    const fastBatchAdapter: Adapter = {
      kind: "fake-fast-batch",
      label: "Fast Batch",
      capabilities: {
        replyTo: true,
        customHeaders: true,
        idempotency: true,
        statusLookup: false,
        webhooks: false,
        bounces: false,
        priority: true,
        queueDepth: false,
        batchSize: 500,
        maxMessageBytes: 10 * 1024 * 1024,
      },
      settingsSchema: [],
      validate: () => [],
      testConnection: async () => ({ ok: true, code: "ok", message: "ok" }),
      checkSender: async () => ({ ok: true, code: "ok", message: "ok" }),
      send: async () => ({ ok: true, remote_id: "single" }),
      sendBatch: async (_conn, msgs) => {
        batchCalls += 1;
        totalHanded += msgs.length;
        return msgs.map((_, idx) => ({ ok: true, remote_id: `fast-${batchCalls}-${idx}` }));
      },
    };
    registerTestAdapter(fastBatchAdapter);

    await createValidatedConnection(env, {
      id: "conn-fast",
      adapter: "fake-fast-batch",
      label: "Fast Batch",
      maxPerMinute: TOTAL,
      dailyCap: TOTAL + 100,
      isDefault: true,
    });
    await setInstanceDefault(env, "daily_cap", String(TOTAL + 100));
    await setInstanceDefault(env, "immediate_reserve", "20");

    // Raise default project daily_share so it does not cap the 5,000-message test
    const proj = await env.DB.prepare("SELECT config FROM projects WHERE id = 'default'").first<{ config: string }>();
    const cfg = JSON.parse(proj!.config) as Record<string, unknown>;
    cfg.daily_share = TOTAL + 100;
    await env.DB.prepare("UPDATE projects SET config = ? WHERE id = 'default'")
      .bind(JSON.stringify(cfg))
      .run();

    // Bulk-seed 5,000 subscribers + campaign + campaign_recipients using chunked D1 batches
    const at = "2026-12-14T04:00:00.000Z";
    const campaignId = "perf-camp-5000";
    await env.DB.prepare(
      `INSERT INTO campaigns
         (project_id, id, category_id, subject, preview, body_md, audience, status, total, queued_at, created_at, updated_at)
       VALUES ('default', ?, 'updates', 'Perf test', 'Preview', 'Hello world', 'all', 'queued', ?, ?, ?, ?)`,
    )
      .bind(campaignId, TOTAL, at, at, at)
      .run();

    const subStmt = env.DB.prepare(
      `INSERT INTO subscribers
         (project_id, id, email, name, status, channel, signup_build_channel, source,
          consent_method, consent_source, confirmed_at, consent_at, created_at, updated_at)
       VALUES ('default', ?, ?, ?, 'subscribed', 'stable', 'website', 'website',
               'double_opt_in', 'website', ?, ?, ?, ?)`,
    );
    const recStmt = env.DB.prepare(
      `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status)
       VALUES ('default', ?, ?, 'queued')`,
    );

    for (let i = 0; i < TOTAL; i += 200) {
      const stmts: D1PreparedStatement[] = [];
      for (let j = i; j < Math.min(i + 200, TOTAL); j++) {
        const sid = `p-${j}`;
        stmts.push(subStmt.bind(sid, `perf-${j}@example.com`, `User ${j}`, at, at, at, at));
        stmts.push(recStmt.bind(campaignId, sid));
      }
      await env.DB.batch(stmts);
    }

    const t0 = performance.now();
    const res = await runCron(env);
    const elapsedMs = Math.round(performance.now() - t0);

    expect(res.outcomes.length).toBe(1);
    expect(res.outcomes[0]!.sent).toBe(TOTAL);
    expect(res.outcomes[0]!.remaining).toBe(0);
    expect(res.outcomes[0]!.status).toBe("sent");
    expect(totalHanded).toBe(TOTAL);
    expect(batchCalls).toBe(10); // 5000 / 500 = 10 batch calls

    // Verify message_stats rollup matches messages count exactly
    const msgCount = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE status = 'handed'").first<{ n: number }>();
    const rollupCount = await env.DB.prepare("SELECT SUM(count) AS n FROM message_stats WHERE status = 'handed'").first<{ n: number }>();
    expect(msgCount?.n).toBe(TOTAL);
    expect(rollupCount?.n).toBe(TOTAL);

    console.log(`[H3 perf] 5,000 queued messages processed in ${elapsedMs}ms (${batchCalls} adapter batches)`);
    expect(elapsedMs).toBeLessThan(30_000);
  }, 60_000);
});
