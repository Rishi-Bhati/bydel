/**
 * Delivery data layer: messages, message_stats rollups, message_latency samples,
 * delivery_events, batched campaign queries, pacing counts, and suppression rules.
 * Only `src/data/` touches `env.DB` (rule 5.2).
 */
import type { Env } from "../env";
import { now } from "../env";
import { hashPersonEmail } from "./global";
import { chunkForIn, sqlPlaceholders } from "./sql";
import type {
  CampaignRow,
  DeliveryEventRow,
  InstanceRow,
  MessageLatencyKind,
  MessageRow,
  MessageStatus,
  Priority,
  StoredDeliveryEventType,
} from "./types";

const LATENCY_SAMPLES_PER_HOUR = 200;
/** The error of a message that stale recovery (7.6) gave up. */
const INTERRUPTED = "interrupted_while_sending";

export function bucketHour(iso: string): string {
  return `${iso.slice(0, 13)}:00:00Z`;
}

export function emailDomain(email: string): string {
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1).trim().toLowerCase() : "";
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

/**
 * Takes messages out of the hourly statistics (-1) or puts them in (1), as they stand at that moment. With one before and
 * one after a change, in the same batch, the statistics follow what really changed and not what was planned.
 */
function statsOfStmt(db: D1Database, messageIds: string[], sign: 1 | -1): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO message_stats (bucket_hour, project_id, category_id, connection_id, status, count)
       SELECT substr(created_at, 1, 13) || ':00:00Z', project_id, category_id, connection_id, status, ? * COUNT(*)
       FROM messages WHERE id IN (SELECT value FROM json_each(?))
       GROUP BY 1, 2, 3, 4, 5
       ON CONFLICT(bucket_hour, project_id, category_id, connection_id, status)
       DO UPDATE SET count = count + excluded.count`,
    )
    .bind(sign, JSON.stringify(messageIds));
}

/**
 * `WITH x AS (...)`: a JSON list bound as the first parameter, as a table with these columns. `MATERIALIZED` is needed:
 * without it SQLite goes through the whole list again for every recipient of the newsletter.
 */
function withList(columns: Record<string, string>): string {
  const cols = Object.entries(columns).map(([name, path]) => `json_extract(value, '$.${path}') AS ${name}`);
  return `WITH x AS MATERIALIZED (SELECT ${cols.join(", ")} FROM json_each(?))`;
}

function latencySampleStmt(
  db: D1Database,
  bucket: string,
  projectId: string,
  connectionId: string,
  kind: MessageLatencyKind,
  ms: number,
): D1PreparedStatement {
  const clamped = Math.max(0, Math.round(ms));
  return db
    .prepare(
      `INSERT INTO message_latency (bucket_hour, project_id, connection_id, kind, ms)
       SELECT ?, ?, ?, ?, ?
       WHERE (
         SELECT COUNT(*) FROM message_latency
         WHERE bucket_hour = ? AND project_id = ? AND connection_id = ? AND kind = ?
       ) < ?`,
    )
    .bind(bucket, projectId, connectionId, kind, clamped, bucket, projectId, connectionId, kind, LATENCY_SAMPLES_PER_HOUR);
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

/** Read multiple send_counts scopes for a UTC day in chunked D1-safe queries. */
export async function getSendCountsForDay(
  env: Env,
  day: string,
  scopes: string[],
): Promise<Map<string, number>> {
  const unique = [...new Set(scopes)];
  if (!unique.length) return new Map();
  const counts = new Map<string, number>();
  for (const chunk of chunkForIn(unique, 1)) {
    const { results } = await env.DB.prepare(
      `SELECT scope, sent FROM send_counts WHERE day = ? AND scope IN (${sqlPlaceholders(chunk.length)})`,
    )
      .bind(day, ...chunk)
      .all<{ scope: string; sent: number }>();
    for (const r of (results ?? []) as { scope: string; sent: number }[]) {
      counts.set(r.scope, r.sent);
    }
  }
  return counts;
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

/** Transition an existing message (e.g. 'unknown' system mail or retryable idempotent send) back to 'sending'.
 *  Returns false if another concurrent worker already changed the row's status or updated_at. */
export async function markMessageRetrySending(
  env: Env,
  msg: MessageRow,
  at: string,
): Promise<boolean> {
  const claim = await env.DB.prepare(
    `UPDATE messages SET status = 'sending', attempts = attempts + 1, error = NULL, updated_at = ?
     WHERE id = ? AND status = ? AND updated_at = ?`,
  )
    .bind(at, msg.id, msg.status, msg.updated_at)
    .run();
  if ((claim.meta?.changes ?? 0) === 0) return false;
  if (msg.status !== "sending") {
    const bucket = bucketHour(msg.created_at);
    await env.DB.batch([
      statsDeltaStmt(env.DB, bucket, msg.project_id, msg.category_id, msg.connection_id, msg.status, -1),
      statsDeltaStmt(env.DB, bucket, msg.project_id, msg.category_id, msg.connection_id, "sending", 1),
    ]);
  }
  return true;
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
    newStatus: "handed" | "outbox" | "failed" | "unknown";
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
      stmts.push(
        latencySampleStmt(env.DB, sampleBucket, input.projectId, input.connectionId, "created_to_handed", input.latencyMs),
      );
      if (input.isImmediate) {
        stmts.push(
          latencySampleStmt(env.DB, sampleBucket, input.projectId, input.connectionId, "immediate_to_handed", input.latencyMs),
        );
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
  /** The earlier, failed try. Null for a first try. A retry reuses this message and its idempotency key. */
  retry: CampaignRetryState | null;
}

export interface CampaignRetryState {
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
  error: string | null;
  /** The key of the batch request it was sent in, the same for everybody in that batch. Null if it was sent alone. */
  batchKey: string | null;
}

interface CandidateSqlRow extends Omit<CampaignBatchCandidate, "retry"> {
  m_key: string | null;
  m_created_at: string | null;
  m_updated_at: string | null;
  m_error: string | null;
}

/**
 * In a batch request with a key of its own, the idempotency key of each message is that key, `#` and its place in the
 * batch. So the batch can be told from its rows, even when some of them are gone.
 */
export function batchMessageKey(batchKey: string, place: number): string {
  return `${batchKey}#${place}`;
}

/**
 * The next recipients of a campaign, with subscriber, suppression and topic opt-out state.
 * `fresh`: not tried yet on this connection. `retries`: the last try failed and may be repeated. Mails that may have
 * arrived come first, because only they run out of time; within that, longest ago first.
 * Somebody whose message is still `sending` is in neither list: another round, or stale recovery (7.6), decides.
 */
export async function fetchCampaignBatchCandidates(
  env: Env,
  input: {
    projectId: string;
    campaignId: string;
    categoryId: string;
    connectionId: string;
    freshLimit: number;
    retryLimit: number;
    /** Codes in front of an error that say the provider certainly did not take the mail. */
    notTakenCodes: string[];
  },
): Promise<{ fresh: CampaignBatchCandidate[]; retries: CampaignBatchCandidate[] }> {
  const { projectId, campaignId, categoryId, connectionId } = input;
  const columns = `r.subscriber_id,
       r.message_id,
       s.email,
       s.name,
       s.status AS sub_status,
       CASE WHEN sup.email IS NOT NULL THEN 1 ELSE 0 END AS is_suppressed,
       CASE WHEN st.subscriber_id IS NOT NULL THEN 1 ELSE 0 END AS is_topic_opted_out`;
  const joins = `LEFT JOIN subscribers s ON s.project_id = r.project_id AND s.id = r.subscriber_id
     LEFT JOIN suppressions sup ON sup.email = s.email
     LEFT JOIN subscriber_topics st
       ON st.project_id = r.project_id
      AND st.subscriber_id = r.subscriber_id
      AND st.category_id = ?`;
  const [freshRes, retryRes] = await env.DB.batch<CandidateSqlRow>([
    // A failed try on another connection counts as none ONLY when the old provider certainly took nothing.
    // An unclear try on another connection may have arrived and must never be re-sent through this one.
    env.DB.prepare(
      `SELECT ${columns}
       FROM campaign_recipients r
       LEFT JOIN messages m ON m.id = r.message_id
       ${joins}
       WHERE r.project_id = ? AND r.campaign_id = ? AND r.status = 'queued'
         AND (m.id IS NULL OR (m.status = 'failed' AND m.connection_id <> ?
           AND substr(m.error, 1, instr(m.error || ':', ':') - 1) IN (SELECT value FROM json_each(?))))
       ORDER BY r.rowid
       LIMIT ?`,
    ).bind(categoryId, projectId, campaignId, connectionId, JSON.stringify(input.notTakenCodes), input.freshLimit),
    // Starts from the failed messages (few) instead of every queued recipient.
    env.DB.prepare(
      `SELECT ${columns},
         m.idempotency_key AS m_key, m.created_at AS m_created_at, m.updated_at AS m_updated_at, m.error AS m_error
       FROM messages m
       CROSS JOIN campaign_recipients r
         ON r.project_id = m.project_id AND r.campaign_id = m.campaign_id AND r.subscriber_id = m.subscriber_id
        AND r.message_id = m.id AND r.status = 'queued'
       ${joins}
       WHERE m.status = 'failed' AND +m.campaign_id = ? AND +m.project_id = ? AND +m.connection_id = ?
       ORDER BY substr(m.error, 1, instr(m.error || ':', ':') - 1) IN (SELECT value FROM json_each(?)),
         m.updated_at, m.created_at, substr(m.idempotency_key, 1, instr(m.idempotency_key, '#')), m.rowid
       LIMIT ?`,
    ).bind(categoryId, campaignId, projectId, connectionId, JSON.stringify(input.notTakenCodes), input.retryLimit),
  ]);
  const toCandidate = (row: CandidateSqlRow): CampaignBatchCandidate => {
    const { m_key, m_created_at, m_updated_at, m_error, ...rest } = row;
    return {
      ...rest,
      retry: m_key && m_created_at && row.message_id
        ? {
            idempotencyKey: m_key,
            createdAt: m_created_at,
            updatedAt: m_updated_at ?? m_created_at,
            error: m_error,
            batchKey: m_key.includes("#") ? m_key.slice(0, m_key.indexOf("#")) : null,
          }
        : null,
    };
  };
  const fresh = (freshRes?.results ?? []).map(toCandidate);
  const retries = (retryRes?.results ?? []).map(toCandidate);
  const rows = [...fresh, ...retries];

  // Also check hash-only suppressions (`suppression_hashes`, migration 0019) for any row
  // not already flagged by `suppressions`, so erased addresses can never receive campaign mail.
  const uncheckedEmails = new Set<string>();
  for (const r of rows) {
    if (r.is_suppressed !== 1 && r.email) {
      uncheckedEmails.add(r.email.trim().toLowerCase());
    }
  }
  if (uncheckedEmails.size > 0) {
    const emailToHash = new Map<string, string>();
    await Promise.all(
      [...uncheckedEmails].map(async (em) => {
        emailToHash.set(em, await hashPersonEmail(env, em));
      }),
    );
    const allHashes = [...new Set(emailToHash.values())];
    const suppressedHashes = new Set<string>();
    try {
      for (const chunk of chunkForIn(allHashes, 0)) {
        const { results: hitRows } = await env.DB.prepare(
          `SELECT email_hash FROM suppression_hashes WHERE email_hash IN (${sqlPlaceholders(chunk.length, ", ")})`,
        )
          .bind(...chunk)
          .all<{ email_hash: string }>();
        for (const h of hitRows ?? []) suppressedHashes.add(h.email_hash);
      }
    } catch (error) {
      if (!/no such table/i.test(String((error as Error)?.message ?? error))) throw error;
    }
    if (suppressedHashes.size > 0) {
      for (const r of rows) {
        if (r.is_suppressed !== 1 && r.email) {
          const h = emailToHash.get(r.email.trim().toLowerCase());
          if (h && suppressedHashes.has(h)) r.is_suppressed = 1;
        }
      }
    }
  }

  return { fresh, retries };
}

