/**
 * Project-scoped Admin API handlers (`/api/admin/projects/:projectId/*`
 * and `/api/newsletter/admin/projects/:projectId/*`).
 *
 * Isolation rule 5.2: delegates all project data through `scope(env, project.id)` and explicitly allowed global helpers (rule 5.10).
 */
import type { Env } from "../env";
import { handleEmailAdmin } from "./admin-email";
import { handleSequencesAdmin } from "./admin-sequences";
import { onSubscriberChannelChanged, onSubscriberUnsubscribed } from "../sequences";
import { effectivePublicOrigin, now, siteOrigin, uuid } from "../env";
import {
  DEFAULT_PROJECT_ID,
  addProjectHost,
  finalizeProjectPersonErasure,
  getInstance,
  getInstanceDefault,
  getProjectHost,
  isSuppressed,
  LIMITS,
  listConfigHistoryPaged,
  listProjectHosts,
  normalizeEmail,
  normalizeName,
  recordConfigHistory,
  removeProjectHost,
  replaceProjectHosts,
  scope,
  summarizeCampaignWaiting,
  updateProject,
  type CampaignRow,
  type CategoryType,
  type Priority,
  type ProjectRow,
  type ProjectScope,
  type ProjectStatus,
  type SubscriberFilterInput,
  type SubscriberStatus,
} from "../data";
import { getProjectAttackModeStatus, setManualAttackMode } from "../attack-mode";
import { buildReconfirmEmailUrl, buildSubscriberEmailLinks, resolveProjectEmailBase } from "../email-links";
import { parseProjectConfig, validateProjectConfig } from "../config";
import {
  ATTACK_FALLBACK_OFF_WARNING_TEXT,
  detectConfirmationTransitions,
  ensureWelcomeCategoryEnabled,
  formatConfirmationSummary,
  normalizeInstanceConfirmation,
  resolveEffectiveConfirmationFromConfig,
} from "../confirmation";
import {
  CSV_SECURITY_HEADERS,
  csvCell,
  fail,
  int,
  json,
  JSON_BODY_CONTENT_MAX_BYTES,
  normalizeBareHostname,
  ok,
  readJson,
  str,
} from "../http";
import {
  enforceQueuedCampaignScope,
  projectConfigChangesRequireAdmin,
  redactEmailBodyTokens,
  scopeSatisfies,
  shouldRedactEmailTokens,
  type AdminPrincipal,
} from "../admin-scopes";
import { renderBuiltinConfirmEmail, renderEmail, renderSystemEmail } from "../template";
import { linkToken, newReconfirmToken, nonceHash, randomNonce } from "../tokens";
import { renderMarkdown, renderText } from "../markdown";
import { sentToday } from "../mail";
import { estimate, queueCampaign, rescheduleQueuedCampaign, sendBatch, validateScheduledAt } from "../campaigns";
import { mailConfig } from "../settings";
import { resolveConnectionRow, sendImmediateMessage } from "../delivery";
import {
  checkCampaignCategoryAllowed,
  checkNonConfigurableOverrides,
  checkSenderThroughAdapter,
  CONFIRMATION_OFF_WARNING_TEXT,
  createValidatedCategory,
  createValidatedLayout,
  createValidatedSender,
  deleteValidatedCategory,
  deleteValidatedLayout,
  deleteValidatedSender,
  deleteValidatedTemplate,
  getImportantComplaintStatus,
  IMPORTANT_WARNING_TEXT,
  renderLayout,
  renderTemplate,
  resolveEmailConfig,
  resumeImportantCategory,
  summarizeResolvedConfig,
  updateValidatedCategory,
  updateValidatedLayout,
  updateValidatedSender,
  upsertValidatedTemplate,
} from "../email-config";
import { revertConfigHistoryEntry } from "../admin-config-io";
import { resolvePageTexts } from "../pages";
import { buildMonitoringReport, normalizeWindow } from "../security-monitoring";
import {
  createProjectApiKey,
  deleteProjectApiKey,
  getProjectApiKey,
  listProjectApiKeys,
  revokeProjectApiKey,
  updateProjectApiKey,
} from "../send-api";

const SUB_STATUSES: SubscriberStatus[] = [
  "pending",
  "subscribed",
  "unsubscribed",
  "bounced",
  "complained",
];

const PROJECT_STATUSES = new Set<ProjectStatus>(["active", "paused", "archived"]);
const DAY_MS = 86_400_000;

function paging(url: URL): { limit: number; offset: number; page: number } {
  const limit = Math.min(Math.max(int(url.searchParams.get("limit"), 25), 1), 200);
  const page = Math.max(int(url.searchParams.get("page"), 1), 1);
  return { limit, offset: (page - 1) * limit, page };
}

function subscriberFilter(url: URL): SubscriberFilterInput {
  const filter: SubscriberFilterInput = {};
  const q = str(url.searchParams.get("query") ?? url.searchParams.get("q"), 120);
  if (q) filter.query = q;

  const status = str(url.searchParams.get("status"), 20);
  if (SUB_STATUSES.includes(status as SubscriberStatus)) filter.status = status as SubscriberStatus;

  const channel = str(url.searchParams.get("channel"), 20);
  if (channel === "stable" || channel === "beta") filter.channel = channel;

  const signupBuild = str(url.searchParams.get("signupBuild"), 20);
  if (["stable", "beta", "website", "unknown"].includes(signupBuild)) filter.signupBuild = signupBuild;

  const source = str(url.searchParams.get("source"), 20);
  if (["website", "linux", "windows", "android", "unknown"].includes(source)) filter.source = source;

  const platform = str(url.searchParams.get("platform"), 20);
  if (["linux", "windows", "android", "website"].includes(platform)) filter.platform = platform;

  const currentBuild = str(url.searchParams.get("currentBuild"), 20);
  if (["stable", "beta", "unknown"].includes(currentBuild)) filter.currentBuild = currentBuild;

  return filter;
}

