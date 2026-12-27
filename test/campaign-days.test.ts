import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { clearTestAdapters, registerTestAdapter } from "../src/adapters/registry";
import { createSmtpAdapter } from "../src/adapters/smtp";
import type { Adapter, Capabilities, OutgoingMessage, SendResult } from "../src/adapters/types";
import { setInstanceDefault } from "../src/data";
import { createValidatedConnection } from "../src/delivery";
import { runCron } from "../src/cron";
import { hookedDb } from "./db-hooks";
import { setupTestDb } from "./helpers";

const MIN = 60_000;
const HOUR = 3_600_000;
const mail = (i: number) => `person-${i}@example.com`;
const num = (to: string) => Number(/\d+/.exec(to)![0]);

async function connectFake(
  caps: Partial<Capabilities>,
  send: (msgs: OutgoingMessage[], key: string | undefined) => SendResult[] | Promise<SendResult[]>,
  maxPerMinute = 60,
): Promise<void> {
  const capabilities: Capabilities = {
    replyTo: true,
    customHeaders: true,
    idempotency: true,
    statusLookup: false,
    webhooks: false,
    bounces: false,
    priority: true,
    queueDepth: false,
    batchSize: 1,
    maxMessageBytes: 1_000_000,
    ...caps,
  };
  const adapter: Adapter = {
    kind: "fake-days",
    label: "Fake",
    capabilities,
    settingsSchema: [],
    validate: () => [],
    testConnection: async () => ({ ok: true, code: "ok", message: "ok" }),
    checkSender: async () => ({ ok: true, code: "ok", message: "ok" }),
    send: async (_conn, msg) => (await send([msg], msg.idempotency_key))[0]!,
    ...(capabilities.batchSize > 1
      ? ({ sendBatch: async (_conn, msgs, opts) => send(msgs, opts?.idempotencyKey) } satisfies Partial<Adapter>)
      : {}),
  };
  registerTestAdapter(adapter);
  const made = await createValidatedConnection(env, {
    id: "conn-days",
    adapter: "fake-days",
    label: "Fake",
    isDefault: true,
    maxPerMinute,
    dailyCap: 100_000,
  });
  expect(made.ok).toBe(true);
}

async function smtpInFrontOf(mailbox: { to: string; subject: string }[], answer: (to: string) => string | undefined): Promise<void> {
  await connectFake({ idempotency: false, batchSize: 20 }, () => []);
  const smtp = createSmtpAdapter(async () => {
    const replies = ["220 ready"];
    let to = "";
    let inData = false;
    let hungUp = false;
    return {
      readLine: async () => {
        const line = replies.shift();
        if (line === undefined) throw new Error("connection closed");
        return line;
      },
      write: async (text: string) => {
        if (hungUp) return;
        if (inData) {
          const subject = /^Subject:\s*(.*)$/im.exec(text)?.[1]?.trim() ?? "";
          mailbox.push({ to, subject });
        }
        const wasData = inData;
        inData = !wasData && text.startsWith("DATA");
        if (wasData) replies.push("250 taken");
        else if (inData) replies.push("354 go on");
        else if (text.startsWith("EHLO")) replies.push("250-mail.example.com", "250 AUTH PLAIN");
        else if (text.startsWith("AUTH")) replies.push("235 welcome");
        else if (text.startsWith("RCPT")) {
          to = /<(.*)>/.exec(text)![1]!;
          const reply = answer(to) ?? "250 ok";
          replies.push(reply);
          hungUp = reply.startsWith("421");
        } else replies.push("250 ok");
      },
      startTls: async () => {},
      close: async () => {},
    };
  });
  clearTestAdapters();
  const settings = { host: "mail.example.com", port: 465, tls_mode: "implicit", username: "user" };
  const secrets = { username: "user", password: "test" };
  registerTestAdapter({
    ...smtp,
    kind: "fake-days",
    send: (conn, msg) => smtp.send({ ...conn, settings, secrets }, msg),
    sendBatch: (conn, msgs) => smtp.sendBatch!({ ...conn, settings, secrets }, msgs),
  });
}

