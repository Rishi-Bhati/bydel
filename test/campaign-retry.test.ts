import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { clearTestAdapters, registerTestAdapter } from "../src/adapters/registry";
import { postmarkAdapter } from "../src/adapters/postmark";
import { batchKeyFromMessageKeys, resendAdapter } from "../src/adapters/resend";
import { createSmtpAdapter } from "../src/adapters/smtp";
import { mapUnsentError } from "../src/adapters/unsent/map";
import type { Adapter, Capabilities, OutgoingMessage, SendResult } from "../src/adapters/types";
import { unsentAdapter } from "../src/adapters/unsent";
import { isSuppressed, listDashboardMessages, type MessageRow, recordEventAndApplyMessageUpdate, scope, setInstanceDefault } from "../src/data";
import { createValidatedConnection, recoverStaleSending, sendCampaignBatch, sendImmediateMessage } from "../src/delivery";
import { hookedDb } from "./db-hooks";
import { setupTestDb } from "./helpers";

/** What happens to a newsletter when the mail provider fails, loses replies or refuses the key. */

const HOUR = 3_600_000;
const CAMPAIGN = "retry-camp";
const down: SendResult = { ok: false, code: "unreachable", message: "no reply", retryable: true };
const quotaUsedUp: SendResult = { ok: false, code: "rate_limited", message: "monthly quota", retryable: true };
const badKey: SendResult = { ok: false, code: "bad_credentials", message: "key refused", retryable: false };

/** A provider that remembers idempotency keys, as Resend and Unsent do. */
class Provider {
  /** Mails that reached somebody, in order. */
  mailbox: string[] = [];
  requests: { key: string | undefined; to: string[] }[] = [];
  private seen = new Map<string, string>();

  /** Resend and Unsent know a key for 24 hours only. */
  forgetKeys(): void {
    this.seen.clear();
  }

  take(key: string | undefined, msgs: OutgoingMessage[]): SendResult[] {
    const to = msgs.map((m) => m.to);
    this.requests.push({ key, to });
    const before = key ? this.seen.get(key) : undefined;
    if (before === undefined) {
      if (key) this.seen.set(key, to.join());
      this.mailbox.push(...to);
    } else if (before !== to.join()) {
      return msgs.map(() => ({ ok: false, code: "key_used", message: "other content", retryable: false, already_accepted: true }));
    }
    return msgs.map((m) => ({ ok: true, remote_id: `r-${m.idempotency_key}` }));
  }
}

async function connect(
  caps: Partial<Capabilities>,
  send: (msgs: OutgoingMessage[], key: string | undefined) => SendResult[] | Promise<SendResult[]>,
  maxPerMinute = 60,
): Promise<void> {
  const capabilities: Capabilities = {
    replyTo: true, customHeaders: true, idempotency: true, statusLookup: false, webhooks: false, bounces: false,
    priority: true, queueDepth: false, batchSize: 1, maxMessageBytes: 1_000_000, ...caps,
  };
  const adapter: Adapter = {
    kind: "fake-retry", label: "Fake", capabilities, settingsSchema: [],
    validate: () => [],
    testConnection: async () => ({ ok: true, code: "ok", message: "ok" }),
    checkSender: async () => ({ ok: true, code: "ok", message: "ok" }),
    send: async (_conn, msg) => (await send([msg], msg.idempotency_key))[0]!,
    ...(capabilities.batchSize > 1
      ? { sendBatch: async (_conn, msgs, opts) => send(msgs, opts?.idempotencyKey) } satisfies Partial<Adapter>
      : {}),
  };
  registerTestAdapter(adapter);
  const made = await createValidatedConnection(env, {
    id: "conn-retry", adapter: "fake-retry", label: "Fake", isDefault: true, maxPerMinute, dailyCap: 100_000,
  });
  expect(made.ok).toBe(true);
}

const mail = (i: number) => `person-${i}@example.com`;

async function seedCampaign(people: number): Promise<void> {
  const at = "2026-12-14T04:00:00.000Z";
  const stmts = [
    env.DB.prepare(
      `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, queued_at, created_at, updated_at)
       VALUES ('default', ?, 'updates', 'News', '', 'Hello', 'all', 'queued', ?, ?, ?, ?)`,
    ).bind(CAMPAIGN, people, at, at, at),
  ];
  for (let i = 0; i < people; i++) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO subscribers (project_id, id, email, status, channel, signup_build_channel, source, consent_method,
           consent_source, confirmed_at, consent_at, created_at, updated_at)
         VALUES ('default', ?, ?, 'subscribed', 'stable', 'website', 'website', 'double_opt_in', 'website', ?, ?, ?, ?)`,
      ).bind(`s-${i}`, mail(i), at, at, at, at),
      env.DB.prepare(
        `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status) VALUES ('default', ?, ?, 'queued')`,
      ).bind(CAMPAIGN, `s-${i}`),
    );
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
}

const round = (requested?: number, nowMs?: number) =>
  sendCampaignBatch(env, "default", CAMPAIGN, { requested, ...(nowMs ? { nowMs } : {}) });

/** A database in which `meanwhile` happens once, just before the round marks its first people as being mailed. */
function meanwhile(what: () => Promise<unknown>): { DB: D1Database } {
  let done = false;
  return {
    DB: hookedDb(async (_sql, batch = "") => {
      if (done || !/INSERT INTO messages|attempts = attempts \+ 1/.test(batch)) return;
      done = true;
      await what();
    }),
  };
}

/** What version 999171e left behind when Resend did not answer: one `created_at` for the round, keys without a mark. */
async function oldRound(people: number, at: string, error = "unreachable: x"): Promise<void> {
  const stmts = [];
  for (let i = 0; i < people; i++) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO messages (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
           idempotency_key, status, error, attempts, to_address, to_domain, subject, created_at, updated_at)
         VALUES (?, 'default', 'updates', ?, ?, 'default', 'conn-retry', ?, 'failed', ?, 1, ?, 'example.com', 'News', ?, ?)`,
      ).bind(`old-${i}`, CAMPAIGN, `s-${i}`, `k:old-${i}`, error, mail(i), at, at),
      env.DB.prepare("UPDATE campaign_recipients SET message_id = ? WHERE subscriber_id = ?").bind(`old-${i}`, `s-${i}`),
    );
  }
  stmts.push(
    env.DB.prepare("UPDATE campaigns SET status = 'sending'"),
    env.DB.prepare(
      `INSERT INTO message_stats (bucket_hour, project_id, category_id, connection_id, status, count)
       VALUES (?, 'default', 'updates', 'conn-retry', 'failed', ?)`,
    ).bind(`${at.slice(0, 13)}:00:00Z`, people),
  );
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
}

/** The real Resend adapter in front of `provider`. `answer` may reply in its place. */
function resendInFrontOf(provider: Provider, answer: (to: string[]) => Response | undefined = () => undefined): void {
  const fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const mails = [JSON.parse(String(init!.body))].flat() as { to: string | string[] }[];
    const instead = answer(mails.map((m) => [m.to].flat()[0]!));
    if (instead) return instead;
    const res = provider.take(
      new Headers(init!.headers).get("Idempotency-Key") ?? undefined,
      mails.map((m) => ({ to: [m.to].flat()[0]!, idempotency_key: "x" }) as OutgoingMessage),
    );
    return res[0]!.ok
      ? Response.json({ data: res.map((_, i) => ({ id: `r-${i}` })) })
      : Response.json({ name: "invalid_idempotent_request", message: "used" }, { status: 409 });
  }) as typeof globalThis.fetch;
  clearTestAdapters();
  registerTestAdapter({
    ...resendAdapter,
    kind: "fake-retry",
    sendBatch: (conn, msgs, opts) =>
      resendAdapter.sendBatch!({ ...conn, secrets: { api_key: "re_test" }, fetch }, msgs, opts),
  });
}

/** The real Postmark adapter in front of `provider`, which knows no keys. `answer` may reply in its place. */
function postmarkInFrontOf(provider: Provider, answer: (to: string[]) => Response | undefined): void {
  const fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const to = (JSON.parse(String(init!.body)) as { To: string }[]).map((m) => m.To);
    const instead = answer(to);
    if (instead) return instead;
    provider.take(undefined, to.map((address) => ({ to: address }) as OutgoingMessage));
    return Response.json(to.map((address) => ({ ErrorCode: 0, MessageID: `p-${address}` })));
  }) as typeof globalThis.fetch;
  clearTestAdapters();
  registerTestAdapter({
    ...postmarkAdapter,
    kind: "fake-retry",
    sendBatch: (conn, msgs) => postmarkAdapter.sendBatch!({ ...conn, secrets: { server_token: "t" }, fetch }, msgs),
  });
}