/** Give up on recipients whose tries went on for too long: they become `failed`, nobody is suppressed. */
export async function giveUpCampaignRecipients(
  env: Env,
  projectId: string,
  campaignId: string,
  subscriberIds: string[],
): Promise<void> {
  if (!subscriberIds.length) return;
  await env.DB.prepare(
    `UPDATE campaign_recipients SET status = 'failed'
     WHERE project_id = ? AND campaign_id = ? AND status = 'queued'
       AND subscriber_id IN (SELECT value FROM json_each(?))
       AND EXISTS (SELECT 1 FROM messages m WHERE m.id = campaign_recipients.message_id AND m.status = 'failed')`,
  )
    .bind(projectId, campaignId, JSON.stringify(subscriberIds))
    .run();
}

/** Mark unclear failed campaign messages that belonged to another connection as 'unknown' (never resend across connections). */
export async function markCampaignUnclearOnOtherConnectionUnknown(
  env: Env,
  projectId: string,
  campaignId: string,
  connectionId: string,
  notTakenCodes: string[],
  at = now(),
): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT m.id FROM messages m
     JOIN campaign_recipients r
       ON r.project_id = m.project_id AND r.campaign_id = m.campaign_id
      AND r.subscriber_id = m.subscriber_id AND r.message_id = m.id
     WHERE r.project_id = ? AND r.campaign_id = ? AND r.status = 'queued'
       AND m.status = 'failed' AND m.connection_id <> ?
       AND substr(m.error, 1, instr(m.error || ':', ':') - 1) NOT IN (SELECT value FROM json_each(?))`,
  )
    .bind(projectId, campaignId, connectionId, JSON.stringify(notTakenCodes))
    .all<{ id: string }>();
  const ids = (results ?? []).map((r) => r.id);
  if (!ids.length) return 0;
  const list = JSON.stringify(ids);
  await env.DB.batch([
    statsOfStmt(env.DB, ids, -1),
    env.DB.prepare(
      `UPDATE messages SET status = 'unknown', updated_at = ?
       WHERE id IN (SELECT value FROM json_each(?)) AND status = 'failed'`,
    ).bind(at, list),
    env.DB.prepare(
      `UPDATE campaign_recipients SET status = 'unknown'
       FROM messages m
       WHERE m.id IN (SELECT value FROM json_each(?)) AND +m.status = 'unknown'
         AND campaign_recipients.project_id = m.project_id AND campaign_recipients.campaign_id = m.campaign_id
         AND campaign_recipients.subscriber_id = m.subscriber_id AND campaign_recipients.message_id = m.id`,
    ).bind(list),
    statsOfStmt(env.DB, ids, 1),
  ]);
  return ids.length;
}

/** Mark unclear failed campaign recipients (e.g. connection settings changed since first try) as 'unknown'. */
export async function markCampaignRecipientsUnknownByIds(
  env: Env,
  projectId: string,
  campaignId: string,
  subscriberIds: string[],
  at = now(),
): Promise<void> {
  if (!subscriberIds.length) return;
  const { results } = await env.DB.prepare(
    `SELECT m.id FROM messages m
     JOIN campaign_recipients r
       ON r.project_id = m.project_id AND r.campaign_id = m.campaign_id
      AND r.subscriber_id = m.subscriber_id AND r.message_id = m.id
     WHERE r.project_id = ? AND r.campaign_id = ? AND r.status = 'queued'
       AND m.status = 'failed' AND r.subscriber_id IN (SELECT value FROM json_each(?))`,
  )
    .bind(projectId, campaignId, JSON.stringify(subscriberIds))
    .all<{ id: string }>();
  const ids = (results ?? []).map((r) => r.id);
  if (!ids.length) return;
  const list = JSON.stringify(ids);
  await env.DB.batch([
    statsOfStmt(env.DB, ids, -1),
    env.DB.prepare(
      `UPDATE messages SET status = 'unknown', updated_at = ?
       WHERE id IN (SELECT value FROM json_each(?)) AND status = 'failed'`,
    ).bind(at, list),
    env.DB.prepare(
      `UPDATE campaign_recipients SET status = 'unknown'
       FROM messages m
       WHERE m.id IN (SELECT value FROM json_each(?)) AND +m.status = 'unknown'
         AND campaign_recipients.project_id = m.project_id AND campaign_recipients.campaign_id = m.campaign_id
         AND campaign_recipients.subscriber_id = m.subscriber_id AND campaign_recipients.message_id = m.id`,
    ).bind(list),
    statsOfStmt(env.DB, ids, 1),
  ]);
}

export interface MessageResendEntry {
  id: string;
  number: number;
  status: MessageStatus;
  created_at: string;
  updated_at: string;
}

/** List manual resends created for an original message via fixed `bydel:resend:{id}:{n}` idempotency keys. */
export async function listMessageResends(env: Env, originalMessageId: string): Promise<MessageResendEntry[]> {
  const prefix = `bydel:resend:${originalMessageId}:`;
  const { results } = await env.DB.prepare(
    `SELECT id, status, created_at, updated_at, idempotency_key
     FROM messages
     WHERE idempotency_key >= ? AND idempotency_key < ?
     ORDER BY created_at ASC, id ASC`,
  )
    .bind(prefix, `${prefix}\uffff`)
    .all<{ id: string; status: MessageStatus; created_at: string; updated_at: string; idempotency_key: string }>();
  const out: MessageResendEntry[] = [];
  for (const row of results ?? []) {
    const suffix = row.idempotency_key.slice(prefix.length);
    if (!/^\d+$/.test(suffix)) continue;
    out.push({
      id: row.id,
      number: Number.parseInt(suffix, 10),
      status: row.status,
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
  }
  out.sort((a, b) => a.number - b.number);
  return out;
}

/** Recipients left `queued` although their message has an outcome (a crash between two writes) take that outcome. */
export async function settleCampaignRecipients(env: Env, projectId: string, campaignId: string): Promise<void> {
  const outcome = `(SELECT CASE m.status
       WHEN 'unknown' THEN 'unknown' WHEN 'bounced' THEN 'failed' WHEN 'complained' THEN 'failed'
       WHEN 'outbox' THEN 'sent' WHEN 'delivered' THEN 'sent' WHEN 'sent' THEN 'sent'
       WHEN 'handed' THEN 'handed' WHEN 'queued' THEN 'handed' END
     FROM messages m WHERE m.id = campaign_recipients.message_id)`;
  await env.DB.prepare(
    `UPDATE campaign_recipients SET status = ${outcome}
     WHERE project_id = ? AND campaign_id = ? AND status = 'queued' AND ${outcome} IS NOT NULL`,
  )
    .bind(projectId, campaignId)
    .run();
}

/**
 * The state of a newsletter after a round, from its recipients. Cancelled stays cancelled, and a newsletter that was
 * queued anew during the round is left to the rounds that belong to it.
 */
export async function closeCampaignRound(
  env: Env,
  projectId: string,
  campaign: Pick<CampaignRow, "id" | "queued_at">,
  at: string,
): Promise<{ status: CampaignRow["status"]; left: number }> {
  const waiting = `(SELECT COUNT(*) FROM campaign_recipients r
       WHERE r.project_id = campaigns.project_id AND r.campaign_id = campaigns.id AND r.status = 'queued')`;
  const [, read] = await env.DB.batch<{ status: CampaignRow["status"]; n: number }>([
    env.DB.prepare(
      `UPDATE campaigns SET sent_count = c.sent, failed_count = c.failed, updated_at = ?1,
         status = CASE WHEN campaigns.status = 'cancelled' THEN 'cancelled' WHEN c.waiting > 0 THEN 'sending' ELSE 'sent' END,
         sent_at = CASE WHEN campaigns.status = 'cancelled' OR c.waiting > 0 THEN campaigns.sent_at ELSE ?1 END
       FROM (SELECT COALESCE(SUM(status IN ('handed', 'sent')), 0) AS sent, COALESCE(SUM(status = 'failed'), 0) AS failed,
               COALESCE(SUM(status = 'queued'), 0) AS waiting
             FROM campaign_recipients WHERE project_id = ?2 AND campaign_id = ?3) c
       WHERE campaigns.project_id = ?2 AND campaigns.id = ?3 AND campaigns.queued_at IS ?4`,
    ).bind(at, projectId, campaign.id, campaign.queued_at),
    env.DB.prepare(`SELECT status, ${waiting} AS n FROM campaigns WHERE project_id = ? AND id = ?`)
      .bind(projectId, campaign.id),
  ]);
  const row = read?.results?.[0];
  return { status: row?.status ?? "cancelled", left: row?.n ?? 0 };
}

/** Nobody to mail: unsubscribed, suppressed or opted out since the newsletter was queued. */
export async function skipCampaignRecipients(
  env: Env,
  projectId: string,
  campaignId: string,
  subscriberIds: string[],
): Promise<void> {
  if (!subscriberIds.length) return;
  await env.DB.prepare(
    `UPDATE campaign_recipients SET status = 'skipped'
     WHERE project_id = ? AND campaign_id = ? AND status = 'queued'
       AND subscriber_id IN (SELECT value FROM json_each(?))
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = campaign_recipients.message_id AND m.status = 'sending')`,
  )
    .bind(projectId, campaignId, JSON.stringify(subscriberIds))
    .run();
}

/** A message about to be sent, and what the round read about this person before: the claim holds only if it still is so. */
export interface CampaignClaimItem extends NewSendingMessage {
  /** The recipient's message so far: null for nobody mailed yet, the same as `id` for a repeat. */
  previousMessageId: string | null;
  /** Repeats only: when the last try ended. */
  retryOf?: string;
}

/**
 * The 7.6 guard, written before the mails of one chunk go out, in one transaction. Returns the ids of the messages this
 * round may send: not of people whom another round has claimed since they were read, and of nobody once the newsletter
 * was cancelled, queued anew or rescheduled. With `allOrNone`, repeats are claimed together or not at all.
 */
export async function claimCampaignMessages(
  env: Env,
  input: {
    projectId: string;
    campaign: Pick<CampaignRow, "id" | "queued_at" | "scheduled_at">;
    messages: CampaignClaimItem[];
    allOrNone: boolean;
    at: string;
  },
): Promise<Set<string>> {
  const { projectId, campaign, at } = input;
  const rows = input.messages.map((m) => {
    const to = m.toAddress.trim().toLowerCase();
    return { ...m, toAddress: to, toDomain: emailDomain(to) };
  });
  const ids = rows.map((m) => m.id);
  const fresh = rows.filter((m) => !m.retryOf);
  const repeats = rows.filter((m) => m.retryOf);
  const live = "c.status IN ('queued', 'sending') AND c.queued_at IS ? AND c.scheduled_at IS ?";
  const liveArgs = [campaign.queued_at, campaign.scheduled_at];
  const stmts: D1PreparedStatement[] = [statsOfStmt(env.DB, ids, -1)];
  const claims: number[] = [];
  if (fresh.length) {
    const list = JSON.stringify(fresh);
    claims.push(stmts.length);
    stmts.push(
      env.DB.prepare(
        `${withList({
          id: "id", category_id: "categoryId", subscriber_id: "subscriberId", sender_id: "senderId",
          connection_id: "connectionId", idempotency_key: "idempotencyKey", to_address: "toAddress",
          to_domain: "toDomain", subject: "subject", created_at: "createdAt", previous: "previousMessageId",
        })}
         INSERT INTO messages
           (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id, idempotency_key,
            status, attempts, to_address, to_domain, subject, created_at, updated_at)
         SELECT x.id, r.project_id, x.category_id, r.campaign_id, x.subscriber_id, x.sender_id, x.connection_id,
            x.idempotency_key, 'sending', 1, x.to_address, x.to_domain, x.subject, x.created_at, ?
         FROM x
         CROSS JOIN campaign_recipients r
           ON r.project_id = ? AND r.campaign_id = ? AND r.subscriber_id = x.subscriber_id
         JOIN campaigns c ON c.project_id = r.project_id AND c.id = r.campaign_id
         LEFT JOIN messages p ON p.id = r.message_id
         WHERE r.status = 'queued' AND r.message_id IS x.previous AND COALESCE(p.status, 'failed') = 'failed'
           AND ${live}
         RETURNING id`,
      ).bind(list, at, projectId, campaign.id, ...liveArgs),
      env.DB.prepare(
        `${withList({ id: "id", subscriber_id: "subscriberId" })}
         UPDATE campaign_recipients SET message_id = x.id FROM x
         WHERE campaign_recipients.project_id = ? AND campaign_recipients.campaign_id = ?
           AND campaign_recipients.subscriber_id = x.subscriber_id
           AND EXISTS (SELECT 1 FROM messages WHERE messages.id = x.id)`,
      ).bind(list, projectId, campaign.id),
    );
  }
  if (repeats.length) {
    // A repeat keeps its row and id. The key and `created_at`, which times the repeats, only change after a refusal.
    claims.push(stmts.length);
    stmts.push(
      env.DB.prepare(
        `${withList({
          id: "id", subscriber_id: "subscriberId", sender_id: "senderId", to_address: "toAddress",
          to_domain: "toDomain", subject: "subject", idempotency_key: "idempotencyKey", created_at: "createdAt",
          retry_of: "retryOf",
        })},
         ready AS MATERIALIZED (
           SELECT x.* FROM x
           CROSS JOIN messages m ON m.id = x.id
           JOIN campaign_recipients r
             ON r.project_id = ? AND r.campaign_id = ? AND r.subscriber_id = x.subscriber_id AND r.message_id = x.id
           JOIN campaigns c ON c.project_id = r.project_id AND c.id = r.campaign_id
           WHERE m.status = 'failed' AND m.updated_at = x.retry_of AND r.status = 'queued' AND ${live}
         )
         UPDATE messages SET status = 'sending', attempts = attempts + 1, error = NULL, sender_id = ready.sender_id,
           to_address = ready.to_address, to_domain = ready.to_domain, subject = ready.subject,
           idempotency_key = ready.idempotency_key, created_at = ready.created_at, updated_at = ?
         FROM ready WHERE messages.id = ready.id AND (SELECT COUNT(*) FROM ready) >= ?
         RETURNING id`,
      ).bind(
        JSON.stringify(repeats), projectId, campaign.id, ...liveArgs, at, input.allOrNone ? repeats.length : 1,
      ),
    );
  }
  stmts.push(
    env.DB.prepare(
      `UPDATE campaigns SET status = 'sending', updated_at = ?
       WHERE project_id = ? AND id = ? AND status = 'queued'
         AND EXISTS (SELECT 1 FROM messages WHERE id IN (SELECT value FROM json_each(?)) AND status = 'sending')`,
    ).bind(at, projectId, campaign.id, JSON.stringify(ids)),
    statsOfStmt(env.DB, ids, 1),
  );
  const done = await env.DB.batch<{ id: string }>(stmts);
  return new Set(claims.flatMap((i) => (done[i]?.results ?? []).map((row) => row.id)));
}

/**
 * Newsletter mails from before batches had a key of their own: the provider got a key made from the message keys, and
 * all messages of one round share `created_at`. Gives the failed ones among them the key their batch really had, so that
 * they can be repeated as that same batch.
 */
export async function adoptOldBatches(
  env: Env,
  projectId: string,
  campaignId: string,
  connectionId: string,
  createdAt: string,
  batchSize: number,
  batchKeyOf: (messageKeys: string[]) => Promise<string>,
): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT id, idempotency_key AS key FROM messages
     WHERE campaign_id = ? AND created_at = ? AND +project_id = ? AND +connection_id = ? ORDER BY rowid`,
  )
    .bind(campaignId, createdAt, projectId, connectionId)
    .all<{ id: string; key: string }>();
  const rows = (results ?? []).filter((row) => !row.key.includes("#"));
  const list: { id: string; key: string }[] = [];
  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize);
    const key = await batchKeyOf(batch.map((row) => row.key));
    batch.forEach((row, place) => list.push({ id: row.id, key: batchMessageKey(key, place) }));
  }
  await env.DB.prepare(
    `${withList({ id: "id", key: "key" })}
     UPDATE messages SET idempotency_key = x.key FROM x
     WHERE messages.id = x.id AND instr(messages.idempotency_key, '#') = 0`,
  )
    .bind(JSON.stringify(list))
    .run();
}

