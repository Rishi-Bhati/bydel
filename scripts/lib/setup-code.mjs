// Node helpers for the first-run setup code (design 14.3, 17.6). The derivation must match
// src/setup-code.ts exactly; test/install-scripts.test.mjs checks both against each other and against openssl.
import { createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

export const SETUP_CODE_CONTEXT = "bydel-setup-code:v1:";

/** first 16 hex characters of HMAC-SHA256(SESSION_SECRET, "bydel-setup-code:v1:<generation>"), in groups of 4. */
export function deriveSetupCode(sessionSecret, generation = 0) {
  const secret = typeof sessionSecret === "string" ? sessionSecret.trim() : "";
  if (secret.length < 16) throw new Error("SESSION_SECRET is missing or shorter than 16 characters.");
  const gen = Number.isFinite(generation) && generation > 0 ? Math.floor(generation) : 0;
  const hex = createHmac("sha256", secret).update(`${SETUP_CODE_CONTEXT}${gen}`).digest("hex").slice(0, 16);
  return hex.match(/.{4}/g).join("-");
}

/** Read KEY=value lines from a dotenv-style file (.env or .dev.vars). Missing file: empty object. */
export function readDotenv(file) {
  const out = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    let value = m[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

const PASSWORD_KEYS = ["admin_password_hash", "admin_password_set_at", "admin_session_generation"];

/** Turn `settings` rows into { claimed, generation } the same way src/data/admin-auth.ts does. */
export function passwordStateFromRows(rows) {
  const values = new Map((rows ?? []).map((r) => [r.key, String(r.value ?? "")]));
  const hash = values.get("admin_password_hash") || "";
  const setAt = hash ? Number.parseInt(values.get("admin_password_set_at") ?? "0", 10) || 0 : 0;
  const gen = Number.parseInt(values.get("admin_session_generation") ?? "0", 10) || 0;
  return { claimed: Boolean(hash), generation: Math.max(setAt, gen) };
}

/**
 * Read the admin password state from D1 with wrangler (`mode` is "local" or "remote").
 * Returns null when the query fails (for example before the first migration).
 */
export function queryPasswordState(mode, { wrangler = "wrangler", persistTo, cwd } = {}) {
  const args = ["d1", "execute", "DB", mode === "remote" ? "--remote" : "--local", "--json", "--command",
    `SELECT key, value FROM settings WHERE key IN (${PASSWORD_KEYS.map((k) => `'${k}'`).join(", ")})`];
  if (mode !== "remote" && persistTo) args.push("--persist-to", persistTo);
  const res = spawnSync(wrangler, args, { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "pipe"] });
  if (res.status !== 0) return null;
  try {
    const parsed = JSON.parse(res.stdout);
    const rows = Array.isArray(parsed) ? parsed.flatMap((p) => p?.results ?? []) : parsed?.results ?? [];
    return passwordStateFromRows(rows);
  } catch {
    return null;
  }
}
