/**
 * Global data accessors explicitly allowed by isolation rule 5.10:
 * admin auth (in admin-auth.ts), instance row, connections, instance defaults,
 * global send counts, global suppressions, rate limits, the projects / project_hosts tables,
 * delivery events, and config history.
 */
import type { Env } from "../env";
import { now } from "../env";
import type { ConfigHistoryRow, DisposableDomainRow, InstanceRow, ProjectRow, ProjectStatus } from "./types";

export const DEFAULT_PROJECT_ID = "default";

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
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO project_hosts (host, project_id, is_primary) VALUES (?, ?, ?)
     ON CONFLICT(host) DO UPDATE SET project_id = excluded.project_id, is_primary = excluded.is_primary`,
  )
    .bind(host.trim().toLowerCase(), projectId, isPrimary ? 1 : 0)
    .run();
}

/** Cron scans pending campaigns across active projects, then delegates to each project's scope. */
export async function listPendingCampaignsAcrossProjects(
  env: Env,
  limit = 3,
): Promise<{ project_id: string; id: string }[]> {
  const { results } = await env.DB.prepare(
    `SELECT c.project_id, c.id FROM campaigns c
     JOIN projects p ON p.id = c.project_id
     WHERE p.status = 'active' AND c.status IN ('queued', 'sending')
     ORDER BY c.queued_at ASC LIMIT ?`,
  )
    .bind(limit)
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
  await env.DB.prepare(
    `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(bucket) DO UPDATE SET count = count + 1`,
  )
    .bind(bucket, windowStart)
    .run();
  const row = await env.DB.prepare("SELECT count FROM rate_limits WHERE bucket = ?")
    .bind(bucket)
    .first<{ count: number }>();
  return row?.count ?? 1;
}

export async function cleanupRateLimits(env: Env, olderThanWindowStart: number): Promise<void> {
  await env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(olderThanWindowStart).run();
}

export interface ConfirmationThrottleCheck {
  allowed: boolean;
  reason?: "project" | "instance";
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

  const updatedProj = await env.DB.prepare("SELECT count FROM rate_limits WHERE bucket = ?")
    .bind(input.projectBucket)
    .first<{ count: number }>();
  if ((updatedProj?.count ?? 1) > input.projectLimit) {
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

  const updatedInst = await env.DB.prepare("SELECT count FROM rate_limits WHERE bucket = ?")
    .bind(input.instanceBucket)
    .first<{ count: number }>();
  if ((updatedInst?.count ?? 1) > input.instanceLimit) {
    await env.DB.prepare("DELETE FROM rate_limits WHERE bucket = ? AND count = 1")
      .bind(input.projectBucket)
      .run();
    return { allowed: false, reason: "instance" };
  }

  return { allowed: true };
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
  const placeholders = domains.map(() => "?").join(",");
  const row = await env.DB.prepare(`SELECT 1 AS hit FROM disposable_domains WHERE domain IN (${placeholders}) LIMIT 1`)
    .bind(...domains)
    .first<{ hit: number }>();
  return row?.hit === 1;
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
  await env.DB.prepare(
    `INSERT INTO suppressions (email, reason, project_id, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET reason = excluded.reason`,
  )
    .bind(email.toLowerCase(), reason, projectId, now())
    .run();
}

export async function isSuppressed(env: Env, email: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT 1 AS hit FROM suppressions WHERE email = ?")
    .bind(email.toLowerCase())
    .first<{ hit: number }>();
  return row?.hit === 1;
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
