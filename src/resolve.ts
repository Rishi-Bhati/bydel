/**
 * Project resolution (design/08-routing-api.md, isolation rule 5.4).
 * Resolved once in the router from the request host (`project_hosts`) or path (`/p/<slug>/...`).
 */
import type { Env } from "./env";
import { isValidProjectSlug, parseProjectConfig, type ProjectConfig } from "./config";
import { DEFAULT_PROJECT_ID, getProject, getProjectByHost, type ProjectRow } from "./data";

export interface ResolvedProject {
  ok: true;
  project: ProjectRow;
  config: ProjectConfig;
  via: "host" | "path" | "default";
  /** Pathname with any `/p/<slug>` prefix stripped, normalized without trailing slash (except `/`). */
  subpath: string;
  /** Prefix to prepend when generating links for this request (`""` or `"/p/<slug>"`). */
  basePath: string;
}

/**
 * A paused or archived project. It has no parsed config, so it cannot be passed where a project that
 * serves requests is expected.
 */
export type InactiveProject = Omit<ResolvedProject, "ok" | "config">;

export interface ProjectResolutionError {
  ok: false;
  error: "unknown_project" | "project_paused";
  status: 404 | 503;
  slug?: string;
  /** Only with `withInactive`. For `unsubscribeWhileInactive()`; every other request stays refused. */
  inactive?: InactiveProject;
}

export type ResolveResult = ResolvedProject | ProjectResolutionError;

export function normalizePath(pathname: string): string {
  return pathname.replace(/\/+$/, "") || "/";
}

/** Extract `<slug>` and remaining subpath from `/p/<slug>` or `/p/<slug>/...`. */
export function extractPathProject(pathname: string): { slug: string; subpath: string } | null {
  const match = /^\/p\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!match) return null;
  const slug = match[1]!;
  const rest = match[2] ?? "/";
  return { slug, subpath: normalizePath(rest) };
}

function finalizeProject(
  project: ProjectRow | null,
  via: "host" | "path" | "default",
  subpath: string,
  basePath: string,
  withInactive: boolean | undefined,
  slug?: string,
): ResolveResult {
  const inactive = project && withInactive ? { inactive: { project, via, subpath, basePath } } : {};
  if (!project || project.status === "archived") {
    return { ok: false, error: "unknown_project", status: 404, ...(slug ? { slug } : {}), ...inactive };
  }
  if (project.status === "paused") {
    return { ok: false, error: "project_paused", status: 503, slug: project.id, ...inactive };
  }
  return {
    ok: true,
    project,
    config: parseProjectConfig(project.config),
    via,
    subpath,
    basePath,
  };
}

/**
 * Resolve which project a request targets:
 * 1. Request hostname via `project_hosts`.
 * 2. Path prefix `/p/<slug>/...`.
 * 3. Optional fallback to the `default` project (used while legacy unprefixed routes exist).
 *
 * A paused or archived project is refused like one that cannot be served. `withInactive` adds it to that
 * refusal, for the router only.
 */
export async function resolveProject(
  env: Env,
  url: URL,
  opts: { fallbackToDefault?: boolean; withInactive?: boolean } = {},
): Promise<ResolveResult> {
  const host = url.hostname.toLowerCase();
  const byHost = await getProjectByHost(env, host);
  if (byHost) {
    return finalizeProject(byHost, "host", normalizePath(url.pathname), "", opts.withInactive);
  }

  const fromPath = extractPathProject(url.pathname);
  if (fromPath) {
    if (!isValidProjectSlug(fromPath.slug)) {
      return { ok: false, error: "unknown_project", status: 404, slug: fromPath.slug };
    }
    const project = await getProject(env, fromPath.slug);
    return finalizeProject(
      project,
      "path",
      fromPath.subpath,
      `/p/${fromPath.slug}`,
      opts.withInactive,
      fromPath.slug,
    );
  }

  if (opts.fallbackToDefault) {
    const project = await getProject(env, DEFAULT_PROJECT_ID);
    return finalizeProject(
      project,
      "default",
      normalizePath(url.pathname),
      "",
      opts.withInactive,
      DEFAULT_PROJECT_ID,
    );
  }

  return { ok: false, error: "unknown_project", status: 404 };
}
