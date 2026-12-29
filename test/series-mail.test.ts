import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env, SELF } from "cloudflare:test";
import { clearTestAdapters, getAdapter, registerTestAdapter } from "../src/adapters/registry";
import type { Adapter, Connection, DeliveryEvent, OutgoingMessage, SendResult } from "../src/adapters/types";
import { unsentAdapter } from "../src/adapters/unsent";
import { DEFAULT_PROJECT_CONFIG } from "../src/config";
import {
  createProject,
  getInstance,
  getMessageByIdempotencyKey,
  scope,
  sequenceScope,
} from "../src/data";
import { createValidatedConnection, recoverStaleSending } from "../src/delivery";
import { applyDeliveryEvent, pollPendingStatuses } from "../src/delivery/webhooks";
import { seedProjectCategories } from "../src/email-config";
import { runCron } from "../src/cron";
import {
  buildSequenceIdempotencyKey,
  createValidatedSequence,
  onSubscriberConfirmed,
  runSequencesCron,
} from "../src/sequences";
import { firstRunCode, setupTestDb } from "./helpers";

const MIN = 60_000;
const HOUR = 3_600_000;
const PID = "series-mail-proj";
const TEST_PW = "series-mail-admin-pw-2026";
const ADMIN_COOKIE_RE = /bydel_admin=([^;]+)/;

const NON_IDEMPOTENT_KINDS = ["ses", "smtp", "mailgun", "sendgrid", "postmark"] as const;

async function signInAdmin(): Promise<(path: string, init?: RequestInit) => Promise<Response>> {
  let cookie = "";
  const login = async (pw: string) => {
    const res = await SELF.fetch("https://example.com/api/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: pw }),
    });
    const m = ADMIN_COOKIE_RE.exec(res.headers.get("set-cookie") ?? "");
    if (res.ok && m) cookie = `bydel_admin=${m[1]}`;
    return res.ok;
  };
  if (!(await login(TEST_PW))) {
    const code = await firstRunCode();
    expect(await login(code)).toBe(true);
    const ch = await SELF.fetch("https://example.com/api/admin/password", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, "x-bydel-admin": "1" },
      body: JSON.stringify({ current_password: code, new_password: TEST_PW }),
    });
    expect(ch.status).toBe(200);
    const m = ADMIN_COOKIE_RE.exec(ch.headers.get("set-cookie") ?? "");
    if (m) cookie = `bydel_admin=${m[1]}`;
  }
  return (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    headers.set("x-bydel-admin", "1");
    return SELF.fetch(`https://example.com${path}`, { ...init, headers });
  };
}

async function seedProject(
  connectionId: string,
  configOverrides: Partial<typeof DEFAULT_PROJECT_CONFIG> = {},
): Promise<void> {
  const cfg = {
    ...structuredClone(DEFAULT_PROJECT_CONFIG),
    ...configOverrides,
    defaults: {
      sender_id: "default",
      layout_id: "default",
      connection_id: connectionId,
    },
  };
  await createProject(env, {
    id: PID,
    name: "Series Mail Project",
    status: "active",
    config: JSON.stringify(cfg),
  });
  const db = scope(env, PID);
  await db.createSender({
    id: "default",
    label: "Default Sender",
    fromName: "Bydel Series",
    fromAddress: "news@example.com",
    replyTo: "reply@example.com",
    connectionId,
  });
  await db.recordSenderCheck("default", "ok", "ok", "2026-12-10T00:00:00.000Z");
  await db.createLayout({
    id: "default",
    name: "Default",
    html: "{{content}}<p>{{footer_address}}</p><a href=\"{{unsubscribe_url}}\">Unsubscribe</a>",
    text: "{{content}}\n\n{{footer_address}}\nUnsubscribe: {{unsubscribe_url}}",
  });
  await seedProjectCategories(env, PID, "default", "default");
}

async function switchProjectConnection(connectionId: string): Promise<void> {
  await env.DB.prepare("UPDATE senders SET connection_id = ? WHERE project_id = ? AND id = 'default'")
    .bind(connectionId, PID)
    .run();
}

async function seedSubscriber(id: string, email: string): Promise<void> {
  const at = "2026-12-10T00:00:00.000Z";
  await scope(env, PID).createSubscriber({
    id,
    email,
    name: "Reader",
    status: "subscribed",
    channel: "stable",
    signupBuildChannel: "website",
    source: "website",
    signupVersion: null,
    confirmHash: null,
    confirmExpiresAt: null,
    confirmedAt: at,
    consentMethod: "double_opt_in",
    consentSource: "website",
    consentAt: at,
    consentTextVersion: "v1",
    at,
  });
}

async function seedWrappedConnection(
  kind: string,
  sendFn: (msg: OutgoingMessage, conn: Connection) => Promise<SendResult>,
  opts: { id?: string; maxPerMinute?: number } = {},
): Promise<string> {
  const id = opts.id ?? `conn-${kind}`;
  const base = getAdapter(kind)!;
  const wrapped: Adapter = {
    ...base,
    validate: () => [],
    testConnection: async () => ({ ok: true, code: "ok", message: "ok" }),
    checkSender: async () => ({ ok: true, code: "ok", message: "ok" }),
    send: async (conn, msg) => sendFn(msg, conn),
    ...(base.sendBatch
      ? {
          sendBatch: async (conn, msgs) => {
            const out: SendResult[] = [];
            for (const m of msgs) out.push(await sendFn(m, conn));
            return out;
          },
        }
      : {}),
  };
  registerTestAdapter(wrapped);
  const made = await createValidatedConnection(env, {
    id,
    adapter: kind,
    label: `Test ${kind}`,
    settings: {},
    secrets: {},
    max_per_minute: opts.maxPerMinute ?? 60,
  });
  expect(made.ok).toBe(true);
  return id;
}