export async function handleProjectAdmin(
  request: Request,
  env: Env,
  url: URL,
  project: ProjectRow,
  subPath: string,
  method: string,
  principal: AdminPrincipal = { kind: "session", scope: "admin", projectId: null },
): Promise<Response> {
  const db = scope(env, project.id);

  // --- email dashboard, project view (H17) ------------------------------
  if (subPath.startsWith("/email")) {
    const handled = await handleEmailAdmin(request, env, url, subPath, method, project.id, principal);
    if (handled) return handled;
    return fail("not_found", 404);
  }

  // --- sequences (Q1/Q3) -------------------------------------------------
  if (subPath === "/sequences" || subPath.startsWith("/sequences/")) {
    const handled = await handleSequencesAdmin(request, env, url, project, subPath, principal);
    if (handled) return handled;
    return fail("not_found", 404);
  }

  // --- project detail / update / archive ---------------------------------
  if (subPath === "" || subPath === "/") {
    if (method === "GET") return getProjectDetail(env, project, db);
    if (method === "PATCH") return patchProjectRoute(request, env, project, principal);
    if (method === "DELETE") return archiveProjectRoute(env, project);
    return fail("method_not_allowed", 405);
  }

  // --- hosts -------------------------------------------------------------
  if (subPath === "/hosts") {
    if (method === "GET") {
      const hosts = await listProjectHosts(env, project.id);
      return json({ ok: true, rows: hosts.map((h) => ({ host: h.host, is_primary: h.is_primary === 1 })) });
    }
    if (method === "POST") return addProjectHostRoute(request, env, project);
  }
  const hostMatch = /^\/hosts\/([^/]+)$/.exec(subPath);
  if (hostMatch && method === "DELETE") {
    const host = decodeURIComponent(hostMatch[1]!).trim().toLowerCase();
    const removed = await removeProjectHost(env, project.id, host);
    if (!removed) return fail("not_found", 404);
    await recordConfigHistory(env, {
      projectId: project.id,
      entity: "project_host",
      entityId: host,
      before: { host, project_id: project.id },
      after: null,
    });
    return ok({ host, deleted: true });
  }

  // --- overview & stats --------------------------------------------------
  if (subPath === "/overview" && method === "GET") return projectOverview(env, project, db, url);
  if (subPath === "/stats" && method === "GET") return projectOverview(env, project, db, url);

  // --- subscribers -------------------------------------------------------
  if (subPath === "/subscribers") {
    if (method === "GET") return projectSubscriberList(db, url);
    if (method === "POST") return createProjectSubscriber(env, request, db);
  }
  if (subPath === "/subscribers.csv" && method === "GET") return projectSubscriberCsv(project, db, url);
  const subMatch = /^\/subscribers\/([^/]+)$/.exec(subPath);
  if (subMatch) {
    const id = decodeURIComponent(subMatch[1]!);
    if (method === "PATCH") return patchProjectSubscriber(request, env, db, id);
    if (method === "DELETE") {
      const email = await db.deleteSubscriber(id);
      if (!email) return fail("not_found", 404);
      await finalizeProjectPersonErasure(env, project.id, email);
      return ok({ id, deleted: true });
    }
  }

  // --- senders -----------------------------------------------------------
  if (subPath === "/senders") {
    if (method === "GET") return json({ ok: true, rows: await db.listSenders() });
    if (method === "POST") return createSenderRoute(request, env, project.id);
  }
  const senderMatch = /^\/senders\/([a-z0-9][a-z0-9_-]{0,63})(\/check)?$/.exec(subPath);
  if (senderMatch) {
    const id = senderMatch[1]!;
    const action = senderMatch[2] ?? "";
    if (action === "" && method === "GET") {
      const row = await db.getSender(id);
      return row ? json({ ok: true, sender: row }) : fail("not_found", 404);
    }
    if (action === "" && method === "PATCH") return updateSenderRoute(request, env, project.id, id);
    if (action === "" && method === "DELETE") {
      const res = await deleteValidatedSender(env, project.id, id);
      if (!res.ok) return fail("not_found", 404);
      return ok({ id, deleted: true });
    }
    if (action === "/check" && method === "POST") {
      const outcome = await checkSenderThroughAdapter(env, project.id, id);
      if (outcome.notFound) return fail("not_found", 404);
      return json({ ok: outcome.ok, check: outcome });
    }
  }

  // --- categories --------------------------------------------------------
  if (subPath === "/categories") {
    if (method === "GET") return listCategoriesRoute(env, project.id, db);
    if (method === "POST") return createCategoryRoute(request, env, project.id);
  }
  const catMatch = /^\/categories\/([a-z0-9][a-z0-9_-]{0,63})(\/resume)?$/.exec(subPath);
  if (catMatch) {
    const id = catMatch[1]!;
    const action = catMatch[2] ?? "";
    if (action === "" && method === "GET") return getCategoryRoute(env, project.id, db, id);
    if (action === "" && method === "PATCH") return updateCategoryRoute(request, env, project.id, id, principal);
    if (action === "" && method === "DELETE") {
      const res = await deleteValidatedCategory(env, project.id, id);
      if (!res.ok) {
        return fail(res.notFound ? "not_found" : "validation_failed", res.notFound ? 404 : 409, {
          problems: res.problems,
        });
      }
      return ok({ id, deleted: true });
    }
    if (action === "/resume" && method === "POST") {
      const cat = await db.getCategory(id);
      if (!cat) return fail("not_found", 404);
      await resumeImportantCategory(env, project.id, id);
      const status = await getImportantComplaintStatus(env, project.id, id);
      return json({ ok: true, id, complaint_status: status });
    }
  }

  // --- layouts -----------------------------------------------------------
  if (subPath === "/layouts") {
    if (method === "GET") return json({ ok: true, rows: await db.listLayouts() });
    if (method === "POST") return createLayoutRoute(request, env, project.id);
  }
  const layoutMatch = /^\/layouts\/([a-z0-9][a-z0-9_-]{0,63})(\/preview)?$/.exec(subPath);
  if (layoutMatch) {
    const id = layoutMatch[1]!;
    const action = layoutMatch[2] ?? "";
    if (action === "" && method === "GET") {
      const row = await db.getLayout(id);
      return row ? json({ ok: true, layout: row }) : fail("not_found", 404);
    }
    if (action === "" && method === "PATCH") return updateLayoutRoute(request, env, project.id, id);
    if (action === "" && method === "DELETE") {
      const res = await deleteValidatedLayout(env, project.id, id);
      if (!res.ok) return fail("not_found", 404);
      return ok({ id, deleted: true });
    }
    if (action === "/preview" && method === "POST") return previewLayoutRoute(request, env, project, db, id);
  }

  // --- templates ---------------------------------------------------------
  if (subPath === "/templates" && method === "GET") {
    return json({ ok: true, rows: await db.listTemplates() });
  }
  const tplMatch = /^\/templates\/([a-z0-9][a-z0-9_-]{0,63})(\/preview|\/test)?$/.exec(subPath);
  if (tplMatch) {
    const categoryId = tplMatch[1]!;
    const action = tplMatch[2] ?? "";
    if (action === "" && method === "GET") {
      const row = await db.getTemplate(categoryId);
      return row ? json({ ok: true, template: row }) : fail("not_found", 404);
    }
    if (action === "" && method === "PUT") return upsertTemplateRoute(request, env, project.id, categoryId);
    if (action === "" && method === "DELETE") {
      const res = await deleteValidatedTemplate(env, project.id, categoryId);
      if (!res.ok) return fail("not_found", 404);
      return ok({ category_id: categoryId, deleted: true });
    }
    if (action === "/preview" && method === "POST") return previewTemplateRoute(request, env, project, db, categoryId);
    if (action === "/test" && method === "POST") return testTemplateRoute(request, env, project, db, categoryId);
  }

  // --- page texts --------------------------------------------------------
  if (subPath === "/pages") {
    if (method === "GET") return getPageTextsRoute(db, project);
    if (method === "PUT") return putPageTextsRoute(request, env, project, db);
  }
  const pageTextMatch = /^\/pages\/([a-z0-9_-]{1,40})\/([a-z0-9_.-]{1,64})$/.exec(subPath);
  if (pageTextMatch && method === "DELETE") {
    const page = pageTextMatch[1]!;
    const key = pageTextMatch[2]!;
    const existing = (await db.listPageTexts()).find((r) => r.page === page && r.key === key) ?? null;
    const deleted = await db.deletePageText(page, key);
    if (!deleted) return fail("not_found", 404);
    await recordConfigHistory(env, {
      projectId: project.id,
      entity: "page_text",
      entityId: `${page}:${key}`,
      before: existing,
      after: null,
    });
    return ok({ page, key, deleted: true });
  }

  // --- campaigns ---------------------------------------------------------
  if (subPath === "/campaigns") {
    if (method === "GET") return projectCampaignList(env, db, url);
    if (method === "POST") return createProjectCampaign(request, db);
  }
  const campMatch = /^\/campaigns\/([a-f0-9-]{36})(\/[a-z]+)?$/.exec(subPath);
  if (campMatch) {
    const id = campMatch[1]!;
    const action = campMatch[2] ?? "";
    if (action === "" && method === "GET") return getProjectCampaign(env, db, id);
    if (action === "" && method === "PATCH") return patchProjectCampaign(request, db, id, principal);
    if (action === "" && method === "DELETE") return deleteProjectCampaign(db, id);
    if (action === "/preview" && method === "POST") return previewProjectCampaign(request, env, project, db, id);
    if (action === "/test" && method === "POST") return testProjectCampaign(request, env, project, db, id);
    if (action === "/queue" && method === "POST") return queueProjectCampaign(request, env, db.projectId, id);
    if (action === "/batch" && method === "POST") return batchProjectCampaign(request, env, db.projectId, id);
    if (action === "/cancel" && method === "POST") return cancelProjectCampaign(db, id);
  }

  // --- re-confirm campaigns (11.5, S6) -----------------------------------
  if (subPath === "/reconfirm") {
    if (method === "GET") return listReconfirmCampaignsRoute(db);
    if (method === "POST") return createReconfirmCampaignRoute(request, env, project, db);
  }
  const reconfirmMatch = /^\/reconfirm\/([a-f0-9-]{36})(\/(?:finalize|cancel))?$/.exec(subPath);
  if (reconfirmMatch) {
    const id = reconfirmMatch[1]!;
    const action = reconfirmMatch[2] ?? "";
    if (action === "" && method === "GET") return getReconfirmCampaignRoute(db, id, url);
    if (action === "/finalize" && method === "POST") return finalizeReconfirmCampaignRoute(request, env, project, db, id);
    if (action === "/cancel" && method === "POST") return cancelReconfirmCampaignRoute(env, project, db, id);
  }

  // --- outbox ------------------------------------------------------------
  if (subPath === "/outbox") {
    if (method === "GET") {
      const rows = await db.listOutbox(50);
      const activeConn = await resolveConnectionRow(env, {
        projectConnectionId: parseProjectConfig(project.config).defaults.connection_id,
      });
      return json({ ok: true, rows, transport: activeConn.adapter });
    }
    if (method === "DELETE") {
      await db.clearOutbox();
      return ok({ cleared: true });
    }
  }
  const outboxMatch = /^\/outbox\/([a-zA-Z0-9_-]{1,64})$/.exec(subPath);
  if (outboxMatch && method === "GET") {
    const row = await db.getOutboxItem(outboxMatch[1]!);
    if (!row) return fail("not_found", 404);
    const redact = shouldRedactEmailTokens(principal);
    return json({
      ok: true,
      html: redact ? redactEmailBodyTokens(row.html) : row.html,
      text: redact ? redactEmailBodyTokens(row.text) : row.text,
      subject: row.subject,
      to_address: row.to_address,
      created_at: row.created_at,
    });
  }

  // --- project send API keys (F2-1, design/12-send-api.md) --------------
  if (subPath === "/send-keys") {
    if (method === "GET") {
      const rows = await listProjectApiKeys(env, project.id);
      return json({ ok: true, rows });
    }
    if (method === "POST") {
      const body = await readJson(request);
      if (!body) return fail("invalid_body");
      const res = await createProjectApiKey(env, project.id, {
        label: body.label,
        categories: body.categories,
        ...(body.permissions !== undefined ? { permissions: body.permissions } : {}),
      });
      if (!res.ok) {
        return fail(res.problems[0]?.code ?? "validation_failed", 400, { problems: res.problems });
      }
      return json({ ok: true, api_key: res.apiKey, key: res.key }, 201);
    }
  }
  const sendKeyMatch = /^\/send-keys\/([a-f0-9-]{36})(\/revoke)?$/.exec(subPath);
  if (sendKeyMatch) {
    const keyId = sendKeyMatch[1]!;
    const action = sendKeyMatch[2] ?? "";
    if (action === "" && method === "GET") {
      const apiKey = await getProjectApiKey(env, project.id, keyId);
      return apiKey ? json({ ok: true, api_key: apiKey }) : fail("not_found", 404);
    }
    if (action === "" && method === "PATCH") {
      const body = await readJson(request);
      if (!body) return fail("invalid_body");
      const res = await updateProjectApiKey(env, project.id, keyId, {
        ...(body.label !== undefined ? { label: body.label } : {}),
        ...(body.categories !== undefined ? { categories: body.categories } : {}),
        ...(body.permissions !== undefined ? { permissions: body.permissions } : {}),
      });
      if (!res.ok) {
        const status = res.notFound ? 404 : res.revoked ? 409 : 400;
        return fail(res.problems[0]?.code ?? "validation_failed", status, { problems: res.problems });
      }
      return json({ ok: true, api_key: res.apiKey });
    }
    if (action === "" && method === "DELETE") {
      const deleted = await deleteProjectApiKey(env, project.id, keyId);
      return deleted ? ok({ id: keyId, deleted: true }) : fail("not_found", 404);
    }
    if (action === "/revoke" && method === "POST") {
      const res = await revokeProjectApiKey(env, project.id, keyId);
      if (!res.ok) return fail("not_found", 404);
      return json({ ok: true, api_key: res.apiKey });
    }
  }

  // --- project-scoped suppressions ---------------------------------------
  if (subPath === "/suppressions" && method === "GET") {
    const { limit, offset, page } = paging(url);
    const query = str(url.searchParams.get("query"), 120) || undefined;
    const reason = str(url.searchParams.get("reason"), 20) || undefined;
    const res = await db.listProjectSuppressions({ query, reason, limit, offset });
    return json({ ok: true, page, limit, total: res.total, rows: res.rows });
  }

  // --- project-scoped history & revert -----------------------------------
  if (subPath === "/history" && method === "GET") {
    const { limit, offset, page } = paging(url);
    const entity = str(url.searchParams.get("entity"), 40) || undefined;
    const res = await listConfigHistoryPaged(env, { projectId: project.id, entity, limit, offset });
    return json({ ok: true, page, limit, total: res.total, rows: res.rows });
  }
  const revertMatch = /^\/history\/(\d+)\/revert$/.exec(subPath);
  if (revertMatch && method === "POST") {
    const entryId = Number.parseInt(revertMatch[1]!, 10);
    const res = await revertConfigHistoryEntry(env, entryId, { expectedProjectId: project.id });
    if (!res.ok) return fail(res.code, res.status, res.message ? { message: res.message } : {});
    return json(res);
  }

  // --- project diagnostics -----------------------------------------------
  if (subPath === "/blocked-origins" && method === "GET") {
    const limit = Math.min(Math.max(int(url.searchParams.get("limit"), 50), 1), 200);
    return json({ ok: true, rows: await db.listBlockedOrigins(limit) });
  }
  if (subPath === "/public-requests" && method === "GET") {
    const limit = Math.min(Math.max(int(url.searchParams.get("limit"), 20), 1), 100);
    return json({ ok: true, rows: await db.listPublicRequests(limit) });
  }

  // --- security monitoring (S5, 17.3) ------------------------------------
  if (subPath === "/security/monitoring" && method === "GET") {
    const hours = normalizeWindow(url.searchParams.get("hours"));
    const attack = await getProjectAttackModeStatus(env, project.id, parseProjectConfig(project.config));
    const report = await buildMonitoringReport(db, hours, { attackActive: attack.active });
    return json({ ok: true, project_id: project.id, ...report, attack_mode: attack });
  }

  // --- project attack mode alias -----------------------------------------
  if (subPath === "/security/attack-mode") {
    if (method === "GET") {
      const status = await getProjectAttackModeStatus(env, project.id, parseProjectConfig(project.config));
      return json({ ok: true, attack_mode: status });
    }
    if (method === "PUT") {
      const body = await readJson(request);
      if (!body) return fail("invalid_body");
      if (typeof body.manual !== "boolean") return fail("invalid_manual_flag", 400);
      const status = await setManualAttackMode(env, project.id, body.manual, {
        resetAuto: body.reset_auto === true,
      });
      return json({ ok: true, attack_mode: status });
    }
  }

  return fail("not_found", 404);
}

