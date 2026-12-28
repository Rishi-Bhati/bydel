import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { firstRunCode } from "./helpers";
import { env } from "cloudflare:test";
import worker from "../src/index";
import { ADMIN_HEADER } from "../src/http";
import {
  clearTestAdapters,
  getAdapter,
  listAdapters,
  registerTestAdapter,
} from "../src/adapters/registry";
import {
  WebhookSignatureError,
  type Adapter,
  type Capabilities,
  type Connection,
  type DeliveryEvent,
  type OutgoingMessage,
  type SendResult,
  type StatusUpdate,
} from "../src/adapters/types";
import { SNS_CONFIRM_PREFIX } from "../src/adapters/ses";
import {
  getConnection,
  getMessageById,
  isSuppressed,
  scope,
  setInstanceDefault,
} from "../src/data";
import {
  createValidatedConnection,
  decryptSecrets,
  encryptSecrets,
  handleConnectionWebhook,
  loadRuntimeConnection,
  pollPendingStatuses,
  recoverStaleSending,
  resolveConnectionRow,
  sendCampaignBatch,
  sendImmediateMessage,
  testSavedConnection,
} from "../src/delivery";
import { queueCampaign } from "../src/campaigns";
import { orderCampaignsRoundRobin, planCampaignVisits, runCron } from "../src/cron";
import { DEFAULT_PROJECT_CONFIG } from "../src/config";
import { seedClashProjects, setupTestDb } from "./helpers";

const BASE_CAPS: Capabilities = {
  replyTo: true,
  customHeaders: true,
  idempotency: true,
  statusLookup: false,
  webhooks: true,
  bounces: true,
  priority: true,
  queueDepth: false,
  batchSize: 1,
  maxMessageBytes: 10 * 1024 * 1024,
};

function makeFakeAdapter(opts: {
  kind: string;
  capabilities?: Partial<Capabilities>;
  onSend?: (conn: Connection, msg: OutgoingMessage) => Promise<SendResult> | SendResult;
  onSendBatch?: (conn: Connection, msgs: OutgoingMessage[]) => Promise<SendResult[]> | SendResult[];
  onStatus?: (conn: Connection, remoteIds: string[]) => Promise<StatusUpdate[]> | StatusUpdate[];
  onQueueDepth?: (conn: Connection) => Promise<number> | number;
  onParseWebhook?: (conn: Connection, req: Request) => Promise<DeliveryEvent[]> | DeliveryEvent[];
  onTestConnection?: (conn: Connection) => Promise<{ ok: boolean; code: string; message: string }>;
}): Adapter {
  const caps: Capabilities = { ...BASE_CAPS, ...(opts.capabilities ?? {}) };
  let seq = 0;
  const adapter: Adapter = {
    kind: opts.kind,
    label: `Fake (${opts.kind})`,
    capabilities: caps,
    settingsSchema: [
      { key: "endpoint", label: "Endpoint", type: "text" },
      { key: "api_key", label: "API Key", type: "password", secret: true },
    ],
    validate: () => [],
    testConnection: async (conn) =>
      opts.onTestConnection ? opts.onTestConnection(conn) : { ok: true, code: "ok", message: "ok" },
    checkSender: async () => ({ ok: true, code: "ok", message: "ok" }),
    send: async (conn, msg) =>
      opts.onSend ? opts.onSend(conn, msg) : { ok: true, remote_id: `${opts.kind}-rem-${++seq}` },
  };
  if (caps.batchSize > 1 || opts.onSendBatch) {
    adapter.sendBatch = async (conn, msgs) =>
      opts.onSendBatch
        ? opts.onSendBatch(conn, msgs)
        : msgs.map(() => ({ ok: true, remote_id: `${opts.kind}-batch-${++seq}` }));
  }
  if (caps.statusLookup || opts.onStatus) {
    adapter.status = async (conn, ids) => (opts.onStatus ? opts.onStatus(conn, ids) : []);
  }
  if (caps.queueDepth || opts.onQueueDepth) {
    adapter.queueDepth = async (conn) => (opts.onQueueDepth ? opts.onQueueDepth(conn) : 0);
  }
  if (caps.webhooks || opts.onParseWebhook) {
    adapter.parseWebhook = async (conn, req) => (opts.onParseWebhook ? opts.onParseWebhook(conn, req) : []);
  }
  return adapter;
}

async function assertRollupMatchesMessages(): Promise<void> {
  const { results: actualRows } = await env.DB.prepare(
    `SELECT project_id, category_id, connection_id, status, COUNT(*) AS n
     FROM messages
     GROUP BY project_id, category_id, connection_id, status
     ORDER BY project_id, category_id, connection_id, status`,
  ).all<{ project_id: string; category_id: string; connection_id: string; status: string; n: number }>();

  const { results: rollupRows } = await env.DB.prepare(
    `SELECT project_id, category_id, connection_id, status, SUM(count) AS n
     FROM message_stats
     GROUP BY project_id, category_id, connection_id, status
     HAVING SUM(count) != 0
     ORDER BY project_id, category_id, connection_id, status`,
  ).all<{ project_id: string; category_id: string; connection_id: string; status: string; n: number }>();

  expect(rollupRows).toEqual(actualRows);
}