export interface CampaignSendOutcomeItem {
  messageId: string;
  subscriberId: string;
  ok: boolean;
  newStatus: "handed" | "outbox" | "failed" | "unknown";
  recipientStatus: "handed" | "sent" | "failed" | "queued" | "unknown";
  remoteId: string | null;
  error: string | null;
}

/** Prepared, but the round stopped before the request with this message in it was started. */
export interface CampaignUntriedItem {
  messageId: string;
  subscriberId: string;
  retry: CampaignRetryState | null;
}

/** Nobody waits for a newsletter that was cancelled in the meantime. */
const QUEUED_UNLESS_CANCELLED = `(SELECT CASE c.status WHEN 'cancelled' THEN 'skipped' ELSE 'queued' END FROM campaigns c
     WHERE c.project_id = campaign_recipients.project_id AND c.id = campaign_recipients.campaign_id)`;

/**
 * Post-send write, in one transaction: messages, recipients, statistics, latency and send counts. Stale recovery (7.6)
 * may have called these messages `unknown` in the meantime; what the provider answered counts for more. The untried are
 * put back as if they had not been picked. Every change to a recipient is tied to the message of this round, so nobody
 * is touched whom another round or the operator has handled since. It can be repeated when the answer of the database got
 * lost: only messages that still are as this round claimed them (`claimedAt`) are changed and counted, and mails that
 * went out only once.
 */
