import type { Env } from "../env";
import { chunkForIn, sqlPlaceholders } from "./sql";

const KEY_HASH = "admin_password_hash";
const KEY_SET_AT = "admin_password_set_at";
const KEY_SESSION_GEN = "admin_session_generation";

export const ADMIN_SETTING_KEYS = {
  totpEnabled: "admin_totp_enabled",
  totpSecretEnc: "admin_totp_secret_enc",
  totpPendingEnc: "admin_totp_pending_enc",
  totpLastStep: "admin_totp_last_step",
  totpRecoveryHashes: "admin_totp_recovery_hashes",
  alertEmail: "admin_alert_email",
  alertOnSignin: "admin_alert_on_signin",
  sessionIdleSec: "admin_session_idle_sec",
  sessionAbsoluteSec: "admin_session_absolute_sec",
  setupTokenHash: "admin_setup_token_hash",
  setupTokenExpiresAt: "admin_setup_token_expires_at",
} as const;

export const DEFAULT_SESSION_IDLE_SEC = 86_400; // 24 hours
export const DEFAULT_SESSION_ABSOLUTE_SEC = 604_800; // 7 days

/** The admin password as stored. `hash` is null until the operator replaces the default password. */
export interface StoredAdminPassword {
  hash: string | null;
  /** Unix seconds of the last change; 0 while the default password is in use. */
  setAt: number;
  /** Session generation (max of password setAt and explicit revoke-all generation). */
  sessionGeneration: number;
}

export async function readAdminPassword(env: Env): Promise<StoredAdminPassword> {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings WHERE key IN (?, ?, ?)")
    .bind(KEY_HASH, KEY_SET_AT, KEY_SESSION_GEN)
    .all<{ key: string; value: string }>();
  const values = new Map((results ?? []).map((row) => [row.key, row.value]));
  const hash = values.get(KEY_HASH) || null;
  const setAtRaw = Number.parseInt(values.get(KEY_SET_AT) ?? "0", 10);
  const setAt = hash && Number.isFinite(setAtRaw) ? setAtRaw : 0;
  const genRaw = Number.parseInt(values.get(KEY_SESSION_GEN) ?? "0", 10);
  const sessionGeneration = Math.max(setAt, Number.isFinite(genRaw) ? genRaw : 0);
  return { hash, setAt, sessionGeneration };
}

export async function writeAdminPassword(env: Env, hash: string, setAt: number): Promise<void> {
  const upsert = "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value";
  await env.DB.batch([
    env.DB.prepare(upsert).bind(KEY_HASH, hash),
    env.DB.prepare(upsert).bind(KEY_SET_AT, String(setAt)),
    env.DB.prepare(upsert).bind(KEY_SESSION_GEN, String(setAt)),
  ]);
}

/**
 * Forget the admin password so the instance is unclaimed again: the next sign-in needs a fresh setup code
 * (the session generation is kept, so the old code stays dead). Same as `npm run reset-password:*`.
 */
export async function clearAdminPassword(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM settings WHERE key IN (?, ?)").bind(KEY_HASH, KEY_SET_AT).run();
}

/**
 * First-run claim (design 14.3, 17.6): store the first admin password only while none is stored, in one
 * transaction. Returns false when another request set a password first, so the one-time setup code can be
 * turned into a password exactly once, even when two claims race.
 */
export async function claimAdminPassword(env: Env, hash: string, setAt: number): Promise<boolean> {
  const upsertIfOurs =
    "INSERT INTO settings (key, value) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM settings WHERE key = ? AND value = ?) " +
    "ON CONFLICT(key) DO UPDATE SET value = excluded.value";
  const results = await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE settings.value = ''",
    ).bind(KEY_HASH, hash),
    env.DB.prepare(upsertIfOurs).bind(KEY_SET_AT, String(setAt), KEY_HASH, hash),
    env.DB.prepare(upsertIfOurs).bind(KEY_SESSION_GEN, String(setAt), KEY_HASH, hash),
  ]);
  return Number(results[0]?.meta?.changes ?? 0) > 0;
}

