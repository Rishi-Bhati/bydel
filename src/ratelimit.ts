import type { Env } from "./env";
import { requireSecret } from "./env";
import type { ProjectConfig } from "./config";
import { parseIpv6Hextets } from "./adapters/net";
import {
  cleanupRateLimits,
  clearRateLimitBucket,
  consumeRollingThrottleBuckets,
  getRateLimitHitCount,
  recordRateLimitHit,
  releaseRateLimitHit,
  releaseRollingThrottleBuckets,
  type ConfirmationThrottleCheck,
  type ConfirmationThrottleToken,
} from "./data";

export type { ConfirmationThrottleCheck, ConfirmationThrottleToken };

const enc = new TextEncoder();
const CONFIRM_WINDOW_SECONDS = 86_400;
const CONFIRM_PROJECT_LIMIT = 1;
const CONFIRM_INSTANCE_LIMIT = 3;
const CONFIRM_REFUND_LIMIT = 2;

export type RateLimitTier = "global_ip" | "ip_project" | "project_overall";

export interface RateLimitResult {
  allowed: boolean;
  retryAfter: number;
  tier?: RateLimitTier;
  ipProjectCount?: number;
  ipProjectLimit?: number;
}

/**
 * Default public API rate limit tiers (design/17-security.md 17.3, task S3):
 * - Per IP and project (stricter for requests without a Turnstile token)
 * - Per IP across the instance (`global:public`)
 * - Per project overall across all IPs
 */
export const DEFAULT_RATE_LIMIT_TIERS = {
  windowSeconds: 600,
  globalPerIpLimit: 300,
  globalWindowSeconds: 600,
  subscribe: {
    noTokenPerIpProject: 10,
    withTokenPerIpProject: 30,
    perProjectOverall: 300,
  },
  events: {
    perIpProject: 120,
    perProjectOverall: 2000,
  },
  status: {
    perIpProject: 120,
    perProjectOverall: 2000,
  },
  config: {
    perIpProject: 120,
    perProjectOverall: 2000,
  },
  unsubscribe: {
    perIpProject: 60,
    perProjectOverall: 2000,
  },
} as const;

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

async function bucketId(env: Env, subject: string, action: string, windowStart: number): Promise<string> {
  return hmacHex(requireSecret(env.SESSION_SECRET, "SESSION_SECRET"), `${subject}|${action}|${windowStart}`);
}

const fallbackIpByRequest = new WeakMap<Request, string>();

function perRequestFallbackIp(request: Request): string {
  let id = fallbackIpByRequest.get(request);
  if (!id) {
    id = `unknown:${crypto.randomUUID()}`;
    fallbackIpByRequest.set(request, id);
  }
  return id;
}

export function clientIp(request: Request, env?: Pick<Env, "ENVIRONMENT">): string {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  // In production behind Cloudflare, never trust spoofable X-Forwarded-For when CF-Connecting-IP is absent.
  if ((env?.ENVIRONMENT ?? "").trim().toLowerCase() === "production") {
    return perRequestFallbackIp(request);
  }
  const xff = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return xff || perRequestFallbackIp(request);
}

/**
 * Normalize a client IP into a rate-limit / lockout subject:
 * - IPv4 addresses are kept as-is.
 * - IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`, `::ffff:XXXX:YYYY`, expanded forms) map to their IPv4 address.
 * - All other valid IPv6 addresses (including compressed `::`, uppercase, leading zeros, zone IDs, brackets)
 *   are grouped by their canonical `/64` prefix (`h0:h1:h2:h3::/64`) so rotating host bits within one `/64`
 *   cannot bypass per-IP rate limits or sign-in lockouts.
 * - Non-IP fallback tokens (such as `unknown:<uuid>`) pass through unchanged.
 */
export function rateLimitSubject(rawIp: string): string {
  const ip = rawIp.trim();
  if (!ip || ip.startsWith("unknown:") || !ip.includes(":")) return ip;
  const hextets = parseIpv6Hextets(ip);
  if (!hextets) return ip;
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    const hi = hextets[6]!;
    const lo = hextets[7]!;
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return `${hextets[0]!.toString(16)}:${hextets[1]!.toString(16)}:${hextets[2]!.toString(16)}:${hextets[3]!.toString(16)}::/64`;
}

