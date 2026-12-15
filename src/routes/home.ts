/**
 * Instance home page at `/` (design/14-self-hosting.md 14.8).
 *
 * - A host mapped to a project keeps the old behaviour: `/` redirects to that project's signup page.
 * - The instance's own address shows the home page, unless the operator set the instance default
 *   `home_page` to `redirect`, which keeps the old redirect to the default project's signup page.
 *
 * The page shows the instance name and only the projects whose owner turned on `list_on_home`.
 * Nothing else about the instance (no counts, versions or ids beyond the listed signup links).
 */
import type { Env } from "../env";
import { parseProjectConfig } from "../config";
import { getInstance, getInstanceDefault, getProjectByHost, listProjects } from "../data";
import { HOME_CSS, homePage, type HomeListedProject } from "../home-page";
import { json } from "../http";
import { HOME_SECURITY_HEADERS } from "../security-headers";

/** `instance_defaults` key holding the home page mode. */
export const HOME_PAGE_DEFAULT_KEY = "home_page";

export type HomePageMode = "landing" | "redirect";

/** Anything but an explicit `redirect` means the home page is on (the default). */
export function normalizeHomePageMode(raw: unknown): HomePageMode {
  return raw === "redirect" ? "redirect" : "landing";
}

function homeMethodNotAllowed(): Response {
  return json({ ok: false, error: "method_not_allowed" }, 405, { allow: "GET, HEAD" });
}

/** Projects the owners chose to list, by public name. Paused, archived and closed projects never show. */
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
 * Serve `/` on the instance's own address. Returns null when the caller should keep the old
 * redirect: a host mapped to a project, or the operator turned the home page off.
 */
export async function handleHome(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (await getProjectByHost(env, url.hostname)) return null;
  const mode = normalizeHomePageMode(await getInstanceDefault(env, HOME_PAGE_DEFAULT_KEY));
  if (mode === "redirect") return null;

  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return homeMethodNotAllowed();

  const [instance, projects] = await Promise.all([getInstance(env), listHomeProjects(env)]);
  const body = homePage({ instanceName: instance?.name ?? "Bydel", projects });
  return new Response(method === "HEAD" ? null : body, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", ...HOME_SECURITY_HEADERS },
  });
}

/** The home page stylesheet. Static, so it may be cached briefly; never sniffed. */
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
