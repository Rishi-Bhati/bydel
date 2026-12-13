import type { Env } from "./env";
import { cleanupRateLimits, recordRateLimitHit } from "./data";

const enc = new TextEncoder();

export interface RateLimitResult {
  allowed: boolean;
  retryAfter: number;
}

async function bucketId(env: Env, ip: string, action: string, windowStart: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(env.SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`${ip}|${action}|${windowStart}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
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
