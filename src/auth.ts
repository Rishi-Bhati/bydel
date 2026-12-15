import type { Env } from "./env";
import { requireSecret } from "./env";
import { ADMIN_HEADER, fail, json } from "./http";
import {
  checkRateLimit,
  checkSubjectRateLimit,
  clearRateLimit,
  clientRateLimitSubject,
  refundRateLimitHit,
  refundSubjectRateLimitHit,
} from "./ratelimit";
import {
  clearLoginAttempt,
  DEFAULT_SESSION_ABSOLUTE_SEC,
  DEFAULT_SESSION_IDLE_SEC,
  getAdminSession,
  getLoginAttempt,
  incrementLoginAttempt,
  insertAdminSession,
  lockLoginAttempt,
  readAdminPassword,
  readAdminSecuritySettings,
  revokeAdminSession,
  revokeAllAdminSessions,
  touchAdminSession,
  claimAdminPassword,
  writeAdminPassword,
  writeAdminSessionGeneration,
} from "./data/admin-auth";
import { checkSetupCode, logSetupCodeOnce } from "./setup-code";
import {
  getAdminTokenByHash,
  insertAdminToken,
  revokeAllAdminTokens,
  revokeAllCliAuthCodes,
  revokeAllCliDeviceCodes,
  touchAdminToken,
  type AdminTokenRow,
  type AdminTokenScope,
} from "./data/admin-tokens";
import type { AdminPrincipal } from "./admin-scopes";

export const ADMIN_TOKEN_PREFIX = "bydel_at_";
export const MAX_ADMIN_TOKEN_TTL_SEC = 365 * 86_400; // 1 year

const COOKIE = "bydel_admin";
const ITERATIONS = 100_000; // Cloudflare Workers Web Crypto PBKDF2 ceiling.

export const MIN_SESSION_IDLE_SEC = 300; // 5 minutes
export const MIN_SESSION_ABSOLUTE_SEC = 900; // 15 minutes
export const MAX_SESSION_SEC = 30 * 86_400; // 30 days

export const LOCKOUT_MAX_ATTEMPTS = 5;
export const LOCKOUT_GLOBAL_MAX_ATTEMPTS = 25;
export const LOCKOUT_WINDOW_SEC = 900; // 15 minutes
export const LOCKOUT_BASE_SEC = 900; // 15 minutes
export const LOCKOUT_MAX_SEC = 3600; // 1 hour

/**
 * The well-known password of Bydel releases before the first-run claim. It no longer signs anyone in: a new
 * instance's first sign-in needs its one-time setup code (`src/setup-code.ts`). It stays refused as a new
 * password because it is public.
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
  const valid = requireSecret(secret, "SESSION_SECRET");
  return crypto.subtle.importKey("raw", enc.encode(valid), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

async function hmacHex(secret: string, input: string): Promise<string> {
  const key = await hmacKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(input)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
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
  /** True while no admin password is set yet (the instance is unclaimed; sign-in needs the setup code). */
  isDefault: boolean;
  /** Session generation: sessions from before the last password change or revoke-all stop working. */
  generation: number;
  hash: string | null;
}

export async function adminPasswordState(env: Env): Promise<AdminPasswordState> {
  const stored = await readAdminPassword(env);
  return { isDefault: !stored.hash, generation: stored.sessionGeneration, hash: stored.hash };
}

/**
 * Check a password against the stored one or, while no password is set (first run), against the instance's
 * one-time setup code (design 14.3, 17.6). Both comparisons are constant-time. A failed first-run attempt
 * also prints the code to the runtime log, which only the deployer can read.
 */
export async function checkAdminPassword(env: Env, state: AdminPasswordState, password: string): Promise<boolean> {
  if (state.hash) return verifyPassword(password, state.hash);
  const ok = await checkSetupCode(env, state.generation, password);
  if (!ok) await logSetupCodeOnce(env, state.generation);
  return ok;
}

/**
 * Store a new admin password. Returns the new generation, which ends every older session and CLI token, or
 * null when this was a first-run claim and another request set the first password first (the setup code is
 * single-use, even under concurrent requests).
 */
export async function setAdminPassword(
  env: Env,
  state: AdminPasswordState,
  password: string,
): Promise<number | null> {
  const nowSec = Math.floor(Date.now() / 1000);
  const generation = Math.max(nowSec, state.generation + 1);
  const hash = await hashPassword(password);
  if (state.isDefault) {
    if (!(await claimAdminPassword(env, hash, generation))) return null;
  } else {
    await writeAdminPassword(env, hash, generation);
  }
  await revokeAllAdminSessions(env, nowSec);
  await revokeAllAdminTokens(env, nowSec);
  await revokeAllCliAuthCodes(env, nowSec);
  await revokeAllCliDeviceCodes(env, nowSec);
  return generation;
}