export async function finishCampaignBatchSend(
  env: Env,
  input: {
    projectId: string;
    campaignId: string;
    categoryId: string;
    connectionId: string;
    finishedAt: string;
    outcomes: CampaignSendOutcomeItem[];
    untried?: CampaignUntriedItem[];
    claimedAt: string;
    /** The claim itself failed and may or may not be stored. */
    undoClaim?: boolean;
    latencyMs?: number;
  },
): Promise<void> {
  const { projectId, campaignId, outcomes, claimedAt, finishedAt } = input;
  const untried = input.untried ?? [];
  if (!outcomes.length && !untried.length) return;
  const ids = [...outcomes, ...untried].map((x) => x.messageId);
  const stmts: D1PreparedStatement[] = [statsOfStmt(env.DB, ids, -1)];
  // As claimed, or given up by stale recovery in the meantime (a claim clears `error`, so that is its own mark). After a
  // failed claim, somebody given up may just as well be another round's.
  const givenUp = input.undoClaim ? "" : ` OR (%.status = 'unknown' AND %.error = '${INTERRUPTED}')`;
  const ours = (m: string) => `((%.status = 'sending' AND %.updated_at = ?)${givenUp})`.replaceAll("%", m);
  // A mail that went out is written down whatever others made of the message since, or somebody gets it twice. Once:
  // `handed_at` is set with it, and only then can the provider report a delivery or a bounce.
  const oursOrOut = (m: string) =>
    `(${ours(m)} OR (x.ok AND ${m}.handed_at IS NULL AND ${m}.status IN ('sending', 'failed', 'unknown')))`;

  if (outcomes.length) {
    const list = JSON.stringify(outcomes);
    const scopes = ["*", `conn:${input.connectionId}`, projectId, `${projectId}:${input.categoryId}`];
    // The messages change last: what comes before them looks at how they still are.
    stmts.push(
      env.DB.prepare(
        `${withList({ id: "messageId", ok: "ok" })}
         INSERT INTO send_counts (day, scope, sent)
         SELECT ?, s.value, COUNT(*) FROM x CROSS JOIN messages m ON m.id = x.id CROSS JOIN json_each(?) s
         WHERE x.ok AND ${oursOrOut("m")}
         GROUP BY s.value
         ON CONFLICT(day, scope) DO UPDATE SET sent = sent + excluded.sent`,
      ).bind(list, finishedAt.slice(0, 10), JSON.stringify([...new Set(scopes)]), claimedAt),
      env.DB.prepare(
        `${withList({ id: "messageId", subscriber_id: "subscriberId", status: "recipientStatus", ok: "ok" })}
         UPDATE campaign_recipients
         SET status = CASE x.status WHEN 'queued' THEN ${QUEUED_UNLESS_CANCELLED} ELSE x.status END
         FROM x CROSS JOIN messages m ON m.id = x.id
         WHERE campaign_recipients.project_id = ? AND campaign_recipients.campaign_id = ?
           AND campaign_recipients.subscriber_id = x.subscriber_id AND campaign_recipients.message_id = x.id
           AND ${oursOrOut("m")}`,
      ).bind(list, projectId, campaignId, claimedAt),
      env.DB.prepare(
        `${withList({ id: "messageId", status: "newStatus", remote_id: "remoteId", error: "error", ok: "ok" })}
         UPDATE messages
         SET status = x.status, remote_id = COALESCE(x.remote_id, messages.remote_id), error = x.error,
             handed_at = CASE WHEN x.ok THEN ? ELSE messages.handed_at END, updated_at = ?
         FROM x WHERE messages.id = x.id AND ${oursOrOut("messages")}`,
      ).bind(list, finishedAt, finishedAt, claimedAt),
    );
  }

  if (untried.length) {
    // A first try leaves no trace; a repeat goes back to how its last try ended.
    const rows = withList({
      id: "messageId", subscriber_id: "subscriberId", updated_at: "retry.updatedAt", error: "retry.error",
    });
    const list = JSON.stringify(untried);
    stmts.push(
      env.DB.prepare(
        `${rows}
         UPDATE campaign_recipients
         SET message_id = CASE WHEN x.updated_at IS NULL THEN NULL ELSE campaign_recipients.message_id END,
             status = CASE campaign_recipients.status WHEN 'unknown' THEN ${QUEUED_UNLESS_CANCELLED} ELSE campaign_recipients.status END
         FROM x CROSS JOIN messages m ON m.id = x.id
         WHERE campaign_recipients.project_id = ? AND campaign_recipients.campaign_id = ?
           AND campaign_recipients.subscriber_id = x.subscriber_id AND campaign_recipients.message_id = x.id
           AND ${ours("m")}`,
      ).bind(list, projectId, campaignId, claimedAt),
      env.DB.prepare(
        `${rows}
         DELETE FROM messages
         WHERE id IN (SELECT id FROM x WHERE updated_at IS NULL) AND ${ours("messages")}`,
      ).bind(list, claimedAt),
      env.DB.prepare(
        `${rows}
         UPDATE messages SET status = 'failed', attempts = attempts - 1, error = x.error, updated_at = x.updated_at
         FROM x
         WHERE messages.id = x.id AND x.updated_at IS NOT NULL AND ${ours("messages")}`,
      ).bind(list, claimedAt),
    );
  }
  stmts.push(
    statsOfStmt(env.DB, ids, 1),
    // Another round may have ended the newsletter while these people were `unknown`. The next round counts it anew.
    env.DB.prepare(
      `UPDATE campaigns SET status = 'sending', sent_at = NULL, updated_at = ?
       WHERE project_id = ? AND id = ? AND status = 'sent' AND EXISTS (
         SELECT 1 FROM campaign_recipients r
         WHERE r.project_id = campaigns.project_id AND r.campaign_id = campaigns.id AND r.status = 'queued')`,
    ).bind(finishedAt, projectId, campaignId),
  );

  if (input.latencyMs !== undefined && outcomes.some((o) => o.ok)) {
    stmts.push(
      latencySampleStmt(
        env.DB,
        bucketHour(finishedAt),
        projectId,
        input.connectionId,
        "created_to_handed",
        input.latencyMs,
      ),
    );
  }

  await env.DB.batch(stmts);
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

/**
 * Transition stale 'sending' messages, their recipients and the statistics to 'unknown', in one transaction. Not the
 * ones claimed anew since they were read: those are being mailed right now.
 */
export async function markMessagesUnknown(
  env: Env,
  messages: MessageRow[],
  staleBeforeIso: string,
  at = now(),
): Promise<void> {
  if (!messages.length) return;
  const ids = messages.map((m) => m.id);
  const list = JSON.stringify(ids);
  await env.DB.batch([
    statsOfStmt(env.DB, ids, -1),
    env.DB.prepare(
      `UPDATE messages SET status = 'unknown', error = COALESCE(error, '${INTERRUPTED}'), updated_at = ?
       WHERE id IN (SELECT value FROM json_each(?)) AND status = 'sending' AND updated_at < ?`,
    ).bind(at, list, staleBeforeIso),
    // Only the recipient that still belongs to this message: somebody may have been mailed again since.
    env.DB.prepare(
      `UPDATE campaign_recipients SET status = 'unknown'
       FROM messages m
       WHERE m.id IN (SELECT value FROM json_each(?)) AND +m.status = 'unknown'
         AND campaign_recipients.project_id = m.project_id AND campaign_recipients.campaign_id = m.campaign_id
         AND campaign_recipients.subscriber_id = m.subscriber_id AND campaign_recipients.message_id = m.id`,
    ).bind(list),
    statsOfStmt(env.DB, ids, 1),
  ]);
}

/**
 * Mark a single in-flight or failed non-campaign message as 'unknown' (may have arrived),
 * updating message_stats in the same transaction. Never overwrites handed/sent/delivered/bounced/complained.
 */
export async function markMessageUnknownById(
  env: Env,
  id: string,
  error: string | null,
  at = now(),
): Promise<boolean> {
  const ids = [id];
  const [, upd] = await env.DB.batch([
    statsOfStmt(env.DB, ids, -1),
    env.DB.prepare(
      `UPDATE messages
       SET status = 'unknown', error = COALESCE(?, error, '${INTERRUPTED}'), updated_at = ?
       WHERE id = ? AND status IN ('sending', 'failed')`,
    ).bind(error, at, id),
    statsOfStmt(env.DB, ids, 1),
  ]);
  return (upd?.meta.changes ?? 0) > 0;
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
          m.project_id,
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

/**
 * Three failures in a row for one address, across any project, suppress it (section 9.8). Only messages the provider
 * took (`remote_id`) count: a provider that is down or refuses the key fails every address, and says nothing about them.
 */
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
       WHERE to_address = ? AND remote_id IS NOT NULL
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

  stmts.push(
    env.DB.prepare(
      `UPDATE sequence_enrollments
       SET status = 'exited', next_due_at = NULL, ended_at = ?, end_reason = 'suppressed'
       WHERE status IN ('active', 'paused')
         AND EXISTS (
           SELECT 1 FROM subscribers s
           WHERE s.project_id = sequence_enrollments.project_id
             AND s.id = sequence_enrollments.subscriber_id
             AND s.email = ?
         )`,
    ).bind(at, normalized),
  );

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
  layout_id?: string | null;
  priority: Priority;
  queued_at: string | null;
  scheduled_at?: string | null;
  status?: "queued" | "sending";
  total?: number;
  sent_count?: number;
  failed_count?: number;
  updated_at?: string;
  due?: "fresh" | "waiting";
}

/** Active projects that have at least one open campaign, used to evaluate send windows before listing due campaigns. */
export async function listProjectsWithOpenCampaigns(env: Env): Promise<{ id: string; config: string }[]> {
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.config FROM projects p WHERE p.status = 'active' AND EXISTS (
       SELECT 1 FROM campaigns c WHERE c.project_id = p.id AND c.status IN ('queued', 'sending'))`,
  ).all<{ id: string; config: string }>();
  return results ?? [];
}

/**
 * List campaigns that have work to do right now: untried recipients (`fresh`), retries that are due or closing work
 * (`waiting`), excluding recipients currently `sending` or `recipient_busy` within the cooldown window.
 */
export async function listDueCampaigns(
  env: Env,
  opts: { nowIso: string; busySince: string; closedProjects?: string[]; onlyClosed?: boolean; limit?: number },
): Promise<PendingCampaignItem[]> {
  const waiting = `FROM campaign_recipients r LEFT JOIN messages m ON m.id = r.message_id
        WHERE r.project_id = c.project_id AND r.campaign_id = c.id AND r.status = 'queued'`;
  const closed = JSON.stringify(opts.closedProjects ?? []);
  const { results } = await env.DB.prepare(
    `SELECT * FROM (
       SELECT c.project_id, c.id, c.category_id, c.layout_id, COALESCE(cat.priority, 'normal') AS priority, c.queued_at, c.scheduled_at,
         c.status, c.total, c.sent_count, c.failed_count, c.updated_at,
         CASE WHEN EXISTS (SELECT 1 ${waiting} AND m.id IS NULL) THEN 'fresh'
           WHEN EXISTS (SELECT 1 ${waiting} AND m.status <> 'sending'
             AND NOT (m.status = 'failed' AND m.updated_at > ?2
               AND (COALESCE(m.error, '') = 'recipient_busy' OR COALESCE(m.error, '') LIKE 'recipient_busy:%')))
           THEN 'waiting'
           WHEN NOT EXISTS (SELECT 1 FROM campaign_recipients r
             WHERE r.project_id = c.project_id AND r.campaign_id = c.id AND r.status = 'queued') THEN 'waiting'
         END AS due
       FROM campaigns c
       JOIN projects p ON p.id = c.project_id
       LEFT JOIN categories cat ON cat.project_id = c.project_id AND cat.id = c.category_id
       WHERE p.status = 'active' AND c.status IN ('queued', 'sending')
         AND (c.scheduled_at IS NULL OR c.scheduled_at <= ?1)
         AND c.project_id ${opts.onlyClosed ? "IN" : "NOT IN"} (SELECT value FROM json_each(?3))
     ) WHERE due IS NOT NULL
     ORDER BY updated_at, queued_at, id LIMIT ?4`,
  )
    .bind(opts.nowIso, opts.busySince, closed, opts.limit ?? 500)
    .all<PendingCampaignItem>();
  return results ?? [];
}

export interface UncertainMails {
  project_id: string;
  category_id: string;
  campaign_id: string;
  /** The mails of one request, to be repeated together. Empty: mails sent one by one. */
  batch: string;
  n: number;
  /**
   * 1: this campaign repeated mails for over an hour without a clear answer and then gave them up, and no newer mail of it
   * got through since. Whoever was refused in the end (`lastTry` and a code of their own) got a clear answer.
   */
  gave_up: number;
}

/**
 * Mails of all open campaigns on a connection that may have arrived and still are to be repeated: failed since `since`,
 * with an error that does not say the provider took nothing. Starts from the few failed messages of that time. Projects
 * that are not active send nothing, so their mails do not count.
 */
export async function countUncertainMails(
  env: Env,
  input: { connectionId: string; since: string; notTakenCodes: string[]; lastTry: string },
): Promise<UncertainMails[]> {
  const { results } = await env.DB.prepare(
    `WITH uncertain AS MATERIALIZED (
       SELECT m.project_id, m.category_id, m.campaign_id,
         substr(m.idempotency_key, 1, instr(m.idempotency_key, '#')) AS batch, COUNT(*) AS n, MIN(m.created_at) AS first_at
       FROM messages m
       CROSS JOIN campaign_recipients r
         ON r.project_id = m.project_id AND r.campaign_id = m.campaign_id AND r.subscriber_id = m.subscriber_id
        AND r.message_id = m.id AND r.status = 'queued'
       CROSS JOIN campaigns c ON c.project_id = m.project_id AND c.id = m.campaign_id AND c.status IN ('queued', 'sending')
       CROSS JOIN projects p ON p.id = m.project_id AND p.status = 'active'
       WHERE m.status = 'failed' AND m.created_at >= ?1 AND +m.connection_id = ?2
         AND substr(COALESCE(m.error, ''), 1, instr(COALESCE(m.error, '') || ':', ':') - 1) NOT IN (SELECT value FROM json_each(?3))
       GROUP BY m.project_id, m.category_id, m.campaign_id, batch
     ), given_up AS MATERIALIZED (
       SELECT o.project_id, o.campaign_id, (
         SELECT MAX(f.updated_at) FROM campaign_recipients g CROSS JOIN messages f ON f.id = g.message_id
         WHERE g.project_id = o.project_id AND g.campaign_id = o.campaign_id AND g.status = 'failed'
           AND f.status = 'failed' AND f.created_at < ?1 AND julianday(f.updated_at) - julianday(f.created_at) > 1.0 / 24
           AND (instr(COALESCE(f.error, ''), ?4) = 0
             OR EXISTS (SELECT 1 FROM json_each(?3) WHERE instr(f.error, ?4 || value) > 0))
       ) AS last_at
       FROM (SELECT DISTINCT project_id, campaign_id FROM uncertain) o
     ), stuck AS MATERIALIZED (
       SELECT o.project_id, o.campaign_id FROM given_up o
       WHERE o.last_at IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM messages h
         WHERE h.campaign_id = o.campaign_id AND h.created_at > o.last_at AND +h.project_id = o.project_id
           AND h.handed_at IS NOT NULL)
     )
     SELECT u.project_id, u.category_id, u.campaign_id, u.batch, u.n,
       EXISTS (SELECT 1 FROM stuck s WHERE s.project_id = u.project_id AND s.campaign_id = u.campaign_id) AS gave_up
     FROM uncertain u ORDER BY u.first_at`,
  )
    .bind(input.since, input.connectionId, JSON.stringify(input.notTakenCodes), input.lastTry)
    .all<UncertainMails>();
  return results ?? [];
}

/** Record that the timer visited an open campaign so campaigns that throw or time out still move to the back. */
export async function markCampaignVisited(env: Env, projectId: string, campaignIds: string[], at: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE campaigns SET updated_at = ? WHERE project_id = ? AND id IN (SELECT value FROM json_each(?))
       AND status IN ('queued', 'sending')`,
  )
    .bind(at, projectId, JSON.stringify(campaignIds))
    .run();
}

