/**
 * Public landing page at `/` (design/14-self-hosting.md 14.8).
 *
 * - Serves a short, static, accessible landing page at `/` (header, hero, Subscribe/Manage/Docs
 *   cards, a "How it works" strip, optional public lists) for the resolved project, with the
 *   permanent "Built with Bydel" footer. Rendering lives in `src/home-page.ts`.
 * - When turned off in instance settings (`defaults.landing_page.enabled === false`), returns null
 *   so `/` falls back to the 302 redirect to the resolved project's `/subscribe`.
 * - Privacy: never lists project names unless an admin explicitly turned on `list_on_home` for that
 *   project (and on a host mapped to a specific project, never lists other projects).
 */
import type { Env } from "../env";
import { parseProjectConfig } from "../config";
import { getInstance, getInstanceDefault, listProjects } from "../data";
import {
  HOME_CSS,
  LANDING_PAGE_DEFAULT_KEY,
  homePage,
  parseLandingPageSettings,
  type HomeListedProject,
} from "../home-page";
import { json } from "../http";
import type { ResolvedProject } from "../resolve";
import { HOME_SECURITY_HEADERS } from "../security-headers";

function homeMethodNotAllowed(): Response {
  return json({ ok: false, error: "method_not_allowed" }, 405, { allow: "GET, HEAD" });
}

/** Projects the admin marked public on the landing page. Paused, archived, and closed projects never show. */
export async function listHomeProjects(env: Env): Promise<HomeListedProject[]> {
  const rows = await listProjects(env);
  const listed: HomeListedProject[] = [];
  for (const row of rows) {
    if (row.status !== "active") continue;
    const cfg = parseProjectConfig(row.config);
    if (!cfg.list_on_home || !cfg.public_signup) continue;
    listed.push({ label: cfg.brand.wordmark || row.name, href: `/p/${encodeURIComponent(row.id)}/subscribe` });
  }
  return listed.sort((a, b) => a.label.localeCompare(b.label, "en", { sensitivity: "base" }));
}

/**
 * Serve the public landing page at `/`. Returns null when the operator turned the landing page off
 * so the caller falls back to the 302 redirect to the resolved project's `/subscribe`.
 */
export async function handleHome(
  request: Request,
  env: Env,
  resolved: ResolvedProject,
): Promise<Response | null> {
  const rawSettings = await getInstanceDefault(env, LANDING_PAGE_DEFAULT_KEY);
  const settings = parseLandingPageSettings(rawSettings);
  if (!settings.enabled) return null;

  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return homeMethodNotAllowed();

  // On a host mapped to a specific project, keep other projects private and do not list them.
  const [instance, projects] = await Promise.all([
    getInstance(env),
    resolved.via === "host" ? Promise.resolve<HomeListedProject[]>([]) : listHomeProjects(env),
  ]);

  const subscribeHref = `${resolved.basePath}/subscribe`;
  const manageHref = `${resolved.basePath}/manage`;
  const body = homePage({
    instanceName: instance?.name ?? "Bydel",
    settings,
    subscribeHref,
    manageHref,
    projects,
  });

  return new Response(method === "HEAD" ? null : body, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "x-robots-tag": "noindex, nofollow",
      ...HOME_SECURITY_HEADERS,
    },
  });
}

/** The landing page stylesheet. Static, so it may be cached briefly; never sniffed. */
export function handleHomeCss(request: Request): Response {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return homeMethodNotAllowed();
  return new Response(method === "HEAD" ? null : HOME_CSS, {
    status: 200,
    headers: {
      "content-type": "text/css; charset=utf-8",
      "cache-control": "public, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
}
