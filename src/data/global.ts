/**
 * Global data accessors explicitly allowed by isolation rule 5.10:
 * admin auth (in admin-auth.ts), instance row, connections, instance defaults,
 * global send counts, global suppressions, rate limits, the projects / project_hosts tables,
 * delivery events, and config history.
 */
import type { Env } from "../env";
import { now, requireSecret } from "../env";
import { chunkForIn, sqlPlaceholders } from "./sql";
import type {
  ConfigHistoryRow,
  DeliveryEventRow,
  DisposableDomainRow,
  InstanceRow,
  ProjectHostRow,
  ProjectRow,
  ProjectStatus,
  SuppressionReason,
  SuppressionRow,
} from "./types";

export const DEFAULT_PROJECT_ID = "default";

const encoder = new TextEncoder();

export interface HealthInfo {
  ok: boolean;
  instance: InstanceRow | null;
}

export async function checkHealth(env: Env): Promise<HealthInfo> {
  const row = await env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>();
  const instance = await env.DB.prepare(
    "SELECT id, name, public_url, setup_done_at, schema_version FROM instance LIMIT 1",
  ).first<InstanceRow>();
  return { ok: row?.ok === 1, instance: instance ?? null };
}

export async function getProject(env: Env, projectId: string): Promise<ProjectRow | null> {
  return (
    (await env.DB.prepare("SELECT * FROM projects WHERE id = ?").bind(projectId).first<ProjectRow>()) ?? null
  );
}

export async function getProjectByHost(env: Env, host: string): Promise<ProjectRow | null> {
  const normalized = host.trim().toLowerCase();
  return (
    (await env.DB.prepare(
      `SELECT p.* FROM projects p
       JOIN project_hosts h ON h.project_id = p.id
       WHERE lower(h.host) = ?`,
    )
      .bind(normalized)
      .first<ProjectRow>()) ?? null
  );
}

export async function listProjects(env: Env): Promise<ProjectRow[]> {
  const { results } = await env.DB.prepare("SELECT * FROM projects ORDER BY created_at ASC").all<ProjectRow>();
  return (results ?? []) as ProjectRow[];
}

export async function createProject(
  env: Env,
  input: { id: string; name: string; status?: ProjectStatus; config: string },
): Promise<void> {
  const at = now();
  await env.DB.prepare(
    `INSERT INTO projects (id, name, status, config, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(input.id, input.name, input.status ?? "active", input.config, at, at)
    .run();
}

export async function updateProjectConfig(
  env: Env,
  projectId: string,
  configJson: string,
  at = now(),
): Promise<boolean> {
  const res = await env.DB.prepare("UPDATE projects SET config = ?, updated_at = ? WHERE id = ?")
    .bind(configJson, at, projectId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function cleanupAllTurnstileUsedTokens(env: Env, olderThanSec: number): Promise<void> {
  await env.DB.prepare("DELETE FROM turnstile_used_tokens WHERE used_at < ?").bind(olderThanSec).run();
}

export async function addProjectHost(
  env: Env,
  host: string,
  projectId: string,
  isPrimary = false,
): Promise<boolean> {
  const res = await env.DB.prepare(
    `INSERT INTO project_hosts (host, project_id, is_primary) VALUES (?, ?, ?)
     ON CONFLICT(host) DO UPDATE SET is_primary = excluded.is_primary
     WHERE project_hosts.project_id = excluded.project_id`,
  )
    .bind(host.trim().toLowerCase(), projectId, isPrimary ? 1 : 0)
    .run();
  return (res.meta?.changes ?? 0) === 1;
}

export async function updateInstance(
  env: Env,
  patch: { name?: string; public_url?: string; setup_done_at?: string | null },
): Promise<InstanceRow | null> {
  const existing = await env.DB.prepare(
    "SELECT id, name, public_url, setup_done_at, schema_version FROM instance LIMIT 1",
  ).first<InstanceRow>();
  if (!existing) return null;
  const sets: string[] = [];
  const args: unknown[] = [];
  if (patch.name !== undefined) {
    sets.push("name = ?");
    args.push(patch.name);
  }
  if (patch.public_url !== undefined) {
    sets.push("public_url = ?");
    args.push(patch.public_url);
  }
  if (patch.setup_done_at !== undefined) {
    sets.push("setup_done_at = ?");
    args.push(patch.setup_done_at);
  }
  if (sets.length) {
    args.push(existing.id);
    await env.DB.prepare(`UPDATE instance SET ${sets.join(", ")} WHERE id = ?`).bind(...args).run();
  }
  return (
    (await env.DB.prepare(
      "SELECT id, name, public_url, setup_done_at, schema_version FROM instance WHERE id = ?",
    )
      .bind(existing.id)
      .first<InstanceRow>()) ?? null
  );
}

export async function updateProject(
  env: Env,
  projectId: string,
  patch: { name?: string; status?: ProjectStatus; config?: string },
): Promise<ProjectRow | null> {
  const sets: string[] = [];
  const args: unknown[] = [];
  if (patch.name !== undefined) {
    sets.push("name = ?");
    args.push(patch.name);
  }
  if (patch.status !== undefined) {
    sets.push("status = ?");
    args.push(patch.status);
  }
  if (patch.config !== undefined) {
    sets.push("config = ?");
    args.push(patch.config);
  }
  if (!sets.length) return getProject(env, projectId);
  sets.push("updated_at = ?");
  args.push(now(), projectId);
  await env.DB.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`).bind(...args).run();
  return getProject(env, projectId);
}

