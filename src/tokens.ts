import type { Env } from "./env";
import { requireSecret } from "./env";
import { DEFAULT_PROJECT_ID } from "./data/global";

export type Purpose = "unsubscribe" | "manage";

const enc = new TextEncoder();
const TOKEN_VERSION = "v1";
const HKDF_SALT = enc.encode("bydel-project-token-v1");
const UUID_RE = /^[a-f0-9-]{36}$/i;

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(value: string): Uint8Array {
  const s = value.replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  const raw = atob(s + pad);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Legacy v0 HMAC using raw MANAGE_SECRET (default project fallback only). */
async function legacyHmac(secret: string, message: string): Promise<string> {
  const valid = requireSecret(secret, "MANAGE_SECRET");
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(valid),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message))));
}

/**
 * Derive a per-project HMAC-SHA256 key from `MANAGE_SECRET` via HKDF-SHA256
 * (isolation rule 5.5). Each project gets an independent signing key.
 */
async function deriveProjectKey(secret: string, projectId: string): Promise<CryptoKey> {
  const valid = requireSecret(secret, "MANAGE_SECRET");
  const baseKey = await crypto.subtle.importKey("raw", enc.encode(valid), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: HKDF_SALT,
      info: enc.encode(`project:${projectId}`),
    },
    baseKey,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
}

async function projectHmac(secret: string, projectId: string, message: string): Promise<string> {
  const key = await deriveProjectKey(secret, projectId);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message))));
}

/**
 * Stateless, unguessable per-project link token: `v1.<projectId>.<subscriberId>.<purpose>.<hmac>`.
 * No expiry: these links live in old newsletters and must keep working for years.
 */
export async function linkToken(
  env: Env,
  subscriberId: string,
  purpose: Purpose,
  projectId = DEFAULT_PROJECT_ID,
): Promise<string> {
  const payload = `${TOKEN_VERSION}.${projectId}.${subscriberId}.${purpose}`;
  const sig = await projectHmac(env.MANAGE_SECRET, projectId, payload);
  return `${payload}.${sig}`;
}

/**
 * Verify a per-project link token.
 * Rejects tokens minted for a different project (rule 5.5).
 * Gracefully verifies legacy `<id>.<purpose>.<hmac>` tokens for the `default` project only.
 */
export async function parseLinkToken(
  env: Env,
  token: string,
  purpose: Purpose,
  projectId = DEFAULT_PROJECT_ID,
): Promise<string | null> {
  const parts = token.split(".");
  if (parts.length === 5 && parts[0] === TOKEN_VERSION) {
    const [, tokProject, id, gotPurpose, sig] = parts as [string, string, string, string, string];
    if (tokProject !== projectId || gotPurpose !== purpose) return null;
    if (!UUID_RE.test(id)) return null;
    const expected = await projectHmac(
      env.MANAGE_SECRET,
      projectId,
      `${TOKEN_VERSION}.${tokProject}.${id}.${purpose}`,
    );
    return timingSafeEqual(expected, sig) ? id : null;
  }

  // Legacy v0 fallback for the default project only.
  if (parts.length === 3 && projectId === DEFAULT_PROJECT_ID) {
    const [id, gotPurpose, sig] = parts as [string, string, string];
    if (gotPurpose !== purpose) return null;
    if (!UUID_RE.test(id)) return null;
    const expected = await legacyHmac(env.MANAGE_SECRET, `${id}.${purpose}`);
    return timingSafeEqual(expected, sig) ? id : null;
  }

  return null;
}

/**
 * Token for one sign-up, kept by the app install that made it (design 16.8):
 * `v1.<projectId>.<signupId>.signup.<hmac>`. The id is random for every sign-up, so the token says
 * nothing about the address. What it may do is looked up in `install_signups`.
 */
export async function newSignupToken(env: Env, projectId: string, signupId: string): Promise<string> {
  const payload = `${TOKEN_VERSION}.${projectId}.${signupId}.signup`;
  return `${payload}.${await projectHmac(env.MANAGE_SECRET, projectId, payload)}`;
}