/** Why a new password is refused, or null when it is fine. */
export function newPasswordProblem(password: string, current: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return "password_too_short";
  if (password.length > 200) return "password_too_long";
  if (password === DEFAULT_ADMIN_PASSWORD || password === current) return "password_not_new";
  return null;
}

export interface SessionPayload {
  sub: "admin";
  iat: number;
  exp: number;
  jti: string;
  gen: number;
}

async function signPayload(env: Env, payload: SessionPayload): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const key = await hmacKey(env.SESSION_SECRET);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  return `${body}.${b64url(sig)}`;
}

export async function signSession(
  env: Env,
  generation: number,
  opts: { nowSec?: number; absoluteSec?: number; jti?: string } = {},
): Promise<string> {
  const iat = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const ttl = opts.absoluteSec ?? DEFAULT_SESSION_ABSOLUTE_SEC;
  const payload: SessionPayload = {
    sub: "admin",
    iat,
    exp: iat + ttl,
    jti: opts.jti ?? crypto.randomUUID(),
    gen: generation,
  };
  return signPayload(env, payload);
}

/** Hash client rate-limit subject (IPv4 or IPv6 /64) with HMAC-SHA-256 so raw IPs are never stored (design 17.6). */
export async function requestIpHash(env: Env, request: Request): Promise<string> {
  const subject = clientRateLimitSubject(request, env);
  return hmacHex(env.SESSION_SECRET, `bydel:admin-ip:v1:${subject}`);
}

export function sanitizeUserAgent(request: Request): string {
  const raw = request.headers.get("user-agent") ?? "";
  return raw.replace(/[\r\n\t]+/g, " ").trim().slice(0, 180) || "unknown";
}

export interface IssuedSession {
  token: string;
  jti: string;
  maxAgeSec: number;
  expiresAt: number;
}

/** Issue a signed admin session cookie and persist its tracking row in D1 for timeouts and revocation. */
export async function issueAdminSession(
  env: Env,
  request: Request,
  generation: number,
  opts: { nowSec?: number } = {},
): Promise<IssuedSession> {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const sec = await readAdminSecuritySettings(env);
  const absoluteSec = Math.min(Math.max(sec.sessionAbsoluteSec, MIN_SESSION_ABSOLUTE_SEC), MAX_SESSION_SEC);
  const jti = crypto.randomUUID();
  const expiresAt = nowSec + absoluteSec;
  const token = await signSession(env, generation, { nowSec, absoluteSec, jti });
  const ipHash = await requestIpHash(env, request);
  const userAgent = sanitizeUserAgent(request);

  await insertAdminSession(env, {
    jti,
    generation,
    created_at: nowSec,
    last_seen: nowSec,
    expires_at: expiresAt,
    user_agent: userAgent,
    ip_hash: ipHash,
  });

  return { token, jti, maxAgeSec: absoluteSec, expiresAt };
}