// --- project handlers ----------------------------------------------------

type ProjectWarning = { code: string; message: string };

async function computeProjectWarnings(env: Env, projectId: string): Promise<ProjectWarning[]> {
  const warnings: ProjectWarning[] = [];
  const emailCfg = await resolveEmailConfig(env, projectId, "confirm");
  if (!emailCfg.sender.value) {
    warnings.push({
      code: "no_sender",
      message: "No sender: confirmation emails cannot be sent",
    });
    return warnings;
  }
  try {
    await resolveConnectionRow(env, {
      senderConnectionId: emailCfg.sender.value.connection_id,
      projectConnectionId: emailCfg.connection.value?.id ?? null,
    });
  } catch {
    warnings.push({
      code: "no_connection",
      message: "No mail connection: confirmation emails cannot be sent",
    });
  }
  return warnings;
}

async function getProjectDetail(env: Env, project: ProjectRow, db: ProjectScope): Promise<Response> {
  const cfg = parseProjectConfig(project.config);
  const [hosts, instConfirm, stats, warnings] = await Promise.all([
    listProjectHosts(env, project.id),
    getInstanceDefault(env, "confirmation"),
    db.overviewStats(new Date(Date.now() - 29 * DAY_MS).toISOString().slice(0, 10)),
    computeProjectWarnings(env, project.id),
  ]);
  const effectiveConfirmation = resolveEffectiveConfirmationFromConfig(instConfirm, cfg);
  return json({
    ok: true,
    project: {
      id: project.id,
      name: project.name,
      status: project.status,
      config: cfg,
      hosts: hosts.map((h) => ({ host: h.host, is_primary: h.is_primary === 1 })),
      effective_confirmation: effectiveConfirmation,
      effective_confirmation_summary: formatConfirmationSummary(effectiveConfirmation),
      warnings,
      counts: {
        subscribed: stats.counts?.subscribed ?? 0,
        pending: stats.counts?.pending ?? 0,
        unsubscribed: stats.counts?.unsubscribed ?? 0,
      },
      created_at: project.created_at,
      updated_at: project.updated_at,
    },
  });
}

async function patchProjectRoute(
  request: Request,
  env: Env,
  project: ProjectRow,
  principal: AdminPrincipal,
): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const nonConf = checkNonConfigurableOverrides(body);
  if (nonConf.length) return fail("non_configurable_field", 400, { problems: nonConf });

  const patch: { name?: string; status?: ProjectStatus; config?: string } = {};
  if (body.name !== undefined) {
    const name = str(body.name, 120);
    if (!name) return fail("invalid_name", 400);
    patch.name = name;
  }
  if (body.status !== undefined) {
    const status = str(body.status, 20) as ProjectStatus;
    if (!PROJECT_STATUSES.has(status)) return fail("invalid_status", 400);
    if (!scopeSatisfies(principal.scope, "admin")) {
      return fail("insufficient_scope", 403, {
        required_scope: "admin",
        token_scope: principal.scope,
        detail: "changing project status requires admin scope",
      });
    }
    if (project.id === DEFAULT_PROJECT_ID && status === "archived") {
      return fail("cannot_archive_default", 409);
    }
    patch.status = status;
  }

  let warning: string | undefined;
  let attackFallbackWarning: string | undefined;
  const warnings: string[] = [];
  const autoProtections: { turnstile_mode_set?: "always"; welcome_enabled?: boolean } = {};
  const instConfirm = normalizeInstanceConfirmation(await getInstanceDefault(env, "confirmation"));

  if (body.config !== undefined) {
    const currentCfg = parseProjectConfig(project.config);
    const merged =
      body.config && typeof body.config === "object" && !Array.isArray(body.config)
        ? { ...currentCfg, ...(body.config as Record<string, unknown>) }
        : body.config;
    const validated = validateProjectConfig(merged);
    if (!validated.ok) return fail("invalid_config", 400, { errors: validated.errors });

    if (
      !scopeSatisfies(principal.scope, "admin") &&
      projectConfigChangesRequireAdmin(
        currentCfg as unknown as Record<string, unknown>,
        validated.value as unknown as Record<string, unknown>,
      )
    ) {
      return fail("insufficient_scope", 403, {
        required_scope: "admin",
        token_scope: principal.scope,
        detail: "changing project security, CORS, signup, quota, confirmation, or Turnstile settings requires admin scope",
      });
    }

    const beforeEff = resolveEffectiveConfirmationFromConfig(instConfirm, currentCfg);
    const afterEff = resolveEffectiveConfirmationFromConfig(instConfirm, validated.value);
    const transitions = detectConfirmationTransitions(
      beforeEff,
      afterEff,
      currentCfg.confirmation.attack_fallback,
      validated.value.confirmation.attack_fallback,
    );

    if (
      (transitions.anyTurnedOff || transitions.attackFallbackTurnedOff) &&
      !scopeSatisfies(principal.scope, "admin")
    ) {
      return fail("insufficient_scope", 403, {
        required_scope: "admin",
        token_scope: principal.scope,
        detail: "changing confirmation or attack fallback requires admin scope",
      });
    }

    const explicitTurnstileMode =
      body.config &&
      typeof body.config === "object" &&
      !Array.isArray(body.config) &&
      (body.config as Record<string, unknown>).turnstile &&
      typeof (body.config as Record<string, unknown>).turnstile === "object" &&
      ((body.config as Record<string, unknown>).turnstile as Record<string, unknown>).mode !== undefined;

    if (transitions.anyTurnedOff) {
      warning = CONFIRMATION_OFF_WARNING_TEXT;
      warnings.push(CONFIRMATION_OFF_WARNING_TEXT);
      if (transitions.webTurnedOff && !explicitTurnstileMode && validated.value.turnstile?.mode !== "always") {
        validated.value.turnstile = {
          ...(validated.value.turnstile ?? { mode: "always", site_key: null, allowed_hostnames: [] }),
          mode: "always",
        };
        autoProtections.turnstile_mode_set = "always";
      }
      if (body.enable_welcome !== false) {
        const projDb = scope(env, project.id);
        if (await ensureWelcomeCategoryEnabled(projDb)) {
          autoProtections.welcome_enabled = true;
        }
      }
    }

    if (transitions.attackFallbackTurnedOff) {
      attackFallbackWarning = ATTACK_FALLBACK_OFF_WARNING_TEXT;
      warnings.push(ATTACK_FALLBACK_OFF_WARNING_TEXT);
      if (!warning) warning = ATTACK_FALLBACK_OFF_WARNING_TEXT;
    }

    patch.config = JSON.stringify(validated.value);
  }

  // Optional hosts replacement (admin scope only — primary host is used in background email links)
  let hostsToReplace: { host: string; isPrimary: boolean }[] | undefined;
  if (body.hosts !== undefined) {
    if (!scopeSatisfies(principal.scope, "admin")) {
      return fail("insufficient_scope", 403, {
        required_scope: "admin",
        token_scope: principal.scope,
      });
    }
    if (!Array.isArray(body.hosts)) return fail("invalid_hosts", 400);
    hostsToReplace = [];
    const seenHosts = new Set<string>();
    for (const rawH of body.hosts) {
      const rawHost =
        typeof rawH === "string"
          ? rawH
          : rawH && typeof rawH === "object"
            ? (rawH as Record<string, unknown>).host
            : null;
      const host = normalizeBareHostname(rawHost);
      if (!host || seenHosts.has(host)) return fail("invalid_host", 400);
      seenHosts.add(host);
      const existingHost = await getProjectHost(env, host);
      if (existingHost && existingHost.project_id !== project.id) {
        return fail("host_taken", 409, { host });
      }
      hostsToReplace.push({
        host,
        isPrimary: Boolean(rawH && typeof rawH === "object" && (rawH as Record<string, unknown>).is_primary),
      });
    }
  }

  if (!patch.name && !patch.status && !patch.config && hostsToReplace === undefined) {
    return fail("nothing_to_update", 400);
  }

  const updated = (await updateProject(env, project.id, patch))!;
  if (hostsToReplace !== undefined) {
    await replaceProjectHosts(env, project.id, hostsToReplace);
  }
  await recordConfigHistory(env, {
    projectId: project.id,
    entity: "project",
    entityId: project.id,
    before: project,
    after: updated,
  });

  const hosts = await listProjectHosts(env, project.id);
  const updatedCfg = parseProjectConfig(updated.config);
  const effectiveAfter = resolveEffectiveConfirmationFromConfig(instConfirm, updatedCfg);
  const hasAutoProtections = Object.keys(autoProtections).length > 0;
  return json({
    ok: true,
    ...(warning ? { warning } : {}),
    ...(attackFallbackWarning ? { attack_fallback_warning: attackFallbackWarning } : {}),
    ...(warnings.length ? { warnings } : {}),
    ...(hasAutoProtections ? { auto_protections: autoProtections } : {}),
    project: {
      id: updated.id,
      name: updated.name,
      status: updated.status,
      config: updatedCfg,
      hosts: hosts.map((h) => ({ host: h.host, is_primary: h.is_primary === 1 })),
      effective_confirmation: effectiveAfter,
      effective_confirmation_summary: formatConfirmationSummary(effectiveAfter),
      created_at: updated.created_at,
      updated_at: updated.updated_at,
    },
  });
}