/** The sign-up id in a token minted for this project, or null. */
export async function parseSignupToken(env: Env, projectId: string, token: string): Promise<string | null> {
  const parts = token.split(".");
  if (parts.length !== 5) return null;
  const [version, tokProject, signupId, purpose, sig] = parts as [string, string, string, string, string];
  if (version !== TOKEN_VERSION || tokProject !== projectId || purpose !== "signup") return null;
  if (!UUID_RE.test(signupId)) return null;
  const expected = await projectHmac(
    env.MANAGE_SECRET,
    projectId,
    `${TOKEN_VERSION}.${projectId}.${signupId}.signup`,
  );
  return timingSafeEqual(expected, sig) ? signupId : null;
}

/** Generate a legacy v0 link token (used only in tests to verify graceful fallback). */
export async function legacyLinkToken(
  env: Env,
  subscriberId: string,
  purpose: Purpose,
): Promise<string> {
  const sig = await legacyHmac(env.MANAGE_SECRET, `${subscriberId}.${purpose}`);
  return `${subscriberId}.${purpose}.${sig}`;
}

export function randomNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return b64url(bytes);
}

export async function nonceHash(nonce: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(nonce));
  return b64url(new Uint8Array(digest));
}

/**
 * Per-project signed confirmation token: `v1.<projectId>.<subscriberId>.<nonce>.<hmac>`.
 */
export async function newConfirmToken(
  env: Env,
  projectId: string,
  subscriberId: string,
  nonce: string,
): Promise<string> {
  const payload = `${TOKEN_VERSION}.${projectId}.${subscriberId}.${nonce}`;
  const sig = await projectHmac(env.MANAGE_SECRET, projectId, payload);
  return `${payload}.${sig}`;
}

/** Legacy v0 unsigned confirm token format `<subscriberId>.<nonce>`. */
export function splitConfirmToken(token: string): { id: string; nonce: string } | null {
  const idx = token.indexOf(".");
  if (idx <= 0) return null;
  const id = token.slice(0, idx);
  const nonce = token.slice(idx + 1);
  if (!UUID_RE.test(id) || nonce.length < 20) return null;
  return { id, nonce };
}

/**
 * Verify a per-project confirm token (rule 5.5).
 * Gracefully falls back to legacy `<id>.<nonce>` tokens for the `default` project only.
 */
export async function parseConfirmToken(
  env: Env,
  projectId: string,
  token: string,
): Promise<{ id: string; nonce: string } | null> {
  const parts = token.split(".");
  if (parts.length === 5 && parts[0] === TOKEN_VERSION) {
    const [, tokProject, id, nonce, sig] = parts as [string, string, string, string, string];
    if (tokProject !== projectId) return null;
    if (!UUID_RE.test(id) || nonce.length < 20) return null;
    const expected = await projectHmac(
      env.MANAGE_SECRET,
      projectId,
      `${TOKEN_VERSION}.${tokProject}.${id}.${nonce}`,
    );
    return timingSafeEqual(expected, sig) ? { id, nonce } : null;
  }

  // Legacy v0 fallback for the default project only.
  if (parts.length === 2 && projectId === DEFAULT_PROJECT_ID) {
    return splitConfirmToken(token);
  }

  return null;
}

/**
 * Per-project signed re-confirmation token:
 * `v1.<projectId>.<campaignId>.<subscriberId>.<nonce>.<hmac>`.
 * Rejects tokens minted for a different project (isolation rule 5.5).
 */
export async function newReconfirmToken(
  env: Env,
  projectId: string,
  campaignId: string,
  subscriberId: string,
  nonce: string,
): Promise<string> {
  const payload = `${TOKEN_VERSION}.${projectId}.${campaignId}.${subscriberId}.${nonce}`;
  const sig = await projectHmac(env.MANAGE_SECRET, projectId, payload);
  return `${payload}.${sig}`;
}

export async function parseReconfirmToken(
  env: Env,
  projectId: string,
  token: string,
): Promise<{ campaignId: string; subscriberId: string; nonce: string } | null> {
  const parts = token.split(".");
  if (parts.length !== 6 || parts[0] !== TOKEN_VERSION) return null;
  const [, tokProject, campaignId, subscriberId, nonce, sig] = parts as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (tokProject !== projectId) return null;
  if (!UUID_RE.test(campaignId) || !UUID_RE.test(subscriberId) || nonce.length < 20) return null;
  const expected = await projectHmac(
    env.MANAGE_SECRET,
    projectId,
    `${TOKEN_VERSION}.${tokProject}.${campaignId}.${subscriberId}.${nonce}`,
  );
  return timingSafeEqual(expected, sig) ? { campaignId, subscriberId, nonce } : null;
}

export const fromB64 = fromB64url;
