import type { Env } from "./env";
import {
  cleanupRateLimits,
  consumeRollingThrottleBuckets,
  recordRateLimitHit,
  type ConfirmationThrottleCheck,
} from "./data";

const enc = new TextEncoder();
const CONFIRM_WINDOW_SECONDS = 86_400;
const CONFIRM_PROJECT_LIMIT = 1;
const CONFIRM_INSTANCE_LIMIT = 3;

export interface RateLimitResult {
  allowed: boolean;
  retryAfter: number;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function bucketId(env: Env, ip: string, action: string, windowStart: number): Promise<string> {
  return hmacHex(env.SESSION_SECRET, `${ip}|${action}|${windowStart}`);
}

export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? request.headers.get("x-forwarded-for") ?? "0.0.0.0";
}

/**
 * Fixed-window counter returning both allow/deny and `retryAfter` (seconds until window reset).
 * The IP is never stored: the bucket key is an HMAC of ip+action+window.
 */
export async function checkRateLimit(
  env: Env,
  request: Request,
  action: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  const nowSec = Math.floor(Date.now() / 1000);
  const windowStart = Math.floor(nowSec / windowSeconds) * windowSeconds;
  const retryAfter = Math.max(1, windowStart + windowSeconds - nowSec);
  const bucket = await bucketId(env, clientIp(request), action, windowStart);
  const count = await recordRateLimitHit(env, bucket, windowStart);

  // Opportunistic cleanup keeps the table tiny without a separate job.
  if (Math.random() < 0.02) {
    await cleanupRateLimits(env, windowStart - 86_400);
  }

  return { allowed: count <= limit, retryAfter };
}

/**
 * Boolean wrapper for callers that only need an allow/deny decision (e.g. admin routes).
 */
export async function allow(
  env: Env,
  request: Request,
  action: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> {
  const res = await checkRateLimit(env, request, action, limit, windowSeconds);
  return res.allowed;
}

/**
 * Public API rate limiter (isolation rule 5.6):
 * Checks both the per-project endpoint bucket (`${projectId}:${endpoint}`) and a global per-IP
 * bucket (`global:public`) so one abusive IP cannot bypass limits by spraying across projects.
 */
export async function checkPublicRateLimit(
  env: Env,
  request: Request,
  projectId: string,
  endpoint: string,
  projectLimit: number,
  windowSeconds: number,
  globalLimit = 300,
  globalWindowSeconds = 600,
): Promise<RateLimitResult> {
  const globalCheck = await checkRateLimit(env, request, "global:public", globalLimit, globalWindowSeconds);
  if (!globalCheck.allowed) return globalCheck;

  return checkRateLimit(env, request, `${projectId}:${endpoint}`, projectLimit, windowSeconds);
}

/**
 * Confirmation throttle (design/17-security.md 17.2, 17.3):
 * At most 1 confirmation email per address per project per 24 hours,
 * and at most 3 per address across the whole instance per 24 hours.
 * Keyed by an HMAC of the normalised email address, never the address itself.
 */
export async function checkConfirmationThrottle(
  env: Env,
  projectId: string,
  email: string,
  nowMs = Date.now(),
): Promise<ConfirmationThrottleCheck> {
  const normalized = email.trim().toLowerCase();
  const [projectDigest, instanceDigest] = await Promise.all([
    hmacHex(env.SESSION_SECRET, `confirm-project|${projectId}|${normalized}`),
    hmacHex(env.SESSION_SECRET, `confirm-instance|${normalized}`),
  ]);
  const nowSec = Math.floor(nowMs / 1000);
  const res = await consumeRollingThrottleBuckets(env, {
    projectBucket: `ct:${projectDigest}`,
    instanceBucket: `ct:${instanceDigest}`,
    nowSec,
    windowSeconds: CONFIRM_WINDOW_SECONDS,
    projectLimit: CONFIRM_PROJECT_LIMIT,
    instanceLimit: CONFIRM_INSTANCE_LIMIT,
  });

  if (Math.random() < 0.02) {
    await cleanupRateLimits(env, nowSec - CONFIRM_WINDOW_SECONDS);
  }

  return res;
}
