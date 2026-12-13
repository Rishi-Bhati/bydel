import type { Env } from "./env";
import { ADMIN_HEADER, fail, json } from "./http";
import { readAdminPassword, writeAdminPassword } from "./data/admin-auth";

const COOKIE = "bydel_admin";
const SESSION_DAYS = 30;
const ITERATIONS = 100_000;

/**
 * Every new instance starts with this password. Until it is changed, a signed-in admin can only set a new
 * password (see `requireAdmin`). Documented in README.md.
 */
export const DEFAULT_ADMIN_PASSWORD = "bydel";
export const MIN_PASSWORD_LENGTH = 12;

const enc = new TextEncoder();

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

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256,
  );
  return new Uint8Array(bits);
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** Verify `pbkdf2$<iterations>$<saltB64url>$<hashB64url>` against a plaintext password. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.trim().split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number.parseInt(parts[1]!, 10);
  if (!Number.isFinite(iterations) || iterations < 50_000) return false;
  const salt = fromB64url(parts[2]!);
  const expected = fromB64url(parts[3]!);
  const actual = await pbkdf2(password, salt, iterations);
  return timingSafeEqual(actual, expected);
}

/** Hash a password in the same format `verifyPassword` reads. */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, ITERATIONS);
  return `pbkdf2$${ITERATIONS}$${b64url(salt)}$${b64url(hash)}`;
}

export interface AdminPasswordState {
  /** True while the instance still uses DEFAULT_ADMIN_PASSWORD. */
  isDefault: boolean;
  /** Password generation: sessions from before the last change stop working. */
  generation: number;
  hash: string | null;
}

export async function adminPasswordState(env: Env): Promise<AdminPasswordState> {
  const stored = await readAdminPassword(env);
  return { isDefault: !stored.hash, generation: stored.setAt, hash: stored.hash };
}

/** Check a password against the stored one, or against the default while no password is set. */
export async function checkAdminPassword(state: AdminPasswordState, password: string): Promise<boolean> {
  if (state.hash) return verifyPassword(password, state.hash);
  const [given, expected] = await Promise.all([sha256Hex(password), sha256Hex(DEFAULT_ADMIN_PASSWORD)]);
  return timingSafeEqual(enc.encode(given), enc.encode(expected));
}

/** Store a new admin password. Returns the new generation, which ends every older session. */
export async function setAdminPassword(env: Env, state: AdminPasswordState, password: string): Promise<number> {
  const generation = Math.max(Math.floor(Date.now() / 1000), state.generation + 1);
  await writeAdminPassword(env, await hashPassword(password), generation);
  return generation;
}

/** Why a new password is refused, or null when it is fine. */
export function newPasswordProblem(password: string, current: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return "password_too_short";
  if (password.length > 200) return "password_too_long";
  if (password === DEFAULT_ADMIN_PASSWORD || password === current) return "password_not_new";
  return null;
}

interface SessionPayload {
  sub: "admin";
  iat: number;
  exp: number;
  jti: string;
  gen: number;
}

export async function signSession(env: Env, generation: number): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const payload: SessionPayload = {
    sub: "admin",
    iat,
    exp: iat + SESSION_DAYS * 86_400,
    jti: crypto.randomUUID(),
    gen: generation,
  };
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const key = await hmacKey(env.SESSION_SECRET);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  return `${body}.${b64url(sig)}`;
}

export async function verifySession(env: Env, token: string | undefined, generation: number): Promise<boolean> {
  if (!token || !token.includes(".")) return false;
  const [body, sig] = token.split(".", 2) as [string, string];
  try {
    const key = await hmacKey(env.SESSION_SECRET);
    const valid = await crypto.subtle.verify("HMAC", key, fromB64url(sig), enc.encode(body));
    if (!valid) return false;
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(body))) as SessionPayload;
    if (payload.sub !== "admin" || payload.gen !== generation) return false;
    return payload.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

export function sessionCookie(token: string): string {
  const maxAge = SESSION_DAYS * 86_400;
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

export function clearCookie(): string {
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return undefined;
}

export const sessionToken = (request: Request): string | undefined => readCookie(request, COOKIE);

export async function isAdmin(request: Request, env: Env, state?: AdminPasswordState): Promise<boolean> {
  const current = state ?? (await adminPasswordState(env));
  return verifySession(env, sessionToken(request), current.generation);
}

/**
 * Mutations must carry the custom header as well as the cookie. While the default password is in use, only
 * routes that pass `allowDefaultPassword` work; everything else answers `password_change_required`.
 */
export async function requireAdmin(
  request: Request,
  env: Env,
  opts: { allowDefaultPassword?: boolean; state?: AdminPasswordState } = {},
): Promise<Response | null> {
  const state = opts.state ?? (await adminPasswordState(env));
  if (!(await isAdmin(request, env, state))) return fail("unauthorized", 401);
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && request.headers.get(ADMIN_HEADER) !== "1") {
    return fail("missing_admin_header", 403);
  }
  if (state.isDefault && !opts.allowDefaultPassword) return fail("password_change_required", 403);
  return null;
}

export function jsonWithCookie(body: unknown, cookie: string): Response {
  const res = json(body);
  res.headers.append("set-cookie", cookie);
  return res;
}
