/**
 * Connection management: validation, secret encryption, masking, testing,
 * default resolution (7.8), and idempotent env-based Resend connection setup.
 */
import type { Env } from "../env";
import { now } from "../env";
import { getAdapter } from "../adapters/registry";
import type {
  Adapter,
  CheckResult,
  Connection,
  ConnectionSecrets,
  ConnectionSettings,
  Problem,
} from "../adapters/types";
import {
  createConnection,
  DEFAULT_MAX_PER_MINUTE,
  deleteConnection,
  getConnection,
  getDefaultConnection,
  getInstanceDefaults,
  listConnections,
  recordConnectionCheck,
  setDefaultConnection,
  updateConnection,
  type ConnectionRow,
  type ConnectionStatus,
} from "../data";
import { decryptSecrets, decryptString, encryptSecrets, encryptString, maskSecretKeys, SECRET_MASK } from "./secrets";

export interface MaskedConnection {
  id: string;
  adapter: string;
  label: string;
  settings: ConnectionSettings;
  secrets_set: Record<string, string>;
  has_webhook_secret: boolean;
  max_per_minute: number;
  daily_cap: number | null;
  queue_high_water: number | null;
  status: ConnectionStatus;
  status_detail: string | null;
  checked_at: string | null;
  is_default: boolean;
  capabilities: Adapter["capabilities"] | null;
  created_at: string;
  updated_at: string;
}

function parseSettingsJson(raw: string): ConnectionSettings {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as ConnectionSettings)
      : {};
  } catch {
    return {};
  }
}

function isProductionEnv(env: Env): boolean {
  return (env.ENVIRONMENT ?? "").trim().toLowerCase() === "production";
}

/** Strip any schema-marked secret keys from a connection's settings object. */
export function stripSecretSettings(adapter: Adapter | undefined, settings: ConnectionSettings): ConnectionSettings {
  const secretFieldKeys = new Set((adapter?.settingsSchema ?? []).filter((f) => f.secret).map((f) => f.key));
  const safeSettings: ConnectionSettings = {};
  for (const [k, v] of Object.entries(settings)) {
    if (!secretFieldKeys.has(k)) safeSettings[k] = v;
  }
  return safeSettings;
}