// --- Email dashboard data & API (H17, design/21.9/21.10) ------------------
// Read-only apart from retention + resend helpers. Queries accept an
// optional project filter; project routes always pass one (clash-tested).

export interface DashboardFilter {
  fromIso: string;
  toIso: string;
  projectId?: string;
  categoryId?: string;
  type?: string;
  connectionId?: string;
  campaignId?: string;
}

export interface DashboardFigures {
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
}

const HANDED_STATUSES = [
  "handed",
  "outbox",
  "sent",
  "delivered",
  "bounced",
  "complained",
  "failed",
  "unknown",
] as const;

function dashRate(num: number, den: number): number {
  return den > 0 ? Math.round((num / den) * 10000) / 10000 : 0;
}

/** Conditions (no WHERE keyword) for message_stats alias s. */
function rollupConds(f: DashboardFilter, withPeriod = true): { conds: string[]; args: unknown[] } {
  const conds: string[] = [];
  const args: unknown[] = [];
  if (withPeriod) { conds.push("s.bucket_hour >= ?", "s.bucket_hour < ?"); args.push(f.fromIso, f.toIso); }
  if (f.projectId) { conds.push("s.project_id = ?"); args.push(f.projectId); }
  if (f.categoryId) { conds.push("s.category_id = ?"); args.push(f.categoryId); }
  if (f.connectionId) { conds.push("s.connection_id = ?"); args.push(f.connectionId); }
  if (f.type) { conds.push("c.type = ?"); args.push(f.type); }
  return { conds, args };
}

function whereOf(conds: string[]): string {
  return conds.length ? `WHERE ${conds.join(" AND ")}` : "";
}

function rollupJoin(f: DashboardFilter): string {
  return f.type ? "JOIN categories c ON c.project_id = s.project_id AND c.id = s.category_id" : "";
}

/** Conditions+args for messages alias m (period-bound). */
function messageConds(f: DashboardFilter): { conds: string[]; args: unknown[] } {
  const conds: string[] = ["m.created_at >= ?", "m.created_at < ?"];
  const args: unknown[] = [f.fromIso, f.toIso];
  if (f.projectId) { conds.push("m.project_id = ?"); args.push(f.projectId); }
  if (f.categoryId) { conds.push("m.category_id = ?"); args.push(f.categoryId); }
  if (f.connectionId) { conds.push("m.connection_id = ?"); args.push(f.connectionId); }
  if (f.campaignId) { conds.push("m.campaign_id = ?"); args.push(f.campaignId); }
  if (f.type) { conds.push("c.type = ?"); args.push(f.type); }
  return { conds, args };
}

function messageJoin(f: DashboardFilter): string {
  return f.type ? "JOIN categories c ON c.project_id = m.project_id AND c.id = m.category_id" : "";
}

/** Status counts for a period+filters. The rollup cannot express campaign, so that filter reads messages. */
export async function getDashboardStatusCounts(env: Env, f: DashboardFilter): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  if (f.campaignId) {
    const { conds, args } = messageConds(f);
    const { results } = await env.DB.prepare(
      `SELECT m.status AS status, COUNT(*) AS n FROM messages m ${messageJoin(f)} ${whereOf(conds)} GROUP BY m.status`,
    ).bind(...args).all<{ status: string; n: number }>();
    for (const r of results ?? []) counts[r.status] = r.n;
    return counts;
  }
  const { conds, args } = rollupConds(f);
  const { results } = await env.DB.prepare(
    `SELECT s.status AS status, SUM(s.count) AS n FROM message_stats s ${rollupJoin(f)} ${whereOf(conds)} GROUP BY s.status`,
  ).bind(...args).all<{ status: string; n: number | null }>();
  for (const r of results ?? []) counts[r.status] = r.n ?? 0;
  return counts;
}

async function dashboardBounceKinds(env: Env, f: DashboardFilter): Promise<{ hard: number; soft: number }> {
  const clauses = ["e.created_at >= ?", "e.created_at < ?", "e.type = 'bounced'"];
  const args: unknown[] = [f.fromIso, f.toIso];
  if (f.projectId) { clauses.push("e.project_id = ?"); args.push(f.projectId); }
  if (f.connectionId) { clauses.push("e.connection_id = ?"); args.push(f.connectionId); }
  if (f.campaignId) { clauses.push("EXISTS (SELECT 1 FROM messages m WHERE m.id = e.message_id AND m.campaign_id = ?)"); args.push(f.campaignId); }
  if (f.categoryId) { clauses.push("EXISTS (SELECT 1 FROM messages m WHERE m.id = e.message_id AND m.category_id = ?)"); args.push(f.categoryId); }
  if (f.type) { clauses.push("EXISTS (SELECT 1 FROM messages m JOIN categories c ON c.project_id = m.project_id AND c.id = m.category_id WHERE m.id = e.message_id AND c.type = ?)"); args.push(f.type); }
  const row = await env.DB.prepare(
    `SELECT SUM(CASE WHEN bounce_kind = 'hard' THEN 1 ELSE 0 END) AS hard, SUM(CASE WHEN bounce_kind = 'soft' THEN 1 ELSE 0 END) AS soft FROM delivery_events e WHERE ${clauses.join(" AND ")}`,
  ).bind(...args).first<{ hard: number | null; soft: number | null }>();
  return { hard: row?.hard ?? 0, soft: row?.soft ?? 0 };
}