export function clientRateLimitSubject(request: Request, env?: Pick<Env, "ENVIRONMENT">): string {
  return rateLimitSubject(clientIp(request, env));
}

async function checkBucket(
  env: Env,
  subject: string,
  action: string,
  limit: number,
  windowSeconds: number,
  nowMs = Date.now(),
): Promise<{ allowed: boolean; retryAfter: number; count: number }> {
  const nowSec = Math.floor(nowMs / 1000);
  const windowStart = Math.floor(nowSec / windowSeconds) * windowSeconds;
  const retryAfter = Math.max(1, windowStart + windowSeconds - nowSec);
  const bucket = await bucketId(env, subject, action, windowStart);
  const count = await recordRateLimitHit(env, bucket, windowStart);

  // Opportunistic cleanup keeps the table tiny without a separate job.
  if (Math.random() < 0.02) {
    // The next one does it again: a failure here must not fail the request.
    await cleanupRateLimits(env, windowStart - 86_400).catch(() => undefined);
  }

  return { allowed: count <= limit, retryAfter, count };
}

/** Fixed-window counter keyed on an explicit subject (for example `"global"`). */
export async function checkSubjectRateLimit(
  env: Env,
  subject: string,
  action: string,
  limit: number,
  windowSeconds: number,
  nowMs = Date.now(),
): Promise<RateLimitResult> {
  return checkBucket(env, subject, action, limit, windowSeconds, nowMs);
}

/** Refund one hit from a fixed-window bucket keyed on an explicit subject. */
export async function refundSubjectRateLimitHit(
  env: Env,
  subject: string,
  action: string,
  windowSeconds: number,
  nowMs: number,
): Promise<void> {
  const nowSec = Math.floor(nowMs / 1000);
  const windowStart = Math.floor(nowSec / windowSeconds) * windowSeconds;
  const bucket = await bucketId(env, subject, action, windowStart);
  await releaseRateLimitHit(env, bucket);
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
  nowMs = Date.now(),
): Promise<RateLimitResult> {
  return checkBucket(env, clientRateLimitSubject(request, env), action, limit, windowSeconds, nowMs);
}

/**
 * Non-incrementing read of a fixed-window rate-limit bucket (used for failure-only throttles
 * so valid requests do not consume the failure budget).
 */
export async function checkRateLimitStatus(
  env: Env,
  request: Request,
  action: string,
  limit: number,
  windowSeconds: number,
  nowMs = Date.now(),
): Promise<RateLimitResult> {
  const nowSec = Math.floor(nowMs / 1000);
  const windowStart = Math.floor(nowSec / windowSeconds) * windowSeconds;
  const retryAfter = Math.max(1, windowStart + windowSeconds - nowSec);
  const bucket = await bucketId(env, clientRateLimitSubject(request, env), action, windowStart);
  const count = await getRateLimitHitCount(env, bucket);
  return { allowed: count < limit, retryAfter };
}

/**
 * Give back the one hit a request made on a fixed-window bucket. Pass the same `nowMs` the
 * check used so the refund lands in the same window.
 */
export async function refundRateLimitHit(
  env: Env,
  request: Request,
  action: string,
  windowSeconds: number,
  nowMs: number,
): Promise<void> {
  const nowSec = Math.floor(nowMs / 1000);
  const windowStart = Math.floor(nowSec / windowSeconds) * windowSeconds;
  const bucket = await bucketId(env, clientRateLimitSubject(request, env), action, windowStart);
  await releaseRateLimitHit(env, bucket);
}

/** Clear a fixed-window rate-limit bucket (e.g. after a successful authenticated request). */
export async function clearRateLimit(
  env: Env,
  request: Request,
  action: string,
  windowSeconds: number,
  nowMs = Date.now(),
): Promise<void> {
  const nowSec = Math.floor(nowMs / 1000);
  const windowStart = Math.floor(nowSec / windowSeconds) * windowSeconds;
  const bucket = await bucketId(env, clientRateLimitSubject(request, env), action, windowStart);
  await clearRateLimitBucket(env, bucket);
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
  nowMs = Date.now(),
): Promise<boolean> {
  const res = await checkRateLimit(env, request, action, limit, windowSeconds, nowMs);
  return res.allowed;
}