/** The real SMTP adapter in front of a mail server that gives `answer` for some people instead of taking their mail. */
async function smtpInFrontOf(mailbox: string[], answer: (to: string) => string | undefined): Promise<void> {
  await connect({ idempotency: false, batchSize: 20 }, () => []);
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
        if (inData) mailbox.push(to);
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
    kind: "fake-retry",
    send: (conn, msg) => smtp.send({ ...conn, settings, secrets }, msg),
    sendBatch: (conn, msgs) => smtp.sendBatch!({ ...conn, settings, secrets }, msgs),
  });
}

/** Rounds until the newsletter is finished, `max` at most. */
async function rounds(max: number): Promise<void> {
  for (let i = 0; i < max; i++) if ((await round(undefined, Date.now())).status !== "sending") return;
}

async function people(): Promise<Record<string, number>> {
  const rows = await scope(env, "default").getCampaignBreakdown(CAMPAIGN);
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

async function messageRows(): Promise<{ to_address: string; status: string; attempts: number }[]> {
  const { results } = await env.DB.prepare("SELECT to_address, status, attempts FROM messages ORDER BY rowid").all();
  return results as { to_address: string; status: string; attempts: number }[];
}

async function expectStatsToMatch(): Promise<void> {
  const real = await env.DB.prepare("SELECT status, COUNT(*) AS n FROM messages GROUP BY status ORDER BY status").all();
  const kept = await env.DB.prepare(
    "SELECT status, SUM(count) AS n FROM message_stats GROUP BY status HAVING SUM(count) <> 0 ORDER BY status",
  ).all();
  expect(kept.results).toEqual(real.results);
}

describe("campaign retries", () => {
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

  it("repeats a mail whose reply got lost under the same key, so nobody gets it twice", async () => {
    const provider = new Provider();
    let losing = true;
    await connect({}, (msgs, key) => {
      const res = provider.take(key, msgs);
      return losing ? msgs.map(() => down) : res;
    });
    await seedCampaign(2);
    for (let i = 0; i < 6; i++) await round();
    losing = false;
    expect(await round()).toMatchObject({ sent: 2, status: "sent" });
    expect(provider.requests.length).toBe(14);
    expect(provider.mailbox.sort()).toEqual([mail(0), mail(1)]);
    expect(await messageRows()).toEqual([0, 1].map((i) => ({ to_address: mail(i), status: "handed", attempts: 7 })));
    await expectStatsToMatch();
  });

  it("repeats a whole batch under the same key, and never mails anybody twice when somebody has left it", async () => {
    const provider = new Provider();
    const lose = new Set([0, 1]);
    let request = 0;
    await connect({ batchSize: 100 }, (msgs, key) => {
      const res = provider.take(key, msgs);
      return lose.has(request++) ? msgs.map(() => down) : res;
    });
    await seedCampaign(9);
    // Rounds of 6: batches of 3. The first is taken but its reply is lost, which also ends the round.
    expect(await round(6)).toMatchObject({ attempted: 3, failed: 3, sent: 0, remaining: 9 });
    expect(await round(6)).toMatchObject({ attempted: 3, failed: 3 });
    expect(await round(6)).toMatchObject({ sent: 6 });
    const [first, second] = provider.requests;
    expect(provider.requests.filter((r) => r.key === first!.key || r.key === second!.key).length).toBe(3);

    // The second batch is still open. One of its people leaves, so the same key now carries other content.
    await env.DB.prepare("UPDATE subscribers SET status = 'unsubscribed' WHERE email = ?").bind(second!.to[0]!).run();
    expect(await round(6)).toMatchObject({ attempted: 2, sent: 0, skipped: 1, status: "sent" });
    expect(provider.mailbox.length).toBe(9);
    expect(new Set(provider.mailbox).size).toBe(9);
    expect(await people()).toEqual({ handed: 6, skipped: 1, unknown: 2 });
    await expectStatsToMatch();
  });

  it("gives up after 23 hours without blocking the address", async () => {
    await connect({}, (msgs) => msgs.map(() => down));
    await seedCampaign(1);
    const start = Date.now();
    for (let hour = 0; hour <= 22; hour++) expect((await round(undefined, start + hour * HOUR)).status).toBe("sending");
    expect(await round(undefined, start + 23 * HOUR + 60_000)).toMatchObject({ attempted: 0, status: "sent" });
    expect(await people()).toEqual({ failed: 1 });
    expect(await messageRows()).toEqual([{ to_address: mail(0), status: "failed", attempts: 23 }]);
    expect(await isSuppressed(env, mail(0))).toBe(false);
  });

  it("does not let addresses that keep failing hold up the others", async () => {
    const provider = new Provider();
    const bad = new Set(Array.from({ length: 8 }, (_, i) => mail(i)));
    await connect({}, (msgs, key) => (bad.has(msgs[0]!.to) ? [down] : provider.take(key, msgs)));
    await seedCampaign(20);
    for (let i = 0; i < 9; i++) await round(4);
    expect(provider.mailbox.length).toBe(12);
    expect(await people()).toEqual({ handed: 12, queued: 8 });

    // Among themselves they take turns: the one that recovers gets its mail.
    bad.delete(mail(7));
    for (let i = 0; i < 4; i++) await round(4);
    expect(provider.mailbox).toContain(mail(7));
    await expectStatsToMatch();
  });

  it("stops the round when the provider is down and leaves the others untouched", async () => {
    const provider = new Provider();
    let up = false;
    await connect({ idempotency: false }, (msgs, key) => (up ? provider.take(key, msgs) : msgs.map(() => down)));
    await seedCampaign(20);
    expect(await round()).toMatchObject({ attempted: 5, failed: 5, remaining: 15, status: "sending" });
    expect((await messageRows()).length).toBe(5);
    await expectStatsToMatch();
    up = true;
    expect(await round()).toMatchObject({ sent: 15, status: "sent" });
    await expectStatsToMatch();
  });

  it.each([1, 20])("waits while the provider refuses the key, for days, and then reaches everybody (batches of %i)", async (batchSize) => {
    const provider = new Provider();
    let keyWorks = false;
    await connect({ idempotency: false, batchSize }, (msgs) =>
      keyWorks ? provider.take(undefined, msgs) : msgs.map(() => badKey),
    );
    await seedCampaign(30);
    const start = Date.now();
    for (let day = 0; day < 4; day++) {
      expect(await round(undefined, start + day * 24 * HOUR)).toMatchObject({ sent: 0, remaining: 30, status: "sending" });
    }
    keyWorks = true;
    expect(await round(undefined, start + 96 * HOUR)).toMatchObject({ sent: 30, status: "sent" });
    expect(new Set(provider.mailbox).size).toBe(30);
    expect(provider.mailbox.length).toBe(30);
    expect(await people()).toEqual({ handed: 30 });
    await expectStatsToMatch();
  });

  it("leaves people alone whose mail was under way when the server stopped", async () => {
    const provider = new Provider();
    await connect({}, (msgs, key) => provider.take(key, msgs));
    await seedCampaign(2);
    await expect(sendCampaignBatch(env, "default", CAMPAIGN, { simulateCrashAfterSend: true })).rejects.toThrow();
    expect(await round()).toMatchObject({ attempted: 0, remaining: 2, status: "sending" });
    await recoverStaleSending(env, { staleMs: 0, nowMs: Date.now() + 10_000 });
    expect(await round()).toMatchObject({ attempted: 0, remaining: 0, status: "sent" });
    expect(provider.requests.length).toBe(2);
    expect(await people()).toEqual({ unknown: 2 });
  });

  it("Resend and Unsent: the key of the batch is sent, and a used key counts as taken", async () => {
    const keys: (string | null)[] = [];
    let reply = { status: 409, body: { name: "invalid_idempotent_request", message: "used" } as object };
    const conn = {
      id: "c", adapter: "resend", settings: {}, secrets: { api_key: "re_test" },
      fetch: async (_url: RequestInfo | URL, init?: RequestInit) => {
        keys.push(new Headers(init?.headers).get("Idempotency-Key"));
        return Response.json(reply.body, { status: reply.status });
      },
    } as unknown as Parameters<NonNullable<Adapter["sendBatch"]>>[0];
    const msgs = [1, 2].map((i) => ({ to: mail(i), from: "a@example.com", subject: "s", html: "h", text: "t", idempotency_key: `k${i}` }));
    expect(await resendAdapter.sendBatch!(conn, msgs, { idempotencyKey: "k1:batch" })).toMatchObject([
      { retryable: false, already_accepted: true },
      { retryable: false, already_accepted: true },
    ]);
    reply = { status: 409, body: { name: "concurrent_idempotent_requests" } };
    expect((await resendAdapter.sendBatch!(conn, msgs.slice(1), { idempotencyKey: "k1:batch" }))[0]).toMatchObject({ retryable: true });
    expect(keys).toEqual(["k1:batch", "k1:batch"]);
    expect(mapUnsentError(409, { code: "idempotency_key_conflict" })).toMatchObject({ retryable: false, already_accepted: true });
  });

  it.each([1, 5])("mails everybody once when the provider hangs so long that recovery runs in the middle (request %i)", async (at) => {
    const provider = new Provider();
    let request = 0;
    let up = false;
    await connect({}, async (msgs, key) => {
      if (up) return provider.take(key, msgs);
      if (++request === at) await recoverStaleSending(env, { nowMs: Date.now() + 6 * 60_000 });
      return msgs.map(() => down);
    });
    await seedCampaign(60);
    expect(await round()).toMatchObject({ attempted: 5, remaining: 60 });
    expect(await people()).toEqual({ queued: 60 });
    await expectStatsToMatch();
    up = true;
    await rounds(3);
    expect(provider.mailbox.length).toBe(60);
    expect(new Set(provider.mailbox).size).toBe(60);
    expect(await people()).toEqual({ handed: 60 });
    await expectStatsToMatch();
  });

  it.each([4, 7, 30])("stops a slow round in time: %i seconds per request", async (seconds) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const provider = new Provider();
    await connect({}, async (msgs, key) => {
      vi.setSystemTime(Date.now() + seconds * 1000);
      expect((await recoverStaleSending(env, { nowMs: Date.now() })).recovered).toEqual([]);
      return provider.take(key, msgs);
    });
    await seedCampaign(60);
    await rounds(16);
    expect(provider.mailbox.length).toBe(60);
    expect(new Set(provider.mailbox).size).toBe(60);
    expect(await people()).toEqual({ handed: 60 });
    await expectStatsToMatch();
  });

  // The round marks people as being mailed before it sends, and writes the results down afterwards.
  const CLAIM = /INSERT INTO messages/;
  const RESULTS = /handed_at = CASE/;
  const lost = () => new Error("D1_ERROR: network connection lost");
  it.each([
    { what: "refuses a claim", batchSize: 1, sql: CLAIM, nth: 2, stored: false },
    { what: "refuses a claim", batchSize: 20, sql: CLAIM, nth: 2, stored: false },
    { what: "stores a claim but reports an error", batchSize: 1, sql: CLAIM, nth: 2, stored: true },
    { what: "stores a claim but reports an error", batchSize: 20, sql: CLAIM, nth: 1, stored: true },
    { what: "fails once after the sending", batchSize: 1, sql: RESULTS, nth: 1, stored: false },
    { what: "fails once after the sending", batchSize: 20, sql: RESULTS, nth: 1, stored: false },
  ])("a database that $what costs nobody the newsletter (batches of $batchSize, number $nth)", async (fault) => {
    const provider = new Provider();
    await connect({ batchSize: fault.batchSize }, (msgs, key) => provider.take(key, msgs));
    await seedCampaign(60);
    let seen = 0;
    const DB = hookedDb(
      async (_sql, batch = "") => {
        if (!fault.stored && fault.sql.test(batch) && ++seen === fault.nth) throw lost();
      },
      async (batch) => {
        if (fault.stored && fault.sql.test(batch) && ++seen === fault.nth) throw lost();
      },
    );
    await sendCampaignBatch({ ...env, DB }, "default", CAMPAIGN).catch((err) => expect(err).toEqual(lost()));
    expect(seen).toBeGreaterThanOrEqual(fault.nth);
    await recoverStaleSending(env, { staleMs: 0, nowMs: Date.now() + 1000 });
    if ((await people()).queued) await rounds(3);
    expect(await people()).toEqual({ handed: 60 });
    expect(provider.mailbox).toHaveLength(60);
    expect(new Set(provider.mailbox).size).toBe(60);
    await expectStatsToMatch();
  });

  it.each([
    { batchSize: 1, other: undefined },
    { batchSize: 1, other: 10 },
    { batchSize: 100, other: undefined },
    { batchSize: 100, other: 10 },
  ])("two rounds at the same moment mail everybody once (batches of $batchSize, the other takes $other)", async ({ batchSize, other }) => {
    const provider = new Provider();
    await connect({ batchSize }, (msgs, key) => provider.take(key, msgs));
    await seedCampaign(40);
    let theirs = 0;
    const { DB } = meanwhile(async () => (theirs = (await round(other)).sent));
    const ours = await sendCampaignBatch({ ...env, DB }, "default", CAMPAIGN);
    if ((await people()).queued) await rounds(3);
    expect(provider.mailbox).toHaveLength(40);
    expect(new Set(provider.mailbox).size).toBe(40);
    expect(theirs).toBe(other ?? 40);
    expect(ours.sent).toBeLessThanOrEqual(40 - theirs);
    expect(await people()).toEqual({ handed: 40 });
    expect(await env.DB.prepare("SELECT sent FROM send_counts WHERE scope = 'conn:conn-retry'").first("sent")).toBe(40);
    await expectStatsToMatch();
  });

  it.each([1, 100])("two rounds at the same moment repeat a mail only once (batches of %i)", async (batchSize) => {
    const provider = new Provider();
    let losing = true;
    await connect({ batchSize }, (msgs, key) => {
      const res = provider.take(key, msgs);
      return losing ? msgs.map(() => down) : res;
    });
    await seedCampaign(4);
    await round();
    losing = false;
    const before = provider.requests.length;
    await sendCampaignBatch({ ...env, ...meanwhile(() => round()) }, "default", CAMPAIGN);
    expect(provider.requests.length - before).toBe(before);
    expect(provider.mailbox).toHaveLength(4);
    expect(await people()).toEqual({ handed: 4 });
    await expectStatsToMatch();
  });

  it("does not repeat part of a batch while another round has one of its people", async () => {
    const provider = new Provider();
    let losing = true;
    await connect({ batchSize: 100 }, (msgs, key) => {
      const res = provider.take(key, msgs);
      return losing ? msgs.map(() => down) : res;
    });
    await seedCampaign(4);
    await round();
    losing = false;
    const setOne = (status: string) =>
      env.DB.prepare("UPDATE messages SET status = ? WHERE to_address = ?").bind(status, mail(1)).run();
    expect(
      await sendCampaignBatch({ ...env, ...meanwhile(() => setOne("sending")) }, "default", CAMPAIGN),
    ).toMatchObject({ attempted: 0, remaining: 4, status: "sending" });
    expect(provider.requests).toHaveLength(1);
    await setOne("failed");
    expect(await round()).toMatchObject({ sent: 4, status: "sent" });
    expect(provider.mailbox).toHaveLength(4);
    expect(await people()).toEqual({ handed: 4 });
  });

  it.each([1, 100])("mails nobody when the newsletter is cancelled while a round begins (batches of %i)", async (batchSize) => {
    const provider = new Provider();
    await connect({ batchSize }, (msgs, key) => provider.take(key, msgs));
    await seedCampaign(4);
    const cancel = () => scope(env, "default").cancelCampaign(CAMPAIGN, new Date().toISOString());
    expect(await sendCampaignBatch({ ...env, ...meanwhile(cancel) }, "default", CAMPAIGN)).toMatchObject({ attempted: 0 });
    expect(provider.mailbox).toEqual([]);
    expect((await scope(env, "default").getCampaign(CAMPAIGN))?.status).toBe("cancelled");
    expect(await people()).toEqual({ skipped: 4 });
    await expectStatsToMatch();
  });

  it.each([
    { batchSize: 1, answer: "fails" },
    { batchSize: 100, answer: "fails" },
    { batchSize: 1, answer: "takes it" },
    { batchSize: 100, answer: "takes it" },
  ])("stays cancelled when that happens during a request that $answer (batches of $batchSize)", async ({ batchSize, answer }) => {
    const provider = new Provider();
    await connect({ batchSize }, async (msgs, key) => {
      await scope(env, "default").cancelCampaign(CAMPAIGN, new Date().toISOString());
      return answer === "fails" ? msgs.map(() => down) : provider.take(key, msgs);
    });
    await seedCampaign(30);
    // Rounds of 2: one request is under way, at most one chunk has begun.
    expect(await round(2)).toMatchObject({ remaining: 0, status: "cancelled" });
    const mailed = provider.mailbox.length;
    expect((await scope(env, "default").getCampaign(CAMPAIGN))?.status).toBe("cancelled");
    expect(await people()).toEqual({ skipped: 30 - mailed, ...(mailed ? { handed: mailed } : {}) });
    await expect(round()).rejects.toThrow("not_sendable");
    expect(provider.mailbox.length).toBe(mailed);
    await expectStatsToMatch();
  });

  it.each([1, 100])("a newsletter cancelled after a lost reply and queued again mails nobody twice (batches of %i)", async (batchSize) => {
    const provider = new Provider();
    let losing = true;
    await connect({ batchSize }, (msgs, key) => {
      const res = provider.take(key, msgs);
      return losing ? msgs.map(() => down) : res;
    });
    await seedCampaign(8);
    await round(4);
    const db = scope(env, "default");
    await db.cancelCampaign(CAMPAIGN, new Date().toISOString());
    losing = false;
    await db.queueCampaignRecipients(CAMPAIGN, "all", null, new Date().toISOString(), null);
    await rounds(5);
    expect(provider.mailbox).toHaveLength(8);
    expect(new Set(provider.mailbox).size).toBe(8);
    expect(await people()).toEqual({ handed: 8 });
    await expectStatsToMatch();
  });

  it("queueing again while an old round is still sending leaves the new state alone", async () => {
    const provider = new Provider();
    const db = scope(env, "default");
    let once = true;
    await connect({}, async (msgs, key) => {
      if (once) {
        once = false;
        await db.cancelCampaign(CAMPAIGN, new Date().toISOString());
        const later = new Date(Date.now() + HOUR).toISOString();
        await db.queueCampaignRecipients(CAMPAIGN, "all", null, new Date().toISOString(), later);
      }
      return provider.take(key, msgs);
    });
    await seedCampaign(8);
    expect(await round(2)).toMatchObject({ sent: 2, status: "queued" });
    expect((await db.getCampaign(CAMPAIGN))?.status).toBe("queued");
    expect(await round(undefined, Date.now() + 2 * HOUR)).toMatchObject({ sent: 6, status: "sent" });
    expect(new Set(provider.mailbox).size).toBe(8);
    expect(provider.mailbox).toHaveLength(8);
    expect(await people()).toEqual({ handed: 8 });
  });

  it("repeats a batch under its own key after its first person was erased, and mails nobody twice", async () => {
    const provider = new Provider();
    let losing = true;
    await connect({ batchSize: 100 }, (msgs, key) => {
      const res = provider.take(key, msgs);
      return losing ? msgs.map(() => down) : res;
    });
    await seedCampaign(20);
    await round();
    losing = false;
    await env.DB.batch(
      ["messages WHERE subscriber_id", "campaign_recipients WHERE subscriber_id", "subscribers WHERE id"].map((what) =>
        env.DB.prepare(`DELETE FROM ${what} = 's-0'`),
      ),
    );
    await rounds(3);
    expect(provider.mailbox).toHaveLength(20);
    expect(new Set(provider.requests.map((r) => r.key)).size).toBe(1);
    expect(await people()).toEqual({ unknown: 19 });
  });

  it("goes on with the batches a Resend round of the last version left, under the keys Resend knows", async () => {
    const provider = new Provider();
    await connect({ batchSize: 100 }, () => [], 300);
    await seedCampaign(250);
    await oldRound(250, new Date(Date.now() - 60_000).toISOString());
    // Resend took the first and the third batch; only the replies got lost.
    const conn = { id: "c", adapter: "fake-retry", settings: {} } as unknown as Parameters<Adapter["send"]>[0];
    const asBefore = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => ({
        to: mail(from + i), from: "a@example.com", subject: "s", html: "h", text: "t", idempotency_key: `k:old-${from + i}`,
      }));
    resendInFrontOf(provider);
    const { getAdapter } = await import("../src/adapters/registry");
    await getAdapter("fake-retry")!.sendBatch!(conn, asBefore(0, 100), {});
    await getAdapter("fake-retry")!.sendBatch!(conn, asBefore(200, 250), {});
    expect(provider.mailbox).toHaveLength(150);
    // The first request of the new version is slowed down, so the batches do not go out in their old order.
    let request = 0;
    resendInFrontOf(provider, () =>
      ++request === 2 ? Response.json({ name: "rate_limit_exceeded", message: "slow" }, { status: 429 }) : undefined,
    );
    await rounds(5);
    expect(provider.mailbox).toHaveLength(250);
    expect(new Set(provider.mailbox).size).toBe(250);
    expect(await people()).toEqual({ handed: 250 });
    await expectStatsToMatch();
  });

  it.each([
    { left: 60, all: 60 },
    { left: 60, all: 200 },
    { left: 300, all: 300 },
    { left: 300, all: 400 },
  ])("repeats batches of the last version that do not fit into a round now: $left of $all people", async ({ left, all }) => {
    const provider = new Provider();
    await connect({ batchSize: 100 }, (msgs, key) => provider.take(key, msgs));
    await seedCampaign(all);
    const start = Date.now();
    await oldRound(left, new Date(start - 60_000).toISOString());
    // The daily cap still holds, whatever the size of the batch.
    await env.DB.prepare("UPDATE connections SET daily_cap = 40").run();
    await round(undefined, start);
    expect(provider.mailbox.length).toBeLessThanOrEqual(40);
    await env.DB.prepare("UPDATE connections SET daily_cap = 100000").run();
    for (let minute = 1; minute <= 60 && (await people()).queued; minute++) await round(undefined, start + minute * 60_000);
    expect(provider.mailbox).toHaveLength(all);
    expect(new Set(provider.mailbox).size).toBe(all);
    expect(await people()).toEqual({ handed: all });
    await expectStatsToMatch();
  });

  it("a big old batch that keeps failing does not hold up the others, and is given up after 23 hours", async () => {
    const provider = new Provider();
    await connect({ batchSize: 100 }, (msgs, key) => (msgs.length > 60 ? msgs.map(() => down) : provider.take(key, msgs)));
    await seedCampaign(400);
    const start = Date.now();
    await oldRound(200, new Date(start - 60_000).toISOString());
    for (let minute = 1; minute <= 5; minute++) await round(undefined, start + minute * 60_000);
    expect(provider.mailbox).toHaveLength(200);
    for (let i = 0; i < 4; i++) await round(undefined, start + 24 * HOUR).catch(() => undefined);
    expect(await people()).toEqual({ handed: 200, failed: 200 });
    expect((await scope(env, "default").getCampaign(CAMPAIGN))?.status).toBe("sent");
    expect(await isSuppressed(env, mail(0))).toBe(false);
  });

  it.each([1, 100])("waits for days while the provider's quota is used up, and then reaches everybody (batches of %i)", async (batchSize) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const provider = new Provider();
    let slots = 40;
    await connect({ batchSize }, (msgs, key) => {
      if (msgs.length > slots) return msgs.map(() => quotaUsedUp);
      slots -= msgs.length;
      return provider.take(key, msgs);
    });
    await seedCampaign(130);
    for (let hour = 0; hour < 60; hour += 4) {
      vi.setSystemTime(start + hour * HOUR);
      expect((await round()).status).toBe("sending");
    }
    provider.forgetKeys();
    slots = 1000;
    for (let i = 0; i < 6 && (await people()).queued; i++) {
      vi.setSystemTime(start + 61 * HOUR + i * 60_000);
      await round();
    }
    expect(provider.mailbox).toHaveLength(130);
    expect(new Set(provider.mailbox).size).toBe(130);
    expect(await people()).toEqual({ handed: 130 });
    await expectStatsToMatch();
  });

  it.each([
    { batchSize: 1, refusal: badKey },
    { batchSize: 100, refusal: badKey },
    { batchSize: 1, refusal: quotaUsedUp },
    { batchSize: 100, refusal: quotaUsedUp },
  ])("a lost reply followed by $refusal.code for longer than keys are kept mails nobody twice (batches of $batchSize)", async ({ batchSize, refusal }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const provider = new Provider();
    let mode: "lose" | "refuse" | "work" = "lose";
    await connect({ batchSize }, (msgs, key) => {
      if (mode === "refuse") return msgs.map(() => refusal);
      const res = provider.take(key, msgs);
      return mode === "lose" ? msgs.map(() => down) : res;
    });
    await seedCampaign(3);
    await round();
    mode = "refuse";
    for (const hour of [1, 10, 22, 25]) {
      vi.setSystemTime(start + hour * HOUR);
      if ((await people()).queued) await round();
    }
    provider.forgetKeys();
    mode = "work";
    if ((await people()).queued) await round();
    expect(provider.mailbox).toHaveLength(3);
    // Nobody knows whether they have it: shown as failed, for the operator to decide.
    expect(await people()).toEqual({ failed: 3 });
    const { error } = (await env.DB.prepare("SELECT error FROM messages").first<{ error: string }>())!;
    expect(error).toBe(`unreachable: no reply; last try: ${refusal.code}: ${refusal.message}`);
    await expectStatsToMatch();
  });

  it.each([1, 100])("a lost reply followed by a refusal is still repeated as the same mail (batches of %i)", async (batchSize) => {
    const provider = new Provider();
    let answer: SendResult | null = down;
    await connect({ batchSize }, (msgs, key) => {
      if (answer === quotaUsedUp) return msgs.map(() => quotaUsedUp);
      const res = provider.take(key, msgs);
      return answer ? msgs.map(() => answer!) : res;
    });
    await seedCampaign(3);
    for (answer of [down, quotaUsedUp, quotaUsedUp, down, quotaUsedUp, null]) await round();
    expect(provider.mailbox).toHaveLength(3);
    expect(new Set(provider.requests.map((r) => r.key)).size).toBe(batchSize === 1 ? 3 : 1);
    expect(await people()).toEqual({ handed: 3 });
    await expectStatsToMatch();
  });

  it("the time for repeats runs from the first try that may have arrived, not from a refused one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const provider = new Provider();
    let answer: SendResult | null = quotaUsedUp;
    await connect({ batchSize: 100 }, (msgs, key) => {
      if (answer === quotaUsedUp) return msgs.map(() => quotaUsedUp);
      const res = provider.take(key, msgs);
      return answer ? msgs.map(() => answer!) : res;
    });
    await seedCampaign(3);
    await round();
    vi.setSystemTime(start + 30 * HOUR);
    answer = down;
    await round();
    vi.setSystemTime(start + 40 * HOUR);
    answer = null;
    expect(await round()).toMatchObject({ sent: 3, status: "sent" });
    expect(provider.mailbox).toHaveLength(3);
    await expectStatsToMatch();
  });

  it("splits a refused batch when the pace is lower now", async () => {
    const provider = new Provider();
    let refusing = true;
    await connect({ batchSize: 100 }, (msgs, key) => (refusing ? msgs.map(() => badKey) : provider.take(key, msgs)));
    await seedCampaign(60);
    await round();
    refusing = false;
    await env.DB.prepare("UPDATE connections SET max_per_minute = 10").run();
    for (let i = 0; i < 6; i++) expect((await round()).sent).toBe(10);
    expect(provider.mailbox).toHaveLength(60);
    expect(new Set(provider.mailbox).size).toBe(60);
    expect(await people()).toEqual({ handed: 60 });
  });

  // One bad address is enough for a provider to refuse a whole batch, and its answer does not say which.
  const badAddress = (name: string) =>
    name === "Resend"
      ? Response.json({ name: "validation_error", message: "Invalid `to` field." }, { status: 422 })
      : Response.json({ ErrorCode: 300, Message: "Invalid 'To' address: 'x'." }, { status: 422 });
  const inFrontOf = { Resend: resendInFrontOf, Postmark: postmarkInFrontOf };
  const suppressed = async () =>
    (await env.DB.prepare("SELECT email FROM suppressions ORDER BY email").all<{ email: string }>()).results.map((r) => r.email);

  it.each(["Resend", "Postmark"] as const)("one bad address in a batch costs only that address the mail: %s", async (name) => {
    const provider = new Provider();
    await connect({ batchSize: 100 }, () => []);
    inFrontOf[name](provider, (to) => (to.includes(mail(7)) ? badAddress(name) : undefined));
    await seedCampaign(50);
    await rounds(8);
    expect([...provider.mailbox].sort()).toEqual(
      Array.from({ length: 50 }, (_, i) => mail(i)).filter((address) => address !== mail(7)).sort(),
    );
    expect(await people()).toEqual({ handed: 49, failed: 1 });
    expect(await suppressed()).toEqual([mail(7)]);
    expect((await scope(env, "default").getCampaign(CAMPAIGN))?.status).toBe("sent");
    await expectStatsToMatch();
  });

  it.each(["Resend", "Postmark"] as const)("a provider that refuses everybody blocks nobody, and the newsletter ends: %s", async (name) => {
    const provider = new Provider();
    await connect({ batchSize: 100 }, () => [], 200);
    let asked: number[] = [];
    inFrontOf[name](provider, (to) => {
      asked.push(to.length);
      return Response.json({ name: "validation_error", message: "Invalid `from` field.", ErrorCode: 300, Message: "Invalid 'From' address." }, { status: 422 });
    });
    await seedCampaign(60);
    let last = "";
    for (let i = 0; i < 8 && last !== "sent"; i++) {
      asked = [];
      last = (await round()).status;
      // Cloudflare's free plan allows a run 50 requests, those to the database aside.
      expect(asked.filter((n) => n === 1).length).toBeLessThanOrEqual(25);
    }
    expect(last).toBe("sent");
    expect(await people()).toEqual({ failed: 60 });
    expect(await suppressed()).toEqual([]);
    expect(provider.mailbox).toEqual([]);
    await expectStatsToMatch();
  });

  it("a batch refused after a lost reply is not split, and nobody in it is blocked", async () => {
    const provider = new Provider();
    let mode: "lose" | "refuse" = "lose";
    await connect({ batchSize: 100 }, () => []);
    resendInFrontOf(provider, (to) => {
      if (mode === "refuse") return badAddress("Resend");
      provider.take(undefined, to.map((address) => ({ to: address }) as OutgoingMessage));
      return new Response("", { status: 502 });
    });
    await seedCampaign(20);
    await round();
    mode = "refuse";
    await rounds(4);
    expect(provider.mailbox).toHaveLength(20);
    expect(await people()).toEqual({ failed: 20 });
    expect(await suppressed()).toEqual([]);
    await expectStatsToMatch();
  });

  it("people of a refused batch stay on their own while the quota is used up, and a lost reply is repeated under its key", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const provider = new Provider();
    let mode: "work" | "quota" | "lose" = "work";
    await connect({ batchSize: 100 }, (msgs, key) => {
      if (mode === "quota") return msgs.map(() => quotaUsedUp);
      if (msgs.some((m) => m.to === mail(3))) {
        return msgs.map(() => ({ ok: false, code: "validation_error", retryable: false, permanent_recipient_failure: true, whole_request: true }));
      }
      const res = provider.take(key, msgs);
      return mode === "lose" ? msgs.map(() => down) : res;
    });
    await seedCampaign(10);
    await round();
    mode = "quota";
    for (let hour = 1; hour < 60; hour += 10) {
      vi.setSystemTime(start + hour * HOUR);
      await round();
    }
    mode = "lose";
    vi.setSystemTime(start + 61 * HOUR);
    await round();
    mode = "work";
    for (let i = 0; i < 4 && (await people()).queued; i++) {
      vi.setSystemTime(start + 62 * HOUR + i * 60_000);
      await round();
    }
    expect(provider.requests.every((r) => r.to.length === 1)).toBe(true);
    expect(provider.mailbox).toHaveLength(9);
    expect(new Set(provider.mailbox).size).toBe(9);
    expect(await people()).toEqual({ handed: 9, failed: 1 });
    expect(await suppressed()).toEqual([mail(3)]);
    await expectStatsToMatch();
  });

  it("mailing one by one after a refused batch keeps to the time of a round and to the daily cap", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T06:00:00Z"));
    const provider = new Provider();
    await connect({ batchSize: 100 }, () => []);
    resendInFrontOf(provider, (to) => {
      vi.setSystemTime(Date.now() + 20_000);
      return to.includes(mail(0)) ? badAddress("Resend") : undefined;
    });
    await seedCampaign(20);
    expect(await round()).toMatchObject({ attempted: 20, sent: 0, remaining: 20, status: "sending" });
    // 20 of these are kept for urgent mail, so 12 are left for the newsletter.
    await setInstanceDefault(env, "daily_cap", "32");
    const perRound: number[] = [];
    for (let i = 0; i < 6; i++) {
      const before = provider.mailbox.length;
      const began = Date.now();
      await round();
      perRound.push(provider.mailbox.length - before);
      expect(Date.now() - began).toBeLessThan(150_000);
    }
    expect(perRound[0]).toBeGreaterThan(3);
    expect(provider.mailbox).toHaveLength(12);
    vi.setSystemTime(new Date("2026-12-21T06:00:00Z"));
    for (let i = 0; i < 6 && (await people()).queued; i++) await round();
    expect(provider.mailbox).toHaveLength(19);
    expect(new Set(provider.mailbox).size).toBe(19);
    expect(await people()).toEqual({ handed: 19, failed: 1 });
    await expectStatsToMatch();
  });

  it.each(["452 4.2.2 mailbox full", "421 4.7.0 try again later"])("SMTP: a mailbox that answers %s for days holds up nobody else, and cancelling ends the newsletter", async (reply) => {
    const mailbox: string[] = [];
    const asked: number[] = [];
    await smtpInFrontOf(mailbox, (to) => {
      vi.setSystemTime(Date.now() + 100);
      if (to !== mail(5)) return undefined;
      asked.push(Date.now());
      return reply;
    });
    await seedCampaign(30);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    const until = async (hours: number, from = 0) => {
      for (let minutes = from * 60; minutes < hours * 60; minutes += 5) {
        vi.setSystemTime(start + minutes * 60_000);
        await round(undefined, Date.now());
      }
    };
    await until(1);
    expect(mailbox).toHaveLength(29);
    expect(new Set(mailbox).size).toBe(29);
    await until(72, 1);
    expect(await people()).toEqual({ handed: 29, queued: 1 });
    expect(mailbox).toHaveLength(29);
    // About every half hour, for three days.
    const pauses = asked.slice(1).map((at, i) => (at - asked[i]!) / 60_000);
    expect(Math.min(...pauses)).toBeGreaterThanOrEqual(29);
    expect(Math.max(...pauses)).toBeLessThanOrEqual(36);
    expect(asked.length).toBeGreaterThan(100);

    // Meanwhile another newsletter to the same people and single mails go out over the same connection.
    const at = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, queued_at, created_at, updated_at)
         VALUES ('default', 'second', 'updates', 'More', '', 'Hello', 'all', 'queued', 29, ?1, ?1, ?1)`,
      ).bind(at),
      env.DB.prepare(
        `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status)
         SELECT 'default', 'second', id, 'queued' FROM subscribers WHERE email <> ?`,
      ).bind(mail(5)),
    ]);
    mailbox.length = 0;
    await sendCampaignBatch(env, "default", "second", { nowMs: Date.now() });
    expect((await scope(env, "default").getCampaign("second"))?.status).toBe("sent");
    expect(new Set(mailbox).size).toBe(29);
    const single = await sendImmediateMessage(env, {
      projectId: "default", categoryId: "updates", subscriberId: "s-7", to: mail(7), subject: "Hi", html: "<p>Hi</p>", text: "Hi",
    });
    expect(single).toMatchObject({ ok: true, status: "handed" });
    expect(mailbox).toHaveLength(30);

    // What the dashboard shows: one mail is missing, whose it is, and why.
    const db = scope(env, "default");
    expect(await db.getCampaign(CAMPAIGN)).toMatchObject({ status: "sending", total: 30, sent_count: 29, failed_count: 0 });
    const { rows } = await listDashboardMessages(env, {
      projectId: "default", state: "failed", limit: 50, fromIso: new Date(start).toISOString(), toIso: new Date(start + 80 * HOUR).toISOString(),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ to_address: mail(5), campaign_id: CAMPAIGN });
    expect(rows[0]!.error).toContain("recipient_busy");
    expect(rows[0]!.error).toContain(reply.slice(4));

    expect(await db.cancelCampaign(CAMPAIGN, new Date().toISOString())).toBe(1);
    const tries = asked.length;
    vi.setSystemTime(start + 73 * HOUR);
    await expect(round(undefined, Date.now())).rejects.toThrow("not_sendable");
    expect(asked).toHaveLength(tries);
    expect((await db.getCampaign(CAMPAIGN))?.status).toBe("cancelled");
    expect(await people()).toEqual({ handed: 29, skipped: 1 });
    expect(await isSuppressed(env, mail(5), "default")).toBeFalsy();
    await expectStatsToMatch();
  }, 60_000);

  it.each([10, 29, 31])("SMTP: 200 mails a day, used up, renewed %i minutes after the start: 350 people get one mail each", async (renewed) => {
    const mailbox: string[] = [];
    const start = Date.now();
    const DAY = 24 * HOUR;
    let day = 0;
    let today = 200;
    await smtpInFrontOf(mailbox, () => {
      vi.setSystemTime(Date.now() + 50);
      const now = Math.floor((Date.now() - start - renewed * 60_000) / DAY) + 1;
      if (now > day) [day, today] = [now, 0];
      return today++ < 200 ? undefined : "452 4.5.3 daily quota exceeded";
    });
    await seedCampaign(350);
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let minutes = 0; minutes < 4 * 1440 && (await people()).queued; minutes += 5) {
      vi.setSystemTime(start + minutes * 60_000);
      await round(undefined, Date.now());
    }
    expect(await people()).toEqual({ handed: 350 });
    expect(mailbox).toHaveLength(350);
    expect(new Set(mailbox).size).toBe(350);
    await expectStatsToMatch();
  }, 60_000);

  it("SMTP: many mailboxes that stay full hold up nobody else, and each is tried again", async () => {
    const mailbox: string[] = [];
    const tries = new Map<string, number>();
    let full = true;
    // Three of four: more than a round reads.
    await smtpInFrontOf(mailbox, (to) => {
      vi.setSystemTime(Date.now() + 50);
      if (!full || Number(/\d+/.exec(to)![0]) % 4 === 3) return undefined;
      tries.set(to, (tries.get(to) ?? 0) + 1);
      return "452 4.2.2 mailbox full";
    });
    await seedCampaign(160);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    const until = async (hours: number, from: number) => {
      for (let minutes = from * 60; minutes < hours * 60 && (await people()).queued; minutes += 5) {
        vi.setSystemTime(start + minutes * 60_000);
        await round(undefined, Date.now());
      }
    };
    await until(26, 0);
    expect(await people()).toEqual({ handed: 40, queued: 120 });
    expect(tries.size).toBe(120);
    expect(Math.min(...tries.values())).toBeGreaterThan(5);
    full = false;
    await until(40, 26);
    expect(await people()).toEqual({ handed: 160 });
    expect(new Set(mailbox).size).toBe(mailbox.length);
    await expectStatsToMatch();
  }, 60_000);

  it.each([
    { what: "a server that takes nobody for 24 hours", people: 90, taken: (_now: number, hours: number) => hours >= 24 },
    { what: "20 mails a day", people: 50, taken: (today: number) => today < 20 },
    { what: "30 mails a day, used up in the middle of a request", people: 90, taken: (today: number) => today < 30 },
  ])("SMTP: everybody gets the newsletter in the end from $what", async ({ people: n, taken }) => {
    const mailbox: string[] = [];
    const start = Date.now();
    let day = 0;
    let today = 0;
    await smtpInFrontOf(mailbox, () => {
      vi.setSystemTime(Date.now() + 100);
      const hours = (Date.now() - start) / HOUR;
      if (Math.floor(hours / 24) !== day) [day, today] = [Math.floor(hours / 24), 0];
      if (!taken(today, hours)) return "452 4.5.3 too many recipients";
      today++;
      return undefined;
    });
    await seedCampaign(n);
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let minutes = 0; minutes < 6 * 24 * 60 && ((await people()).queued ?? 0) > 0; minutes += minutes % 1440 < 30 ? 2 : 47) {
      vi.setSystemTime(start + minutes * 60_000);
      await round(undefined, Date.now());
    }
    expect(await people()).toEqual({ handed: n });
    expect(mailbox).toHaveLength(n);
    expect(new Set(mailbox).size).toBe(n);
    await expectStatsToMatch();
  }, 60_000);

  it.each([
    { what: "one mail after the refusal", places: 1, every: 24 * 60, people: 20 },
    { what: "a mail every 30 minutes under a rolling quota", places: 60, every: 30, people: 40 },
  ])("SMTP: single mails that get the free places of a quota cost nobody the newsletter: $what", async ({ places, every, people: n }) => {
    const mailbox: string[] = [];
    const minute = 60_000;
    const start = Date.now();
    // Used up when the newsletter starts; every place is free again after 24 hours.
    let taken = Array.from({ length: places }, (_, i) => start + (20 + i * every) * minute - 24 * HOUR);
    const take = () => {
      taken = taken.filter((at) => at > Date.now() - 24 * HOUR);
      return taken.length < places && Boolean(taken.push(Date.now()));
    };
    let newsletterMayTake = false;
    await smtpInFrontOf(mailbox, () => {
      vi.setSystemTime(Date.now() + 50);
      return newsletterMayTake && take() ? undefined : "452 4.5.3 daily quota exceeded";
    });
    await seedCampaign(n);
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let minutes = 0; minutes < 26 * 60; minutes += 10) {
      vi.setSystemTime(start + minutes * minute);
      if (minutes % every === 20 && take()) {
        const at = new Date().toISOString();
        await env.DB.prepare(
          `INSERT INTO messages (id, project_id, category_id, sender_id, connection_id, idempotency_key, status, attempts, to_address,
             to_domain, subject, created_at, handed_at, updated_at)
           VALUES (?1, 'default', 'updates', 'default', 'conn-retry', ?1, 'handed', 1, 'other@example.com', 'example.com', 'x', ?2, ?2, ?2)`,
        ).bind(`single-${minutes}`, at).run();
      }
      await round(undefined, Date.now());
      expect(await people()).toEqual({ queued: n });
    }
    newsletterMayTake = true;
    taken = [];
    places = n;
    for (let minutes = 26 * 60; minutes < 30 * 60 && (await people()).queued; minutes += 10) {
      vi.setSystemTime(start + minutes * minute);
      await round(undefined, Date.now());
    }
    expect(await people()).toEqual({ handed: n });
    expect(new Set(mailbox).size).toBe(mailbox.length);
  }, 60_000);

  it("SMTP: a server that hangs up at one busy mailbox costs no other busy person a try", async () => {
    const mailbox: string[] = [];
    const start = Date.now();
    await smtpInFrontOf(mailbox, (to) => {
      vi.setSystemTime(Date.now() + 100);
      if (to === mail(3)) return "421 4.7.0 try again later";
      return to === mail(7) && Date.now() < start + HOUR ? "452 4.2.2 mailbox full" : undefined;
    });
    await seedCampaign(10);
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const minutes of [0, 10, 20, 10 * 60, 24 * 60]) {
      vi.setSystemTime(start + minutes * 60_000);
      await round(undefined, Date.now());
    }
    expect(await people()).toEqual({ handed: 9, queued: 1 });
    expect(mailbox).toContain(mail(7));
    expect(new Set(mailbox).size).toBe(mailbox.length);
    await expectStatsToMatch();
  });

  it("SMTP: people behind a server that takes nobody for hours all wait", async () => {
    const mailbox: string[] = [];
    let limited = true;
    await smtpInFrontOf(mailbox, () => (limited ? "421 4.7.0 too much mail" : undefined));
    await seedCampaign(30);
    const start = Date.now();
    for (let hour = 0; hour < 10; hour++) await round(undefined, start + hour * HOUR);
    limited = false;
    for (let i = 0; i < 4; i++) if ((await round(undefined, start + 11 * HOUR)).status !== "sending") break;
    expect(new Set(mailbox).size).toBe(30);
    expect(mailbox).toHaveLength(30);
    expect(await people()).toEqual({ handed: 30 });
  });

  it("a result saved a second time changes nothing for somebody whom another round has by then", async () => {
    const provider = new Provider();
    let requests = 0;
    await connect({ idempotency: false }, (msgs) => (++requests === 1 ? [quotaUsedUp] : provider.take(undefined, msgs)));
    await seedCampaign(1);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const slow = { ...env, DB: hookedDb(async (_sql, batch = "") => { if (RESULTS.test(batch)) await held; }) };
    let other: Promise<unknown> | undefined;
    const DB = hookedDb(
      async () => {},
      async (batch) => {
        if (other || !RESULTS.test(batch)) return;
        other = sendCampaignBatch(slow, "default", CAMPAIGN);
        await vi.waitFor(() => expect(provider.mailbox).toHaveLength(1));
        throw lost();
      },
    );
    await sendCampaignBatch({ ...env, DB }, "default", CAMPAIGN);
    await round();
    release();
    await other;
    expect(provider.mailbox).toEqual([mail(0)]);
    expect(await people()).toEqual({ handed: 1 });
    await expectStatsToMatch();
  });

  it("a round whose claim failed leaves people alone whom another round has, even after stale recovery", async () => {
    const provider = new Provider();
    let requests = 0;
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await connect({ idempotency: false }, async (msgs) => {
      if (++requests === 1) return [quotaUsedUp];
      const taken = provider.take(undefined, msgs);
      if (requests === 2) await held;
      return taken;
    });
    await seedCampaign(1);
    await round();
    let other: Promise<unknown> | undefined;
    const DB = hookedDb(async (_sql, batch = "") => {
      if (other || !/attempts = attempts \+ 1/.test(batch)) return;
      other = round();
      await vi.waitFor(() => expect(provider.mailbox).toHaveLength(1));
      await recoverStaleSending(env, { staleMs: 0, nowMs: Date.now() + 1000 });
      throw new Error("D1 failed");
    });
    await expect(sendCampaignBatch({ ...env, DB }, "default", CAMPAIGN)).rejects.toThrow("D1 failed");
    answer();
    await other;
    await rounds(3).catch(() => undefined);
    expect(provider.mailbox).toEqual([mail(0)]);
    expect(await people()).toEqual({ handed: 1 });
    await expectStatsToMatch();
  });

  /** Refuses the first request. The second is taken, and its answer waits for `answer`. */
  async function slowSecondAnswer(first: () => void = () => {}) {
    const provider = new Provider();
    let requests = 0;
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await connect({ idempotency: false }, async (msgs) => {
      if (++requests === 1) {
        first();
        return [quotaUsedUp];
      }
      const taken = provider.take(undefined, msgs);
      if (requests === 2) await held;
      return taken;
    });
    await seedCampaign(1);
    return { provider, answer };
  }

  it("two rounds claim somebody in the same millisecond and the claim of one fails: one mail", async () => {
    const { provider, answer } = await slowSecondAnswer();
    await round();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 1000);
    let other: Promise<unknown> | undefined;
    const DB = hookedDb(async (_sql, batch = "") => {
      if (other || !/attempts = attempts \+ 1/.test(batch)) return;
      other = round();
      // Not vi.waitFor: it moves the faked clock on.
      while (!provider.mailbox.length) await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error("D1 failed");
    });
    await expect(sendCampaignBatch({ ...env, DB }, "default", CAMPAIGN)).rejects.toThrow("D1 failed");
    answer();
    await other;
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await round().catch(() => undefined);
    expect(provider.mailbox).toEqual([mail(0)]);
    expect(await people()).toEqual({ handed: 1 });
    await expectStatsToMatch();
  });

  it("stale recovery leaves a message alone that was claimed anew since it looked: one mail", async () => {
    const start = Date.now();
    const { provider, answer } = await slowSecondAnswer(() => vi.setSystemTime(start + 6 * 60_000));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    let looked!: () => void;
    let goOn!: () => void;
    const hasLooked = new Promise<void>((resolve) => (looked = resolve));
    const claimedAnew = new Promise<void>((resolve) => (goOn = resolve));
    const slow = { ...env, DB: hookedDb(async (_sql, batch) => { if (batch) { looked(); await claimedAnew; } }) };
    let recovery: Promise<unknown> | undefined;
    let other: Promise<unknown> | undefined;
    const DB = hookedDb(
      async (_sql, batch = "") => {
        if (recovery || !RESULTS.test(batch)) return;
        recovery = recoverStaleSending(slow, { nowMs: Date.now() });
        await hasLooked;
      },
      async (batch) => {
        if (other || !RESULTS.test(batch)) return;
        vi.setSystemTime(Date.now() + 20);
        other = round();
        await vi.waitFor(() => expect(provider.mailbox).toHaveLength(1));
        goOn();
        await recovery;
        expect((await messageRows())[0]!.status).toBe("sending");
        throw lost();
      },
    );
    await sendCampaignBatch({ ...env, DB }, "default", CAMPAIGN);
    answer();
    await other;
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await round().catch(() => undefined);
    expect(provider.mailbox).toEqual([mail(0)]);
    expect(await people()).toEqual({ handed: 1 });
    await expectStatsToMatch();
  });

  it.each(["unknown", "failed"])("a mail that went out is written down although it was called %s meanwhile", async (status) => {
    const provider = new Provider();
    await connect({ idempotency: false }, async (msgs) => {
      await env.DB.batch([
        env.DB.prepare("UPDATE messages SET status = ?, error = 'another'").bind(status),
        env.DB.prepare("UPDATE message_stats SET status = ? WHERE status = 'sending'").bind(status),
        env.DB.prepare("UPDATE campaign_recipients SET status = ?").bind(status),
      ]);
      return provider.take(undefined, msgs);
    });
    await seedCampaign(1);
    await round();
    expect(await people()).toEqual({ handed: 1 });
    expect(await env.DB.prepare("SELECT status, error, remote_id IS NOT NULL AS known FROM messages").first())
      .toEqual({ status: "handed", error: null, known: 1 });
    expect(await env.DB.prepare("SELECT sent FROM send_counts WHERE scope = '*'").first()).toEqual({ sent: 1 });
    await expectStatsToMatch();
  });

  it.each(["delivered", "bounced", "failed"] as const)("a result saved a second time leaves a mail alone that %s since", async (type) => {
    const provider = new Provider();
    await connect({}, (msgs, key) => provider.take(key, msgs));
    await seedCampaign(1);
    const recipientStatus = type === "delivered" ? "sent" : "failed";
    let saves = 0;
    const DB = hookedDb(
      async () => {},
      async (batch) => {
        if (!RESULTS.test(batch) || ++saves > 1) return;
        const message = (await env.DB.prepare("SELECT * FROM messages").first()) as unknown as MessageRow;
        await recordEventAndApplyMessageUpdate(env, {
          connectionId: "conn-retry", projectId: "default", message, eventId: `e-${type}`, type, bounceKind: null,
          detail: null, at: new Date().toISOString(), nextMessageStatus: type, campaignRecipientStatus: recipientStatus,
        });
        throw lost();
      },
    );
    await sendCampaignBatch({ ...env, DB }, "default", CAMPAIGN);
    expect(saves).toBe(2);
    expect((await messageRows())[0]!.status).toBe(type);
    expect(await people()).toEqual({ [recipientStatus]: 1 });
    expect(await env.DB.prepare("SELECT sent FROM send_counts WHERE scope = '*'").first()).toEqual({ sent: 1 });
    await expectStatsToMatch();
  });

  it("a result saved a second time counts once for the daily limits", async () => {
    const provider = new Provider();
    await connect({}, (msgs, key) => provider.take(key, msgs));
    await seedCampaign(3);
    let saves = 0;
    const DB = hookedDb(
      async () => {},
      async (batch) => {
        if (RESULTS.test(batch) && ++saves === 1) throw lost();
      },
    );
    await sendCampaignBatch({ ...env, DB }, "default", CAMPAIGN);
    expect(saves).toBe(2);
    const { results } = await env.DB.prepare("SELECT scope, sent FROM send_counts ORDER BY scope").all();
    expect(results).toEqual(["*", "conn:conn-retry", "default", "default:updates"].map((scope) => ({ scope, sent: 3 })));
    expect(await people()).toEqual({ handed: 3 });
  });

  it("the batches of an old round are told apart by project", async () => {
    await connect({ batchSize: 100 }, () => [], 300);
    await seedCampaign(3);
    await oldRound(3, new Date(Date.now() - 60_000).toISOString());
    // Another project with the same newsletter id, connection and time. Its rows come first.
    await env.DB.prepare(
      `INSERT INTO messages (rowid, id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
         idempotency_key, status, error, attempts, to_address, to_domain, subject, created_at, updated_at)
       SELECT -rowid, 'other-' || id, 'other', category_id, campaign_id, subscriber_id, sender_id, connection_id,
         'other-' || idempotency_key, status, error, attempts, to_address, to_domain, subject, created_at, updated_at
       FROM messages`,
    ).run();
    const provider = new Provider();
    resendInFrontOf(provider);
    await round();
    expect(provider.requests[0]!.key).toBe(await batchKeyFromMessageKeys(["k:old-0", "k:old-1", "k:old-2"]));
    const other = await env.DB.prepare("SELECT idempotency_key FROM messages WHERE project_id = 'other'").all();
    expect(JSON.stringify(other.results)).not.toContain("#");
  });

  it("recovery leaves somebody alone who has a newer message", async () => {
    const provider = new Provider();
    await connect({}, (msgs, key) => provider.take(key, msgs));
    await seedCampaign(1);
    await expect(sendCampaignBatch(env, "default", CAMPAIGN, { simulateCrashAfterSend: true })).rejects.toThrow();
    await env.DB.prepare("UPDATE campaign_recipients SET message_id = 'newer', status = 'handed'").run();
    await recoverStaleSending(env, { staleMs: 0, nowMs: Date.now() + 10_000 });
    expect(await people()).toEqual({ handed: 1 });
    await expectStatsToMatch();
  });

  it.each([
    { what: "its own end fails", again: false, status: "sent" },
    { what: "it is cancelled and queued again meanwhile", again: true, status: "sent" },
    { what: "its own end fails and its save is repeated", again: false, status: "sent", repeat: true },
    { what: "it is cancelled meanwhile", again: false, status: "cancelled" },
    { what: "it is a draft again", again: false, status: "draft" },
  ])("a newsletter that ended during a request of 6 minutes goes on if somebody still waits: $what", async ({ again, status, repeat }) => {
    const db = scope(env, "default");
    const start = Date.now();
    let requests = 0;
    let during: string | undefined;
    await connect({ idempotency: false, batchSize: 20 }, async (msgs) => {
      if (++requests > 1) return msgs.map((m) => ({ ok: true, remote_id: `r-${m.to}` }));
      vi.setSystemTime(start + 6 * 60_000);
      await recoverStaleSending(env, { nowMs: Date.now() });
      if (again) {
        await db.cancelCampaign(CAMPAIGN, new Date().toISOString());
        await db.queueCampaignRecipients(CAMPAIGN, "all", null, new Date().toISOString(), null);
      }
      await round(undefined, Date.now());
      during = (await db.getCampaign(CAMPAIGN))?.status;
      if (status !== "sent") await env.DB.prepare("UPDATE campaigns SET status = ? WHERE project_id = 'default'").bind(status).run();
      return msgs.map(() => quotaUsedUp);
    });
    await seedCampaign(3);
    // Another project with the same newsletter id stays as it is.
    await env.DB.batch([
      "INSERT OR IGNORE INTO projects (id, name, config, created_at, updated_at) VALUES ('other', 'Other', '{}', '', '')",
      "INSERT OR IGNORE INTO categories (project_id, id, type, label) VALUES ('other', 'updates', 'topic', 'Updates')",
      `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, sent_at, created_at, updated_at)
       VALUES ('other', '${CAMPAIGN}', 'updates', 'News', '', '', 'all', 'sent', 3, 'then', '', '')`,
      `INSERT INTO subscribers (project_id, id, email, status, channel, signup_build_channel, source, consent_method,
         consent_source, confirmed_at, consent_at, created_at, updated_at)
       SELECT 'other', id, email, status, channel, signup_build_channel, source, consent_method,
         consent_source, confirmed_at, consent_at, created_at, updated_at FROM subscribers`,
      "INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status) SELECT 'other', campaign_id, subscriber_id, 'queued' FROM campaign_recipients",
    ].map((sql) => env.DB.prepare(sql)));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    let saves = 0;
    const DB = hookedDb(
      async (_sql, batch = "") => {
        if (saves && !again && /sent_count = c.sent/.test(batch)) throw lost();
      },
      async (batch) => {
        if (RESULTS.test(batch) && ++saves === 1 && repeat) throw lost();
      },
    );
    await sendCampaignBatch({ ...env, DB }, "default", CAMPAIGN).catch((err) => expect(err).toEqual(lost()));
    expect(during).toBe("sent");
    expect(await db.getCampaign(CAMPAIGN)).toMatchObject(
      status === "sent" ? { status: "sending", sent_at: null } : { status },
    );
    expect(await env.DB.prepare("SELECT status, sent_at FROM campaigns WHERE project_id = 'other'").first())
      .toEqual({ status: "sent", sent_at: "then" });
    if (status !== "sent") return;
    vi.setSystemTime(start + 12 * 60_000);
    expect(await round(undefined, Date.now())).toMatchObject({ sent: 3, status: "sent" });
    expect(await people()).toEqual({ handed: 3 });
    await expectStatsToMatch();
  });

  it.each(["no answer", "no end of the answer", "no answer over a service binding"])("a provider request ends after 30 seconds: %s", async (how) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let asked = 0;
    const hang = (async () => {
      asked++;
      if (how === "no end of the answer") return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("{")) }));
      return new Promise<Response>(() => {});
    }) as unknown as typeof fetch;
    const msg = { to: mail(1), from: "a@example.com", subject: "s", html: "h", text: "t", idempotency_key: "k1" };
    type Conn = Parameters<Adapter["send"]>[0];
    let result: SendResult | undefined;
    const sending = how === "no answer over a service binding"
      ? unsentAdapter.send({ id: "c", adapter: "unsent", settings: { from: "a@example.com" }, secrets: { shared_secret: "x".repeat(40), api_key: "x".repeat(40) }, binding: { fetch: hang } } as unknown as Conn, msg)
      : resendAdapter.send({ id: "c", adapter: "resend", settings: {}, secrets: { api_key: "re_test" }, fetch: hang } as unknown as Conn, msg);
    void sending.then((res) => (result = res));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(asked).toBe(1);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(result).toMatchObject({ ok: false, code: "unreachable", retryable: true });
  });
});
