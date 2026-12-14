/**
 * Shared builder for trusted public links placed inside outbound emails
 * (confirm, reconfirm, unsubscribe, manage, topic-unsubscribe).
 *
 * Ensures every email path (public routes, delivery pipeline, campaigns, sequences,
 * and admin reconfirm) resolves the project's custom host or `/p/<id>` base path
 * consistently so signed per-project tokens verify on the right project.
 */
import { normalizePublicOrigin, siteOrigin, type Env } from "./env";
import { DEFAULT_PROJECT_ID, getInstance, scope } from "./data";
import type { ResolvedProject } from "./resolve";
import { linkToken } from "./tokens";

export interface ProjectEmailBase {
  origin: string;
  basePath: string;
  /** `${origin}${basePath}` with no trailing slash. */
  baseUrl: string;
}

export async function resolveProjectEmailBase(
  env: Env,
  projectId: string,
  opts?: { url?: URL; resolved?: ResolvedProject },
): Promise<ProjectEmailBase> {
  const resolved = opts?.resolved;
  const url = opts?.url;

  if (resolved?.via === "host") {
    const origin = (url?.origin || siteOrigin(env)).replace(/\/+$/, "");
    return { origin, basePath: "", baseUrl: origin };
  }

  const defaultBasePath =
    resolved !== undefined
      ? resolved.basePath
      : projectId === DEFAULT_PROJECT_ID
        ? ""
        : `/p/${projectId}`;

  const hosts = await scope(env, projectId).listHosts();
  const primaryHost = hosts[0];

  // Background sends (no request context): prefer the project's primary custom host when bound.
  if (!resolved && primaryHost) {
    const origin = `https://${primaryHost}`;
    return { origin, basePath: "", baseUrl: origin };
  }

  // An explicit public URL set by the operator (first-run setup step 2, Instance settings)
  // wins over the SITE_ORIGIN deployment var: setup promises it is the base for these links.
  const inst = await getInstance(env);
  const pub = normalizePublicOrigin(inst?.public_url);
  if (pub && pub !== "https://example.com") {
    return { origin: pub, basePath: defaultBasePath, baseUrl: `${pub}${defaultBasePath}` };
  }

  const envOrigin = normalizePublicOrigin(env.SITE_ORIGIN);
  if (envOrigin) {
    return { origin: envOrigin, basePath: defaultBasePath, baseUrl: `${envOrigin}${defaultBasePath}` };
  }

  if (primaryHost) {
    const origin = `https://${primaryHost}`;
    return { origin, basePath: "", baseUrl: origin };
  }

  if (env.ENVIRONMENT === "production") {
    const origin = siteOrigin(env);
    return { origin, basePath: defaultBasePath, baseUrl: `${origin}${defaultBasePath}` };
  }

  const origin = (url?.origin || siteOrigin(env)).replace(/\/+$/, "");
  return { origin, basePath: defaultBasePath, baseUrl: `${origin}${defaultBasePath}` };
}

export interface SubscriberEmailLinks {
  manageUrl: string;
  unsubscribeUrl: string;
  topicUnsubscribeUrl: string;
}

export async function buildSubscriberEmailLinks(
  env: Env,
  projectId: string,
  subscriberId: string,
  opts?: { base?: ProjectEmailBase; url?: URL; resolved?: ResolvedProject },
): Promise<SubscriberEmailLinks> {
  const base = opts?.base ?? (await resolveProjectEmailBase(env, projectId, opts));
  const [manageTok, unsubTok] = await Promise.all([
    linkToken(env, subscriberId, "manage", projectId),
    linkToken(env, subscriberId, "unsubscribe", projectId),
  ]);
  const manageUrl = `${base.baseUrl}/subscribe/manage?t=${manageTok}`;
  const unsubscribeUrl = `${base.baseUrl}/subscribe/unsubscribe?t=${unsubTok}`;
  return {
    manageUrl,
    unsubscribeUrl,
    topicUnsubscribeUrl: manageUrl,
  };
}

export async function buildConfirmEmailUrl(
  env: Env,
  projectId: string,
  token: string,
  opts?: { base?: ProjectEmailBase; url?: URL; resolved?: ResolvedProject },
): Promise<string> {
  const base = opts?.base ?? (await resolveProjectEmailBase(env, projectId, opts));
  return `${base.baseUrl}/subscribe/confirm?t=${encodeURIComponent(token)}`;
}

export async function buildReconfirmEmailUrl(
  env: Env,
  projectId: string,
  token: string,
  opts?: { base?: ProjectEmailBase; url?: URL; resolved?: ResolvedProject },
): Promise<string> {
  const base = opts?.base ?? (await resolveProjectEmailBase(env, projectId, opts));
  return `${base.baseUrl}/subscribe/reconfirm?t=${encodeURIComponent(token)}`;
}