/**
 * Public API rate limiter (isolation rule 5.6 + security 17.3):
 * Checks:
 * 1. Global per-IP bucket (`global:public`) across the instance
 * 2. Per-IP + per-project endpoint bucket (`${projectId}:${endpoint}`)
 * 3. Optional per-project overall bucket across all IPs (`${projectId}:${endpoint}:overall`)
 */
export async function checkPublicRateLimit(
  env: Env,
  request: Request,
  projectId: string,
  endpoint: string,
  projectLimit: number,
  windowSeconds: number,
  globalLimit: number = DEFAULT_RATE_LIMIT_TIERS.globalPerIpLimit,
  globalWindowSeconds: number = DEFAULT_RATE_LIMIT_TIERS.globalWindowSeconds,
  projectOverallLimit?: number,
  nowMs = Date.now(),
): Promise<RateLimitResult> {
  const subject = clientRateLimitSubject(request, env);
  const globalCheck = await checkBucket(
    env,
    subject,
    "global:public",
    globalLimit,
    globalWindowSeconds,
    nowMs,
  );
  if (!globalCheck.allowed) return { ...globalCheck, tier: "global_ip" };

  const ipProjectCheck = await checkBucket(
    env,
    subject,
    `${projectId}:${endpoint}`,
    projectLimit,
    windowSeconds,
    nowMs,
  );
  if (!ipProjectCheck.allowed) return { ...ipProjectCheck, tier: "ip_project" };

  if (projectOverallLimit !== undefined) {
    const overallCheck = await checkBucket(
      env,
      "*",
      `${projectId}:${endpoint}:overall`,
      projectOverallLimit,
      windowSeconds,
      nowMs,
    );
    if (!overallCheck.allowed) return { ...overallCheck, tier: "project_overall" };
  }

  return { allowed: true, retryAfter: ipProjectCheck.retryAfter };
}

export interface SubscribeRateLimitOptions {
  hasTurnstileToken: boolean;
  config?: ProjectConfig;
  globalLimit?: number;
  globalWindowSeconds?: number;
  nowMs?: number;
  /** Skip the `global:public` check when the caller already enforced it earlier in the request. */
  skipGlobalIp?: boolean;
  /** Skip the `${projectId}:subscribe:overall` check when the caller already enforced it before Turnstile verification. */
  skipProjectOverall?: boolean;
}

/** Check only the instance-wide per-IP public bucket (`global:public`). */
export async function checkGlobalPublicRateLimit(
  env: Env,
  request: Request,
  opts: { globalLimit?: number; globalWindowSeconds?: number; nowMs?: number } = {},
): Promise<RateLimitResult> {
  const globalLimit = opts.globalLimit ?? DEFAULT_RATE_LIMIT_TIERS.globalPerIpLimit;
  const globalWindowSeconds = opts.globalWindowSeconds ?? DEFAULT_RATE_LIMIT_TIERS.globalWindowSeconds;
  const nowMs = opts.nowMs ?? Date.now();
  const globalCheck = await checkBucket(
    env,
    clientRateLimitSubject(request, env),
    "global:public",
    globalLimit,
    globalWindowSeconds,
    nowMs,
  );
  if (!globalCheck.allowed) return { ...globalCheck, tier: "global_ip" };
  return { allowed: true, retryAfter: globalCheck.retryAfter };
}

/** Check only the per-project overall subscribe bucket (`${projectId}:subscribe:overall`). */
export async function checkSubscribeProjectOverallRateLimit(
  env: Env,
  projectId: string,
  opts: { config?: ProjectConfig; nowMs?: number } = {},
): Promise<RateLimitResult> {
  const rlCfg = opts.config?.rate_limits;
  const windowSeconds = rlCfg?.window_seconds ?? DEFAULT_RATE_LIMIT_TIERS.windowSeconds;
  const projectOverallLimit =
    rlCfg?.subscribe_per_project ?? DEFAULT_RATE_LIMIT_TIERS.subscribe.perProjectOverall;
  const nowMs = opts.nowMs ?? Date.now();
  const overallCheck = await checkBucket(
    env,
    "*",
    `${projectId}:subscribe:overall`,
    projectOverallLimit,
    windowSeconds,
    nowMs,
  );
  if (!overallCheck.allowed) {
    return {
      allowed: false,
      retryAfter: overallCheck.retryAfter,
      tier: "project_overall",
    };
  }
  return { allowed: true, retryAfter: overallCheck.retryAfter };
}

