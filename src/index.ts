import type { Env } from "./env";
import { html, json } from "./http";
import { notFoundPage } from "./pages";
import { handleAdmin } from "./routes/admin";
import { handlePublic } from "./routes/public";
import { handleWebhook } from "./routes/webhook";
import { runCron } from "./cron";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    // Admin UI: hash-routed single page, no server rendering.
    if (path === "/admin" || path === "/admin/") {
      return env.ASSETS.fetch(new Request(new URL("/admin/index.html", url), request));
    }

    if (path.startsWith("/api/newsletter/admin")) {
      return handleAdmin(request, env, url);
    }

    if (path.startsWith("/api/newsletter/")) {
      return handlePublic(request, env, url);
    }

    if (path.startsWith("/api/webhooks/resend")) {
      return handleWebhook(request, env);
    }

    if (path.startsWith("/subscribe/")) {
      return handlePublic(request, env, url);
    }

    if (path === "/health") {
      const row = await env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>();
      return json({ ok: row?.ok === 1, env: env.ENVIRONMENT ?? "dev" });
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
