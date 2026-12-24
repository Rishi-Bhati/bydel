import type { Env } from "./env";
import { checkHealth } from "./data";
import {
  canonicalizePathname,
  fail,
  html,
  isPayloadTooLargeError,
  json,
  nonCanonicalPathResponse,
  payloadTooLarge,
  withAdminSecurityHeaders,
  withEmailPreviewHeaders,
} from "./http";
import { HOME_CSS_PATH } from "./home-page";
import { notFoundPage } from "./pages";
import { resolveProject, type ProjectResolutionError } from "./resolve";
import { handleAdmin } from "./routes/admin";
import { handleCliAuthPage } from "./routes/cli-auth";
import { handleDocs } from "./routes/docs";
import { handleHome, handleHomeCss } from "./routes/home";
import { handlePublic, unsubscribeWhileInactive } from "./routes/public";
import { handleSetupPage } from "./routes/setup";
import { handleWebhook } from "./routes/webhook";
import { runCron } from "./cron";

const APP_VERSION = "0.0.0";

/**
 * Public routes (including the send API) read bodies through the capped readJson, which throws
 * before parsing an oversized body: answer 413 payload_too_large (security audit 4, F3).
 * Admin routes catch the same error in handleAdmin.
 */
async function publicRoute(
  request: Request,
  env: Env,
  url: URL,
  resolved: Parameters<typeof handlePublic>[3],
  ctx: ExecutionContext,
): Promise<Response> {
  try {
    return await handlePublic(request, env, url, resolved, ctx);
  } catch (error) {
    if (isPayloadTooLargeError(error)) return payloadTooLarge();
    throw error;
  }
}

/** The answer for a project that is unknown, paused or archived. Only unsubscribing still gets through. */
async function refused(
  request: Request,
  env: Env,
  url: URL,
  refusal: ProjectResolutionError,
  ctx: ExecutionContext,
): Promise<Response> {
  const unsubscribed = await unsubscribeWhileInactive(request, env, url, refusal, ctx);
  return unsubscribed ?? fail(refusal.error, refusal.status);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const canon = canonicalizePathname(url.pathname);
    if (!canon.ok || !canon.isCanonical) {
      return nonCanonicalPathResponse(url.pathname, canon);
    }
    const path = canon.canonical.replace(/\/+$/, "") || "/";

    // CLI authorization approve page (22.2, strict CSP: no inline scripts/styles).
    if (path === "/admin/cli-auth") {
      return handleCliAuthPage(request, env, url);
    }

    // Admin UI: hash-routed single page and all /admin/* assets, every response carrying S4 headers.
    if (path === "/admin" || path.startsWith("/admin/")) {
      const assetReq =
        path === "/admin"
          ? new Request(new URL("/admin/", url), request)
          : new Request(new URL(canon.canonical, url), request);
      const res = await env.ASSETS.fetch(assetReq);
      if (path === "/admin/preview-frame" || path === "/admin/preview-frame.html") {
        return withEmailPreviewHeaders(res);
      }
      return withAdminSecurityHeaders(res);
    }

    // First-run setup page and /setup/* static assets (H11, design/14-self-hosting.md 14.3, 17.6).
    if (path === "/setup" || path.startsWith("/setup/")) {
      return handleSetupPage(request, env, url);
    }

    // The static docs site generated from guide/ (design 14.8). Public, identical on every deployment.
    if (path === "/docs" || path.startsWith("/docs/")) {
      return handleDocs(request, env, url, canon.canonical);
    }

    if (
      path === "/api/admin" ||
      path.startsWith("/api/admin/") ||
      path === "/api/newsletter/admin" ||
      path.startsWith("/api/newsletter/admin/")
    ) {
      return handleAdmin(request, env, url);
    }

    if (path === "/api/webhooks/resend") {
      return handleWebhook(request, env, "resend");
    }

    const webhookMatch = /^\/api\/webhooks\/([a-zA-Z0-9_-]{1,64})$/.exec(path);
    if (webhookMatch) {
      return handleWebhook(request, env, webhookMatch[1]!);
    }

    if (path === "/health") {
      const health = await checkHealth(env);
      return json({
        ok: health.ok,
        env: env.ENVIRONMENT ?? "dev",
        version: APP_VERSION,
        schema_version: health.instance?.schema_version ?? 0,
      });
    }

    // Project-prefixed public routes: /p/<slug>/... (resolved once in the router, rule 5.4).
    if (path === "/p" || path.startsWith("/p/")) {
      const resolved = await resolveProject(env, url, { withInactive: true });
      if (!resolved.ok) return refused(request, env, url, resolved, ctx);
      return publicRoute(request, env, url, resolved, ctx);
    }

    // Host-mapped custom domains serving /v1/* (strict: no default fallback).
    if (path.startsWith("/v1/")) {
      const resolved = await resolveProject(env, url, { withInactive: true });
      if (!resolved.ok) return refused(request, env, url, resolved, ctx);
      return publicRoute(request, env, url, resolved, ctx);
    }

    if (path === HOME_CSS_PATH) {
      return handleHomeCss(request);
    }

    // Public pages, embed script, and legacy unprefixed routes (host-mapped first, fallback to default).
    if (
      path === "/" ||
      path.startsWith("/api/newsletter/") ||
      path === "/subscribe" ||
      path.startsWith("/subscribe/") ||
      path === "/unsubscribe" ||
      path === "/manage" ||
      path === "/embed/v1.js"
    ) {
      const resolved = await resolveProject(env, url, { fallbackToDefault: true, withInactive: true });
      if (!resolved.ok) return refused(request, env, url, resolved, ctx);
      if (path === "/") {
        const home = await handleHome(request, env, resolved);
        if (home) return home;
      }
      return publicRoute(request, env, url, resolved, ctx);
    }

    // Static assets are served before the Worker; anything left is a 404.
    const asset = await env.ASSETS.fetch(request);
    if (asset.status !== 404) return asset;
    return html(notFoundPage(url.origin), 404, { "x-robots-tag": "noindex, nofollow" });
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runCron(env));
  },
} satisfies ExportedHandler<Env>;