/**
 * Tiered rate limiter for public `subscribe` (design/17-security.md 17.3, S3):
 * 1. Per-IP across the instance (`global:public`)
 * 2. Per-IP + per-project, stricter when no Turnstile token is present (apps/scripts vs verified web forms)
 * 3. Per-project overall across all IPs (`${projectId}:subscribe:overall`)
 */
export async function checkSubscribeRateLimit(
  env: Env,
  request: Request,
  projectId: string,
  opts: SubscribeRateLimitOptions,
): Promise<RateLimitResult> {
  const rlCfg = opts.config?.rate_limits;
  const windowSeconds = rlCfg?.window_seconds ?? DEFAULT_RATE_LIMIT_TIERS.windowSeconds;
  const ipProjectLimit = opts.hasTurnstileToken
    ? (rlCfg?.subscribe_with_token_per_ip ?? DEFAULT_RATE_LIMIT_TIERS.subscribe.withTokenPerIpProject)
    : (rlCfg?.subscribe_per_ip ?? DEFAULT_RATE_LIMIT_TIERS.subscribe.noTokenPerIpProject);
  const projectOverallLimit =
    rlCfg?.subscribe_per_project ?? DEFAULT_RATE_LIMIT_TIERS.subscribe.perProjectOverall;
  const globalLimit = opts.globalLimit ?? DEFAULT_RATE_LIMIT_TIERS.globalPerIpLimit;
  const globalWindowSeconds = opts.globalWindowSeconds ?? DEFAULT_RATE_LIMIT_TIERS.globalWindowSeconds;
  const nowMs = opts.nowMs ?? Date.now();

  const ipAction = opts.hasTurnstileToken ? `${projectId}:subscribe:token` : `${projectId}:subscribe`;
  const subject = clientRateLimitSubject(request, env);

  if (!opts.skipGlobalIp) {
    const globalCheck = await checkBucket(
      env,
      subject,
      "global:public",
      globalLimit,
      globalWindowSeconds,
      nowMs,
    );
    if (!globalCheck.allowed) return { ...globalCheck, tier: "global_ip" };
  }

  const ipProjectCheck = await checkBucket(
    env,
    subject,
    ipAction,
    ipProjectLimit,
    windowSeconds,
    nowMs,
  );
  if (!ipProjectCheck.allowed) return { ...ipProjectCheck, tier: "ip_project" };

  if (!opts.skipProjectOverall) {
    const overallCheck = await checkBucket(
      env,
      "*",
      `${projectId}:subscribe:overall`,
      projectOverallLimit,
      windowSeconds,
      nowMs,
    );
    if (!overallCheck.allowed) {
      return {
        allowed: false,
        retryAfter: overallCheck.retryAfter,
        tier: "project_overall",
        ipProjectCount: ipProjectCheck.count,
        ipProjectLimit,
      };
    }
  }

  return {
    allowed: true,
    retryAfter: ipProjectCheck.retryAfter,
    ipProjectCount: ipProjectCheck.count,
    ipProjectLimit,
  };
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
  const sessionSecret = requireSecret(env.SESSION_SECRET, "SESSION_SECRET");
  const [projectDigest, instanceDigest] = await Promise.all([
    hmacHex(sessionSecret, `confirm-project|${projectId}|${normalized}`),
    hmacHex(sessionSecret, `confirm-instance|${normalized}`),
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
    // The next one does it again: a failure here must not fail the request.
    await cleanupRateLimits(env, nowSec - CONFIRM_WINDOW_SECONDS).catch(() => undefined);
  }

  return res;
}

/**
 * Undo a specific confirmation throttle consumption when the email could not be sent
 * transiently. Refunds are conditional on the exact `window_start`, idempotent per token,
 * and capped per rolling window so repeated failing sends cannot grant unlimited attempts (F6).
 */
export async function releaseConfirmationThrottle(
  env: Env,
  token: ConfirmationThrottleToken | undefined,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!token || token.released) return false;
  const refundBucket = token.projectBucket.startsWith("ct:")
    ? `ctr:${token.projectBucket.slice(3)}`
    : `ctr:${token.projectBucket}`;
  return releaseRollingThrottleBuckets(env, token, {
    refundBucket,
    refundLimit: CONFIRM_REFUND_LIMIT,
    windowSeconds: CONFIRM_WINDOW_SECONDS,
    nowSec: Math.floor(nowMs / 1000),
  });
}

