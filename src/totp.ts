/**
 * RFC 6238 / RFC 4226 TOTP (HMAC-SHA-1, 6 digits, 30s period) and single-use recovery codes
 * using only Web Crypto APIs (no external dependencies).
 */
import { sha256Hex, timingSafeEqual } from "./auth";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const TOTP_PERIOD_SEC = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW = 1;
export const RECOVERY_CODE_COUNT = 8;

const enc = new TextEncoder();

export function base32Encode(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i]!;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  }
  return out;
}

export function base32Decode(input: string): Uint8Array {
  const clean = input.toUpperCase().replace(/[\s=-]+/g, "");
  if (!clean.length) throw new Error("empty_base32");
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]!);
    if (idx < 0) throw new Error("invalid_base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

/** Generate a 160-bit (20-byte) Base32-encoded TOTP secret. */
export function generateTotpSecret(): string {
  return base32Encode(crypto.getRandomValues(new Uint8Array(20)));
}

/** Build an otpauth:// URI for authenticator apps. */
export function buildTotpUri(secret: string, issuer = "Bydel", account = "admin"): string {
  const cleanIssuer = issuer.trim() || "Bydel";
  const cleanAccount = account.trim() || "admin";
  const label = `${encodeURIComponent(cleanIssuer)}:${encodeURIComponent(cleanAccount)}`;
  const params = new URLSearchParams({
    secret,
    issuer: cleanIssuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SEC),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/** Compute the 6-digit TOTP code for a given Unix timestamp (seconds). */
export async function generateTotpCode(
  secret: string,
  timeSec = Math.floor(Date.now() / 1000),
  stepSec = TOTP_PERIOD_SEC,
  digits = TOTP_DIGITS,
): Promise<string> {
  const counter = Math.floor(timeSec / stepSec);
  const counterBytes = new Uint8Array(8);
  let c = BigInt(counter);
  for (let i = 7; i >= 0; i--) {
    counterBytes[i] = Number(c & 0xffn);
    c >>= 8n;
  }

  const keyBytes = base32Decode(secret);
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const hmac = new Uint8Array(await crypto.subtle.sign("HMAC", key, counterBytes));
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  const mod = 10 ** digits;
  return String(binary % mod).padStart(digits, "0");
}

export interface VerifyTotpResult {
  valid: boolean;
  step?: number;
}

/**
 * Verify a 6-digit TOTP code within ±window steps, rejecting codes at or before `lastAcceptedStep`
 * to prevent replay within the same 30-second step.
 */
export async function verifyTotpCode(
  secret: string,
  code: string,
  opts: { nowSec?: number; window?: number; lastAcceptedStep?: number } = {},
): Promise<VerifyTotpResult> {
  const cleaned = code.replace(/[\s-]+/g, "");
  if (!/^\d{6}$/.test(cleaned)) return { valid: false };

  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const window = opts.window ?? TOTP_WINDOW;
  const currentStep = Math.floor(nowSec / TOTP_PERIOD_SEC);
  const lastStep = opts.lastAcceptedStep ?? -1;
  const givenBytes = enc.encode(cleaned);

  for (let delta = -window; delta <= window; delta++) {
    const step = currentStep + delta;
    if (step < 0 || step <= lastStep) continue;
    const expected = await generateTotpCode(secret, step * TOTP_PERIOD_SEC);
    if (timingSafeEqual(givenBytes, enc.encode(expected))) {
      return { valid: true, step };
    }
  }
  return { valid: false };
}

/** Generate human-readable single-use recovery codes (e.g. `ABCDE-FGHIJ`). */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const bytes = crypto.getRandomValues(new Uint8Array(10));
    let raw = "";
    for (let j = 0; j < 10; j++) {
      raw += RECOVERY_ALPHABET[bytes[j]! % RECOVERY_ALPHABET.length]!;
    }
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
  }
  return codes;
}

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export async function hashRecoveryCode(code: string): Promise<string> {
  return sha256Hex(`bydel:recovery:v1:${normalizeRecoveryCode(code)}`);
}

/** Check a recovery code against stored SHA-256 hashes; returns matching index or -1. */
export async function matchRecoveryCode(code: string, hashes: string[]): Promise<number> {
  const norm = normalizeRecoveryCode(code);
  if (norm.length < 8) return -1;
  const target = enc.encode(await hashRecoveryCode(norm));
  let matched = -1;
  for (let i = 0; i < hashes.length; i++) {
    if (timingSafeEqual(target, enc.encode(hashes[i]!))) {
      matched = i;
    }
  }
  return matched;
}