export async function listProjectHosts(env: Env, projectId?: string): Promise<ProjectHostRow[]> {
  if (projectId !== undefined) {
    const { results } = await env.DB.prepare(
      "SELECT host, project_id, is_primary FROM project_hosts WHERE project_id = ? ORDER BY is_primary DESC, host ASC",
    )
      .bind(projectId)
      .all<ProjectHostRow>();
    return (results ?? []) as ProjectHostRow[];
  }
  const { results } = await env.DB.prepare(
    "SELECT host, project_id, is_primary FROM project_hosts ORDER BY project_id ASC, is_primary DESC, host ASC",
  ).all<ProjectHostRow>();
  return (results ?? []) as ProjectHostRow[];
}

export async function getProjectHost(env: Env, host: string): Promise<ProjectHostRow | null> {
  return (
    (await env.DB.prepare("SELECT host, project_id, is_primary FROM project_hosts WHERE lower(host) = ?")
      .bind(host.trim().toLowerCase())
      .first<ProjectHostRow>()) ?? null
  );
}

export async function removeProjectHost(env: Env, projectId: string, host: string): Promise<boolean> {
  const res = await env.DB.prepare(
    "DELETE FROM project_hosts WHERE project_id = ? AND lower(host) = ?",
  )
    .bind(projectId, host.trim().toLowerCase())
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function replaceProjectHosts(
  env: Env,
  projectId: string,
  hosts: { host: string; isPrimary?: boolean }[],
): Promise<void> {
  const statements: D1PreparedStatement[] = [
    env.DB.prepare("DELETE FROM project_hosts WHERE project_id = ?").bind(projectId),
  ];
  for (const h of hosts) {
    statements.push(
      env.DB.prepare(
        "INSERT INTO project_hosts (host, project_id, is_primary) VALUES (?, ?, ?)",
      ).bind(h.host.trim().toLowerCase(), projectId, h.isPrimary ? 1 : 0),
    );
  }
  await env.DB.batch(statements);
}

export async function getSuppression(env: Env, email: string): Promise<SuppressionRow | null> {
  return (
    (await env.DB.prepare(
      "SELECT email, reason, project_id, created_at FROM suppressions WHERE email = ?",
    )
      .bind(email.trim().toLowerCase())
      .first<SuppressionRow>()) ?? null
  );
}

export async function removeSuppression(env: Env, email: string): Promise<boolean> {
  const res = await env.DB.prepare("DELETE FROM suppressions WHERE email = ?")
    .bind(email.trim().toLowerCase())
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function countSuppressions(env: Env): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM suppressions").first<{ n: number }>();
  return row?.n ?? 0;
}

export async function listSuppressions(
  env: Env,
  opts: { query?: string; reason?: SuppressionReason | string; projectId?: string; limit?: number; offset?: number } = {},
): Promise<{ total: number; rows: SuppressionRow[] }> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 10_000);
  const offset = Math.max(opts.offset ?? 0, 0);
  const where: string[] = [];
  const args: unknown[] = [];
  const q = opts.query?.trim().toLowerCase();
  if (q) {
    where.push("email LIKE ?");
    args.push(`%${q}%`);
  }
  if (opts.reason) {
    where.push("reason = ?");
    args.push(opts.reason);
  }
  if (opts.projectId) {
    where.push(
      "(project_id = ? OR EXISTS (SELECT 1 FROM subscribers sub WHERE sub.project_id = ? AND sub.email = suppressions.email))",
    );
    args.push(opts.projectId, opts.projectId);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM suppressions ${clause}`)
    .bind(...args)
    .first<{ n: number }>();
  const { results } = await env.DB.prepare(
    `SELECT email, reason, project_id, created_at
     FROM suppressions ${clause}
     ORDER BY created_at DESC
     LIMIT ? OFFSET ?`,
  )
    .bind(...args, limit, offset)
    .all<SuppressionRow>();
  return { total: totalRow?.n ?? 0, rows: (results ?? []) as SuppressionRow[] };
}

export async function getConfigHistoryById(env: Env, id: number): Promise<ConfigHistoryRow | null> {
  return (
    (await env.DB.prepare(
      "SELECT id, project_id, entity, entity_id, before_json, after_json, changed_at FROM config_history WHERE id = ?",
    )
      .bind(id)
      .first<ConfigHistoryRow>()) ?? null
  );
}

export async function listConfigHistoryPaged(
  env: Env,
  opts: { projectId?: string | null; entity?: string; limit?: number; offset?: number } = {},
): Promise<{ total: number; rows: ConfigHistoryRow[] }> {
  const where: string[] = [];
  const args: unknown[] = [];
  if (opts.projectId !== undefined) {
    if (opts.projectId === null) {
      where.push("project_id IS NULL");
    } else {
      where.push("project_id = ?");
      args.push(opts.projectId);
    }
  }
  if (opts.entity) {
    where.push("entity = ?");
    args.push(opts.entity);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const offset = Math.max(opts.offset ?? 0, 0);
  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM config_history ${clause}`)
    .bind(...args)
    .first<{ n: number }>();
  const { results } = await env.DB.prepare(
    `SELECT id, project_id, entity, entity_id, before_json, after_json, changed_at
     FROM config_history ${clause}
     ORDER BY id DESC LIMIT ? OFFSET ?`,
  )
    .bind(...args, limit, offset)
    .all<ConfigHistoryRow>();
  return { total: totalRow?.n ?? 0, rows: (results ?? []) as ConfigHistoryRow[] };
}