/** Never returns raw secrets, secrets_enc, or webhook_secret_enc. */
export async function maskConnection(env: Env, row: ConnectionRow): Promise<MaskedConnection> {
  const adapter = getAdapter(row.adapter);
  const settings = parseSettingsJson(row.settings);
  const safeSettings = stripSecretSettings(adapter, settings);

  let secretKeys: string[] = [];
  if (row.secrets_enc) {
    try {
      const dec = await decryptSecrets(env, row.secrets_enc);
      secretKeys = Object.keys(dec);
    } catch {
      secretKeys = ["configured"];
    }
  }

  return {
    id: row.id,
    adapter: row.adapter,
    label: row.label,
    settings: safeSettings,
    secrets_set: maskSecretKeys(secretKeys),
    has_webhook_secret: Boolean(row.webhook_secret_enc),
    max_per_minute: row.max_per_minute,
    daily_cap: row.daily_cap,
    queue_high_water: row.queue_high_water,
    status: row.status,
    status_detail: row.status_detail,
    checked_at: row.checked_at,
    is_default: row.is_default === 1,
    capabilities: adapter?.capabilities ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** The stored secret of a connection cannot be read, so nothing goes out through it until an admin enters it again. */
export class UnreadableConnectionError extends Error {
  constructor(
    readonly connectionId: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "UnreadableConnectionError";
  }
}

/** Build the runtime Connection passed to adapters (contains decrypted secrets; never return via API). */
export async function loadRuntimeConnection(
  env: Env,
  row: ConnectionRow,
  overrides?: { fetch?: typeof fetch },
): Promise<Connection> {
  const settings = parseSettingsJson(row.settings);
  if (isProductionEnv(env) && settings.allow_http_dev === true) {
    settings.allow_http_dev = false;
  }
  const secrets = await decryptSecrets(env, row.secrets_enc).catch((error: unknown) => {
    throw new UnreadableConnectionError(row.id, error);
  });
  if (row.webhook_secret_enc && !secrets.webhook_secret) {
    try {
      secrets.webhook_secret = await decryptString(env, row.webhook_secret_enc);
    } catch {
      // Ignore corrupt optional webhook secret; webhook verification will reject.
    }
  }
  const conn: Connection = {
    id: row.id,
    kind: row.adapter,
    settings,
    secrets,
  };
  const bindingName = typeof settings.binding_name === "string" ? settings.binding_name.trim() : "";
  if (
    bindingName &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(bindingName) &&
    bindingName !== "DB" &&
    bindingName !== "ASSETS"
  ) {
    const candidate = (env as unknown as Record<string, unknown>)[bindingName];
    if (
      candidate &&
      typeof candidate === "object" &&
      "fetch" in candidate &&
      typeof (candidate as { fetch: unknown }).fetch === "function"
    ) {
      conn.binding = candidate as { fetch: typeof fetch };
    }
  }
  if (overrides?.fetch) conn.fetch = overrides.fetch;
  return conn;
}

/** Where a host setting (a URL, or a mail server's name) sends to. Empty when it is not set. */
function destination(type: string, value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (type !== "url") return raw.toLowerCase().replace(/\.$/, "");
  try {
    return new URL(raw).origin;
  } catch {
    return raw;
  }
}

/**
 * Saved secrets were entered for one service. When a change points the connection at another host, they
 * have to be entered again: otherwise whoever may edit a connection, but can never see its secrets,
 * could have them sent to a server of their own. Returns one problem per saved secret that is missing
 * from `entered`; an empty value there removes the secret, so it counts.
 *
 * Webhook secrets only check what comes in and are never sent, so they stay. A connection without saved
 * secrets, for example one that relies on a service binding alone, has nothing to protect.
 */
export async function secretsToEnterAgain(
  env: Env,
  existing: ConnectionRow,
  nextSettings: ConnectionSettings,
  entered: ConnectionSecrets = {},
): Promise<Problem[]> {
  const schema = getAdapter(existing.adapter)?.settingsSchema ?? [];
  const current = parseSettingsJson(existing.settings);
  const moved = schema.find((field) => {
    if (field.type !== "url" && field.key !== "host") return false;
    const next = destination(field.type, nextSettings[field.key]);
    return next !== "" && next !== destination(field.type, current[field.key]);
  });
  if (!moved || !existing.secrets_enc) return [];
  // Secrets that cannot be read cannot be sent either.
  const saved = await decryptSecrets(env, existing.secrets_enc).catch(() => ({}));
  return Object.entries(saved)
    .filter(([key, value]) => value && !/webhook/.test(key))
    .filter(([key]) => entered[key] === undefined || entered[key] === SECRET_MASK)
    .map(([key]) => {
      const name = schema.find((field) => field.key === key)?.label ?? key;
      return {
        field: key,
        code: "secret_required_again",
        message: `${moved.label} now points to another host. Enter "${name}" again, so the saved one is not sent there.`,
      };
    });
}

export interface SaveConnectionInput {
  id: string;
  adapter: string;
  label: string;
  settings?: ConnectionSettings;
  secrets?: ConnectionSecrets;
  webhookSecret?: string | null;
  maxPerMinute?: number;
  dailyCap?: number | null;
  queueHighWater?: number | null;
  isDefault?: boolean;
}

export async function createValidatedConnection(
  env: Env,
  input: SaveConnectionInput,
): Promise<{ ok: true; connection: MaskedConnection } | { ok: false; problems: Problem[] }> {
  const adapter = getAdapter(input.adapter);
  if (!adapter) {
    return {
      ok: false,
      problems: [{ field: "adapter", code: "unknown_adapter", message: `Unknown adapter: ${input.adapter}` }],
    };
  }
  const settings = input.settings ?? {};
  const secrets = input.secrets ?? {};
  if (isProductionEnv(env) && settings.allow_http_dev === true) {
    return {
      ok: false,
      problems: [
        {
          field: "allow_http_dev",
          code: "forbidden_in_production",
          message: "allow_http_dev is only permitted in non-production environments.",
        },
      ],
    };
  }
  const problems = adapter.validate(settings, secrets);
  if (problems.length) return { ok: false, problems };

  const secretsEnc = await encryptSecrets(env, secrets);
  const webhookSecretEnc =
    input.webhookSecret && input.webhookSecret.trim()
      ? await encryptString(env, input.webhookSecret.trim())
      : null;

  const row = await createConnection(env, {
    id: input.id,
    adapter: input.adapter,
    label: input.label,
    settings: JSON.stringify(settings),
    secretsEnc,
    maxPerMinute: Math.max(1, Math.floor(input.maxPerMinute ?? DEFAULT_MAX_PER_MINUTE)),
    dailyCap: input.dailyCap ?? null,
    queueHighWater: input.queueHighWater ?? null,
    webhookSecretEnc,
    isDefault: input.isDefault ?? false,
  });
  return { ok: true, connection: await maskConnection(env, row) };
}

export async function updateValidatedConnection(
  env: Env,
  id: string,
  patch: Partial<Omit<SaveConnectionInput, "id" | "adapter">>,
): Promise<{ ok: true; connection: MaskedConnection } | { ok: false; problems: Problem[]; notFound?: boolean }> {
  const existing = await getConnection(env, id);
  if (!existing) {
    return {
      ok: false,
      notFound: true,
      problems: [{ field: "id", code: "not_found", message: "Connection not found." }],
    };
  }
  const adapter = getAdapter(existing.adapter);
  if (!adapter) {
    return {
      ok: false,
      problems: [{ field: "adapter", code: "unknown_adapter", message: `Unknown adapter: ${existing.adapter}` }],
    };
  }

  const nextSettings = patch.settings ?? parseSettingsJson(existing.settings);
  if (isProductionEnv(env) && nextSettings.allow_http_dev === true) {
    return {
      ok: false,
      problems: [
        {
          field: "allow_http_dev",
          code: "forbidden_in_production",
          message: "allow_http_dev is only permitted in non-production environments.",
        },
      ],
    };
  }
  const again = await secretsToEnterAgain(env, existing, nextSettings, patch.secrets);
  if (again.length) return { ok: false, problems: again };
  const currentSecrets = await decryptSecrets(env, existing.secrets_enc);
  const mergedSecrets: ConnectionSecrets = { ...currentSecrets };
  if (patch.secrets) {
    for (const [k, v] of Object.entries(patch.secrets)) {
      if (v === SECRET_MASK) continue; // Keep existing secret if UI echoed mask.
      if (v === undefined || v === "") delete mergedSecrets[k];
      else mergedSecrets[k] = v;
    }
  }

  const problems = adapter.validate(nextSettings, mergedSecrets);
  if (problems.length) return { ok: false, problems };

  const secretsEnc = await encryptSecrets(env, mergedSecrets);
  let webhookSecretEnc: string | null | undefined = undefined;
  if (patch.webhookSecret !== undefined) {
    if (patch.webhookSecret === SECRET_MASK) {
      webhookSecretEnc = undefined;
    } else if (patch.webhookSecret && patch.webhookSecret.trim()) {
      webhookSecretEnc = await encryptString(env, patch.webhookSecret.trim());
    } else {
      webhookSecretEnc = null;
    }
  }

  const updated = await updateConnection(env, id, {
    label: patch.label,
    settings: JSON.stringify(nextSettings),
    secretsEnc,
    maxPerMinute: patch.maxPerMinute !== undefined ? Math.max(1, Math.floor(patch.maxPerMinute)) : undefined,
    dailyCap: patch.dailyCap,
    queueHighWater: patch.queueHighWater,
    webhookSecretEnc,
    isDefault: patch.isDefault,
  });
  return { ok: true, connection: await maskConnection(env, updated!) };
}

export async function testSavedConnection(
  env: Env,
  id: string,
  overrides?: { fetch?: typeof fetch },
): Promise<CheckResult> {
  const row = await getConnection(env, id);
  if (!row) return { ok: false, code: "not_found", message: "Connection not found." };
  const adapter = getAdapter(row.adapter);
  if (!adapter) return { ok: false, code: "unknown_adapter", message: `Unknown adapter: ${row.adapter}` };

  const runtime = await loadRuntimeConnection(env, row, overrides);
  const result = await adapter.testConnection(runtime);
  await recordConnectionCheck(env, id, result.ok ? "ok" : "error", result.message, now());
  return result;
}

export async function listMaskedConnections(env: Env): Promise<MaskedConnection[]> {
  const rows = await listConnections(env);
  return Promise.all(rows.map((r) => maskConnection(env, r)));
}

export async function getMaskedConnection(env: Env, id: string): Promise<MaskedConnection | null> {
  const row = await getConnection(env, id);
  return row ? maskConnection(env, row) : null;
}

export async function removeConnection(env: Env, id: string): Promise<boolean> {
  return deleteConnection(env, id);
}

export async function makeDefaultConnection(env: Env, id: string): Promise<boolean> {
  const existing = await getConnection(env, id);
  if (!existing) return false;
  await setDefaultConnection(env, id);
  return true;
}

/**
 * Idempotently ensures a 'resend' connection exists when MAIL_MODE=resend and RESEND_API_KEY is set.
 * If the instance default is still the seeded 'outbox-default', promotes 'resend' to default.
 */
export async function ensureEnvResendConnection(env: Env): Promise<ConnectionRow | null> {
  if (env.MAIL_MODE !== "resend" || !env.RESEND_API_KEY) return null;

  const existing = await getConnection(env, "resend");
  if (existing) {
    // Keep webhook secret synced if newly added via env and missing in DB.
    if (env.RESEND_WEBHOOK_SECRET && !existing.webhook_secret_enc) {
      const dec = await decryptSecrets(env, existing.secrets_enc);
      dec.webhook_secret = env.RESEND_WEBHOOK_SECRET;
      const secretsEnc = await encryptSecrets(env, dec);
      const webhookSecretEnc = await encryptString(env, env.RESEND_WEBHOOK_SECRET);
      return (await updateConnection(env, "resend", { secretsEnc, webhookSecretEnc })) ?? existing;
    }
    return existing;
  }

  const secrets: ConnectionSecrets = { api_key: env.RESEND_API_KEY };
  if (env.RESEND_WEBHOOK_SECRET) secrets.webhook_secret = env.RESEND_WEBHOOK_SECRET;
  const secretsEnc = await encryptSecrets(env, secrets);
  const webhookSecretEnc = env.RESEND_WEBHOOK_SECRET
    ? await encryptString(env, env.RESEND_WEBHOOK_SECRET)
    : null;

  const defaults = await getInstanceDefaults(env);
  const dailyLimit = Number.parseInt(env.DAILY_SEND_LIMIT ?? defaults.daily_cap ?? "90", 10);
  const promoteDefault = !defaults.default_connection_id || defaults.default_connection_id === "outbox-default";

  try {
    return await createConnection(env, {
      id: "resend",
      adapter: "resend",
      label: "Resend (env)",
      settings: "{}",
      secretsEnc,
      maxPerMinute: DEFAULT_MAX_PER_MINUTE,
      dailyCap: Number.isFinite(dailyLimit) && dailyLimit > 0 ? dailyLimit : null,
      queueHighWater: null,
      webhookSecretEnc,
      status: "unchecked",
      isDefault: promoteDefault,
    });
  } catch {
    // Concurrent creation race: read back the created row.
    return getConnection(env, "resend");
  }
}

/**
 * Resolve connection per design 7.8:
 * sender.connection_id -> project.defaults.connection_id -> instance default connection.
 */
export async function resolveConnectionRow(
  env: Env,
  opts: {
    senderConnectionId?: string | null;
    projectConnectionId?: string | null;
  },
): Promise<ConnectionRow> {
  if (env.MAIL_MODE === "resend" && env.RESEND_API_KEY) {
    await ensureEnvResendConnection(env);
  }

  if (opts.senderConnectionId) {
    const conn = await getConnection(env, opts.senderConnectionId);
    if (conn) return conn;
  }
  if (opts.projectConnectionId) {
    const conn = await getConnection(env, opts.projectConnectionId);
    if (conn) return conn;
  }
  const def = await getDefaultConnection(env);
  if (def) return def;

  // Last-resort fallback: create outbox-default if DB was emptied.
  return createConnection(env, {
    id: "outbox-default",
    adapter: "outbox",
    label: "Outbox (local)",
    settings: "{}",
    secretsEnc: null,
    maxPerMinute: DEFAULT_MAX_PER_MINUTE,
    dailyCap: null,
    queueHighWater: null,
    webhookSecretEnc: null,
    status: "ok",
    isDefault: true,
  });
}
