import type { Env } from "./env";
import { checkHealth } from "./data";
import { fail, html, json, withAdminSecurityHeaders, withEmailPreviewHeaders } from "./http";
import { notFoundPage } from "./pages";
import { resolveProject } from "./resolve";
import { handleAdmin } from "./routes/admin";
import { handleCliAuthPage } from "./routes/cli-auth";
import { handlePublic } from "./routes/public";
import { handleSetupPage } from "./routes/setup";
import { handleWebhook } from "./routes/webhook";
import { runCron } from "./cron";

const APP_VERSION = "0.0.0";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    // CLI authorization approve page (22.2, strict CSP: no inline scripts/styles).
    if (path === "/admin/cli-auth") {
      return handleCliAuthPage(request, env, url);
    }

    // Admin UI: hash-routed single page and all /admin/* assets, every response carrying S4 headers.
    if (path === "/admin" || path.startsWith("/admin/")) {
      const assetReq =
        path === "/admin"
          ? new Request(new URL("/admin/", url), request)
          : request;
      const res = await env.ASSETS.fetch(assetReq);
      if (path === "/admin/preview-frame" || path === "/admin/preview-frame.html") {
        return withEmailPreviewHeaders(res);
      }
      return withAdminSecurityHeaders(res);
    }

    // First-run setup page and /setup/* static assets (H11, design/14-self-hosting.md 14.3, 17.6).
    let decodedPathname = url.pathname;
    try {
      decodedPathname = decodeURIComponent(url.pathname);
    } catch {
      // Keep raw pathname if percent-encoding is malformed.
    }
    const setupCanonPath = decodedPathname.replace(/\/+/g, "/").replace(/\/+$/, "") || "/";
    if (setupCanonPath === "/setup" || setupCanonPath.startsWith("/setup/")) {
      return handleSetupPage(request, env, url);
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
      const resolved = await resolveProject(env, url);
      if (!resolved.ok) return fail(resolved.error, resolved.status);
      return handlePublic(request, env, url, resolved, ctx);
    }

    // Host-mapped custom domains serving /v1/* (strict: no default fallback).
    if (path.startsWith("/v1/")) {
      const resolved = await resolveProject(env, url);
      if (!resolved.ok) return fail(resolved.error, resolved.status);
      return handlePublic(request, env, url, resolved, ctx);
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
      const resolved = await resolveProject(env, url, { fallbackToDefault: true });
      if (!resolved.ok) return fail(resolved.error, resolved.status);
      return handlePublic(request, env, url, resolved, ctx);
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