export async function writeAdminSessionGeneration(env: Env, generation: number): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
    .bind(KEY_SESSION_GEN, String(generation))
    .run();
}

export interface AdminSessionRow {
  jti: string;
  generation: number;
  created_at: number;
  last_seen: number;
  expires_at: number;
  revoked_at: number | null;
  user_agent: string | null;
  ip_hash: string | null;
}

export async function insertAdminSession(
  env: Env,
  row: Omit<AdminSessionRow, "revoked_at">,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO admin_sessions (jti, generation, created_at, last_seen, expires_at, revoked_at, user_agent, ip_hash)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
  )
    .bind(row.jti, row.generation, row.created_at, row.last_seen, row.expires_at, row.user_agent, row.ip_hash)
    .run();
}

export async function getAdminSession(env: Env, jti: string): Promise<AdminSessionRow | null> {
  return (
    (await env.DB.prepare(
      `SELECT jti, generation, created_at, last_seen, expires_at, revoked_at, user_agent, ip_hash
       FROM admin_sessions WHERE jti = ?`,
    )
      .bind(jti)
      .first<AdminSessionRow>()) ?? null
  );
}

export async function touchAdminSession(env: Env, jti: string, lastSeenSec: number): Promise<void> {
  await env.DB.prepare("UPDATE admin_sessions SET last_seen = ? WHERE jti = ? AND revoked_at IS NULL")
    .bind(lastSeenSec, jti)
    .run();
}