export async function listRecentDeliveryEvents(
  env: Env,
  connectionId: string,
  limit = 50,
): Promise<DeliveryEventRow[]> {
  const clamped = Math.min(Math.max(limit, 1), 200);
  const { results } = await env.DB.prepare(
    `SELECT id, connection_id, project_id, message_id, event_id, type, bounce_kind, detail, created_at
     FROM delivery_events
     WHERE connection_id = ?
     ORDER BY id DESC
     LIMIT ?`,
  )
    .bind(connectionId, clamped)
    .all<DeliveryEventRow>();
  return (results ?? []) as DeliveryEventRow[];
}

export interface ProjectSummaryStats {
  project_id: string;
  subscribed: number;
  pending: number;
  unsubscribed: number;
  bounced: number;
  complained: number;
  campaigns_total: number;
  campaigns_sent: number;
}

export async function allProjectsOverviewStats(env: Env): Promise<Map<string, ProjectSummaryStats>> {
  const [subRes, campRes] = await Promise.all([
    env.DB.prepare(
      `SELECT project_id,
         SUM(CASE WHEN status = 'subscribed' THEN 1 ELSE 0 END) AS subscribed,
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'unsubscribed' THEN 1 ELSE 0 END) AS unsubscribed,
         SUM(CASE WHEN status = 'bounced' THEN 1 ELSE 0 END) AS bounced,
         SUM(CASE WHEN status = 'complained' THEN 1 ELSE 0 END) AS complained
       FROM subscribers
       GROUP BY project_id`,
    ).all<{
      project_id: string;
      subscribed: number;
      pending: number;
      unsubscribed: number;
      bounced: number;
      complained: number;
    }>(),
    env.DB.prepare(
      `SELECT project_id,
         COUNT(*) AS campaigns_total,
         SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS campaigns_sent
       FROM campaigns
       GROUP BY project_id`,
    ).all<{ project_id: string; campaigns_total: number; campaigns_sent: number }>(),
  ]);

  const map = new Map<string, ProjectSummaryStats>();
  const ensure = (projectId: string): ProjectSummaryStats => {
    let item = map.get(projectId);
    if (!item) {
      item = {
        project_id: projectId,
        subscribed: 0,
        pending: 0,
        unsubscribed: 0,
        bounced: 0,
        complained: 0,
        campaigns_total: 0,
        campaigns_sent: 0,
      };
      map.set(projectId, item);
    }
    return item;
  };

  for (const r of (subRes.results ?? []) as Array<{
    project_id: string;
    subscribed: number;
    pending: number;
    unsubscribed: number;
    bounced: number;
    complained: number;
  }>) {
    const item = ensure(r.project_id);
    item.subscribed = r.subscribed ?? 0;
    item.pending = r.pending ?? 0;
    item.unsubscribed = r.unsubscribed ?? 0;
    item.bounced = r.bounced ?? 0;
    item.complained = r.complained ?? 0;
  }

  for (const r of (campRes.results ?? []) as Array<{
    project_id: string;
    campaigns_total: number;
    campaigns_sent: number;
  }>) {
    const item = ensure(r.project_id);
    item.campaigns_total = r.campaigns_total ?? 0;
    item.campaigns_sent = r.campaigns_sent ?? 0;
  }

  return map;
}

