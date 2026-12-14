/**
 * AES-256-GCM encryption for delivery connection secrets at rest (design 17.6).
 * Key is derived from `env.SECRETS_KEY`, falling back to a domain-separated derivation
 * from `env.SESSION_SECRET` with a one-time warning.
 */
import type { Env } from "../env";
import { requireSecret } from "../env";
import type { ConnectionSecrets } from "../adapters/types";

const PREFIX = "v1:";
const IV_BYTES = 12;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let warnedFallback = false;

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveKey(env: Env): Promise<CryptoKey> {
  let rawMaterial: Uint8Array;
  const configuredKey = env.SECRETS_KEY?.trim() || env.BYDEL_ENCRYPTION_KEY?.trim();
  if (configuredKey) {
    rawMaterial = encoder.encode(`bydel:secrets-key:v1:${requireSecret(configuredKey, "SECRETS_KEY")}`);
  } else {
    if (!warnedFallback) {
      warnedFallback = true;
      console.warn(
        "bydel: SECRETS_KEY is not set; deriving connection encryption key from SESSION_SECRET. Set SECRETS_KEY for production.",
      );
    }
    rawMaterial = encoder.encode(
      `bydel:secrets-fallback:v1:${requireSecret(env.SESSION_SECRET, "SESSION_SECRET")}`,
    );
  }
  const digest = await crypto.subtle.digest("SHA-256", rawMaterial);
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptString(env: Env, plaintext: string): Promise<string> {
  const key = await deriveKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(plaintext)),
  );
  const combined = new Uint8Array(IV_BYTES + encrypted.length);
  combined.set(iv, 0);
  combined.set(encrypted, IV_BYTES);
  return `${PREFIX}${bytesToBase64(combined)}`;
}

export async function decryptString(env: Env, ciphertext: string): Promise<string> {
  if (!ciphertext.startsWith(PREFIX)) {
    throw new Error("invalid_secret_ciphertext");
  }
  const combined = base64ToBytes(ciphertext.slice(PREFIX.length));
  if (combined.length <= IV_BYTES) {
    throw new Error("invalid_secret_ciphertext");
  }
  const iv = combined.subarray(0, IV_BYTES);
  const data = combined.subarray(IV_BYTES);
  const key = await deriveKey(env);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
  return decoder.decode(plain);
}

export async function encryptSecrets(
  env: Env,
  secrets: ConnectionSecrets,
): Promise<string | null> {
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(secrets)) {
    if (typeof v === "string" && v.length > 0) cleaned[k] = v;
  }
  if (!Object.keys(cleaned).length) return null;
  return encryptString(env, JSON.stringify(cleaned));
}

export async function decryptSecrets(
  env: Env,
  secretsEnc: string | null | undefined,
): Promise<ConnectionSecrets> {
  if (!secretsEnc) return {};
  const json = await decryptString(env, secretsEnc);
  const parsed = JSON.parse(json) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: ConnectionSecrets = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export const SECRET_MASK = "••••••••";

/** Return a safe masked map indicating which secret keys are set (never exposes raw values). */
export function maskSecretKeys(keys: Iterable<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) out[k] = SECRET_MASK;
  return out;
}
