/**
 * Delivery data layer: messages, message_stats rollups, message_latency samples,
 * delivery_events, batched campaign queries, pacing counts, and suppression rules.
 * Only `src/data/` touches `env.DB` (rule 5.2).
 */
import type { Env } from "../env";
import { now } from "../env";
import type {
  InstanceRow,
  MessageLatencyKind,
  MessageRow,
  MessageStatus,
  Priority,
  StoredDeliveryEventType,
} from "./types";

const D1_BATCH_CHUNK = 80;
const LATENCY_SAMPLES_PER_HOUR = 200;

export function bucketHour(iso: string): string {
  return `${iso.slice(0, 13)}:00:00Z`;
}

export function emailDomain(email: string): string {
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1).trim().toLowerCase() : "";
}

async function runBatched(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  for (let i = 0; i < statements.length; i += D1_BATCH_CHUNK) {
    await db.batch(statements.slice(i, i + D1_BATCH_CHUNK));
  }
}

function statsDeltaStmt(
  db: D1Database,
  bucket: string,
  projectId: string,
  categoryId: string,
  connectionId: string,
  status: MessageStatus,
  delta: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO message_stats (bucket_hour, project_id, category_id, connection_id, status, count)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(bucket_hour, project_id, category_id, connection_id, status)
       DO UPDATE SET count = count + excluded.count`,
    )
    .bind(bucket, projectId, categoryId, connectionId, status, delta);
}

function latencySampleStmt(
  db: D1Database,
  bucket: string,
  connectionId: string,
  kind: MessageLatencyKind,
  ms: number,
): D1PreparedStatement {
  const clamped = Math.max(0, Math.round(ms));
  return db
    .prepare(
      `INSERT INTO message_latency (bucket_hour, connection_id, kind, ms)
       SELECT ?, ?, ?, ?
       WHERE (
         SELECT COUNT(*) FROM message_latency
         WHERE bucket_hour = ? AND connection_id = ? AND kind = ?
       ) < ?`,
    )
    .bind(bucket, connectionId, kind, clamped, bucket, connectionId, kind, LATENCY_SAMPLES_PER_HOUR);
}

function sendCountStmts(db: D1Database, day: string, scopes: string[], n: number): D1PreparedStatement[] {
  if (n <= 0) return [];
  const unique = [...new Set(["*", ...scopes])];
  const stmt = db.prepare(
    `INSERT INTO send_counts (day, scope, sent) VALUES (?, ?, ?)
     ON CONFLICT(day, scope) DO UPDATE SET sent = sent + excluded.sent`,
  );
  return unique.map((s) => stmt.bind(day, s, n));
}

export async function getInstance(env: Env): Promise<InstanceRow | null> {
  return (
    (await env.DB.prepare(
      "SELECT id, name, public_url, setup_done_at, schema_version FROM instance LIMIT 1",
    ).first<InstanceRow>()) ?? null
  );
}

export async function setInstanceDefault(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO instance_defaults (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  )
    .bind(key, value)
    .run();
}

/** Read multiple send_counts scopes for a UTC day in a single query. */
export async function getSendCountsForDay(
  env: Env,
  day: string,
  scopes: string[],
): Promise<Map<string, number>> {
  const unique = [...new Set(scopes)];
  if (!unique.length) return new Map();
  const placeholders = unique.map(() => "?").join(",");
  const { results } = await env.DB.prepare(
    `SELECT scope, sent FROM send_counts WHERE day = ? AND scope IN (${placeholders})`,
  )
    .bind(day, ...unique)
    .all<{ scope: string; sent: number }>();
  return new Map(((results ?? []) as { scope: string; sent: number }[]).map((r) => [r.scope, r.sent]));
}

export async function getMessageById(env: Env, id: string): Promise<MessageRow | null> {
  return (
    (await env.DB.prepare("SELECT * FROM messages WHERE id = ?").bind(id).first<MessageRow>()) ?? null
  );
}

export async function getMessageByIdempotencyKey(env: Env, key: string): Promise<MessageRow | null> {
  return (
    (await env.DB.prepare("SELECT * FROM messages WHERE idempotency_key = ?")
      .bind(key)
      .first<MessageRow>()) ?? null
  );
}

export async function getMessageByRemoteId(
  env: Env,
  connectionId: string,
  remoteId: string,
): Promise<MessageRow | null> {
  return (
    (await env.DB.prepare("SELECT * FROM messages WHERE connection_id = ? AND remote_id = ? LIMIT 1")
      .bind(connectionId, remoteId)
      .first<MessageRow>()) ?? null
  );
}

export interface NewSendingMessage {
  id: string;
  projectId: string;
  categoryId: string;
  campaignId: string | null;
  subscriberId: string | null;
  senderId: string;
  connectionId: string;
  idempotencyKey: string;
  toAddress: string;
  subject: string;
  createdAt: string;
}

/** Insert a single message in 'sending' state and increment message_stats in one D1 batch (7.6 guard). */
export async function createMessageSending(env: Env, input: NewSendingMessage): Promise<void> {
  const to = input.toAddress.trim().toLowerCase();
  const domain = emailDomain(to);
  const bucket = bucketHour(input.createdAt);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO messages
         (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
          idempotency_key, remote_id, status, error, attempts,
          to_address, subject, to_domain, handed_at, delivered_at, last_event_at,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'sending', NULL, 1, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
    ).bind(
      input.id,
      input.projectId,
      input.categoryId,
      input.campaignId,
      input.subscriberId,
      input.senderId,
      input.connectionId,
      input.idempotencyKey,
      to,
      input.subject,
      domain,
      input.createdAt,
      input.createdAt,
    ),
    statsDeltaStmt(env.DB, bucket, input.projectId, input.categoryId, input.connectionId, "sending", 1),
  ]);
}

/** Transition an existing message (e.g. 'unknown' system mail or retryable idempotent send) back to 'sending'. */
export async function markMessageRetrySending(
  env: Env,
  msg: MessageRow,
  at: string,
): Promise<void> {
  const bucket = bucketHour(msg.created_at);
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE messages SET status = 'sending', attempts = attempts + 1, error = NULL, updated_at = ?
       WHERE id = ?`,
    ).bind(at, msg.id),
  ];
  if (msg.status !== "sending") {
    stmts.push(
      statsDeltaStmt(env.DB, bucket, msg.project_id, msg.category_id, msg.connection_id, msg.status, -1),
      statsDeltaStmt(env.DB, bucket, msg.project_id, msg.category_id, msg.connection_id, "sending", 1),
    );
  }
  await env.DB.batch(stmts);
}

