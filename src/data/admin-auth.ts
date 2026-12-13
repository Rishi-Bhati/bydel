import type { Env } from "../env";

const KEY_HASH = "admin_password_hash";
const KEY_SET_AT = "admin_password_set_at";

/** The admin password as stored. `hash` is null until the operator replaces the default password. */
export interface StoredAdminPassword {
  hash: string | null;
  /** Unix seconds of the last change; 0 while the default password is in use. */
  setAt: number;
}

export async function readAdminPassword(env: Env): Promise<StoredAdminPassword> {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings WHERE key IN (?, ?)")
    .bind(KEY_HASH, KEY_SET_AT)
    .all<{ key: string; value: string }>();
  const values = new Map((results ?? []).map((row) => [row.key, row.value]));
  const hash = values.get(KEY_HASH) || null;
  const setAt = Number.parseInt(values.get(KEY_SET_AT) ?? "0", 10);
  return { hash, setAt: hash && Number.isFinite(setAt) ? setAt : 0 };
}

export async function writeAdminPassword(env: Env, hash: string, setAt: number): Promise<void> {
  const upsert = "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value";
  await env.DB.batch([
    env.DB.prepare(upsert).bind(KEY_HASH, hash),
    env.DB.prepare(upsert).bind(KEY_SET_AT, String(setAt)),
  ]);
}
