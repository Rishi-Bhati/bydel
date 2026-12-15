/**
 * Centralized scope and project-restriction policy for every Admin API route (design/22-cli-and-agents.md 22.1).
 */
import type { AdminTokenScope } from "./data";
import { fail, type Json } from "./http";

const SCOPE_RANK: Record<AdminTokenScope, number> = {
  read: 1,
  draft: 2,
  admin: 3,
};

export function isValidAdminScope(value: unknown): value is AdminTokenScope {
  return value === "read" || value === "draft" || value === "admin";
}

export function scopeSatisfies(actual: AdminTokenScope, required: AdminTokenScope): boolean {
  return SCOPE_RANK[actual] >= SCOPE_RANK[required];
}

/**
 * Token principals without `admin` scope must not receive live bearer links
 * (manage/confirm/unsubscribe `?t=...` tokens) from stored outbox bodies or headers.
 * Interactive browser sessions and `admin`-scoped tokens keep full bodies.
 */
export function shouldRedactEmailTokens(principal: AdminPrincipal): boolean {
  return principal.kind === "token" && !scopeSatisfies(principal.scope, "admin");
}

/** Redact token-bearing query parameters (`?t=`, `&t=`, `&amp;t=`, `token=`) in email bodies and headers. */
export function redactEmailBodyTokens(input: string): string {
  if (!input) return input;
  return input.replace(/((?:[?&]|&amp;)(?:t|token)=)[^&\s"'<>]+/gi, "$1REDACTED");
}

export interface AdminPrincipal {
  kind: "session" | "token";
  scope: AdminTokenScope;
  projectId: string | null;
  tokenId?: string;
  label?: string;
  prefix?: string;
  expiresAt?: number | null;
}

export type BodyGuardKind = "config_import" | "project_patch" | "sequence_create" | "campaign_draft";

export interface AdminRoutePolicy {
  requiredScope: AdminTokenScope;
  /**
   * - "any": allowed for any valid token regardless of project_id (handlers still scope data if needed)
   * - "instance": requires an unscoped token (projectId === null)
   * - string: requires token.projectId === null || token.projectId === projectAccess
   */
  projectAccess: "any" | "instance" | string;
  bodyGuard?: BodyGuardKind;
}

function classifyProjectSubpath(method: string, subPath: string): {
  requiredScope: AdminTokenScope;
  bodyGuard?: BodyGuardKind;
} {
  const m = method.toUpperCase();

  // Email dashboard (project view)
  if (subPath.startsWith("/email")) {
    if (m === "GET" || m === "HEAD") return { requiredScope: "read" };
    return { requiredScope: "admin" };
  }

  // Sequences
  if (subPath === "/sequences" || subPath.startsWith("/sequences/")) {
    if (m === "GET" || m === "HEAD") return { requiredScope: "read" };
    if (subPath === "/sequences/preview" && m === "POST") {
      return { requiredScope: "draft" };
    }
    if (subPath === "/sequences" && m === "POST") {
      return { requiredScope: "draft", bodyGuard: "sequence_create" };
    }
    if (/^\/sequences\/presets\/[^/]+\/copy$/.test(subPath) && m === "POST") {
      return { requiredScope: "draft", bodyGuard: "sequence_create" };
    }
    if (/^\/sequences\/[^/]+$/.test(subPath) && m === "PATCH") {
      return { requiredScope: "draft" };
    }
    if (/^\/sequences\/[^/]+\/test-run$/.test(subPath) && m === "POST") {
      return { requiredScope: "draft" };
    }
    // activate, pause, resume, delete, enrollments create/delete
    return { requiredScope: "admin" };
  }

  // Project root: GET / PATCH / DELETE
  if (subPath === "" || subPath === "/") {
    if (m === "GET" || m === "HEAD") return { requiredScope: "read" };
    if (m === "PATCH") return { requiredScope: "draft", bodyGuard: "project_patch" };
    return { requiredScope: "admin" };
  }

  // Project hosts (primary custom host is used as the base URL for background email links, so writes require admin)
  if (subPath === "/hosts" || subPath.startsWith("/hosts/")) {
    return { requiredScope: m === "GET" || m === "HEAD" ? "read" : "admin" };
  }

  // Overview / stats / diagnostics / monitoring / suppressions (read-only on project mount)
  if (
    subPath === "/overview" ||
    subPath === "/stats" ||
    subPath === "/suppressions" ||
    subPath === "/blocked-origins" ||
    subPath === "/public-requests" ||
    subPath === "/security/monitoring"
  ) {
    return { requiredScope: m === "GET" || m === "HEAD" ? "read" : "admin" };
  }

  // Subscribers: read only for read/draft; mutations require admin (22.1: cannot delete subscribers)
  if (subPath === "/subscribers" || subPath === "/subscribers.csv" || subPath.startsWith("/subscribers/")) {
    return { requiredScope: m === "GET" || m === "HEAD" ? "read" : "admin" };
  }

  // Senders
  if (subPath === "/senders" || subPath.startsWith("/senders/")) {
    if (m === "GET" || m === "HEAD") return { requiredScope: "read" };
    if (subPath === "/senders" && m === "POST") return { requiredScope: "draft" };
    if (/^\/senders\/[^/]+$/.test(subPath) && m === "PATCH") return { requiredScope: "draft" };
    if (/^\/senders\/[^/]+\/check$/.test(subPath) && m === "POST") return { requiredScope: "draft" };
    return { requiredScope: "admin" };
  }

  // Categories
  if (subPath === "/categories" || subPath.startsWith("/categories/")) {
    if (m === "GET" || m === "HEAD") return { requiredScope: "read" };
    if (subPath === "/categories" && m === "POST") return { requiredScope: "draft" };
    if (/^\/categories\/[^/]+$/.test(subPath) && m === "PATCH") return { requiredScope: "draft" };
    // DELETE and /resume require admin
    return { requiredScope: "admin" };
  }

  // Layouts
  if (subPath === "/layouts" || subPath.startsWith("/layouts/")) {
    if (m === "GET" || m === "HEAD") return { requiredScope: "read" };
    if (subPath === "/layouts" && m === "POST") return { requiredScope: "draft" };
    if (/^\/layouts\/[^/]+$/.test(subPath) && m === "PATCH") return { requiredScope: "draft" };
    if (/^\/layouts\/[^/]+\/preview$/.test(subPath) && m === "POST") return { requiredScope: "draft" };
    return { requiredScope: "admin" };
  }

  // Templates
  if (subPath === "/templates" || subPath.startsWith("/templates/")) {
    if (m === "GET" || m === "HEAD") return { requiredScope: "read" };
    if (/^\/templates\/[^/]+$/.test(subPath) && m === "PUT") return { requiredScope: "draft" };
    if (/^\/templates\/[^/]+\/(preview|test)$/.test(subPath) && m === "POST") return { requiredScope: "draft" };
    return { requiredScope: "admin" };
  }

  // Page texts
  if (subPath === "/pages" || subPath.startsWith("/pages/")) {
    if (m === "GET" || m === "HEAD") return { requiredScope: "read" };
    if (m === "PUT" || m === "DELETE") return { requiredScope: "draft" };
    return { requiredScope: "admin" };
  }

  // Campaigns: draft/edit/preview/test allowed for draft; queue/batch/cancel/delete/reschedule require admin
  if (subPath === "/campaigns" || subPath.startsWith("/campaigns/")) {
    if (m === "GET" || m === "HEAD") return { requiredScope: "read" };
    if (subPath === "/campaigns" && m === "POST") return { requiredScope: "draft" };
    if (/^\/campaigns\/[^/]+$/.test(subPath) && m === "PATCH") return { requiredScope: "draft" };
    if (/^\/campaigns\/[^/]+\/(preview|test)$/.test(subPath) && m === "POST") return { requiredScope: "draft" };
    return { requiredScope: "admin" };
  }

  // Reconfirm campaigns: GET read, POST admin
  if (subPath === "/reconfirm" || subPath.startsWith("/reconfirm/")) {
    return { requiredScope: m === "GET" || m === "HEAD" ? "read" : "admin" };
  }

  // Outbox: GET read, DELETE admin
  if (subPath === "/outbox" || subPath.startsWith("/outbox/")) {
    return { requiredScope: m === "GET" || m === "HEAD" ? "read" : "admin" };
  }

  // Project send API keys: GET read, create/update/revoke/delete admin (matches /api-keys)
  if (subPath === "/send-keys" || subPath.startsWith("/send-keys/")) {
    return { requiredScope: m === "GET" || m === "HEAD" ? "read" : "admin" };
  }

  // History: GET read, POST revert admin
  if (subPath === "/history" || subPath.startsWith("/history/")) {
    return { requiredScope: m === "GET" || m === "HEAD" ? "read" : "admin" };
  }

  // Project attack mode
  if (subPath === "/security/attack-mode") {
    return { requiredScope: m === "GET" || m === "HEAD" ? "read" : "admin" };
  }

  return { requiredScope: m === "GET" || m === "HEAD" ? "read" : "admin" };
}

export function classifyAdminRoute(
  method: string,
  rest: string,
  url: URL,
  defaultProjectId: string,
): AdminRoutePolicy {
  const m = method.toUpperCase();

  // Whoami: any valid token or session
  if (rest === "/whoami" && (m === "GET" || m === "HEAD")) {
    return { requiredScope: "read", projectAccess: "any" };
  }

  // Product-updates hook (22.5): creates campaign drafts, never queues. The body names the project, so the
  // project-restriction check is a body guard rather than a path check.
  if (rest === "/campaign-drafts") {
    return { requiredScope: "draft", projectAccess: "any", bodyGuard: "campaign_draft" };
  }

  // Security-sensitive admin management routes: always admin + instance-wide
  if (
    rest === "/tokens" ||
    rest.startsWith("/tokens/") ||
    rest === "/sessions" ||
    rest.startsWith("/sessions/") ||
    rest === "/logout-all" ||
    rest === "/security/admin" ||
    rest === "/security/totp" ||
    rest.startsWith("/security/totp/")
  ) {
    return { requiredScope: "admin", projectAccess: "instance" };
  }

  // Setup routes
  if (rest === "/setup/status" && (m === "GET" || m === "HEAD")) {
    return { requiredScope: "read", projectAccess: "instance" };
  }
  if (rest === "/setup" || rest.startsWith("/setup/")) {
    return { requiredScope: "admin", projectAccess: "instance" };
  }

  // Instance & adapters
  if (rest === "/instance") {
    return m === "GET" || m === "HEAD"
      ? { requiredScope: "read", projectAccess: "instance" }
      : { requiredScope: "admin", projectAccess: "instance" };
  }
  if (rest === "/adapters" && (m === "GET" || m === "HEAD")) {
    return { requiredScope: "read", projectAccess: "any" };
  }

  // Email dashboard (instance mount; ?project= narrows or is forced to token.projectId)
  if (rest.startsWith("/email")) {
    const qProject = url.searchParams.get("project")?.trim() || "";
    return {
      requiredScope: m === "GET" || m === "HEAD" ? "read" : "admin",
      projectAccess: qProject || "any",
    };
  }

  // All-projects overview
  if (rest === "/projects/overview" || rest === "/overview/all") {
    return { requiredScope: "read", projectAccess: "instance" };
  }

  // Projects collection
  if (rest === "/projects") {
    if (m === "GET" || m === "HEAD") return { requiredScope: "read", projectAccess: "any" };
    return { requiredScope: "admin", projectAccess: "instance" };
  }

  // Project-scoped routes: /projects/:projectId[/...]
  const projectMatch = /^\/projects\/([a-z0-9][a-z0-9-]{0,31})(\/.*)?$/.exec(rest);
  if (projectMatch) {
    const targetProjectId = projectMatch[1]!;
    const subPath = projectMatch[2] ?? "";
    const sub = classifyProjectSubpath(m, subPath);
    return {
      requiredScope: sub.requiredScope,
      projectAccess: targetProjectId,
      bodyGuard: sub.bodyGuard,
    };
  }

  // Global suppressions, history, settings, connections, disposable domains, cross-project people
  if (
    rest === "/people" ||
    rest.startsWith("/people/") ||
    rest === "/suppressions" ||
    rest === "/suppressions.csv" ||
    rest.startsWith("/suppressions/") ||
    rest === "/history" ||
    rest.startsWith("/history/") ||
    rest === "/settings" ||
    rest === "/connections" ||
    rest.startsWith("/connections/") ||
    rest === "/security/disposable-domains" ||
    rest.startsWith("/security/disposable-domains/")
  ) {
    return {
      requiredScope: m === "GET" || m === "HEAD" ? "read" : "admin",
      projectAccess: "instance",
    };
  }

  // Config export / import
  if (rest === "/config/export") {
    const qProject = url.searchParams.get("project")?.trim() || "";
    return {
      requiredScope: "read",
      projectAccess: qProject || "instance",
    };
  }
  if (rest === "/config/import") {
    return {
      requiredScope: "draft",
      projectAccess: "instance",
      bodyGuard: "config_import",
    };
  }

  // Legacy unprefixed default-project routes
  if (
    rest === "/overview" ||
    rest === "/subscribers" ||
    rest === "/subscribers.csv" ||
    rest.startsWith("/subscribers/") ||
    rest === "/campaigns" ||
    rest.startsWith("/campaigns/") ||
    rest === "/outbox" ||
    rest.startsWith("/outbox/")
  ) {
    const sub = classifyProjectSubpath(m, rest);
    return {
      requiredScope: sub.requiredScope,
      projectAccess: defaultProjectId,
      bodyGuard: sub.bodyGuard,
    };
  }

  // Legacy project-parameterized security & send API key routes
  if (
    rest === "/security/turnstile" ||
    rest === "/security/attack-mode" ||
    rest === "/api-keys" ||
    rest.startsWith("/api-keys/")
  ) {
    const targetProject = url.searchParams.get("project")?.trim() || defaultProjectId;
    return {
      requiredScope: m === "GET" || m === "HEAD" ? "read" : "admin",
      projectAccess: targetProject,
    };
  }

  // Unknown route: fail closed on mutations, allow GET to reach 404
  return {
    requiredScope: m === "GET" || m === "HEAD" ? "read" : "admin",
    projectAccess: "instance",
  };
}

/** Check principal scope and project restriction against route policy. Returns a 403 Response if denied, or null if allowed. */
export function enforceAdminRoutePolicy(
  principal: AdminPrincipal,
  policy: AdminRoutePolicy,
): Response | null {
  if (principal.projectId !== null) {
    if (policy.projectAccess === "instance") {
      return fail("project_forbidden", 403, {
        allowed_project: principal.projectId,
      });
    }
    if (policy.projectAccess !== "any" && policy.projectAccess !== principal.projectId) {
      return fail("project_forbidden", 403, {
        allowed_project: principal.projectId,
        requested_project: policy.projectAccess,
      });
    }
  }

  if (!scopeSatisfies(principal.scope, policy.requiredScope)) {
    return fail("insufficient_scope", 403, {
      required_scope: policy.requiredScope,
      token_scope: principal.scope,
    });
  }

  return null;
}

/** Top-level PATCH /projects/:id fields permitted for `draft`-scoped tokens (allow-list). */
export const DRAFT_ALLOWED_PROJECT_PATCH_KEYS = new Set(["name", "config"]);

/** `projects.config` keys permitted for `draft`-scoped tokens (allow-list; everything else requires `admin`). */
export const DRAFT_ALLOWED_PROJECT_CONFIG_KEYS = new Set([
  "brand",
  "defaults",
  "channels",
  "platforms",
  "unsubscribe_mailto",
  "prompt_policy",
  "sequences",
  "send_window",
]);

/**
 * Inspect whether a `PATCH /projects/:id` body attempts to modify any field outside the
 * `draft` allow-list (such as project `status` or security/CORS/signup/quota/confirmation/Turnstile config).
 * Draft-scoped tokens may only change editorial project metadata and non-security config (design 22.1).
 */
export function projectPatchRequiresAdmin(body: Json): boolean {
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined) continue;
    if (!DRAFT_ALLOWED_PROJECT_PATCH_KEYS.has(key)) return true;
  }
  if (body.config !== undefined) {
    if (!body.config || typeof body.config !== "object" || Array.isArray(body.config)) {
      return true;
    }
    for (const [key, value] of Object.entries(body.config as Json)) {
      if (value === undefined) continue;
      if (!DRAFT_ALLOWED_PROJECT_CONFIG_KEYS.has(key)) return true;
    }
  }
  return false;
}