/** Complete a single message send in one D1 batch (messages + message_stats + message_latency + send_counts). */
export async function finishMessageSend(
  env: Env,
  input: {
    id: string;
    projectId: string;
    categoryId: string;
    connectionId: string;
    createdAt: string;
    finishedAt: string;
    newStatus: "handed" | "outbox" | "failed";
    remoteId?: string | null;
    error?: string | null;
    isImmediate?: boolean;
    latencyMs?: number;
  },
): Promise<void> {
  const bucket = bucketHour(input.createdAt);
  const handedAt = input.newStatus === "handed" || input.newStatus === "outbox" ? input.finishedAt : null;
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE messages
       SET status = ?, remote_id = COALESCE(?, remote_id), error = ?,
           handed_at = COALESCE(?, handed_at), updated_at = ?
       WHERE id = ?`,
    ).bind(
      input.newStatus,
      input.remoteId ?? null,
      input.error ?? null,
      handedAt,
      input.finishedAt,
      input.id,
    ),
    statsDeltaStmt(env.DB, bucket, input.projectId, input.categoryId, input.connectionId, "sending", -1),
    statsDeltaStmt(env.DB, bucket, input.projectId, input.categoryId, input.connectionId, input.newStatus, 1),
  ];

  if (handedAt) {
    const day = input.finishedAt.slice(0, 10);
    const scopes = [
      `conn:${input.connectionId}`,
      input.projectId,
      `${input.projectId}:${input.categoryId}`,
    ];
    if (input.isImmediate) scopes.push("*:immediate");
    stmts.push(...sendCountStmts(env.DB, day, scopes, 1));

    if (input.latencyMs !== undefined) {
      const sampleBucket = bucketHour(input.finishedAt);
      stmts.push(latencySampleStmt(env.DB, sampleBucket, input.connectionId, "created_to_handed", input.latencyMs));
      if (input.isImmediate) {
        stmts.push(latencySampleStmt(env.DB, sampleBucket, input.connectionId, "immediate_to_handed", input.latencyMs));
      }
    }
  }

  await env.DB.batch(stmts);
}

export interface CampaignBatchCandidate {
  subscriber_id: string;
  message_id: string | null;
  email: string | null;
  name: string | null;
  sub_status: string | null;
  is_suppressed: number;
  is_topic_opted_out: number;
}

/** Single-query fetch of pending campaign recipients with subscriber, suppression, and topic opt-out state. */
export async function fetchCampaignBatchCandidates(
  env: Env,
  projectId: string,
  campaignId: string,
  categoryId: string,
  limit: number,
): Promise<CampaignBatchCandidate[]> {
  const { results } = await env.DB.prepare(
    `SELECT
       r.subscriber_id,
       r.message_id,
       s.email,
       s.name,
       s.status AS sub_status,
       CASE WHEN sup.email IS NOT NULL THEN 1 ELSE 0 END AS is_suppressed,
       CASE WHEN st.subscriber_id IS NOT NULL THEN 1 ELSE 0 END AS is_topic_opted_out
     FROM campaign_recipients r
     LEFT JOIN subscribers s ON s.project_id = r.project_id AND s.id = r.subscriber_id
     LEFT JOIN suppressions sup ON sup.email = s.email
     LEFT JOIN subscriber_topics st
       ON st.project_id = r.project_id
      AND st.subscriber_id = r.subscriber_id
      AND st.category_id = ?
     WHERE r.project_id = ? AND r.campaign_id = ? AND r.status = 'queued'
     ORDER BY r.rowid
     LIMIT ?`,
  )
    .bind(categoryId, projectId, campaignId, limit)
    .all<CampaignBatchCandidate>();
  return (results ?? []) as CampaignBatchCandidate[];
}

/** Pre-send 7.6 batch write: mark skipped, set campaign sending, insert all 'sending' messages + rollup delta. */
export async function prepareCampaignBatchSending(
  env: Env,
  input: {
    projectId: string;
    campaignId: string;
    categoryId: string;
    connectionId: string;
    skippedSubscriberIds: string[];
    messages: NewSendingMessage[];
    at: string;
  },
): Promise<void> {
  const stmts: D1PreparedStatement[] = [];

  if (input.skippedSubscriberIds.length) {
    const skipStmt = env.DB.prepare(
      `UPDATE campaign_recipients SET status = 'skipped'
       WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ?`,
    );
    for (const subId of input.skippedSubscriberIds) {
      stmts.push(skipStmt.bind(input.projectId, input.campaignId, subId));
    }
  }

  if (input.messages.length) {
    stmts.push(
      env.DB.prepare(
        `UPDATE campaigns SET status = 'sending', updated_at = ?
         WHERE project_id = ? AND id = ? AND status = 'queued'`,
      ).bind(input.at, input.projectId, input.campaignId),
    );

    const insMsg = env.DB.prepare(
      `INSERT INTO messages
         (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
          idempotency_key, remote_id, status, error, attempts,
          to_address, subject, to_domain, handed_at, delivered_at, last_event_at,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'sending', NULL, 1, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
    );
    const linkRec = env.DB.prepare(
      `UPDATE campaign_recipients SET message_id = ?
       WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ?`,
    );

    for (const m of input.messages) {
      const to = m.toAddress.trim().toLowerCase();
      stmts.push(
        insMsg.bind(
          m.id,
          m.projectId,
          m.categoryId,
          m.campaignId,
          m.subscriberId,
          m.senderId,
          m.connectionId,
          m.idempotencyKey,
          to,
          m.subject,
          emailDomain(to),
          m.createdAt,
          m.createdAt,
        ),
      );
      if (m.subscriberId) {
        stmts.push(linkRec.bind(m.id, input.projectId, input.campaignId, m.subscriberId));
      }
    }

    const bucket = bucketHour(input.at);
    stmts.push(
      statsDeltaStmt(
        env.DB,
        bucket,
        input.projectId,
        input.categoryId,
        input.connectionId,
        "sending",
        input.messages.length,
      ),
    );
  }

  await runBatched(env.DB, stmts);
}

