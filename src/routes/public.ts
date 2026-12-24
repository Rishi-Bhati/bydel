import type { Env } from "../env";
import { now, siteOrigin, uuid } from "../env";
import { parseProjectConfig, type ProjectConfig } from "../config";
import { computeConsentTextVersion, resolveConfirmationForSource } from "../confirmation";
import {
  onSubscriberChannelChanged,
  onSubscriberConfirmed,
  onSubscriberPlatformSeen,
  onSubscriberTopicsChanged,
  onSubscriberUnsubscribed,
} from "../sequences";
import {
  buildChannelFromVersion,
  DEFAULT_PROJECT_ID,
  getInstance,
  getInstanceDefaults,
  isSuppressed,
  LIMITS,
  normalizeEmail,
  normalizeName,
  recordConfigHistory,
  scope,
  type BuildChannel,
  type CategoryRow,
  type ProjectScope,
  type SubscriberRow,
} from "../data";
import { extractPathProject, normalizePath, type ProjectResolutionError, type ResolvedProject } from "../resolve";
import { buildConfirmEmailUrl, buildSubscriberEmailLinks } from "../email-links";
import { hasReleaseCategories } from "../email-config";
import { fail, html, json, methodNotAllowed, ok, redirect, str, type Json } from "../http";
import { canSendImmediateCategory, sendImmediateMessage } from "../delivery";
import {
  brandFromConfig,
  confirmPage,
  confirmResultPage,
  managePage,
  manageSavedPage,
  reconfirmPage,
  reconfirmResultPage,
  resendPage,
  resolvePageTexts,
  simplePage,
  subscribePage,
  unsubscribePage,
  unsubscribedPage,
  type PageContext,
} from "../pages";
import {
  allow,
  checkConfirmationThrottle,
  checkGlobalPublicRateLimit,
  checkPublicRateLimit,
  checkRateLimit,
  checkRateLimitStatus,
  refundRateLimitHit,
  checkSubscribeProjectOverallRateLimit,
  checkSubscribeRateLimit,
  clientIp,
  DEFAULT_RATE_LIMIT_TIERS,
  releaseConfirmationThrottle,
  releaseUnusedConfirmationThrottle,
  type ConfirmationThrottleToken,
} from "../ratelimit";
import {
  installState,
  prepareInstallSignup,
  heldConfirmation,
  SIGNUP_PENDING_MS,
  SIGNUP_TTL_MS,
  type InstallSignup,
} from "../install-signups";
import { getProjectAttackModeStatus, recordSignupAndEvaluateAttackMode } from "../attack-mode";
import { isBlockedDisposableEmail } from "../disposable";
import {
  isSuspiciousSignup,
  readSignupTiming,
  resolveAllowedTurnstileHostnames,
  verifyTurnstileToken,
} from "../turnstile";
import { mailConfig } from "../settings";
import { APP_SIGNUP_NOTE, renderBuiltinConfirmEmail, renderSystemEmail } from "../template";
import { renderText } from "../markdown";
import { renderLayout, renderTemplate, resolveEmailConfig } from "../email-config";
import { checkHostedPageRateLimit } from "../ratelimit";
import { authenticateSendApiKey, handleProjectSend, keyHasPermission } from "../send-api";
import { handleSubscribersApi } from "./subscribers-api";
import {
  linkToken,
  newConfirmToken,
  nonceHash,
  parseConfirmToken,
  parseLinkToken,
  parseReconfirmToken,
  parseSignupToken,
  randomNonce,
} from "../tokens";
import { EMBED_V1_JS } from "../../embed/v1-bundle";

const TOKEN_MAX = 512;
const INSTALL_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;
const PLATFORM_RE = /^[a-z0-9][a-z0-9_-]{0,19}$/;

type ObservedBuildChannel = "stable" | "beta" | "unknown";
type DbInstallEvent = "prompt_shown" | "deferred" | "never" | "settings_opened" | "subscribed";
type ConsentSource = "app" | "website" | "hosted_page" | "api";

const EVENT_WIRE_TO_DB: Record<string, DbInstallEvent> = {
  prompt_shown: "prompt_shown",
  prompt_deferred: "deferred",
  prompt_never: "never",
  settings_opened: "settings_opened",
  subscribed: "subscribed",
  // Legacy v0 aliases accepted per SPEC §2.3
  deferred: "deferred",
  never: "never",
};

const SUBSCRIBE_ERROR_MESSAGES: Record<string, string> = {
  invalid_email: "Enter a valid email address.",
  invalid_name: "Enter your name.",
  invalid_body: "Invalid request body.",
  disposable_email: "Use a permanent email address rather than a disposable one.",
  signup_closed: "New subscriptions are currently closed.",
  rate_limited: "Too many requests. Try again in a few minutes.",
  too_many_requests: "Too many requests. Try again in a few minutes.",
  challenge_required: "Complete the verification check to finish subscribing.",
  invalid_channel: "That channel is not available for this project.",
  invalid_topics: "One or more selected topics are not available.",
  invalid_platform: "That platform is not supported for this project.",
  invalid_install_id: "Invalid installation identifier.",
};

function lookupEventWireToDb(wireEvent: string): DbInstallEvent | undefined {
  return Object.hasOwn(EVENT_WIRE_TO_DB, wireEvent) ? EVENT_WIRE_TO_DB[wireEvent] : undefined;
}

function lookupSubscribeErrorMessage(code: string): string | undefined {
  return Object.hasOwn(SUBSCRIBE_ERROR_MESSAGES, code) ? SUBSCRIBE_ERROR_MESSAGES[code] : undefined;
}

export async function recordConfirmDeliveryFailure(
  env: Env,
  db: ProjectScope,
  projectId: string,
  reason: string,
): Promise<void> {
  await Promise.all([
    db.recordPublicRequest({ endpoint: "subscribe", result: `confirm_mail_failed:${reason}` }),
    recordConfigHistory(env, {
      projectId,
      entity: "confirmation_delivery",
      entityId: "confirm",
      before: null,
      after: { error: reason, at: now() },
    }),
  ]).catch(() => {});
}

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
};

/**
 * Run `task` in the background, a random moment after the reply. On a single-threaded server, work that
 * starts right away delays the reply or the caller's next request, by an amount that depends on the
 * address; after a random wait, neither says anything about it.
 *
 * Returns false, without starting it, when the caller has to run it first: in our own tests, or
 * without a context to run it in. Every real instance is protected, whatever it calls itself.
 */
function inBackground(env: Env, ctx: ExecutionContext | undefined, task: () => Promise<unknown>): boolean {
  if (!ctx || env.ENVIRONMENT === "test") return false;
  const wait = 200 + Math.random() * 1500;
  ctx.waitUntil(
    new Promise<void>((resolve) => setTimeout(resolve, wait)).then(task).catch(() => {}),
  );
  return true;
}

export async function runMailTask(
  env: Env,
  ctx: ExecutionContext | undefined,
  task: () => Promise<unknown>,
): Promise<void> {
  if (!inBackground(env, ctx, task)) await task();
}

/**
 * Work whose size depends on whether the address is known: `inBackground`, with a second try, because
 * nobody is left to tell when it fails. Every step is safe to run again.
 */
async function afterReply(
  env: Env,
  ctx: ExecutionContext | undefined,
  db: ProjectScope,
  endpoint: string,
  task: () => Promise<unknown>,
): Promise<void> {
  const persistent = () =>
    task()
      .catch(task)
      .catch(() => db.recordPublicRequest({ endpoint, result: "server_error" }));
  if (!inBackground(env, ctx, persistent)) await task();
}

/**
 * Run `work` on the day's one confirmation email for an address. `work` returns whether the email went
 * out; when it did not, or something failed on the way, the allowance is given back. `release` says how:
 * by default as after a failed send, which counts.
 */
export async function onMailAllowance(
  env: Env,
  allowance: ConfirmationThrottleToken | undefined,
  work: () => Promise<boolean>,
  release: typeof releaseUnusedConfirmationThrottle = releaseConfirmationThrottle,
): Promise<boolean> {
  let sent = false;
  try {
    sent = await work();
  } finally {
    if (!sent) {
      const giveBack = () => release(env, allowance);
      await giveBack().catch(giveBack);
    }
  }
  return sent;
}

/**
 * Emails that were already sent keep their links, so ending a subscription has to work while the
 * project is paused or archived. Nothing else does.
 *
 * Returns null unless the request unsubscribes with a genuine token of this very project. The caller
 * then refuses it as it always did, so an invalid token cannot tell an archived project from one that
 * never existed. For the same reason the token is checked before any database work or rate limit, and
 * also when there is no such project.
 */
export async function unsubscribeWhileInactive(
  request: Request,
  env: Env,
  url: URL,
  refusal: ProjectResolutionError,
  ctx?: ExecutionContext,
): Promise<Response | null> {
  const { inactive } = refusal;
  const projectId = inactive?.project.id ?? refusal.slug;
  const path = inactive?.subpath ?? extractPathProject(url.pathname)?.subpath ?? normalizePath(url.pathname);
  const method = request.method.toUpperCase();
  const viaApi = path === "/v1/unsubscribe" && method === "POST";
  const viaPage = isUnsubscribePage(path) && (method === "GET" || method === "POST");
  if (!projectId || (!viaApi && !viaPage)) return null;

  const parsed = method === "POST" ? await parsePublicBody(request.clone()) : null;
  if (parsed?.tooLarge) return null;
  const body = parsed?.body ?? null;
  const tokenFor = viaApi
    ? await parseSignupToken(env, projectId, str(body?.signup_token, TOKEN_MAX))
    : await parseLinkToken(env, formValue(body, url, "t"), "unsubscribe", projectId);
  if (!tokenFor || !inactive) return null;
  if (viaPage && !(await scope(env, projectId).subscriberById(tokenFor))) return null;

  const resolved: ResolvedProject = { ok: true, ...inactive, config: parseProjectConfig(inactive.project.config) };
  return handlePublic(request, env, url, resolved, ctx);
}

function isUnsubscribePage(path: string): boolean {
  return path === "/unsubscribe" || path === "/subscribe/unsubscribe";
}

