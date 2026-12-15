// Instance secrets for the Node runtime (design 14.6).
//
// SESSION_SECRET, MANAGE_SECRET and SECRETS_KEY come from the environment when set. Any that are missing
// are generated once with a CSPRNG (32 random bytes, hex) and kept in a secrets file next to the SQLite
// database (`<dir of BYDEL_DB_PATH>/bydel-secrets.json`, or BYDEL_SECRETS_FILE), mode 0600, so a plain
// `docker run -v bydel-data:/data ...` works with no setup and keeps the same secrets after a restart or an
// image upgrade. Values are never logged; only the names of generated keys and the file path are.

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export const INSTANCE_SECRET_NAMES = ["SESSION_SECRET", "MANAGE_SECRET", "SECRETS_KEY"] as const;
export type InstanceSecretName = (typeof INSTANCE_SECRET_NAMES)[number];

export const SECRETS_FILE_NAME = "bydel-secrets.json";
const MIN_SECRET_LENGTH = 16;

export interface ResolvedNodeSecrets {
  /** A copy of the input environment with every instance secret filled in. */
  env: Record<string, string | undefined>;
  /** The secrets file used, or null when every secret came from the environment (or the DB is in memory). */
  file: string | null;
  /** Names generated during this call (written to `file`). */
  generated: InstanceSecretName[];
  /** Names read from `file` (generated on an earlier start). */
  fromFile: InstanceSecretName[];
}

function usable(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length >= MIN_SECRET_LENGTH;
}

/** Where the secrets file lives for a database path; null for an in-memory database. */
export function secretsFilePath(dbPath: string, srcEnv: Record<string, string | undefined>): string | null {
  const explicit = srcEnv.BYDEL_SECRETS_FILE?.trim();
  if (explicit) return path.resolve(explicit);
  if (dbPath === ":memory:") return null;
  return path.join(path.dirname(path.resolve(dbPath)), SECRETS_FILE_NAME);
}

function readSecretsFile(file: string): Partial<Record<InstanceSecretName, string>> {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    throw new Error(`Cannot read the secrets file ${file}: ${(err as NodeJS.ErrnoException).code ?? "error"}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Never echo the content: it holds secrets.
    throw new Error(`The secrets file ${file} is not valid JSON. Fix or remove it (removing it signs everyone out).`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`The secrets file ${file} must hold a JSON object.`);
  }
  const out: Partial<Record<InstanceSecretName, string>> = {};
  for (const name of INSTANCE_SECRET_NAMES) {
    const value = (parsed as Record<string, unknown>)[name];
    if (typeof value === "string" && usable(value)) out[name] = value.trim();
  }
  return out;
}

/** Write the secrets file with mode 0600 without ever leaving a readable or half-written file behind. */
function writeSecretsFile(file: string, values: Partial<Record<InstanceSecretName, string>>, replace: boolean): boolean {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const body = `${JSON.stringify(values, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
  try {
    chmodSync(tmp, 0o600);
    if (replace) {
      renameSync(tmp, file);
      return true;
    }
    // First creation: link() fails if another process created the file meanwhile, so two containers
    // starting at once on one volume never end up with different secrets.
    try {
      linkSync(tmp, file);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Fill SESSION_SECRET, MANAGE_SECRET and SECRETS_KEY: environment first, then the secrets file, then a new
 * random value saved to the secrets file. Never logs a value.
 */
export function resolveNodeSecrets(
  srcEnv: Record<string, string | undefined>,
  dbPath: string,
): ResolvedNodeSecrets {
  const env = { ...srcEnv };
  // Only unset or empty names are filled. A value that is set but too short is left alone, so the runtime
  // refuses to start (fail closed) instead of quietly replacing what the operator configured.
  const missing = INSTANCE_SECRET_NAMES.filter((name) => !env[name]?.trim());
  if (missing.length === 0) return { env, file: null, generated: [], fromFile: [] };

  const file = secretsFilePath(dbPath, srcEnv);
  if (!file) return { env, file: null, generated: [], fromFile: [] };

  for (let attempt = 0; attempt < 3; attempt++) {
    const exists = existsSync(file);
    const stored = exists ? readSecretsFile(file) : {};
    if (exists) {
      try {
        chmodSync(file, 0o600);
      } catch {
        // Non-POSIX filesystems may not support chmod.
      }
    }
    const fromFile = missing.filter((name) => stored[name]);
    const toGenerate = missing.filter((name) => !stored[name]);
    if (toGenerate.length === 0) {
      for (const name of fromFile) env[name] = stored[name];
      return { env, file, generated: [], fromFile };
    }
    const next = { ...stored };
    for (const name of toGenerate) next[name] = randomBytes(32).toString("hex");
    if (!writeSecretsFile(file, next, exists)) continue; // Another process created it first: read theirs.
    for (const name of missing) env[name] = next[name];
    return { env, file, generated: toGenerate, fromFile };
  }
  throw new Error(`Could not create the secrets file ${file}.`);
}
