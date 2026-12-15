import type { Env } from "../env";

export type AdminTokenScope = "read" | "draft" | "admin";

export interface AdminTokenRow {
  id: string;
  token_hash: string;
  prefix: string;
  label: string;
  scope: AdminTokenScope;
  project_id: string | null;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

export async function insertAdminToken(
  env: Env,
  row: Omit<AdminTokenRow, "last_used_at" | "revoked_at">,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO admin_tokens (id, token_hash, prefix, label, scope, project_id, created_at, expires_at, last_used_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
  )
    .bind(
      row.id,
      row.token_hash,
      row.prefix,
      row.label,
      row.scope,
      row.project_id,
      row.created_at,
      row.expires_at,
    )
    .run();
}

export async function getAdminTokenByHash(env: Env, tokenHash: string): Promise<AdminTokenRow | null> {
  return (
    (await env.DB.prepare(
      `SELECT id, token_hash, prefix, label, scope, project_id, created_at, expires_at, last_used_at, revoked_at
       FROM admin_tokens WHERE token_hash = ?`,
    )
      .bind(tokenHash)
      .first<AdminTokenRow>()) ?? null
  );
}

export async function getAdminTokenById(env: Env, id: string): Promise<AdminTokenRow | null> {
  return (
    (await env.DB.prepare(
      `SELECT id, token_hash, prefix, label, scope, project_id, created_at, expires_at, last_used_at, revoked_at
       FROM admin_tokens WHERE id = ?`,
    )
      .bind(id)
      .first<AdminTokenRow>()) ?? null
  );
}

export async function listAdminTokens(
  env: Env,
  opts: { includeRevoked?: boolean } = {},
): Promise<AdminTokenRow[]> {
  const where = opts.includeRevoked ? "" : "WHERE revoked_at IS NULL";
  const { results } = await env.DB.prepare(
    `SELECT id, token_hash, prefix, label, scope, project_id, created_at, expires_at, last_used_at, revoked_at
     FROM admin_tokens ${where}
     ORDER BY created_at DESC
     LIMIT 200`,
  ).all<AdminTokenRow>();
  return results ?? [];
}

export async function touchAdminToken(env: Env, id: string, lastUsedSec: number): Promise<void> {
  await env.DB.prepare("UPDATE admin_tokens SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(lastUsedSec, id)
    .run();
}

export async function revokeAdminToken(env: Env, id: string, revokedAtSec: number): Promise<boolean> {
  const res = await env.DB.prepare(
    "UPDATE admin_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
  )
    .bind(revokedAtSec, id)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function revokeAllAdminTokens(env: Env, revokedAtSec: number): Promise<number> {
  const res = await env.DB.prepare(
    "UPDATE admin_tokens SET revoked_at = ? WHERE revoked_at IS NULL",
  )
    .bind(revokedAtSec)
    .run();
  return res.meta?.changes ?? 0;
}

export async function pruneAdminTokens(env: Env, cutoffSec: number): Promise<number> {
  const res = await env.DB.prepare(
    "DELETE FROM admin_tokens WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR (expires_at IS NOT NULL AND expires_at < ?)",
  )
    .bind(cutoffSec, cutoffSec)
    .run();
  return res.meta?.changes ?? 0;
}

// --- CLI PKCE auth codes (22.2) ------------------------------------------

export interface CliAuthCodeRow {
  code_hash: string;
  state: string;
  code_challenge: string;
  redirect_uri: string;
  label: string;
  scope: AdminTokenScope;
  project_id: string | null;
  token_expires_in: number | null;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}

export async function insertCliAuthCode(
  env: Env,
  row: Omit<CliAuthCodeRow, "used_at">,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO admin_cli_auth_codes
      (code_hash, state, code_challenge, redirect_uri, label, scope, project_id, token_expires_in, created_at, expires_at, used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  )
    .bind(
      row.code_hash,
      row.state,
      row.code_challenge,
      row.redirect_uri,
      row.label,
      row.scope,
      row.project_id,
      row.token_expires_in,
      row.created_at,
      row.expires_at,
    )
    .run();
}

export async function getCliAuthCodeByHash(env: Env, codeHash: string): Promise<CliAuthCodeRow | null> {
  return (
    (await env.DB.prepare(
      `SELECT code_hash, state, code_challenge, redirect_uri, label, scope, project_id, token_expires_in, created_at, expires_at, used_at
       FROM admin_cli_auth_codes WHERE code_hash = ?`,
    )
      .bind(codeHash)
      .first<CliAuthCodeRow>()) ?? null
  );
}

/** Atomically mark a one-time auth code as used. Returns true only on the first consumption. */
export async function consumeCliAuthCode(env: Env, codeHash: string, nowSec: number): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE admin_cli_auth_codes
     SET used_at = ?
     WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`,
  )
    .bind(nowSec, codeHash, nowSec)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/** Expire all unused CLI PKCE authorization codes immediately (e.g. on password change or global logout). */
export async function revokeAllCliAuthCodes(env: Env, nowSec: number): Promise<number> {
  const res = await env.DB.prepare(
    `UPDATE admin_cli_auth_codes
     SET expires_at = MIN(expires_at, ?)
     WHERE used_at IS NULL AND expires_at > ?`,
  )
    .bind(nowSec, nowSec)
    .run();
  return res.meta?.changes ?? 0;
}

export async function pruneCliAuthCodes(env: Env, cutoffSec: number): Promise<number> {
  const res = await env.DB.prepare(
    "DELETE FROM admin_cli_auth_codes WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)",
  )
    .bind(cutoffSec, cutoffSec)
    .run();
  return res.meta?.changes ?? 0;
}

// --- CLI device codes (22.2) ---------------------------------------------

export type CliDeviceCodeStatus = "pending" | "approved" | "denied" | "consumed";

export interface CliDeviceCodeRow {
  device_code_hash: string;
  user_code: string;
  status: CliDeviceCodeStatus;
  label: string | null;
  scope: AdminTokenScope | null;
  project_id: string | null;
  token_expires_in: number | null;
  created_at: number;
  expires_at: number;
  interval_sec: number;
  last_polled_at: number | null;
  approved_at: number | null;
  consumed_at: number | null;
}

export async function insertCliDeviceCode(
  env: Env,
  row: {
    device_code_hash: string;
    user_code: string;
    label: string | null;
    scope: AdminTokenScope | null;
    project_id: string | null;
    token_expires_in: number | null;
    created_at: number;
    expires_at: number;
    interval_sec: number;
  },
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO admin_cli_device_codes
      (device_code_hash, user_code, status, label, scope, project_id, token_expires_in, created_at, expires_at, interval_sec, last_polled_at, approved_at, consumed_at)
     VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
  )
    .bind(
      row.device_code_hash,
      row.user_code,
      row.label,
      row.scope,
      row.project_id,
      row.token_expires_in,
      row.created_at,
      row.expires_at,
      row.interval_sec,
    )
    .run();
}

export async function getCliDeviceCodeByHash(env: Env, deviceCodeHash: string): Promise<CliDeviceCodeRow | null> {
  return (
    (await env.DB.prepare(
      `SELECT device_code_hash, user_code, status, label, scope, project_id, token_expires_in,
              created_at, expires_at, interval_sec, last_polled_at, approved_at, consumed_at
       FROM admin_cli_device_codes WHERE device_code_hash = ?`,
    )
      .bind(deviceCodeHash)
      .first<CliDeviceCodeRow>()) ?? null
  );
}

export async function getCliDeviceCodeByUserCode(env: Env, userCode: string): Promise<CliDeviceCodeRow | null> {
  return (
    (await env.DB.prepare(
      `SELECT device_code_hash, user_code, status, label, scope, project_id, token_expires_in,
              created_at, expires_at, interval_sec, last_polled_at, approved_at, consumed_at
       FROM admin_cli_device_codes WHERE user_code = ?`,
    )
      .bind(userCode)
      .first<CliDeviceCodeRow>()) ?? null
  );
}

export async function listPendingCliDeviceCodes(env: Env, nowSec: number): Promise<CliDeviceCodeRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT device_code_hash, user_code, status, label, scope, project_id, token_expires_in,
            created_at, expires_at, interval_sec, last_polled_at, approved_at, consumed_at
     FROM admin_cli_device_codes
     WHERE status = 'pending' AND expires_at > ?
     ORDER BY created_at DESC
     LIMIT 50`,
  )
    .bind(nowSec)
    .all<CliDeviceCodeRow>();
  return results ?? [];
}

export async function approveCliDeviceCode(
  env: Env,
  userCode: string,
  opts: {
    label: string;
    scope: AdminTokenScope;
    project_id: string | null;
    token_expires_in: number | null;
    approved_at: number;
  },
): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE admin_cli_device_codes
     SET status = 'approved', label = ?, scope = ?, project_id = ?, token_expires_in = ?, approved_at = ?
     WHERE user_code = ? AND status = 'pending' AND expires_at > ?`,
  )
    .bind(
      opts.label,
      opts.scope,
      opts.project_id,
      opts.token_expires_in,
      opts.approved_at,
      userCode,
      opts.approved_at,
    )
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function denyCliDeviceCode(env: Env, userCode: string, nowSec: number): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE admin_cli_device_codes
     SET status = 'denied'
     WHERE user_code = ? AND status = 'pending' AND expires_at > ?`,
  )
    .bind(userCode, nowSec)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function touchCliDeviceCodePoll(env: Env, deviceCodeHash: string, nowSec: number): Promise<void> {
  await env.DB.prepare("UPDATE admin_cli_device_codes SET last_polled_at = ? WHERE device_code_hash = ?")
    .bind(nowSec, deviceCodeHash)
    .run();
}

export async function consumeCliDeviceCode(env: Env, deviceCodeHash: string, nowSec: number): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE admin_cli_device_codes
     SET status = 'consumed', consumed_at = ?, last_polled_at = ?
     WHERE device_code_hash = ? AND status = 'approved' AND expires_at > ?`,
  )
    .bind(nowSec, nowSec, deviceCodeHash, nowSec)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/** Revoke all pending and approved CLI device codes immediately (e.g. on password change or global logout). */
export async function revokeAllCliDeviceCodes(env: Env, nowSec: number): Promise<number> {
  const res = await env.DB.prepare(
    `UPDATE admin_cli_device_codes
     SET status = 'denied', expires_at = MIN(expires_at, ?)
     WHERE status IN ('pending', 'approved')`,
  )
    .bind(nowSec)
    .run();
  return res.meta?.changes ?? 0;
}

export async function pruneCliDeviceCodes(env: Env, cutoffSec: number): Promise<number> {
  const res = await env.DB.prepare(
    "DELETE FROM admin_cli_device_codes WHERE expires_at < ? OR (consumed_at IS NOT NULL AND consumed_at < ?)",
  )
    .bind(cutoffSec, cutoffSec)
    .run();
  return res.meta?.changes ?? 0;
}