export async function decodeVerifiedPayload(
  env: Env,
  token: string | undefined,
): Promise<SessionPayload | null> {
  if (!token || !token.includes(".")) return null;
  const [body, sig] = token.split(".", 2) as [string, string];
  try {
    const key = await hmacKey(env.SESSION_SECRET);
    const valid = await crypto.subtle.verify("HMAC", key, fromB64url(sig), enc.encode(body));
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(body))) as SessionPayload;
    if (payload.sub !== "admin" || typeof payload.jti !== "string" || typeof payload.exp !== "number") {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export interface VerifiedSessionResult {
  valid: boolean;
  reason?: "missing" | "invalid" | "generation" | "revoked" | "expired_absolute" | "expired_idle";
  jti?: string;
}

export async function verifySessionDetailed(
  env: Env,
  token: string | undefined,
  generation: number,
  opts: { nowSec?: number; touch?: boolean } = {},
): Promise<VerifiedSessionResult> {
  if (!token) return { valid: false, reason: "missing" };
  const payload = await decodeVerifiedPayload(env, token);
  if (!payload) return { valid: false, reason: "invalid" };
  if (payload.gen !== generation) return { valid: false, reason: "generation" };

  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (payload.exp <= nowSec) return { valid: false, reason: "expired_absolute" };

  const row = await getAdminSession(env, payload.jti);
  if (!row) return { valid: false, reason: "revoked" };
  if (row.revoked_at !== null || row.generation !== generation) return { valid: false, reason: "revoked" };
  if (row.expires_at <= nowSec) return { valid: false, reason: "expired_absolute" };

  const sec = await readAdminSecuritySettings(env);
  const absoluteSec = Math.min(Math.max(sec.sessionAbsoluteSec, MIN_SESSION_ABSOLUTE_SEC), MAX_SESSION_SEC);
  if (row.created_at + absoluteSec <= nowSec) {
    await revokeAdminSession(env, row.jti, nowSec);
    return { valid: false, reason: "expired_absolute" };
  }
  const idleSec = Math.min(Math.max(sec.sessionIdleSec, MIN_SESSION_IDLE_SEC), MAX_SESSION_SEC);
  if (nowSec - row.last_seen > idleSec) {
    await revokeAdminSession(env, row.jti, nowSec);
    return { valid: false, reason: "expired_idle" };
  }

  if (opts.touch !== false && nowSec > row.last_seen) {
    await touchAdminSession(env, row.jti, nowSec);
  }
  return { valid: true, jti: row.jti };
}

export async function verifySession(
  env: Env,
  token: string | undefined,
  generation: number,
  opts: { nowSec?: number; touch?: boolean } = {},
): Promise<boolean> {
  const res = await verifySessionDetailed(env, token, generation, opts);
  return res.valid;
}

export function sessionCookie(token: string, maxAgeSec = DEFAULT_SESSION_ABSOLUTE_SEC): string {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSec}`;
}

export function clearCookie(): string {
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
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

export async function isAdmin(
  request: Request,
  env: Env,
  state?: AdminPasswordState,
  opts: { nowSec?: number; touch?: boolean } = {},
): Promise<boolean> {
  const current = state ?? (await adminPasswordState(env));
  return verifySession(env, sessionToken(request), current.generation, opts);
}

export function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (!auth) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return match ? match[1]! : null;
}

/** Mint a new scoped admin API token (`bydel_at_<32-byte-b64url>`). Plaintext is returned once and never stored. */
export async function mintAdminToken(
  env: Env,
  opts: {
    label: string;
    scope: AdminTokenScope;
    projectId?: string | null;
    expiresInSec?: number | null;
    nowSec?: number;
  },
): Promise<{ token: string; record: Omit<AdminTokenRow, "token_hash"> }> {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const rawToken = `${ADMIN_TOKEN_PREFIX}${b64url(randomBytes)}`;
  const tokenHash = await sha256Hex(rawToken);
  const prefix = rawToken.slice(0, 16);
  const id = crypto.randomUUID();
  const expiresAt =
    typeof opts.expiresInSec === "number" && opts.expiresInSec > 0
      ? nowSec + Math.min(Math.floor(opts.expiresInSec), MAX_ADMIN_TOKEN_TTL_SEC)
      : null;

  await insertAdminToken(env, {
    id,
    token_hash: tokenHash,
    prefix,
    label: opts.label,
    scope: opts.scope,
    project_id: opts.projectId ?? null,
    created_at: nowSec,
    expires_at: expiresAt,
  });

  return {
    token: rawToken,
    record: {
      id,
      prefix,
      label: opts.label,
      scope: opts.scope,
      project_id: opts.projectId ?? null,
      created_at: nowSec,
      expires_at: expiresAt,
      last_used_at: null,
      revoked_at: null,
    },
  };
}

export type AdminAuthResult =
  | { ok: true; principal: AdminPrincipal }
  | { ok: false; response: Response };

/**
 * Authenticate an admin request via either `Authorization: Bearer <token>` (no CSRF header needed)
 * or the `bydel_admin` session cookie (CSRF header required on non-GET/HEAD writes).
 */
export async function authenticateAdmin(
  request: Request,
  env: Env,
  opts: { allowDefaultPassword?: boolean; state?: AdminPasswordState; nowSec?: number } = {},
): Promise<AdminAuthResult> {
  const state = opts.state ?? (await adminPasswordState(env));
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);

  const bearer = extractBearerToken(request);
  if (bearer !== null) {
    if (!bearer.startsWith(ADMIN_TOKEN_PREFIX) || bearer.length < ADMIN_TOKEN_PREFIX.length + 20) {
      return { ok: false, response: fail("invalid_token", 401) };
    }
    const tokenHash = await sha256Hex(bearer);
    const row = await getAdminTokenByHash(env, tokenHash);
    if (!row) return { ok: false, response: fail("invalid_token", 401) };
    if (row.revoked_at !== null) return { ok: false, response: fail("token_revoked", 401) };
    if (row.expires_at !== null && row.expires_at <= nowSec) {
      return { ok: false, response: fail("token_expired", 401) };
    }
    if (state.isDefault && !opts.allowDefaultPassword) {
      return { ok: false, response: fail("password_change_required", 403) };
    }
    if (row.last_used_at === null || nowSec > row.last_used_at) {
      await touchAdminToken(env, row.id, nowSec);
    }
    return {
      ok: true,
      principal: {
        kind: "token",
        scope: row.scope,
        projectId: row.project_id,
        tokenId: row.id,
        label: row.label,
        prefix: row.prefix,
        expiresAt: row.expires_at,
      },
    };
  }

  const check = await verifySessionDetailed(env, sessionToken(request), state.generation, {
    nowSec,
  });
  if (!check.valid) {
    if (check.reason === "expired_idle" || check.reason === "expired_absolute") {
      return { ok: false, response: fail(check.reason, 401) };
    }
    return { ok: false, response: fail("unauthorized", 401) };
  }
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && request.headers.get(ADMIN_HEADER) !== "1") {
    return { ok: false, response: fail("missing_admin_header", 403) };
  }
  if (state.isDefault && !opts.allowDefaultPassword) {
    return { ok: false, response: fail("password_change_required", 403) };
  }
  return {
    ok: true,
    principal: {
      kind: "session",
      scope: "admin",
      projectId: null,
    },
  };
}

/**
 * Mutations must carry the custom header as well as the cookie (or a valid Bearer token).
 * While the default password is in use, only routes that pass `allowDefaultPassword` work;
 * everything else answers `password_change_required`.
 */
export async function requireAdmin(
  request: Request,
  env: Env,
  opts: { allowDefaultPassword?: boolean; state?: AdminPasswordState; nowSec?: number } = {},
): Promise<Response | null> {
  const res = await authenticateAdmin(request, env, opts);
  return res.ok ? null : res.response;
}

/** End all admin sessions and CLI tokens everywhere by bumping session generation and revoking all rows. */
export async function revokeAllSessions(
  env: Env,
  state: AdminPasswordState,
  opts: { nowSec?: number; revokeTokens?: boolean } = {},
): Promise<{ generation: number; revokedCount: number; revokedTokens: number }> {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const generation = Math.max(nowSec, state.generation + 1);
  await writeAdminSessionGeneration(env, generation);
  const revokedCount = await revokeAllAdminSessions(env, nowSec);
  let revokedTokens = 0;
  if (opts.revokeTokens !== false) {
    revokedTokens = await revokeAllAdminTokens(env, nowSec);
    await revokeAllCliAuthCodes(env, nowSec);
    await revokeAllCliDeviceCodes(env, nowSec);
  }
  return { generation, revokedCount, revokedTokens };
}

export const ADMIN_AUTH_SUBJECT_BUCKET = "admin_auth_subject";
export const ADMIN_LOGIN_GLOBAL_BUCKET = "admin_login_global";

export interface AdminAuthAttemptGuard {
  allowed: boolean;
  response?: Response;
  nowMs: number;
}

/**
 * Atomically check lockout and reserve one attempt slot on both the per-subject
 * (IPv4 / IPv6 `/64`) and global buckets BEFORE checking any secret (password, TOTP, or
 * recovery code), preventing parallel bursts from outrunning lockout (security verify 7, R7-M1).
 * Call `refundAdminAuthAttempt` on successful verification so valid sign-ins do not spend budget.
 */
export async function beginAdminAuthAttempt(
  env: Env,
  request: Request,
  nowMs = Date.now(),
): Promise<AdminAuthAttemptGuard> {
  const nowSec = Math.floor(nowMs / 1000);
  const lock = await checkLoginLockout(env, request, nowSec);
  if (lock.locked) {
    return {
      allowed: false,
      nowMs,
      response: json(
        { ok: false, error: "account_locked", retry_after: lock.retryAfter },
        429,
        { "retry-after": String(lock.retryAfter) },
      ),
    };
  }

  const subjectRl = await checkRateLimit(
    env,
    request,
    ADMIN_AUTH_SUBJECT_BUCKET,
    LOCKOUT_MAX_ATTEMPTS,
    LOCKOUT_WINDOW_SEC,
    nowMs,
  );
  if (!subjectRl.allowed) {
    return {
      allowed: false,
      nowMs,
      response: json(
        { ok: false, error: "too_many_attempts", retry_after: subjectRl.retryAfter },
        429,
        { "retry-after": String(subjectRl.retryAfter) },
      ),
    };
  }

  const globalRl = await checkSubjectRateLimit(
    env,
    "global",
    ADMIN_LOGIN_GLOBAL_BUCKET,
    LOCKOUT_GLOBAL_MAX_ATTEMPTS,
    LOCKOUT_WINDOW_SEC,
    nowMs,
  );
  if (!globalRl.allowed) {
    await refundRateLimitHit(env, request, ADMIN_AUTH_SUBJECT_BUCKET, LOCKOUT_WINDOW_SEC, nowMs);
    return {
      allowed: false,
      nowMs,
      response: json(
        { ok: false, error: "too_many_attempts", retry_after: globalRl.retryAfter },
        429,
        { "retry-after": String(globalRl.retryAfter) },
      ),
    };
  }

  return { allowed: true, nowMs };
}

/** Refund the per-subject and global attempt slots reserved by `beginAdminAuthAttempt` on success. */
export async function refundAdminAuthAttempt(env: Env, request: Request, nowMs: number): Promise<void> {
  await Promise.all([
    refundRateLimitHit(env, request, ADMIN_AUTH_SUBJECT_BUCKET, LOCKOUT_WINDOW_SEC, nowMs),
    refundSubjectRateLimitHit(env, "global", ADMIN_LOGIN_GLOBAL_BUCKET, LOCKOUT_WINDOW_SEC, nowMs),
  ]);
}

/** Check if the caller's IP (or the global login bucket) is currently locked out. */
export async function checkLoginLockout(
  env: Env,
  request: Request,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<{ locked: boolean; retryAfter: number }> {
  const ipKey = `ip:${await requestIpHash(env, request)}`;
  const [ipRow, globalRow] = await Promise.all([
    getLoginAttempt(env, ipKey),
    getLoginAttempt(env, "global"),
  ]);
  const lockedUntil = Math.max(ipRow?.locked_until ?? 0, globalRow?.locked_until ?? 0);
  if (lockedUntil > nowSec) {
    return { locked: true, retryAfter: lockedUntil - nowSec };
  }
  return { locked: false, retryAfter: 0 };
}

/** Record a failed login attempt atomically for per-subject and global lockout buckets. */
export async function recordLoginFailure(
  env: Env,
  request: Request,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<{ locked: boolean; retryAfter: number; failures: number }> {
  const ipKey = `ip:${await requestIpHash(env, request)}`;

  const bump = async (key: string, maxAttempts: number) => {
    const row = await incrementLoginAttempt(env, key, nowSec, LOCKOUT_WINDOW_SEC);
    let lockedUntil = row.locked_until > nowSec ? row.locked_until : 0;
    if (row.failures >= maxAttempts) {
      const over = row.failures - maxAttempts;
      const duration = Math.min(LOCKOUT_BASE_SEC * 2 ** Math.min(over, 3), LOCKOUT_MAX_SEC);
      lockedUntil = await lockLoginAttempt(env, key, nowSec + duration, nowSec);
    }
    return { failures: row.failures, lockedUntil };
  };

  const [ipRes, globalRes] = await Promise.all([
    bump(ipKey, LOCKOUT_MAX_ATTEMPTS),
    bump("global", LOCKOUT_GLOBAL_MAX_ATTEMPTS),
  ]);

  const lockedUntil = Math.max(ipRes.lockedUntil, globalRes.lockedUntil);
  return {
    locked: lockedUntil > nowSec,
    retryAfter: lockedUntil > nowSec ? lockedUntil - nowSec : 0,
    failures: ipRes.failures,
  };
}

export async function clearLoginFailures(env: Env, request: Request, nowMs = Date.now()): Promise<void> {
  const ipKey = `ip:${await requestIpHash(env, request)}`;
  await Promise.all([
    clearLoginAttempt(env, ipKey),
    clearRateLimit(env, request, ADMIN_AUTH_SUBJECT_BUCKET, LOCKOUT_WINDOW_SEC, nowMs),
  ]);
}

export function jsonWithCookie(body: unknown, cookie: string): Response {
  const res = json(body);
  res.headers.append("set-cookie", cookie);
  return res;
}

export { DEFAULT_SESSION_IDLE_SEC, DEFAULT_SESSION_ABSOLUTE_SEC };