async function archiveProjectRoute(env: Env, project: ProjectRow): Promise<Response> {
  if (project.id === DEFAULT_PROJECT_ID) return fail("cannot_archive_default", 409);
  const updated = (await updateProject(env, project.id, { status: "archived" }))!;
  await recordConfigHistory(env, {
    projectId: project.id,
    entity: "project",
    entityId: project.id,
    before: project,
    after: updated,
  });
  return ok({ id: project.id, status: updated.status });
}

async function addProjectHostRoute(request: Request, env: Env, project: ProjectRow): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const host = normalizeBareHostname(body.host);
  if (!host) return fail("invalid_host", 400);
  const existing = await getProjectHost(env, host);
  if (existing && existing.project_id !== project.id) return fail("host_taken", 409, { host });
  const isPrimary = Boolean(body.is_primary);
  const saved = await addProjectHost(env, host, project.id, isPrimary);
  if (!saved) return fail("host_taken", 409, { host });
  await recordConfigHistory(env, {
    projectId: project.id,
    entity: "project_host",
    entityId: host,
    before: existing,
    after: { host, project_id: project.id, is_primary: isPrimary ? 1 : 0 },
  });
  return json({ ok: true, host, is_primary: isPrimary }, 201);
}

// --- overview & stats ----------------------------------------------------

async function projectOverview(env: Env, project: ProjectRow, db: ProjectScope, url: URL): Promise<Response> {
  const days = Math.min(Math.max(int(url.searchParams.get("days"), 30), 7), 90);
  const since = new Date(Date.now() - (days - 1) * DAY_MS).toISOString().slice(0, 10);

  const [stats, consentSplit, sent, config, attackMode, warnings] = await Promise.all([
    db.overviewStats(since),
    db.consentSplit(),
    sentToday(env),
    mailConfig(env),
    getProjectAttackModeStatus(env, project.id, parseProjectConfig(project.config)),
    computeProjectWarnings(env, project.id),
  ]);

  const map = new Map(stats.series.map((r) => [r.day, r.n]));
  const outSeries: { day: string; n: number }[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(Date.now() - i * DAY_MS).toISOString().slice(0, 10);
    outSeries.push({ day, n: map.get(day) ?? 0 });
  }

  const subscribed = stats.counts?.subscribed ?? 0;
  const skippedN = stats.skippedInstalls;
  return json({
    ok: true,
    project_id: project.id,
    days,
    cards: {
      subscribed,
      pending: stats.counts?.pending ?? 0,
      skipped: stats.promptEvents?.shown ? skippedN : null,
      totalReached: stats.promptEvents?.shown ? subscribed + skippedN : subscribed,
      betaPreference: stats.counts?.beta_pref ?? 0,
      betaSignups: stats.counts?.beta_signup ?? 0,
      betaCurrent: stats.currentBeta,
      unsubscribed: stats.counts?.unsubscribed ?? 0,
      bounced: stats.counts?.bounced ?? 0,
      complained: stats.counts?.complained ?? 0,
      website: stats.counts?.website ?? 0,
    },
    funnel: {
      promptShown: stats.promptEvents?.shown ?? 0,
      deferredOrNever: stats.promptEvents?.skipped ?? 0,
      subscribedEvents: stats.promptEvents?.subscribed ?? 0,
    },
    series: outSeries,
    platforms: stats.platforms,
    byBuild: stats.byBuild,
    consentSplit,
    recent: stats.recentCampaigns,
    sending: { sentToday: sent, dailyLimit: config.dailySendLimit },
    attackMode,
    warnings,
  });
}

// --- subscribers ---------------------------------------------------------

async function projectSubscriberList(db: ProjectScope, url: URL): Promise<Response> {
  const { limit, offset, page } = paging(url);
  const filter = subscriberFilter(url);
  const { total, rows } = await db.listSubscribers(filter, limit, offset);
  return json({
    ok: true,
    page,
    limit,
    total,
    rows: await db.decorateSubscribers(rows),
  });
}

async function createProjectSubscriber(env: Env, request: Request, db: ProjectScope): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const email = normalizeEmail(body.email);
  if (!email) return fail("invalid_email", 400);
  const existing = await db.subscriberByEmail(email);
  if (existing) return fail("subscriber_exists", 409);
  // A suppressed or erased address must never come back as a subscriber (security verify 6, R6-L1).
  if (await isSuppressed(env, email)) return fail("suppressed", 409);

  const channel = str(body.channel, 10) === "beta" ? "beta" : "stable";
  const status = (SUB_STATUSES.includes(str(body.status, 20) as SubscriberStatus)
    ? str(body.status, 20)
    : "subscribed") as SubscriberStatus;
  const at = now();
  const id = uuid();
  await db.createSubscriber({
    id,
    email,
    name: normalizeName(body.name),
    status,
    channel,
    signupBuildChannel: "unknown",
    source: "admin",
    signupVersion: null,
    confirmHash: null,
    confirmExpiresAt: null,
    confirmedAt: status === "subscribed" ? at : null,
    consentMethod: "admin",
    consentSource: "admin",
    consentAt: at,
    at,
  });
  return json({ ok: true, id }, 201);
}

const PROJECT_CSV_COLUMNS = [
  "email",
  "name",
  "status",
  "wants",
  "signed_up_from",
  "signup_version",
  "source",
  "platforms",
  "consent_method",
  "consent_source",
  "consent_at",
  "consent_text_version",
  "created_at",
  "confirmed_at",
  "unsubscribed_at",
] as const;

async function projectSubscriberCsv(project: ProjectRow, db: ProjectScope, url: URL): Promise<Response> {
  const filter = subscriberFilter(url);
  const { rows } = await db.listSubscribers(filter, 10_000, 0);
  const views = await db.decorateSubscribers(rows);
  const lines = [PROJECT_CSV_COLUMNS.join(",")];
  for (const v of views) {
    lines.push(
      [
        v.email,
        v.name ?? "",
        v.status,
        v.channel,
        v.signup_build_channel,
        v.signup_version ?? "",
        v.source,
        v.platforms.map((p) => `${p.platform}${p.version ? ` ${p.version}` : ""}`).join(" | "),
        v.consent_method,
        v.consent_source,
        v.consent_at ?? "",
        v.consent_text_version ?? "",
        v.created_at,
        v.confirmed_at ?? "",
        v.unsubscribed_at ?? "",
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return new Response(`${lines.join("\n")}\n`, {
    headers: {
      ...CSV_SECURITY_HEADERS,
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="bydel-${project.id}-subscribers-${new Date()
        .toISOString()
        .slice(0, 10)}.csv"`,
    },
  });
}

async function patchProjectSubscriber(request: Request, env: Env, db: ProjectScope, id: string): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const sub = await db.subscriberById(id);
  if (!sub) return fail("not_found", 404);

  const at = now();
  const patch: { name?: string | null; channel?: "stable" | "beta"; status?: SubscriberStatus; at: string } = {
    at,
  };
  if (body.name !== undefined) patch.name = normalizeName(body.name);
  if (body.channel !== undefined) {
    const channel = str(body.channel, 10);
    if (channel !== "stable" && channel !== "beta") return fail("invalid_channel");
    patch.channel = channel;
  }
  if (body.status !== undefined) {
    const status = str(body.status, 20) as SubscriberStatus;
    if (!SUB_STATUSES.includes(status)) return fail("invalid_status");
    patch.status = status;
  }
  // A suppressed or erased address must never be flipped back to subscribed (security verify 7, R7-L1).
  if (patch.status === "subscribed" && (await isSuppressed(env, sub.email))) {
    return fail("suppressed", 409);
  }
  const updated = await db.updateSubscriberFields(id, patch);
  if (!updated) return fail("nothing_to_update");

  if (patch.status === "unsubscribed" && sub.status !== "unsubscribed") {
    await onSubscriberUnsubscribed(env, db.projectId, id, at);
  }
  if (patch.channel && patch.channel !== sub.channel) {
    await onSubscriberChannelChanged(env, db.projectId, id, sub.channel, patch.channel, at);
  }
  return ok({ id });
}

// --- senders -------------------------------------------------------------

async function createSenderRoute(request: Request, env: Env, projectId: string): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const res = await createValidatedSender(env, projectId, {
    ...body,
    id: str(body.id, 64),
    label: str(body.label, 100),
    fromName: str(body.from_name ?? body.fromName, 100),
    fromAddress: str(body.from_address ?? body.fromAddress, LIMITS.email),
    replyTo: body.reply_to !== undefined ? (body.reply_to === null ? null : str(body.reply_to, LIMITS.email)) : undefined,
    connectionId:
      body.connection_id !== undefined
        ? body.connection_id === null
          ? null
          : str(body.connection_id, 64)
        : undefined,
    route: body.route !== undefined ? (body.route === null ? null : str(body.route, 120)) : undefined,
  });
  if (!res.ok) return fail("validation_failed", 400, { problems: res.problems });
  return json({ ok: true, sender: res.sender }, 201);
}

