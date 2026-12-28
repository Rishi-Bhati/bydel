import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { clearTestAdapters, registerTestAdapter } from "../src/adapters/registry";
import { createSmtpAdapter } from "../src/adapters/smtp";
import { resendAdapter } from "../src/adapters/resend";
import { sesAdapter } from "../src/adapters/ses";
import { fetchFor } from "../src/adapters/net";
import type { Adapter, Capabilities, OutgoingMessage, SendResult } from "../src/adapters/types";
import { DEFAULT_PROJECT_CONFIG } from "../src/config";
import { countUncertainMails, createProject, sequenceScope, setInstanceDefault, type UncertainMails } from "../src/data";
import { createValidatedConnection, recoverStaleSending } from "../src/delivery";
import { roomBesideRepeats, type SendQuotaResult } from "../src/delivery/limits";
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

const LIMIT =
  "Too many subrequests by single Worker invocation. To configure this limit, refer to https://developers.cloudflare.com/workers/wrangler/configuration/#limits";

async function smtpInFrontOf(
  mailbox: { to: string; subject: string }[],
  answer: (to: string) => string | undefined,
  sockets?: { n: number; max: number },
): Promise<void> {
  await connectFake("conn-timer", "fake-timer", { idempotency: false, batchSize: 20 }, () => []);
  const smtp = createSmtpAdapter(async () => {
    if (sockets && ++sockets.n > sockets.max) throw new Error(LIMIT);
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
  opts: { pace?: number; dailyCap?: number; check?: string; idempotency?: boolean; onFetch?: () => void } = {},
): Promise<void> {
  registerTestAdapter({
    ...resendAdapter,
    kind: "fake-b",
    capabilities: { ...resendAdapter.capabilities, idempotency: opts.idempotency ?? false, batchSize: 1 },
    sendBatch: undefined,
    settingsSchema: [],
    validate: () => [],
    send: async (conn, msg) => {
      let r: SendResult | undefined;
      try {
        await fetchFor({
          ...conn,
          fetch: (async () => {
            opts.onFetch?.();
            r = send(msg);
            return new Response("{}");
          }) as typeof fetch,
        })("https://api.example.com/");
      } catch {
        return { ok: false, code: "unreachable", message: "Could not reach it.", retryable: true };
      }
      return r ?? { ok: false, code: "unreachable", message: "No result.", retryable: true };
    },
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

  // Helper: real SES adapter hitting a per-invocation call limit.
  const registerSes = (box: { subject: string; to: string }[], calls: { n: number; max: number }, text = LIMIT) => {
    registerTestAdapter({
      ...sesAdapter,
      kind: "fake-timer",
      send: (conn, msg) =>
        sesAdapter.send(
          {
            ...conn,
            settings: { region: "eu-west-1", access_key_id: "AKIAEXAMPLEEXAMPLE12" },
            secrets: { access_key_id: "AKIAEXAMPLEEXAMPLE12", secret_access_key: "x".repeat(40) },
            fetch: (async () => {
              if (++calls.n > calls.max) throw new Error(text);
              box.push({ subject: msg.subject, to: msg.to });
              return Response.json({ MessageId: `m-${box.length}` });
            }) as typeof fetch,
          },
          msg,
        ),
    });
  };

  // T7
  it("T7: SES with 130 people, pace 60, 50 outside calls hands all mails and marks nobody failed", async () => {
    const box: { subject: string; to: string }[] = [];
    const calls = { n: 0, max: 50 };
    await connectFake("conn-timer", "fake-timer", { idempotency: false }, () => [], { maxPerMinute: 60 });
    clearTestAdapters();
    registerSes(box, calls);
    await seedSubscribers(130);
    await addCampaign("ses-130");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const run = makeRunner();

    for (let i = 0; i < 5; i++) {
      calls.n = 0;
      vi.setSystemTime(start + i * 5 * MIN);
      await run(1000);
    }

    expect(await handedCount("ses-130")).toBe(130);
    const bad = (await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE status <> 'handed'").first<{ n: number }>())!.n;
    expect(bad).toBe(0);
    expect(box).toHaveLength(130);
    expectNoDuplicates(box);
  }, 60000);

  // T8
  for (const pace of [40, 60]) {
    it(`T8: two non-idempotent connections (400 and 12 people), first pace ${pace}, 50 calls: all handed, second gets turn within 35 min`, async () => {
      const boxA: { subject: string; to: string }[] = [];
      const boxB: { subject: string; to: string }[] = [];
      const calls = { n: 0, max: 50 };
      await connectFake("conn-timer", "fake-timer", { idempotency: false }, () => [], { maxPerMinute: pace });
      clearTestAdapters();
      registerSes(boxA, calls);
      await otherLane(
        (m) => {
          boxB.push({ subject: m.subject, to: m.to });
          return okResult();
        },
        {
          pace: 40,
          idempotency: false,
          onFetch: () => {
            if (++calls.n > calls.max) throw new Error(LIMIT);
          },
        },
      );
      await seedSubscribers(400);
      await addCampaign("first-400");
      await addCampaign(
        "second-12",
        "id IN ('s-1','s-2','s-3','s-4','s-5','s-6','s-7','s-8','s-9','s-10','s-11','s-12')",
        { categoryId: "other" },
      );
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = Date.now();
      const run = makeRunner();

      let secondStartedAt: number | null = null;
      for (let i = 0; i < 14; i++) {
        calls.n = 0;
        const t = start + i * 5 * MIN;
        vi.setSystemTime(t);
        await run(1000);
        if (secondStartedAt === null && (await handedCount("second-12")) > 0) {
          secondStartedAt = t - start;
        }
      }

      expect(secondStartedAt).not.toBeNull();
      expect(secondStartedAt!).toBeLessThanOrEqual(35 * MIN);
      expect(await handedCount("first-400")).toBe(400);
      expect(await handedCount("second-12")).toBe(12);
      expectNoDuplicates(boxA);
      expectNoDuplicates(boxB);
    }, 60000);
  }

  // T9
  it("T9: SES and an idempotent service sharing 50 outside calls hand every mail without duplicates", async () => {
    const boxA: { subject: string; to: string }[] = [];
    const boxB: { subject: string; to: string }[] = [];
    const seenKeys = new Map<string, string>();
    const calls = { n: 0, max: 50 };
    await connectFake("conn-timer", "fake-timer", { idempotency: false }, () => [], { maxPerMinute: 40 });
    clearTestAdapters();
    registerSes(boxA, calls);
    await otherLane(
      (m) => {
        const before = seenKeys.get(m.idempotency_key);
        if (before === undefined) {
          seenKeys.set(m.idempotency_key, m.to);
          boxB.push({ subject: m.subject, to: m.to });
        }
        return okResult();
      },
      {
        pace: 40,
        idempotency: true,
        onFetch: () => {
          if (++calls.n > calls.max) throw new Error(LIMIT);
        },
      },
    );
    await seedSubscribers(100);
    await addCampaign("ses-100");
    await addCampaign("idem-100", "1 = 1", { categoryId: "other" });
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const run = makeRunner();

    for (let i = 0; i < 9; i++) {
      calls.n = 0;
      vi.setSystemTime(start + i * 5 * MIN);
      await run(1000);
    }

    expect(await handedCount("ses-100")).toBe(100);
    expect(await handedCount("idem-100")).toBe(100);
    expectNoDuplicates(boxA);
    expectNoDuplicates(boxB);
  }, 60000);

  // T10
  it("T10: Resend batches of 10 hitting the call limit after 2 calls hand all 60 and reuse the same idempotency key", async () => {
    const seen = new Map<string, string[]>();
    const mailbox: { subject: string; to: string }[] = [];
    const repeatKeys: { first: string; second: string; to: string }[] = [];
    const firstKeyByTo = new Map<string, string>();
    let n = 0;
    let max = 2;

    await connectFake("conn-timer", "fake-timer", { idempotency: true, batchSize: 10 }, () => [], { maxPerMinute: 60 });
    clearTestAdapters();
    registerTestAdapter({
      ...resendAdapter,
      kind: "fake-timer",
      capabilities: { ...resendAdapter.capabilities, batchSize: 10 },
      settingsSchema: [],
      validate: () => [],
      sendBatch: (conn, msgs, opts) =>
        resendAdapter.sendBatch!(
          {
            ...conn,
            secrets: { api_key: "re_test" },
            fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
              const key = new Headers(init?.headers).get("Idempotency-Key") ?? opts?.idempotencyKey ?? "";
              const toList = msgs.map((m) => m.to);
              for (const to of toList) {
                const prev = firstKeyByTo.get(to);
                if (prev) repeatKeys.push({ first: prev, second: key, to });
                else firstKeyByTo.set(to, key);
              }
              if (++n > max) throw new Error(LIMIT);
              if (!seen.has(key)) {
                seen.set(key, toList);
                for (const m of msgs) mailbox.push({ subject: m.subject, to: m.to });
              }
              return Response.json({ data: msgs.map((_, i) => ({ id: `r-${n}-${i}` })) });
            }) as typeof fetch,
          },
          msgs,
          opts,
        ),
    });

    await seedSubscribers(60);
    await addCampaign("resend-60");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const run = makeRunner();

    for (let i = 0; i < 6; i++) {
      n = 0;
      max = 2;
      vi.setSystemTime(start + i * 5 * MIN);
      await run(1000);
    }

    expect(await handedCount("resend-60")).toBe(60);
    expect(mailbox).toHaveLength(60);
    expectNoDuplicates(mailbox);
    // The batch rejected by the call limit was retried under the exact same idempotency key.
    expect(repeatKeys.length).toBeGreaterThan(0);
    for (const r of repeatKeys) expect(r.second).toBe(r.first);
  }, 60000);

  // T11
  it("T11: SMTP whose second connection is refused by the call limit hands all 60 mails with no duplicates", async () => {
    const box: { subject: string; to: string }[] = [];
    const sockets = { n: 0, max: 1 };
    await smtpInFrontOf(box, () => undefined, sockets);
    await seedSubscribers(60);
    await addCampaign("smtp-60");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const run = makeRunner();

    for (let i = 0; i < 5; i++) {
      sockets.n = 0;
      sockets.max = 1;
      vi.setSystemTime(start + i * 5 * MIN);
      await run(1000);
    }

    expect(await handedCount("smtp-60")).toBe(60);
    expect(box).toHaveLength(60);
    expectNoDuplicates(box);
  }, 60000);

  // T13 (callsUsedUp portion)
  it("T13b: a sequence mail due when outside calls are used up stays due and goes out in the next run, once", async () => {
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
      id: "seq-calls",
      name: "Seq Calls",
      trigger: "manual",
      triggerFilter: null,
      exitChannels: null,
      allowReentry: false,
      status: "active",
      at: nowIso,
    });
    await seqDb.replaceSequenceSteps("seq-calls", [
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
      sequenceId: "seq-calls",
      subscriberId: "s-0",
      runNumber: 1,
      nextDueAt: nowIso,
      startedAt: nowIso,
    });

    const first = await runSequencesCron(env, {
      nowMs,
      run: { queries: () => 10, callsUsedUp: true },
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

  const statusCounts = async (campaignId: string) =>
    Object.fromEntries(
      (
        await env.DB.prepare("SELECT status, COUNT(*) AS n FROM campaign_recipients WHERE campaign_id = ? GROUP BY status")
          .bind(campaignId)
          .all<{ status: string; n: number }>()
      ).results.map((r) => [r.status, r.n]),
    );

  // T21
  it("T21: a mail server that turns everybody away once (450) still gets every mail to everybody, once", async () => {
    const box: { subject: string; to: string }[] = [];
    const known = new Set<string>();
    await smtpInFrontOf(box, (to) => {
      if (num(to) === 7) return "550 no such user";
      if (known.has(to)) return undefined;
      known.add(to);
      return "450 4.2.0 greylisted, try again later";
    });
    await seedSubscribers(30);
    await addCampaign("grey");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const run = makeRunner();
    for (let i = 0; i < 24; i++) {
      vi.setSystemTime(start + i * 5 * MIN);
      await run(1000);
    }
    // A lasting refusal still ends at once.
    expect(await statusCounts("grey")).toEqual({ handed: 29, failed: 1 });
    expect(box).toHaveLength(29);
    expectNoDuplicates(box);
  }, 60000);

  // T22
  it("T22: a status call that hangs costs one wait per run, not one per newsletter", async () => {
    await connectFake("conn-timer", "fake-timer", { idempotency: true }, (ms) => ms.map(okResult), { maxPerMinute: 40 });
    await otherLane(okResult, { idempotency: true });
    registerTestAdapter({
      ...resendAdapter,
      kind: "fake-b",
      capabilities: { ...resendAdapter.capabilities, queueDepth: true, batchSize: 1 },
      sendBatch: undefined,
      settingsSchema: [],
      validate: () => [],
      send: async () => okResult(),
      queueDepth: async () => {
        vi.setSystemTime(Date.now() + 30_000);
        throw new Error("Network error reaching the service.");
      },
    } as Adapter);
    await env.DB.prepare("UPDATE connections SET queue_high_water = 100 WHERE id = 'conn-b'").run();
    await seedSubscribers(10);
    for (let i = 0; i < 12; i++) await addCampaign(`old-${i}`, "1 = 1", { categoryId: "other" });
    await addCampaign("new");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    await makeRunner()(1000);
    expect(Date.now() - start).toBeLessThanOrEqual(60_000);
    expect(await handedCount("new")).toBe(10);
  }, 60000);

  // T23
  it("T23: newsletters whose adapter is gone do not keep the early places from one that has to be repeated", async () => {
    const box: { subject: string; to: string }[] = [];
    await connectFake("conn-timer", "fake-timer", { idempotency: true }, (ms) => {
      for (const m of ms) box.push({ subject: m.subject, to: m.to });
      return ms.map(okResult);
    }, { maxPerMinute: 40 });
    await otherLane(okResult);
    await seedSubscribers(2000);
    await waitingOnes(10, 60, "timeout: no answer");
    const hourAgo = new Date(Date.now() - HOUR).toISOString();
    await env.DB.batch([
      env.DB.prepare("UPDATE messages SET created_at = ?").bind(hourAgo),
      env.DB.prepare("UPDATE campaigns SET category_id = 'other', updated_at = '2026-01-01T00:00:00.000Z' WHERE id <> 'old-9'"),
      env.DB.prepare("UPDATE connections SET adapter = 'removed' WHERE id = 'conn-b'"),
    ]);
    await addCampaign("big", "1 = 1", { queuedAt: new Date(Date.now() - 10 * 24 * HOUR).toISOString() });
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const run = makeRunner();
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(start + i * 5 * MIN);
      await run(1000);
    }
    expect(box.filter((m) => m.subject === "old-9")).toHaveLength(1);
    expect(await handedCount("big")).toBeGreaterThan(0);
  }, 60000);

  // T24
  it("T24: when the daily cap gets short, it goes to mails that may have arrived before it goes to new people", async () => {
    const taken = new Map<string, string[]>();
    let lose = 4;
    await connectFake("conn-timer", "fake-timer", { idempotency: true, batchSize: 10 }, (ms, key) => {
      if (!taken.has(key!)) taken.set(key!, ms.map((m) => m.to));
      return lose-- > 0 ? ms.map(() => ({ ok: false, code: "unreachable", message: "no reply", retryable: true })) : ms.map(okResult);
    }, { maxPerMinute: 40, dailyCap: 40 });
    await seedSubscribers(60);
    await addCampaign("capped");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-16T00:01:00Z");
    const run = makeRunner();
    for (let i = 0; i < 600; i += i < 40 || i > 285 ? 1 : 20) {
      vi.setSystemTime(start + i * 5 * MIN);
      await run(1000);
      if (i > 330) break;
    }
    expect(await statusCounts("capped")).toEqual({ handed: 60 });
    const mailed = [...taken.values()].flat();
    expect(mailed).toHaveLength(new Set(mailed).size);
  }, 120000);

  // T27: 429 = the service took nothing, 500 = nobody knows
  for (const [name, cap, answers] of [
    ["one refused batch before it", 40, [429, 500]],
    ["two refused batches before it", 60, [429, 429, 500]],
    ["many refused batches before it", 40, [...Array(12).fill(429), 500]],
    ["refused again when it is repeated", 40, [500, 429, 429]],
  ] as [string, number, number[]][]) {
    it(`T27: a short daily cap goes to the mails that may have arrived, not to people who were refused: ${name}`, async () => {
      const taken = new Map<string, string[]>();
      const left = [...answers];
      await connectFake("conn-timer", "fake-timer", { idempotency: true, batchSize: 100 }, (ms, key) => {
        const answer = left.shift();
        if (answer === 429) return ms.map(() => ({ ok: false, code: "rate_limited", message: "slow down", retryable: true }));
        if (!taken.has(key!)) taken.set(key!, ms.map((m) => m.to));
        return answer ? ms.map(() => ({ ok: false, code: "unreachable", message: "no reply", retryable: true })) : ms.map(okResult);
      }, { maxPerMinute: 40, dailyCap: cap });
      await seedSubscribers(200);
      await addCampaign("capped");
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = Date.parse("2026-12-15T00:10:00Z");
      const run = makeRunner();
      for (let i = 0; i < 7 * 24 * 4; i++) {
        vi.setSystemTime(start + i * 15 * MIN);
        await run(1000);
        if ((await handedCount("capped")) === 200) break;
      }
      expect(await statusCounts("capped")).toEqual({ handed: 200 });
      const mailed = [...taken.values()].flat();
      expect(mailed).toHaveLength(new Set(mailed).size);
    }, 120000);
  }

  // T29
  for (const [name, batchSize, pace, cap, down] of [
    ["more than one visit reads, in batches", 100, 40, 200, 10],
    ["more than one visit reads, one by one", 1, 10, 20, 4],
  ] as [string, number, number, number, number][]) {
    it(`T29: after an outage a short daily cap goes to everybody whose mail may have arrived: ${name}`, async () => {
      const taken = new Map<string, string[]>();
      let i = 0;
      await connectFake("conn-timer", "fake-timer", { idempotency: true, batchSize }, (ms, key) => {
        const id = batchSize > 1 ? key! : ms[0]!.idempotency_key!;
        if (!taken.has(id)) taken.set(id, ms.map((m) => m.to));
        return i < down ? ms.map(() => ({ ok: false, code: "unreachable", message: "no reply", retryable: true })) : ms.map(okResult);
      }, { maxPerMinute: pace, dailyCap: cap });
      await seedSubscribers(cap + 60);
      await addCampaign("capped");
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = Date.parse("2026-12-15T00:05:00Z");
      const run = makeRunner();
      for (; i < 5 * 288; i++) {
        vi.setSystemTime(start + i * 5 * MIN);
        await run(1000);
        if ((await handedCount("capped")) === cap + 60) break;
      }
      expect(await statusCounts("capped")).toEqual({ handed: cap + 60 });
      const mailed = [...taken.values()].flat();
      expect(mailed).toHaveLength(new Set(mailed).size);
    }, 120000);
  }

  // T30
  it("T30: a newsletter leaves the places of another one's uncertain mails free under the cap they share", async () => {
    let i = 0;
    const perDay = new Map<string, number>();
    await connectFake("conn-timer", "fake-timer", { idempotency: true, batchSize: 100 }, (ms) => {
      if (i < 3) return ms.map(() => ({ ok: false, code: "unreachable", message: "no reply", retryable: true }));
      const day = new Date().toISOString().slice(0, 10);
      perDay.set(day, (perDay.get(day) ?? 0) + ms.length);
      return ms.map(okResult);
    }, { maxPerMinute: 40, dailyCap: 100 });
    await seedSubscribers(100);
    await addCampaign("one");
    await addCampaign("two");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-15T00:05:00Z");
    const run = makeRunner();
    for (; i < 4 * 288; i++) {
      vi.setSystemTime(start + i * 5 * MIN);
      await run(1000);
      if ((await handedCount("one")) + (await handedCount("two")) === 200) break;
    }
    expect(await statusCounts("one")).toEqual({ handed: 100 });
    expect(await statusCounts("two")).toEqual({ handed: 100 });
    expect(Math.max(...perDay.values())).toBeLessThanOrEqual(100);
  }, 120000);

  // T31
  it("T31: a service that is down keeps no places from a newsletter on another service", async () => {
    await connectFake("conn-timer", "fake-timer", { idempotency: true, batchSize: 100 }, (ms) =>
      ms.map(() => ({ ok: false, code: "unreachable", message: "no reply", retryable: true })), { maxPerMinute: 40 });
    await otherLane(okResult, { idempotency: true });
    // 50 for newsletters: 20 are kept for confirmations. Keeping 40 of them for the other service would leave 10.
    await setInstanceDefault(env, "daily_cap", "70");
    await seedSubscribers(40);
    await addCampaign("down");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-15T06:00:00Z");
    vi.setSystemTime(start);
    const run = makeRunner();
    await run(1000);
    expect(await statusCounts("down")).toEqual({ queued: 40 });
    await addCampaign("healthy", "1 = 1", { categoryId: "other" });
    vi.setSystemTime(start + 5 * MIN);
    await run(1000);
    expect(await handedCount("healthy")).toBe(40);
  }, 60000);

  // T32
  it("T32: one passing database error during the look-up costs one newsletter a run, not its whole category", async () => {
    await connectFake("conn-timer", "fake-timer", { idempotency: true }, (ms) => ms.map(okResult), { maxPerMinute: 60 });
    await seedSubscribers(10);
    for (let i = 0; i < 4; i++) await addCampaign(`n-${i}`);
    let armed = true;
    const DB = hookedDb(async (sql: string) => {
      if (armed && /FROM senders\b/i.test(sql)) {
        armed = false;
        throw new Error("D1_ERROR: Network connection lost.");
      }
    });
    await runCron({ ...env, DB } as typeof env, { nowMs: Date.now() });
    expect(armed).toBe(false);
    let handed = 0;
    for (let i = 0; i < 4; i++) handed += await handedCount(`n-${i}`);
    expect(handed).toBe(30);
  }, 60000);

  const noAnswer = (ms: OutgoingMessage[]): SendResult[] =>
    ms.map(() => ({ ok: false, code: "unreachable", message: "no reply", retryable: true }));

  // T33
  for (const batchSize of [100, 1]) {
    it(`T33: a newsletter that never gets a clear answer holds up another one for a day at most, batches of ${batchSize}`, async () => {
      const perDay = new Map<string, number>();
      await connectFake("conn-timer", "fake-timer", { idempotency: true, batchSize }, (ms) => {
        if (ms.some((m) => num(m.to) >= 100)) return noAnswer(ms);
        const day = new Date().toISOString().slice(0, 10);
        perDay.set(day, (perDay.get(day) ?? 0) + ms.length);
        return ms.map(okResult);
      }, { maxPerMinute: 40, dailyCap: 100 });
      await seedSubscribers(500);
      const poison = "CAST(substr(email, 8) AS INTEGER) >= 100";
      await addCampaign("poison", poison);
      await addCampaign("good", `NOT ${poison}`);
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = Date.parse("2026-12-15T00:05:00Z");
      const run = makeRunner();
      let hours = -1;
      for (let i = 0; i < 6 * 24 * 2; i++) {
        vi.setSystemTime(start + i * 10 * MIN);
        await run(1000);
        if ((await handedCount("good")) === 100) {
          hours = i / 6;
          break;
        }
      }
      // 23 hours until the first give-up, then the rest of the day's cap.
      expect(hours).toBeGreaterThan(0);
      expect(hours).toBeLessThanOrEqual(25);
      expect(Math.max(...perDay.values())).toBeLessThanOrEqual(100);
    }, 120000);
  }

  // T34
  it("T34: newsletters held back for the repeats of another do not use up the run before a second service", async () => {
    let down = true;
    await connectFake("conn-timer", "fake-timer", { idempotency: true, batchSize: 100 }, (ms) =>
      down ? noAnswer(ms) : ms.map(okResult), { maxPerMinute: 40, dailyCap: 40 });
    await otherLane(okResult, { idempotency: true });
    await seedSubscribers(40);
    await addCampaign("unsure");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-15T06:00:00Z");
    const run = makeRunner();
    vi.setSystemTime(start);
    await run(1000);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM messages").first<{ n: number }>())!.n).toBe(20);
    await env.DB.prepare("UPDATE connections SET daily_cap = 20 WHERE id = 'conn-timer'").run();
    for (let i = 0; i < 100; i++) await addCampaign(`held-${i}`);
    await addCampaign("healthy", "1 = 1", { categoryId: "other" });
    // The held ones come first in the queue.
    await env.DB.prepare("UPDATE campaigns SET queued_at = ?1, updated_at = ?1 WHERE id = 'unsure'").bind(new Date(start + 4 * MIN).toISOString()).run();
    await env.DB.prepare("UPDATE campaigns SET queued_at = ?1, updated_at = ?1 WHERE id LIKE 'held-%'").bind(new Date(start).toISOString()).run();
    vi.setSystemTime(start + 5 * MIN);
    const { res } = await run(1000);
    expect(await handedCount("healthy")).toBe(40);
    const visited = res.outcomes.map((o) => o.campaignId);
    expect(visited).toContain("unsure");
    expect(visited.filter((id) => id.startsWith("held-"))).toHaveLength(3);
    expect(res.outcomes.find((o) => o.campaignId.startsWith("held-"))).toMatchObject({
      attempted: 0,
      cappedByDailyLimit: true,
      heldForRepeats: { by: "connection", owners: ["default/unsure"] },
    });
    // The one with repeats is still visited although the others are not.
    down = false;
    vi.setSystemTime(start + 10 * MIN);
    await run(1000);
    expect(await handedCount("unsure")).toBe(20);
  }, 60000);

  // T35
  it("T35: 150 newsletters on a connection whose secret cannot be read do not hold up a healthy one", async () => {
    await connectFake("conn-timer", "fake-timer", { idempotency: true }, (ms) => ms.map(okResult), { maxPerMinute: 40 });
    await otherLane(okResult);
    await seedSubscribers(10);
    for (let i = 0; i < 150; i++) await addCampaign(`broken-${i}`, "1 = 1", { categoryId: "other" });
    await env.DB.prepare("UPDATE connections SET secrets_enc = 'nonsense' WHERE id = 'conn-b'").run();
    await addCampaign("healthy");
    const { queries } = await makeRunner()(1000);
    expect(await handedCount("healthy")).toBe(10);
    expect(queries).toBeLessThan(150);
  }, 60000);

  // T36
  describe("T36: places kept for uncertain mails", () => {
    const mine = { projectId: "p", categoryId: "c", campaignId: "mine" };
    const row = (over: Partial<UncertainMails>): UncertainMails => ({
      project_id: "p", category_id: "c", campaign_id: "other", batch: "b#", n: 10, gave_up: 0, ...over,
    });
    const rooms = (over: Partial<SendQuotaResult["rooms"]>) => ({
      instance: Infinity, connection: Infinity, project: Infinity, category: Infinity, ...over,
    });
    for (const [name, room, rows, expected] of [
      ["instance cap, another project", { instance: 30 }, [row({ project_id: "q" })], { room: 20, usedUpBy: null }],
      ["connection cap, another project", { connection: 30 }, [row({ project_id: "q" })], { room: 20, usedUpBy: null }],
      ["project cap, same project", { project: 30 }, [row({ category_id: "d" })], { room: 20, usedUpBy: null }],
      ["project cap, another project", { project: 30 }, [row({ project_id: "q" })], { room: 30, usedUpBy: null }],
      ["category cap, same category", { category: 30 }, [row({})], { room: 20, usedUpBy: null }],
      ["category cap, another category", { category: 30 }, [row({ category_id: "d" })], { room: 30, usedUpBy: null }],
      ["category cap, same name in another project", { category: 30 }, [row({ project_id: "q" })], { room: 30, usedUpBy: null }],
      ["single mails take what there is", { connection: 5 }, [row({ batch: "" })], { room: 0, usedUpBy: "connection" }],
      ["a batch too big keeps nothing", { connection: 5 }, [row({})], { room: 5, usedUpBy: null }],
      ["exactly full, project", { project: 10 }, [row({})], { room: 0, usedUpBy: "project" }],
      ["exactly full, category", { category: 10 }, [row({})], { room: 0, usedUpBy: "category" }],
      ["exactly full, instance", { instance: 10 }, [row({})], { room: 0, usedUpBy: "connection" }],
      ["another campaign that gave up", { connection: 30 }, [row({ gave_up: 1 })], { room: 30, usedUpBy: null }],
      ["this campaign gave up", { connection: 30 }, [row({ gave_up: 1, campaign_id: "mine" })], { room: 20, usedUpBy: null }],
      ["same campaign id elsewhere gave up", { connection: 30 }, [row({ gave_up: 1, campaign_id: "mine", project_id: "q" })], { room: 30, usedUpBy: null }],
    ] as [string, Partial<SendQuotaResult["rooms"]>, UncertainMails[], ReturnType<typeof roomBesideRepeats>][]) {
      it(name, () => expect(roomBesideRepeats(rooms(room), rows, mine)).toEqual(expected));
    }
  });

  // T37
  it("T37: only mails that still are to be repeated keep a place, and a campaign that gave up is marked", async () => {
    await connectFake("conn-timer", "fake-timer", { idempotency: true, batchSize: 100 }, noAnswer, { maxPerMinute: 40 });
    await seedSubscribers(12);
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.parse("2026-12-15T06:00:00Z");
    vi.setSystemTime(start);
    await addCampaign("one");
    await makeRunner()(1000);
    const at = (hours: number) => new Date(start - hours * HOUR).toISOString();
    const count = async () =>
      (await countUncertainMails(env, { connectionId: "conn-timer", since: at(23), notTakenCodes: ["rate_limited", "recipient_busy"] }))
        .map((u) => [u.project_id, u.campaign_id, u.n, u.gave_up]);
    const ids = (await env.DB.prepare("SELECT id FROM messages ORDER BY to_address").all<{ id: string }>()).results.map((m) => m.id);
    expect(ids).toHaveLength(12);
    const set = (i: number, sql: string, ...v: string[]) =>
      env.DB.prepare(`UPDATE messages SET ${sql} WHERE id = ?`).bind(...v, ids[i]!).run();
    expect(await count()).toEqual([["default", "one", 12, 0]]);
    await set(0, "error = 'rate_limited: slow down'");
    await set(1, "error = 'recipient_busy'");
    await set(2, "created_at = ?", at(23.1));
    await set(3, "status = 'handed'");
    await set(4, "error = NULL");
    expect(await count()).toEqual([["default", "one", 8, 0]]);

    // One bad address, refused at once two days ago, does not make the campaign one that gave up.
    const failed = (i: number) => env.DB.prepare("UPDATE campaign_recipients SET status = 'failed' WHERE message_id = ?").bind(ids[i]!).run();
    await failed(5);
    await set(5, "created_at = ?, updated_at = ?", at(48), at(47.9));
    expect(await count()).toEqual([["default", "one", 7, 0]]);
    await failed(6);
    await set(6, "created_at = ?, updated_at = ?", at(48), at(26));
    expect(await count()).toEqual([["default", "one", 6, 1]]);

    for (const status of ["paused", "archived"]) {
      await env.DB.prepare("UPDATE projects SET status = ? WHERE id = 'default'").bind(status).run();
      expect(await count()).toEqual([]);
    }
    await env.DB.prepare("UPDATE projects SET status = 'active' WHERE id = 'default'").run();
    await env.DB.prepare("UPDATE campaigns SET status = 'cancelled' WHERE id = 'one'").run();
    expect(await count()).toEqual([]);
  }, 60000);

  // T28
  it("T28: 150 newsletters whose adapter is gone do not use up the run before a healthy one", async () => {
    await connectFake("conn-timer", "fake-timer", { idempotency: true }, (ms) => ms.map(okResult), { maxPerMinute: 40 });
    await otherLane(okResult);
    await seedSubscribers(10);
    for (let i = 0; i < 150; i++) await addCampaign(`gone-${i}`, "1 = 1", { categoryId: "other" });
    await env.DB.prepare("UPDATE connections SET adapter = 'removed' WHERE id = 'conn-b'").run();
    await addCampaign("healthy");
    const { queries } = await makeRunner()(1000);
    expect(await handedCount("healthy")).toBe(10);
    expect(queries).toBeLessThan(150);
  }, 60000);

  // T25
  it("T25: an answer that only contains the words of the call limit is judged by its status, and the run goes on", async () => {
    const box: { subject: string; to: string }[] = [];
    await connectFake("conn-timer", "fake-timer", { idempotency: false }, () => [], { maxPerMinute: 40 });
    clearTestAdapters();
    registerTestAdapter({
      ...sesAdapter,
      kind: "fake-timer",
      send: (conn, msg) =>
        sesAdapter.send(
          {
            ...conn,
            settings: { region: "eu-west-1", access_key_id: "AKIAEXAMPLEEXAMPLE12" },
            secrets: { access_key_id: "AKIAEXAMPLEEXAMPLE12", secret_access_key: "x".repeat(40) },
            fetch: (async () => {
              if (num(msg.to) === 3) return Response.json({ message: LIMIT }, { status: 400 });
              box.push({ subject: msg.subject, to: msg.to });
              return Response.json({ MessageId: `m-${box.length}` });
            }) as typeof fetch,
          },
          msg,
        ),
    });
    // The queue length of another service fails with the same words.
    await otherLane(okResult, { idempotency: true });
    registerTestAdapter({
      ...resendAdapter,
      kind: "fake-b",
      capabilities: { ...resendAdapter.capabilities, queueDepth: true, batchSize: 1 },
      sendBatch: undefined,
      settingsSchema: [],
      validate: () => [],
      send: async () => okResult(),
      queueDepth: async () => {
        throw new Error(`The service answered 500: ${LIMIT}`);
      },
    } as Adapter);
    await env.DB.prepare("UPDATE connections SET queue_high_water = 100 WHERE id = 'conn-b'").run();
    await seedSubscribers(10);
    await addCampaign("no-depth", "1 = 1", { categoryId: "other" });
    await addCampaign("words");
    await makeRunner()(1000);
    expect(await statusCounts("words")).toEqual({ handed: 9, failed: 1 });
    expect(await statusCounts("no-depth")).toEqual({ queued: 10 });
    expect(box).toHaveLength(9);
    expectNoDuplicates(box);
  }, 60000);

  // T26
  it("T26: should Cloudflare word the call limit differently, nobody is mailed twice or shown as sent", async () => {
    const box: { subject: string; to: string }[] = [];
    const calls = { n: 0, max: 50 };
    await connectFake("conn-timer", "fake-timer", { idempotency: false }, () => [], { maxPerMinute: 60 });
    clearTestAdapters();
    registerSes(box, calls, "This Worker may not make more outside calls.");
    await seedSubscribers(130);
    await addCampaign("reworded");
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const run = makeRunner();
    for (let i = 0; i < 6; i++) {
      calls.n = 0;
      vi.setSystemTime(start + i * 5 * MIN);
      await run(1000);
      const now = await statusCounts("reworded");
      expect(now.handed).toBe(box.length);
      // Those tried after the limit count as failed, five a visit at most; the others wait.
      expect(now.failed ?? 0).toBeLessThanOrEqual((i + 1) * 5);
    }
    const end = await statusCounts("reworded");
    expect(end.handed! + end.failed!).toBe(130);
    expect(end.failed).toBeGreaterThan(0);
    expectNoDuplicates(box);
  }, 60000);
});