export interface CampaignSendOutcomeItem {
  messageId: string;
  subscriberId: string;
  toAddress: string;
  ok: boolean;
  newStatus: "handed" | "outbox" | "failed";
  recipientStatus: "handed" | "sent" | "failed" | "queued";
  remoteId?: string | null;
  error?: string | null;
  permanentFailure?: boolean;
}

/** Post-send batch write: update messages, campaign_recipients, aggregated message_stats, latency, send_counts. */
export async function finishCampaignBatchSend(
  env: Env,
  input: {
    projectId: string;
    campaignId: string;
    categoryId: string;
    connectionId: string;
    createdAt: string;
    finishedAt: string;
    outcomes: CampaignSendOutcomeItem[];
    latencyMs?: number;
  },
): Promise<void> {
  if (!input.outcomes.length) return;
  const stmts: D1PreparedStatement[] = [];
  const updMsg = env.DB.prepare(
    `UPDATE messages
     SET status = ?, remote_id = COALESCE(?, remote_id), error = ?,
         handed_at = COALESCE(?, handed_at), updated_at = ?
     WHERE id = ?`,
  );
  const updRec = env.DB.prepare(
    `UPDATE campaign_recipients SET status = ?
     WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ?`,
  );

  let okCount = 0;
  let handedCount = 0;
  let outboxCount = 0;
  let failedCount = 0;

  for (const o of input.outcomes) {
    const handedAt = o.ok ? input.finishedAt : null;
    stmts.push(updMsg.bind(o.newStatus, o.remoteId ?? null, o.error ?? null, handedAt, input.finishedAt, o.messageId));
    stmts.push(updRec.bind(o.recipientStatus, input.projectId, input.campaignId, o.subscriberId));
    if (o.ok) {
      okCount += 1;
      if (o.newStatus === "outbox") outboxCount += 1;
      else handedCount += 1;
    } else {
      failedCount += 1;
    }
  }

  const bucket = bucketHour(input.createdAt);
  stmts.push(
    statsDeltaStmt(
      env.DB,
      bucket,
      input.projectId,
      input.categoryId,
      input.connectionId,
      "sending",
      -input.outcomes.length,
    ),
  );
  if (handedCount > 0) {
    stmts.push(
      statsDeltaStmt(env.DB, bucket, input.projectId, input.categoryId, input.connectionId, "handed", handedCount),
    );
  }
  if (outboxCount > 0) {
    stmts.push(
      statsDeltaStmt(env.DB, bucket, input.projectId, input.categoryId, input.connectionId, "outbox", outboxCount),
    );
  }
  if (failedCount > 0) {
    stmts.push(
      statsDeltaStmt(env.DB, bucket, input.projectId, input.categoryId, input.connectionId, "failed", failedCount),
    );
  }

  if (okCount > 0) {
    const day = input.finishedAt.slice(0, 10);
    stmts.push(
      ...sendCountStmts(
        env.DB,
        day,
        [`conn:${input.connectionId}`, input.projectId, `${input.projectId}:${input.categoryId}`],
        okCount,
      ),
    );
    if (input.latencyMs !== undefined) {
      stmts.push(
        latencySampleStmt(env.DB, bucketHour(input.finishedAt), input.connectionId, "created_to_handed", input.latencyMs),
      );
    }
  }

  await runBatched(env.DB, stmts);
}