/**
 * Defense-in-depth check on parsed/validated `ProjectConfig` objects: returns true if any
 * config key outside `DRAFT_ALLOWED_PROJECT_CONFIG_KEYS` differs between `before` and `after`.
 */
export function projectConfigChangesRequireAdmin(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (DRAFT_ALLOWED_PROJECT_CONFIG_KEYS.has(key)) continue;
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
      return true;
    }
  }
  return false;
}

/**
 * Enforce payload-dependent guardrails for draft-scoped tokens.
 * Returns a 403 Response if the body escalates beyond `draft`, or null if allowed.
 */
export function enforceBodyGuard(
  principal: AdminPrincipal,
  guard: BodyGuardKind | undefined,
  body: Json | null,
): Response | null {
  if (!guard || !body) return null;

  // Project-restriction body guards apply to any project-restricted token, including admin-scoped tokens.
  if (guard === "campaign_draft") {
    if (principal.projectId !== null) {
      const project = typeof body.project === "string" ? body.project.trim() : "";
      if (project && project !== principal.projectId) {
        return fail("project_forbidden", 403, {
          allowed_project: principal.projectId,
          requested_project: project,
        });
      }
    }
    return null;
  }

  if (scopeSatisfies(principal.scope, "admin")) return null;

  if (guard === "config_import") {
    if (body.dry_run !== true) {
      return fail("insufficient_scope", 403, {
        required_scope: "admin",
        token_scope: principal.scope,
        detail: "config/import without dry_run: true requires admin scope",
      });
    }
  } else if (guard === "project_patch") {
    if (projectPatchRequiresAdmin(body)) {
      return fail("insufficient_scope", 403, {
        required_scope: "admin",
        token_scope: principal.scope,
        detail: "archiving a project or changing project security, confirmation, or Turnstile settings requires admin scope",
      });
    }
  } else if (guard === "sequence_create") {
    if (typeof body.status === "string" && body.status.trim().toLowerCase() === "active") {
      return fail("insufficient_scope", 403, {
        required_scope: "admin",
        token_scope: principal.scope,
        detail: "creating an active sequence requires admin scope",
      });
    }
  }

  return null;
}

/**
 * Modifying a queued campaign (rescheduling or clearing `scheduled_at`) alters a real scheduled send,
 * so it requires `admin` scope rather than `draft` scope (22.1).
 */
export function enforceQueuedCampaignScope(principal: AdminPrincipal): Response | null {
  if (scopeSatisfies(principal.scope, "admin")) return null;
  return fail("insufficient_scope", 403, {
    required_scope: "admin",
    token_scope: principal.scope,
    detail: "rescheduling a queued campaign requires admin scope",
  });
}
