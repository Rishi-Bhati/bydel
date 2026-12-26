/**
 * Cloudflare Turnstile server-side verification, hostname matching, replay protection,
 * timing check, suspicious-risk heuristics, and per-project settings (design/17-security.md 17.3, 17.4, task S2).
 */
import type { Env } from "./env";
import { requireSecret } from "./env";
import { now } from "./env";
import {
  parseProjectConfig,
  validateProjectConfig,
  type ProjectConfig,
  type TurnstileConfig,
  type TurnstileMode,
} from "./config";
import type { AttackModeStatus } from "./attack-mode";
import { resolveAttackModeConfig } from "./attack-mode";
import { scope, updateProjectConfig, type ProjectRow } from "./data";
import { decryptString, encryptString, SECRET_MASK } from "./delivery/secrets";
import type { ResolvedProject } from "./resolve";

export const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const DEFAULT_MIN_SUBMIT_MS = 1500;
export const TOKEN_REUSE_TTL_SEC = 600;

/**
 * Cloudflare's official Turnstile dummy test keys (never use real secrets in tests).
 * See https://developers.cloudflare.com/turnstile/troubleshooting/testing/
 */
export const TURNSTILE_TEST_KEYS = {
  siteKeyPass: "1x00000000000000000000AA",
  siteKeyBlock: "2x00000000000000000000AB",
  siteKeyChallenge: "3x00000000000000000000FF",
  secretPass: "1x0000000000000000000000000000000AA",
  secretFail: "2x0000000000000000000000000000000AA",
  secretSpent: "3x0000000000000000000000000000000AA",
  dummyToken: "XXXX.DUMMY.TOKEN.XXXX",
} as const;

export interface SiteverifyRequest {
  secret: string;
  response: string;
  remoteip?: string;
  idempotency_key?: string;
}

export interface SiteverifyResponse {
  success: boolean;
  "error-codes"?: string[];
  challenge_ts?: string;
  hostname?: string;
  action?: string;
  cdata?: string;
}

export type TurnstileTransport = (req: SiteverifyRequest) => Promise<SiteverifyResponse>;

export type TurnstileVerifyFailureReason =
  | "missing_token"
  | "not_configured"
  | "secret_decrypt_failed"
  | "token_reused"
  | "verification_failed"
  | "hostname_mismatch";

export type TurnstileVerifyResult =
  | { ok: true; hostname: string }
  | { ok: false; reason: TurnstileVerifyFailureReason; errorCodes?: string[]; hostname?: string | null };

const enc = new TextEncoder();