async function seedSubscribers(people: number): Promise<void> {
  const at = "2026-12-14T04:00:00.000Z";
  const stmts = [];
  for (let i = 0; i < people; i++) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO subscribers (project_id, id, email, status, channel, signup_build_channel, source, consent_method,
           consent_source, confirmed_at, consent_at, created_at, updated_at)
         VALUES ('default', ?, ?, 'subscribed', 'stable', 'website', 'website', 'double_opt_in', 'website', ?, ?, ?, ?)`,
      ).bind(`s-${i}`, mail(i), at, at, at, at),
    );
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
}

async function addCampaign(id: string): Promise<void> {
  const at = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, queued_at, created_at, updated_at)
       VALUES ('default', ?2, 'updates', ?2, '', 'Hello', 'all', 'queued', (SELECT COUNT(*) FROM subscribers), ?1, ?1, ?1)`,
    ).bind(at, id),
    env.DB.prepare(
      `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status)
       SELECT 'default', ?1, id, 'queued' FROM subscribers`,
    ).bind(id),
  ]);
}

describe("campaign days", () => {
  beforeEach(async () => {
    await setupTestDb();
    clearTestAdapters();
    await env.DB.batch([
      ...["messages", "message_stats", "suppressions", "send_counts", "campaign_recipients", "campaigns", "subscribers"].map(
        (table) => env.DB.prepare(`DELETE FROM ${table}`),
      ),
      env.DB.prepare("DELETE FROM connections WHERE id != 'outbox-default'"),
      env.DB.prepare("UPDATE categories SET daily_share = NULL"),
      env.DB.prepare("UPDATE projects SET config = json_set(config, '$.daily_share', 100000)"),
    ]);
    await setInstanceDefault(env, "daily_cap", "100000");
  });

  afterEach(() => {
    clearTestAdapters();
    vi.useRealTimers();
  });

  // T1
  it("T1: 55 days, one newsletter a day with one full mailbox, stays under 1,000 queries and delivers 9 of 9 every day", async () => {
    const box: { to: string; subject: string }[] = [];
    const start = Date.now();
    await smtpInFrontOf(box, (to) => {
      vi.setSystemTime(Date.now() + 20);
      return num(to) === 5 ? "452 4.2.2 mailbox full" : undefined;
    });
    await seedSubscribers(10);
    vi.useFakeTimers({ toFake: ["Date"] });

    let maxQueries = 0;
    const run = async (maxQueriesLimit = 1000) => {
      let queries = 0;
      const DB = hookedDb(async () => {
        if (++queries > maxQueriesLimit) throw new Error("Too many API requests by single worker invocation.");
      });
      await runCron({ ...env, DB } as typeof env, { nowMs: Date.now() });
      maxQueries = Math.max(maxQueries, queries);
    };

    for (let d = 0; d < 55; d++) {
      const day = start + d * 24 * HOUR;
      vi.setSystemTime(day);
      const id = `day-${String(d).padStart(3, "0")}`;
      await addCampaign(id);
      for (const m of [0, 5, 10, 35, 1200]) {
        vi.setSystemTime(day + m * MIN);
        await run();
      }
      const handed = (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM campaign_recipients WHERE campaign_id = ? AND status = 'handed'")
          .bind(id)
          .first<{ n: number }>()
      )!.n;
      const open = (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM campaigns WHERE status IN ('queued', 'sending')").first<{ n: number }>()
      )!.n;
      expect(handed).toBe(9);
      expect(open).toBe(d + 1);
    }

    expect(maxQueries).toBeLessThanOrEqual(1000);
    // No address received the same newsletter twice.
    expect(box.length).toBe(55 * 9);
    expect(new Set(box.map((m) => `${m.subject}:${m.to}`)).size).toBe(box.length);
  }, 170000);
});