export async function handlePublic(
  request: Request,
  env: Env,
  url: URL,
  resolved: ResolvedProject,
  ctx?: ExecutionContext,
): Promise<Response> {
  const path = resolved.subpath;
  const method = request.method.toUpperCase();
  const db = scope(env, resolved.project.id);

  // Hosted subscribe/confirm/reconfirm/unsubscribe/manage pages: per IP + project and per project
  // caps before any D1 read or token crypto (security audit 4, F2). No token-state oracle in the 429.
  const pageRl = await checkHostedPageRateLimit(env, request, resolved.project.id, path, method);
  if (pageRl && !pageRl.allowed) {
    const origin = url.origin || siteOrigin(env);
    const body = simplePage({
      origin,
      brand: brandFromConfig(resolved.config.brand, origin),
      title: "Too many requests",
      heading: "Too many requests",
      body: "This page has had too many requests from your network. Please wait a few minutes and try again.",
    });
    return html(body, 429, { "retry-after": String(pageRl.retryAfter), "x-robots-tag": "noindex, nofollow" });
  }

  // --- Embed script (C2) --------------------------------------------------
  if (path === "/embed/v1.js") {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed(["GET", "HEAD"]);
    const projectUrl = `${url.origin}${resolved.basePath}`;
    const safeUrlLiteral = JSON.stringify(projectUrl).slice(1, -1);
    const body = EMBED_V1_JS.replace("__BYDEL_PROJECT_URL__", safeUrlLiteral);
    return new Response(method === "HEAD" ? null : body, {
      status: 200,
      headers: {
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "public, max-age=300",
        "access-control-allow-origin": "*",
        ...SECURITY_HEADERS,
      },
    });
  }

  // --- Project Send API (design/12-send-api.md, H15) ----------------------
  if (path === "/v1/send") {
    if (method !== "POST") return methodNotAllowed(["POST"]);
    return handleProjectSend(request, env, resolved);
  }

  // --- Server-side subscriber API (16.7, I1): API key only, no CORS -------
  if (path === "/v1/subscribers" || path.startsWith("/v1/subscribers/")) {
    return handleSubscribersApi(request, env, url, resolved, path, ctx);
  }

  // --- Versioned Public API v1 (/v1/*) ------------------------------------
  if (path.startsWith("/v1/")) {
    const endpoint = v1EndpointName(path);
    const cors = await evaluateCors(request, env, url, resolved, db, endpoint);
    if (!cors.allowed) return cors.response;

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...SECURITY_HEADERS,
          ...cors.headers,
          ...(Object.keys(cors.headers).length ? {} : { allow: "GET, POST, OPTIONS" }),
        },
      });
    }

    if (path === "/v1/config") {
      if (method !== "GET") return withHeaders(methodNotAllowed(["GET"]), cors.headers);
      return getConfigV1(request, env, url, db, resolved, cors.headers);
    }

    if (path === "/v1/subscribe") {
      if (method !== "POST") return withHeaders(methodNotAllowed(["POST"]), cors.headers);
      return subscribeV1(request, env, url, db, resolved, cors.headers, "rate_limited", ctx);
    }

    if (path === "/v1/events") {
      if (method !== "POST") return withHeaders(methodNotAllowed(["POST"]), cors.headers);
      return recordEventV1(request, env, db, resolved, cors.headers);
    }

    if (path === "/v1/status") {
      if (method !== "POST") return withHeaders(methodNotAllowed(["POST"]), cors.headers);
      return statusV1(request, env, db, resolved, cors.headers);
    }

    if (path === "/v1/unsubscribe") {
      if (method !== "POST") return withHeaders(methodNotAllowed(["POST"]), cors.headers);
      return unsubscribeV1(request, env, url, db, resolved, cors.headers, ctx);
    }

    return withHeaders(fail("not_found", 404), cors.headers);
  }

  // --- Legacy API v0 (/api/newsletter/*) ----------------------------------
  if (path === "/api/newsletter/subscribe") {
    if (method !== "POST") return methodNotAllowed(["POST"]);
    return subscribeLegacy(request, env, url, db, resolved, ctx);
  }

  if (path === "/api/newsletter/events") {
    if (method !== "POST") return methodNotAllowed(["POST"]);
    return recordEventLegacy(request, env, db);
  }

  if (path === "/api/newsletter/status") {
    if (method !== "POST") return methodNotAllowed(["POST"]);
    return statusLegacy(request, env, db);
  }

  // --- Public Pages -------------------------------------------------------
  if (path === "/") {
    if (method === "GET" || method === "HEAD") {
      return redirect(`${resolved.basePath}/subscribe${url.search}`, 302);
    }
    return methodNotAllowed(["GET", "HEAD"]);
  }

  if (path === "/subscribe") {
    if (method !== "GET") return methodNotAllowed(["GET"]);
    return subscribeGet(env, url, db, resolved);
  }

  if (path === "/subscribe/confirm") {
    if (method === "GET") return confirmGet(env, db, url, resolved);
    if (method === "POST") return confirmPost(request, env, db, url, resolved);
    return methodNotAllowed(["GET", "POST"]);
  }

  if (path === "/reconfirm" || path === "/subscribe/reconfirm") {
    const actionPath = `${resolved.basePath}${path}`;
    if (method === "GET") return reconfirmGet(env, db, url, resolved, actionPath);
    if (method === "POST") return reconfirmPost(request, env, db, url, resolved);
    return methodNotAllowed(["GET", "POST"]);
  }

  if (isUnsubscribePage(path)) {
    const actionPath = `${resolved.basePath}${path}`;
    if (method === "GET") return unsubscribeGet(env, db, url, resolved, actionPath);
    if (method === "POST") return unsubscribePost(request, env, db, url, resolved);
    return methodNotAllowed(["GET", "POST"]);
  }

  if (path === "/manage" || path === "/subscribe/manage") {
    const actionPath = `${resolved.basePath}${path}`;
    if (method === "GET") return manageGet(env, db, url, resolved, actionPath);
    if (method === "POST") return managePost(request, env, db, url, resolved, actionPath);
    return methodNotAllowed(["GET", "POST"]);
  }

  if (path.startsWith("/subscribe/")) {
    const ctx = await loadPageContext(env, url, db, resolved);
    return pageResponse(
      simplePage({
        origin: ctx.origin,
        brand: ctx.brand,
        title: "Page not found",
        heading: "Page not found",
        body: "That subscription page does not exist.",
      }),
      404,
    );
  }

  return fail("not_found", 404);
}

// ---------------------------------------------------------------------------
// CORS & Helpers
// ---------------------------------------------------------------------------