async function updateSenderRoute(request: Request, env: Env, projectId: string, id: string): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const res = await updateValidatedSender(env, projectId, id, {
    ...body,
    label: body.label !== undefined ? str(body.label, 100) : undefined,
    fromName:
      body.from_name !== undefined || body.fromName !== undefined
        ? str(body.from_name ?? body.fromName, 100)
        : undefined,
    fromAddress:
      body.from_address !== undefined || body.fromAddress !== undefined
        ? str(body.from_address ?? body.fromAddress, LIMITS.email)
        : undefined,
    replyTo:
      body.reply_to !== undefined
        ? body.reply_to === null
          ? null
          : str(body.reply_to, LIMITS.email)
        : undefined,
    connectionId:
      body.connection_id !== undefined
        ? body.connection_id === null
          ? null
          : str(body.connection_id, 64)
        : undefined,
    route: body.route !== undefined ? (body.route === null ? null : str(body.route, 120)) : undefined,
  });
  if (!res.ok) {
    return fail(res.notFound ? "not_found" : "validation_failed", res.notFound ? 404 : 400, {
      problems: res.problems,
    });
  }
  return json({ ok: true, sender: res.sender });
}

// --- categories ----------------------------------------------------------

async function listCategoriesRoute(env: Env, projectId: string, db: ProjectScope): Promise<Response> {
  const rows = await db.listCategories();
  const out = [];
  for (const cat of rows) {
    const resolved = await resolveEmailConfig(env, projectId, cat.id);
    const complaintStatus =
      cat.type === "important" ? await getImportantComplaintStatus(env, projectId, cat.id) : undefined;
    out.push({
      ...cat,
      enabled: cat.enabled === 1,
      builtin: cat.builtin === 1,
      resolved: summarizeResolvedConfig(resolved),
      ...(complaintStatus ? { complaint_status: complaintStatus } : {}),
    });
  }
  return json({ ok: true, rows: out });
}

async function getCategoryRoute(env: Env, projectId: string, db: ProjectScope, id: string): Promise<Response> {
  const cat = await db.getCategory(id);
  if (!cat) return fail("not_found", 404);
  const resolved = await resolveEmailConfig(env, projectId, cat.id);
  const complaintStatus =
    cat.type === "important" ? await getImportantComplaintStatus(env, projectId, cat.id) : undefined;
  return json({
    ok: true,
    category: {
      ...cat,
      enabled: cat.enabled === 1,
      builtin: cat.builtin === 1,
      resolved: summarizeResolvedConfig(resolved),
      ...(complaintStatus ? { complaint_status: complaintStatus } : {}),
    },
  });
}

async function createCategoryRoute(request: Request, env: Env, projectId: string): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const res = await createValidatedCategory(env, projectId, {
    ...body,
    id: str(body.id, 64),
    type: str(body.type, 20) as CategoryType,
    label: str(body.label, 100),
    description: body.description !== undefined ? str(body.description, 400) : undefined,
    enabled: body.enabled !== undefined ? Boolean(body.enabled) : undefined,
    senderId:
      body.sender_id !== undefined ? (body.sender_id === null ? null : str(body.sender_id, 64)) : undefined,
    replyTo: body.reply_to !== undefined ? (body.reply_to === null ? null : str(body.reply_to, LIMITS.email)) : undefined,
    layoutId:
      body.layout_id !== undefined ? (body.layout_id === null ? null : str(body.layout_id, 64)) : undefined,
    defaultAudience:
      body.default_audience !== undefined
        ? body.default_audience === null
          ? null
          : str(body.default_audience, 32)
        : undefined,
    dailyShare:
      body.daily_share !== undefined
        ? body.daily_share === null
          ? null
          : Number(body.daily_share)
        : undefined,
    priority: body.priority !== undefined ? (str(body.priority, 20) as Priority) : undefined,
  });
  if (!res.ok) return fail("validation_failed", 400, { problems: res.problems });
  const resolved = await resolveEmailConfig(env, projectId, res.category.id);
  return json(
    {
      ok: true,
      ...(res.warning ? { warning: res.warning } : {}),
      category: {
        ...res.category,
        enabled: res.category.enabled === 1,
        builtin: res.category.builtin === 1,
        resolved: summarizeResolvedConfig(resolved),
      },
    },
    201,
  );
}

async function updateCategoryRoute(
  request: Request,
  env: Env,
  projectId: string,
  id: string,
  principal: AdminPrincipal,
): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const isAdmin = scopeSatisfies(principal.scope, "admin");
  const requestedType = body.type !== undefined ? (str(body.type, 20) as CategoryType) : undefined;
  if (!isAdmin && requestedType === "important") {
    const existing = await scope(env, projectId).getCategory(id);
    if (existing && existing.type === "topic") {
      return fail("insufficient_scope", 403, {
        required_scope: "admin",
        token_scope: principal.scope,
        detail: "Retyping a topic category to important requires admin scope.",
      });
    }
  }
  const res = await updateValidatedCategory(
    env,
    projectId,
    id,
    {
      ...body,
      type: requestedType,
      label: body.label !== undefined ? str(body.label, 100) : undefined,
      description: body.description !== undefined ? str(body.description, 400) : undefined,
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : undefined,
      senderId:
        body.sender_id !== undefined ? (body.sender_id === null ? null : str(body.sender_id, 64)) : undefined,
      replyTo:
        body.reply_to !== undefined
          ? body.reply_to === null
            ? null
            : str(body.reply_to, LIMITS.email)
          : undefined,
      layoutId:
        body.layout_id !== undefined ? (body.layout_id === null ? null : str(body.layout_id, 64)) : undefined,
      defaultAudience:
        body.default_audience !== undefined
          ? body.default_audience === null
            ? null
            : str(body.default_audience, 32)
          : undefined,
      dailyShare:
        body.daily_share !== undefined
          ? body.daily_share === null
            ? null
            : Number(body.daily_share)
          : undefined,
      priority: body.priority !== undefined ? (str(body.priority, 20) as Priority) : undefined,
    },
    { confirmTypeChange: isAdmin && body.confirm_type_change === true },
  );
  if (!res.ok) {
    if (res.notFound) return fail("not_found", 404);
    if (res.confirmationRequired) {
      return fail("confirmation_required", 409, {
        opted_out_count: res.optedOutCount,
        warning: res.warning,
        problems: res.problems,
      });
    }
    return fail("validation_failed", 400, { problems: res.problems });
  }
  const resolved = await resolveEmailConfig(env, projectId, res.category.id);
  return json({
    ok: true,
    ...(res.warning ? { warning: res.warning } : {}),
    category: {
      ...res.category,
      enabled: res.category.enabled === 1,
      builtin: res.category.builtin === 1,
      resolved: summarizeResolvedConfig(resolved),
    },
  });
}

// --- layouts -------------------------------------------------------------

async function createLayoutRoute(request: Request, env: Env, projectId: string): Promise<Response> {
  const body = await readJson(request, JSON_BODY_CONTENT_MAX_BYTES);
  if (!body) return fail("invalid_body");
  const res = await createValidatedLayout(env, projectId, {
    ...body,
    id: str(body.id, 64),
    name: str(body.name, 100),
    html: typeof body.html === "string" ? body.html : "",
    text: typeof body.text === "string" ? body.text : "",
    requireUnsubscribeAndFooter: body.require_unsubscribe_and_footer === true,
  });
  if (!res.ok) return fail("validation_failed", 400, { problems: res.problems });
  return json({ ok: true, layout: res.layout }, 201);
}

async function updateLayoutRoute(request: Request, env: Env, projectId: string, id: string): Promise<Response> {
  const body = await readJson(request, JSON_BODY_CONTENT_MAX_BYTES);
  if (!body) return fail("invalid_body");
  const res = await updateValidatedLayout(env, projectId, id, {
    ...body,
    name: body.name !== undefined ? str(body.name, 100) : undefined,
    html: body.html !== undefined ? String(body.html) : undefined,
    text: body.text !== undefined ? String(body.text) : undefined,
  });
  if (!res.ok) {
    return fail(res.notFound ? "not_found" : "validation_failed", res.notFound ? 404 : 400, {
      problems: res.problems,
    });
  }
  return json({ ok: true, layout: res.layout });
}

async function previewLayoutRoute(
  request: Request,
  env: Env,
  project: ProjectRow,
  db: ProjectScope,
  id: string,
): Promise<Response> {
  const layout = await db.getLayout(id);
  if (!layout) return fail("not_found", 404);
  const body = (await readJson(request, JSON_BODY_CONTENT_MAX_BYTES)) ?? {};
  const cfg = parseProjectConfig(project.config);
  const origin = effectivePublicOrigin(env, (await getInstance(env))?.public_url);
  const sampleMd = typeof body.body_md === "string" && body.body_md.trim() ? body.body_md : "Hello from **preview**.";
  const rendered = renderLayout(
    {
      html: typeof body.html === "string" ? body.html : layout.html,
      text: typeof body.text === "string" ? body.text : layout.text,
    },
    {
      subject: str(body.subject, LIMITS.subject) || "Preview subject",
      preheader: str(body.preheader, LIMITS.preview) || "Preview text",
      contentHtml: renderMarkdown(sampleMd),
      contentText: renderText(sampleMd),
      unsubscribeUrl: `${origin}/p/${project.id}/unsubscribe?t=preview`,
      manageUrl: `${origin}/p/${project.id}/manage?t=preview`,
      topicUnsubscribeUrl: `${origin}/p/${project.id}/unsubscribe?t=preview&topic=updates`,
      footerAddress: cfg.brand.footer_address || "123 Example St",
      brand: {
        wordmark: cfg.brand.wordmark || project.name,
        site_url: cfg.brand.site_url || origin,
        privacy_url: cfg.brand.privacy_url || `${origin}/privacy`,
        footer_address: cfg.brand.footer_address || "123 Example St",
      },
      subscriber: {
        name: str(body.name, LIMITS.name) || "Alex",
        email: "alex@example.com",
        channel: "stable",
      },
    },
  );
  return json({ ok: true, html: rendered.html, text: rendered.text });
}

