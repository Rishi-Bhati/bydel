import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { clearTestAdapters, registerTestAdapter } from "../src/adapters/registry";
import { createSmtpAdapter } from "../src/adapters/smtp";
import { resendAdapter } from "../src/adapters/resend";
import type { Adapter, Capabilities, OutgoingMessage, SendResult } from "../src/adapters/types";
import { DEFAULT_PROJECT_CONFIG } from "../src/config";
import { createProject, sequenceScope, setInstanceDefault } from "../src/data";
import { createValidatedConnection, recoverStaleSending } from "../src/delivery";
import { runCron } from "../src/cron";
import { runSequencesCron } from "../src/sequences";
import { hookedDb } from "./db-hooks";
import { setupTestDb } from "./helpers";

const MIN = 60_000;
const HOUR = 3_600_000;
const mail = (i: number) => `person-${i}@example.com`;
const num = (to: string) => Number(/\d+/.exec(to)![0]);
const okResult = (): SendResult => ({ ok: true, remote_id: "r" });

async function connectFake(
  id: string,
  kind: string,
  caps: Partial<Capabilities>,
  send: (msgs: OutgoingMessage[], key: string | undefined) => SendResult[] | Promise<SendResult[]>,
  opts: { maxPerMinute?: number; dailyCap?: number; isDefault?: boolean } = {},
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
    kind,
    label: "Fake",
    capabilities,
    settingsSchema: [],
    validate: () => [],
    testConnection: async () => ({ ok: true, code: "ok", message: "ok" }),
    checkSender: async () => ({ ok: true, code: "ok", message: "ok" }),
    send: async (_conn, msg) => (await send([msg], msg.idempotency_key))[0]!,
    ...(capabilities.batchSize > 1
      ? ({ sendBatch: async (_conn, msgs, o) => send(msgs, o?.idempotencyKey) } satisfies Partial<Adapter>)
      : {}),
  };
  registerTestAdapter(adapter);
  const made = await createValidatedConnection(env, {
    id,
    adapter: kind,
    label: "Fake",
    isDefault: opts.isDefault ?? true,
    maxPerMinute: opts.maxPerMinute ?? 60,
    dailyCap: opts.dailyCap ?? 100_000,
  });
  expect(made.ok).toBe(true);
}

async function smtpInFrontOf(mailbox: { to: string; subject: string }[], answer: (to: string) => string | undefined): Promise<void> {
  await connectFake("conn-timer", "fake-timer", { idempotency: false, batchSize: 20 }, () => []);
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
    kind: "fake-timer",
    send: (conn, msg) => smtp.send({ ...conn, settings, secrets }, msg),
    sendBatch: (conn, msgs) => smtp.sendBatch!({ ...conn, settings, secrets }, msgs),
  });
}

async function seedSubscribers(people: number, projectId = "default"): Promise<void> {
  const at = "2026-12-14T04:00:00.000Z";
  const stmts = [];
  for (let i = 0; i < people; i++) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO subscribers (project_id, id, email, status, channel, signup_build_channel, source, consent_method,
           consent_source, confirmed_at, consent_at, created_at, updated_at)
         VALUES (?, ?, ?, 'subscribed', 'stable', 'website', 'website', 'double_opt_in', 'website', ?, ?, ?, ?)`,
      ).bind(projectId, `s-${i}`, mail(i), at, at, at, at),
    );
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
}

async function addCampaign(id: string, where = "1 = 1", opts: { projectId?: string; categoryId?: string; queuedAt?: string } = {}): Promise<void> {
  const projectId = opts.projectId ?? "default";
  const categoryId = opts.categoryId ?? "updates";
  const at = opts.queuedAt ?? new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, queued_at, created_at, updated_at)
       VALUES (?3, ?2, ?4, ?2, '', 'Hello', 'all', 'queued',
         (SELECT COUNT(*) FROM subscribers WHERE project_id = ?3 AND (${where})), ?1, ?1, ?1)`,
    ).bind(at, id, projectId, categoryId),
    env.DB.prepare(
      `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status)
       SELECT ?3, ?1, id, 'queued' FROM subscribers WHERE project_id = ?3 AND (${where})`,
    ).bind(id, where, projectId),
  ]);
}