/** Stale 'sending' recovery (7.6): find messages stuck in 'sending' older than cutoff. */
export async function listStaleSendingMessages(
  env: Env,
  staleBeforeIso: string,
  limit = 100,
): Promise<MessageRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM messages
     WHERE status = 'sending' AND updated_at < ?
     ORDER BY updated_at ASC
     LIMIT ?`,
  )
    .bind(staleBeforeIso, limit)
    .all<MessageRow>();
  return (results ?? []) as MessageRow[];
}

/** Transition stale 'sending' messages to 'unknown' in a single batch (updating message_stats and campaign_recipients). */
export async function markMessagesUnknown(
  env: Env,
  messages: MessageRow[],
  at = now(),
): Promise<void> {
  if (!messages.length) return;
  const stmts: D1PreparedStatement[] = [];
  const updMsg = env.DB.prepare(
    `UPDATE messages SET status = 'unknown', error = COALESCE(error, 'interrupted_while_sending'), updated_at = ?
     WHERE id = ? AND status = 'sending'`,
  );
  const updRec = env.DB.prepare(
    `UPDATE campaign_recipients SET status = 'unknown'
     WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ?`,
  );

  // Aggregate rollup deltas by (bucket, project, category, connection).
  const deltas = new Map<string, { bucket: string; projectId: string; categoryId: string; connectionId: string; n: number }>();

  for (const m of messages) {
    stmts.push(updMsg.bind(at, m.id));
    if (m.campaign_id && m.subscriber_id) {
      stmts.push(updRec.bind(m.project_id, m.campaign_id, m.subscriber_id));
    }
    const bucket = bucketHour(m.created_at);
    const key = `${bucket}|${m.project_id}|${m.category_id}|${m.connection_id}`;
    const existing = deltas.get(key);
    if (existing) existing.n += 1;
    else deltas.set(key, { bucket, projectId: m.project_id, categoryId: m.category_id, connectionId: m.connection_id, n: 1 });
  }

  for (const d of deltas.values()) {
    stmts.push(statsDeltaStmt(env.DB, d.bucket, d.projectId, d.categoryId, d.connectionId, "sending", -d.n));
    stmts.push(statsDeltaStmt(env.DB, d.bucket, d.projectId, d.categoryId, d.connectionId, "unknown", d.n));
  }

  await runBatched(env.DB, stmts);
}

/**
 * Record an inbound delivery event (de-duplicated by connection_id + event_id),
 * update the matched message + message_stats + message_latency + campaign_recipients in one batch.
 * Returns { duplicate: true } if event_id already existed for this connection.
 */
export async function recordEventAndApplyMessageUpdate(
  env: Env,
  input: {
    connectionId: string;
    projectId: string | null;
    message: MessageRow | null;
    eventId: string | null;
    type: StoredDeliveryEventType;
    bounceKind: "hard" | "soft" | null;
    detail: string | null;
    at: string;
    nextMessageStatus: MessageStatus | null;
    deliveredAt?: string | null;
    error?: string | null;
    campaignRecipientStatus?: "sent" | "failed" | null;
  },
): Promise<{ duplicate: boolean }> {
  const insRes = await env.DB.prepare(
    `INSERT OR IGNORE INTO delivery_events
       (connection_id, project_id, message_id, event_id, type, bounce_kind, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      input.connectionId,
      input.projectId,
      input.message?.id ?? null,
      input.eventId,
      input.type,
      input.bounceKind,
      input.detail,
      input.at,
    )
    .run();

  if ((insRes.meta.changes ?? 0) === 0) {
    return { duplicate: true };
  }

  if (!input.message) {
    return { duplicate: false };
  }

  const m = input.message;
  const stmts: D1PreparedStatement[] = [];
  const nextStatus = input.nextMessageStatus ?? m.status;
  const statusChanged = nextStatus !== m.status;

  stmts.push(
    env.DB.prepare(
      `UPDATE messages
       SET status = ?,
           error = COALESCE(?, error),
           delivered_at = COALESCE(?, delivered_at),
           last_event_at = ?,
           updated_at = ?
       WHERE id = ?`,
    ).bind(
      nextStatus,
      input.error ?? null,
      input.deliveredAt ?? null,
      input.at,
      now(),
      m.id,
    ),
  );

  if (statusChanged) {
    const bucket = bucketHour(m.created_at);
    stmts.push(
      statsDeltaStmt(env.DB, bucket, m.project_id, m.category_id, m.connection_id, m.status, -1),
      statsDeltaStmt(env.DB, bucket, m.project_id, m.category_id, m.connection_id, nextStatus, 1),
    );
  }

  if (input.deliveredAt && m.handed_at) {
    const handedMs = Date.parse(m.handed_at);
    const deliveredMs = Date.parse(input.deliveredAt);
    if (Number.isFinite(handedMs) && Number.isFinite(deliveredMs) && deliveredMs >= handedMs) {
      stmts.push(
        latencySampleStmt(
          env.DB,
          bucketHour(input.deliveredAt),
          m.connection_id,
          "handed_to_delivered",
          deliveredMs - handedMs,
        ),
      );
    }
  }

  if (input.campaignRecipientStatus && m.campaign_id && m.subscriber_id) {
    stmts.push(
      env.DB.prepare(
        `UPDATE campaign_recipients SET status = ?
         WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ?`,
      ).bind(input.campaignRecipientStatus, m.project_id, m.campaign_id, m.subscriber_id),
    );
  }

  await env.DB.batch(stmts);
  return { duplicate: false };
}