// --- templates -----------------------------------------------------------

async function upsertTemplateRoute(
  request: Request,
  env: Env,
  projectId: string,
  categoryId: string,
): Promise<Response> {
  const body = await readJson(request, JSON_BODY_CONTENT_MAX_BYTES);
  if (!body) return fail("invalid_body");
  const res = await upsertValidatedTemplate(env, projectId, {
    ...body,
    categoryId,
    subject: typeof body.subject === "string" ? body.subject : "",
    preheader: typeof body.preheader === "string" ? body.preheader : "",
    bodyMd: typeof body.body_md === "string" ? body.body_md : "",
  });
  if (!res.ok) {
    return fail(res.notFound ? "not_found" : "validation_failed", res.notFound ? 404 : 400, {
      problems: res.problems,
    });
  }
  return json({ ok: true, template: res.template });
}

function extractPreviewVars(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[k] = String(v);
    }
  }
  return out;
}

async function previewTemplateRoute(
  request: Request,
  env: Env,
  project: ProjectRow,
  db: ProjectScope,
  categoryId: string,
): Promise<Response> {
  const cat = await db.getCategory(categoryId);
  if (!cat) return fail("not_found", 404);
  const tpl = await db.getTemplate(categoryId);
  const body = (await readJson(request, JSON_BODY_CONTENT_MAX_BYTES)) ?? {};
  const resolved = await resolveEmailConfig(env, project.id, categoryId);
  const cfg = resolved.projectConfig;
  const origin = effectivePublicOrigin(env, (await getInstance(env))?.public_url);
  const allowVars = cat.type === "transactional";
  const previewVars = allowVars ? (extractPreviewVars(body.vars) ?? {}) : undefined;

  // No custom confirmation template and nothing typed yet: preview the built-in confirmation email,
  // which is what subscribers get today ("Bydel uses its built-in wording").
  const typed = ["subject", "preheader", "body_md"].some((k) => typeof body[k] === "string" && (body[k] as string).trim() !== "");
  if (!tpl && !typed && categoryId === "confirm") {
    const builtin = renderBuiltinConfirmEmail({
      wordmark: cfg.brand.wordmark || project.name,
      confirmUrl: `${origin}/p/${project.id}/subscribe/confirm?t=preview`,
      footerAddress: cfg.brand.footer_address || "",
    });
    return json({
      ok: true,
      builtin: true,
      subject: builtin.subject,
      preheader: "",
      html: builtin.html,
      text: builtin.text,
      resolved: summarizeResolvedConfig(resolved),
    });
  }

  let renderedTpl: ReturnType<typeof renderTemplate>;
  try {
    renderedTpl = renderTemplate(
      {
        subject: typeof body.subject === "string" ? body.subject : tpl?.subject ?? `${cat.label} preview`,
        preheader: typeof body.preheader === "string" ? body.preheader : tpl?.preheader ?? "",
        body_md: typeof body.body_md === "string" ? body.body_md : tpl?.body_md ?? "Nothing written yet.",
      },
      {
        brand: {
          wordmark: cfg.brand.wordmark || project.name,
          site_url: cfg.brand.site_url || origin,
          privacy_url: cfg.brand.privacy_url || `${origin}/privacy`,
          footer_address: cfg.brand.footer_address || "123 Example St",
        },
        subscriber: {
          name: str(body.name, LIMITS.name) || "Alex",
          email: "alex@example.com",
          channel: "stable",
        },
        confirmUrl: `${origin}/p/${project.id}/subscribe/confirm?t=preview`,
        manageUrl: `${origin}/p/${project.id}/manage?t=preview`,
        unsubscribeUrl: `${origin}/p/${project.id}/unsubscribe?t=preview`,
        ...(previewVars ? { vars: previewVars } : {}),
      },
      { allowVars },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg.startsWith("unknown_placeholder:")) {
      return fail("unknown_placeholder", 400, { detail: msg.slice("unknown_placeholder:".length) });
    }
    return fail("render_failed", 400);
  }

  const renderedLayout = renderLayout(resolved.layout.value, {
    subject: renderedTpl.subject,
    preheader: renderedTpl.preheader,
    contentHtml: renderedTpl.bodyHtml,
    contentText: renderText(renderedTpl.bodyMd),
    unsubscribeUrl: `${origin}/p/${project.id}/unsubscribe?t=preview`,
    manageUrl: `${origin}/p/${project.id}/manage?t=preview`,
    topicUnsubscribeUrl: `${origin}/p/${project.id}/unsubscribe?t=preview&topic=${encodeURIComponent(categoryId)}`,
    footerAddress: cfg.brand.footer_address || "",
    brand: {
      wordmark: cfg.brand.wordmark || project.name,
      site_url: cfg.brand.site_url || origin,
      privacy_url: cfg.brand.privacy_url || `${origin}/privacy`,
      footer_address: cfg.brand.footer_address || "",
    },
    subscriber: {
      name: str(body.name, LIMITS.name) || "Alex",
      email: "alex@example.com",
      channel: "stable",
    },
  });

  return json({
    ok: true,
    subject: renderedTpl.subject,
    preheader: renderedTpl.preheader,
    html: renderedLayout.html,
    text: renderedLayout.text,
    resolved: summarizeResolvedConfig(resolved),
  });
}

async function testTemplateRoute(
  request: Request,
  env: Env,
  project: ProjectRow,
  db: ProjectScope,
  categoryId: string,
): Promise<Response> {
  const body = await readJson(request, JSON_BODY_CONTENT_MAX_BYTES);
  const to = normalizeEmail(body?.to);
  if (!to) return fail("invalid_email", 400);
  const cat = await db.getCategory(categoryId);
  if (!cat) return fail("not_found", 404);
  const tpl = await db.getTemplate(categoryId);
  const resolved = await resolveEmailConfig(env, project.id, categoryId);
  const cfg = resolved.projectConfig;
  const origin = effectivePublicOrigin(env, (await getInstance(env))?.public_url);

  const allowVars = cat.type === "transactional";
  const testVars = allowVars ? (extractPreviewVars(body?.vars) ?? {}) : undefined;

  let renderedTpl: ReturnType<typeof renderTemplate>;
  try {
    renderedTpl = renderTemplate(
      {
        subject: `[TEST] ${tpl?.subject ?? cat.label}`,
        preheader: tpl?.preheader ?? "",
        body_md: tpl?.body_md ?? "_Test message._",
      },
      {
        brand: {
          wordmark: cfg.brand.wordmark || project.name,
          site_url: cfg.brand.site_url || origin,
          privacy_url: cfg.brand.privacy_url || `${origin}/privacy`,
          footer_address: cfg.brand.footer_address || "",
        },
        subscriber: { name: "Test", email: to, channel: "stable" },
        confirmUrl: `${origin}/p/${project.id}/subscribe/confirm?t=preview`,
        manageUrl: `${origin}/p/${project.id}/manage?t=preview`,
        unsubscribeUrl: `${origin}/p/${project.id}/unsubscribe?t=preview`,
        ...(testVars ? { vars: testVars } : {}),
      },
      { allowVars },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg.startsWith("unknown_placeholder:")) {
      return fail("unknown_placeholder", 400, { detail: msg.slice("unknown_placeholder:".length) });
    }
    return fail("render_failed", 400);
  }
  const rendered = renderLayout(resolved.layout.value, {
    subject: renderedTpl.subject,
    preheader: renderedTpl.preheader,
    contentHtml: renderedTpl.bodyHtml,
    contentText: renderText(renderedTpl.bodyMd),
    unsubscribeUrl: `${origin}/p/${project.id}/unsubscribe?t=preview`,
    manageUrl: `${origin}/p/${project.id}/manage?t=preview`,
    footerAddress: cfg.brand.footer_address || "",
    brand: {
      wordmark: cfg.brand.wordmark || project.name,
      site_url: cfg.brand.site_url || origin,
      privacy_url: cfg.brand.privacy_url || `${origin}/privacy`,
      footer_address: cfg.brand.footer_address || "",
    },
    subscriber: { name: "Test", email: to, channel: "stable" },
  });

  const outcome = await sendImmediateMessage(env, {
    projectId: project.id,
    categoryId: "test",
    to,
    subject: renderedTpl.subject,
    html: rendered.html,
    text: rendered.text,
  });
  return json({
    ok: outcome.ok,
    status: outcome.status,
    message_id: outcome.messageId,
    error: outcome.error,
  });
}

// --- page texts ----------------------------------------------------------

async function getPageTextsRoute(db: ProjectScope, project: ProjectRow): Promise<Response> {
  const rows = await db.listPageTexts();
  const pages: Record<string, Record<string, string>> = {};
  for (const r of rows) {
    if (!pages[r.page]) pages[r.page] = {};
    pages[r.page]![r.key] = r.value;
  }
  // The built-in wording for every key, so the editor can show what a blank field falls back to (H10).
  const defaults = resolvePageTexts([], parseProjectConfig(project.config).brand.wordmark || project.name);
  return json({ ok: true, rows, pages, defaults });
}

async function putPageTextsRoute(
  request: Request,
  env: Env,
  project: ProjectRow,
  db: ProjectScope,
): Promise<Response> {
  const projectId = project.id;
  const body = await readJson(request);
  if (!body) return fail("invalid_body");

  const entries: { page: string; key: string; value: string }[] = [];
  if (Array.isArray(body.entries)) {
    for (const item of body.entries) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      const page = str(r.page, 40);
      const key = str(r.key, 64);
      if (!/^[a-z0-9_-]{1,40}$/.test(page) || !/^[a-z0-9_.-]{1,64}$/.test(key)) {
        return fail("invalid_page_text_key", 400);
      }
      entries.push({ page, key, value: str(r.value, 2000) });
    }
  } else if (body.pages && typeof body.pages === "object" && !Array.isArray(body.pages)) {
    for (const [page, kv] of Object.entries(body.pages as Record<string, unknown>)) {
      if (!/^[a-z0-9_-]{1,40}$/.test(page) || !kv || typeof kv !== "object" || Array.isArray(kv)) {
        return fail("invalid_page_text_key", 400);
      }
      for (const [key, val] of Object.entries(kv as Record<string, unknown>)) {
        if (!/^[a-z0-9_.-]{1,64}$/.test(key)) return fail("invalid_page_text_key", 400);
        entries.push({ page, key, value: str(val, 2000) });
      }
    }
  } else if (typeof body.page === "string" && typeof body.key === "string") {
    const page = str(body.page, 40);
    const key = str(body.key, 64);
    if (!/^[a-z0-9_-]{1,40}$/.test(page) || !/^[a-z0-9_.-]{1,64}$/.test(key)) {
      return fail("invalid_page_text_key", 400);
    }
    entries.push({ page, key, value: str(body.value, 2000) });
  }

  if (!entries.length) return fail("nothing_to_update", 400);

  const beforeRows = await db.listPageTexts();
  const beforeMap = new Map(beforeRows.map((r) => [`${r.page}:${r.key}`, r]));
  const at = now();
  for (const e of entries) {
    await db.setPageText(e.page, e.key, e.value);
    const k = `${e.page}:${e.key}`;
    await recordConfigHistory(env, {
      projectId,
      entity: "page_text",
      entityId: k,
      before: beforeMap.get(k) ?? null,
      after: { project_id: projectId, page: e.page, key: e.key, value: e.value },
      changedAt: at,
    });
  }
  return getPageTextsRoute(db, project);
}