async function waitingOnes(n: number, minutesAgo: number, error = "recipient_busy: 452 full"): Promise<void> {
  const at = new Date(Date.now() - minutesAgo * MIN).toISOString();
  const long = new Date(Date.now() - 5 * 24 * HOUR).toISOString();
  const stmts = [];
  for (let i = 0; i < n; i++) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, sent_count, queued_at, created_at, updated_at)
         VALUES ('default', ?1, 'updates', ?1, '', 'Hello', 'all', 'sending', 10, 9, ?2, ?2, ?3)`,
      ).bind(`old-${i}`, long, at),
      env.DB.prepare(
        `INSERT INTO messages (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id, idempotency_key, status, error, attempts, to_address, to_domain, subject, created_at, updated_at)
         VALUES (?1, 'default', 'updates', ?1, 's-5', 'default', 'conn-timer', ?1, 'failed', ?5, 9, ?2, 'example.com', ?1, ?3, ?4)`,
      ).bind(`old-${i}`, mail(5), long, at, error),
      env.DB.prepare(
        `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status, message_id)
         VALUES ('default', ?1, 's-5', 'queued', ?1)`,
      ).bind(`old-${i}`),
    );
  }
  for (let i = 0; i < stmts.length; i += 90) await env.DB.batch(stmts.slice(i, i + 90));
}

async function otherLane(
  send: (msg: OutgoingMessage) => SendResult,
  opts: { pace?: number; dailyCap?: number; check?: string; idempotency?: boolean } = {},
): Promise<void> {
  registerTestAdapter({
    ...resendAdapter,
    kind: "fake-b",
    capabilities: { ...resendAdapter.capabilities, idempotency: opts.idempotency ?? false, batchSize: 1 },
    sendBatch: undefined,
    settingsSchema: [],
    validate: () => [],
    send: async (_conn, msg) => send(msg),
  } as Adapter);
  expect(
    (
      await createValidatedConnection(env, {
        id: "conn-b",
        adapter: "fake-b",
        label: "B",
        maxPerMinute: opts.pace ?? 40,
        dailyCap: opts.dailyCap ?? 100_000,
      })
    ).ok,
  ).toBe(true);
  const row = (await env.DB.prepare("SELECT * FROM categories WHERE project_id = 'default' AND id = 'updates'").first<Record<string, unknown>>())!;
  const names = Object.keys(row);
  await env.DB.prepare(
    `INSERT INTO senders (project_id, id, label, from_name, from_address, reply_to, connection_id, check_status)
     SELECT project_id, 'b', 'B', from_name, from_address, reply_to, 'conn-b', ?
     FROM senders WHERE id = 'default' AND project_id = 'default'`,
  )
    .bind(opts.check ?? "ok")
    .run();
  await env.DB.prepare(`INSERT INTO categories (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`)
    .bind(...names.map((n) => (n === "id" ? "other" : n === "builtin" ? 0 : n === "sender_id" ? "b" : row[n] ?? null) as string))
    .run();
}

async function seedOtherProject(projectId: string, configOverride: Partial<typeof DEFAULT_PROJECT_CONFIG>): Promise<void> {
  const config = {
    ...structuredClone(DEFAULT_PROJECT_CONFIG),
    ...configOverride,
    defaults: { sender_id: "default", layout_id: "default", connection_id: "conn-timer" },
  };
  await createProject(env, { id: projectId, name: projectId, status: "active", config: JSON.stringify(config) });
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO senders (project_id, id, label, from_name, from_address, reply_to, connection_id, check_status)
       SELECT ?, id, label, from_name, from_address, reply_to, connection_id, check_status
       FROM senders WHERE project_id = 'default' AND id = 'default'`,
    ).bind(projectId),
    env.DB.prepare(
      `INSERT INTO layouts (project_id, id, name, html, text, updated_at)
       SELECT ?, id, name, html, text, updated_at
       FROM layouts WHERE project_id = 'default'`,
    ).bind(projectId),
    env.DB.prepare(
      `INSERT INTO categories (project_id, id, type, label, description, enabled, sender_id, reply_to, layout_id, default_audience, daily_share, priority, builtin)
       SELECT ?, id, type, label, description, enabled, sender_id, reply_to, layout_id, default_audience, NULL, priority, builtin
       FROM categories WHERE project_id = 'default' AND id = 'updates'`,
    ).bind(projectId),
  ]);
}

async function handedCount(campaignId: string, projectId = "default"): Promise<number> {
  return (
    await env.DB.prepare("SELECT COUNT(*) AS n FROM campaign_recipients WHERE project_id = ? AND campaign_id = ? AND status = 'handed'")
      .bind(projectId, campaignId)
      .first<{ n: number }>()
  )!.n;
}

function expectNoDuplicates(deliveries: { subject: string; to: string }[]): void {
  const keys = deliveries.map((d) => `${d.subject}:${d.to}`);
  expect(new Set(keys).size).toBe(keys.length);
}