export async function getDashboardFigures(env: Env, f: DashboardFilter): Promise<DashboardFigures> {
  const counts = await getDashboardStatusCounts(env, f);
  const handed = HANDED_STATUSES.reduce((sum, s) => sum + (counts[s] ?? 0), 0);
  const delivered = counts["delivered"] ?? 0;
  const complaints = counts["complained"] ?? 0;
  const kinds = await dashboardBounceKinds(env, f);
  const bounced = kinds.hard + kinds.soft;

  // In-flight is a current snapshot (not period-bound), read from the rollup over all buckets.
  const inFlight = { pending: 0, sending: 0, queued: 0 };
  const applyInFlight = (status: string, n: number) => {
    if (status === "pending") inFlight.pending = n;
    else if (status === "sending") inFlight.sending = n;
    else if (status === "queued") inFlight.queued = n;
  };
  if (f.campaignId) {
    const clauses = ["m.status IN ('pending','sending','queued')", "m.campaign_id = ?"];
    const args: unknown[] = [f.campaignId];
    if (f.projectId) { clauses.push("m.project_id = ?"); args.push(f.projectId); }
    const { results } = await env.DB.prepare(
      `SELECT m.status AS status, COUNT(*) AS n FROM messages m WHERE ${clauses.join(" AND ")} GROUP BY m.status`,
    ).bind(...args).all<{ status: string; n: number }>();
    for (const r of results ?? []) applyInFlight(r.status, r.n);
  } else {
    const { conds, args } = rollupConds(f, false);
    conds.push("s.status IN ('pending','sending','queued')");
    const { results } = await env.DB.prepare(
      `SELECT s.status AS status, SUM(s.count) AS n FROM message_stats s ${rollupJoin(f)} ${whereOf(conds)} GROUP BY s.status`,
    ).bind(...args).all<{ status: string; n: number | null }>();
    for (const r of results ?? []) applyInFlight(r.status, r.n ?? 0);
  }

  const supClauses = ["created_at >= ?", "created_at < ?"];
  const supArgs: unknown[] = [f.fromIso, f.toIso];
  if (f.projectId) { supClauses.push("project_id = ?"); supArgs.push(f.projectId); }
  const supRow = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM suppressions WHERE ${supClauses.join(" AND ")}`,
  ).bind(...supArgs).first<{ n: number }>();

  return {
    handed,
    delivered,
    delivery_rate: dashRate(delivered, handed),
    bounced_hard: kinds.hard,
    bounced_soft: kinds.soft,
    bounced,
    bounce_rate: dashRate(bounced, handed),
    complaints,
    complaint_rate: dashRate(complaints, handed),
    failed: counts["failed"] ?? 0,
    unknown: counts["unknown"] ?? 0,
    in_flight: inFlight,
    suppressions_added: supRow?.n ?? 0,
  };
}

export interface DashboardSeriesPoint { bucket: string; status: string; count: number; }

/**
 * Volume series: hourly for short periods, daily for longer (21.2). Counts the same messages as the
 * "Handed" headline figure (HANDED_STATUSES, same period and filters), so the chart total always equals
 * it; in-flight messages (pending, sending, queued) are a separate snapshot figure and are not charted.
 */
export async function getDashboardSeries(env: Env, f: DashboardFilter, granularity: "hour" | "day"): Promise<DashboardSeriesPoint[]> {
  const handedIn = `(${HANDED_STATUSES.map(() => "?").join(", ")})`;
  if (f.campaignId) {
    const mBucket = granularity === "hour" ? "substr(m.created_at, 1, 13) || ':00:00Z'" : "substr(m.created_at, 1, 10)";
    const { conds, args } = messageConds(f);
    conds.push(`m.status IN ${handedIn}`);
    args.push(...HANDED_STATUSES);
    const { results } = await env.DB.prepare(
      `SELECT ${mBucket} AS bucket, m.status AS status, COUNT(*) AS n FROM messages m ${messageJoin(f)} ${whereOf(conds)} GROUP BY bucket, m.status ORDER BY bucket ASC`,
    ).bind(...args).all<{ bucket: string; status: string; n: number }>();
    return (results ?? []).map((r) => ({ bucket: r.bucket, status: r.status, count: r.n }));
  }
  const bucketExpr = granularity === "hour" ? "substr(s.bucket_hour, 1, 13) || ':00:00Z'" : "substr(s.bucket_hour, 1, 10)";
  const { conds, args } = rollupConds(f);
  conds.push(`s.status IN ${handedIn}`);
  args.push(...HANDED_STATUSES);
  const { results } = await env.DB.prepare(
    `SELECT ${bucketExpr} AS bucket, s.status AS status, SUM(s.count) AS n FROM message_stats s ${rollupJoin(f)} ${whereOf(conds)} GROUP BY bucket, s.status ORDER BY bucket ASC`,
  ).bind(...args).all<{ bucket: string; status: string; n: number | null }>();
  return (results ?? []).map((r) => ({ bucket: r.bucket, status: r.status, count: r.n ?? 0 }));
}

export interface DashboardLatencyRow {
  connection_id: string;
  kind: MessageLatencyKind;
  samples: number;
  p50: number | null;
  p95: number | null;
}

/** Latency percentiles from the bounded sample table (21.9): count + offset lookups only. */
export async function getDashboardLatency(env: Env, f: DashboardFilter): Promise<DashboardLatencyRow[]> {
  const clauses = ["bucket_hour >= ?", "bucket_hour < ?"];
  const args: unknown[] = [f.fromIso, f.toIso];
  if (f.projectId) { clauses.push("project_id = ?"); args.push(f.projectId); }
  if (f.connectionId) { clauses.push("connection_id = ?"); args.push(f.connectionId); }
  const where = clauses.join(" AND ");
  const { results } = await env.DB.prepare(
    `SELECT connection_id, kind, COUNT(*) AS n FROM message_latency WHERE ${where} GROUP BY connection_id, kind`,
  ).bind(...args).all<{ connection_id: string; kind: MessageLatencyKind; n: number }>();
  const out: DashboardLatencyRow[] = [];
  for (const g of results ?? []) {
    const percentile = async (p: number): Promise<number | null> => {
      const offset = Math.min(g.n - 1, Math.floor(p * g.n));
      const row = await env.DB.prepare(
        `SELECT ms FROM message_latency WHERE ${where} AND connection_id = ? AND kind = ? ORDER BY ms ASC LIMIT 1 OFFSET ?`,
      ).bind(...args, g.connection_id, g.kind, offset).first<{ ms: number }>();
      return row?.ms ?? null;
    };
    out.push({ connection_id: g.connection_id, kind: g.kind, samples: g.n, p50: await percentile(0.5), p95: await percentile(0.95) });
  }
  return out;
}

export interface DashboardBreakdownRow {
  key: string;
  label?: string;
  project_id?: string;
  project_name?: string;
  handed: number;
  delivered: number;
  failed: number;
  bounced: number;
  complained: number;
}

function breakdownFromRows(rows: { key: string; status: string; n: number | null }[]): DashboardBreakdownRow[] {
  const byKey = new Map<string, DashboardBreakdownRow>();
  for (const r of rows) {
    if (r.key === null || r.key === "") continue;
    let row = byKey.get(r.key);
    if (!row) { row = { key: r.key, handed: 0, delivered: 0, failed: 0, bounced: 0, complained: 0 }; byKey.set(r.key, row); }
    const n = r.n ?? 0;
    if (r.status === "delivered") row.delivered += n;
    if (r.status === "failed") row.failed += n;
    if (r.status === "bounced") row.bounced += n;
    if (r.status === "complained") row.complained += n;
    if ((HANDED_STATUSES as readonly string[]).includes(r.status)) row.handed += n;
  }
  return [...byKey.values()].sort((a, b) => b.handed - a.handed);
}

/** Breakdowns by connection/project/category/type (rollup) and by campaign/domain (messages). */
export async function getDashboardBreakdowns(env: Env, f: DashboardFilter) {
  const rollupBreakdown = async (keyExpr: string, join: string) => {
    if (f.campaignId) return [] as DashboardBreakdownRow[];
    const { conds, args } = rollupConds(f);
    const { results } = await env.DB.prepare(
      `SELECT ${keyExpr} AS key, s.status AS status, SUM(s.count) AS n FROM message_stats s ${join} ${whereOf(conds)} GROUP BY key, s.status`,
    ).bind(...args).all<{ key: string; status: string; n: number | null }>();
    return breakdownFromRows(results ?? []);
  };
  const byConnection = await rollupBreakdown("s.connection_id", rollupJoin(f));
  const byProject = await rollupBreakdown("s.project_id", rollupJoin(f));
  const byCategory = await rollupBreakdown("s.category_id", rollupJoin(f));
  let byType: DashboardBreakdownRow[] = [];
  if (!f.campaignId) {
    const { conds, args } = rollupConds({ ...f, type: undefined });
    const { results } = await env.DB.prepare(
      `SELECT c.type AS key, s.status AS status, SUM(s.count) AS n FROM message_stats s JOIN categories c ON c.project_id = s.project_id AND c.id = s.category_id ${whereOf(conds)} GROUP BY key, s.status`,
    ).bind(...args).all<{ key: string; status: string; n: number | null }>();
    byType = breakdownFromRows(results ?? []);
  }
  const mc = messageConds(f);
  const msgBreakdown = async (keyExpr: string, extraCond: string) => {
    const conds = [...mc.conds, extraCond];
    const { results } = await env.DB.prepare(
      `SELECT ${keyExpr} AS key, m.status AS status, COUNT(*) AS n FROM messages m ${messageJoin(f)} ${whereOf(conds)} GROUP BY key, m.status`,
    ).bind(...mc.args).all<{ key: string; status: string; n: number | null }>();
    return breakdownFromRows(results ?? []);
  };
  const byCampaign = (await msgBreakdown("m.campaign_id", "m.campaign_id IS NOT NULL")).slice(0, 20);
  if (byCampaign.length) {
    const metaById = new Map<string, { id: string; subject: string; project_id: string; project_name: string | null }>();
    for (const chunk of chunkForIn(byCampaign.map((r) => r.key), 0)) {
      const { results: campRows } = await env.DB.prepare(
        `SELECT c.id, c.subject, c.project_id, p.name AS project_name
         FROM campaigns c
         LEFT JOIN projects p ON p.id = c.project_id
         WHERE c.id IN (${sqlPlaceholders(chunk.length, ", ")})`,
      )
        .bind(...chunk)
        .all<{ id: string; subject: string; project_id: string; project_name: string | null }>();
      for (const c of campRows ?? []) metaById.set(c.id, c);
    }
    for (const row of byCampaign) {
      const meta = metaById.get(row.key);
      if (meta) {
        row.label = meta.subject || row.key;
        row.project_id = meta.project_id;
        row.project_name = meta.project_name || meta.project_id;
      }
    }
  }
  const byDomain = await msgBreakdown("m.to_domain", "m.to_domain IS NOT NULL AND m.to_domain <> ''");
  return {
    by_connection: byConnection,
    by_project: byProject,
    by_category: byCategory,
    by_type: byType,
    by_campaign: byCampaign,
    by_domain: byDomain.slice(0, 20),
  };
}

export interface DashboardMessagesPage {
  rows: MessageRow[];
  nextCursor: string | null;
}

function encodeCursor(createdAt: string, id: string): string {
  return `${createdAt}|${id}`;
}
function decodeCursor(cursor: string): { createdAt: string; id: string } | null {
  const idx = cursor.indexOf("|");
  if (idx <= 0) return null;
  return { createdAt: cursor.slice(0, idx), id: cursor.slice(idx + 1) };
}

/** Message log with keyset pagination (newest first) and search (21.3). */
export async function listDashboardMessages(
  env: Env,
  f: DashboardFilter & { state?: string; q?: string; cursor?: string | null; limit?: number },
): Promise<DashboardMessagesPage> {
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
  const { conds, args } = messageConds(f);
  if (f.state) { conds.push("m.status = ?"); args.push(f.state); }
  const q = f.q?.trim();
  if (q) {
    conds.push("(m.to_address LIKE ? OR m.subject LIKE ? OR m.id = ? OR m.remote_id = ? OR m.idempotency_key = ?)");
    const like = `%${q}%`;
    args.push(like, like, q, q, q);
  }
  const cursor = f.cursor ? decodeCursor(f.cursor) : null;
  if (cursor) {
    conds.push("(m.created_at < ? OR (m.created_at = ? AND m.id < ?))");
    args.push(cursor.createdAt, cursor.createdAt, cursor.id);
  }
  const { results } = await env.DB.prepare(
    `SELECT m.* FROM messages m ${messageJoin(f)} ${whereOf(conds)} ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
  ).bind(...args, limit + 1).all<MessageRow>();
  const rows = (results ?? []) as MessageRow[];
  const nextCursor = rows.length > limit ? encodeCursor(rows[limit - 1]!.created_at, rows[limit - 1]!.id) : null;
  return { rows: rows.slice(0, limit), nextCursor };
}