/** Three failures in a row for one address, across any project, suppress it (section 9.8). */
export async function suppressIfThreeConsecutiveFailures(
  env: Env,
  emails: string[],
  projectId: string | null,
): Promise<string[]> {
  const unique = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  const suppressed: string[] = [];
  const at = now();

  for (const email of unique) {
    const { results } = await env.DB.prepare(
      `SELECT status FROM messages
       WHERE to_address = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 3`,
    )
      .bind(email)
      .all<{ status: string }>();
    const rows = (results ?? []) as { status: string }[];
    if (rows.length === 3 && rows.every((r) => r.status === "failed")) {
      await env.DB.prepare(
        `INSERT INTO suppressions (email, reason, project_id, created_at)
         VALUES (?, 'failed', ?, ?)
         ON CONFLICT(email) DO UPDATE SET reason = excluded.reason`,
      )
        .bind(email, projectId, at)
        .run();
      suppressed.push(email);
    }
  }
  return suppressed;
}

/** Project-scoped unsubscribe (used for provider-side unsubscribes like SendGrid/Mailgun). Never adds global suppression. */
export async function unsubscribeProjectSubscriberByEmail(
  env: Env,
  projectId: string,
  email: string,
  at = now(),
): Promise<void> {
  await env.DB.prepare(
    `UPDATE subscribers
     SET status = 'unsubscribed', unsubscribed_at = COALESCE(unsubscribed_at, ?), updated_at = ?
     WHERE project_id = ? AND email = ?`,
  )
    .bind(at, at, projectId, email.trim().toLowerCase())
    .run();
}