/** Cron scans pending campaigns across active projects, then delegates to each project's scope. */
export async function listPendingCampaignsAcrossProjects(
  env: Env,
  limit = 3,
  nowIso = now(),
): Promise<{ project_id: string; id: string }[]> {
  const { results } = await env.DB.prepare(
    `SELECT c.project_id, c.id FROM campaigns c
     JOIN projects p ON p.id = c.project_id
     WHERE p.status = 'active'
       AND c.status IN ('queued', 'sending')
       AND (c.scheduled_at IS NULL OR c.scheduled_at <= ?)
     ORDER BY c.queued_at ASC LIMIT ?`,
  )
    .bind(nowIso, limit)
    .all<{ project_id: string; id: string }>();
  return (results ?? []) as { project_id: string; id: string }[];
}

/** Increment daily send counters for '*' and any additional scopes (e.g. project id, project:category). */
export async function incrementSendCounts(env: Env, n: number, scopes: string[] = ["*"]): Promise<void> {
  if (n <= 0) return;
  const day = new Date().toISOString().slice(0, 10);
  const uniqueScopes = [...new Set(["*", ...scopes])];
  const stmt = env.DB.prepare(
    `INSERT INTO send_counts (day, scope, sent) VALUES (?, ?, ?)
     ON CONFLICT(day, scope) DO UPDATE SET sent = sent + excluded.sent`,
  );
  await env.DB.batch(uniqueScopes.map((s) => stmt.bind(day, s, n)));
}

export async function getSentToday(env: Env, scopeKey = "*"): Promise<number> {
  const day = new Date().toISOString().slice(0, 10);
  const row = await env.DB.prepare("SELECT sent FROM send_counts WHERE day = ? AND scope = ?")
    .bind(day, scopeKey)
    .first<{ sent: number }>();
  return row?.sent ?? 0;
}