export interface DashboardMessageDetail {
  message: MessageRow;
  events: DeliveryEventRow[];
  body: { html: string; text: string } | null;
}

/** Message detail drawer data (21.4). Body only exists for outbox/test sends. */
export async function getDashboardMessageDetail(env: Env, id: string, projectId?: string): Promise<DashboardMessageDetail | null> {
  const clauses = ["id = ?"];
  const args: unknown[] = [id];
  if (projectId) { clauses.push("project_id = ?"); args.push(projectId); }
  const message = await env.DB.prepare(`SELECT * FROM messages WHERE ${clauses.join(" AND ")}`).bind(...args).first<MessageRow>();
  if (!message) return null;
  const { results } = await env.DB.prepare(
    "SELECT * FROM delivery_events WHERE message_id = ? ORDER BY created_at ASC, id ASC",
  ).bind(id).all<DeliveryEventRow>();
  let body: { html: string; text: string } | null = null;
  const ids = [message.id, message.remote_id].filter(Boolean) as string[];
  for (const chunk of chunkForIn(ids, 1)) {
    const outbox = await env.DB.prepare(
      `SELECT html, text FROM mail_outbox WHERE project_id = ? AND id IN (${sqlPlaceholders(chunk.length, ", ")}) LIMIT 1`,
    ).bind(message.project_id, ...chunk).first<{ html: string; text: string }>();
    if (outbox) {
      body = { html: outbox.html, text: outbox.text };
      break;
    }
  }
  return { message, events: (results ?? []) as DeliveryEventRow[], body };
}

/** Live strip events (21.2): newest first without `after`, ascending newer-than with it. */
export async function listDashboardEvents(
  env: Env,
  opts: { afterId?: number; projectId?: string; limit?: number } = {},
): Promise<DeliveryEventRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (opts.projectId) { clauses.push("project_id = ?"); args.push(opts.projectId); }
  if (opts.afterId !== undefined) {
    clauses.push("id > ?"); args.push(opts.afterId);
    const { results } = await env.DB.prepare(
      `SELECT * FROM delivery_events ${whereOf(clauses)} ORDER BY id ASC LIMIT ?`,
    ).bind(...args, limit).all<DeliveryEventRow>();
    return (results ?? []) as DeliveryEventRow[];
  }
  const { results } = await env.DB.prepare(
    `SELECT * FROM delivery_events ${whereOf(clauses)} ORDER BY id DESC LIMIT ?`,
  ).bind(...args, limit).all<DeliveryEventRow>();
  return ((results ?? []) as DeliveryEventRow[]).reverse();
}

export interface ConnectionHealthRow {
  id: string;
  adapter: string;
  label: string;
  is_default: number;
  daily_cap: number | null;
  max_per_minute: number;
  status: string;
  fail_last_hour: number;
  ok_last_hour: number;
  failure_rate_last_hour: number;
  last_success_at: string | null;
  last_error: string | null;
  last_webhook_at: string | null;
  today_count: number;
  last_10_all_failed: boolean;
  state: "healthy" | "degraded" | "failing" | "untested";
}

/** Connection health cards (21.5) with the degraded/failing rules of 21.5. */
export async function getConnectionHealth(env: Env, opts: { projectId?: string; nowIso?: string } = {}): Promise<ConnectionHealthRow[]> {
  const nowIso = opts.nowIso ?? now();
  const nowMs = Date.parse(nowIso);
  const hourAgo = new Date(nowMs - 3_600_000).toISOString();
  const dayAgo = new Date(nowMs - 86_400_000).toISOString();
  const todayStart = `${nowIso.slice(0, 10)}T00:00:00.000Z`;
  const projCond = opts.projectId ? "AND m.project_id = ?" : "";
  const evProjCond = opts.projectId ? "AND e.project_id = ?" : "";
  const projArgs: unknown[] = opts.projectId ? [opts.projectId] : [];
  const connFilterWhere = opts.projectId
    ? `WHERE (
         c.is_default = 1
         OR EXISTS (SELECT 1 FROM messages m WHERE m.connection_id = c.id AND m.project_id = ?)
         OR EXISTS (SELECT 1 FROM delivery_events e WHERE e.connection_id = c.id AND e.project_id = ?)
         OR EXISTS (SELECT 1 FROM senders s WHERE s.connection_id = c.id AND s.project_id = ?)
       )`
    : "";
  const connFilterArgs: unknown[] = opts.projectId
    ? [opts.projectId, opts.projectId, opts.projectId]
    : [];
  const { results } = await env.DB.prepare(
    `SELECT
       c.id, c.adapter, c.label, c.is_default, c.daily_cap, c.max_per_minute, c.status,
       (SELECT COUNT(*) FROM messages m WHERE m.connection_id = c.id AND m.created_at >= ? ${projCond} AND m.status IN ('failed','bounced','complained')) AS fail_last_hour,
       (SELECT COUNT(*) FROM messages m WHERE m.connection_id = c.id AND m.created_at >= ? ${projCond} AND m.status IN ('sent','delivered','handed','outbox')) AS ok_last_hour,
       (SELECT MAX(delivered_at) FROM messages m WHERE m.connection_id = c.id ${projCond} AND m.status = 'delivered') AS last_success_at,
       (SELECT error FROM messages m WHERE m.connection_id = c.id ${projCond} AND m.status = 'failed' AND error IS NOT NULL ORDER BY created_at DESC LIMIT 1) AS last_error,
       (SELECT MAX(created_at) FROM delivery_events e WHERE e.connection_id = c.id ${evProjCond}) AS last_webhook_at,
       (SELECT COUNT(*) FROM messages m WHERE m.connection_id = c.id AND m.created_at >= ? ${projCond}) AS today_count
     FROM connections c
     ${connFilterWhere}
     ORDER BY c.id ASC`,
  ).bind(hourAgo, ...projArgs, hourAgo, ...projArgs, ...projArgs, ...projArgs, ...projArgs, todayStart, ...projArgs, ...connFilterArgs).all<Omit<ConnectionHealthRow, "failure_rate_last_hour" | "last_10_all_failed" | "state">>();
  const rows = (results ?? []) as Omit<ConnectionHealthRow, "failure_rate_last_hour" | "last_10_all_failed" | "state">[];
  const out: ConnectionHealthRow[] = [];
  for (const r of rows) {
    // Last 10 sends for this connection (project filter via messages join when scoped).
    const lastClauses = ["connection_id = ?"];
    const lastArgs: unknown[] = [r.id];
    if (opts.projectId) { lastClauses.push("project_id = ?"); lastArgs.push(opts.projectId); }
    const last10 = await env.DB.prepare(
      `SELECT status FROM messages WHERE ${lastClauses.join(" AND ")} ORDER BY created_at DESC LIMIT 10`,
    ).bind(...lastArgs).all<{ status: string }>();
    const statuses = (last10.results ?? []).map((x) => x.status);
    const last10AllFailed = statuses.length === 10 && statuses.every((s) => s === "failed" || s === "bounced" || s === "complained");
    const total1h = r.fail_last_hour + r.ok_last_hour;
    const failureRate = total1h > 0 ? Math.round((r.fail_last_hour / total1h) * 10000) / 10000 : 0;
    let state: ConnectionHealthRow["state"] = "healthy";
    if (r.today_count === 0 && !r.last_success_at && !r.last_webhook_at) state = "untested";
    else if (last10AllFailed) state = "failing";
    else if (failureRate > 0.05) state = "degraded";
    else if (!r.last_webhook_at || r.last_webhook_at < dayAgo) {
      // No webhook in 24h is degraded only when the adapter reports webhooks; the route
      // refines this with capabilities. Default here: degraded when sends exist but no webhook ever.
      if (r.last_webhook_at) state = "degraded";
    }
    out.push({ ...r, failure_rate_last_hour: failureRate, last_10_all_failed: last10AllFailed, state });
  }
  return out;
}

export interface RecipientDomainRow {
  domain: string;
  total: number;
  delivered: number;
  bounced: number;
  complained: number;
  delivery_rate: number;
  bounce_rate: number;
}

/** Recipient-domain delivery rates (21.6). */
export async function getRecipientDomainStats(env: Env, f: DashboardFilter): Promise<RecipientDomainRow[]> {
  const { conds, args } = messageConds(f);
  conds.push("m.to_domain IS NOT NULL AND m.to_domain <> ''");
  const { results } = await env.DB.prepare(
    `SELECT m.to_domain AS domain, COUNT(*) AS total,
       SUM(CASE WHEN m.status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
       SUM(CASE WHEN m.status = 'bounced' THEN 1 ELSE 0 END) AS bounced,
       SUM(CASE WHEN m.status = 'complained' THEN 1 ELSE 0 END) AS complained
     FROM messages m ${messageJoin(f)} ${whereOf(conds)} GROUP BY m.to_domain ORDER BY total DESC LIMIT 100`,
  ).bind(...args).all<{ domain: string; total: number; delivered: number | null; bounced: number | null; complained: number | null }>();
  return (results ?? []).map((r) => ({
    domain: r.domain,
    total: r.total,
    delivered: r.delivered ?? 0,
    bounced: r.bounced ?? 0,
    complained: r.complained ?? 0,
    delivery_rate: dashRate(r.delivered ?? 0, r.total),
    bounce_rate: dashRate(r.bounced ?? 0, r.total),
  }));
}