async function defaultSiteverifyTransport(req: SiteverifyRequest): Promise<SiteverifyResponse> {
  const form = new URLSearchParams();
  form.set("secret", req.secret);
  form.set("response", req.response);
  if (req.remoteip) form.set("remoteip", req.remoteip);
  if (req.idempotency_key) form.set("idempotency_key", req.idempotency_key);

  try {
    const res = await fetch(TURNSTILE_SITEVERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    if (!res.ok) {
      return { success: false, "error-codes": [`http-${res.status}`] };
    }
    const parsed = (await res.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { success: false, "error-codes": ["invalid-siteverify-response"] };
    }
    const obj = parsed as Record<string, unknown>;
    return {
      success: obj.success === true,
      ...(Array.isArray(obj["error-codes"])
        ? { "error-codes": obj["error-codes"].filter((x): x is string => typeof x === "string") }
        : {}),
      ...(typeof obj.challenge_ts === "string" ? { challenge_ts: obj.challenge_ts } : {}),
      ...(typeof obj.hostname === "string" ? { hostname: obj.hostname } : {}),
      ...(typeof obj.action === "string" ? { action: obj.action } : {}),
      ...(typeof obj.cdata === "string" ? { cdata: obj.cdata } : {}),
    };
  } catch {
    return { success: false, "error-codes": ["siteverify-network-error"] };
  }
}

let customTransport: TurnstileTransport | null = null;

/** Inject a custom Turnstile siteverify transport (for tests). Pass `null` to restore default fetch. */
export function setTurnstileTransport(transport: TurnstileTransport | null): void {
  customTransport = transport;
}

export function getTurnstileTransport(): TurnstileTransport {
  return customTransport ?? defaultSiteverifyTransport;
}

export function resetTurnstileTransport(): void {
  customTransport = null;
}

export function normalizeHostname(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") return "";
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

/**
 * Derive allowed hostnames for Turnstile `siteverify` hostname matching (design 17.3):
 * - If `config.turnstile.allowed_hostnames` is explicitly set and non-empty, use that exact list.
 * - Otherwise derive from the project's mapped hosts (`project_hosts`), allowed `cors_origins`
 *   hostnames, and the request URL hostname (for the hosted `/p/<slug>/subscribe` page).
 */
export function resolveAllowedTurnstileHostnames(
  resolved: ResolvedProject,
  requestUrl: URL,
  projectHosts: string[],
): string[] {
  const explicit = resolved.config.turnstile?.allowed_hostnames;
  if (explicit && explicit.length > 0) {
    return [...new Set(explicit.map(normalizeHostname).filter(Boolean))];
  }

  const out = new Set<string>();
  for (const h of projectHosts) {
    const norm = normalizeHostname(h);
    if (norm) out.add(norm);
  }
  for (const origin of resolved.config.cors_origins) {
    try {
      const norm = normalizeHostname(new URL(origin).hostname);
      if (norm) out.add(norm);
    } catch {
      // Ignore malformed origin; validator already enforces origin format.
    }
  }
  const reqHost = normalizeHostname(requestUrl.hostname);
  if (reqHost) out.add(reqHost);

  return [...out];
}

async function hashTurnstileToken(env: Env, projectId: string, token: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(requireSecret(env.SESSION_SECRET, "SESSION_SECRET")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`turnstile-token|${projectId}|${token}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Verify a Turnstile token server-side with `siteverify`, hostname matching, and single-use replay guard.
 */
export async function verifyTurnstileToken(
  env: Env,
  projectId: string,
  rawToken: string,
  allowedHostnames: string[],
  remoteIp?: string,
  opts: { transport?: TurnstileTransport; nowSec?: number } = {},
): Promise<TurnstileVerifyResult> {
  const token = rawToken.trim();
  if (!token || token.length > 2048) {
    return { ok: false, reason: "missing_token" };
  }

  const db = scope(env, projectId);
  const secretEnc = await db.getTurnstileSecretEnc();
  if (!secretEnc) {
    return { ok: false, reason: "not_configured" };
  }

  let secret: string;
  try {
    secret = await decryptString(env, secretEnc);
  } catch {
    return { ok: false, reason: "secret_decrypt_failed" };
  }
  if (!secret.trim()) {
    return { ok: false, reason: "not_configured" };
  }

  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const tokenHash = await hashTurnstileToken(env, projectId, token);

  // Fast local replay check before hitting siteverify.
  if (await db.hasUsedTurnstileToken(tokenHash, nowSec - TOKEN_REUSE_TTL_SEC)) {
    return { ok: false, reason: "token_reused", errorCodes: ["timeout-or-duplicate"] };
  }

  const transport = opts.transport ?? getTurnstileTransport();
  const res = await transport({
    secret,
    response: token,
    ...(remoteIp ? { remoteip: remoteIp } : {}),
  });

  if (!res.success) {
    const codes = res["error-codes"] ?? [];
    if (codes.includes("timeout-or-duplicate")) {
      return { ok: false, reason: "token_reused", errorCodes: codes };
    }
    return { ok: false, reason: "verification_failed", errorCodes: codes };
  }

  const verifiedHost = normalizeHostname(res.hostname);
  const allowedSet = new Set(allowedHostnames.map(normalizeHostname).filter(Boolean));
  if (!verifiedHost || !allowedSet.has(verifiedHost)) {
    return { ok: false, reason: "hostname_mismatch", hostname: res.hostname ?? null };
  }

  // Atomic single-use recording to prevent concurrent replay races.
  const recorded = await db.recordUsedTurnstileToken(tokenHash, nowSec);
  if (!recorded) {
    return { ok: false, reason: "token_reused", errorCodes: ["timeout-or-duplicate"] };
  }

  if (Math.random() < 0.02) {
    // The next one does it again: a failure here must not fail the request.
    await db.cleanupUsedTurnstileTokens(nowSec - TOKEN_REUSE_TTL_SEC).catch(() => undefined);
  }

  return { ok: true, hostname: verifiedHost };
}

// ---------------------------------------------------------------------------
// Timing check & suspicious-signup heuristics (17.3)
// ---------------------------------------------------------------------------

export function resolveMinSubmitMs(config?: ProjectConfig): number {
  const configured = config?.turnstile?.min_submit_ms;
  return typeof configured === "number" && Number.isInteger(configured) && configured >= 0
    ? configured
    : DEFAULT_MIN_SUBMIT_MS;
}

/**
 * Parse `started_at` (Unix epoch ms) from JSON number or HTML form string.
 * Returns `null` if absent or not a finite positive integer.
 */
export function parseStartedAt(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d{10,16}$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/** Parse `elapsed_ms` (a duration in ms) from a JSON number or HTML form string, or `null`. */
export function parseElapsedMs(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw === "string" && /^\d{1,16}$/.test(raw.trim())) return Number.parseInt(raw.trim(), 10);
  return null;
}

/**
 * What the form's timing says about who filled it in:
 * - `ok`: took at least `min_submit_ms`.
 * - `too_fast`: a measured time under `min_submit_ms`.
 * - `unclear`: looks too fast, but by comparing two clocks. A person whose clock runs ahead by
 *   roughly the time they took looks exactly like this, so it must never decide on its own.
 * - `unknown`: no timing, or a `started_at` in the future, which only says that the clock is wrong.
 */
export type SignupTiming = "ok" | "too_fast" | "unclear" | "unknown";

/**
 * `elapsed_ms` is measured with one clock, on the visitor's side, so it is right however wrong that
 * clock is. `started_at` is a time on the visitor's clock (or on ours, from the hosted page) that has
 * to be compared with ours, and is used only without `elapsed_ms`.
 */
export function readSignupTiming(
  form: { started_at?: unknown; elapsed_ms?: unknown },
  config?: ProjectConfig,
  nowMs = Date.now(),
): SignupTiming {
  const minMs = resolveMinSubmitMs(config);
  const elapsed = parseElapsedMs(form.elapsed_ms);
  if (elapsed !== null) return elapsed < minMs ? "too_fast" : "ok";
  const startedAt = parseStartedAt(form.started_at);
  if (startedAt === null || startedAt > nowMs) return "unknown";
  return nowMs - startedAt < minMs ? "unclear" : "ok";
}

/**
 * Bydel's risk check for `turnstile.mode === "suspicious"` (design 17.3).
 * Flags requests as suspicious when:
 * - The IP has already consumed >= half its per-IP/project subscribe limit in the current window
 * - The project's signup window is at or above half its attack-mode trip threshold
 * - A website/hosted_page submission has no usable timing (bot posting directly without rendering)
 */
export function isSuspiciousSignup(input: {
  consentSource: "app" | "website" | "hosted_page" | "api";
  timing: SignupTiming;
  ipProjectCount?: number;
  ipProjectLimit?: number;
  attackStatus: AttackModeStatus;
  config: ProjectConfig;
}): boolean {
  if (input.attackStatus.active) return true;

  if (
    input.ipProjectCount !== undefined &&
    input.ipProjectLimit !== undefined &&
    input.ipProjectLimit > 0
  ) {
    const halfIp = Math.max(2, Math.ceil(input.ipProjectLimit / 2));
    if (input.ipProjectCount >= halfIp) return true;
  }

  const amCfg = resolveAttackModeConfig(input.config);
  const tripThreshold = Math.max(
    amCfg.min_threshold,
    Math.ceil(input.attackStatus.baselinePerWindow * amCfg.spike_multiplier),
  );
  const elevatedThreshold = Math.max(5, Math.floor(tripThreshold / 2));
  if (input.attackStatus.lastWindowCount >= elevatedThreshold) return true;

  if ((input.consentSource === "website" || input.consentSource === "hosted_page") && input.timing === "unknown") {
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Admin helpers: masked read + encrypted write of per-project Turnstile config
// ---------------------------------------------------------------------------

export interface MaskedTurnstileSettings {
  project_id: string;
  mode: TurnstileMode;
  site_key: string | null;
  has_secret: boolean;
  secret_key_masked: string | null;
  allowed_hostnames: string[];
  min_submit_ms: number;
}

export async function getMaskedTurnstileSettings(
  env: Env,
  project: ProjectRow,
): Promise<MaskedTurnstileSettings> {
  const cfg = parseProjectConfig(project.config);
  const db = scope(env, project.id);
  const secretEnc = await db.getTurnstileSecretEnc();
  const hasSecret = Boolean(secretEnc);
  return {
    project_id: project.id,
    mode: cfg.turnstile?.mode ?? "off",
    site_key: cfg.turnstile?.site_key ?? null,
    has_secret: hasSecret,
    secret_key_masked: hasSecret ? SECRET_MASK : null,
    allowed_hostnames: cfg.turnstile?.allowed_hostnames ?? [],
    min_submit_ms: resolveMinSubmitMs(cfg),
  };
}

export interface TurnstileSettingsPatch {
  mode?: unknown;
  site_key?: unknown;
  secret_key?: unknown;
  allowed_hostnames?: unknown;
  min_submit_ms?: unknown;
}

export async function updateProjectTurnstileSettings(
  env: Env,
  project: ProjectRow,
  patch: TurnstileSettingsPatch,
): Promise<
  | { ok: true; settings: MaskedTurnstileSettings }
  | { ok: false; errors: { path: string; message: string }[] }
> {
  const currentCfg = parseProjectConfig(project.config);
  const currentTs: TurnstileConfig = currentCfg.turnstile ?? { mode: "off", site_key: null };

  const nextTs: Record<string, unknown> = {
    mode: patch.mode !== undefined ? patch.mode : currentTs.mode,
    site_key: patch.site_key !== undefined ? patch.site_key : currentTs.site_key,
  };
  if (patch.allowed_hostnames !== undefined) {
    nextTs.allowed_hostnames = patch.allowed_hostnames;
  } else if (currentTs.allowed_hostnames) {
    nextTs.allowed_hostnames = currentTs.allowed_hostnames;
  }
  if (patch.min_submit_ms !== undefined) {
    nextTs.min_submit_ms = patch.min_submit_ms;
  } else if (currentTs.min_submit_ms !== undefined) {
    nextTs.min_submit_ms = currentTs.min_submit_ms;
  }

  const candidateCfg: Record<string, unknown> = {
    ...currentCfg,
    turnstile: nextTs,
  };
  const validated = validateProjectConfig(candidateCfg);
  if (!validated.ok) {
    return { ok: false, errors: validated.errors };
  }

  // Validate secret_key separately (never stored inside projects.config).
  let secretAction: "keep" | "clear" | "set" = "keep";
  let secretPlain = "";
  if (patch.secret_key !== undefined) {
    if (patch.secret_key === null || patch.secret_key === "") {
      secretAction = "clear";
    } else if (typeof patch.secret_key !== "string" || patch.secret_key.length > 256) {
      return {
        ok: false,
        errors: [{ path: "turnstile.secret_key", message: "must be a string (max 256 chars) or null" }],
      };
    } else if (patch.secret_key !== SECRET_MASK) {
      secretAction = "set";
      secretPlain = patch.secret_key.trim();
      if (!secretPlain) secretAction = "clear";
    }
  }

  const at = now();
  await updateProjectConfig(env, project.id, JSON.stringify(validated.value), at);

  const db = scope(env, project.id);
  if (secretAction === "clear") {
    await db.setTurnstileSecretEnc(null, at);
  } else if (secretAction === "set") {
    const encrypted = await encryptString(env, secretPlain);
    await db.setTurnstileSecretEnc(encrypted, at);
  }

  const updatedProject: ProjectRow = {
    ...project,
    config: JSON.stringify(validated.value),
    updated_at: at,
  };
  return { ok: true, settings: await getMaskedTurnstileSettings(env, updatedProject) };
}