export async function recordRateLimitHit(env: Env, bucket: string, windowStart: number): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(bucket) DO UPDATE SET count = count + 1
     RETURNING count`,
  )
    .bind(bucket, windowStart)
    .first<{ count: number }>();
  return row?.count ?? 1;
}

export async function getRateLimitHitCount(env: Env, bucket: string): Promise<number> {
  const row = await env.DB.prepare("SELECT count FROM rate_limits WHERE bucket = ?")
    .bind(bucket)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

/** Take back one hit from a fixed-window bucket (never below zero). */
export async function releaseRateLimitHit(env: Env, bucket: string): Promise<void> {
  await env.DB.prepare("UPDATE rate_limits SET count = count - 1 WHERE bucket = ? AND count > 0").bind(bucket).run();
}

export async function clearRateLimitBucket(env: Env, bucket: string): Promise<void> {
  await env.DB.prepare("DELETE FROM rate_limits WHERE bucket = ?").bind(bucket).run();
}

export async function cleanupRateLimits(env: Env, olderThanWindowStart: number): Promise<void> {
  await env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(olderThanWindowStart).run();
}

export interface ConfirmationThrottleToken {
  projectBucket: string;
  instanceBucket: string;
  projectWindowStart: number;
  instanceWindowStart: number;
  released?: boolean;
}

export interface ConfirmationThrottleCheck {
  allowed: boolean;
  reason?: "project" | "instance";
  /** Present when allowed === true; pass to releaseConfirmationThrottle on send failure. */
  token?: ConfirmationThrottleToken;
}

/**
 * Atomically check and consume rolling-window per-project and per-instance confirmation throttle
 * buckets in `rate_limits` (design/17-security.md 17.2, 17.3).
 */
export async function consumeRollingThrottleBuckets(
  env: Env,
  input: {
    projectBucket: string;
    instanceBucket: string;
    nowSec: number;
    windowSeconds: number;
    projectLimit: number;
    instanceLimit: number;
  },
): Promise<ConfirmationThrottleCheck> {
  const cutoff = input.nowSec - input.windowSeconds;
  const { results } = await env.DB.prepare(
    "SELECT bucket, window_start, count FROM rate_limits WHERE bucket IN (?, ?)",
  )
    .bind(input.projectBucket, input.instanceBucket)
    .all<{ bucket: string; window_start: number; count: number }>();

  const rows = new Map((results ?? []).map((r) => [r.bucket, r]));
  const projRow = rows.get(input.projectBucket);
  if (projRow && projRow.window_start > cutoff && projRow.count >= input.projectLimit) {
    return { allowed: false, reason: "project" };
  }
  const instRow = rows.get(input.instanceBucket);
  if (instRow && instRow.window_start > cutoff && instRow.count >= input.instanceLimit) {
    return { allowed: false, reason: "instance" };
  }

  await env.DB.prepare(
    `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(bucket) DO UPDATE SET
       count = CASE WHEN rate_limits.window_start <= ? THEN 1 ELSE rate_limits.count + 1 END,
       window_start = CASE WHEN rate_limits.window_start <= ? THEN excluded.window_start ELSE rate_limits.window_start END`,
  )
    .bind(input.projectBucket, input.nowSec, cutoff, cutoff)
    .run();

  const updatedProj = await env.DB.prepare("SELECT window_start, count FROM rate_limits WHERE bucket = ?")
    .bind(input.projectBucket)
    .first<{ window_start: number; count: number }>();
  const projWindowStart = updatedProj?.window_start ?? input.nowSec;
  if ((updatedProj?.count ?? 1) > input.projectLimit) {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE rate_limits SET count = count - 1 WHERE bucket = ? AND window_start = ? AND count > 0",
      ).bind(input.projectBucket, projWindowStart),
      env.DB.prepare(
        "DELETE FROM rate_limits WHERE bucket = ? AND window_start = ? AND count <= 0",
      ).bind(input.projectBucket, projWindowStart),
    ]);
    return { allowed: false, reason: "project" };
  }

  await env.DB.prepare(
    `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(bucket) DO UPDATE SET
       count = CASE WHEN rate_limits.window_start <= ? THEN 1 ELSE rate_limits.count + 1 END,
       window_start = CASE WHEN rate_limits.window_start <= ? THEN excluded.window_start ELSE rate_limits.window_start END`,
  )
    .bind(input.instanceBucket, input.nowSec, cutoff, cutoff)
    .run();

  const updatedInst = await env.DB.prepare("SELECT window_start, count FROM rate_limits WHERE bucket = ?")
    .bind(input.instanceBucket)
    .first<{ window_start: number; count: number }>();
  const instWindowStart = updatedInst?.window_start ?? input.nowSec;
  if ((updatedInst?.count ?? 1) > input.instanceLimit) {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE rate_limits SET count = count - 1 WHERE bucket = ? AND window_start = ? AND count > 0",
      ).bind(input.projectBucket, projWindowStart),
      env.DB.prepare(
        "DELETE FROM rate_limits WHERE bucket = ? AND window_start = ? AND count <= 0",
      ).bind(input.projectBucket, projWindowStart),
      env.DB.prepare(
        "UPDATE rate_limits SET count = count - 1 WHERE bucket = ? AND window_start = ? AND count > 0",
      ).bind(input.instanceBucket, instWindowStart),
      env.DB.prepare(
        "DELETE FROM rate_limits WHERE bucket = ? AND window_start = ? AND count <= 0",
      ).bind(input.instanceBucket, instWindowStart),
    ]);
    return { allowed: false, reason: "instance" };
  }

  return {
    allowed: true,
    token: {
      projectBucket: input.projectBucket,
      instanceBucket: input.instanceBucket,
      projectWindowStart: projWindowStart,
      instanceWindowStart: instWindowStart,
    },
  };
}

/**
 * Release the exact rolling-window confirmation throttle consumption when an attempted
 * confirmation mail fails transiently (security audit F6).
 *
 * Guarantees:
 * - Idempotent: each token can be released at most once.
 * - Window-conditional: only decrements rows matching the exact `window_start` with `count > 0`.
 * - Bounded: when `refundBucket` / `refundLimit` are supplied, caps refunds per rolling window
 *   so repeated failing sends cannot grant unlimited attempts.
 */
export async function releaseRollingThrottleBuckets(
  env: Env,
  token: ConfirmationThrottleToken,
  opts?: {
    refundBucket?: string;
    refundLimit?: number;
    windowSeconds?: number;
    nowSec?: number;
  },
): Promise<boolean> {
  if (token.released) return false;
  token.released = true;

  if (opts?.refundBucket && opts.refundLimit && opts.windowSeconds) {
    const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
    const cutoff = nowSec - opts.windowSeconds;
    await env.DB.prepare(
      `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(bucket) DO UPDATE SET
         count = CASE WHEN rate_limits.window_start <= ? THEN 1 ELSE rate_limits.count + 1 END,
         window_start = CASE WHEN rate_limits.window_start <= ? THEN excluded.window_start ELSE rate_limits.window_start END`,
    )
      .bind(opts.refundBucket, nowSec, cutoff, cutoff)
      .run();
    const row = await env.DB.prepare("SELECT count FROM rate_limits WHERE bucket = ?")
      .bind(opts.refundBucket)
      .first<{ count: number }>();
    if ((row?.count ?? 1) > opts.refundLimit) {
      return false;
    }
  }

  const pairs: Array<[string, number]> = [
    [token.projectBucket, token.projectWindowStart],
    [token.instanceBucket, token.instanceWindowStart],
  ];
  for (const [bucket, windowStart] of pairs) {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE rate_limits SET count = count - 1 WHERE bucket = ? AND window_start = ? AND count > 0",
      ).bind(bucket, windowStart),
      env.DB.prepare(
        "DELETE FROM rate_limits WHERE bucket = ? AND window_start = ? AND count <= 0",
      ).bind(bucket, windowStart),
    ]);
  }
  return true;
}

/** Find projects that have expired pending subscribers awaiting clean-up (design/17-security.md 17.2). */
export async function listProjectsWithExpiredPending(
  env: Env,
  nowIso = now(),
  limit = 50,
): Promise<string[]> {
  const nowMs = Date.parse(nowIso);
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const cutoffNow = new Date(effectiveNowMs).toISOString();
  const sevenDaysAgo = new Date(effectiveNowMs - 7 * 86_400_000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT project_id FROM subscribers
     WHERE status = 'pending'
       AND (
         (confirm_expires_at IS NOT NULL AND confirm_expires_at <= ?)
         OR (confirm_expires_at IS NULL AND updated_at <= ?)
       )
     LIMIT ?`,
  )
    .bind(cutoffNow, sevenDaysAgo, limit)
    .all<{ project_id: string }>();
  return (results ?? []).map((r) => r.project_id);
}