/** Mark a specific project's subscriber as bounced or complained (and add global suppression). */
export async function applyBounceOrComplaintForProject(
  env: Env,
  email: string,
  kind: "bounced" | "complained",
  projectId: string | null,
  at = now(),
): Promise<void> {
  const normalized = email.trim().toLowerCase();
  const reason = kind === "complained" ? "complaint" : "bounce";
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO suppressions (email, reason, project_id, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET reason = excluded.reason`,
    ).bind(normalized, reason, projectId, at),
  ];

  if (projectId) {
    stmts.push(
      env.DB.prepare(
        `UPDATE subscribers SET status = ?, updated_at = ?
         WHERE project_id = ? AND email = ? AND status != 'unsubscribed'`,
      ).bind(kind, at, projectId, normalized),
    );
  } else {
    stmts.push(
      env.DB.prepare(
        `UPDATE subscribers SET status = ?, updated_at = ?
         WHERE email = ? AND status != 'unsubscribed'`,
      ).bind(kind, at, normalized),
    );
  }

  await env.DB.batch(stmts);
}

/** Recent 'handed' messages on a connection for status polling (7.7). */
export async function listHandedMessagesForPolling(
  env: Env,
  connectionId: string,
  sinceIso: string,
  limit = 100,
): Promise<MessageRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM messages
     WHERE connection_id = ? AND status = 'handed' AND remote_id IS NOT NULL AND created_at >= ?
     ORDER BY created_at ASC
     LIMIT ?`,
  )
    .bind(connectionId, sinceIso, limit)
    .all<MessageRow>();
  return (results ?? []) as MessageRow[];
}

export interface PendingCampaignItem {
  project_id: string;
  id: string;
  category_id: string;
  priority: Priority;
  queued_at: string | null;
}

/** List pending campaigns across active projects with category priority for cron scheduling (section 9). */
export async function listPendingCampaignsPrioritized(
  env: Env,
  limit = 50,
): Promise<PendingCampaignItem[]> {
  const { results } = await env.DB.prepare(
    `SELECT
       c.project_id,
       c.id,
       c.category_id,
       COALESCE(cat.priority, 'normal') AS priority,
       c.queued_at
     FROM campaigns c
     JOIN projects p ON p.id = c.project_id
     LEFT JOIN categories cat ON cat.project_id = c.project_id AND cat.id = c.category_id
     WHERE p.status = 'active' AND c.status IN ('queued', 'sending')
     ORDER BY
       CASE COALESCE(cat.priority, 'normal') WHEN 'immediate' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ASC,
       c.queued_at ASC,
       c.id ASC
     LIMIT ?`,
  )
    .bind(limit)
    .all<PendingCampaignItem>();
  return (results ?? []) as PendingCampaignItem[];
}
