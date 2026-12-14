// Shared helper for `install.sh --with-unsent` (design 14.6, paired Cloudflare stack).
//
// It encrypts the Unsent connection credentials exactly as src/delivery/secrets.ts does at runtime
// (`bydel:secrets-key:v1:<SECRETS_KEY>` -> SHA-256 -> AES-256-GCM, `v1:` + base64(iv || ciphertext)),
// and builds the D1 SQL that creates the default `unsent-primary` connection.
//
// Kept free of Node-only globals so the Workers test suite can import it too. The installer's
// dry-run plan is tested separately (test/install-stack.test.mjs).

const PREFIX = "v1:";
const IV_BYTES = 12;
const encoder = new TextEncoder();

export const STACK_CONNECTION_ID = "unsent-primary";
export const STACK_CONNECTION_ADAPTER = "unsent";
export const STACK_BINDING_NAME = "UNSENT";

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

async function deriveKey(secretsKey) {
  if (!secretsKey) throw new Error("SECRETS_KEY is required to encrypt connection secrets.");
  const material = encoder.encode(`bydel:secrets-key:v1:${secretsKey}`);
  const digest = await crypto.subtle.digest("SHA-256", material);
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt"]);
}

export async function encryptString(secretsKey, plaintext) {
  const key = await deriveKey(secretsKey);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(plaintext)),
  );
  const combined = new Uint8Array(IV_BYTES + encrypted.length);
  combined.set(iv, 0);
  combined.set(encrypted, IV_BYTES);
  return `${PREFIX}${bytesToBase64(combined)}`;
}

function sqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function requireMatch(label, value, re) {
  if (!re.test(value)) throw new Error(`Invalid ${label}: ${JSON.stringify(value)}`);
}

function trimUrl(value) {
  return String(value).replace(/\/+$/, "");
}

/**
 * Build the SQL that makes `unsent-primary` the default delivery connection.
 *
 * Idempotent: a re-run replaces the encrypted credentials and keeps the same connection row.
 * Never logs or returns the plaintext credentials.
 */
export async function buildStackConnectionSql({
  secretsKey,
  connectionId = STACK_CONNECTION_ID,
  label,
  bindingName = STACK_BINDING_NAME,
  baseUrl,
  apiKey,
  apiSecret = "",
  webhookSecret,
  instanceUrl = "",
}) {
  requireMatch("connection id", connectionId, /^[a-z0-9][a-z0-9-]{0,63}$/);
  requireMatch("binding name", bindingName, /^[A-Za-z_][A-Za-z0-9_]*$/);
  if (bindingName === "DB" || bindingName === "ASSETS") {
    throw new Error(`Invalid binding name: ${bindingName} is reserved by Bydel.`);
  }
  requireMatch("base URL", trimUrl(baseUrl), /^https:\/\/[^\s]+$/);
  requireMatch("API key", apiKey, /^[\x21-\x7e]+$/);
  requireMatch("webhook secret", webhookSecret, /^[\x21-\x7e]+$/);
  if (apiSecret) requireMatch("API secret", apiSecret, /^[\x21-\x7e]+$/);
  if (instanceUrl) requireMatch("instance URL", trimUrl(instanceUrl), /^https:\/\/[^\s]+$/);

  const settings = {
    binding_name: bindingName,
    base_url: trimUrl(baseUrl),
  };
  const secrets = { api_key: apiKey };
  if (apiSecret) secrets.api_secret = apiSecret;

  const secretsEnc = await encryptString(secretsKey, JSON.stringify(secrets));
  const webhookSecretEnc = await encryptString(secretsKey, webhookSecret);
  const nowExpr = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
  const connectionLabel = label || `Unsent (${bindingName.toLowerCase()})`;

  let sql = `UPDATE connections SET is_default = 0 WHERE is_default = 1;
INSERT INTO connections (
  id, adapter, label, settings, secrets_enc, max_per_minute, daily_cap, queue_high_water,
  webhook_secret_enc, status, is_default, created_at, updated_at
) VALUES (
  ${sqlString(connectionId)},
  ${sqlString(STACK_CONNECTION_ADAPTER)},
  ${sqlString(connectionLabel)},
  ${sqlString(JSON.stringify(settings))},
  ${sqlString(secretsEnc)},
  60,
  NULL,
  NULL,
  ${sqlString(webhookSecretEnc)},
  'unchecked',
  1,
  ${nowExpr},
  ${nowExpr}
)
ON CONFLICT(id) DO UPDATE SET
  adapter = excluded.adapter,
  label = excluded.label,
  settings = excluded.settings,
  secrets_enc = excluded.secrets_enc,
  webhook_secret_enc = excluded.webhook_secret_enc,
  status = excluded.status,
  is_default = excluded.is_default,
  updated_at = excluded.updated_at;
INSERT INTO instance_defaults (key, value)
VALUES ('default_connection_id', ${sqlString(connectionId)})
ON CONFLICT(key) DO UPDATE SET value = excluded.value;
`;

  if (instanceUrl) {
    sql += `UPDATE instance
SET public_url = ${sqlString(trimUrl(instanceUrl))}
WHERE id = (SELECT id FROM instance LIMIT 1);
`;
  }

  return sql;
}