export async function listActiveAutoAttackProjects(env: Env): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT project_id FROM project_attack_state WHERE auto_active = 1",
  ).all<{ project_id: string }>();
  return ((results ?? []) as { project_id: string }[]).map((r) => r.project_id);
}

export async function cleanupAllSignupRateWindows(env: Env, olderThanWindowStart: number): Promise<void> {
  await env.DB.prepare("DELETE FROM signup_rate_windows WHERE window_start < ?")
    .bind(olderThanWindowStart)
    .run();
}

/** Deletes S5 hourly public request counts older than `beforeHour` ('YYYY-MM-DDTHH'). */
export async function cleanupPublicRequestHourly(env: Env, beforeHour: string): Promise<void> {
  await env.DB.prepare("DELETE FROM public_request_hourly WHERE hour < ?").bind(beforeHour).run();
}

/** Deletes sign-ups nobody confirmed (16.8). Their install already reads as never having signed up. */
export async function cleanupExpiredInstallSignups(env: Env, createdBefore: string): Promise<void> {
  await env.DB.prepare(
    "DELETE FROM install_signups WHERE proven_at IS NULL AND next = 'check_email' AND created_at <= ?",
  )
    .bind(createdBefore)
    .run();
}

export async function listDisposableDomains(
  env: Env,
  opts: { query?: string; limit?: number; offset?: number } = {},
): Promise<{ total: number; rows: DisposableDomainRow[] }> {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
  const offset = Math.max(opts.offset ?? 0, 0);
  const q = opts.query?.trim().toLowerCase();

  if (q) {
    const like = `%${q}%`;
    const totalRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM disposable_domains WHERE domain LIKE ?")
      .bind(like)
      .first<{ n: number }>();
    const { results } = await env.DB.prepare(
      "SELECT domain, source, created_at FROM disposable_domains WHERE domain LIKE ? ORDER BY domain ASC LIMIT ? OFFSET ?",
    )
      .bind(like, limit, offset)
      .all<DisposableDomainRow>();
    return { total: totalRow?.n ?? 0, rows: (results ?? []) as DisposableDomainRow[] };
  }

  const totalRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM disposable_domains").first<{ n: number }>();
  const { results } = await env.DB.prepare(
    "SELECT domain, source, created_at FROM disposable_domains ORDER BY domain ASC LIMIT ? OFFSET ?",
  )
    .bind(limit, offset)
    .all<DisposableDomainRow>();
  return { total: totalRow?.n ?? 0, rows: (results ?? []) as DisposableDomainRow[] };
}

export async function hasAnyDisposableDomain(env: Env, domains: string[]): Promise<boolean> {
  if (!domains.length) return false;
  for (const chunk of chunkForIn(domains, 0)) {
    const row = await env.DB.prepare(
      `SELECT 1 AS hit FROM disposable_domains WHERE domain IN (${sqlPlaceholders(chunk.length)}) LIMIT 1`,
    )
      .bind(...chunk)
      .first<{ hit: number }>();
    if (row?.hit === 1) return true;
  }
  return false;
}

export async function addDisposableDomains(
  env: Env,
  domains: string[],
  source: "builtin" | "custom" = "custom",
  at = now(),
): Promise<number> {
  if (!domains.length) return 0;
  const unique = [...new Set(domains)];
  const stmt = env.DB.prepare(
    `INSERT INTO disposable_domains (domain, source, created_at) VALUES (?, ?, ?)
     ON CONFLICT(domain) DO UPDATE SET source = excluded.source`,
  );
  for (let i = 0; i < unique.length; i += 50) {
    await env.DB.batch(unique.slice(i, i + 50).map((d) => stmt.bind(d, source, at)));
  }
  return unique.length;
}