// --- campaigns -----------------------------------------------------------

async function projectCampaignList(env: Env, db: ProjectScope, url: URL): Promise<Response> {
  const categoryId = str(url.searchParams.get("category"), 64) || undefined;
  const rows = await db.listCampaigns(100, categoryId);
  const out = [];
  for (const r of rows) {
    out.push({
      ...r,
      estimated:
        r.status === "draft" || (r.status === "cancelled" && r.total === 0)
          ? await estimate(env, r.audience, r.platform, db.projectId)
          : r.total,
    });
  }
  return json({ ok: true, rows: out });
}

async function createProjectCampaign(request: Request, db: ProjectScope): Promise<Response> {
  const body = await readJson(request, JSON_BODY_CONTENT_MAX_BYTES);
  if (!body) return fail("invalid_body");

  const categoryId = str(body.category_id, 64) || "updates";
  const category = await db.getCategory(categoryId);
  if (!category) return fail("category_not_found", 400);
  const catErr = checkCampaignCategoryAllowed(category.type);
  if (catErr) return fail(catErr.code, 400, { message: catErr.message });

  let layoutId: string | null = null;
  if (body.layout_id !== undefined && body.layout_id !== null && body.layout_id !== "") {
    const lid = str(body.layout_id, 64);
    const layout = await db.getLayout(lid);
    if (!layout) return fail("layout_not_found", 400);
    layoutId = lid;
  }

  const subject = str(body.subject, LIMITS.subject).replace(/[\r\n]+/g, " ") || "Untitled";
  const preview = str(body.preview, LIMITS.preview).replace(/[\r\n]+/g, " ");
  const bodyMd = str(body.body_md, LIMITS.body);
  const audience = ["all", "stable", "beta"].includes(str(body.audience, 20))
    ? (str(body.audience, 20) as CampaignRow["audience"])
    : "all";
  const platform = ["linux", "windows", "android", "website"].includes(str(body.platform, 20))
    ? str(body.platform, 20)
    : null;
  const sched = validateScheduledAt(body.scheduled_at);
  if (!sched.ok) return fail(sched.code, 400, { message: sched.message });

  const id = uuid();
  await db.createCampaign({
    id,
    categoryId,
    layoutId,
    subject,
    preview,
    bodyMd,
    audience,
    platform,
    scheduledAt: sched.value,
    at: now(),
  });
  return json(
    {
      ok: true,
      id,
      scheduled_at: sched.value,
      ...(category.type === "important" ? { warning: IMPORTANT_WARNING_TEXT } : {}),
    },
    201,
  );
}

async function getProjectCampaign(env: Env, db: ProjectScope, id: string): Promise<Response> {
  const row = await db.getCampaign(id);
  if (!row) return fail("not_found", 404);
  const open = row.status === "queued" || row.status === "sending";
  const [breakdown, waitingRows, estimated, resolved] = await Promise.all([
    db.getCampaignBreakdown(id),
    open ? db.getCampaignWaiting(id) : Promise.resolve(null),
    estimate(env, row.audience, row.platform, db.projectId),
    resolveEmailConfig(env, db.projectId, row.category_id, { campaignLayoutId: row.layout_id }),
  ]);
  return json({
    ok: true,
    campaign: { ...row, estimated },
    breakdown,
    waiting: waitingRows ? summarizeCampaignWaiting(waitingRows) : null,
    resolved: summarizeResolvedConfig(resolved),
    ...(resolved.categoryType === "important" ? { warning: IMPORTANT_WARNING_TEXT } : {}),
  });
}

async function patchProjectCampaign(
  request: Request,
  db: ProjectScope,
  id: string,
  principal: AdminPrincipal,
): Promise<Response> {
  const body = await readJson(request, JSON_BODY_CONTENT_MAX_BYTES);
  if (!body) return fail("invalid_body");
  const existing = await db.getCampaign(id);
  if (!existing) return fail("not_found", 404);

  if (existing.status === "queued") {
    const scopeDenied = enforceQueuedCampaignScope(principal);
    if (scopeDenied) return scopeDenied;
    const res = await rescheduleQueuedCampaign(db, existing, body);
    if (!res.ok) return fail(res.code, res.status, res.extra ?? {});
    return json({ ok: true, campaign: res.campaign });
  }

  if (existing.status !== "draft") return fail("campaign_locked", 409, { status: existing.status });

  const sets: string[] = [];
  const args: unknown[] = [];

  if (body.category_id !== undefined) {
    const cid = str(body.category_id, 64);
    const cat = await db.getCategory(cid);
    if (!cat) return fail("category_not_found", 400);
    const catErr = checkCampaignCategoryAllowed(cat.type);
    if (catErr) return fail(catErr.code, 400, { message: catErr.message });
    sets.push("category_id = ?");
    args.push(cid);
  }
  if (body.layout_id !== undefined) {
    if (body.layout_id === null || body.layout_id === "") {
      sets.push("layout_id = ?");
      args.push(null);
    } else {
      const lid = str(body.layout_id, 64);
      if (!(await db.getLayout(lid))) return fail("layout_not_found", 400);
      sets.push("layout_id = ?");
      args.push(lid);
    }
  }
  if (body.subject !== undefined) {
    const subject = str(body.subject, LIMITS.subject).replace(/[\r\n]+/g, " ");
    if (!subject) return fail("subject_required", 400);
    sets.push("subject = ?");
    args.push(subject);
  }
  if (body.preview !== undefined) {
    sets.push("preview = ?");
    args.push(str(body.preview, LIMITS.preview).replace(/[\r\n]+/g, " "));
  }
  if (body.body_md !== undefined) {
    sets.push("body_md = ?");
    args.push(str(body.body_md, LIMITS.body));
  }
  if (body.audience !== undefined) {
    const audience = str(body.audience, 20);
    if (!["all", "stable", "beta"].includes(audience)) return fail("invalid_audience", 400);
    sets.push("audience = ?");
    args.push(audience);
  }
  if (body.platform !== undefined) {
    const platform = str(body.platform, 20);
    if (platform && !["linux", "windows", "android", "website"].includes(platform)) {
      return fail("invalid_platform", 400);
    }
    sets.push("platform = ?");
    args.push(platform || null);
  }
  if (body.scheduled_at !== undefined) {
    const sched = validateScheduledAt(body.scheduled_at);
    if (!sched.ok) return fail(sched.code, 400, { message: sched.message });
    sets.push("scheduled_at = ?");
    args.push(sched.value);
  }

  if (!sets.length) return fail("nothing_to_update", 400);
  const row = await db.updateCampaignFields(id, sets, args, now());
  return json({ ok: true, campaign: row });
}

async function deleteProjectCampaign(db: ProjectScope, id: string): Promise<Response> {
  const row = await db.getCampaign(id);
  if (!row) return fail("not_found", 404);
  if (row.status === "sending") return fail("campaign_sending", 409);
  await db.deleteCampaign(id);
  return ok({ id, deleted: true });
}

async function previewProjectCampaign(
  request: Request,
  env: Env,
  project: ProjectRow,
  db: ProjectScope,
  id: string,
): Promise<Response> {
  const body = (await readJson(request, JSON_BODY_CONTENT_MAX_BYTES)) ?? {};
  const row = await db.getCampaign(id);
  if (!row) return fail("not_found", 404);

  const subject = body.subject !== undefined ? str(body.subject, LIMITS.subject) : row.subject;
  const preview = body.preview !== undefined ? str(body.preview, LIMITS.preview) : row.preview;
  const markdown = body.body_md !== undefined ? str(body.body_md, LIMITS.body) : row.body_md;
  const layoutId = body.layout_id !== undefined ? (body.layout_id ? str(body.layout_id, 64) : null) : row.layout_id;

  const resolved = await resolveEmailConfig(env, project.id, row.category_id, { campaignLayoutId: layoutId });
  const origin = effectivePublicOrigin(env, (await getInstance(env))?.public_url);
  const cfg = resolved.projectConfig;
  const rendered =
    resolved.layout.source === "builtin"
      ? renderEmail({
          subject,
          preview,
          markdown: markdown || "Nothing written yet.",
          name: str(body.name, LIMITS.name) || "Alex",
          manageUrl: `${origin}/p/${project.id}/manage?t=preview`,
          unsubscribeUrl: `${origin}/p/${project.id}/unsubscribe?t=preview`,
          footerAddress: cfg.brand.footer_address || "",
        })
      : {
          subject,
          ...renderLayout(resolved.layout.value, {
            subject,
            preheader: preview,
            contentHtml: renderMarkdown(markdown || "Nothing written yet."),
            contentText: renderText(markdown || "Nothing written yet."),
            unsubscribeUrl: `${origin}/p/${project.id}/unsubscribe?t=preview`,
            manageUrl: `${origin}/p/${project.id}/manage?t=preview`,
            topicUnsubscribeUrl: `${origin}/p/${project.id}/unsubscribe?t=preview&topic=${encodeURIComponent(row.category_id)}`,
            footerAddress: cfg.brand.footer_address || "",
            brand: {
              wordmark: cfg.brand.wordmark || project.name,
              site_url: cfg.brand.site_url || origin,
              privacy_url: cfg.brand.privacy_url || `${origin}/privacy`,
              footer_address: cfg.brand.footer_address || "",
            },
            subscriber: {
              name: str(body.name, LIMITS.name) || "Alex",
              email: "alex@example.com",
              channel: "stable",
            },
          }),
        };

  return json({
    ok: true,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    resolved: summarizeResolvedConfig(resolved),
    ...(resolved.categoryType === "important" ? { warning: IMPORTANT_WARNING_TEXT } : {}),
  });
}