export async function revokeAdminSession(env: Env, jti: string, revokedAtSec: number): Promise<boolean> {
  const res = await env.DB.prepare(
    "UPDATE admin_sessions SET revoked_at = ? WHERE jti = ? AND revoked_at IS NULL",
  )
    .bind(revokedAtSec, jti)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function revokeAllAdminSessions(env: Env, revokedAtSec: number): Promise<number> {
  const res = await env.DB.prepare(
    "UPDATE admin_sessions SET revoked_at = ? WHERE revoked_at IS NULL",
  )
    .bind(revokedAtSec)
    .run();
  return res.meta?.changes ?? 0;
}

export async function listActiveAdminSessions(env: Env, nowSec: number): Promise<AdminSessionRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT jti, generation, created_at, last_seen, expires_at, revoked_at, user_agent, ip_hash
     FROM admin_sessions
     WHERE revoked_at IS NULL AND expires_at > ?
     ORDER BY last_seen DESC
     LIMIT 100`,
  )
    .bind(nowSec)
    .all<AdminSessionRow>();
  return results ?? [];
}

export async function pruneAdminSessions(env: Env, cutoffSec: number): Promise<number> {
  const res = await env.DB.prepare(
    "DELETE FROM admin_sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)",
  )
    .bind(cutoffSec, cutoffSec)
    .run();
  return res.meta?.changes ?? 0;
}

export interface LoginAttemptRow {
  key: string;
  failures: number;
  first_fail_at: number;
  locked_until: number;
  updated_at: number;
}

export async function getLoginAttempt(env: Env, key: string): Promise<LoginAttemptRow | null> {
  return (
    (await env.DB.prepare(
      "SELECT key, failures, first_fail_at, locked_until, updated_at FROM admin_login_attempts WHERE key = ?",
    )
      .bind(key)
      .first<LoginAttemptRow>()) ?? null
  );
}

/**
 * Atomically record one failed auth attempt for `key` within a `windowSec` rolling window
 * and return the post-increment row (no JS read-modify-write).
 */
export async function incrementLoginAttempt(
  env: Env,
  key: string,
  nowSec: number,
  windowSec: number,
): Promise<{ failures: number; first_fail_at: number; locked_until: number }> {
  const row = await env.DB.prepare(
    `INSERT INTO admin_login_attempts (key, failures, first_fail_at, locked_until, updated_at)
     VALUES (?1, 1, ?2, 0, ?2)
     ON CONFLICT(key) DO UPDATE SET
       failures      = CASE WHEN ?2 - first_fail_at <= ?3 THEN failures + 1 ELSE 1 END,
       first_fail_at = CASE WHEN ?2 - first_fail_at <= ?3 THEN first_fail_at ELSE ?2 END,
       updated_at    = ?2
     RETURNING failures, first_fail_at, locked_until`,
  )
    .bind(key, nowSec, windowSec)
    .first<{ failures: number; first_fail_at: number; locked_until: number }>();
  return row ?? { failures: 1, first_fail_at: nowSec, locked_until: 0 };
}

/** Atomically extend `locked_until` monotonically for `key` and return the stored `locked_until`. */
export async function lockLoginAttempt(
  env: Env,
  key: string,
  lockedUntil: number,
  nowSec: number,
): Promise<number> {
  const row = await env.DB.prepare(
    `UPDATE admin_login_attempts
     SET locked_until = MAX(locked_until, ?1), updated_at = MAX(updated_at, ?2)
     WHERE key = ?3
     RETURNING locked_until`,
  )
    .bind(lockedUntil, nowSec, key)
    .first<{ locked_until: number }>();
  return row?.locked_until ?? lockedUntil;
}

export async function clearLoginAttempt(env: Env, key: string): Promise<void> {
  await env.DB.prepare("DELETE FROM admin_login_attempts WHERE key = ?").bind(key).run();
}

export async function pruneLoginAttempts(env: Env, cutoffSec: number): Promise<number> {
  const res = await env.DB.prepare(
    "DELETE FROM admin_login_attempts WHERE updated_at < ? AND locked_until < ?",
  )
    .bind(cutoffSec, cutoffSec)
    .run();
  return res.meta?.changes ?? 0;
}

export interface StoredAdminSecuritySettings {
  totpEnabled: boolean;
  totpSecretEnc: string | null;
  totpPendingEnc: string | null;
  totpLastStep: number;
  totpRecoveryHashes: string[];
  alertEmail: string | null;
  alertOnSignin: boolean;
  sessionIdleSec: number;
  sessionAbsoluteSec: number;
  setupTokenHash: string | null;
  setupTokenExpiresAt: number;
}

export async function readAdminSecuritySettings(env: Env): Promise<StoredAdminSecuritySettings> {
  const keys = Object.values(ADMIN_SETTING_KEYS);
  const [settingsChunks, recoveryRes] = await Promise.all([
    Promise.all(
      chunkForIn(keys, 0).map((chunk) =>
        env.DB.prepare(`SELECT key, value FROM settings WHERE key IN (${sqlPlaceholders(chunk.length, ", ")})`)
          .bind(...chunk)
          .all<{ key: string; value: string }>(),
      ),
    ),
    env.DB.prepare("SELECT hash FROM admin_recovery_codes").all<{ hash: string }>(),
  ]);
  const results = settingsChunks.flatMap((res) => res.results ?? []);
  const map = new Map(results.map((r) => [r.key, r.value]));

  // Migration 0021 moved any legacy JSON list into admin_recovery_codes; the table is the only source.
  const recoveryHashes: string[] = (recoveryRes.results ?? [])
    .map((r) => r.hash)
    .filter((h) => typeof h === "string" && h.length > 0);

  const idleRaw = Number.parseInt(map.get(ADMIN_SETTING_KEYS.sessionIdleSec) ?? "", 10);
  const absRaw = Number.parseInt(map.get(ADMIN_SETTING_KEYS.sessionAbsoluteSec) ?? "", 10);
  const lastStepRaw = Number.parseInt(map.get(ADMIN_SETTING_KEYS.totpLastStep) ?? "-1", 10);
  const setupExpRaw = Number.parseInt(map.get(ADMIN_SETTING_KEYS.setupTokenExpiresAt) ?? "0", 10);
  const alertEmailRaw = (map.get(ADMIN_SETTING_KEYS.alertEmail) ?? "").trim();

  return {
    totpEnabled: map.get(ADMIN_SETTING_KEYS.totpEnabled) === "1" && Boolean(map.get(ADMIN_SETTING_KEYS.totpSecretEnc)),
    totpSecretEnc: map.get(ADMIN_SETTING_KEYS.totpSecretEnc) || null,
    totpPendingEnc: map.get(ADMIN_SETTING_KEYS.totpPendingEnc) || null,
    totpLastStep: Number.isFinite(lastStepRaw) ? lastStepRaw : -1,
    totpRecoveryHashes: recoveryHashes,
    alertEmail: alertEmailRaw || null,
    alertOnSignin: map.get(ADMIN_SETTING_KEYS.alertOnSignin) !== "0",
    sessionIdleSec: Number.isFinite(idleRaw) && idleRaw > 0 ? idleRaw : DEFAULT_SESSION_IDLE_SEC,
    sessionAbsoluteSec: Number.isFinite(absRaw) && absRaw > 0 ? absRaw : DEFAULT_SESSION_ABSOLUTE_SEC,
    setupTokenHash: map.get(ADMIN_SETTING_KEYS.setupTokenHash) || null,
    setupTokenExpiresAt: Number.isFinite(setupExpRaw) ? setupExpRaw : 0,
  };
}

export async function writeAdminSettings(env: Env, entries: [string, string][]): Promise<void> {
  if (!entries.length) return;
  const stmt = env.DB.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  await env.DB.batch(entries.map(([k, v]) => stmt.bind(k, v)));
}

export async function deleteAdminSettings(env: Env, keys: string[]): Promise<void> {
  if (!keys.length) return;
  for (const chunk of chunkForIn(keys, 0)) {
    await env.DB.prepare(`DELETE FROM settings WHERE key IN (${sqlPlaceholders(chunk.length, ", ")})`)
      .bind(...chunk)
      .run();
  }
}

/**
 * Atomically advance `admin_totp_last_step` to `step` only if the stored step is strictly less
 * than `step` (or absent). Returns true iff exactly one row was inserted or updated.
 */
export async function consumeTotpStep(env: Env, step: number): Promise<boolean> {
  if (!Number.isInteger(step) || step < 0) return false;
  const res = await env.DB.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value
     WHERE CAST(settings.value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
  )
    .bind(ADMIN_SETTING_KEYS.totpLastStep, String(step))
    .run();
  return (res.meta?.changes ?? 0) === 1;
}

/** Replace all stored single-use recovery code hashes atomically and remove any legacy JSON entry. */
export async function replaceAdminRecoveryCodes(env: Env, hashes: string[]): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000);
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare("DELETE FROM admin_recovery_codes"),
    env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(ADMIN_SETTING_KEYS.totpRecoveryHashes),
  ];
  for (const hash of hashes) {
    stmts.push(
      env.DB.prepare("INSERT OR IGNORE INTO admin_recovery_codes (hash, created_at) VALUES (?, ?)").bind(
        hash,
        nowSec,
      ),
    );
  }
  await env.DB.batch(stmts);
}

/** Delete all stored recovery code hashes (used when disabling TOTP). */
export async function clearAdminRecoveryCodes(env: Env): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM admin_recovery_codes"),
    env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(ADMIN_SETTING_KEYS.totpRecoveryHashes),
  ]);
}

/**
 * Atomically consume a single-use recovery code hash.
 * Returns true iff exactly one row was deleted.
 */
export async function consumeAdminRecoveryCode(env: Env, hash: string): Promise<boolean> {
  if (!hash) return false;
  const res = await env.DB.prepare("DELETE FROM admin_recovery_codes WHERE hash = ?").bind(hash).run();
  return (res.meta?.changes ?? 0) === 1;
}