export async function removeDisposableDomain(env: Env, domain: string): Promise<boolean> {
  const res = await env.DB.prepare("DELETE FROM disposable_domains WHERE domain = ?").bind(domain).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function replaceDisposableDomains(
  env: Env,
  domains: string[],
  source: "builtin" | "custom" = "builtin",
  at = now(),
): Promise<number> {
  const unique = [...new Set(domains)];
  await env.DB.prepare("DELETE FROM disposable_domains").run();
  if (!unique.length) return 0;
  const stmt = env.DB.prepare(
    "INSERT OR IGNORE INTO disposable_domains (domain, source, created_at) VALUES (?, ?, ?)",
  );
  for (let i = 0; i < unique.length; i += 50) {
    await env.DB.batch(unique.slice(i, i + 50).map((d) => stmt.bind(d, source, at)));
  }
  return unique.length;
}

export async function addSuppression(
  env: Env,
  email: string,
  reason: "failed" | "bounce" | "complaint" | "manual",
  projectId: string | null = null,
): Promise<void> {
  const normalized = email.trim().toLowerCase();
  const at = now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO suppressions (email, reason, project_id, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET reason = excluded.reason`,
    ).bind(normalized, reason, projectId, at),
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
  ]);
}

export async function isSuppressed(env: Env, email: string): Promise<boolean> {
  const normalized = email.trim().toLowerCase();
  const plain = await env.DB.prepare("SELECT 1 AS hit FROM suppressions WHERE email = ?")
    .bind(normalized)
    .first<{ hit: number }>();
  if (plain?.hit === 1) return true;
  return hashedSuppressionHit(env, await hashPersonEmail(env, normalized));
}

/**
 * Hash-only suppressions live in `suppression_hashes` (migration 0019). During an upgrade from an
 * older schema the table may not exist yet; that is the same as "no erased person", not an error.
 */
async function hashedSuppressionHit(env: Env, emailHash: string): Promise<boolean> {
  try {
    const row = await env.DB.prepare("SELECT 1 AS hit FROM suppression_hashes WHERE email_hash = ?")
      .bind(emailHash)
      .first<{ hit: number }>();
    return row?.hit === 1;
  } catch (error) {
    if (/no such table/i.test(String((error as Error)?.message ?? error))) return false;
    throw error;
  }
}

/**
 * Keyed hash of an address for an erased person (design/13-admin.md).
 * HMAC-SHA-256 with `MANAGE_SECRET` (the long-lived signing secret) makes the hash useless for
 * a dictionary attack without the secret, and it survives restarts and redeploys.
 */
export async function hashPersonEmail(env: Env, email: string): Promise<string> {
  const normalized = email.trim().toLowerCase();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(requireSecret(env.MANAGE_SECRET, "MANAGE_SECRET")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(`bydel-person-suppression-v1:${normalized}`)),
  );
  let hex = "";
  for (const byte of sig) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

export interface HashedSuppressionRow {
  reason: SuppressionReason;
  created_at: string;
}

/** The hash-only suppression left behind by a person deletion, if any. Never returns the address. */
export async function getHashedSuppression(env: Env, email: string): Promise<HashedSuppressionRow | null> {
  const hash = await hashPersonEmail(env, email);
  return (
    (await env.DB.prepare("SELECT reason, created_at FROM suppression_hashes WHERE email_hash = ?")
      .bind(hash)
      .first<HashedSuppressionRow>()) ?? null
  );
}

export async function recordDeliveryEvent(
  env: Env,
  input: {
    connectionId: string;
    messageId: string | null;
    type: "sent" | "delivered" | "failed" | "bounced" | "complained" | "deferred";
    detail: string | null;
    createdAt?: string;
  },
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO delivery_events (connection_id, message_id, type, detail, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(input.connectionId, input.messageId, input.type, input.detail, input.createdAt ?? now())
    .run();
}

/**
 * Global suppression + subscriber status update on inbound bounce/complaint webhook.
 * Suppressions are global (rule 5.10): a dead address is marked across projects.
 */
export async function applyGlobalBounceOrComplaint(
  env: Env,
  email: string,
  kind: "bounced" | "complained",
): Promise<void> {
  const normalized = email.trim().toLowerCase();
  const at = now();
  await addSuppression(env, normalized, kind === "complained" ? "complaint" : "bounce", null);
  await env.DB.prepare(
    `UPDATE subscribers SET status = ?, updated_at = ?
     WHERE email = ? AND status != 'unsubscribed'`,
  )
    .bind(kind, at, normalized)
    .run();
}

export async function getInstanceDefaults(env: Env): Promise<Record<string, string>> {
  const { results } = await env.DB.prepare("SELECT key, value FROM instance_defaults").all<{
    key: string;
    value: string;
  }>();
  return Object.fromEntries(((results ?? []) as { key: string; value: string }[]).map((r) => [r.key, r.value]));
}

export async function getInstanceDefault(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT value FROM instance_defaults WHERE key = ?")
    .bind(key)
    .first<{ value: string }>();
  return row?.value ?? null;
}

export async function deleteInstanceDefault(env: Env, key: string): Promise<void> {
  await env.DB.prepare("DELETE FROM instance_defaults WHERE key = ?").bind(key).run();
}

export async function recordConfigHistory(
  env: Env,
  input: {
    projectId: string | null;
    entity: string;
    entityId: string;
    before: unknown | null;
    after: unknown | null;
    changedAt?: string;
  },
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO config_history (project_id, entity, entity_id, before_json, after_json, changed_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      input.projectId,
      input.entity,
      input.entityId,
      input.before === null ? null : JSON.stringify(input.before),
      input.after === null ? null : JSON.stringify(input.after),
      input.changedAt ?? now(),
    )
    .run();
}

export async function listConfigHistory(
  env: Env,
  opts: { projectId?: string | null; entity?: string; limit?: number } = {},
): Promise<ConfigHistoryRow[]> {
  const where: string[] = [];
  const args: unknown[] = [];
  if (opts.projectId !== undefined) {
    if (opts.projectId === null) {
      where.push("project_id IS NULL");
    } else {
      where.push("project_id = ?");
      args.push(opts.projectId);
    }
  }
  if (opts.entity) {
    where.push("entity = ?");
    args.push(opts.entity);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  args.push(limit);
  const { results } = await env.DB.prepare(
    `SELECT id, project_id, entity, entity_id, before_json, after_json, changed_at
     FROM config_history ${clause}
     ORDER BY id DESC LIMIT ?`,
  )
    .bind(...args)
    .all<ConfigHistoryRow>();
  return (results ?? []) as ConfigHistoryRow[];
}

/** Read legacy non-admin settings (kept in sync with default project while H2/H9 are pending). */
export async function readLegacySettings(env: Env): Promise<Record<string, string>> {
  const { results } = await env.DB.prepare(
    "SELECT key, value FROM settings WHERE substr(key, 1, 6) <> 'admin_'",
  ).all<{ key: string; value: string }>();
  return Object.fromEntries(((results ?? []) as { key: string; value: string }[]).map((r) => [r.key, r.value]));
}

/** Update legacy settings and mirror changes to instance_defaults and default project sender. */
export async function writeLegacySettings(env: Env, entries: [string, string][]): Promise<void> {
  if (!entries.length) return;
  const upsertSettings = env.DB.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  const statements: D1PreparedStatement[] = entries.map(([k, v]) => upsertSettings.bind(k, v));

  const map = new Map(entries);
  if (map.has("daily_send_limit")) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO instance_defaults (key, value) VALUES ('daily_cap', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).bind(map.get("daily_send_limit")!),
    );
  }
  if (map.has("from_name") || map.has("from_address") || map.has("reply_to")) {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (map.has("from_name")) {
      sets.push("from_name = ?");
      args.push(map.get("from_name")!);
    }
    if (map.has("from_address")) {
      sets.push("from_address = ?");
      args.push(map.get("from_address")!);
    }
    if (map.has("reply_to")) {
      sets.push("reply_to = ?");
      args.push(map.get("reply_to")!);
    }
    args.push(DEFAULT_PROJECT_ID, "default");
    statements.push(
      env.DB.prepare(`UPDATE senders SET ${sets.join(", ")} WHERE project_id = ? AND id = ?`).bind(...args),
    );
  }
  await env.DB.batch(statements);
}

/**
 * List re-confirm campaigns across projects that have auto_unsubscribe enabled and have passed their deadline.
 * Used by cron to finalize expired re-confirm campaigns (design/11-email-config.md 11.5, rule 5.10).
 */
export async function listDueAutoUnsubscribeReconfirmCampaigns(
  env: Env,
  nowIso = now(),
): Promise<{ project_id: string; id: string }[]> {
  const { results } = await env.DB.prepare(
    `SELECT project_id, id
     FROM reconfirm_campaigns
     WHERE status = 'sent' AND auto_unsubscribe = 1 AND deadline_at <= ?
     ORDER BY deadline_at ASC
     LIMIT 50`,
  )
    .bind(nowIso)
    .all<{ project_id: string; id: string }>();
  return results;
}