/** Sending domains in use with sender-check state (21.6, 11.1). */
export async function getSendingDomainStats(env: Env, projectId?: string): Promise<{ domain: string; senders: number; verified: number }[]> {
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (projectId) { clauses.push("project_id = ?"); args.push(projectId); }
  const { results } = await env.DB.prepare(
    `SELECT lower(substr(from_address, instr(from_address, '@') + 1)) AS domain, COUNT(*) AS senders,
       SUM(CASE WHEN check_status = 'ok' THEN 1 ELSE 0 END) AS verified
     FROM senders ${whereOf(clauses)} GROUP BY domain ORDER BY senders DESC`,
  ).bind(...args).all<{ domain: string; senders: number; verified: number | null }>();
  return (results ?? []).filter((r) => r.domain).map((r) => ({ domain: r.domain, senders: r.senders, verified: r.verified ?? 0 }));
}

export interface DashboardProblems {
  unknown_stuck: { count: number; oldest_at: string | null };
  series_failed: { count: number; oldest_at: string | null };
  connections: { id: string; label: string; state: string }[];
  high_bounce_rate: { scope: string; key: string; bounce_rate: number; handed: number }[];
  high_complaint_rate: { scope: string; key: string; complaint_rate: number; handed: number }[];
  stalled_campaigns: { project_id: string; project_name: string; campaign_id: string; subject: string; status: string; updated_at: string; open_since: string }[];
}

/** Problems list (21.8). Webhook signature rejections are not persisted anywhere, so they are not counted here. */
export async function getDashboardProblems(env: Env, opts: { projectId?: string; nowIso?: string } = {}): Promise<DashboardProblems> {
  const nowIso = opts.nowIso ?? now();
  const nowMs = Date.parse(nowIso);
  const weekAgo = new Date(nowMs - 7 * 86_400_000).toISOString();

  const unknownClauses = ["status = 'unknown'"];
  const unknownArgs: unknown[] = [];
  if (opts.projectId) { unknownClauses.push("project_id = ?"); unknownArgs.push(opts.projectId); }
  const unknownRow = await env.DB.prepare(
    `SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM messages WHERE ${unknownClauses.join(" AND ")}`,
  ).bind(...unknownArgs).first<{ n: number; oldest: string | null }>();

  const seriesFailClauses = ["status = 'failed'", "campaign_id IS NULL", "idempotency_key LIKE 'bydel:%:seq:%'", "updated_at >= ?"];
  const seriesFailArgs: unknown[] = [weekAgo];
  if (opts.projectId) { seriesFailClauses.push("project_id = ?"); seriesFailArgs.push(opts.projectId); }
  const seriesFailRow = await env.DB.prepare(
    `SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM messages WHERE ${seriesFailClauses.join(" AND ")}`,
  ).bind(...seriesFailArgs).first<{ n: number; oldest: string | null }>();

  const health = await getConnectionHealth(env, { projectId: opts.projectId, nowIso });
  const connections = health.filter((h) => h.state === "degraded" || h.state === "failing").map((h) => ({ id: h.id, label: h.label, state: h.state }));

  const rateProblems = async (groupExpr: string, scopeName: string) => {
    const clauses = ["s.bucket_hour >= ?", "s.bucket_hour < ?"];
    const args: unknown[] = [weekAgo, nowIso];
    if (opts.projectId) { clauses.push("s.project_id = ?"); args.push(opts.projectId); }
    const { results } = await env.DB.prepare(
      `SELECT ${groupExpr} AS key, s.status AS status, SUM(s.count) AS n FROM message_stats s WHERE ${clauses.join(" AND ")} GROUP BY key, s.status`,
    ).bind(...args).all<{ key: string; status: string; n: number | null }>();
    const perKey = new Map<string, Record<string, number>>();
    for (const r of results ?? []) {
      const rec = perKey.get(r.key) ?? {};
      rec[r.status] = r.n ?? 0;
      perKey.set(r.key, rec);
    }
    const bounce: DashboardProblems["high_bounce_rate"] = [];
    const complaint: DashboardProblems["high_complaint_rate"] = [];
    for (const [key, rec] of perKey) {
      const handed = HANDED_STATUSES.reduce((sum, s) => sum + (rec[s] ?? 0), 0);
      if (handed <= 0) continue;
      const bounceRate = (rec["bounced"] ?? 0) / handed;
      const complaintRate = (rec["complained"] ?? 0) / handed;
      if (bounceRate > 0.02) bounce.push({ scope: scopeName, key, bounce_rate: Math.round(bounceRate * 10000) / 10000, handed });
      if (complaintRate > 0.001) complaint.push({ scope: scopeName, key, complaint_rate: Math.round(complaintRate * 10000) / 10000, handed });
    }
    return { bounce, complaint };
  };
  const byProject = await rateProblems("s.project_id", "project");
  const byConn = await rateProblems("s.connection_id", "connection");

  const stallArgs: unknown[] = [weekAgo];
  const stallProjectFilter = opts.projectId ? " AND c.project_id = ?" : "";
  if (opts.projectId) stallArgs.push(opts.projectId);
  const { results: stalled } = await env.DB.prepare(
    `SELECT c.project_id, p.name AS project_name, c.id AS campaign_id, c.subject, c.status, c.updated_at,
       COALESCE(c.scheduled_at, c.queued_at) AS open_since
     FROM campaigns c JOIN projects p ON p.id = c.project_id
     WHERE c.status IN ('queued','sending')
       AND COALESCE(c.scheduled_at, c.queued_at) < ?1
       AND NOT EXISTS (
         SELECT 1 FROM messages m
         WHERE m.campaign_id = c.id AND m.project_id = c.project_id
           AND m.handed_at >= ?1
       )${stallProjectFilter}
     ORDER BY open_since LIMIT 50`,
  )
    .bind(...stallArgs)
    .all<{ project_id: string; project_name: string; campaign_id: string; subject: string; status: string; updated_at: string; open_since: string }>();

  return {
    unknown_stuck: { count: unknownRow?.n ?? 0, oldest_at: unknownRow?.oldest ?? null },
    series_failed: { count: seriesFailRow?.n ?? 0, oldest_at: seriesFailRow?.oldest ?? null },
    connections,
    high_bounce_rate: [...byProject.bounce, ...byConn.bounce],
    high_complaint_rate: [...byProject.complaint, ...byConn.complaint],
    stalled_campaigns: (stalled ?? []) as DashboardProblems["stalled_campaigns"],
  };
}

/**
 * Retention (21.9): delete messages, delivery_events and stored outbox bodies older than
 * retention_days (default 90) in small batches. Rollups (message_stats/message_latency) are kept.
 */
export async function runDashboardRetention(
  env: Env,
  opts: { nowIso?: string; maxBatches?: number; batchSize?: number } = {},
): Promise<{
  retention_days: number;
  cutoff: string;
  messages_deleted: number;
  events_deleted: number;
  outbox_deleted: number;
}> {
  const nowIso = opts.nowIso ?? now();
  const row = await env.DB.prepare("SELECT value FROM instance_defaults WHERE key = 'retention_days'").first<{ value: string }>();
  const parsed = row?.value ? Number.parseInt(row.value, 10) : 90;
  const retentionDays = Number.isInteger(parsed) && parsed >= 1 ? parsed : 90;
  const cutoff = new Date(Date.parse(nowIso) - retentionDays * 86_400_000).toISOString();
  const batchSize = Math.min(Math.max(opts.batchSize ?? 500, 1), 1000);
  const maxBatches = Math.min(Math.max(opts.maxBatches ?? 20, 1), 100);
  let messagesDeleted = 0;
  let eventsDeleted = 0;
  let outboxDeleted = 0;
  for (let i = 0; i < maxBatches; i++) {
    const res = await env.DB.prepare(
      "DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE created_at < ? LIMIT ?)",
    ).bind(cutoff, batchSize).run();
    const n = (res.meta.changes as number) ?? 0;
    messagesDeleted += n;
    if (n < batchSize) break;
  }
  for (let i = 0; i < maxBatches; i++) {
    const res = await env.DB.prepare(
      "DELETE FROM delivery_events WHERE id IN (SELECT id FROM delivery_events WHERE created_at < ? LIMIT ?)",
    ).bind(cutoff, batchSize).run();
    const n = (res.meta.changes as number) ?? 0;
    eventsDeleted += n;
    if (n < batchSize) break;
  }
  // Outbox rows hold full HTML/text bodies, including live manage/unsubscribe tokens, so they
  // share the same retention window as the matching messages row.
  for (let i = 0; i < maxBatches; i++) {
    const res = await env.DB.prepare(
      "DELETE FROM mail_outbox WHERE id IN (SELECT id FROM mail_outbox WHERE created_at < ? LIMIT ?)",
    ).bind(cutoff, batchSize).run();
    const n = (res.meta.changes as number) ?? 0;
    outboxDeleted += n;
    if (n < batchSize) break;
  }
  return {
    retention_days: retentionDays,
    cutoff,
    messages_deleted: messagesDeleted,
    events_deleted: eventsDeleted,
    outbox_deleted: outboxDeleted,
  };
}

/** Reset a campaign recipient to queued so the next cron batch resends it (21.4 resend). */
export async function resetCampaignRecipientForResend(
  env: Env,
  projectId: string,
  campaignId: string,
  subscriberId: string,
): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE campaign_recipients SET status = 'queued', message_id = NULL
     WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ? AND status IN ('failed','unknown')`,
  ).bind(projectId, campaignId, subscriberId).run();
  if (!((res.meta.changes as number) ?? 0)) return false;
  await env.DB.prepare(
    `UPDATE campaigns SET status = CASE WHEN status = 'sent' THEN 'sending' ELSE status END, updated_at = ?
     WHERE project_id = ? AND id = ?`,
  ).bind(now(), projectId, campaignId).run();
  return true;
}

/**
 * Atomically record a single-use webhook replay token (e.g. Mailgun signature.token).
 * Returns true if the token is fresh and was recorded, false if it was already seen.
 */
export async function consumeWebhookReplayToken(
  env: Env,
  connectionId: string,
  token: string,
  ttlSeconds = 1000,
  nowIso = now(),
): Promise<boolean> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${connectionId}|${token}`),
  );
  let tokenHash = "";
  for (const b of new Uint8Array(digest)) tokenHash += b.toString(16).padStart(2, "0");
  const expiresAt = new Date(Date.parse(nowIso) + ttlSeconds * 1000).toISOString();

  // Opportunistic cleanup of expired tokens
  await env.DB.prepare("DELETE FROM webhook_replay_tokens WHERE expires_at < ?").bind(nowIso).run();

  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO webhook_replay_tokens (token_hash, expires_at, created_at)
     VALUES (?, ?, ?)`,
  )
    .bind(tokenHash, expiresAt, nowIso)
    .run();
  return ((res.meta.changes as number) ?? 0) > 0;
}