function v1EndpointName(path: string): string {
  if (path === "/v1/config") return "config";
  if (path === "/v1/subscribe") return "subscribe";
  if (path === "/v1/events") return "events";
  if (path === "/v1/status") return "status";
  if (path === "/v1/unsubscribe") return "unsubscribe";
  return path.replace(/^\/v1\//, "") || "unknown";
}

function normalizeOrigin(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

function isOriginAllowed(origin: string, requestUrl: URL, config: ProjectConfig): boolean {
  const norm = normalizeOrigin(origin);
  if (!norm) return false;
  if (norm === requestUrl.origin) return true;
  return config.cors_origins.includes(norm);
}

async function evaluateCors(
  request: Request,
  env: Env,
  url: URL,
  resolved: ResolvedProject,
  db: ProjectScope,
  endpoint: string,
): Promise<{ allowed: true; headers: Record<string, string> } | { allowed: false; response: Response }> {
  const origin = request.headers.get("origin");
  if (!origin) return { allowed: true, headers: {} };

  if (isOriginAllowed(origin, url, resolved.config)) {
    return {
      allowed: true,
      headers: {
        "access-control-allow-origin": origin,
        vary: "Origin",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "Content-Type, If-None-Match",
        "access-control-max-age": "86400",
      },
    };
  }

  // Rate-limit blocked-origin DB writes per IP so a CORS flood cannot amplify D1 writes.
  if (await allow(env, request, `${db.projectId}:cors_block_log`, 10, 600)) {
    const at = now();
    await db.recordBlockedOrigin(origin.trim().slice(0, 256), at);
    await db.recordPublicRequest({ endpoint, result: "origin_not_allowed", at });
  }
  return {
    allowed: false,
    response: fail("origin_not_allowed", 403),
  };
}

function withHeaders(res: Response, extra: Record<string, string>): Response {
  if (!Object.keys(extra).length) return res;
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function pageResponse(body: string, status = 200): Response {
  return html(body, status, { "x-robots-tag": "noindex, nofollow" });
}

function validInstallId(raw: unknown): string | null {
  const value = str(raw, 64);
  return INSTALL_ID_RE.test(value) ? value : null;
}

function observedBuild(raw: unknown, version: string): ObservedBuildChannel {
  const value = str(raw, 12).toLowerCase();
  if (value === "stable" || value === "beta" || value === "unknown") return value;
  const derived = buildChannelFromVersion(version);
  return derived === "beta" ? "beta" : derived === "stable" ? "stable" : "unknown";
}

function optionalObservedBuild(raw: unknown, version: string): ObservedBuildChannel | null {
  const value = str(raw, 12).toLowerCase();
  if (value === "stable" || value === "beta" || value === "unknown") return value;
  return version ? observedBuild(raw, version) : null;
}

function formValue(body: Json | null, url: URL, name: string): string {
  return str(body?.[name], TOKEN_MAX) || str(url.searchParams.get(name), TOKEN_MAX);
}

async function loadPageContext(
  env: Env,
  url: URL,
  db: ProjectScope,
  resolved: ResolvedProject,
  preloadedCategories?: CategoryRow[],
): Promise<PageContext> {
  const origin = url.origin || siteOrigin(env);
  const brand = brandFromConfig(resolved.config.brand, origin);
  const [rows, categories] = await Promise.all([
    db.listPageTexts(),
    preloadedCategories ? Promise.resolve(preloadedCategories) : db.listCategories(),
  ]);
  const texts = resolvePageTexts(rows, brand.wordmark, hasReleaseCategories(categories));
  const apiBase = resolved.via === "default" ? `/p/${resolved.project.id}` : resolved.basePath;
  return { origin, basePath: resolved.basePath, apiBase, brand, texts };
}

function formatChannelsForApi(config: ProjectConfig) {
  return config.channels.map((c) => ({
    id: c.id,
    label: c.label,
    includes: c.includes,
    default: Boolean(c.default),
    beta: Boolean(c.beta),
  }));
}

function formatTopicsForApi(categories: CategoryRow[]) {
  return categories
    .filter((c) => c.type === "topic" && c.enabled === 1)
    .map((c) => ({
      id: c.id,
      label: c.label,
      description: c.description,
      default_audience: c.default_audience ?? "all",
    }));
}

function formatPromptPolicyForApi(config: ProjectConfig) {
  return {
    first_ask_after_days: config.prompt_policy.first_ask_after_days ?? 0,
    reask_after_days: config.prompt_policy.reask_after_days,
    max_asks: config.prompt_policy.max_asks,
  };
}

async function computeEtag(payloadJson: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payloadJson));
  const hex = [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `"${hex}"`;
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const cleanTarget = etag.replace(/^W\//, "");
  for (const part of ifNoneMatch.split(",")) {
    const token = part.trim();
    if (token === "*" || token.replace(/^W\//, "") === cleanTarget) return true;
  }
  return false;
}

async function isSignupOpen(env: Env, resolved: ResolvedProject): Promise<boolean> {
  if (!resolved.config.public_signup) return false;
  if (resolved.project.id === DEFAULT_PROJECT_ID) {
    return (await mailConfig(env)).publicSignup;
  }
  return true;
}

const PUBLIC_BODY_MAX_BYTES = 16 * 1024;

interface ParsedBody {
  body: Json;
  isForm: boolean;
  topicsMulti?: string[];
  tooLarge?: false;
}

type PublicBodyResult = ParsedBody | { tooLarge: true } | null;

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array | "too_large"> {
  const lenHeader = request.headers.get("content-length");
  if (lenHeader !== null) {
    const parsedLen = Number.parseInt(lenHeader.trim(), 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return "too_large";
    }
  }
  const stream = request.body;
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return "too_large";
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function parsePublicBody(request: Request): Promise<PublicBodyResult> {
  const rawType = request.headers.get("content-type") ?? "";
  const type = rawType.toLowerCase();
  const raw = await readBoundedBytes(request, PUBLIC_BODY_MAX_BYTES);
  if (raw === "too_large") return { tooLarge: true };
  try {
    if (type.includes("application/json")) {
      const text = new TextDecoder().decode(raw);
      const value = JSON.parse(text);
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      return { body: value as Json, isForm: false };
    }
    if (type.includes("application/x-www-form-urlencoded")) {
      const text = new TextDecoder().decode(raw);
      const params = new URLSearchParams(text);
      const out: Json = {};
      const topicsMulti: string[] = [];
      let hasTopicsField = false;
      for (const [k, v] of params.entries()) {
        if (k === "topics") {
          hasTopicsField = true;
          topicsMulti.push(v);
        } else {
          out[k] = v;
        }
      }
      if (hasTopicsField || out.topics_present === "1") {
        out.topics = topicsMulti;
      }
      return { body: out, isForm: true, ...(hasTopicsField ? { topicsMulti } : {}) };
    }
    if (type.includes("multipart/form-data")) {
      const form = await new Response(raw, { headers: { "content-type": rawType } }).formData();
      const out: Json = {};
      const topicsMulti: string[] = [];
      let hasTopicsField = false;
      for (const [k, v] of form.entries()) {
        if (typeof v !== "string") continue;
        if (k === "topics") {
          hasTopicsField = true;
          topicsMulti.push(v);
        } else {
          out[k] = v;
        }
      }
      if (hasTopicsField || out.topics_present === "1") {
        out.topics = topicsMulti;
      }
      return { body: out, isForm: true, ...(hasTopicsField ? { topicsMulti } : {}) };
    }
    // Try JSON fallback when Content-Type was omitted.
    const text = new TextDecoder().decode(raw);
    if (!text.trim()) return null;
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return { body: value as Json, isForm: false };
  } catch {
    return null;
  }
}

function isNoJsFormRequest(request: Request, isForm: boolean): boolean {
  if (!isForm) return false;
  const accept = (request.headers.get("accept") ?? "").toLowerCase();
  return !accept.includes("application/json");
}

function safeRedirectTarget(
  rawTarget: string,
  requestUrl: URL,
  config: ProjectConfig,
  allowSelfOrigin: boolean,
): string | null {
  if (!rawTarget) return null;
  try {
    const parsed = new URL(rawTarget);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const inCors = config.cors_origins.includes(parsed.origin);
    const isSelf = allowSelfOrigin && parsed.origin === requestUrl.origin;
    if (!inCors && !isSelf) return null;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

function rateLimitedResponse(
  retryAfter: number,
  corsHeaders: Record<string, string>,
  code: "rate_limited" | "too_many_requests" = "rate_limited",
): Response {
  return json(
    { ok: false, error: code, retry_after: retryAfter },
    429,
    { "retry-after": String(retryAfter), ...corsHeaders },
  );
}

// ---------------------------------------------------------------------------
// GET /{p}/v1/config
// ---------------------------------------------------------------------------

async function getConfigV1(
  request: Request,
  env: Env,
  url: URL,
  db: ProjectScope,
  resolved: ResolvedProject,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const rl = await checkPublicRateLimit(
    env,
    request,
    db.projectId,
    "config",
    DEFAULT_RATE_LIMIT_TIERS.config.perIpProject,
    DEFAULT_RATE_LIMIT_TIERS.windowSeconds,
    DEFAULT_RATE_LIMIT_TIERS.globalPerIpLimit,
    DEFAULT_RATE_LIMIT_TIERS.globalWindowSeconds,
    DEFAULT_RATE_LIMIT_TIERS.config.perProjectOverall,
  );
  if (!rl.allowed) {
    await db.recordPublicRequest({ endpoint: "config", result: "rate_limited" });
    return rateLimitedResponse(rl.retryAfter, corsHeaders);
  }

  const [categories, pageTextRows, instanceDefaults, signupOpen, attackStatus] = await Promise.all([
    db.listCategories(),
    db.listPageTexts(),
    getInstanceDefaults(env),
    isSignupOpen(env, resolved),
    getProjectAttackModeStatus(env, db.projectId, resolved.config),
  ]);

  const texts = resolvePageTexts(
    pageTextRows,
    resolved.config.brand.wordmark,
    hasReleaseCategories(categories),
  );
  const instConfirm = instanceDefaults.confirmation;
  const attackFallbackActive = attackStatus.active && resolved.config.confirmation.attack_fallback;
  const effectiveTurnstileMode = attackStatus.active ? "always" : (resolved.config.turnstile?.mode ?? "off");
  const payload = {
    ok: true,
    api_version: 1,
    project: {
      id: resolved.project.id,
      name: resolved.project.name,
      public_signup: signupOpen,
      brand: {
        wordmark: resolved.config.brand.wordmark,
        accent: resolved.config.brand.accent,
        logo_url: resolved.config.brand.logo_url ?? null,
        site_url: resolved.config.brand.site_url ?? null,
        privacy_url: resolved.config.brand.privacy_url ?? null,
      },
    },
    channels: formatChannelsForApi(resolved.config),
    topics: formatTopicsForApi(categories),
    platforms: resolved.config.platforms,
    prompt_policy: formatPromptPolicyForApi(resolved.config),
    confirmation: {
      app: attackFallbackActive || resolveConfirmationForSource(resolved.config, instConfirm, "app"),
      // One of them on means both: neither can prove which of the two a sign-up came from.
      website: attackFallbackActive || publicConfirmationRequired(resolved, instConfirm),
      hosted_page: attackFallbackActive || publicConfirmationRequired(resolved, instConfirm),
    },
    turnstile: {
      mode: effectiveTurnstileMode,
      site_key: resolved.config.turnstile?.site_key ?? null,
    },
    attack_mode: attackStatus.active,
    texts: texts.prompt,
    hosted_subscribe_url: `${url.origin}${resolved.basePath}/subscribe`,
  };

  const serialized = JSON.stringify(payload);
  const etag = await computeEtag(serialized);

  if (etagMatches(request.headers.get("if-none-match"), etag)) {
    await db.recordPublicRequest({ endpoint: "config", result: "304" });
    return new Response(null, {
      status: 304,
      headers: {
        "cache-control": "public, max-age=300",
        etag,
        ...SECURITY_HEADERS,
        ...corsHeaders,
      },
    });
  }

  await db.recordPublicRequest({ endpoint: "config", result: "ok" });
  return new Response(serialized, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=300",
      etag,
      ...SECURITY_HEADERS,
      ...corsHeaders,
    },
  });
}

// ---------------------------------------------------------------------------
// Confirmation & Already-Subscribed Delivery
// ---------------------------------------------------------------------------

interface IssuedConfirmation {
  token: string;
  hash: string;
  expiresAt: string;
}

export async function issueConfirmation(env: Env, projectId: string, subscriberId: string): Promise<IssuedConfirmation> {
  const nonce = randomNonce();
  return {
    token: await newConfirmToken(env, projectId, subscriberId, nonce),
    hash: await nonceHash(nonce),
    expiresAt: new Date(Date.now() + SIGNUP_TTL_MS).toISOString(),
  };
}

export async function deliverConfirmation(
  env: Env,
  url: URL,
  resolved: ResolvedProject,
  to: string,
  token: string,
  subscriberId?: string,
  /** An app's sign-up waits for this link, so clicking it also gives that app access (16.8). */
  fromApp = false,
): Promise<boolean> {
  const wordmark = resolved.config.brand.wordmark || "Bydel";
  const footerAddress = resolved.config.brand.footer_address || (await mailConfig(env)).footerAddress;
  const confirmUrl = await buildConfirmEmailUrl(env, resolved.project.id, token, { url, resolved });
  const db = scope(env, resolved.project.id);
  const customTemplate = await db.getTemplate("confirm");

  let subject = `Confirm your ${wordmark} subscription`;
  let renderedHtml: string;
  let renderedText: string;

  if (customTemplate) {
    const emailCfg = await resolveEmailConfig(env, resolved.project.id, "confirm");
    const tpl = renderTemplate(customTemplate, {
      confirmUrl,
      footerAddress,
      brand: resolved.config.brand,
      subscriber: { email: to },
      category: {
        id: "confirm",
        label: emailCfg.category?.label ?? "Confirmation",
        description: emailCfg.category?.description ?? "",
      },
    });
    const laid = renderLayout(emailCfg.layout.value, {
      contentHtml: fromApp ? `${tpl.bodyHtml}\n<p>${APP_SIGNUP_NOTE}</p>` : tpl.bodyHtml,
      contentText: fromApp ? `${renderText(tpl.bodyMd)}\n\n${APP_SIGNUP_NOTE}` : renderText(tpl.bodyMd),
      subject: tpl.subject,
      preheader: tpl.preheader,
      confirmUrl,
      footerAddress,
      brand: resolved.config.brand,
      subscriber: { email: to },
      category: {
        id: "confirm",
        label: emailCfg.category?.label ?? "Confirmation",
        description: emailCfg.category?.description ?? "",
      },
    });
    subject = tpl.subject;
    renderedHtml = laid.html;
    renderedText = laid.text;
  } else {
    const rendered = renderBuiltinConfirmEmail({ wordmark, confirmUrl, footerAddress, fromApp });
    renderedHtml = rendered.html;
    renderedText = rendered.text;
  }

  try {
    const result = await sendImmediateMessage(env, {
      projectId: resolved.project.id,
      categoryId: "confirm",
      to,
      subject,
      html: renderedHtml,
      text: renderedText,
      subscriberId: subscriberId ?? null,
    });
    if (!result.ok) {
      const reason = result.error || "send_failed";
      await Promise.all([
        db.recordPublicRequest({ endpoint: "subscribe", result: `confirm_mail_failed:${reason}` }),
        recordConfigHistory(env, {
          projectId: resolved.project.id,
          entity: "confirmation_delivery",
          entityId: "confirm",
          before: null,
          after: { error: reason, at: now() },
        }),
      ]).catch(() => {});
      return false;
    }
    return true;
  } catch (err) {
    const reason = err instanceof Error ? err.message.slice(0, 120) : "send_failed";
    await Promise.all([
      db.recordPublicRequest({ endpoint: "subscribe", result: "confirm_mail_failed:exception" }),
      recordConfigHistory(env, {
        projectId: resolved.project.id,
        entity: "confirmation_delivery",
        entityId: "confirm",
        before: null,
        after: { error: reason, at: now() },
      }),
    ]).catch(() => {});
    return false;
  }
}

export async function deliverWelcomeIfEnabled(
  env: Env,
  url: URL,
  resolved: ResolvedProject,
  to: string,
  subscriberId: string,
  name: string | null,
): Promise<void> {
  const db = scope(env, resolved.project.id);
  const welcomeCat = await db.getCategory("welcome");
  if (!welcomeCat || welcomeCat.enabled !== 1) return;

  const wordmark = resolved.config.brand.wordmark || "Bydel";
  const footerAddress = resolved.config.brand.footer_address || (await mailConfig(env)).footerAddress;
  const { unsubscribeUrl: unsubUrl, manageUrl } = await buildSubscriberEmailLinks(
    env,
    resolved.project.id,
    subscriberId,
    { url, resolved },
  );

  const customTemplate = await db.getTemplate("welcome");
  let subject = `Welcome to ${wordmark}`;
  let renderedHtml: string;
  let renderedText: string;

  if (customTemplate) {
    const emailCfg = await resolveEmailConfig(env, resolved.project.id, "welcome");
    const tpl = renderTemplate(customTemplate, {
      unsubscribeUrl: unsubUrl,
      manageUrl,
      footerAddress,
      brand: resolved.config.brand,
      subscriber: { email: to, name },
      category: { id: "welcome", label: welcomeCat.label, description: welcomeCat.description },
    });
    const laid = renderLayout(emailCfg.layout.value, {
      contentHtml: tpl.bodyHtml,
      contentText: renderText(tpl.bodyMd),
      subject: tpl.subject,
      preheader: tpl.preheader,
      unsubscribeUrl: unsubUrl,
      manageUrl,
      footerAddress,
      brand: resolved.config.brand,
      subscriber: { email: to, name },
      category: { id: "welcome", label: welcomeCat.label, description: welcomeCat.description },
    });
    subject = tpl.subject;
    renderedHtml = laid.html;
    renderedText = laid.text;
  } else {
    const rendered = renderSystemEmail({
      heading: `Welcome to ${wordmark}`,
      body: "Not you, or changed your mind? Unsubscribe with one click below. Otherwise, you are all set.",
      actionLabel: "Unsubscribe with one click",
      actionUrl: unsubUrl,
      footnote: `Manage preferences: ${manageUrl}`,
      footerAddress,
      reason: `You were just subscribed to ${wordmark}.`,
    });
    renderedHtml = rendered.html;
    renderedText = rendered.text;
  }

  try {
    await sendImmediateMessage(env, {
      projectId: resolved.project.id,
      categoryId: "welcome",
      to,
      subject,
      html: renderedHtml,
      text: renderedText,
      subscriberId,
    });
  } catch {
    // Public response must never leak delivery errors.
  }
}

async function deliverAlreadySubscribed(
  env: Env,
  url: URL,
  resolved: ResolvedProject,
  subscriber: SubscriberRow,
  /** Set when an app signed this address up: clicking it tells the app that the address is theirs. */
  confirmUrl: string | null,
): Promise<boolean> {
  const wordmark = resolved.config.brand.wordmark || "Bydel";
  const footerAddress = resolved.config.brand.footer_address || (await mailConfig(env)).footerAddress;
  const { manageUrl } = await buildSubscriberEmailLinks(env, resolved.project.id, subscriber.id, {
    url,
    resolved,
  });
  const rendered = renderSystemEmail({
    heading: "You're already subscribed",
    ...(confirmUrl
      ? {
          body: `This address is already on the ${wordmark} list. If you just signed up in an app, confirm it was you. ${APP_SIGNUP_NOTE} If it was not you, ignore this email and nothing changes.`,
          actionLabel: "Yes, it was me",
          actionUrl: confirmUrl,
          footnote: `This link works for 7 days. To change what you get or unsubscribe: ${manageUrl}`,
        }
      : {
          body: `This address is already on the ${wordmark} list. You can change what you get at any time.`,
          actionLabel: "Manage preferences",
          actionUrl: manageUrl,
          footnote: "You can unsubscribe from the preferences page at any time.",
        }),
    footerAddress,
    reason: `This address is on the ${wordmark} newsletter list.`,
  });
  try {
    const result = await sendImmediateMessage(env, {
      projectId: resolved.project.id,
      categoryId: "already_subscribed",
      to: subscriber.email,
      subject: `You're already subscribed to ${wordmark}`,
      html: rendered.html,
      text: rendered.text,
      subscriberId: subscriber.id,
    });
    return result.ok;
  } catch {
    // Public response must never leak delivery errors.
    return false;
  }
}

// ---------------------------------------------------------------------------
// POST /{p}/v1/subscribe
// ---------------------------------------------------------------------------

function inferConsentSource(rawSource: string, platform: string | null, installId: string | null): ConsentSource {
  if (rawSource === "app" || rawSource === "website" || rawSource === "hosted_page" || rawSource === "api") {
    return rawSource;
  }
  if (platform === "website") return "website";
  if (platform || installId) return "app";
  return "api";
}

/** Whether callers without an API key have to confirm, whatever source they name (17.4). */
function publicConfirmationRequired(resolved: ResolvedProject, instanceConfirmation: string | null | undefined): boolean {
  return (["website", "hosted_page"] as const).some((source) =>
    resolveConfirmationForSource(resolved.config, instanceConfirmation, source),
  );
}

export function resolveChannelForSubscribe(
  config: ProjectConfig,
  rawChannel: unknown,
  observed: ObservedBuildChannel,
): { ok: true; channel: string } | { ok: false } {
  const provided =
    rawChannel !== undefined && rawChannel !== null && rawChannel !== ""
      ? typeof rawChannel === "string"
        ? rawChannel.trim().toLowerCase()
        : null
      : "";

  if (provided === null) return { ok: false };

  if (config.channels.length === 0) {
    if (provided) return { ok: false };
    return { ok: true, channel: "default" };
  }

  const validIds = new Set(config.channels.map((c) => c.id));
  if (provided) {
    return validIds.has(provided) ? { ok: true, channel: provided } : { ok: false };
  }

  if (observed === "beta") {
    const betaCh = config.channels.find((c) => c.beta);
    if (betaCh) return { ok: true, channel: betaCh.id };
  }
  const defaultCh = config.channels.find((c) => c.default) ?? config.channels[0]!;
  return { ok: true, channel: defaultCh.id };
}

function validatePlatformV1(
  config: ProjectConfig,
  rawPlatform: unknown,
): { ok: true; platform: string | null } | { ok: false } {
  if (rawPlatform === undefined || rawPlatform === null || rawPlatform === "") {
    return { ok: true, platform: null };
  }
  if (typeof rawPlatform !== "string") return { ok: false };
  const p = rawPlatform.trim().toLowerCase();
  if (!p) return { ok: true, platform: null };
  if (p.length > 20 || !PLATFORM_RE.test(p)) return { ok: false };
  if (config.platforms.length > 0 && p !== "website" && !config.platforms.includes(p)) {
    return { ok: false };
  }
  return { ok: true, platform: p };
}

async function subscribeV1(
  request: Request,
  env: Env,
  url: URL,
  db: ProjectScope,
  resolved: ResolvedProject,
  corsHeaders: Record<string, string>,
  rateLimitErrorCode: "rate_limited" | "too_many_requests" = "rate_limited",
  execCtx?: ExecutionContext,
): Promise<Response> {
  const parsed = await parsePublicBody(request);
  if (parsed?.tooLarge) {
    return json({ ok: false, error: "payload_too_large" }, 413, corsHeaders);
  }
  const noJsForm = parsed ? isNoJsFormRequest(request, parsed.isForm) : false;

  const respondNoJs = async (
    outcome:
      | { ok: true; next: "check_email" | "done" }
      | { ok: false; error: string; status: number; formUrl?: string },
  ): Promise<Response> => {
    const redirectTo = str(parsed?.body?.redirect_to, 1000);
    const referer = request.headers.get("referer") ?? "";
    const target =
      safeRedirectTarget(redirectTo, url, resolved.config, true) ??
      safeRedirectTarget(referer, url, resolved.config, false);
    const param = outcome.ok ? outcome.next : outcome.error;
    if (target) {
      return redirect(`${target}?bydel=${encodeURIComponent(param)}`, 303);
    }
    if (outcome.ok) {
      // Post/Redirect/Get: a successful no-JS POST always ends on the project's own hosted result page,
      // so reloading it never submits the form again. The location depends only on the outcome
      // (check_email or done), which is the same for new and existing addresses.
      return redirect(`${url.origin}${resolved.basePath}/subscribe?bydel=${encodeURIComponent(outcome.next)}`, 303);
    }

    const ctx = await loadPageContext(env, url, db, resolved);

    return pageResponse(
      simplePage({
        origin: ctx.origin,
        brand: ctx.brand,
        title: "Subscription error",
        heading: "Could not subscribe",
        body: lookupSubscribeErrorMessage(outcome.error) ?? "Check your details and try again.",
        actionLabel: "Back to signup form",
        actionHref: outcome.formUrl ?? `${resolved.basePath}/subscribe`,
      }),
      outcome.status,
    );
  };

  const failSubscribe = async (
    code: string,
    status: number,
    extra: Json = {},
    extraHeaders: Record<string, string> = {},
    platform: string | null = null,
    version: string | null = null,
  ): Promise<Response> => {
    await db.recordPublicRequest({ endpoint: "subscribe", platform, version, result: code });
    if (noJsForm) {
      const formUrl = typeof extra.challenge_url === "string" ? extra.challenge_url : undefined;
      return respondNoJs({ ok: false, error: code, status, ...(formUrl ? { formUrl } : {}) });
    }
    const message = lookupSubscribeErrorMessage(code) ?? "Check your details and try again.";
    return json({ ok: false, error: code, message, ...extra }, status, { ...corsHeaders, ...extraHeaders });
  };

  // Pre-validation rate-limit guard (security audit #8): enforce instance-wide global:public
  // and a per-IP pre-validation bucket before isSignupOpen, field validation, or any D1
  // public_request_log writes so invalid-body floods cannot amplify D1 writes.
  const preGlobalRl = await checkGlobalPublicRateLimit(env, request);
  if (!preGlobalRl.allowed) {
    if (noJsForm) return respondNoJs({ ok: false, error: rateLimitErrorCode, status: 429 });
    const message = lookupSubscribeErrorMessage(rateLimitErrorCode) ?? "Too many requests. Please try again later.";
    return json(
      { ok: false, error: rateLimitErrorCode, message, retry_after: preGlobalRl.retryAfter },
      429,
      { ...corsHeaders, "retry-after": String(preGlobalRl.retryAfter) },
    );
  }
  // Round-4 R4-L2: the pre-validation tier is always the no-token limit. An unverified
  // turnstile_token must not raise it; a request whose token verifies gets its hit back below.
  const preRlCfg = resolved.config.rate_limits;
  const preWindow = preRlCfg?.window_seconds ?? DEFAULT_RATE_LIMIT_TIERS.windowSeconds;
  const preIpLimit = preRlCfg?.subscribe_per_ip ?? DEFAULT_RATE_LIMIT_TIERS.subscribe.noTokenPerIpProject;
  const preNowMs = Date.now();
  let preIpRl = await checkRateLimit(
    env,
    request,
    `${db.projectId}:subscribe:pre`,
    preIpLimit,
    preWindow,
    preNowMs,
  );
  const hasRawTurnstileToken = Boolean(
    parsed?.body &&
      (str(parsed.body.turnstile_token, 2048) || str(parsed.body["cf-turnstile-response"], 2048)),
  );
  if (preIpRl.allowed && hasRawTurnstileToken) {
    // Read-only: a token request whose verify budget is spent would be refused after Turnstile
    // anyway, so refuse it before it spends the project-wide budget. It can only lower a limit.
    preIpRl = await checkRateLimitStatus(
      env,
      request,
      `${db.projectId}:turnstile_verify`,
      preRlCfg?.subscribe_with_token_per_ip ?? DEFAULT_RATE_LIMIT_TIERS.subscribe.withTokenPerIpProject,
      preWindow,
      preNowMs,
    );
  }
  if (!preIpRl.allowed) {
    if (noJsForm) return respondNoJs({ ok: false, error: rateLimitErrorCode, status: 429 });
    const message = lookupSubscribeErrorMessage(rateLimitErrorCode) ?? "Too many requests. Please try again later.";
    return json(
      { ok: false, error: rateLimitErrorCode, message, retry_after: preIpRl.retryAfter },
      429,
      { ...corsHeaders, "retry-after": String(preIpRl.retryAfter) },
    );
  }

  // Cheap checks run BEFORE any outbound Turnstile verification so invalid, closed,
  // honeypot, too-fast, or rate-limited requests never call siteverify or consume tokens.
  if (!(await isSignupOpen(env, resolved))) {
    return failSubscribe("signup_closed", 403);
  }

  if (!parsed) {
    return failSubscribe("invalid_body", 400);
  }
  const body = parsed.body;

  // Validate platform early for logging
  const platCheck = validatePlatformV1(resolved.config, body.platform);
  if (!platCheck.ok) {
    return failSubscribe("invalid_platform", 400);
  }
  const platform = platCheck.platform;
  const version = str(body.version, LIMITS.version) || null;

  // Validate email (reject CR/LF as well)
  if (typeof body.email === "string" && /[\r\n]/.test(body.email)) {
    return failSubscribe("invalid_email", 400, {}, {}, platform, version);
  }
  const email = normalizeEmail(body.email);
  if (!email) {
    return failSubscribe("invalid_email", 400, {}, {}, platform, version);
  }

  // Validate install_id if provided
  let installId: string | null = null;
  if (body.install_id !== undefined && body.install_id !== null && body.install_id !== "") {
    installId = validInstallId(body.install_id);
    if (!installId) {
      return failSubscribe("invalid_install_id", 400, {}, {}, platform, version);
    }
  }

  const rawSource = str(body.source, 20).toLowerCase();
  const reqOrigin = request.headers.get("origin")?.trim() || "";
  let consentSource = inferConsentSource(rawSource, platform, installId);
  if (noJsForm || reqOrigin) {
    // Browser requests (Origin header or HTML form submission) cannot downgrade
    // confirmation or suspicious-signup checks by claiming source "app" or "api".
    if (consentSource === "app" || consentSource === "api") {
      consentSource = reqOrigin && reqOrigin === url.origin ? "hosted_page" : "website";
    }
  }
  const storedSource = rawSource || platform || consentSource;
  const observed = observedBuild(body.build_channel, version ?? "");
  const signupBuild: BuildChannel = consentSource === "website" ? "website" : observed;

  // Validate channel against project config
  const chCheck = resolveChannelForSubscribe(resolved.config, body.channel, observed);
  if (!chCheck.ok) {
    return failSubscribe("invalid_channel", 400, {}, {}, platform, version);
  }
  const channel = chCheck.channel;

  // Validate topics against project's enabled `topic` categories
  const categories = await db.listCategories();
  const enabledTopicIds = new Set(
    categories.filter((c) => c.type === "topic" && c.enabled === 1).map((c) => c.id),
  );
  let optedOutTopics: string[] | null = null;
  if (body.topics !== undefined && body.topics !== null) {
    if (!Array.isArray(body.topics)) {
      return failSubscribe("invalid_topics", 400, {}, {}, platform, version);
    }
    const chosen = new Set<string>();
    for (const item of body.topics) {
      if (typeof item !== "string" || !enabledTopicIds.has(item)) {
        return failSubscribe("invalid_topics", 400, {}, {}, platform, version);
      }
      chosen.add(item);
    }
    optedOutTopics = [...enabledTopicIds].filter((id) => !chosen.has(id));
  }

  if (
    body.name !== undefined &&
    body.name !== null &&
    (typeof body.name !== "string" || /[\r\n]/.test(body.name))
  ) {
    return failSubscribe("invalid_name", 400, {}, {}, platform, version);
  }
  const name = normalizeName(body.name);
  const instanceDefaults = await getInstanceDefaults(env);

  // Disposable-domain check (17.3, S3)
  if (await isBlockedDisposableEmail(env, email, resolved.config, instanceDefaults)) {
    return failSubscribe("disposable_email", 400, {}, {}, platform, version);
  }

  let baseConfirmRequired = resolveConfirmationForSource(
    resolved.config,
    instanceDefaults.confirmation,
    consentSource,
  );
  // Security audit #6: `source` is only what the caller says. Without an API key nobody can choose a
  // source to get around confirmation, so it is needed when the website or the hosted page has it on
  // (design 17.4). Trusted server/app callers that hold a project API key with the `subscribers`
  // permission may still use single opt-in when configured for their source.
  if (!baseConfirmRequired && publicConfirmationRequired(resolved, instanceDefaults.confirmation)) {
    const apiKeyAuth = await authenticateSendApiKey(env, resolved.project.id, request);
    if (!apiKeyAuth.ok || !keyHasPermission(apiKeyAuth.keyRow, "subscribers")) {
      baseConfirmRequired = true;
    }
  }

  // Every success carries the same fields for the same request, whatever the address is (16.8).
  const prepared = installId
    ? await prepareInstallSignup(env, db, installId, email, str(body.signup_token, TOKEN_MAX))
    : null;
  const signup = prepared?.signup ?? null;
  const succeed = async (next: "check_email" | "done", result: string = next): Promise<Response> => {
    await db.recordPublicRequest({ endpoint: "subscribe", platform, version, result });
    if (noJsForm) return respondNoJs({ ok: true, next });
    return json({ ok: true, next, ...(prepared ? { signup_token: prepared.token } : {}) }, 200, corsHeaders);
  };

  // Honeypot: fake success without DB write, Turnstile verify, or mail (17.3, S2)
  if (typeof body.hp === "string" && body.hp.trim().length > 0) {
    return succeed(baseConfirmRequired ? "check_email" : "done", "honeypot");
  }

  // Timing check: fake success when the form was submitted faster than min_submit_ms (17.3, S2).
  // Only a measured time may do that; a comparison with the visitor's clock leads to a bot check below.
  const timing = readSignupTiming(body, resolved.config);
  if (timing === "too_fast") {
    return succeed(baseConfirmRequired ? "check_email" : "done", "timing_rejected");
  }

  // Security audit #11: enforce the verification-independent project-overall tier BEFORE
  // verifyTurnstileToken so a rejected request never burns a legitimate user's single-use token.
  const overallRl = await checkSubscribeProjectOverallRateLimit(env, db.projectId, {
    config: resolved.config,
  });
  if (!overallRl.allowed) {
    return failSubscribe(
      rateLimitErrorCode,
      429,
      { retry_after: overallRl.retryAfter },
      { "retry-after": String(overallRl.retryAfter) },
      platform,
      version,
    );
  }

  const turnstileToken =
    str(body.turnstile_token, 2048) || str(body["cf-turnstile-response"], 2048);
  let turnstileVerified = false;
  if (turnstileToken) {
    // Cap outbound Turnstile siteverify calls per IP before hitting Cloudflare's API.
    const rlCfg = resolved.config.rate_limits;
    const verifyLimit =
      rlCfg?.subscribe_with_token_per_ip ?? DEFAULT_RATE_LIMIT_TIERS.subscribe.withTokenPerIpProject;
    const verifyWindow = rlCfg?.window_seconds ?? DEFAULT_RATE_LIMIT_TIERS.windowSeconds;
    const verifyRl = await checkRateLimit(
      env,
      request,
      `${db.projectId}:turnstile_verify`,
      verifyLimit,
      verifyWindow,
    );
    if (!verifyRl.allowed) {
      return failSubscribe(
        rateLimitErrorCode,
        429,
        { retry_after: verifyRl.retryAfter },
        { "retry-after": String(verifyRl.retryAfter) },
        platform,
        version,
      );
    }
    const projectHosts = await db.listHosts();
    const allowedHostnames = resolveAllowedTurnstileHostnames(resolved, url, projectHosts);
    const verification = await verifyTurnstileToken(
      env,
      db.projectId,
      turnstileToken,
      allowedHostnames,
      clientIp(request, env),
    );
    turnstileVerified = verification.ok;
    if (turnstileVerified) {
      await refundRateLimitHit(env, request, `${db.projectId}:subscribe:pre`, preWindow, preNowMs);
    }
  }

  const rl = await checkSubscribeRateLimit(env, request, db.projectId, {
    hasTurnstileToken: turnstileVerified,
    config: resolved.config,
    skipGlobalIp: true,
    skipProjectOverall: true,
  });
  if (!rl.allowed) {
    return failSubscribe(
      rateLimitErrorCode,
      429,
      { retry_after: rl.retryAfter },
      { "retry-after": String(rl.retryAfter) },
      platform,
      version,
    );
  }

  // Automatic & manual attack mode (17.3, 17.4, S3)
  const attackStatus = await recordSignupAndEvaluateAttackMode(env, db.projectId, resolved.config);
  const confirmRequired =
    baseConfirmRequired || (attackStatus.active && resolved.config.confirmation.attack_fallback);

  // Turnstile enforcement (17.3, 17.4, S2):
  // - mode "always" or active attack mode -> verified token required
  // - mode "suspicious" -> verified token required when risk check flags the request or a bad token was supplied
  // - any mode, form timing looks too fast but may be a wrong clock -> verified token, or the hosted
  //   page, which times the form with our own clock
  const turnstileMode = resolved.config.turnstile?.mode ?? "off";
  const suspicious =
    turnstileMode === "suspicious" &&
    isSuspiciousSignup({
      consentSource,
      timing,
      ipProjectCount: rl.ipProjectCount,
      ipProjectLimit: rl.ipProjectLimit,
      attackStatus,
      config: resolved.config,
    });
  const badTokenInSuspicious = turnstileMode === "suspicious" && Boolean(turnstileToken) && !turnstileVerified;
  const turnstileRequired =
    turnstileMode === "always" ||
    attackStatus.active ||
    suspicious ||
    badTokenInSuspicious ||
    timing === "unclear";
  if (turnstileRequired && !turnstileVerified) {
    const params = new URLSearchParams({ email, from: consentSource });
    if (installId) params.set("install_id", installId);
    if (typeof body.channel === "string" && body.channel.trim()) params.set("channel", channel);
    if (name) params.set("name", name);
    const challengeUrl = `${url.origin}${resolved.basePath}/subscribe?${params.toString()}`;
    return failSubscribe("challenge_required", 403, { challenge_url: challengeUrl }, {}, platform, version);
  }

  const at = now();
  const resolvedTexts = resolvePageTexts(
    await db.listPageTexts(),
    resolved.config.brand.wordmark,
    hasReleaseCategories(categories),
  );
  const signupRequest: SignupRequest = {
    email,
    name,
    channel,
    signupBuild,
    observed,
    platform,
    version,
    storedSource,
    consentSource,
    consentTextVersion: await computeConsentTextVersion(resolvedTexts, resolved.config.brand),
    optedOutTopics,
    signup,
    at,
  };

  // Double opt-in: the reply is settled before the address is looked up.
  if (confirmRequired) {
    if (signup) {
      await db.startInstallSignup({
        installId: signup.installId,
        signupId: signup.signupId,
        next: "check_email",
        channel,
        subscriberId: signup.ownSubscriberId,
        proven: signup.ownSubscriberId !== null,
        at,
      });
    }
    const response = await succeed("check_email");
    await afterReply(env, execCtx, db, "subscribe", () => signUpWithConfirmation(env, url, db, resolved, signupRequest));
    return response;
  }

  return succeed(await signUpDirectly(env, url, db, resolved, signupRequest, execCtx));
}

interface SignupRequest {
  email: string;
  name: string | null;
  channel: string;
  signupBuild: BuildChannel;
  observed: ObservedBuildChannel;
  platform: string | null;
  version: string | null;
  storedSource: string;
  consentSource: ConsentSource;
  consentTextVersion: string | null;
  optedOutTopics: string[] | null;
  signup: InstallSignup | null;
  at: string;
}

/** Double opt-in. Returns nothing: the caller has already answered `check_email`, whatever happens here. */
async function signUpWithConfirmation(
  env: Env,
  url: URL,
  db: ProjectScope,
  resolved: ResolvedProject,
  req: SignupRequest,
): Promise<void> {
  if (req.signup) {
    // Withdrawn before we got here: nothing may go out for it.
    const current = await db.installSignup(req.signup.installId);
    if (current?.signup_id === req.signup.signupId && current.withdrawn_at) return;
  }
  // Global suppression check (rule 11.4.7).
  if (await isSuppressed(env, req.email)) return;
  const existing = await db.subscriberByEmail(req.email);
  await keepDeclinedTopics(db, existing, req);
  if (existing?.status === "pending") {
    return refreshPending(env, url, db, resolved, existing, req.at, undefined, req.signup);
  }
  if (existing?.status === "subscribed") {
    return refreshSubscribed(env, url, db, resolved, existing, req.at, req.signup);
  }
  if (existing?.status === "unsubscribed" || existing?.status === "complained") {
    return restartSubscription(
      env,
      url,
      db,
      resolved,
      existing,
      req.at,
      req.consentSource,
      req.consentTextVersion,
      undefined,
      req.signup,
    );
  }
  if (existing) return; // bounced: silent accept, no mail

  const subscriberId = uuid();
  const confirmation = await issueConfirmation(env, resolved.project.id, subscriberId);
  await createSignupSubscriber(db, subscriberId, req, {
    status: "pending",
    confirmHash: confirmation.hash,
    confirmExpiresAt: confirmation.expiresAt,
    confirmSignupId: req.signup?.signupId ?? null,
    consentMethod: "double_opt_in",
    consentAt: null,
  });
  if (!(await attachSignup(db, req.signup, subscriberId, confirmation.hash))) return;
  const ready = await canSendImmediateCategory(env, resolved.project.id, "confirm");
  if (!ready.ok) {
    await recordConfirmDeliveryFailure(env, db, resolved.project.id, ready.error || ready.code);
    return;
  }
  const throttle = await checkConfirmationThrottle(env, resolved.project.id, req.email);
  if (!throttle.allowed) return;
  await onMailAllowance(env, throttle.token, () =>
    deliverConfirmation(env, url, resolved, req.email, confirmation.token, subscriberId, Boolean(req.signup)),
  );
}

/** Whoever still has to confirm gets no mail about a topic that a sign-up for them declined. */
async function keepDeclinedTopics(db: ProjectScope, existing: SubscriberRow | null, req: SignupRequest): Promise<void> {
  if (!existing || !req.optedOutTopics) return;
  if (existing.status === "subscribed" || existing.status === "bounced") return;
  await db.addOptedOutTopics(existing.id, req.optedOutTopics, req.at);
}

/**
 * Tie an app's sign-up to the link it caused. False when the sign-up was withdrawn in the meantime and
 * nobody else relies on the link, which is then off and must not be mailed. A sign-up without an install has nothing to tie.
 */
async function attachSignup(
  db: ProjectScope,
  signup: InstallSignup | null | undefined,
  subscriberId: string,
  confirmHash: string,
): Promise<boolean> {
  return signup ? db.attachInstallSignup(signup.signupId, { subscriberId, confirmHash }) : true;
}

/**
 * Single opt-in (11.5). Whoever unsubscribed, complained or is still pending has to confirm by email
 * (rule 11.4.7), and is told so: the accepted trade-off of turning confirmation off (17.2). Within
 * each answer, the install learns nothing more.
 */
async function signUpDirectly(
  env: Env,
  url: URL,
  db: ProjectScope,
  resolved: ResolvedProject,
  req: SignupRequest,
  execCtx?: ExecutionContext,
): Promise<"check_email" | "done"> {
  const { signup, at } = req;
  const startSignup = async (
    next: "check_email" | "done",
    subscriberId: string | null,
    proven: boolean,
  ): Promise<void> => {
    if (!signup) return;
    const { installId, signupId } = signup;
    await db.startInstallSignup({ installId, signupId, next, channel: req.channel, subscriberId, proven, at });
  };

  const suppressed = await isSuppressed(env, req.email);
  const existing = suppressed ? null : await db.subscriberByEmail(req.email);
  if (suppressed || existing?.status === "bounced") {
    await startSignup("done", null, false);
    return "done"; // silent accept, no mail
  }
  if (existing?.status === "subscribed") {
    // Nothing changes, no email. The install may follow the subscription but did not start it.
    await startSignup("done", existing.id, signup?.ownSubscriberId === existing.id);
    return "done";
  }
  if (existing) {
    await startSignup("check_email", null, false);
    await keepDeclinedTopics(db, existing, req);
    if (existing.status === "pending") {
      // Never auto-promote a pending row on single opt-in: preserves rule 11.4.7 (prevents a two-step
      // bypass after restartSubscription) and 11.5 ("turning confirmation off does not subscribe
      // pending rows; they still need their click, or expire").
      await refreshPending(env, url, db, resolved, existing, at, execCtx, signup);
    } else {
      await restartSubscription(
        env,
        url,
        db,
        resolved,
        existing,
        at,
        req.consentSource,
        req.consentTextVersion,
        execCtx,
        signup,
      );
    }
    return "check_email";
  }

  const subscriberId = uuid();
  await createSignupSubscriber(db, subscriberId, req, {
    status: "subscribed",
    confirmHash: null,
    confirmExpiresAt: null,
    confirmedAt: at,
    consentMethod: "single_opt_in",
    consentAt: at,
  });
  await startSignup("done", subscriberId, true);
  if (signup) {
    await db.linkInstall(signup.installId, subscriberId, req.platform, req.version, req.observed, at);
  }
  await runMailTask(env, execCtx, () =>
    deliverWelcomeIfEnabled(env, url, resolved, req.email, subscriberId, req.name),
  );
  await onSubscriberConfirmed(env, resolved.project.id, subscriberId, at);
  return "done";
}

async function createSignupSubscriber(
  db: ProjectScope,
  id: string,
  req: SignupRequest,
  consent: Pick<
    Parameters<ProjectScope["createSubscriber"]>[0],
    | "status"
    | "confirmHash"
    | "confirmExpiresAt"
    | "confirmSignupId"
    | "confirmedAt"
    | "consentMethod"
    | "consentAt"
  >,
): Promise<void> {
  await db.createSubscriber({
    id,
    email: req.email,
    name: req.name,
    channel: req.channel,
    signupBuildChannel: req.signupBuild,
    source: req.storedSource,
    signupVersion: req.version,
    consentSource: req.consentSource,
    consentTextVersion: req.consentTextVersion,
    optedOutTopics: req.optedOutTopics,
    at: req.at,
    ...consent,
  });
  if (req.platform) await db.touchPlatform(id, req.platform, req.version, req.observed, req.at);
  if (req.signup) {
    await db.recordInstallEvent({
      installId: req.signup.installId,
      event: "subscribed",
      platform: req.platform,
      version: req.version,
      buildChannel: req.observed,
      at: req.at,
    });
  }
}

export async function refreshPending(
  env: Env,
  url: URL,
  db: ProjectScope,
  resolved: ResolvedProject,
  subscriber: SubscriberRow,
  at: string,
  execCtx?: ExecutionContext,
  signup?: InstallSignup | null,
): Promise<void> {
  const signupId = signup?.signupId ?? null;
  await db.claimConfirmation(subscriber.id, signupId, signup?.previous?.signup_id ?? null, now());

  const ready = await canSendImmediateCategory(env, resolved.project.id, "confirm");
  if (!ready.ok) {
    await recordConfirmDeliveryFailure(env, db, resolved.project.id, ready.error || ready.code);
  }
  const throttle = ready.ok ? await checkConfirmationThrottle(env, resolved.project.id, subscriber.email) : null;
  if (!throttle?.allowed) {
    // No new email, so this sign-up depends on the one already sent. If that sign-up was withdrawn,
    // its link has to work again: otherwise signing up and withdrawing every day would keep the
    // address's owner from ever getting a working link.
    await db.relyOnConfirmation(subscriber.id, signupId, at);
    // Only the install whose sign-up caused that email goes on waiting for its click. For anybody else
    // the click says nothing about their app.
    const held = heldConfirmation(signup, subscriber.id);
    if (held) await attachSignup(db, signup, subscriber.id, held);
    return;
  }

  await mailFreshConfirmation(env, url, db, resolved, subscriber, throttle.token, execCtx, signup, (confirmation) =>
    db.updatePendingConfirmation(subscriber.id, null, confirmation.hash, confirmation.expiresAt, at, false, signupId),
  );
}

/** Issue a new link, store it with `save`, and mail it on an allowance that was just taken. */
async function mailFreshConfirmation(
  env: Env,
  url: URL,
  db: ProjectScope,
  resolved: ResolvedProject,
  subscriber: SubscriberRow,
  allowance: ConfirmationThrottleToken | undefined,
  execCtx: ExecutionContext | undefined,
  signup: InstallSignup | null | undefined,
  save: (confirmation: IssuedConfirmation) => Promise<void>,
): Promise<void> {
  let token = "";
  const ready = await onMailAllowance(env, allowance, async () => {
    const confirmation = await issueConfirmation(env, resolved.project.id, subscriber.id);
    token = confirmation.token;
    await save(confirmation);
    return attachSignup(db, signup, subscriber.id, confirmation.hash);
  }, releaseUnusedConfirmationThrottle);
  if (!ready) return;
  await runMailTask(env, execCtx, () =>
    onMailAllowance(env, allowance, () =>
      deliverConfirmation(env, url, resolved, subscriber.email, token, subscriber.id, Boolean(signup)),
    ),
  );
}

async function refreshSubscribed(
  env: Env,
  url: URL,
  db: ProjectScope,
  resolved: ResolvedProject,
  subscriber: SubscriberRow,
  at: string,
  signup: InstallSignup | null,
): Promise<void> {
  // Only the person's own app counts as a sign of life; anybody can type an address.
  if (signup?.ownSubscriberId === subscriber.id) await db.refreshSubscribedSubscriber(subscriber.id, null, at);
  // The app that signed up is told `pending`, as for a new address. Its email carries a link that ends
  // the wait the same way. An install already known to be this person's needs none.
  const waiting = signup && !signup.ownSubscriberId ? signup : null;
  const attach = (confirmHash: string): Promise<boolean> => attachSignup(db, waiting, subscriber.id, confirmHash);
  const outcome = await mailAlreadySubscribed(env, url, resolved, subscriber, waiting ? attach : null);
  const held = heldConfirmation(waiting, subscriber.id);
  if (outcome === "not_allowed" && held) await attach(held);
}

/**
 * "You're already subscribed", with the person's own preferences link. At most one a day (17.2). With
 * `attach`, also a confirmation link, whose hash is passed to it before the email goes out; when it
 * returns false, none does.
 */
async function mailAlreadySubscribed(
  env: Env,
  url: URL,
  resolved: ResolvedProject,
  subscriber: SubscriberRow,
  attach: ((confirmHash: string) => Promise<boolean>) | null,
): Promise<"done" | "not_allowed"> {
  const ready = await canSendImmediateCategory(env, resolved.project.id, "already_subscribed");
  if (!ready.ok) return "not_allowed";
  const throttle = await checkConfirmationThrottle(env, resolved.project.id, subscriber.email);
  if (!throttle.allowed) return "not_allowed";
  let confirmUrl: string | null = null;
  const prepare = async (): Promise<boolean> => {
    if (!attach) return true;
    const confirmation = await issueConfirmation(env, resolved.project.id, subscriber.id);
    confirmUrl = await buildConfirmEmailUrl(env, resolved.project.id, confirmation.token, { url, resolved });
    return attach(confirmation.hash);
  };
  if (await onMailAllowance(env, throttle.token, prepare, releaseUnusedConfirmationThrottle)) {
    await onMailAllowance(env, throttle.token, () =>
      deliverAlreadySubscribed(env, url, resolved, subscriber, confirmUrl),
    );
  }
  return "done";
}

export async function restartSubscription(
  env: Env,
  url: URL,
  db: ProjectScope,
  resolved: ResolvedProject,
  subscriber: SubscriberRow,
  at: string,
  consentSource?: string,
  consentTextVersion?: string | null,
  execCtx?: ExecutionContext,
  signup?: InstallSignup | null,
): Promise<void> {
  const ready = await canSendImmediateCategory(env, resolved.project.id, "confirm");
  if (!ready.ok) {
    await recordConfirmDeliveryFailure(env, db, resolved.project.id, ready.error || ready.code);
    return;
  }
  const signupId = signup?.signupId ?? null;
  await db.claimConfirmation(subscriber.id, signupId, null, now());
  const throttle = await checkConfirmationThrottle(env, resolved.project.id, subscriber.email);
  if (!throttle.allowed) {
    // Another sign-up may be restarting this subscription right now; its link is then ours, too.
    await db.relyOnConfirmation(subscriber.id, signupId, at);
    return;
  }

  await mailFreshConfirmation(env, url, db, resolved, subscriber, throttle.token, execCtx, signup, (confirmation) =>
    db.restartSubscriber(subscriber.id, null, confirmation.hash, confirmation.expiresAt, at, {
      consentSource,
      consentTextVersion,
      signupId,
    }),
  );
}

// ---------------------------------------------------------------------------
// POST /{p}/v1/events
// ---------------------------------------------------------------------------

async function recordEventV1(
  request: Request,
  env: Env,
  db: ProjectScope,
  resolved: ResolvedProject,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const rl = await checkPublicRateLimit(
    env,
    request,
    db.projectId,
    "events",
    DEFAULT_RATE_LIMIT_TIERS.events.perIpProject,
    DEFAULT_RATE_LIMIT_TIERS.windowSeconds,
    DEFAULT_RATE_LIMIT_TIERS.globalPerIpLimit,
    DEFAULT_RATE_LIMIT_TIERS.globalWindowSeconds,
    DEFAULT_RATE_LIMIT_TIERS.events.perProjectOverall,
  );
  if (!rl.allowed) {
    await db.recordPublicRequest({ endpoint: "events", result: "rate_limited" });
    return rateLimitedResponse(rl.retryAfter, corsHeaders);
  }

  const parsed = await parsePublicBody(request);
  if (parsed?.tooLarge) {
    await db.recordPublicRequest({ endpoint: "events", result: "payload_too_large" });
    return json({ ok: false, error: "payload_too_large" }, 413, corsHeaders);
  }
  if (!parsed) {
    await db.recordPublicRequest({ endpoint: "events", result: "invalid_body" });
    return json({ ok: false, error: "invalid_body" }, 400, corsHeaders);
  }
  const body = parsed.body;

  const installId = validInstallId(body.install_id);
  if (!installId) {
    await db.recordPublicRequest({ endpoint: "events", result: "invalid_install_id" });
    return json({ ok: false, error: "invalid_install_id" }, 400, corsHeaders);
  }

  const wireEvent = str(body.event, 40);
  const dbEvent = lookupEventWireToDb(wireEvent);
  if (!dbEvent) {
    await db.recordPublicRequest({ endpoint: "events", result: "invalid_event" });
    return json({ ok: false, error: "invalid_event" }, 400, corsHeaders);
  }

  const platCheck = validatePlatformV1(resolved.config, body.platform);
  if (!platCheck.ok) {
    await db.recordPublicRequest({ endpoint: "events", result: "invalid_platform" });
    return json({ ok: false, error: "invalid_platform" }, 400, corsHeaders);
  }
  const platform = platCheck.platform;
  const version = str(body.version, LIMITS.version) || null;
  const occurredRaw = str(body.occurred_at, 40);
  const occurredAt =
    occurredRaw && Number.isFinite(Date.parse(occurredRaw)) ? new Date(occurredRaw).toISOString() : now();

  await db.recordInstallEvent({
    installId,
    event: dbEvent,
    platform,
    version,
    buildChannel: optionalObservedBuild(body.build_channel, version ?? ""),
    at: occurredAt,
  });

  await db.recordPublicRequest({ endpoint: "events", platform, version, result: "ok" });
  return json({ ok: true }, 200, corsHeaders);
}

// ---------------------------------------------------------------------------
// POST /{p}/v1/status
// ---------------------------------------------------------------------------

async function statusV1(
  request: Request,
  env: Env,
  db: ProjectScope,
  resolved: ResolvedProject,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const rl = await checkPublicRateLimit(
    env,
    request,
    db.projectId,
    "status",
    DEFAULT_RATE_LIMIT_TIERS.status.perIpProject,
    DEFAULT_RATE_LIMIT_TIERS.windowSeconds,
    DEFAULT_RATE_LIMIT_TIERS.globalPerIpLimit,
    DEFAULT_RATE_LIMIT_TIERS.globalWindowSeconds,
    DEFAULT_RATE_LIMIT_TIERS.status.perProjectOverall,
  );
  if (!rl.allowed) {
    await db.recordPublicRequest({ endpoint: "status", result: "rate_limited" });
    return rateLimitedResponse(rl.retryAfter, corsHeaders);
  }

  const parsed = await parsePublicBody(request);
  if (parsed?.tooLarge) {
    await db.recordPublicRequest({ endpoint: "status", result: "payload_too_large" });
    return json({ ok: false, error: "payload_too_large" }, 413, corsHeaders);
  }
  if (!parsed) {
    await db.recordPublicRequest({ endpoint: "status", result: "invalid_body" });
    return json({ ok: false, error: "invalid_body" }, 400, corsHeaders);
  }
  const body = parsed.body;

  const installId = validInstallId(body.install_id);
  if (!installId) {
    await db.recordPublicRequest({ endpoint: "status", result: "invalid_install_id" });
    return json({ ok: false, error: "invalid_install_id" }, 400, corsHeaders);
  }

  const platCheck = validatePlatformV1(resolved.config, body.platform);
  const platform = platCheck.ok ? platCheck.platform : null;
  const version = str(body.version, LIMITS.version) || null;
  const buildChannel = optionalObservedBuild(body.build_channel, version ?? "");

  const [{ state, channel, subscriber }, categories] = await Promise.all([
    installState(db, installId),
    db.listCategories(),
  ]);

  if (subscriber) {
    const at = now();
    if (platform) {
      const seen = await db.touchSeenPlatform(subscriber.id, platform, version, buildChannel, at);
      if (seen.inserted) {
        await onSubscriberPlatformSeen(env, db.projectId, subscriber.id, platform, true, at);
      }
    }
    await db.touchSubscriberLastSeen(subscriber.id, at);
  }

  await db.recordPublicRequest({ endpoint: "status", platform, version, result: state });
  return json(
    {
      ok: true,
      state,
      channel,
      prompt_policy: formatPromptPolicyForApi(resolved.config),
      channels: formatChannelsForApi(resolved.config),
      topics: formatTopicsForApi(categories),
    },
    200,
    corsHeaders,
  );
}

// ---------------------------------------------------------------------------
// POST /{p}/v1/unsubscribe
// ---------------------------------------------------------------------------

/**
 * Undo the sign-up a `signup_token` stands for: unsubscribe it once confirmed, withdraw it before.
 * Every valid token gets the same reply, whatever its sign-up came to; a token that was not signed
 * for this project is refused, which says nothing about any address.
 */
async function unsubscribeV1(
  request: Request,
  env: Env,
  url: URL,
  db: ProjectScope,
  resolved: ResolvedProject,
  corsHeaders: Record<string, string>,
  execCtx?: ExecutionContext,
): Promise<Response> {
  const refuse = async (error: string, status: number): Promise<Response> => {
    await db.recordPublicRequest({ endpoint: "unsubscribe", result: error });
    return json({ ok: false, error }, status, corsHeaders);
  };
  const rl = await checkPublicRateLimit(
    env,
    request,
    db.projectId,
    "unsubscribe",
    DEFAULT_RATE_LIMIT_TIERS.unsubscribe.perIpProject,
    DEFAULT_RATE_LIMIT_TIERS.windowSeconds,
    DEFAULT_RATE_LIMIT_TIERS.globalPerIpLimit,
    DEFAULT_RATE_LIMIT_TIERS.globalWindowSeconds,
    DEFAULT_RATE_LIMIT_TIERS.unsubscribe.perProjectOverall,
  );
  if (!rl.allowed) {
    await db.recordPublicRequest({ endpoint: "unsubscribe", result: "rate_limited" });
    return rateLimitedResponse(rl.retryAfter, corsHeaders);
  }

  const parsed = await parsePublicBody(request);
  if (parsed?.tooLarge) return refuse("payload_too_large", 413);
  if (!parsed) return refuse("invalid_body", 400);
  const signupId = await parseSignupToken(env, db.projectId, str(parsed.body.signup_token, TOKEN_MAX));
  if (!signupId) return refuse("invalid_token", 400);

  const at = now();
  const ended = await db.endInstallSignup(signupId, at);
  await db.recordPublicRequest({ endpoint: "unsubscribe", result: "ok" });
  await afterReply(env, execCtx, db, "unsubscribe", async () => {
    if (ended.unsubscribedId) await onSubscriberUnsubscribed(env, db.projectId, ended.unsubscribedId, at);
    if (ended.notSubscribedByIt && resolved.project.status === "active") {
      // The install was told "done", but this subscription was there before it. Only the person can end
      // it, so they get their own link by email. A paused or archived project sends nothing.
      const subscriber = await db.subscriberById(ended.notSubscribedByIt);
      if (subscriber?.status === "subscribed") await mailAlreadySubscribed(env, url, resolved, subscriber, null);
    }
  });
  return json({ ok: true }, 200, corsHeaders);
}

// ---------------------------------------------------------------------------
// Legacy /api/newsletter/* routes (default project compatibility)
// ---------------------------------------------------------------------------

async function subscribeLegacy(
  request: Request,
  env: Env,
  url: URL,
  db: ProjectScope,
  resolved: ResolvedProject,
  ctx?: ExecutionContext,
): Promise<Response> {
  return subscribeV1(request, env, url, db, resolved, {}, "too_many_requests", ctx);
}

async function recordEventLegacy(request: Request, env: Env, db: ProjectScope): Promise<Response> {
  const rl = await checkPublicRateLimit(env, request, db.projectId, "events", 120, 600);
  if (!rl.allowed) return rateLimitedResponse(rl.retryAfter, {}, "too_many_requests");
  const parsed = await parsePublicBody(request);
  if (parsed?.tooLarge) return fail("payload_too_large", 413);
  if (!parsed) return fail("invalid_body");
  const body = parsed.body;

  const installId = validInstallId(body.install_id);
  if (!installId) return fail("invalid_install_id");

  const dbEvent = lookupEventWireToDb(str(body.event, 40));
  if (!dbEvent) return fail("invalid_event");

  const version = str(body.version, LIMITS.version);
  const p = str(body.platform, 20).toLowerCase();
  await db.recordInstallEvent({
    installId,
    event: dbEvent,
    platform: PLATFORM_RE.test(p) ? p : null,
    version: version || null,
    buildChannel: optionalObservedBuild(body.build_channel, version),
    at: now(),
  });
  return ok();
}

async function statusLegacy(request: Request, env: Env, db: ProjectScope): Promise<Response> {
  const rl = await checkPublicRateLimit(
    env,
    request,
    db.projectId,
    "status",
    DEFAULT_RATE_LIMIT_TIERS.status.perIpProject,
    DEFAULT_RATE_LIMIT_TIERS.windowSeconds,
    DEFAULT_RATE_LIMIT_TIERS.globalPerIpLimit,
    DEFAULT_RATE_LIMIT_TIERS.globalWindowSeconds,
    DEFAULT_RATE_LIMIT_TIERS.status.perProjectOverall,
  );
  if (!rl.allowed) {
    return json(
      { ok: false, error: "rate_limited", retry_after: rl.retryAfter },
      429,
      { "retry-after": String(rl.retryAfter) },
    );
  }

  const parsed = await parsePublicBody(request);
  if (parsed?.tooLarge) return fail("payload_too_large", 413);
  const body = parsed?.body ?? {};
  const installId = validInstallId(body.install_id);
  if (!installId) return ok({ state: "not_asked" });

  const { state, channel, subscriber } = await installState(db, installId);
  if (state === "not_asked") return ok({ state });

  if (subscriber) {
    const at = now();
    const p = str(body.platform, 20).toLowerCase();
    const version = str(body.version, LIMITS.version);
    const buildChannel = optionalObservedBuild(body.build_channel, version);
    if (PLATFORM_RE.test(p)) {
      const seen = await db.touchSeenPlatform(subscriber.id, p, version || null, buildChannel, at);
      if (seen.inserted) {
        await onSubscriberPlatformSeen(env, db.projectId, subscriber.id, p, true, at);
      }
    }
    await db.touchSubscriberLastSeen(subscriber.id, at);
  }
  return ok({ state, channel });
}

// ---------------------------------------------------------------------------
// Public Pages: /subscribe, /subscribe/confirm, /unsubscribe, /manage
// ---------------------------------------------------------------------------

async function subscribeGet(
  env: Env,
  url: URL,
  db: ProjectScope,
  resolved: ResolvedProject,
): Promise<Response> {
  const [categories, signupOpen, attackStatus] = await Promise.all([
    db.listCategories(),
    isSignupOpen(env, resolved),
    getProjectAttackModeStatus(env, db.projectId, resolved.config),
  ]);
  const ctx = await loadPageContext(env, url, db, resolved, categories);
  const topics = categories.filter((c) => c.type === "topic" && c.enabled === 1);
  const releaseMode = hasReleaseCategories(categories);
  const effectiveTurnstileMode = attackStatus.active ? "always" : (resolved.config.turnstile?.mode ?? "off");
  const bydelParam = url.searchParams.get("bydel") ?? "";
  if (bydelParam === "check_email" || bydelParam === "done") {
    // The result page a successful no-JS signup redirects to (Post/Redirect/Get).
    const heading =
      bydelParam === "done"
        ? (ctx.texts.prompt.done_heading ?? "You're subscribed")
        : (ctx.texts.prompt.check_email_heading ?? "Check your inbox");
    const body =
      bydelParam === "done"
        ? (ctx.texts.prompt.done_body ?? "Thanks for signing up.")
        : (ctx.texts.prompt.check_email_body ?? "Click the confirmation link we just sent you.");
    return pageResponse(simplePage({ origin: ctx.origin, brand: ctx.brand, title: heading, heading, body }), 200);
  }
  const errorMessage = lookupSubscribeErrorMessage(bydelParam);
  return pageResponse(
    subscribePage({
      ctx,
      publicSignup: signupOpen,
      channels: releaseMode ? resolved.config.channels : [],
      topics,
      prefill: {
        email: str(url.searchParams.get("email"), LIMITS.email),
        name: str(url.searchParams.get("name"), LIMITS.name),
        channel: str(url.searchParams.get("channel"), 64),
        installId: str(url.searchParams.get("install_id"), 64),
        source: str(url.searchParams.get("from"), 20) || "hosted_page",
      },
      ...(errorMessage ? { errorMessage } : {}),
      turnstile: {
        mode: effectiveTurnstileMode,
        siteKey: resolved.config.turnstile?.site_key ?? null,
      },
      startedAt: Date.now(),
    }),
  );
}

function timingSafeEqual(left: string, right: string): boolean {
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function confirmExpired(subscriber: SubscriberRow): boolean {
  const expiry = subscriber.confirm_expires_at ? Date.parse(subscriber.confirm_expires_at) : Number.NaN;
  return !Number.isFinite(expiry) || expiry <= Date.now();
}

interface ConfirmationLookup {
  subscriber: SubscriberRow;
  hash: string;
  /** It is the newest link sent to a pending subscriber. */
  hashMatches: boolean;
  /**
   * An app's sign-up waits for this very link. It keeps working when a later sign-up sent another one,
   * and for someone who is subscribed already.
   */
  awaited: boolean;
}

async function lookupConfirmation(
  env: Env,
  db: ProjectScope,
  token: string,
): Promise<ConfirmationLookup | null> {
  const parsed = await parseConfirmToken(env, db.projectId, token);
  if (!parsed) return null;
  const subscriber = await db.subscriberById(parsed.id);
  if (!subscriber) return null;
  const hash = await nonceHash(parsed.nonce);
  const hashMatches = subscriber.confirm_hash ? timingSafeEqual(hash, subscriber.confirm_hash) : false;
  const awaited = await db.awaitsConfirmation(
    subscriber.id,
    hash,
    new Date(Date.now() - SIGNUP_PENDING_MS).toISOString(),
  );
  return { subscriber, hash, hashMatches, awaited };
}

/** The owner of the address vouched for the sign-up that sent this link, so its install is theirs. */
async function proveInstall(db: ProjectScope, lookup: ConfirmationLookup, at: string): Promise<void> {
  const installId = await db.proveInstallSignup(lookup.subscriber.id, lookup.hash, at);
  if (installId) await db.linkInstall(installId, lookup.subscriber.id, null, null, null, at);
}

async function confirmGet(
  env: Env,
  db: ProjectScope,
  url: URL,
  resolved: ResolvedProject,
): Promise<Response> {
  const ctx = await loadPageContext(env, url, db, resolved);
  const token = formValue(null, url, "t");
  const lookup = await lookupConfirmation(env, db, token);
  const confirmable =
    lookup?.subscriber.status === "pending"
      ? (lookup.hashMatches || lookup.awaited) && !confirmExpired(lookup.subscriber)
      : lookup?.subscriber.status === "subscribed" && lookup.awaited;
  if (lookup && confirmable) {
    return pageResponse(
      confirmPage({
        ctx,
        token,
        fromApp: lookup.awaited,
        alreadySubscribed: lookup.subscriber.status === "subscribed",
      }),
    );
  }

  // Design 17.5: a bad token must show the exact same page as an expired one.
  return pageResponse(resendPage({ ctx, token, state: "invalid" }), 400);
}

async function confirmPost(
  request: Request,
  env: Env,
  db: ProjectScope,
  url: URL,
  resolved: ResolvedProject,
): Promise<Response> {
  const ctx = await loadPageContext(env, url, db, resolved);
  const parsed = await parsePublicBody(request);
  if (parsed?.tooLarge) return fail("payload_too_large", 413);
  const body = parsed?.body ?? null;
  const token = formValue(body, url, "t");
  const wantsResend = formValue(body, url, "resend") === "1";
  const lookup = await lookupConfirmation(env, db, token);

  if (wantsResend) {
    const canResend = Boolean(
      lookup &&
        lookup.subscriber.status === "pending" &&
        lookup.hashMatches,
    );
    if (!canResend || !lookup) {
      return pageResponse(resendPage({ ctx, token, state: "invalid" }), 400);
    }
    const ready = await canSendImmediateCategory(env, resolved.project.id, "confirm");
    if (!ready.ok) {
      await recordConfirmDeliveryFailure(env, db, resolved.project.id, ready.error || ready.code);
      return pageResponse(resendPage({ ctx, token, state: "sent" }));
    }
    const throttle = await checkConfirmationThrottle(env, resolved.project.id, lookup.subscriber.email);
    if (!throttle.allowed) {
      return pageResponse(resendPage({ ctx, token, state: "throttled" }), 429);
    }
    // A failed send must not use up the resend allowance (E2E B2), bounded by F6 refund rules.
    const { subscriber, hash: oldHash } = lookup;
    await onMailAllowance(env, throttle.token, async () => {
      const { id, email } = subscriber;
      const confirmation = await issueConfirmation(env, resolved.project.id, id);
      // The person asked for this link themselves, so no sign-up may switch it off.
      await db.updatePendingConfirmation(id, null, confirmation.hash, confirmation.expiresAt, now(), true);
      const appWaits = await db.replaceConfirmation(id, oldHash, confirmation.hash, now());
      return deliverConfirmation(env, url, resolved, email, confirmation.token, id, appWaits);
    });
    return pageResponse(resendPage({ ctx, token, state: "sent" }));
  }

  if (!lookup?.hashMatches && !lookup?.awaited) {
    return pageResponse(resendPage({ ctx, token, state: "invalid" }), 400);
  }

  if (lookup.subscriber.status === "subscribed") {
    if (lookup.awaited) await proveInstall(db, lookup, now());
    const manageUrl = `${ctx.origin}${resolved.basePath}/manage?t=${await linkToken(
      env,
      lookup.subscriber.id,
      "manage",
      resolved.project.id,
    )}`;
    return pageResponse(confirmResultPage({ ctx, kind: "already", manageHref: manageUrl }));
  }

  if (
    lookup.subscriber.status !== "pending" ||
    confirmExpired(lookup.subscriber) ||
    (await isSuppressed(env, lookup.subscriber.email))
  ) {
    return pageResponse(resendPage({ ctx, token, state: "invalid" }), 400);
  }

  const confirmedAt = now();
  await db.confirmSubscriber(lookup.subscriber.id, confirmedAt);
  await proveInstall(db, lookup, confirmedAt);
  await onSubscriberConfirmed(env, resolved.project.id, lookup.subscriber.id, confirmedAt);

  const manageUrl = `${ctx.origin}${resolved.basePath}/manage?t=${await linkToken(
    env,
    lookup.subscriber.id,
    "manage",
    resolved.project.id,
  )}`;
  return pageResponse(confirmResultPage({ ctx, kind: "success", manageHref: manageUrl }));
}

async function lookupReconfirm(
  env: Env,
  db: ProjectScope,
  token: string,
): Promise<{
  campaignId: string;
  subscriberId: string;
  status: string;
  campaignStatus: string;
  expired: boolean;
} | null> {
  const parsed = await parseReconfirmToken(env, db.projectId, token);
  if (!parsed) return null;
  const [campaign, recipient] = await Promise.all([
    db.getReconfirmCampaign(parsed.campaignId),
    db.getReconfirmRecipient(parsed.campaignId, parsed.subscriberId),
  ]);
  if (!campaign || !recipient) return null;
  const hash = await nonceHash(parsed.nonce);
  if (!timingSafeEqual(hash, recipient.token_hash)) return null;
  const deadlineMs = Date.parse(campaign.deadline_at);
  const expired = Number.isFinite(deadlineMs) && deadlineMs <= Date.now();
  return {
    campaignId: parsed.campaignId,
    subscriberId: parsed.subscriberId,
    status: recipient.status,
    campaignStatus: campaign.status,
    expired,
  };
}

async function reconfirmGet(
  env: Env,
  db: ProjectScope,
  url: URL,
  resolved: ResolvedProject,
  actionPath: string,
): Promise<Response> {
  const ctx = await loadPageContext(env, url, db, resolved);
  const token = formValue(null, url, "t");
  const lookup = await lookupReconfirm(env, db, token);
  if (!lookup) {
    return pageResponse(
      simplePage({
        origin: ctx.origin,
        brand: ctx.brand,
        title: "Re-confirmation link not valid",
        heading: "That link is not valid",
        body: "This re-confirmation link is invalid or has expired.",
      }),
      400,
    );
  }
  if (lookup.status === "confirmed") {
    const manageUrl = `${ctx.origin}${resolved.basePath}/manage?t=${await linkToken(
      env,
      lookup.subscriberId,
      "manage",
      resolved.project.id,
    )}`;
    return pageResponse(reconfirmResultPage({ ctx, kind: "already", manageHref: manageUrl }));
  }
  if (lookup.campaignStatus === "cancelled" || lookup.campaignStatus === "completed" || lookup.expired) {
    return pageResponse(
      simplePage({
        origin: ctx.origin,
        brand: ctx.brand,
        title: "Re-confirmation link expired",
        heading: "That link has expired",
        body: "This re-confirmation window has closed. You can subscribe again at any time.",
        actionLabel: "Subscribe again",
        actionHref: `${resolved.basePath}/subscribe`,
      }),
      400,
    );
  }
  return pageResponse(reconfirmPage({ ctx, token, actionPath }));
}

async function reconfirmPost(
  request: Request,
  env: Env,
  db: ProjectScope,
  url: URL,
  resolved: ResolvedProject,
): Promise<Response> {
  const ctx = await loadPageContext(env, url, db, resolved);
  const parsed = await parsePublicBody(request);
  if (parsed?.tooLarge) return fail("payload_too_large", 413);
  const body = parsed?.body ?? null;
  const token = formValue(body, url, "t");
  const lookup = await lookupReconfirm(env, db, token);
  if (!lookup) {
    return pageResponse(
      simplePage({
        origin: ctx.origin,
        brand: ctx.brand,
        title: "Re-confirmation link not valid",
        heading: "That link is not valid",
        body: "This re-confirmation link is invalid or has expired.",
      }),
      400,
    );
  }
  if (lookup.status === "confirmed") {
    const manageUrl = `${ctx.origin}${resolved.basePath}/manage?t=${await linkToken(
      env,
      lookup.subscriberId,
      "manage",
      resolved.project.id,
    )}`;
    return pageResponse(reconfirmResultPage({ ctx, kind: "already", manageHref: manageUrl }));
  }
  if (lookup.campaignStatus === "cancelled" || lookup.campaignStatus === "completed" || lookup.expired) {
    return pageResponse(
      simplePage({
        origin: ctx.origin,
        brand: ctx.brand,
        title: "Re-confirmation link expired",
        heading: "That link has expired",
        body: "This re-confirmation window has closed. You can subscribe again at any time.",
        actionLabel: "Subscribe again",
        actionHref: `${resolved.basePath}/subscribe`,
      }),
      400,
    );
  }

  const sub = await db.subscriberById(lookup.subscriberId);
  if (!sub || sub.status === "bounced" || sub.status === "complained" || (await isSuppressed(env, sub.email))) {
    return pageResponse(
      simplePage({
        origin: ctx.origin,
        brand: ctx.brand,
        title: "Unable to confirm subscription",
        heading: "Unable to confirm subscription",
        body: "This address cannot be re-confirmed with this link. You can subscribe again if you wish.",
        actionLabel: "Subscribe again",
        actionHref: `${resolved.basePath}/subscribe`,
      }),
      400,
    );
  }

  const outcome = await db.confirmReconfirmRecipient(lookup.campaignId, lookup.subscriberId, now());
  if (outcome === "blocked" || outcome === "not_found") {
    return pageResponse(
      simplePage({
        origin: ctx.origin,
        brand: ctx.brand,
        title: "Unable to confirm subscription",
        heading: "Unable to confirm subscription",
        body: "This address cannot be re-confirmed with this link. You can subscribe again if you wish.",
        actionLabel: "Subscribe again",
        actionHref: `${resolved.basePath}/subscribe`,
      }),
      400,
    );
  }
  const manageUrl = `${ctx.origin}${resolved.basePath}/manage?t=${await linkToken(
    env,
    lookup.subscriberId,
    "manage",
    resolved.project.id,
  )}`;
  return pageResponse(
    reconfirmResultPage({ ctx, kind: outcome === "already" ? "already" : "success", manageHref: manageUrl }),
  );
}

async function subscriberForLink(
  env: Env,
  db: ProjectScope,
  token: string,
  purpose: "unsubscribe" | "manage",
): Promise<SubscriberRow | null> {
  const subscriberId = await parseLinkToken(env, token, purpose, db.projectId);
  if (!subscriberId) return null;
  return db.subscriberById(subscriberId);
}

async function unsubscribeGet(
  env: Env,
  db: ProjectScope,
  url: URL,
  resolved: ResolvedProject,
  actionPath: string,
): Promise<Response> {
  const ctx = await loadPageContext(env, url, db, resolved);
  const token = formValue(null, url, "t");
  const subscriber = await subscriberForLink(env, db, token, "unsubscribe");
  if (!subscriber) {
    return pageResponse(
      simplePage({
        origin: ctx.origin,
        brand: ctx.brand,
        title: "Unsubscribe link not valid",
        heading: "That link is not valid",
        body: `Open the unsubscribe link from a recent ${ctx.brand.wordmark} email and try again.`,
      }),
      400,
    );
  }
  return pageResponse(unsubscribePage({ ctx, token, actionPath }));
}

async function unsubscribePost(
  request: Request,
  env: Env,
  db: ProjectScope,
  url: URL,
  resolved: ResolvedProject,
): Promise<Response> {
  const ctx = await loadPageContext(env, url, db, resolved);
  const parsed = await parsePublicBody(request);
  if (parsed?.tooLarge) return fail("payload_too_large", 413);
  const body = parsed?.body ?? null;
  const token = formValue(body, url, "t");
  const subscriber = await subscriberForLink(env, db, token, "unsubscribe");
  if (!subscriber) {
    return pageResponse(
      simplePage({
        origin: ctx.origin,
        brand: ctx.brand,
        title: "Unsubscribe link not valid",
        heading: "That link is not valid",
        body: `Open the unsubscribe link from a recent ${ctx.brand.wordmark} email and try again.`,
      }),
      400,
    );
  }
  const unsubAt = now();
  await db.unsubscribeSubscriber(subscriber.id, unsubAt);
  await onSubscriberUnsubscribed(env, db.projectId, subscriber.id, unsubAt);
  return pageResponse(unsubscribedPage({ ctx }));
}

async function manageGet(
  env: Env,
  db: ProjectScope,
  url: URL,
  resolved: ResolvedProject,
  actionPath: string,
): Promise<Response> {
  const ctx = await loadPageContext(env, url, db, resolved);
  const token = formValue(null, url, "t");
  if (!token) {
    return pageResponse(
      simplePage({
        origin: ctx.origin,
        brand: ctx.brand,
        title: "Manage your subscription",
        heading: "Manage your subscription",
        body: `To change your email preferences or unsubscribe, open the personal preferences link at the bottom of any recent ${ctx.brand.wordmark} email.`,
        actionLabel: "Not subscribed yet? Subscribe",
        actionHref: `${resolved.basePath}/subscribe`,
      }),
      200,
    );
  }
  const subscriber = await subscriberForLink(env, db, token, "manage");
  if (!subscriber) {
    return pageResponse(
      simplePage({
        origin: ctx.origin,
        brand: ctx.brand,
        title: "Preferences link not valid",
        heading: "That link is not valid",
        body: `Open the preferences link from a recent ${ctx.brand.wordmark} email and try again.`,
      }),
      400,
    );
  }
  const [categories, optedOut] = await Promise.all([
    db.listCategories(),
    db.listSubscriberOptedOutTopics(subscriber.id),
  ]);
  const topics = categories.filter((c) => c.type === "topic" && c.enabled === 1);
  const importantCategories = categories.filter((c) => c.type === "important" && c.enabled === 1);
  const releaseMode = hasReleaseCategories(categories);
  return pageResponse(
    managePage({
      ctx,
      token,
      actionPath,
      name: subscriber.name ?? "",
      channel: subscriber.channel,
      channels: releaseMode ? resolved.config.channels : [],
      topics,
      importantCategories,
      optedOutTopics: new Set(optedOut),
    }),
  );
}

async function managePost(
  request: Request,
  env: Env,
  db: ProjectScope,
  url: URL,
  resolved: ResolvedProject,
  actionPath: string,
): Promise<Response> {
  const ctx = await loadPageContext(env, url, db, resolved);
  const parsed = await parsePublicBody(request);
  if (parsed?.tooLarge) return fail("payload_too_large", 413);
  const body = parsed?.body ?? null;
  const token = formValue(body, url, "t");
  const subscriber = await subscriberForLink(env, db, token, "manage");
  if (!subscriber) {
    return pageResponse(
      simplePage({
        origin: ctx.origin,
        brand: ctx.brand,
        title: "Preferences link not valid",
        heading: "That link is not valid",
        body: `Open the preferences link from a recent ${ctx.brand.wordmark} email and try again.`,
      }),
      400,
    );
  }

  if (str(body?.action, 20) === "unsubscribe") {
    const unsubAt = now();
    await db.unsubscribeSubscriber(subscriber.id, unsubAt);
    await onSubscriberUnsubscribed(env, db.projectId, subscriber.id, unsubAt);
    return pageResponse(unsubscribedPage({ ctx }));
  }

  const at = now();
  const name = normalizeName(body?.name);
  const validChannelIds = new Set(resolved.config.channels.map((c) => c.id));
  const requestedChannel = str(body?.channel, 64).toLowerCase();
  const channel = validChannelIds.has(requestedChannel) ? requestedChannel : subscriber.channel;

  const previousOptedOut =
    body && Array.isArray(body.topics) ? await db.listSubscriberOptedOutTopics(subscriber.id) : null;

  await db.updateSubscriberPreferences(subscriber.id, name, channel, at);

  if (channel !== subscriber.channel) {
    await onSubscriberChannelChanged(env, db.projectId, subscriber.id, subscriber.channel, channel, at);
  }

  if (body && Array.isArray(body.topics)) {
    const categories = await db.listCategories();
    const enabledTopicIds = categories.filter((c) => c.type === "topic" && c.enabled === 1).map((c) => c.id);
    const chosen = new Set(body.topics.filter((x): x is string => typeof x === "string"));
    const optedOut = enabledTopicIds.filter((id) => !chosen.has(id));
    await db.setSubscriberOptedOutTopics(subscriber.id, optedOut, at);
    if (previousOptedOut && previousOptedOut.length > 0) {
      const optedOutSet = new Set(optedOut);
      const newlyTurnedOn = previousOptedOut.filter((id) => !optedOutSet.has(id));
      if (newlyTurnedOn.length > 0) {
        await onSubscriberTopicsChanged(env, db.projectId, subscriber.id, newlyTurnedOn, at);
      }
    }
  }

  const channelLabel = resolved.config.channels.find((c) => c.id === channel)?.label ?? "";
  return pageResponse(
    manageSavedPage({
      ctx,
      token,
      managePath: actionPath,
      name: name ?? "",
      channelLabel,
    }),
  );
}