async function testProjectCampaign(
  request: Request,
  env: Env,
  project: ProjectRow,
  db: ProjectScope,
  id: string,
): Promise<Response> {
  const body = await readJson(request, JSON_BODY_CONTENT_MAX_BYTES);
  const to = normalizeEmail(body?.to);
  if (!to) return fail("invalid_email", 400);
  const row = await db.getCampaign(id);
  if (!row) return fail("not_found", 404);

  const origin = effectivePublicOrigin(env, (await getInstance(env))?.public_url);
  const cfg = parseProjectConfig(project.config);
  const rendered = renderEmail({
    subject: `[TEST] ${row.subject}`,
    preview: row.preview,
    markdown: row.body_md || "Nothing written yet.",
    name: null,
    manageUrl: `${origin}/p/${project.id}/manage?t=preview`,
    unsubscribeUrl: `${origin}/p/${project.id}/unsubscribe?t=preview`,
    footerAddress: cfg.brand.footer_address || "",
    test: true,
  });

  const outcome = await sendImmediateMessage(env, {
    projectId: project.id,
    categoryId: "test",
    to,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
  });
  return json({
    ok: outcome.ok,
    status: outcome.status,
    message_id: outcome.messageId,
    error: outcome.error,
  });
}

async function queueProjectCampaign(
  request: Request,
  env: Env,
  projectId: string,
  id: string,
): Promise<Response> {
  const body = (await readJson(request)) ?? {};
  try {
    const hasScheduledAt = Object.prototype.hasOwnProperty.call(body, "scheduled_at");
    const res = await queueCampaign(env, id, projectId, {
      scheduledAt: body.scheduled_at,
      hasScheduledAt,
      allowEmpty: body.allow_empty === true,
    });
    return ok({
      id,
      total: res.total,
      scheduled_at: res.scheduledAt,
      ...(res.warning ? { warning: res.warning } : {}),
    });
  } catch (error) {
    const code = error instanceof Error ? error.message : "queue_failed";
    const status =
      code === "campaign_not_found"
        ? 404
        : code === "invalid_scheduled_at" || code === "scheduled_at_in_past" || code === "scheduled_at_too_far"
          ? 400
          : 409;
    return fail(code, status);
  }
}

async function batchProjectCampaign(
  request: Request,
  env: Env,
  projectId: string,
  id: string,
): Promise<Response> {
  const body = await readJson(request);
  try {
    const outcome = await sendBatch(env, id, int(body?.size, 0) || undefined, projectId);
    return json({ ok: true, ...outcome });
  } catch (error) {
    const code = error instanceof Error ? error.message : "batch_failed";
    return fail(code, code === "campaign_not_found" ? 404 : 409);
  }
}

async function cancelProjectCampaign(db: ProjectScope, id: string): Promise<Response> {
  const row = await db.getCampaign(id);
  if (!row) return fail("not_found", 404);
  if (row.status === "sent") return fail("already_sent", 409);
  const stopped = await db.cancelCampaign(id, now());
  return ok({ id, stopped });
}

// --- re-confirm campaigns (design/11-email-config.md 11.5, S6) -----------

async function listReconfirmCampaignsRoute(db: ProjectScope): Promise<Response> {
  const [rows, eligibleCount] = await Promise.all([
    db.listReconfirmCampaigns(50),
    db.countSingleOptInSubscribers(),
  ]);
  return json({
    ok: true,
    eligible_single_opt_in_count: eligibleCount,
    rows,
  });
}

async function createReconfirmCampaignRoute(
  request: Request,
  env: Env,
  project: ProjectRow,
  db: ProjectScope,
): Promise<Response> {
  const body = await readJson(request, JSON_BODY_CONTENT_MAX_BYTES);
  if (!body) return fail("invalid_body");

  const cfg = parseProjectConfig(project.config);
  const wordmark = cfg.brand.wordmark || project.name || "Bydel";
  const deadlineDays = Math.min(Math.max(int(body.deadline_days, 14), 1), 90);
  const autoUnsubscribe = body.auto_unsubscribe === true;
  const subject = str(body.subject, 200) || `Please confirm you want to keep receiving ${wordmark} emails`;
  const bodyMd =
    str(body.body_md, 10_000) ||
    `Click below within ${deadlineDays} days to confirm you want to stay subscribed to ${wordmark}.`;

  const targets = await db.listSingleOptInSubscribers(5000);
  if (!targets.length) {
    return fail("no_single_opt_in_subscribers", 400);
  }

  const at = now();
  const campaignId = uuid();
  const deadlineAt = new Date(Date.now() + deadlineDays * DAY_MS).toISOString();

  await db.createReconfirmCampaign({
    id: campaignId,
    subject,
    bodyMd,
    deadlineDays,
    deadlineAt,
    autoUnsubscribe,
    status: "sending",
    total: targets.length,
    at,
  });

  const issued: { subscriberId: string; email: string; token: string; tokenHash: string }[] = [];
  for (const sub of targets) {
    const nonce = randomNonce();
    const token = await newReconfirmToken(env, project.id, campaignId, sub.id, nonce);
    const tokenHash = await nonceHash(nonce);
    issued.push({ subscriberId: sub.id, email: sub.email, token, tokenHash });
  }
  await db.addReconfirmRecipients(
    campaignId,
    issued.map((r) => ({ subscriberId: r.subscriberId, email: r.email, tokenHash: r.tokenHash })),
  );

  const emailBase = await resolveProjectEmailBase(env, project.id);
  const footerAddress = cfg.brand.footer_address || (await mailConfig(env)).footerAddress;

  let sentCount = 0;
  for (const r of issued) {
    const reconfirmUrl = await buildReconfirmEmailUrl(env, project.id, r.token, { base: emailBase });
    const { unsubscribeUrl: unsubUrl } = await buildSubscriberEmailLinks(
      env,
      project.id,
      r.subscriberId,
      { base: emailBase },
    );
    const rendered = renderSystemEmail({
      heading: `Keep your ${wordmark} subscription?`,
      body: bodyMd,
      actionLabel: "Yes, keep me subscribed",
      actionUrl: reconfirmUrl,
      footnote: `This link works until ${deadlineAt.slice(0, 10)}. To stop receiving emails now, unsubscribe: ${unsubUrl}`,
      footerAddress,
      reason: `You are receiving this email to confirm your ${wordmark} subscription.`,
    });
    try {
      const outcome = await sendImmediateMessage(env, {
        projectId: project.id,
        categoryId: "confirm",
        to: r.email,
        subject,
        html: rendered.html,
        text: rendered.text,
        subscriberId: r.subscriberId,
      });
      if (outcome.ok) {
        await db.markReconfirmRecipientSent(campaignId, r.subscriberId, now());
        sentCount += 1;
      } else {
        await db.markReconfirmRecipientFailed(campaignId, r.subscriberId);
      }
    } catch {
      await db.markReconfirmRecipientFailed(campaignId, r.subscriberId);
    }
  }

  await db.updateReconfirmCampaignState(campaignId, { status: "sent", sentCount, at: now() });
  const campaign = (await db.getReconfirmCampaign(campaignId))!;
  await recordConfigHistory(env, {
    projectId: project.id,
    entity: "reconfirm_campaign",
    entityId: campaignId,
    before: null,
    after: campaign,
  });

  return json({ ok: true, campaign }, 201);
}

async function getReconfirmCampaignRoute(db: ProjectScope, id: string, url: URL): Promise<Response> {
  const campaign = await db.getReconfirmCampaign(id);
  if (!campaign) return fail("not_found", 404);
  const { limit, offset, page } = paging(url);
  const recipients = await db.listReconfirmRecipients(id, limit, offset);
  return json({
    ok: true,
    campaign,
    recipients: {
      page,
      limit,
      total: recipients.total,
      rows: recipients.rows.map(({ token_hash: _hidden, ...rest }) => rest),
    },
  });
}

async function finalizeReconfirmCampaignRoute(
  request: Request,
  env: Env,
  project: ProjectRow,
  db: ProjectScope,
  id: string,
): Promise<Response> {
  const campaign = await db.getReconfirmCampaign(id);
  if (!campaign) return fail("not_found", 404);
  if (campaign.status === "completed") return fail("already_completed", 409);
  if (campaign.status === "cancelled") return fail("campaign_cancelled", 409);

  const body = (await readJson(request)) ?? {};
  const force = body.force === true;
  if (!force && Date.parse(campaign.deadline_at) > Date.now()) {
    return fail("deadline_not_reached", 409, { deadline_at: campaign.deadline_at });
  }

  const at = now();
  const result = await db.finalizeReconfirmCampaign(id, at);
  const after = (await db.getReconfirmCampaign(id))!;
  await recordConfigHistory(env, {
    projectId: project.id,
    entity: "reconfirm_campaign",
    entityId: id,
    before: campaign,
    after,
    changedAt: at,
  });

  return json({
    ok: true,
    campaign: after,
    unsubscribed: result.unsubscribed,
    confirmed: result.confirmed,
  });
}

async function cancelReconfirmCampaignRoute(
  env: Env,
  project: ProjectRow,
  db: ProjectScope,
  id: string,
): Promise<Response> {
  const campaign = await db.getReconfirmCampaign(id);
  if (!campaign) return fail("not_found", 404);
  if (campaign.status === "completed") return fail("already_completed", 409);
  const at = now();
  const cancelled = await db.cancelReconfirmCampaign(id, at);
  if (!cancelled) return fail("cannot_cancel", 409);
  const after = (await db.getReconfirmCampaign(id))!;
  await recordConfigHistory(env, {
    projectId: project.id,
    entity: "reconfirm_campaign",
    entityId: id,
    before: campaign,
    after,
    changedAt: at,
  });
  return json({ ok: true, campaign: after });
}