describe("campaign timer", () => {
  beforeEach(async () => {
    await setupTestDb();
    clearTestAdapters();
    await env.DB.batch([
      ...["messages", "message_stats", "suppressions", "send_counts", "campaign_recipients", "campaigns", "subscribers"].map(
        (table) => env.DB.prepare(`DELETE FROM ${table}`),
      ),
      ...["sequence_pacing", "sequence_step_stats", "sequence_enrollments", "sequence_steps", "sequences"].map(
        (table) => env.DB.prepare(`DELETE FROM ${table}`),
      ),
      env.DB.prepare("DELETE FROM categories WHERE id = 'other' OR project_id != 'default'"),
      env.DB.prepare("DELETE FROM senders WHERE id = 'b' OR project_id != 'default'"),
      env.DB.prepare("DELETE FROM layouts WHERE project_id != 'default'"),
      env.DB.prepare("DELETE FROM projects WHERE id != 'default'"),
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

  const makeRunner = () => {
    let queries = 0;
    const run = async (maxQueries = 1000) => {
      queries = 0;
      const DB = hookedDb(async () => {
        if (++queries > maxQueries) throw new Error("Too many API requests by single worker invocation.");
      });
      const res = await runCron({ ...env, DB } as typeof env, { nowMs: Date.now() });
      return { res, queries };
    };
    return run;
  };

  // T2
  it("T2: 55 newsletters waiting on a recent busy mailbox do not delay a new one and stay unvisited", async () => {
    const box: { to: string; subject: string }[] = [];
    await smtpInFrontOf(box, (to) => (num(to) === 5 ? "452 4.2.2 mailbox full" : undefined));
    await seedSubscribers(10);
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    await waitingOnes(55, 5);
    await addCampaign("new");
    const run = makeRunner();

    vi.setSystemTime(start);
    const { queries } = await run(100_000);
    expect(await handedCount("new")).toBe(9);
    expect(queries).toBeLessThan(100);
    const visitedOld = (
      await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE campaign_id LIKE 'old-%' AND attempts <> 9").first<{ n: number }>()
    )!.n;
    expect(visitedOld).toBe(0);
    expectNoDuplicates(box);
  }, 60000);

  // T3
  it("T3: 200 waiting due at once plus one new: new finishes first run, all 200 tried within 2h, later steps run", async () => {
    const box: { to: string; subject: string }[] = [];
    await smtpInFrontOf(box, (to) => (num(to) === 5 ? "452 4.2.2 mailbox full" : undefined));
    await seedSubscribers(10);
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    await waitingOnes(200, 31);
    await addCampaign("new");
    const run = makeRunner();

    for (let i = 0; i < 24; i++) {
      vi.setSystemTime(start + i * 5 * MIN);
      const { res, queries } = await run(1000);
      expect(queries).toBeLessThanOrEqual(1000);
      if (i === 0) expect(await handedCount("new")).toBe(9);
      expect(res.securityDigest).toBeDefined();
    }

    const untried = (
      await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE campaign_id LIKE 'old-%' AND attempts = 9").first<{ n: number }>()
    )!.n;
    expect(untried).toBe(0);
    expectNoDuplicates(box);
  }, 120000);

  // T4
  it("T4: 100 refused newsletters (sender unchecked) before a new one do not hold it up", async () => {
    const box: { to: string; subject: string }[] = [];
    await connectFake("conn-timer", "fake-timer", { idempotency: true }, (ms) => {
      for (const m of ms) box.push({ subject: m.subject, to: m.to });
      return ms.map(okResult);
    }, { maxPerMinute: 40 });
    await otherLane(okResult, { check: "unchecked" });
    await seedSubscribers(10);
    for (let i = 0; i < 100; i++) await addCampaign(`old-${i}`, "id = 's-1'", { categoryId: "other" });
    await addCampaign("new");
    const run = makeRunner();

    const { queries } = await run(1000);
    expect(queries).toBeLessThanOrEqual(1000);
    expect(await handedCount("new")).toBe(10);
    expectNoDuplicates(box);
  }, 60000);

  // T5
  it("T5: ten newsletters on a hanging service do not stall a new one on another service past 150s", async () => {
    const box: { to: string; subject: string }[] = [];
    await connectFake("conn-timer", "fake-timer", { idempotency: true }, (ms) => {
      for (const m of ms) box.push({ subject: m.subject, to: m.to });
      return ms.map(okResult);
    }, { maxPerMinute: 40 });
    await otherLane(() => {
      vi.setSystemTime(Date.now() + 30_000);
      return { ok: false, code: "timeout", message: "no answer", retryable: true };
    }, { idempotency: true });
    await seedSubscribers(10);
    for (let i = 0; i < 10; i++) await addCampaign(`old-${i}`, "1 = 1", { categoryId: "other" });
    await addCampaign("new");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const run = makeRunner();

    vi.setSystemTime(start);
    const { queries } = await run(1000);
    expect(queries).toBeLessThanOrEqual(1000);
    expect(Date.now() - start).toBeLessThanOrEqual(150_000);
    expect(await handedCount("new")).toBe(10);
    expectNoDuplicates(box);
  }, 60000);

  // T6
  it("T6: 20 uncertain repeats beside a 1,000-person newsletter are all repeated within 3 runs while the big one advances", async () => {
    const seen: { subject: string; to: string; key: string }[] = [];
    await connectFake("conn-timer", "fake-timer", { idempotency: true }, (ms) => {
      for (const m of ms) seen.push({ subject: m.subject, to: m.to, key: String(m.idempotency_key) });
      return ms.map(okResult);
    }, { maxPerMinute: 40 });
    await seedSubscribers(1000);
    const start = Date.now();
    // Queue the big campaign BEFORE the 20 waiting campaigns so priority-by-age alone would starve the retries.
    await addCampaign("big", "1 = 1", { queuedAt: new Date(start - 10 * 24 * HOUR).toISOString() });
    await waitingOnes(20, 60, "timeout: no answer");
    await env.DB.prepare("UPDATE messages SET created_at = ? WHERE campaign_id LIKE 'old-%'")
      .bind(new Date(start - HOUR).toISOString())
      .run();
    vi.useFakeTimers({ toFake: ["Date"] });
    const run = makeRunner();

    let prevBig = 0;
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(start + i * 5 * MIN);
      await run(1000);
      const curBig = await handedCount("big");
      expect(curBig).toBeGreaterThan(prevBig);
      prevBig = curBig;
    }

    const oldOpen = (
      await env.DB.prepare("SELECT COUNT(*) AS n FROM campaigns WHERE id LIKE 'old-%' AND status IN ('queued', 'sending')").first<{ n: number }>()
    )!.n;
    expect(oldOpen).toBe(0);
    expectNoDuplicates(seen);
  }, 60000);

  // T12
  it("T12: 210 closed-window newsletters do not hide an open project; daily cap blocks only its own lane", async () => {
    const box: { to: string; subject: string }[] = [];
    await connectFake("conn-timer", "fake-timer", { idempotency: true }, (ms) => {
      for (const m of ms) box.push({ subject: m.subject, to: m.to });
      return ms.map(okResult);
    }, { maxPerMinute: 40 });
    await seedSubscribers(5);

    vi.useFakeTimers({ toFake: ["Date"] });
    // Wednesday 12:00 UTC: closed window 00:00..01:00 UTC is guaranteed closed.
    const t = Date.UTC(2026, 11, 16, 12, 0, 0);
    vi.setSystemTime(t);
    await seedOtherProject("closed-proj", {
      send_window: { enabled: true, timezone: "UTC", days: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 1 },
    });
    await seedSubscribers(1, "closed-proj");
    const older = new Date(t - HOUR).toISOString();
    const stmts = [];
    for (let i = 0; i < 210; i++) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, queued_at, created_at, updated_at)
           VALUES ('closed-proj', ?1, 'updates', ?1, '', 'Hello', 'all', 'queued', 1, ?2, ?2, ?2)`,
        ).bind(`closed-${i}`, older),
        env.DB.prepare(
          `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status)
           VALUES ('closed-proj', ?1, 's-0', 'queued')`,
        ).bind(`closed-${i}`),
      );
    }
    for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));

    await addCampaign("open-camp", "1 = 1", { queuedAt: new Date(t).toISOString() });
    const run = makeRunner();
    const { res } = await run(1000);
    expect(await handedCount("open-camp")).toBe(5);
    expect(res.outcomes.some((o) => o.projectId === "closed-proj" && o.deferredByWindow)).toBe(true);

    // Part 2 of T12: a campaign at its daily cap holds up only its own lane, not another project.
    await seedOtherProject("open-proj-2", {});
    await seedSubscribers(5, "open-proj-2");
    await env.DB.prepare("UPDATE categories SET daily_share = 0 WHERE project_id = 'default' AND id = 'updates'").run();
    await addCampaign("capped-a", "1 = 1", { queuedAt: new Date(t + 1000).toISOString() });
    await addCampaign("open-b", "1 = 1", { projectId: "open-proj-2", queuedAt: new Date(t + 2000).toISOString() });

    vi.setSystemTime(t + 5 * MIN);
    const r2 = await run(1000);
    expect(r2.res.outcomes.some((o) => o.campaignId === "capped-a" && o.cappedByDailyLimit)).toBe(true);
    expect(await handedCount("open-b", "open-proj-2")).toBe(5);
    expectNoDuplicates(box);
  }, 60000);

  // T13 (query limit portion; callsUsedUp portion added in part 2)
  it("T13: a sequence mail due above 850 queries stays due and goes out in the next run, once", async () => {
    const box: { to: string; subject: string }[] = [];
    await connectFake("conn-timer", "fake-timer", { idempotency: true }, (ms) => {
      for (const m of ms) box.push({ subject: m.subject, to: m.to });
      return ms.map(okResult);
    });
    await seedSubscribers(1);
    const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);
    const nowIso = new Date(nowMs).toISOString();
    const seqDb = sequenceScope(env, "default");
    await seqDb.createSequence({
      id: "seq-limit",
      name: "Seq Limit",
      trigger: "manual",
      triggerFilter: null,
      exitChannels: null,
      allowReentry: false,
      status: "active",
      at: nowIso,
    });
    await seqDb.replaceSequenceSteps("seq-limit", [
      {
        position: 1,
        delayMinutes: 0,
        categoryId: "updates",
        subject: "Welcome step",
        preheader: "",
        bodyMd: "Hello",
        conditions: null,
      },
    ]);
    await seqDb.upsertEnrollment({
      sequenceId: "seq-limit",
      subscriberId: "s-0",
      runNumber: 1,
      nextDueAt: nowIso,
      startedAt: nowIso,
    });

    const first = await runSequencesCron(env, {
      nowMs,
      run: { queries: () => 851, callsUsedUp: false },
    });
    expect(first.deferredByLimit).toBe(1);
    expect(first.sent).toBe(0);
    expect(box).toHaveLength(0);

    const second = await runSequencesCron(env, {
      nowMs: nowMs + 5 * MIN,
      run: { queries: () => 10, callsUsedUp: false },
    });
    expect(second.sent).toBe(1);
    expect(box).toHaveLength(1);
    expectNoDuplicates(box);
  }, 60000);

  // T14
  it("T14: closes a campaign with nobody queued, and recovers a person left sending by a crash then closes", async () => {
    const box: { to: string; subject: string }[] = [];
    await connectFake("conn-timer", "fake-timer", { idempotency: true }, (ms) => {
      for (const m of ms) box.push({ subject: m.subject, to: m.to });
      return ms.map(okResult);
    });
    await seedSubscribers(2);
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const past = new Date(start - 10 * MIN).toISOString();

    // Case A: nobody queued, campaign still `sending`.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, sent_count, queued_at, created_at, updated_at)
         VALUES ('default', 'empty-sending', 'updates', 'Empty', '', 'Hello', 'all', 'sending', 1, 1, ?1, ?1, ?1)`,
      ).bind(past),
      env.DB.prepare(
        `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status)
         VALUES ('default', 'empty-sending', 's-0', 'handed')`,
      ),
    ]);

    // Case B: one person left in `sending` by a crash.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, sent_count, queued_at, created_at, updated_at)
         VALUES ('default', 'crashed-sending', 'updates', 'Crashed', '', 'Hello', 'all', 'sending', 1, 0, ?1, ?1, ?1)`,
      ).bind(past),
      env.DB.prepare(
        `INSERT INTO messages (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id, idempotency_key, status, attempts, to_address, to_domain, subject, created_at, updated_at)
         VALUES ('m-crash', 'default', 'updates', 'crashed-sending', 's-1', 'default', 'conn-timer', 'k-crash', 'sending', 1, ?1, 'example.com', 'Crashed', ?2, ?2)`,
      ).bind(mail(1), past),
      env.DB.prepare(
        `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status, message_id)
         VALUES ('default', 'crashed-sending', 's-1', 'queued', 'm-crash')`,
      ),
    ]);

    const run = makeRunner();
    vi.setSystemTime(start);
    await run(1000);

    const statusOf = async (id: string) =>
      (await env.DB.prepare("SELECT status FROM campaigns WHERE id = ?").bind(id).first<{ status: string }>())!.status;
    expect(await statusOf("empty-sending")).toBe("sent");
    expect((await env.DB.prepare("SELECT status FROM messages WHERE id = 'm-crash'").first<{ status: string }>())!.status).not.toBe("sending");
    // Crash recovery marked it unknown first, then the timer retried it once and closed the campaign.
    expect(await statusOf("crashed-sending")).toBe("sent");
    expectNoDuplicates(box);
    // Sanity check: recoverStaleSending runs as part of runCron.
    expect(await recoverStaleSending(env, { nowMs: start })).toEqual({ recovered: [] });
  }, 60000);
});
