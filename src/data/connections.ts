/**
 * Global delivery connections CRUD (isolation rule 5.10: connections are instance-wide).
 * Only `src/data/` touches `env.DB` (rule 5.2).
 */
import type { Env } from "../env";
import { now } from "../env";
import type { ConnectionRow, ConnectionStatus } from "./types";

/**
 * Pace of a new connection when none is given. Not higher: Cloudflare's free plan allows 50 calls to outside services
 * per run, and SES, Mailgun and SendGrid take one message per call. Same number in public/admin/screens-instance.js
 * and scripts/lib/stack-sql.mjs.
 */
export const DEFAULT_MAX_PER_MINUTE = 40;

export interface CreateConnectionInput {
  id: string;
  adapter: string;
  label: string;
  settings: string;
  secretsEnc: string | null;
  maxPerMinute: number;
  dailyCap: number | null;
  queueHighWater: number | null;
  webhookSecretEnc: string | null;
  status?: ConnectionStatus;
  statusDetail?: string | null;
  checkedAt?: string | null;
  isDefault?: boolean;
}

export interface UpdateConnectionPatch {
  label?: string;
  settings?: string;
  secretsEnc?: string | null;
  maxPerMinute?: number;
  dailyCap?: number | null;
  queueHighWater?: number | null;
  webhookSecretEnc?: string | null;
  status?: ConnectionStatus;
  statusDetail?: string | null;
  checkedAt?: string | null;
  isDefault?: boolean;
}

export async function listConnections(env: Env): Promise<ConnectionRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT * FROM connections ORDER BY is_default DESC, created_at ASC",
  ).all<ConnectionRow>();
  return (results ?? []) as ConnectionRow[];
}

export async function getConnection(env: Env, id: string): Promise<ConnectionRow | null> {
  return (
    (await env.DB.prepare("SELECT * FROM connections WHERE id = ?").bind(id).first<ConnectionRow>()) ?? null
  );
}

export async function getDefaultConnection(env: Env): Promise<ConnectionRow | null> {
  const def = await env.DB.prepare(
    "SELECT value FROM instance_defaults WHERE key = 'default_connection_id'",
  ).first<{ value: string }>();
  if (def?.value) {
    const byDefault = await getConnection(env, def.value);
    if (byDefault) return byDefault;
  }
  const marked = await env.DB.prepare(
    "SELECT * FROM connections WHERE is_default = 1 ORDER BY created_at ASC LIMIT 1",
  ).first<ConnectionRow>();
  if (marked) return marked;
  return (
    (await env.DB.prepare("SELECT * FROM connections ORDER BY created_at ASC LIMIT 1").first<ConnectionRow>()) ??
    null
  );
}

export async function createConnection(env: Env, input: CreateConnectionInput): Promise<ConnectionRow> {
  const at = now();
  const statements: D1PreparedStatement[] = [];
  if (input.isDefault) {
    statements.push(env.DB.prepare("UPDATE connections SET is_default = 0 WHERE is_default = 1"));
  }
  statements.push(
    env.DB.prepare(
      `INSERT INTO connections
         (id, adapter, label, settings, secrets_enc, max_per_minute, daily_cap, queue_high_water,
          webhook_secret_enc, status, status_detail, checked_at, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      input.id,
      input.adapter,
      input.label,
      input.settings,
      input.secretsEnc,
      input.maxPerMinute,
      input.dailyCap,
      input.queueHighWater,
      input.webhookSecretEnc,
      input.status ?? "unchecked",
      input.statusDetail ?? null,
      input.checkedAt ?? null,
      input.isDefault ? 1 : 0,
      at,
      at,
    ),
  );
  if (input.isDefault) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO instance_defaults (key, value) VALUES ('default_connection_id', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).bind(input.id),
    );
  }
  await env.DB.batch(statements);
  return (await getConnection(env, input.id))!;
}

export async function updateConnection(
  env: Env,
  id: string,
  patch: UpdateConnectionPatch,
): Promise<ConnectionRow | null> {
  const sets: string[] = [];
  const args: unknown[] = [];

  if (patch.label !== undefined) {
    sets.push("label = ?");
    args.push(patch.label);
  }
  if (patch.settings !== undefined) {
    sets.push("settings = ?");
    args.push(patch.settings);
  }
  if (patch.secretsEnc !== undefined) {
    sets.push("secrets_enc = ?");
    args.push(patch.secretsEnc);
  }
  if (patch.maxPerMinute !== undefined) {
    sets.push("max_per_minute = ?");
    args.push(patch.maxPerMinute);
  }
  if (patch.dailyCap !== undefined) {
    sets.push("daily_cap = ?");
    args.push(patch.dailyCap);
  }
  if (patch.queueHighWater !== undefined) {
    sets.push("queue_high_water = ?");
    args.push(patch.queueHighWater);
  }
  if (patch.webhookSecretEnc !== undefined) {
    sets.push("webhook_secret_enc = ?");
    args.push(patch.webhookSecretEnc);
  }
  if (patch.status !== undefined) {
    sets.push("status = ?");
    args.push(patch.status);
  }
  if (patch.statusDetail !== undefined) {
    sets.push("status_detail = ?");
    args.push(patch.statusDetail);
  }
  if (patch.checkedAt !== undefined) {
    sets.push("checked_at = ?");
    args.push(patch.checkedAt);
  }
  if (patch.isDefault !== undefined) {
    sets.push("is_default = ?");
    args.push(patch.isDefault ? 1 : 0);
  }
  if (!sets.length) return getConnection(env, id);

  const deliveryChanged =
    patch.settings !== undefined ||
    patch.secretsEnc !== undefined ||
    patch.webhookSecretEnc !== undefined;
  if (deliveryChanged) {
    sets.push("updated_at = ?");
    args.push(now());
  }
  args.push(id);

  const statements: D1PreparedStatement[] = [];
  if (patch.isDefault) {
    statements.push(env.DB.prepare("UPDATE connections SET is_default = 0 WHERE is_default = 1 AND id != ?").bind(id));
  }
  statements.push(env.DB.prepare(`UPDATE connections SET ${sets.join(", ")} WHERE id = ?`).bind(...args));
  if (patch.isDefault) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO instance_defaults (key, value) VALUES ('default_connection_id', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).bind(id),
    );
  }
  await env.DB.batch(statements);
  return getConnection(env, id);
}

export async function deleteConnection(env: Env, id: string): Promise<boolean> {
  const res = await env.DB.prepare("DELETE FROM connections WHERE id = ?").bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function setDefaultConnection(env: Env, id: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("UPDATE connections SET is_default = 0 WHERE is_default = 1"),
    env.DB.prepare("UPDATE connections SET is_default = 1 WHERE id = ?").bind(id),
    env.DB.prepare(
      `INSERT INTO instance_defaults (key, value) VALUES ('default_connection_id', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).bind(id),
  ]);
}

export async function recordConnectionCheck(
  env: Env,
  id: string,
  status: ConnectionStatus,
  detail: string | null,
  checkedAt = now(),
): Promise<void> {
  await env.DB.prepare(
    `UPDATE connections SET status = ?, status_detail = ?, checked_at = ?
     WHERE id = ?`,
  )
    .bind(status, detail, checkedAt, id)
    .run();
}