async function resetDeliveryTables(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM delivery_events"),
    env.DB.prepare("DELETE FROM message_latency"),
    env.DB.prepare("DELETE FROM message_stats"),
    env.DB.prepare("DELETE FROM messages"),
    env.DB.prepare("DELETE FROM suppressions"),
    env.DB.prepare("DELETE FROM send_counts"),
    env.DB.prepare("DELETE FROM mail_outbox"),
    env.DB.prepare("DELETE FROM connections WHERE id != 'outbox-default'"),
    env.DB.prepare("UPDATE connections SET is_default = 1, max_per_minute = 60, daily_cap = 90 WHERE id = 'outbox-default'"),
    env.DB.prepare("INSERT OR REPLACE INTO instance_defaults (key, value) VALUES ('default_connection_id', 'outbox-default')"),
    env.DB.prepare("INSERT OR REPLACE INTO instance_defaults (key, value) VALUES ('daily_cap', '90')"),
    env.DB.prepare("INSERT OR REPLACE INTO instance_defaults (key, value) VALUES ('immediate_reserve', '20')"),
  ]);
}

describe("H3 delivery core", () => {
  beforeEach(async () => {
    await setupTestDb();
    await resetDeliveryTables();
  });

  afterEach(() => {
    clearTestAdapters();
  });

  it("registers adapters in 7.4 order and provides a pure outbox adapter", () => {
    const kinds = listAdapters().map((a) => a.kind);
    expect(kinds).toEqual(["outbox", "unsent", "resend", "postmark", "ses", "smtp", "sendgrid", "mailgun"]);

    const outbox = getAdapter("outbox")!;
    expect(outbox.capabilities.replyTo).toBe(true);
    expect(outbox.capabilities.customHeaders).toBe(true);
    expect(outbox.capabilities.idempotency).toBe(true);
    expect(outbox.capabilities.webhooks).toBe(false);
    expect(outbox.capabilities.statusLookup).toBe(false);
  });

  it("encrypts connection secrets at rest, resolves 7.8 hierarchy, and never exposes secrets via API", async () => {
    const secretVal = "re_super_secret_token_987654321";
    const webhookSec = "whsec_c2VjcmV0X2tleV8xMjM0NTY3ODkw";

    // Roundtrip encryption check
    const enc = await encryptSecrets(env, { api_key: secretVal });
    expect(enc).toMatch(/^v1:/);
    expect(enc).not.toContain(secretVal);
    const dec = await decryptSecrets(env, enc);
    expect(dec.api_key).toBe(secretVal);

    // Log in as admin (default password 'bydel' -> change password first)
    const loginRes = await worker.fetch(
      new Request("https://example.com/api/newsletter/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: await firstRunCode() }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(loginRes.status).toBe(200);
    const initialCookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;

    const chgRes = await worker.fetch(
      new Request("https://example.com/api/newsletter/admin/password", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: initialCookie,
          [ADMIN_HEADER]: "1",
        },
        body: JSON.stringify({ current_password: await firstRunCode(), new_password: "test-admin-password-123!" }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(chgRes.status).toBe(200);
    const cookie = chgRes.headers.get("set-cookie")!.split(";")[0]!;

    // Create connection via admin API
    const createRes = await worker.fetch(
      new Request("https://example.com/api/newsletter/admin/connections", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          [ADMIN_HEADER]: "1",
        },
        body: JSON.stringify({
          id: "resend-prod",
          adapter: "resend",
          label: "Resend Prod",
          settings: {},
          secrets: { api_key: secretVal },
          webhook_secret: webhookSec,
          max_per_minute: 120,
        }),
      }),
      env,
      {} as ExecutionContext,
    );
    expect(createRes.status).toBe(201);
    const createText = await createRes.text();
    expect(createText).not.toContain(secretVal);
    expect(createText).not.toContain(webhookSec);
    expect(createText).not.toContain("secrets_enc");
    expect(createText).not.toContain("webhook_secret_enc");

    // Verify stored ciphertext in DB does not contain plaintext
    const rawRow = await getConnection(env, "resend-prod");
    expect(rawRow?.secrets_enc).toMatch(/^v1:/);
    expect(rawRow?.secrets_enc).not.toContain(secretVal);

    // GET list & GET by id must never contain secrets
    for (const url of [
      "https://example.com/api/newsletter/admin/connections",
      "https://example.com/api/newsletter/admin/connections/resend-prod",
    ]) {
      const res = await worker.fetch(new Request(url, { headers: { cookie } }), env, {} as ExecutionContext);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).not.toContain(secretVal);
      expect(body).not.toContain(webhookSec);
      expect(body).not.toContain("secrets_enc");
      expect(body).not.toContain("webhook_secret_enc");
    }

    // 7.8 resolution: instance default -> project default -> sender
    const r1 = await resolveConnectionRow(env, {});
    expect(r1.id).toBe("outbox-default");
    const r2 = await resolveConnectionRow(env, { projectConnectionId: "resend-prod" });
    expect(r2.id).toBe("resend-prod");
    const r3 = await resolveConnectionRow(env, {
      projectConnectionId: "resend-prod",
      senderConnectionId: "outbox-default",
    });
    expect(r3.id).toBe("outbox-default");

    // testConnection updates status
    const check = await testSavedConnection(env, "outbox-default");
    expect(check.ok).toBe(true);
  });

  it("enforces every capability combination in 7.3 and rule 11.4.2 refusal", async () => {
    const fixture = await seedClashProjects();
    const seenMsgs: OutgoingMessage[] = [];
    let batchCalls = 0;
    let queueDepthValue = 100;

    // 1. Adapter missing customHeaders, replyTo, priority -> refuses topic/important, allows system/transactional, drops reply_to
    registerTestAdapter(
      makeFakeAdapter({
        kind: "fake-minimal",
        capabilities: {
          customHeaders: false,
          replyTo: false,
          priority: false,
          idempotency: false,
          statusLookup: false,
          webhooks: false,
          bounces: false,
          queueDepth: false,
          batchSize: 1,
        },
        onSend: (_conn, msg) => {
          seenMsgs.push(msg);
          return { ok: true, remote_id: `min-${seenMsgs.length}` };
        },
      }),
    );

    const minConn = await createValidatedConnection(env, {
      id: "conn-minimal",
      adapter: "fake-minimal",
      label: "Minimal",
    });
    expect(minConn.ok).toBe(true);

    // Rule 11.4.2: topic category refused
    const topicRes = await sendImmediateMessage(env, {
      projectId: fixture.projectA,
      categoryId: fixture.sharedCategoryId, // 'updates' (type: topic)
      to: "reader@example.com",
      subject: "Newsletter",
      html: "<p>hi</p>",
      text: "hi",
      connectionId: "conn-minimal",
    });
    expect(topicRes.ok).toBe(false);
    expect(topicRes.code).toBe("missing_capability_custom_headers");

    // Rule 11.4.2: important category refused too
    const dbA = scope(env, fixture.projectA);
    await dbA.createCategory({ id: "security", type: "important", label: "Security", senderId: fixture.sharedSenderId });
    const impRes = await sendImmediateMessage(env, {
      projectId: fixture.projectA,
      categoryId: "security",
      to: "reader@example.com",
      subject: "Security notice",
      html: "<p>alert</p>",
      text: "alert",
      connectionId: "conn-minimal",
    });
    expect(impRes.ok).toBe(false);
    expect(impRes.code).toBe("missing_capability_custom_headers");

    // System mail IS allowed on minimal adapter, and reply_to / priority are omitted
    await dbA.createCategory({ id: "confirm", type: "system", label: "Confirm", priority: "immediate", senderId: fixture.sharedSenderId });
    const sysRes = await sendImmediateMessage(env, {
      projectId: fixture.projectA,
      categoryId: "confirm",
      to: "reader@example.com",
      subject: "Confirm",
      html: "<p>confirm</p>",
      text: "confirm",
      replyTo: "reply@example.com",
      connectionId: "conn-minimal",
    });
    expect(sysRes.ok).toBe(true);
    expect(sysRes.status).toBe("handed");
    expect(seenMsgs[0]!.reply_to).toBeUndefined();
    expect(seenMsgs[0]!.priority).toBeUndefined();

    // 2. Adapter with batchSize > 1, queueDepth, statusLookup (no webhooks)
    registerTestAdapter(
      makeFakeAdapter({
        kind: "fake-batch-poll",
        capabilities: {
          batchSize: 10,
          queueDepth: true,
          statusLookup: true,
          webhooks: false,
          customHeaders: true,
          replyTo: true,
        },
        onQueueDepth: () => queueDepthValue,
        onSendBatch: (_conn, msgs) => {
          batchCalls += 1;
          return msgs.map((m, idx) => ({ ok: true, remote_id: `bp-${batchCalls}-${idx}` }));
        },
        onStatus: (_conn, ids) => ids.map((id) => ({ remote_id: id, state: "delivered", at: new Date().toISOString() })),
      }),
    );

    await createValidatedConnection(env, {
      id: "conn-bp",
      adapter: "fake-batch-poll",
      label: "Batch Poll",
      queueHighWater: 50,
      isDefault: true,
    });

    await queueCampaign(env, fixture.sharedCampaignId, fixture.projectA);

    // Queue depth >= high water -> deferred
    const deferred = await sendCampaignBatch(env, fixture.projectA, fixture.sharedCampaignId);
    expect(deferred.deferredByQueueDepth).toBe(true);
    expect(deferred.attempted).toBe(0);

    // Lower queue depth -> sends via sendBatch
    queueDepthValue = 10;
    const sent = await sendCampaignBatch(env, fixture.projectA, fixture.sharedCampaignId);
    expect(sent.sent).toBe(1);
    expect(batchCalls).toBe(1);

    // Polling updates handed -> delivered
    const pollRes = await pollPendingStatuses(env);
    expect(pollRes.polled).toBe(1);
    expect(pollRes.updated).toBe(1);

    await assertRollupMatchesMessages();
  });

  it("sends a campaign to everyone after the provider was down for several rounds", async () => {
    const fixture = await seedClashProjects();
    const dbA = scope(env, fixture.projectA);
    const at = "2026-12-10T10:00:00.000Z";
    for (let i = 0; i < 3; i++) {
      await dbA.createSubscriber({
        id: `sub-outage-${i}`,
        email: `outage-${i}@example.com`,
        name: null,
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        confirmedAt: at,
        consentAt: at,
        at,
      });
    }

    let down = true;
    const delivered: string[] = [];
    registerTestAdapter(
      makeFakeAdapter({
        kind: "fake-outage",
        onSend: (_conn, msg) => {
          if (down) return { ok: false, code: "service_down", message: "503", retryable: true };
          delivered.push(msg.to);
          return { ok: true, remote_id: `up-${delivered.length}` };
        },
      }),
    );
    await createValidatedConnection(env, { id: "conn-outage", adapter: "fake-outage", label: "Outage", isDefault: true });

    const { total } = await queueCampaign(env, fixture.sharedCampaignId, fixture.projectA);
    expect(total).toBeGreaterThanOrEqual(3);
    for (let round = 0; round < 4; round++) {
      const out = await sendCampaignBatch(env, fixture.projectA, fixture.sharedCampaignId);
      expect(out).toMatchObject({ sent: 0, skipped: 0, failed: total, status: "sending" });
    }
    expect(await isSuppressed(env, "outage-0@example.com")).toBe(false);

    down = false;
    const out = await sendCampaignBatch(env, fixture.projectA, fixture.sharedCampaignId);
    expect(out).toMatchObject({ sent: total, skipped: 0, status: "sent" });
    expect(new Set(delivered).size).toBe(total);
    expect((await dbA.getCampaign(fixture.sharedCampaignId))!).toMatchObject({ sent_count: total, failed_count: 0 });
    await assertRollupMatchesMessages();
  });

  it("enforces the 7.6 crash guard (sending -> unknown; system resent once, campaign left alone)", async () => {
    const fixture = await seedClashProjects();
    const dbA = scope(env, fixture.projectA);
    await dbA.createCategory({ id: "confirm", type: "system", label: "Confirm", priority: "immediate", senderId: fixture.sharedSenderId });

    let sendCount = 0;
    registerTestAdapter(
      makeFakeAdapter({
        kind: "fake-no-idem",
        capabilities: { idempotency: false },
        onSend: () => {
          sendCount += 1;
          return { ok: true, remote_id: `noidem-${sendCount}` };
        },
      }),
    );
    await createValidatedConnection(env, {
      id: "conn-noidem",
      adapter: "fake-no-idem",
      label: "No Idem",
      isDefault: true,
    });

    // 1. System mail crashes after adapter.send() before DB write
    const sysKey = `bydel:test:${fixture.projectA}:confirm:sys-crash-1`;
    await expect(
      sendImmediateMessage(
        env,
        {
          projectId: fixture.projectA,
          categoryId: "confirm",
          to: "user@example.com",
          subject: "Confirm",
          html: "<p>confirm</p>",
          text: "confirm",
          idempotencyKey: sysKey,
          messageId: "sys-crash-1",
        },
        { simulateCrashAfterSend: true },
      ),
    ).rejects.toThrow("simulated_crash_after_send");

    expect(sendCount).toBe(1);
    expect((await getMessageById(env, "sys-crash-1"))?.status).toBe("sending");

    // Recover stale sending -> unknown
    const rec1 = await recoverStaleSending(env, { staleMs: 0, nowMs: Date.now() + 10_000 });
    expect(rec1.recovered.map((m) => m.id)).toContain("sys-crash-1");
    expect((await getMessageById(env, "sys-crash-1"))?.status).toBe("unknown");

    // System mail in unknown is resent ONCE (attempts 1 -> 2)
    const retrySys = await sendImmediateMessage(env, {
      projectId: fixture.projectA,
      categoryId: "confirm",
      to: "user@example.com",
      subject: "Confirm",
      html: "<p>confirm</p>",
      text: "confirm",
      idempotencyKey: sysKey,
      messageId: "sys-crash-1",
    });
    expect(retrySys.ok).toBe(true);
    expect(sendCount).toBe(2);
    expect((await getMessageById(env, "sys-crash-1"))?.status).toBe("handed");
    expect((await getMessageById(env, "sys-crash-1"))?.attempts).toBe(2);

    // 2. Campaign mail crashes after send -> becomes unknown and is left alone (never resent)
    await queueCampaign(env, fixture.sharedCampaignId, fixture.projectA);
    await expect(
      sendCampaignBatch(env, fixture.projectA, fixture.sharedCampaignId, { simulateCrashAfterSend: true }),
    ).rejects.toThrow("simulated_crash_after_send");
    expect(sendCount).toBe(3);

    const rec2 = await recoverStaleSending(env, { staleMs: 0, nowMs: Date.now() + 10_000 });
    expect(rec2.recovered.length).toBe(1);
    const campMsg = rec2.recovered[0]!;
    expect((await getMessageById(env, campMsg.id))?.status).toBe("unknown");

    // Subsequent cron run does NOT resend the unknown campaign recipient
    await runCron(env);
    expect(sendCount).toBe(3);

    await assertRollupMatchesMessages();
  });

  it("enforces idempotency keys (rule 5.9) and prevents duplicate sends", async () => {
    let calls = 0;
    let lastKey = "";
    registerTestAdapter(
      makeFakeAdapter({
        kind: "fake-idem",
        capabilities: { idempotency: true },
        onSend: (_conn, msg) => {
          calls += 1;
          lastKey = msg.idempotency_key;
          return { ok: true, remote_id: `idem-${calls}` };
        },
      }),
    );
    await createValidatedConnection(env, { id: "conn-idem", adapter: "fake-idem", label: "Idem", isDefault: true });

    const first = await sendImmediateMessage(env, {
      projectId: "default",
      categoryId: "confirm",
      to: "alice@example.com",
      subject: "Confirm",
      html: "<p>hi</p>",
      text: "hi",
      messageId: "msg-idem-1",
    });
    expect(first.ok).toBe(true);
    expect(lastKey).toMatch(/^bydel:[^:]+:default:confirm:msg-idem-1$/);
    expect(calls).toBe(1);

    // Repeat with the exact same idempotency key -> idempotent hit, zero extra adapter calls
    const second = await sendImmediateMessage(env, {
      projectId: "default",
      categoryId: "confirm",
      to: "alice@example.com",
      subject: "Confirm",
      html: "<p>hi</p>",
      text: "hi",
      idempotencyKey: lastKey,
    });
    expect(second.ok).toBe(true);
    expect(second.idempotentHit).toBe(true);
    expect(calls).toBe(1);

    await assertRollupMatchesMessages();
  });

  it("enforces caps & immediate reserve: a big campaign never delays a confirm in another project", async () => {
    const fixture = await seedClashProjects();
    const dbA = scope(env, fixture.projectA);
    const dbB = scope(env, fixture.projectB);
    await dbB.createCategory({ id: "confirm", type: "system", label: "Confirm", priority: "immediate", senderId: fixture.sharedSenderId });

    // Seed 15 subscribers in Project A
    const at = "2026-12-10T10:00:00.000Z";
    for (let i = 0; i < 15; i++) {
      await dbA.createSubscriber({
        id: `sub-a-${i}`,
        email: `a-${i}@example.com`,
        name: `User ${i}`,
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        confirmedAt: at,
        consentAt: at,
        at,
      });
    }

    // Instance daily_cap = 10, immediate_reserve = 4 -> campaigns can only send 6!
    await setInstanceDefault(env, "daily_cap", "10");
    await setInstanceDefault(env, "immediate_reserve", "4");

    await queueCampaign(env, fixture.sharedCampaignId, fixture.projectA);
    const batch = await sendCampaignBatch(env, fixture.projectA, fixture.sharedCampaignId);
    expect(batch.sent).toBe(6);
    expect(batch.remaining).toBe(10); // 16 total (15 + shared) - 6 sent = 10 left
    expect(batch.cappedByDailyLimit).toBe(true);

    // Second campaign attempt is blocked by immediate_reserve
    const batch2 = await sendCampaignBatch(env, fixture.projectA, fixture.sharedCampaignId);
    expect(batch2.sent).toBe(0);
    expect(batch2.cappedByDailyLimit).toBe(true);

    // Project B's immediate confirmation sends right away using the reserved slice!
    for (let i = 0; i < 4; i++) {
      const confirm = await sendImmediateMessage(env, {
        projectId: fixture.projectB,
        categoryId: "confirm",
        to: `new-${i}@example.com`,
        subject: "Confirm",
        html: "<p>confirm</p>",
        text: "confirm",
      });
      expect(confirm.ok).toBe(true);
      expect(confirm.status).toBe("outbox");
    }

    // 5th confirm hits the total daily_cap (6 + 4 = 10)
    const fifth = await sendImmediateMessage(env, {
      projectId: fixture.projectB,
      categoryId: "confirm",
      to: "new-5@example.com",
      subject: "Confirm",
      html: "<p>confirm</p>",
      text: "confirm",
    });
    expect(fifth.ok).toBe(false);
    expect(fifth.code).toBe("daily_limit_reached");

    // Round-robin & normal-before-bulk ordering check
    const ordered = orderCampaignsRoundRobin([
      { project_id: "p1", id: "b1", category_id: "promo", priority: "bulk", queued_at: "2026-12-10T01:00:00Z" },
      { project_id: "p1", id: "n1", category_id: "news", priority: "normal", queued_at: "2026-12-10T02:00:00Z" },
      { project_id: "p1", id: "n2", category_id: "news", priority: "normal", queued_at: "2026-12-10T03:00:00Z" },
      { project_id: "p2", id: "n3", category_id: "news", priority: "normal", queued_at: "2026-12-10T04:00:00Z" },
    ]);
    expect(ordered.map((x) => x.id)).toEqual(["n1", "n3", "n2", "b1"]);

    await assertRollupMatchesMessages();
  });

  it("handles webhooks: 401 on bad signature, dedup, bounces, complaints, unsubscribed, SES SNS confirm, and 3-failure suppression", async () => {
    const fixture = await seedClashProjects();
    let confirmedSnsUrl = "";

    let hookSeq = 0;
    registerTestAdapter(
      makeFakeAdapter({
        kind: "fake-hook",
        capabilities: { webhooks: true, bounces: true },
        onSend: (_conn, msg) => ({ ok: true, remote_id: `rem-${++hookSeq}-${msg.to}` }),
        onParseWebhook: async (_conn, req) => {
          if (req.headers.get("x-sig") !== "valid") {
            throw new WebhookSignatureError("bad sig");
          }
          return (await req.json()) as DeliveryEvent[];
        },
      }),
    );

    await createValidatedConnection(env, {
      id: "conn-hook",
      adapter: "fake-hook",
      label: "Hook",
      isDefault: true,
    });

    // 1. Bad signature -> 401 via HTTP route
    const badRes = await worker.fetch(
      new Request("https://example.com/api/webhooks/conn-hook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-sig": "wrong" },
        body: "[]",
      }),
      env,
      {} as ExecutionContext,
    );
    expect(badRes.status).toBe(401);

    // 2. Send a message in Project A to shared@example.com
    const sendA = await sendImmediateMessage(env, {
      projectId: fixture.projectA,
      categoryId: fixture.sharedCategoryId,
      to: fixture.sharedEmail,
      subject: "Hello A",
      html: "<p>A</p>",
      text: "A",
      subscriberId: fixture.sharedSubscriberId,
    });
    expect(sendA.ok).toBe(true);

    // 3. Provider-side unsubscribe (`complained` + `detail: "unsubscribed"`):
    //    unsubscribes Project A ONLY, no global suppression, not counted as complaint
    const unsubHook = await handleConnectionWebhook(
      env,
      "conn-hook",
      new Request("https://example.com/api/webhooks/conn-hook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-sig": "valid" },
        body: JSON.stringify([
          {
            type: "complained",
            detail: "unsubscribed",
            remote_id: sendA.remoteId,
            email: fixture.sharedEmail,
            at: "2026-12-14T04:00:00.000Z",
            event_id: "ev-unsub-1",
          },
        ]),
      }),
    );
    expect(unsubHook.ok).toBe(true);
    expect(await isSuppressed(env, fixture.sharedEmail)).toBe(false);
    expect((await scope(env, fixture.projectA).subscriberByEmail(fixture.sharedEmail))?.status).toBe("unsubscribed");
    expect((await scope(env, fixture.projectB).subscriberByEmail(fixture.sharedEmail))?.status).toBe("subscribed");
    expect((await getMessageById(env, sendA.messageId!))?.status).toBe("handed"); // NOT complained!

    // 4. Event de-duplication (same event_id twice)
    const deliverPayload = JSON.stringify([
      {
        type: "delivered",
        remote_id: sendA.remoteId,
        email: fixture.sharedEmail,
        at: "2026-12-14T04:01:00.000Z",
        event_id: "ev-deliv-1",
      },
    ]);
    const d1 = await handleConnectionWebhook(
      env,
      "conn-hook",
      new Request("https://example.com/api/webhooks/conn-hook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-sig": "valid" },
        body: deliverPayload,
      }),
    );
    expect(d1.processed).toBe(1);
    expect(d1.duplicates).toBe(0);

    const d2 = await handleConnectionWebhook(
      env,
      "conn-hook",
      new Request("https://example.com/api/webhooks/conn-hook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-sig": "valid" },
        body: deliverPayload,
      }),
    );
    expect(d2.processed).toBe(0);
    expect(d2.duplicates).toBe(1);

    // 5. Hard bounce suppresses globally & marks project subscriber
    const sendBounce = await sendImmediateMessage(env, {
      projectId: fixture.projectB,
      categoryId: fixture.sharedCategoryId,
      to: fixture.sharedEmail,
      subject: "Hello B",
      html: "<p>B</p>",
      text: "B",
    });
    expect(sendBounce.ok).toBe(true);
    await handleConnectionWebhook(
      env,
      "conn-hook",
      new Request("https://example.com/api/webhooks/conn-hook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-sig": "valid" },
        body: JSON.stringify([
          {
            type: "bounced",
            bounce_kind: "hard",
            remote_id: sendBounce.remoteId,
            email: fixture.sharedEmail,
            at: "2026-12-14T04:02:00.000Z",
            event_id: "ev-bounce-1",
          },
        ]),
      }),
    );
    expect(await isSuppressed(env, fixture.sharedEmail)).toBe(true);
    expect((await scope(env, fixture.projectB).subscriberByEmail(fixture.sharedEmail))?.status).toBe("bounced");

    // 6. Complaint suppresses globally
    await handleConnectionWebhook(
      env,
      "conn-hook",
      new Request("https://example.com/api/webhooks/conn-hook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-sig": "valid" },
        body: JSON.stringify([
          {
            type: "complained",
            detail: "abuse",
            email: "complainer@example.com",
            at: "2026-12-14T04:03:00.000Z",
            event_id: "ev-comp-1",
          },
        ]),
      }),
    );
    expect(await isSuppressed(env, "complainer@example.com")).toBe(true);

    // 7. SES SNS SubscriptionConfirmation -> confirmed via fetch, never applied to a message
    const snsRes = await handleConnectionWebhook(
      env,
      "conn-hook",
      new Request("https://example.com/api/webhooks/conn-hook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-sig": "valid" },
        body: JSON.stringify([
          {
            type: "deferred",
            at: "2026-12-14T04:04:00.000Z",
            event_id: "sns-sub-1",
            detail: `${SNS_CONFIRM_PREFIX}https://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc`,
          },
        ]),
      }),
      {
        fetch: async (input) => {
          confirmedSnsUrl = String(input);
          return new Response("ok", { status: 200 });
        },
      },
    );
    expect(snsRes.ok).toBe(true);
    expect(snsRes.snsConfirmed).toBe(true);
    expect(confirmedSnsUrl).toContain("ConfirmSubscription");

    // 8. A provider that takes no mail (outage, wrong key) says nothing about the address
    registerTestAdapter(
      makeFakeAdapter({
        kind: "fake-fail",
        onSend: () => ({ ok: false, code: "temp_error", message: "failed", retryable: true }),
      }),
    );
    await createValidatedConnection(env, { id: "conn-fail", adapter: "fake-fail", label: "Fail" });

    const flaky = "flaky@example.com";
    // Topic mail only goes to someone who can unsubscribe from it (11.4.2).
    for (const pid of [fixture.projectA, fixture.projectB]) {
      await scope(env, pid).createSubscriber({
        id: "sub-flaky",
        email: flaky,
        name: null,
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        at: new Date().toISOString(),
      });
    }
    for (const pid of [fixture.projectA, fixture.projectB, fixture.projectA]) {
      const r = await sendImmediateMessage(env, {
        projectId: pid,
        categoryId: fixture.sharedCategoryId,
        to: flaky,
        subject: "Attempt",
        html: "<p>x</p>",
        text: "x",
        connectionId: "conn-fail",
      });
      expect(r.ok).toBe(false);
    }
    expect(await isSuppressed(env, flaky)).toBe(false);

    // Three messages in a row, across ANY project, that the provider took and then failed suppress the address
    for (const [i, pid] of [fixture.projectA, fixture.projectB, fixture.projectA].entries()) {
      expect(await isSuppressed(env, flaky)).toBe(false);
      const r = await sendImmediateMessage(env, {
        projectId: pid,
        categoryId: fixture.sharedCategoryId,
        to: flaky,
        subject: "Accepted",
        html: "<p>x</p>",
        text: "x",
        connectionId: "conn-hook",
      });
      expect(r.ok).toBe(true);
      await handleConnectionWebhook(
        env,
        "conn-hook",
        new Request("https://example.com/api/webhooks/conn-hook", {
          method: "POST",
          headers: { "content-type": "application/json", "x-sig": "valid" },
          body: JSON.stringify([
            { type: "failed", remote_id: r.remoteId, email: flaky, at: `2026-12-14T05:0${i}:00.000Z`, event_id: `ev-fail-${i}` },
          ]),
        }),
      );
    }
    expect(await isSuppressed(env, flaky)).toBe(true);

    // 4th attempt is blocked as suppressed before reaching adapter
    const fourth = await sendImmediateMessage(env, {
      projectId: fixture.projectB,
      categoryId: fixture.sharedCategoryId,
      to: flaky,
      subject: "Attempt 4",
      html: "<p>x</p>",
      text: "x",
      connectionId: "conn-fail",
    });
    expect(fourth.ok).toBe(false);
    expect(fourth.suppressed).toBe(true);

    await assertRollupMatchesMessages();
  });

  it("populates conn.binding in loadRuntimeConnection from env according to settings.binding_name", async () => {
    await createValidatedConnection(env, {
      id: "conn-binding",
      adapter: "outbox",
      label: "Binding test",
      settings: { binding_name: "UNSENT" },
    });
    const row = await getConnection(env, "conn-binding");
    expect(row).not.toBeNull();

    const fakeBinding = {
      fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    };
    const envWithBinding = { ...env, UNSENT: fakeBinding };

    const withBinding = await loadRuntimeConnection(envWithBinding, row!);
    expect(withBinding.binding).toBe(fakeBinding);

    // Missing binding on env leaves conn.binding undefined
    const withoutBinding = await loadRuntimeConnection(env, row!);
    expect(withoutBinding.binding).toBeUndefined();

    // Reserved/non-service bindings (DB, ASSETS) are never exposed as conn.binding
    await createValidatedConnection(env, {
      id: "conn-reserved-binding",
      adapter: "outbox",
      label: "Reserved binding test",
      settings: { binding_name: "ASSETS" },
    });
    const reservedRow = await getConnection(env, "conn-reserved-binding");
    const reservedConn = await loadRuntimeConnection(env, reservedRow!);
    expect(reservedConn.binding).toBeUndefined();
  });

  it("excludes skipped recipients from campaign sent_count (BUG-13)", async () => {
    const fixture = await seedClashProjects();
    const dbA = scope(env, fixture.projectA);
    const nowIso = new Date().toISOString();

    // Add a second subscribed recipient, then unsubscribe them after queueing.
    const skippedId = "44444444-4444-4444-8444-444444444444";
    await dbA.createSubscriber({
      id: skippedId,
      email: "unsub-before-send@example.com",
      name: "Skipped",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: nowIso,
      at: nowIso,
    });

    const campId = "camp-bug13-skip";
    await dbA.createCampaign({
      id: campId,
      categoryId: fixture.sharedCategoryId,
      subject: "Bug 13 test",
      preview: "Preview",
      bodyMd: "Hello world",
      audience: "all",
      platform: null,
      at: nowIso,
    });

    const total = await dbA.queueCampaignRecipients(campId, "all", null, nowIso);
    expect(total).toBe(2);

    // Unsubscribe one queued recipient before the batch runs so they are skipped.
    await dbA.unsubscribeSubscriber(skippedId, nowIso);

    const outcome = await sendCampaignBatch(env, fixture.projectA, campId);
    expect(outcome.status).toBe("sent");
    expect(outcome.sent).toBe(1);
    expect(outcome.skipped).toBe(1);
    expect(outcome.failed).toBe(0);
    expect(outcome.remaining).toBe(0);

    const camp = (await dbA.getCampaign(campId))!;
    expect(camp.status).toBe("sent");
    expect(camp.sent_count).toBe(1);
    expect(camp.failed_count).toBe(0);

    const outbox = await dbA.listOutbox(20);
    expect(outbox).toHaveLength(1);

    const breakdown = await dbA.getCampaignBreakdown(campId);
    const byStatus = Object.fromEntries(breakdown.map((b) => [b.status, b.n]));
    expect(byStatus.sent).toBe(1);
    expect(byStatus.skipped).toBe(1);
  });

  // T15
  it("planCampaignVisits orders waiting first (8), oldest fresh (4), priority round-robin, and remaining waiting without duplicates", () => {
    const nowIso = "2026-12-16T12:00:00.000Z";
    const oldVisit = "2026-12-16T10:00:00.000Z";
    const recentVisit = "2026-12-16T11:50:00.000Z";
    const mk = (
      id: string,
      project_id: string,
      priority: "immediate" | "normal" | "bulk",
      due: "fresh" | "waiting",
      updated_at: string,
      queued_at: string,
    ) => ({ id, project_id, category_id: "updates", priority, due, updated_at, queued_at });

    const due = [
      // 10 waiting campaigns (supplied out of order to verify sorting by updated_at)
      ...Array.from({ length: 10 }, (_, i) =>
        mk(`w-${String(i).padStart(2, "0")}`, "p1", "normal", "waiting", `2026-12-16T09:${String(59 - i).padStart(2, "0")}:00.000Z`, oldVisit),
      ),
      // 5 old bulk fresh campaigns (> 30 min unvisited)
      ...Array.from({ length: 5 }, (_, i) =>
        mk(`old-bulk-${i}`, "p1", "bulk", "fresh", `2026-12-16T08:${String(10 + i).padStart(2, "0")}:00.000Z`, `2026-12-16T08:${String(10 + i).padStart(2, "0")}:00.000Z`),
      ),
      // Recent normal campaigns across two projects (round-robin) + one bulk
      mk("p1-n2", "p1", "normal", "fresh", recentVisit, "2026-12-16T11:02:00.000Z"),
      mk("p1-n1", "p1", "normal", "fresh", recentVisit, "2026-12-16T11:01:00.000Z"),
      mk("p2-n1", "p2", "normal", "fresh", recentVisit, "2026-12-16T11:00:00.000Z"),
      mk("p2-b1", "p2", "bulk", "fresh", recentVisit, "2026-12-16T11:05:00.000Z"),
    ];

    const visit = (passOver: string[] = []) => {
      const places = { early: 8, oldest: 4 };
      const plan: { item: { id: string }; early: boolean }[] = [];
      for (const { item, turn } of planCampaignVisits(due, nowIso, places)) {
        plan.push({ item, early: turn === "early" });
        if (turn && !passOver.includes(item.id)) places[turn] -= 1;
      }
      return plan;
    };
    // Whoever is passed over at no cost leaves the place to the next one and comes again later.
    const other = visit(["w-09", "w-08", "old-bulk-0"]).map((p) => `${p.item.id}${p.early ? "!" : ""}`);
    expect(other.slice(0, 10)).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1, 0].map((n) => `w-0${n}!`));
    expect(other.slice(10, 15)).toEqual([0, 1, 2, 3, 4].map((n) => `old-bulk-${n}`));
    expect(other.slice(15)).toEqual(["p2-n1", "p1-n1", "p1-n2", "old-bulk-0", "p2-b1", "w-09", "w-08"]);
    const plan = visit();
    const ids = plan.map((p) => p.item.id);
    // No duplicates.
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(due.length);

    // First 8: waiting longest-unvisited first, marked early.
    expect(plan.slice(0, 8).map((p) => [p.item.id, p.early])).toEqual([
      ["w-09", true],
      ["w-08", true],
      ["w-07", true],
      ["w-06", true],
      ["w-05", true],
      ["w-04", true],
      ["w-03", true],
      ["w-02", true],
    ]);

    // Next 4: oldest fresh unvisited for > 30 min, not early.
    expect(plan.slice(8, 12).map((p) => [p.item.id, p.early])).toEqual([
      ["old-bulk-0", false],
      ["old-bulk-1", false],
      ["old-bulk-2", false],
      ["old-bulk-3", false],
    ]);

    // Next: remaining fresh in priority round-robin (normal across projects oldest queued_at first, then remaining bulk).
    // p1 already got the first bulk slot via old-bulk-0, so p2-b1 precedes old-bulk-4.
    expect(ids.slice(12, 17)).toEqual(["p2-n1", "p1-n1", "p1-n2", "p2-b1", "old-bulk-4"]);

    // Last 2: remaining waiting campaigns.
    expect(plan.slice(17).map((p) => [p.item.id, p.early])).toEqual([
      ["w-01", false],
      ["w-00", false],
    ]);
  });
});