describe("fix/series-mail: sequence delivery safety", () => {
  beforeEach(async () => {
    await setupTestDb();
    clearTestAdapters();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM delivery_events"),
      env.DB.prepare("DELETE FROM messages"),
      env.DB.prepare("DELETE FROM send_counts"),
      env.DB.prepare("DELETE FROM suppressions"),
      env.DB.prepare("DELETE FROM sequence_pacing"),
      env.DB.prepare("DELETE FROM sequence_step_stats"),
      env.DB.prepare("DELETE FROM sequence_enrollments"),
      env.DB.prepare("DELETE FROM sequence_steps"),
      env.DB.prepare("DELETE FROM sequences"),
      env.DB.prepare("DELETE FROM mail_outbox"),
      env.DB.prepare("DELETE FROM subscribers"),
      env.DB.prepare("DELETE FROM categories"),
      env.DB.prepare("DELETE FROM layouts"),
      env.DB.prepare("DELETE FROM senders"),
      env.DB.prepare("DELETE FROM connections WHERE id != 'outbox-default'"),
      env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(PID),
    ]);
  });

  afterEach(() => {
    clearTestAdapters();
    vi.useRealTimers();
  });

  for (const kind of NON_IDEMPOTENT_KINDS) {
    it(`${kind}: lost reply then 20 cron runs sends exactly once, marks unknown, moves person on`, async () => {
      const seenKeys: string[] = [];
      let callCount = 0;
      const connId = await seedWrappedConnection(kind, async (msg) => {
        callCount += 1;
        seenKeys.push(msg.idempotency_key);
        if (callCount === 1) {
          // Lost reply: provider may have accepted the mail, answer never came back.
          return { ok: false, code: "unreachable", message: "Connection dropped after send", retryable: true };
        }
        return { ok: true, remote_id: `${kind}-step2-ok` };
      });
      await seedProject(connId);
      await createValidatedSequence(env, PID, {
        id: "seq-lost",
        name: "Lost Reply Test",
        trigger: "confirmed",
        status: "active",
        steps: [
          { delay_minutes: 0, category_id: "updates", subject: "Step 1", body_md: "First" },
          { delay_minutes: 10, category_id: "updates", subject: "Step 2", body_md: "Second" },
        ],
      });
      await seedSubscriber("sub-1", "alice@example.com");
      const t0 = Date.parse("2026-12-15T10:00:00.000Z");
      await onSubscriberConfirmed(env, PID, "sub-1", new Date(t0).toISOString());

      // Run 1: step 1 gets lost reply -> must be marked unknown and move person to step 2.
      await runSequencesCron(env, { nowMs: t0 });
      const inst = await getInstance(env);
      const step1Key = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-lost", 1, "sub-1");
      const step2Key = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-lost", 2, "sub-1");
      expect((await getMessageByIdempotencyKey(env, step1Key))?.status).toBe("unknown");

      // 20 subsequent cron runs (5 min apart): step 1 is never sent again, step 2 sends once.
      for (let i = 1; i <= 20; i++) {
        await runSequencesCron(env, { nowMs: t0 + i * 5 * MIN });
      }

      expect(seenKeys.filter((k) => k === step1Key)).toHaveLength(1);
      expect(seenKeys.filter((k) => k === step2Key)).toHaveLength(1);
      expect((await getMessageByIdempotencyKey(env, step1Key))?.status).toBe("unknown");
      expect((await getMessageByIdempotencyKey(env, step2Key))?.status).toBe("handed");
      expect((await sequenceScope(env, PID).getEnrollment("seq-lost", "sub-1"))?.status).toBe("finished");
    });
  }

  it("non-idempotent provider: Worker dies between 'sending' and answer -> never resent, moves on", async () => {
    const seen: string[] = [];
    const connId = await seedWrappedConnection("ses", async (msg) => {
      seen.push(msg.idempotency_key);
      return { ok: true, remote_id: "ses-after-crash" };
    });
    await seedProject(connId);
    await createValidatedSequence(env, PID, {
      id: "seq-die",
      name: "Crash Test",
      trigger: "confirmed",
      status: "active",
      steps: [
        { delay_minutes: 0, category_id: "updates", subject: "Step 1", body_md: "First" },
        { delay_minutes: 10, category_id: "updates", subject: "Step 2", body_md: "Second" },
      ],
    });
    await seedSubscriber("sub-die", "die@example.com");
    const t0 = Date.parse("2026-12-15T10:00:00.000Z");
    await onSubscriberConfirmed(env, PID, "sub-die", new Date(t0).toISOString());

    await expect(runSequencesCron(env, { nowMs: t0, simulateCrashAfterSend: true })).rejects.toThrow("simulated_crash_after_send");
    const inst = await getInstance(env);
    const step1Key = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-die", 1, "sub-die");
    const step2Key = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-die", 2, "sub-die");
    expect((await getMessageByIdempotencyKey(env, step1Key))?.status).toBe("sending");

    // Before stale recovery: in_flight, never sent again.
    await runSequencesCron(env, { nowMs: t0 + 1 * MIN });
    expect(seen.filter((k) => k === step1Key)).toHaveLength(1);

    // After stale recovery: marked unknown, never sent again, moves on to step 2.
    await recoverStaleSending(env, { staleMs: 5 * MIN, nowMs: t0 + 10 * MIN });
    expect((await getMessageByIdempotencyKey(env, step1Key))?.status).toBe("unknown");
    await runSequencesCron(env, { nowMs: t0 + 10 * MIN });
    await runSequencesCron(env, { nowMs: t0 + 25 * MIN });
    expect(seen.filter((k) => k === step1Key)).toHaveLength(1);
    expect(seen.filter((k) => k === step2Key)).toHaveLength(1);
  });

  for (const kind of ["resend", "unsent"] as const) {
    it(`${kind}: lost reply repeats with same key inside 23h, marks unknown after 23h from first attempt`, async () => {
      const seenKeys: string[] = [];
      const connId = await seedWrappedConnection(kind, async (msg) => {
        seenKeys.push(msg.idempotency_key);
        return { ok: false, code: "unreachable", message: "timeout", retryable: true };
      });
      await seedProject(connId);
      await createValidatedSequence(env, PID, {
        id: `seq-idem-${kind}`,
        name: "Idempotent Test",
        trigger: "confirmed",
        status: "active",
        steps: [
          { delay_minutes: 0, category_id: "updates", subject: "Step 1", body_md: "First" },
          { delay_minutes: 10, category_id: "updates", subject: "Step 2", body_md: "Second" },
        ],
      });
      await seedSubscriber("sub-i", "idem@example.com");
      const t0 = Date.parse("2026-12-15T10:00:00.000Z");
      await onSubscriberConfirmed(env, PID, "sub-i", new Date(t0).toISOString());

      const inst = await getInstance(env);
      const step1Key = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, `seq-idem-${kind}`, 1, "sub-i");
      const step2Key = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, `seq-idem-${kind}`, 2, "sub-i");

      // First try at t0: unclear failure, stays retryable.
      await runSequencesCron(env, { nowMs: t0 });
      expect(seenKeys.filter((k) => k === step1Key)).toHaveLength(1);
      expect((await getMessageByIdempotencyKey(env, step1Key))?.status).toBe("failed");

      // Repeat inside 23h (at t0 + 22h): repeats with the exact same idempotency key.
      await runSequencesCron(env, { nowMs: t0 + 22 * HOUR });
      expect(seenKeys.filter((k) => k === step1Key)).toHaveLength(2);

      // Past 23h from FIRST attempt (at t0 + 23h + 1m): no resend, marked unknown, advances to step 2.
      await runSequencesCron(env, { nowMs: t0 + 23 * HOUR + MIN });
      expect(seenKeys.filter((k) => k === step1Key)).toHaveLength(2);
      expect((await getMessageByIdempotencyKey(env, step1Key))?.status).toBe("unknown");

      // After delay, step 2 is attempted (once).
      await runSequencesCron(env, { nowMs: t0 + 23 * HOUR + 15 * MIN });
      expect(seenKeys.filter((k) => k === step2Key)).toHaveLength(1);
    });
  }

  it("Friday evening lost reply with closed weekend window: no resend on Monday, marked unknown", async () => {
    const seenKeys: string[] = [];
    const connId = await seedWrappedConnection("resend", async (msg) => {
      seenKeys.push(msg.idempotency_key);
      if (seenKeys.length === 1) {
        return { ok: false, code: "unreachable", message: "timeout", retryable: true };
      }
      return { ok: true, remote_id: "mon-ok" };
    });
    await seedProject(connId, {
      send_window: {
        enabled: true,
        days: [1, 2, 3, 4, 5],
        start_hour: 9,
        end_hour: 18,
        timezone: "UTC",
      },
    });
    await createValidatedSequence(env, PID, {
      id: "seq-weekend",
      name: "Weekend Window",
      trigger: "confirmed",
      status: "active",
      steps: [
        { delay_minutes: 0, category_id: "updates", subject: "Step 1", body_md: "First" },
        { delay_minutes: 10, category_id: "updates", subject: "Step 2", body_md: "Second" },
      ],
    });
    await seedSubscriber("sub-wk", "wk@example.com");
    // Friday 2026-12-18 17:55 UTC (window closes at 18:00 until Monday 09:00 = 63h).
    const fri = Date.parse("2026-12-18T17:55:00.000Z");
    await onSubscriberConfirmed(env, PID, "sub-wk", new Date(fri).toISOString());

    const inst = await getInstance(env);
    const step1Key = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-weekend", 1, "sub-wk");
    const step2Key = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-weekend", 2, "sub-wk");

    await runSequencesCron(env, { nowMs: fri });
    expect(seenKeys).toEqual([step1Key]);

    // Window just closed (18:05 UTC): next open is Monday 09:00 (> 23h) -> mark unknown immediately, no resend.
    await runSequencesCron(env, { nowMs: Date.parse("2026-12-18T18:05:00.000Z") });
    expect((await getMessageByIdempotencyKey(env, step1Key))?.status).toBe("unknown");

    // Monday 09:05 UTC: step 1 is NOT resent; step 2 goes out once.
    await runSequencesCron(env, { nowMs: Date.parse("2026-12-21T09:05:00.000Z") });
    expect(seenKeys.filter((k) => k === step1Key)).toHaveLength(1);
    expect(seenKeys.filter((k) => k === step2Key)).toHaveLength(1);
  });

  it("manual resend warns of duplicate, requires confirm: true, works once, and is never automatic", async () => {
    const sent: OutgoingMessage[] = [];
    const connId = await seedWrappedConnection("ses", async (msg) => {
      sent.push(msg);
      if (sent.length === 1) {
        return { ok: false, code: "unreachable", message: "dropped reply", retryable: true };
      }
      return { ok: true, remote_id: `ok-${sent.length}` };
    });
    await seedProject(connId);
    await createValidatedSequence(env, PID, {
      id: "seq-manual",
      name: "Manual Resend",
      trigger: "confirmed",
      status: "active",
      steps: [{ delay_minutes: 0, category_id: "updates", subject: "Hello", body_md: "Body text" }],
    });
    await seedSubscriber("sub-m", "manual@example.com");
    const t0 = Date.parse("2026-12-15T10:00:00.000Z");
    await onSubscriberConfirmed(env, PID, "sub-m", new Date(t0).toISOString());

    await runSequencesCron(env, { nowMs: t0 });
    const inst = await getInstance(env);
    const step1Key = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-manual", 1, "sub-m");
    const msg = await getMessageByIdempotencyKey(env, step1Key);
    expect(msg?.status).toBe("unknown");
    expect(sent).toHaveLength(1);

    // Extra cron runs never resend.
    await runSequencesCron(env, { nowMs: t0 + 10 * MIN });
    expect(sent).toHaveLength(1);

    const admin = await signInAdmin();
    const unconfirmed = await admin(`/api/admin/email/messages/${encodeURIComponent(msg!.id)}/resend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: false }),
    });
    expect(unconfirmed.status).toBe(409);
    const warnJson = (await unconfirmed.json()) as { error: string; warning?: string };
    expect(warnJson.error).toBe("campaign_unknown_warning");
    expect(warnJson.warning?.toLowerCase()).toContain("already have this mail");
    expect(warnJson.warning?.toLowerCase()).not.toContain("confirm: true");
    expect(sent).toHaveLength(1);

    const confirmed = await admin(`/api/admin/email/messages/${encodeURIComponent(msg!.id)}/resend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    expect(confirmed.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.idempotency_key).not.toBe(step1Key);
  });

  it("definite refusal: rate_limited retries later; permanent refusal stops and moves on without retrying forever", async () => {
    const calls: string[] = [];
    let mode: "rate_limited" | "ok" | "permanent" = "rate_limited";
    const connId = await seedWrappedConnection("ses", async (msg) => {
      calls.push(msg.idempotency_key);
      if (mode === "rate_limited") return { ok: false, code: "rate_limited", message: "429", retryable: true };
      if (mode === "permanent") return { ok: false, code: "validation_error", message: "bad address", retryable: false };
      return { ok: true, remote_id: "ok" };
    });
    await seedProject(connId);
    await createValidatedSequence(env, PID, {
      id: "seq-def",
      name: "Definite Refusal",
      trigger: "confirmed",
      status: "active",
      steps: [
        { delay_minutes: 0, category_id: "updates", subject: "Step 1", body_md: "One" },
        { delay_minutes: 10, category_id: "updates", subject: "Step 2", body_md: "Two" },
      ],
    });
    await seedSubscriber("sub-d1", "d1@example.com");
    const t0 = Date.parse("2026-12-15T10:00:00.000Z");
    await onSubscriberConfirmed(env, PID, "sub-d1", new Date(t0).toISOString());

    await runSequencesCron(env, { nowMs: t0 });
    expect(calls).toHaveLength(1);
    // Does not hammer every 5 minutes: waits 1 hour before retrying.
    await runSequencesCron(env, { nowMs: t0 + 5 * MIN });
    expect(calls).toHaveLength(1);
    mode = "ok";
    await runSequencesCron(env, { nowMs: t0 + 60 * MIN });
    expect(calls).toHaveLength(2); // rate_limited retried after 1 hour and succeeded

    // Permanent refusal on step 2 (next UTC day so per-person daily pacing cap allows step 2): fails once, moves on, never retries every 5 minutes forever.
    mode = "permanent";
    const day2 = t0 + 24 * HOUR;
    for (let i = 0; i < 6; i++) {
      await runSequencesCron(env, { nowMs: day2 + i * 5 * MIN });
    }
    const inst = await getInstance(env);
    const step2Key = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-def", 2, "sub-d1");
    expect(calls.filter((k) => k === step2Key)).toHaveLength(1);
    expect((await getMessageByIdempotencyKey(env, step2Key))?.status).toBe("failed");
    expect((await sequenceScope(env, PID).getEnrollment("seq-def", "sub-d1"))?.status).toBe("finished");
  });

  it("Unsent 2.0.0: delivery_uncertain maps to unknown, replaced by delivered/bounced; old webhook without field works", async () => {
    const made = await createValidatedConnection(env, {
      id: "conn-unsent-2",
      adapter: "unsent",
      label: "Unsent 2.0.0",
      settings: { base_url: "https://unsent.example.com" },
      secrets: { api_key: "unk_test", api_secret: "uns_test", webhook_secret: "whsec_test" },
    });
    expect(made.ok).toBe(true);

    // Seed two messages in 'handed' status
    const nowIso = "2026-12-15T10:00:00.000Z";
    await seedProject("conn-unsent-2");
    for (const [id, rid] of [["m-wh", "101"], ["m-poll", "102"], ["m-old", "103"]] as const) {
      await env.DB.prepare(
        `INSERT INTO messages (id, project_id, category_id, sender_id, connection_id, idempotency_key, remote_id, status, attempts, to_address, subject, created_at, updated_at, handed_at)
         VALUES (?, ?, 'updates', 'default', 'conn-unsent-2', ?, ?, 'handed', 1, 'u@example.com', 'Subj', ?, ?, ?)`,
      ).bind(id, PID, `bydel:test:${id}`, rid, nowIso, nowIso, nowIso).run();
    }

    const runtimeConn: Connection = {
      id: "conn-unsent-2",
      kind: "unsent",
      settings: { base_url: "https://unsent.example.com" },
      secrets: { api_key: "unk_test", api_secret: "uns_test", webhook_secret: "whsec_test" },
    };

    // 1. Webhook with delivery_uncertain: true -> status 'unknown'
    const uncertainEvent: DeliveryEvent = {
      type: "failed",
      remote_id: "101",
      email: "u@example.com",
      at: "2026-12-15T10:05:00.000Z",
      event_id: "ev-1",
      detail: "provider timeout",
      delivery_uncertain: true,
    };
    await applyDeliveryEvent(env, "conn-unsent-2", runtimeConn, uncertainEvent);
    expect((await env.DB.prepare("SELECT status FROM messages WHERE id = 'm-wh'").first<{ status: string }>())!.status).toBe("unknown");

    // 2. Later clear answer (delivered) replaces 'unknown'
    await applyDeliveryEvent(env, "conn-unsent-2", runtimeConn, {
      type: "delivered",
      remote_id: "101",
      email: "u@example.com",
      at: "2026-12-15T10:10:00.000Z",
      event_id: "ev-2",
    });
    expect((await env.DB.prepare("SELECT status FROM messages WHERE id = 'm-wh'").first<{ status: string }>())!.status).toBe("delivered");

    // 3. Old webhook without delivery_uncertain -> still 'failed'
    await applyDeliveryEvent(env, "conn-unsent-2", runtimeConn, {
      type: "failed",
      remote_id: "103",
      email: "u@example.com",
      at: "2026-12-15T10:06:00.000Z",
      event_id: "ev-3",
      detail: "rejected",
    });
    expect((await env.DB.prepare("SELECT status FROM messages WHERE id = 'm-old'").first<{ status: string }>())!.status).toBe("failed");

    // 4. Status poll returning delivery_uncertain: true -> 'unknown'
    //    (pollPendingStatuses runs for adapters with statusLookup && !webhooks; wrap unsentAdapter.status to test the full path)
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ email: { id: 102, status: "failed", delivery_uncertain: true, error: "lost reply", updated_at: Date.parse("2026-12-15T10:07:00.000Z") } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const statusUpdates = await unsentAdapter.status!({ ...runtimeConn, fetch: fakeFetch }, ["102"]);
    expect(statusUpdates).toEqual([
      expect.objectContaining({ remote_id: "102", state: "failed", delivery_uncertain: true }),
    ]);
    const pollConn: Adapter = {
      ...unsentAdapter,
      capabilities: { ...unsentAdapter.capabilities, webhooks: false, statusLookup: true },
    };
    registerTestAdapter(pollConn);
    await pollPendingStatuses(env, { fetch: fakeFetch, sinceIso: "2026-12-15T00:00:00.000Z" });
    clearTestAdapters();
    expect((await env.DB.prepare("SELECT status FROM messages WHERE id = 'm-poll'").first<{ status: string }>())!.status).toBe("unknown");
  });

  it("Unsent 2.0.0: pre-send validation rejects bad display name/address/reply-to/header without retrying; checkSender rejects direct_only without route", async () => {
    let fetchCalls = 0;
    const baseConn: Connection = {
      id: "u2",
      kind: "unsent",
      settings: { base_url: "https://unsent.example.com" },
      secrets: { api_key: "unk_test", api_secret: "uns_test" },
      fetch: async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            senders: [
              {
                email: "direct@example.com",
                requires_provider_id: true,
                providers: [{ id: "prov_direct", name: "Direct", type: "resend", routing_policy: "direct_only" }],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    };

    const badName = await unsentAdapter.send(baseConn, {
      to: "ok@example.com",
      from: 'Bad "Quote" <news@example.com>',
      subject: "Hi",
      html: "<p>Hi</p>",
      idempotency_key: "k1",
    });
    expect(badName.ok).toBe(false);
    expect(badName.retryable).toBe(false);
    expect(badName.code).toBe("validation_error");

    const badReply = await unsentAdapter.send(baseConn, {
      to: "ok@example.com",
      from: "Good <news@example.com>",
      reply_to: "bad(comment)@example.com",
      subject: "Hi",
      html: "<p>Hi</p>",
      idempotency_key: "k2",
    });
    expect(badReply.ok).toBe(false);
    expect(badReply.retryable).toBe(false);
    expect(badReply.code).toBe("validation_error");

    const badHeader = await unsentAdapter.send(baseConn, {
      to: "ok@example.com",
      from: "Good <news@example.com>",
      subject: "Hi",
      html: "<p>Hi</p>",
      headers: { "List-Id": "bad\u2028value" },
      idempotency_key: "k3",
    });
    expect(badHeader.ok).toBe(false);
    expect(badHeader.retryable).toBe(false);
    expect(badHeader.code).toBe("validation_error");
    expect(fetchCalls).toBe(0);

    // checkSender: direct_only without route -> ok: false; with matching route -> ok: true
    const noRoute = await unsentAdapter.checkSender(baseConn, "direct@example.com");
    expect(noRoute.ok).toBe(false);
    expect(noRoute.code).toBe("sender_requires_route");

    const withRoute = await unsentAdapter.checkSender(baseConn, "direct@example.com", { route: "prov_direct" });
    expect(withRoute.ok).toBe(true);
  });

  it("same-connection rule: switching Resend->Unsent, UnsentA->UnsentB, Resend->SES, or editing connection marks unknown (1 delivery)", async () => {
    const deliveries: string[] = [];
    const makeIdem = (id: string, kind: string, loseFirst: boolean) =>
      seedWrappedConnection(
        kind,
        async (msg) => {
          if (loseFirst && deliveries.length === 0) {
            deliveries.push(`${id}:${msg.idempotency_key}`);
            return { ok: false, code: "unreachable", message: "lost reply", retryable: true };
          }
          deliveries.push(`${id}:${msg.idempotency_key}`);
          return { ok: true, remote_id: `${id}-ok` };
        },
        { id },
      );

    // Resend -> Unsent
    const r1 = await makeIdem("conn-r1", "resend", true);
    const u1 = await makeIdem("conn-u1", "unsent", false);
    await seedProject(r1);
    await createValidatedSequence(env, PID, {
      id: "seq-sw",
      name: "Switch",
      trigger: "confirmed",
      status: "active",
      steps: [{ delay_minutes: 0, category_id: "updates", subject: "S1", body_md: "Body" }],
    });
    await seedSubscriber("sub-sw", "sw@example.com");
    const t0 = Date.parse("2026-12-15T10:00:00.000Z");
    await onSubscriberConfirmed(env, PID, "sub-sw", new Date(t0).toISOString());
    await runSequencesCron(env, { nowMs: t0 });
    expect(deliveries).toHaveLength(1);

    await switchProjectConnection(u1);
    await runSequencesCron(env, { nowMs: t0 + 5 * MIN });
    expect(deliveries).toHaveLength(1);
    const inst = await getInstance(env);
    const k1 = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-sw", 1, "sub-sw");
    expect((await getMessageByIdempotencyKey(env, k1))?.status).toBe("unknown");

    // Resend -> SES also ends as 'unknown' (not 'failed') and never delivers twice
    deliveries.length = 0;
    const r2 = await makeIdem("conn-r2", "resend", true);
    const s2 = await seedWrappedConnection("ses", async (msg) => {
      deliveries.push(`ses:${msg.idempotency_key}`);
      return { ok: true, remote_id: "ses-ok" };
    }, { id: "conn-s2" });
    await switchProjectConnection(r2);
    await seedSubscriber("sub-sw2", "sw2@example.com");
    await onSubscriberConfirmed(env, PID, "sub-sw2", new Date(t0).toISOString());
    await runSequencesCron(env, { nowMs: t0 });
    await switchProjectConnection(s2);
    await runSequencesCron(env, { nowMs: t0 + 5 * MIN });
    expect(deliveries).toHaveLength(1);
    const k2 = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-sw", 1, "sub-sw2");
    expect((await getMessageByIdempotencyKey(env, k2))?.status).toBe("unknown");

    // Connection settings updated after unclear try -> 'unknown', 1 delivery
    deliveries.length = 0;
    const r3 = await makeIdem("conn-r3", "resend", true);
    await switchProjectConnection(r3);
    await seedSubscriber("sub-sw3", "sw3@example.com");
    await onSubscriberConfirmed(env, PID, "sub-sw3", new Date(t0).toISOString());
    await runSequencesCron(env, { nowMs: t0 });
    await env.DB.prepare("UPDATE connections SET updated_at = ? WHERE id = ?")
      .bind(new Date(t0 + 2 * MIN).toISOString(), r3)
      .run();
    await runSequencesCron(env, { nowMs: t0 + 5 * MIN });
    expect(deliveries).toHaveLength(1);
    const k3 = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-sw", 1, "sub-sw3");
    expect((await getMessageByIdempotencyKey(env, k3))?.status).toBe("unknown");
  });

  it("campaigns: switching connection or updating it after an unclear try marks unknown and never sends twice", async () => {
    const deliveries: string[] = [];
    const { sendCampaignBatch } = await import("../src/delivery");
    const c1 = await seedWrappedConnection("resend", async (msg) => {
      deliveries.push(`c1:${msg.to}`);
      return { ok: false, code: "unreachable", message: "lost reply", retryable: true };
    }, { id: "camp-c1" });
    const c2 = await seedWrappedConnection("unsent", async (msg) => {
      deliveries.push(`c2:${msg.to}`);
      return { ok: true, remote_id: "u-ok" };
    }, { id: "camp-c2" });
    await seedProject(c1);
    await seedSubscriber("sub-c", "camp@example.com");
    const campId = "camp-switch";
    const t0 = "2026-12-15T10:00:00.000Z";
    await env.DB.prepare(
      `INSERT INTO campaigns (project_id, id, category_id, layout_id, subject, body_md, status, total, queued_at, created_at, updated_at)
       VALUES (?, ?, 'updates', 'default', 'Camp', 'Hello', 'queued', 1, ?, ?, ?)`,
    ).bind(PID, campId, t0, t0, t0).run();
    await env.DB.prepare(
      `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status) VALUES (?, ?, 'sub-c', 'queued')`,
    ).bind(PID, campId).run();

    // Check that first send ran (note: campaign_recipients needs matching subscriber + queued status).
    await env.DB.prepare("UPDATE campaigns SET body_md = 'Hello', status = 'queued' WHERE id = ?").bind(campId).run();
    const firstBatch = await sendCampaignBatch(env, PID, campId, { nowMs: Date.parse(t0) });
    expect(firstBatch).toMatchObject({ attempted: 1 });
    expect(deliveries).toEqual(["c1:camp@example.com"]);

    await switchProjectConnection(c2);
    await sendCampaignBatch(env, PID, campId, { nowMs: Date.parse(t0) + 5 * MIN });
    expect(deliveries).toEqual(["c1:camp@example.com"]);
    const rec = await env.DB.prepare("SELECT status FROM campaign_recipients WHERE campaign_id = ?").bind(campId).first<{ status: string }>();
    expect(rec?.status).toBe("unknown");
  });

  it("account/setup/quota/unknown refusals retry hourly up to 7 days, then fail into Problems; other projects are not starved", async () => {
    const t0 = Date.parse("2026-12-15T10:00:00.000Z");
    const callsA: number[] = [];
    let codeA = "access_denied";
    const connA = await seedWrappedConnection("ses", async () => {
      callsA.push(1);
      if (codeA === "ok") return { ok: true, remote_id: "ses-fixed" };
      return { ok: false, code: codeA, message: codeA, retryable: codeA === "quota_exceeded" };
    }, { id: "conn-a" });
    await seedProject(connA);
    await createValidatedSequence(env, PID, {
      id: "seq-setup",
      name: "Setup",
      trigger: "confirmed",
      status: "active",
      steps: [{ delay_minutes: 0, category_id: "updates", subject: "S1", body_md: "Hi" }],
    });
    await seedSubscriber("sub-a1", "a1@example.com");
    await seedSubscriber("sub-a2", "a2@example.com");
    await onSubscriberConfirmed(env, PID, "sub-a1", new Date(t0).toISOString());
    await onSubscriberConfirmed(env, PID, "sub-a2", new Date(t0).toISOString());

    // First cron: connA blocks after first access_denied so sub-a2 is skipped this run.
    await runSequencesCron(env, { nowMs: t0 });
    expect(callsA).toHaveLength(1);

    // 5 min later: sub-a1 is deferred for 1 hour; only sub-a2 is tried (and also backs off for 1 hour).
    await runSequencesCron(env, { nowMs: t0 + 5 * MIN });
    expect(callsA).toHaveLength(2);
    // 10 min later: BOTH sub-a1 and sub-a2 are in 1-hour backoff -> 0 extra calls!
    await runSequencesCron(env, { nowMs: t0 + 10 * MIN });
    expect(callsA).toHaveLength(2);

    // 61 min later: quota_exceeded is also retried (not marked unknown!).
    codeA = "quota_exceeded";
    await runSequencesCron(env, { nowMs: t0 + 61 * MIN });
    const inst = await getInstance(env);
    const k1 = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-setup", 1, "sub-a1");
    expect((await getMessageByIdempotencyKey(env, k1))?.status).toBe("failed");

    // Unknown refusal code retries until 7 days, then fails permanently and appears in Problems.
    // Run twice so both sub-a2 (which ran first and blocked connA) and sub-a1 finish past 7 days.
    codeA = "some_future_global_error";
    await runSequencesCron(env, { nowMs: t0 + 7 * 24 * HOUR + MIN });
    await runSequencesCron(env, { nowMs: t0 + 7 * 24 * HOUR + 10 * MIN });
    expect((await sequenceScope(env, PID).getEnrollment("seq-setup", "sub-a1"))?.status).toBe("finished");

    const { getDashboardProblems } = await import("../src/data");
    const probs = await getDashboardProblems(env, { projectId: PID, nowIso: new Date(t0 + 7 * 24 * HOUR + 2 * MIN).toISOString() });
    expect(probs.series_failed.count).toBeGreaterThanOrEqual(1);
  });

  it("not handed over (ECONNREFUSED/ENOTFOUND/SMTP pre-DATA) retries later; empty 2xx becomes unknown (never failed)", async () => {
    const { isNotConnectedError } = await import("../src/adapters/net");
    expect(isNotConnectedError(Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }))).toBe(true);
    expect(isNotConnectedError(new Error("getaddrinfo ENOTFOUND smtp.example.com"))).toBe(true);
    expect(isNotConnectedError(new Error("socket hang up"))).toBe(false);

    // Empty 2xx on non-idempotent (postmark) -> 'unknown', 1 call; on idempotent (resend) -> 'unknown' + same-key retry inside 23h.
    const pmCalls: string[] = [];
    const pmId = await seedWrappedConnection("postmark", async (msg) => {
      pmCalls.push(msg.idempotency_key);
      return { ok: false, code: "invalid_response", message: "empty 200", retryable: true };
    }, { id: "conn-pm" });
    await seedProject(pmId);
    await createValidatedSequence(env, PID, {
      id: "seq-inv",
      name: "InvResp",
      trigger: "confirmed",
      status: "active",
      steps: [{ delay_minutes: 0, category_id: "updates", subject: "S1", body_md: "Hi" }],
    });
    await seedSubscriber("sub-pm", "pm@example.com");
    const t0 = Date.parse("2026-12-15T10:00:00.000Z");
    await onSubscriberConfirmed(env, PID, "sub-pm", new Date(t0).toISOString());
    await runSequencesCron(env, { nowMs: t0 });
    await runSequencesCron(env, { nowMs: t0 + 5 * MIN });
    expect(pmCalls).toHaveLength(1);
    const inst = await getInstance(env);
    const pmKey = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-inv", 1, "sub-pm");
    expect((await getMessageByIdempotencyKey(env, pmKey))?.status).toBe("unknown");

    const rsCalls: string[] = [];
    const rsId = await seedWrappedConnection("resend", async (msg) => {
      rsCalls.push(msg.idempotency_key);
      return { ok: false, code: "invalid_response", message: "empty 200", retryable: true };
    }, { id: "conn-rs-inv" });
    await switchProjectConnection(rsId);
    await seedSubscriber("sub-rs", "rs@example.com");
    await onSubscriberConfirmed(env, PID, "sub-rs", new Date(t0).toISOString());
    await runSequencesCron(env, { nowMs: t0 });
    const rsKey = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-inv", 1, "sub-rs");
    expect((await getMessageByIdempotencyKey(env, rsKey))?.status).toBe("unknown");
    await runSequencesCron(env, { nowMs: t0 + 5 * MIN });
    expect(rsCalls).toEqual([rsKey, rsKey]);
  });

  it("manual resend double-click sends only once; second resend needs new confirmation; history returned", async () => {
    const sent: OutgoingMessage[] = [];
    const connId = await seedWrappedConnection("ses", async (msg) => {
      sent.push(msg);
      if (sent.length === 1) return { ok: false, code: "unreachable", message: "lost", retryable: true };
      return { ok: true, remote_id: `ok-${sent.length}` };
    }, { id: "conn-dbl" });
    await seedProject(connId);
    await createValidatedSequence(env, PID, {
      id: "seq-dbl",
      name: "Dbl",
      trigger: "confirmed",
      status: "active",
      steps: [{ delay_minutes: 0, category_id: "updates", subject: "Hello", body_md: "Body" }],
    });
    await seedSubscriber("sub-dbl", "dbl@example.com");
    const t0 = Date.parse("2026-12-15T10:00:00.000Z");
    await onSubscriberConfirmed(env, PID, "sub-dbl", new Date(t0).toISOString());
    await runSequencesCron(env, { nowMs: t0 });
    const inst = await getInstance(env);
    const key1 = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-dbl", 1, "sub-dbl");
    const msg = (await getMessageByIdempotencyKey(env, key1))!;

    const admin = await signInAdmin();
    // Two quick clicks for resend #1 -> only 1 mail sent.
    const r1 = await admin(`/api/admin/email/messages/${encodeURIComponent(msg.id)}/resend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true, resend_number: 1 }),
    });
    const r2 = await admin(`/api/admin/email/messages/${encodeURIComponent(msg.id)}/resend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true, resend_number: 1 }),
    });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(sent).toHaveLength(2); // original + 1 resend

    // Detail reports resend history
    const det = (await (await admin(`/api/admin/email/messages/${encodeURIComponent(msg.id)}`)).json()) as { resend_count: number; last_resent_at: string | null };
    expect(det.resend_count).toBe(1);
    expect(det.last_resent_at).toBeTruthy();

    // Another resend without confirm -> 409; with confirm + resend_number: 2 -> sends once more.
    const noConfirm2 = await admin(`/api/admin/email/messages/${encodeURIComponent(msg.id)}/resend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: false }),
    });
    expect(noConfirm2.status).toBe(409);
    const ok2 = await admin(`/api/admin/email/messages/${encodeURIComponent(msg.id)}/resend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true, resend_number: 2 }),
    });
    expect(ok2.status).toBe(200);
    expect(sent).toHaveLength(3);
  });

  it("Unsent 2.0.0 edges: localhost matches checkSender/send, List-Id validated, name truncated to 200 before check", async () => {
    const conn: Connection = {
      id: "u2e",
      kind: "unsent",
      settings: { base_url: "https://unsent.example.com" },
      secrets: { api_key: "unk_test", api_secret: "uns_test" },
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/senders")) {
          return new Response(JSON.stringify({ senders: [{ email: "a@localhost", requires_provider_id: false }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: 999 }), { status: 202 });
      },
    };
    expect((await unsentAdapter.checkSender(conn, "a@localhost")).ok).toBe(true);
    expect((await unsentAdapter.send(conn, { to: "b@localhost", from: "a@localhost", subject: "Hi", html: "<p>Hi</p>", idempotency_key: "e1" })).ok).toBe(true);

    const badListId = await unsentAdapter.send(conn, {
      to: "ok@example.com",
      from: "news@example.com",
      subject: "Hi",
      html: "<p>Hi</p>",
      headers: { "List-Id": "not-rfc-2919" },
      idempotency_key: "e2",
    });
    expect(badListId.ok).toBe(false);
    expect(badListId.code).toBe("validation_error");

    const longNameWithLateQuote = `${"A".repeat(205)}"quote`;
    const okLong = await unsentAdapter.send(conn, {
      to: "ok@example.com",
      from: `${longNameWithLateQuote} <news@example.com>`,
      subject: "Hi",
      html: "<p>Hi</p>",
      idempotency_key: "e3",
    });
    expect(okLong.ok).toBe(true);
  });

  it("connection check, setDefault and label/limit edits do NOT block same-key retries; delivery setting edits DO", async () => {
    const { recordConnectionCheck, setDefaultConnection, updateConnection } = await import("../src/data");
    const deliveries: string[] = [];
    let failFirst = true;
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(t0);
      const connId = await seedWrappedConnection("resend", async (msg) => {
        deliveries.push(msg.idempotency_key);
        if (failFirst) {
          failFirst = false;
          return { ok: false, code: "unreachable", message: "lost reply", retryable: true };
        }
        return { ok: true, remote_id: "ok-retry" };
      }, { id: "conn-chk" });
      await seedProject(connId);
      await createValidatedSequence(env, PID, {
        id: "seq-chk",
        name: "Check",
        trigger: "confirmed",
        status: "active",
        steps: [{ delay_minutes: 0, category_id: "updates", subject: "S1", body_md: "Hi" }],
      });
      await seedSubscriber("sub-chk", "chk@example.com");
      await onSubscriberConfirmed(env, PID, "sub-chk", new Date(t0).toISOString());

      await runSequencesCron(env, { nowMs: t0 });
      expect(deliveries).toHaveLength(1);

      // Health check, default flip, and label/cap edits must NOT mark the retry unknown.
      vi.setSystemTime(t0 + MIN);
      await recordConnectionCheck(env, connId, "ok", "checked", new Date(t0 + MIN).toISOString());
      await setDefaultConnection(env, connId);
      await updateConnection(env, connId, { label: "Renamed", maxPerMinute: 30, dailyCap: 500 });
      vi.setSystemTime(t0 + 5 * MIN);
      await runSequencesCron(env, { nowMs: t0 + 5 * MIN });
      expect(deliveries).toHaveLength(2);
      const inst = await getInstance(env);
      const key = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-chk", 1, "sub-chk");
      expect((await getMessageByIdempotencyKey(env, key))?.status).toBe("handed");

      // Delivery setting edit (settings/secrets) MUST mark an unclear retry unknown and not resend.
      failFirst = true;
      await seedSubscriber("sub-chk2", "chk2@example.com");
      await onSubscriberConfirmed(env, PID, "sub-chk2", new Date(t0 + 5 * MIN).toISOString());
      await runSequencesCron(env, { nowMs: t0 + 5 * MIN });
      expect(deliveries).toHaveLength(3);
      vi.setSystemTime(t0 + 6 * MIN);
      await updateConnection(env, connId, { settings: JSON.stringify({ base_url: "https://other.example.com" }) });
      vi.setSystemTime(t0 + 10 * MIN);
      await runSequencesCron(env, { nowMs: t0 + 10 * MIN });
      expect(deliveries).toHaveLength(3);
      const key2 = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-chk", 1, "sub-chk2");
      expect((await getMessageByIdempotencyKey(env, key2))?.status).toBe("unknown");
    } finally {
      vi.useRealTimers();
    }
  });

  it("generic rejected retries hourly consistently; SES RequestTimeout is unclear and RequestExpired is not taken", async () => {
    const { classifyFailure } = await import("../src/adapters/ses/map");
    expect(classifyFailure(400, { type: "RequestTimeout", message: "timed out" }).code).toBe("timeout");
    expect(classifyFailure(400, { type: "RequestExpired", message: "expired" }).code).toBe("request_expired");

    let calls = 0;
    let recover = false;
    const connId = await seedWrappedConnection("ses", async () => {
      calls += 1;
      if (recover) return { ok: true, remote_id: "ses-rec" };
      return { ok: false, code: "rejected", message: "generic rejection", retryable: false };
    }, { id: "conn-rej" });
    await seedProject(connId);
    await createValidatedSequence(env, PID, {
      id: "seq-rej",
      name: "Rej",
      trigger: "confirmed",
      status: "active",
      steps: [{ delay_minutes: 0, category_id: "updates", subject: "S1", body_md: "Hi" }],
    });
    await seedSubscriber("sub-rej", "rej@example.com");
    const t0 = Date.parse("2026-12-15T10:00:00.000Z");
    await onSubscriberConfirmed(env, PID, "sub-rej", new Date(t0).toISOString());

    await runSequencesCron(env, { nowMs: t0 });
    expect(calls).toBe(1);
    recover = true;
    await runSequencesCron(env, { nowMs: t0 + 61 * MIN });
    expect(calls).toBe(2);
    const inst = await getInstance(env);
    const key = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-rej", 1, "sub-rej");
    expect((await getMessageByIdempotencyKey(env, key))?.status).toBe("handed");
  });

  it("manual resend after a definite failure really sends again once fixed (still requires confirm)", async () => {
    let calls = 0;
    let failResend = false;
    const connId = await seedWrappedConnection("ses", async () => {
      calls += 1;
      if (calls === 1) return { ok: false, code: "unreachable", message: "lost", retryable: true };
      if (failResend) return { ok: false, code: "bad_credentials", message: "bad key", retryable: false };
      return { ok: true, remote_id: `ok-${calls}` };
    }, { id: "conn-rf" });
    await seedProject(connId);
    await createValidatedSequence(env, PID, {
      id: "seq-rf",
      name: "RF",
      trigger: "confirmed",
      status: "active",
      steps: [{ delay_minutes: 0, category_id: "updates", subject: "Hello", body_md: "Body" }],
    });
    await seedSubscriber("sub-rf", "rf@example.com");
    const t0 = Date.parse("2026-12-15T10:00:00.000Z");
    await onSubscriberConfirmed(env, PID, "sub-rf", new Date(t0).toISOString());
    await runSequencesCron(env, { nowMs: t0 });
    const inst = await getInstance(env);
    const key = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-rf", 1, "sub-rf");
    const msg = (await getMessageByIdempotencyKey(env, key))!;

    const admin = await signInAdmin();
    failResend = true;
    const failed = await admin(`/api/admin/email/messages/${encodeURIComponent(msg.id)}/resend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true, resend_number: 1 }),
    });
    expect(failed.status).toBe(502);
    expect(calls).toBe(2);

    // Retry without confirm must ask for confirmation.
    failResend = false;
    const noConf = await admin(`/api/admin/email/messages/${encodeURIComponent(msg.id)}/resend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: false, resend_number: 1 }),
    });
    expect(noConf.status).toBe(409);

    // Retry with confirm really sends again instead of returning duplicate:true no-op.
    const retried = await admin(`/api/admin/email/messages/${encodeURIComponent(msg.id)}/resend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true, resend_number: 1 }),
    });
    expect(retried.status).toBe(200);
    const body = (await retried.json()) as { duplicate?: boolean };
    expect(body.duplicate).toBe(false);
    expect(calls).toBe(3);
  });
});