/**
 * Give a consumption back that no email was attempted on. Not capped like a failed send: nothing went
 * out, and a cap would let whoever keeps withdrawing sign-ups use up somebody's one email a day.
 */
export async function releaseUnusedConfirmationThrottle(
  env: Env,
  token: ConfirmationThrottleToken | undefined,
): Promise<boolean> {
  return token ? releaseRollingThrottleBuckets(env, token) : false;
}

/**
 * Hosted page limits (security audit 4, F2): the token pages render a full HTML shell, read D1 and
 * (for token pages) derive a per-project HMAC key before any state check, so they are capped per
 * IP + project and per project overall. Limits are per 600 s window and generous for real people:
 * a person opens a page a handful of times. The one-click unsubscribe POST (RFC 8058) is the most
 * generous because mail providers send it from shared egress IPs, and a refused unsubscribe is a
 * worse outcome than some extra load. The instance-wide `global:public` bucket is not charged here,
 * so these pages never eat into the /v1 API budget of the same IP.
 */
export const HOSTED_PAGE_RATE_LIMITS = {
  windowSeconds: 600,
  subscribe: { perIpProject: 120, perProjectOverall: 6000 },
  pageGet: { perIpProject: 60, perProjectOverall: 6000 },
  pagePost: { perIpProject: 30, perProjectOverall: 3000 },
  unsubscribePost: { perIpProject: 300, perProjectOverall: 20000 },
} as const;

type HostedPageKind = "subscribe" | "confirm" | "reconfirm" | "unsubscribe" | "manage";

function hostedPageKind(path: string): HostedPageKind | null {
  switch (path) {
    case "/subscribe":
      return "subscribe";
    case "/subscribe/confirm":
      return "confirm";
    case "/reconfirm":
    case "/subscribe/reconfirm":
      return "reconfirm";
    case "/unsubscribe":
    case "/subscribe/unsubscribe":
      return "unsubscribe";
    case "/manage":
    case "/subscribe/manage":
      return "manage";
    default:
      return null;
  }
}

/**
 * Charge the hosted-page buckets for `path` (a project subpath). Returns null for any other path or
 * method, so callers can run it unconditionally before routing.
 */
export async function checkHostedPageRateLimit(
  env: Env,
  request: Request,
  projectId: string,
  path: string,
  method: string,
  nowMs = Date.now(),
): Promise<RateLimitResult | null> {
  const kind = hostedPageKind(path);
  if (!kind) return null;
  const m = method.toUpperCase();
  if (m !== "GET" && m !== "POST") return null;
  const tier =
    kind === "subscribe"
      ? HOSTED_PAGE_RATE_LIMITS.subscribe
      : m === "GET"
        ? HOSTED_PAGE_RATE_LIMITS.pageGet
        : kind === "unsubscribe"
          ? HOSTED_PAGE_RATE_LIMITS.unsubscribePost
          : HOSTED_PAGE_RATE_LIMITS.pagePost;
  const action = `${projectId}:page:${kind}:${m.toLowerCase()}`;
  const windowSeconds = HOSTED_PAGE_RATE_LIMITS.windowSeconds;
  const ipCheck = await checkBucket(env, clientRateLimitSubject(request, env), action, tier.perIpProject, windowSeconds, nowMs);
  if (!ipCheck.allowed) return { ...ipCheck, tier: "ip_project" };
  const overall = await checkBucket(env, "*", `${action}:overall`, tier.perProjectOverall, windowSeconds, nowMs);
  if (!overall.allowed) return { ...overall, tier: "project_overall" };
  return { allowed: true, retryAfter: ipCheck.retryAfter };
}
