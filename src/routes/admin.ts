import type { Env } from "../env";
import {
  LANDING_PAGE_DEFAULT_KEY,
  parseLandingPageSettings,
  validateLandingPagePatch,
} from "../home-page";
import { effectivePublicOrigin, normalizePublicOrigin, now, uuid, siteOrigin } from "../env";
import {
  DEFAULT_MAX_PER_MINUTE,
  addProjectHost,
  addSuppression,
  allProjectsOverviewStats,
  consumeAdminRecoveryCode,
  consumeTotpStep,
  countSuppressions,
  createProject,
  DEFAULT_PROJECT_ID,
  deleteInstanceDefault,
  finalizeProjectPersonErasure,
  getConfigHistoryById,
  getConnection,
  getInstance,
  getInstanceDefaults,
  getProject,
  getProjectHost,
  getSuppression,
  isSuppressed,
  LIMITS,
  listConfigHistoryPaged,
  listProjectHosts,
  listProjects,
  listRecentDeliveryEvents,
  listSuppressions,
  normalizeEmail,
  normalizeName,
  readAdminSecuritySettings,
  readLegacySettings,
  recordConfigHistory,
  removeSuppression,
  revokeAdminSession,
  revokeAdminToken,
  scope,
  setInstanceDefault,
  summarizeCampaignWaiting,
  updateInstance,
  updateProject,
  writeLegacySettings,
  type CampaignRow,
  type ProjectScope,
  type ProjectStatus,
  type SubscriberFilterInput,
  type SubscriberStatus,
  type SuppressionReason,
} from "../data";
import { getProjectAttackModeStatus, setManualAttackMode } from "../attack-mode";
import { getMaskedTurnstileSettings, updateProjectTurnstileSettings } from "../turnstile";
import {
  deleteDisposableDomain,
  getDisposableDomains,
  resetDisposableDomains,
  upsertCustomDisposableDomains,
} from "../disposable";
import {
  DEFAULT_PROJECT_CONFIG,
  isValidProjectSlug,
  parseProjectConfig,
  validateProjectConfig,
} from "../config";
import {
  detectConfirmationTransitions,
  ensureWelcomeCategoryEnabled,
  formatConfirmationSummary,
  normalizeInstanceConfirmation,
  resolveEffectiveConfirmationFromConfig,
} from "../confirmation";
import {
  ADMIN_HEADER,
  CSV_SECURITY_HEADERS,
  csvCell,
  fail,
  int,
  isPayloadTooLargeError,
  JSON_BODY_CONTENT_MAX_BYTES,
  JSON_BODY_LARGE_MAX_BYTES,
  JSON_BODY_MAX_BYTES,
  JSON_BODY_SMALL_MAX_BYTES,
  json,
  normalizeBareHostname,
  ok,
  payloadTooLarge,
  readJson,
  str,
} from "../http";
import {
  adminPasswordState,
  authenticateAdmin,
  beginAdminAuthAttempt,
  checkAdminPassword,
  checkLoginLockout,
  clearCookie,
  clearLoginFailures,
  decodeVerifiedPayload,
  extractBearerToken,
  isAdmin,
  issueAdminSession,
  jsonWithCookie,
  newPasswordProblem,
  recordLoginFailure,
  refundAdminAuthAttempt,
  sessionCookie,
  sessionToken,
  setAdminPassword,
} from "../auth";
import {
  classifyAdminRoute,
  enforceAdminRoutePolicy,
  enforceBodyGuard,
  enforceQueuedCampaignScope,
  redactEmailBodyTokens,
  scopeSatisfies,
  shouldRedactEmailTokens,
  type AdminPrincipal,
  type BodyGuardKind,
} from "../admin-scopes";
import { decryptString } from "../delivery/secrets";
import { hashRecoveryCode, normalizeRecoveryCode, verifyTotpCode } from "../totp";
import {
  handleAdminSecurityRoutes,
  requireBrowserSession,
  sendSecurityAlertEmail,
  sendSigninAlertEmail,
  verifyAndConsumeSecondFactor,
} from "./admin-security";
import { handleCampaignDraftAdmin } from "./admin-campaign-drafts";
import { handleCliAuthApi } from "./cli-auth";
import { handleSetupApi } from "./setup";
import { checkRateLimit } from "../ratelimit";
import { renderEmail } from "../template";
import { sendMessage, sentToday } from "../mail";
import { estimate, queueCampaign, rescheduleQueuedCampaign, sendBatch, validateScheduledAt } from "../campaigns";
import { mailConfig } from "../settings";
import {
  createValidatedConnection,
  getMaskedConnection,
  listMaskedConnections,
  makeDefaultConnection,
  removeConnection,
  resolveConnectionRow,
  testSavedConnection,
  updateValidatedConnection,
  type MaskedConnection,
} from "../delivery";
import { listAdapters } from "../adapters/registry";
import type { ConnectionSecrets, ConnectionSettings } from "../adapters/types";
import {
  createProjectApiKey,
  deleteProjectApiKey,
  getProjectApiKey,
  listProjectApiKeys,
  revokeProjectApiKey,
  updateProjectApiKey,
} from "../send-api";
import {
  checkNonConfigurableOverrides,
  CONFIRMATION_OFF_WARNING_TEXT,
  getImportantComplaintThreshold,
  seedProjectCategories,
  setImportantComplaintThreshold,
} from "../email-config";
import { exportConfig, importConfig, revertConfigHistoryEntry } from "../admin-config-io";
import { handleProjectAdmin } from "./admin-project";
import { handleEmailAdmin } from "./admin-email";
import { handlePeopleAdmin } from "./admin-people";

const APP_VERSION = "0.0.0";
const SUPPRESSION_REASONS = new Set<SuppressionReason>(["failed", "bounce", "complaint", "manual"]);

const SUB_STATUSES: SubscriberStatus[] = [
  "pending",
  "subscribed",
  "unsubscribed",
  "bounced",
  "complained",
];

const DAY_MS = 86_400_000;

/** Body caps for the scope-guard peek, matching each guarded handler's own readJson cap. */
const BODY_GUARD_MAX_BYTES: Record<BodyGuardKind, number> = {
  config_import: JSON_BODY_LARGE_MAX_BYTES,
  sequence_create: JSON_BODY_LARGE_MAX_BYTES,
  campaign_draft: JSON_BODY_CONTENT_MAX_BYTES,
  project_patch: JSON_BODY_MAX_BYTES,
};

export async function handleAdmin(
  request: Request,
  env: Env,
  url: URL,
  projectId = DEFAULT_PROJECT_ID,
): Promise<Response> {
  try {
    return await dispatchAdmin(request, env, url, projectId);
  } catch (err) {
    if (isPayloadTooLargeError(err)) return payloadTooLarge();
    console.error("admin_unhandled_error", err instanceof Error ? err.message : String(err));
    return fail("internal_error", 500);
  }
}

async function dispatchAdmin(
  request: Request,
  env: Env,
  url: URL,
  projectId = DEFAULT_PROJECT_ID,
): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, "");
  const rest = path.startsWith("/api/newsletter/admin")
    ? path.slice("/api/newsletter/admin".length) || "/"
    : path.startsWith("/api/admin")
      ? path.slice("/api/admin".length) || "/"
      : "/";
  const method = request.method.toUpperCase();

  // --- auth -------------------------------------------------------------
  if (rest === "/login" && method === "POST") return login(request, env);
  if (rest === "/logout" && method === "POST") {
    const bearer = extractBearerToken(request);
    if (bearer !== null) {
      const authRes = await authenticateAdmin(request, env);
      if (!authRes.ok) return authRes.response;
      if (authRes.principal.tokenId) {
        await revokeAdminToken(env, authRes.principal.tokenId, Math.floor(Date.now() / 1000));
      }
      return json({ ok: true, revoked: true });
    }
    if (request.headers.get(ADMIN_HEADER) !== "1") {
      return fail("missing_admin_header", 403);
    }
    const payload = await decodeVerifiedPayload(env, sessionToken(request));
    if (payload) {
      await revokeAdminSession(env, payload.jti, Math.floor(Date.now() / 1000));
    }
    return json({ ok: true }, 200, { "set-cookie": clearCookie() });
  }
  if (rest === "/session" && method === "GET") {
    const state = await adminPasswordState(env);
    const admin = await isAdmin(request, env, state);
    const sec = admin ? await readAdminSecuritySettings(env) : null;
    return json({
      ok: true,
      admin,
      ...(admin ? { must_change_password: state.isDefault, totp_enabled: Boolean(sec?.totpEnabled) } : {}),
    });
  }
  if (rest === "/password" && method === "POST") return changePassword(request, env);

  // --- CLI auth flows (22.2: PKCE exchange & device-code flow) ----------
  if (rest.startsWith("/cli-auth")) {
    const cliHandled = await handleCliAuthApi(request, env, url, rest, method);
    if (cliHandled) return cliHandled;
    return fail("not_found", 404);
  }

  // --- first-run setup API (H11; /setup/status allows default password) ---
  if (rest === "/setup" || rest.startsWith("/setup/")) {
    const setupHandled = await handleSetupApi(request, env, url, rest, method);
    if (setupHandled) return setupHandled;
  }

  const authRes = await authenticateAdmin(request, env);
  if (!authRes.ok) return authRes.response;
  const principal = authRes.principal;

  const policy = classifyAdminRoute(method, rest, url, projectId);
  const policyDenied = enforceAdminRoutePolicy(principal, policy);
  if (policyDenied) return policyDenied;

  if (policy.bodyGuard && (!scopeSatisfies(principal.scope, "admin") || principal.projectId !== null)) {
    // Same cap as the handler that reads the body afterwards (security audit 4, F3).
    const peekBody = await readJson(request.clone(), BODY_GUARD_MAX_BYTES[policy.bodyGuard]);
    const guardDenied = enforceBodyGuard(principal, policy.bodyGuard, peekBody);
    if (guardDenied) return guardDenied;
  }

  // --- whoami (22.1 / 22.3) ---------------------------------------------
  if (rest === "/whoami" && method === "GET") {
    const inst = await getInstance(env);
    return json({
      ok: true,
      auth: principal.kind,
      scope: principal.scope,
      project_id: principal.projectId,
      ...(principal.kind === "token"
        ? {
            token_id: principal.tokenId,
            label: principal.label,
            prefix: principal.prefix,
            expires_at: principal.expiresAt ?? null,
          }
        : {}),
      instance: inst
        ? {
            id: inst.id,
            name: inst.name,
            public_url: inst.public_url,
            version: APP_VERSION,
            schema_version: inst.schema_version,
          }
        : null,
    });
  }

  // --- admin hardening: sessions, TOTP, timeouts, sign-in alerts, tokens (S4, 22.1) ---
  const secHandled = await handleAdminSecurityRoutes(request, env, rest, method, principal);
  if (secHandled) return secHandled;

  // --- product-updates hook (22.5): approved post to campaign draft only ---------
  const draftHandled = await handleCampaignDraftAdmin(request, env, principal, rest, method);
  if (draftHandled) return draftHandled;

  const db = scope(env, projectId);

  // --- instance (global, 13 / 14.5) -------------------------------------
  if (rest === "/instance") {
    if (method === "GET") return getInstanceRoute(env);
    if (method === "PATCH" || method === "PUT") return updateInstanceRoute(request, env);
  }

  // --- adapters catalog -------------------------------------------------
  if (rest === "/adapters" && method === "GET") return listAdaptersRoute();

  // --- email dashboard (H17, design/21.10) ------------------------------
  if (rest.startsWith("/email")) {
    const handled = await handleEmailAdmin(
      request,
      env,
      url,
      rest,
      method,
      principal.projectId ?? undefined,
      principal,
    );
    if (handled) return handled;
    return fail("not_found", 404);
  }

  // --- per-person export & deletion across projects (design/13-admin.md) -
  if (rest === "/people" || rest.startsWith("/people/")) {
    const handled = await handlePeopleAdmin(request, env, url, rest, method, principal);
    if (handled) return handled;
    return fail("not_found", 404);
  }

  // --- all-projects overview --------------------------------------------
  if ((rest === "/projects/overview" || rest === "/overview/all") && method === "GET") {
    return allProjectsOverviewRoute(env);
  }

  // --- projects & project-scoped admin API ------------------------------
  if (rest === "/projects") {
    if (method === "GET") return listProjectsRoute(env, principal.projectId);
    if (method === "POST") return createProjectRoute(request, env);
  }
  const projectMatch = /^\/projects\/([a-z0-9][a-z0-9-]{0,31})(\/.*)?$/.exec(rest);
  if (projectMatch) {
    const targetProjectId = projectMatch[1]!;
    const subPath = projectMatch[2] ?? "";
    const targetProject = await getProject(env, targetProjectId);
    if (!targetProject) return fail("unknown_project", 404);
    return handleProjectAdmin(request, env, url, targetProject, subPath, method, principal);
  }

  // --- suppressions (global, rule 5.10) ---------------------------------
  if (rest === "/suppressions") {
    if (method === "GET") return listSuppressionsRoute(env, url);
    if (method === "POST") return addSuppressionRoute(request, env);
  }
  if (rest === "/suppressions.csv" && method === "GET") return suppressionsCsvRoute(env, url);
  const suppMatch = /^\/suppressions\/([^/]+)$/.exec(rest);
  if (suppMatch && method === "DELETE") {
    return deleteSuppressionRoute(env, decodeURIComponent(suppMatch[1]!));
  }

  // --- config history & revert (global, rule 5.10) ----------------------
  if (rest === "/history" && method === "GET") return listHistoryRoute(env, url);
  const histMatch = /^\/history\/(\d+)(\/revert)?$/.exec(rest);
  if (histMatch) {
    const entryId = Number.parseInt(histMatch[1]!, 10);
    const action = histMatch[2] ?? "";
    if (action === "" && method === "GET") {
      const entry = await getConfigHistoryById(env, entryId);
      return entry ? json({ ok: true, entry }) : fail("not_found", 404);
    }
    if (action === "/revert" && method === "POST") {
      const res = await revertConfigHistoryEntry(env, entryId);
      if (!res.ok) return fail(res.code, res.status, res.message ? { message: res.message } : {});
      return json(res);
    }
  }

  // --- config export & import (14.5) ------------------------------------
  if (rest === "/config/export" && method === "GET") return exportConfigRoute(env, url);
  if (rest === "/config/import" && method === "POST") return importConfigRoute(request, env);

  // --- overview ---------------------------------------------------------
  if (rest === "/overview" && method === "GET") return overview(env, db, url);

  // --- subscribers ------------------------------------------------------
  if (rest === "/subscribers" && method === "GET") return subscriberList(db, url);
  if (rest === "/subscribers.csv" && method === "GET") return subscriberCsv(db, url);
  if (rest.startsWith("/subscribers/") && method === "PATCH") {
    return patchSubscriber(env, request, db, rest.slice("/subscribers/".length));
  }
  if (rest.startsWith("/subscribers/") && method === "DELETE") {
    return deleteSubscriber(env, db, rest.slice("/subscribers/".length));
  }

  // --- campaigns --------------------------------------------------------
  if (rest === "/campaigns" && method === "GET") return campaignList(env, db);
  if (rest === "/campaigns" && method === "POST") return createCampaign(request, db);

  const campaignMatch = /^\/campaigns\/([a-f0-9-]{36})(\/[a-z]+)?$/.exec(rest);
  if (campaignMatch) {
    const id = campaignMatch[1]!;
    const action = campaignMatch[2] ?? "";
    if (action === "" && method === "GET") return getCampaign(env, db, id);
    if (action === "" && method === "PATCH") return patchCampaign(request, db, id, principal);
    if (action === "" && method === "DELETE") return deleteCampaign(db, id);
    if (action === "/preview" && method === "POST") return previewCampaign(request, env, db, id);
    if (action === "/test" && method === "POST") return testCampaign(request, env, db, id);
    if (action === "/queue" && method === "POST") return queue(request, env, db.projectId, id);
    if (action === "/batch" && method === "POST") return batch(request, env, db.projectId, id);
    if (action === "/cancel" && method === "POST") return cancel(db, id);
  }

  // --- outbox (development transport) -----------------------------------
  if (rest === "/outbox" && method === "GET") return outbox(env, db);
  if (rest === "/outbox" && method === "DELETE") {
    await db.clearOutbox();
    return ok({ cleared: true });
  }
  const mailMatch = /^\/outbox\/([a-zA-Z0-9_-]{1,64})$/.exec(rest);
  if (mailMatch && method === "GET") return readOutboxMail(db, mailMatch[1]!, principal);

  // --- settings ---------------------------------------------------------
  if (rest === "/settings" && method === "GET") return settings(env);
  if (rest === "/settings" && method === "PUT") return saveSettings(request, env);

  // --- connections (masked; secrets never returned) ---------------------
  if (rest === "/connections" && method === "GET") {
    const [rows, origin] = await Promise.all([listMaskedConnections(env), resolveAdminOrigin(env)]);
    return json({ ok: true, rows: rows.map((c) => withWebhookUrl(origin, c)) });
  }
  if (rest === "/connections" && method === "POST") return createConnectionRoute(request, env);
  const connMatch = /^\/connections\/([a-zA-Z0-9_-]{1,64})(\/test|\/default|\/events)?$/.exec(rest);
  if (connMatch) {
    const connId = connMatch[1]!;
    const action = connMatch[2] ?? "";
    if (action === "" && method === "GET") {
      const [conn, origin] = await Promise.all([getMaskedConnection(env, connId), resolveAdminOrigin(env)]);
      return conn ? json({ ok: true, connection: withWebhookUrl(origin, conn) }) : fail("not_found", 404);
    }
    if (action === "" && method === "PATCH") return updateConnectionRoute(request, env, connId);
    if (action === "" && method === "DELETE") {
      const before = await getMaskedConnection(env, connId);
      const deleted = await removeConnection(env, connId);
      if (!deleted) return fail("not_found", 404);
      await recordConfigHistory(env, {
        projectId: null,
        entity: "connection",
        entityId: connId,
        before,
        after: null,
      });
      return ok({ id: connId, deleted: true });
    }
    if (action === "/test" && method === "POST") {
      const check = await testSavedConnection(env, connId);
      return json({ ok: check.ok, check }, check.code === "not_found" ? 404 : 200);
    }
    if (action === "/default" && method === "POST") {
      const before = await getMaskedConnection(env, connId);
      const changed = await makeDefaultConnection(env, connId);
      if (!changed) return fail("not_found", 404);
      const after = await getMaskedConnection(env, connId);
      await recordConfigHistory(env, {
        projectId: null,
        entity: "connection",
        entityId: connId,
        before,
        after,
      });
      return json({ ok: true, connection: after ? withWebhookUrl(await resolveAdminOrigin(env), after) : null });
    }
    if (action === "/events" && method === "GET") {
      const conn = await getConnection(env, connId);
      if (!conn) return fail("not_found", 404);
      const limit = Math.min(Math.max(int(url.searchParams.get("limit"), 50), 1), 200);
      const events = await listRecentDeliveryEvents(env, connId, limit);
      return json({ ok: true, rows: events });
    }
  }

  // --- security (S2: Turnstile; S3: attack mode + disposable-domain list) -
  if (rest === "/security/turnstile") {
    if (method === "GET") return getTurnstileRoute(env, url, db.projectId, principal);
    if (method === "PUT") return setTurnstileRoute(request, env, url, db.projectId, principal);
  }
  if (rest === "/security/attack-mode") {
    if (method === "GET") return getAttackModeRoute(env, url, db.projectId, principal);
    if (method === "PUT") return setAttackModeRoute(request, env, url, db.projectId, principal);
  }
  if (rest === "/security/disposable-domains") {
    if (method === "GET") return listDisposableDomainsRoute(env, url);
    if (method === "POST") return addDisposableDomainsRoute(request, env);
  }
  if (rest === "/security/disposable-domains/reset" && method === "POST") {
    const count = await resetDisposableDomains(env);
    return ok({ reset: true, total: count });
  }
  const disposableMatch = /^\/security\/disposable-domains\/([^/]+)$/.exec(rest);
  if (disposableMatch && method === "DELETE") {
    return deleteDisposableDomainRoute(env, decodeURIComponent(disposableMatch[1]!));
  }

  // --- project send API keys (H15, design/12-send-api.md) ---------------
  if (rest === "/api-keys") {
    if (method === "GET") return listApiKeysRoute(env, url, db.projectId, principal);
    if (method === "POST") return createApiKeyRoute(request, env, url, db.projectId, principal);
  }
  const apiKeyMatch = /^\/api-keys\/([a-f0-9-]{36})(\/revoke)?$/.exec(rest);
  if (apiKeyMatch) {
    const keyId = apiKeyMatch[1]!;
    const action = apiKeyMatch[2] ?? "";
    if (action === "" && method === "GET") return getApiKeyRoute(env, url, db.projectId, keyId, principal);
    if (action === "" && method === "PATCH") return updateApiKeyRoute(request, env, url, db.projectId, keyId, principal);
    if (action === "" && method === "DELETE") return deleteApiKeyRoute(env, url, db.projectId, keyId, principal);
    if (action === "/revoke" && method === "POST") return revokeApiKeyRoute(request, env, url, db.projectId, keyId, principal);
  }

  return fail("not_found", 404);
}

async function login(request: Request, env: Env): Promise<Response> {
  const lock = await checkLoginLockout(env, request);
  if (lock.locked) {
    return json(
      { ok: false, error: "account_locked", retry_after: lock.retryAfter },
      429,
      { "retry-after": String(lock.retryAfter) },
    );
  }
  const loginRl = await checkRateLimit(env, request, "admin_login", 20, 900);
  if (!loginRl.allowed) {
    return json(
      { ok: false, error: "too_many_attempts", retry_after: loginRl.retryAfter },
      429,
      { "retry-after": String(loginRl.retryAfter) },
    );
  }
  const body = await readJson(request, JSON_BODY_SMALL_MAX_BYTES);
  const password = str(body?.password, 200);
  if (!password) return fail("password_required", 400);
  const state = await adminPasswordState(env);
  const sec = await readAdminSecuritySettings(env);

  if (sec.totpEnabled && sec.totpSecretEnc) {
    const totpCode = str(body?.totp_code, 32);
    const recoveryCode = str(body?.recovery_code, 32);
    // Do not branch on password validity when no second factor is supplied (eliminates password oracle).
    if (!totpCode && !recoveryCode) {
      return fail("totp_required", 401, { totp_required: true });
    }
    const attempt = await beginAdminAuthAttempt(env, request);
    if (!attempt.allowed) return attempt.response!;
    const passwordOk = await checkAdminPassword(env, state, password);
    if (!passwordOk) {
      const rec = await recordLoginFailure(env, request);
      if (rec.locked) {
        return json(
          { ok: false, error: "account_locked", retry_after: rec.retryAfter },
          429,
          { "retry-after": String(rec.retryAfter) },
        );
      }
      return fail("invalid_credentials", 401);
    }
    if (totpCode) {
      const secret = await decryptString(env, sec.totpSecretEnc);
      const check = await verifyTotpCode(secret, totpCode, { lastAcceptedStep: sec.totpLastStep });
      if (!check.valid || check.step === undefined || !(await consumeTotpStep(env, check.step))) {
        const rec = await recordLoginFailure(env, request);
        if (rec.locked) {
          return json(
            { ok: false, error: "account_locked", retry_after: rec.retryAfter },
            429,
            { "retry-after": String(rec.retryAfter) },
          );
        }
        return fail("invalid_credentials", 401);
      }
    } else {
      const norm = normalizeRecoveryCode(recoveryCode);
      const consumed = norm.length >= 8 ? await consumeAdminRecoveryCode(env, await hashRecoveryCode(norm)) : false;
      if (!consumed) {
        const rec = await recordLoginFailure(env, request);
        if (rec.locked) {
          return json(
            { ok: false, error: "account_locked", retry_after: rec.retryAfter },
            429,
            { "retry-after": String(rec.retryAfter) },
          );
        }
        return fail("invalid_credentials", 401);
      }
    }
    await refundAdminAuthAttempt(env, request, attempt.nowMs);
  } else {
    const attempt = await beginAdminAuthAttempt(env, request);
    if (!attempt.allowed) return attempt.response!;
    if (!(await checkAdminPassword(env, state, password))) {
      const rec = await recordLoginFailure(env, request);
      if (rec.locked) {
        return json(
          { ok: false, error: "account_locked", retry_after: rec.retryAfter },
          429,
          { "retry-after": String(rec.retryAfter) },
        );
      }
      return fail("invalid_password", 401);
    }
    await refundAdminAuthAttempt(env, request, attempt.nowMs);
  }

  await clearLoginFailures(env, request);
  const issued = await issueAdminSession(env, request, state.generation);
  if (sec.alertEmail && sec.alertOnSignin) {
    await sendSigninAlertEmail(env, request, sec.alertEmail);
  }
  return jsonWithCookie(
    {
      ok: true,
      admin: true,
      must_change_password: state.isDefault,
      totp_enabled: sec.totpEnabled,
      session_expires_at: issued.expiresAt,
    },
    sessionCookie(issued.token, issued.maxAgeSec),
  );
}

async function changePassword(request: Request, env: Env): Promise<Response> {
  const state = await adminPasswordState(env);
  const authRes = await authenticateAdmin(request, env, { allowDefaultPassword: true, state });
  if (!authRes.ok) return authRes.response;
  const denied = enforceAdminRoutePolicy(authRes.principal, {
    requiredScope: "admin",
    projectAccess: "instance",
  });
  if (denied) return denied;
  const sessionDenied = requireBrowserSession(authRes.principal);
  if (sessionDenied) return sessionDenied;
  const lock = await checkLoginLockout(env, request);
  if (lock.locked) {
    return json(
      { ok: false, error: "account_locked", retry_after: lock.retryAfter },
      429,
      { "retry-after": String(lock.retryAfter) },
    );
  }
  const pwRl = await checkRateLimit(env, request, "admin_password", 10, 900);
  if (!pwRl.allowed) {
    return json(
      { ok: false, error: "too_many_attempts", retry_after: pwRl.retryAfter },
      429,
      { "retry-after": String(pwRl.retryAfter) },
    );
  }
  const body = await readJson(request, JSON_BODY_SMALL_MAX_BYTES);
  const current = typeof body?.current_password === "string" ? body.current_password : "";
  const next = typeof body?.new_password === "string" ? body.new_password : "";
  const pwAttempt = await beginAdminAuthAttempt(env, request);
  if (!pwAttempt.allowed) return pwAttempt.response!;
  if (!(await checkAdminPassword(env, state, current))) {
    const rec = await recordLoginFailure(env, request);
    if (rec.locked) {
      return json(
        { ok: false, error: "account_locked", retry_after: rec.retryAfter },
        429,
        { "retry-after": String(rec.retryAfter) },
      );
    }
    return fail("invalid_password", 401);
  }
  await refundAdminAuthAttempt(env, request, pwAttempt.nowMs);
  const problem = newPasswordProblem(next, current);
  if (problem) return fail(problem, 400);

  const sec = await readAdminSecuritySettings(env);
  if (sec.totpEnabled && sec.totpSecretEnc) {
    const code = str(body?.totp_code ?? body?.code, 32);
    const recovery = str(body?.recovery_code, 32);
    const sfDenied = await verifyAndConsumeSecondFactor(
      env,
      request,
      sec.totpSecretEnc,
      sec.totpLastStep,
      code,
      recovery,
    );
    if (sfDenied) return sfDenied;
  }

  await clearLoginFailures(env, request);
  const generation = await setAdminPassword(env, state, next);
  // A first-run claim that lost a race: another request turned the setup code into a password first.
  if (generation === null) return fail("password_already_set", 409);
  if (sec.alertEmail && !state.isDefault) {
    await sendSecurityAlertEmail(env, request, sec.alertEmail, {
      subject: "Admin password changed",
      summary: "Your admin password was changed",
      detail: "All other sessions and API tokens were revoked.",
    });
  }
  const issued = await issueAdminSession(env, request, generation);
  return jsonWithCookie(
    {
      ok: true,
      admin: true,
      must_change_password: false,
      totp_enabled: sec.totpEnabled,
      session_expires_at: issued.expiresAt,
    },
    sessionCookie(issued.token, issued.maxAgeSec),
  );
}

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

async function overview(env: Env, db: ProjectScope, url: URL): Promise<Response> {
  const days = Math.min(Math.max(int(url.searchParams.get("days"), 30), 7), 90);
  const since = new Date(Date.now() - (days - 1) * DAY_MS).toISOString().slice(0, 10);

  const stats = await db.overviewStats(since);
  const sent = await sentToday(env);
  const config = await mailConfig(env);
  const limit = config.dailySendLimit;
  const projectRow = await getProject(env, db.projectId);
  const attackMode = await getProjectAttackModeStatus(
    env,
    db.projectId,
    projectRow ? parseProjectConfig(projectRow.config) : undefined,
  );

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
    recent: stats.recentCampaigns,
    sending: { sentToday: sent, dailyLimit: limit },
    attackMode,
  });
}

async function subscriberList(db: ProjectScope, url: URL): Promise<Response> {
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

const CSV_COLUMNS = [
  "email",
  "name",
  "status",
  "wants",
  "signed_up_from",
  "signup_version",
  "source",
  "platforms",
  "created_at",
  "confirmed_at",
  "unsubscribed_at",
] as const;

async function subscriberCsv(db: ProjectScope, url: URL): Promise<Response> {
  const filter = subscriberFilter(url);
  const { rows } = await db.listSubscribers(filter, 10_000, 0);
  const views = await db.decorateSubscribers(rows);
  const lines = [CSV_COLUMNS.join(",")];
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
      "content-disposition": `attachment; filename="bydel-subscribers-${new Date()
        .toISOString()
        .slice(0, 10)}.csv"`,
    },
  });
}

async function patchSubscriber(env: Env, request: Request, db: ProjectScope, id: string): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const sub = await db.subscriberById(id);
  if (!sub) return fail("not_found", 404);

  const patch: { name?: string | null; channel?: "stable" | "beta"; status?: SubscriberStatus; at: string } = {
    at: now(),
  };

  if (body.name !== undefined) {
    patch.name = normalizeName(body.name);
  }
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
  return ok({ id });
}

async function deleteSubscriber(env: Env, db: ProjectScope, id: string): Promise<Response> {
  const email = await db.deleteSubscriber(id);
  if (!email) return fail("not_found", 404);
  await finalizeProjectPersonErasure(env, db.projectId, email);
  return ok({ id, deleted: true });
}

// --- campaigns -----------------------------------------------------------

async function campaignList(env: Env, db: ProjectScope): Promise<Response> {
  const rows = await db.listCampaigns(100);
  const out = [];
  for (const row of rows) {
    out.push({
      ...row,
      estimated:
        row.status === "draft" || (row.status === "cancelled" && row.total === 0)
          ? await estimate(env, row.audience, row.platform, db.projectId)
          : row.total,
    });
  }
  return json({ ok: true, rows: out });
}

function campaignFields(body: Record<string, unknown>): { sets: string[]; args: unknown[] } | string {
  const sets: string[] = [];
  const args: unknown[] = [];

  if (body.subject !== undefined) {
    const subject = str(body.subject, LIMITS.subject).replace(/[\r\n]+/g, " ");
    if (!subject) return "subject_required";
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
    if (!["all", "stable", "beta"].includes(audience)) return "invalid_audience";
    sets.push("audience = ?");
    args.push(audience);
  }
  if (body.platform !== undefined) {
    const platform = str(body.platform, 20);
    if (platform && !["linux", "windows", "android", "website"].includes(platform)) {
      return "invalid_platform";
    }
    sets.push("platform = ?");
    args.push(platform || null);
  }
  if (body.scheduled_at !== undefined) {
    const sched = validateScheduledAt(body.scheduled_at);
    if (!sched.ok) return sched.code;
    sets.push("scheduled_at = ?");
    args.push(sched.value);
  }
  return { sets, args };
}

async function createCampaign(request: Request, db: ProjectScope): Promise<Response> {
  const body = await readJson(request, JSON_BODY_CONTENT_MAX_BYTES);
  if (!body) return fail("invalid_body");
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
  await db.createCampaign({ id, subject, preview, bodyMd, audience, platform, scheduledAt: sched.value, at: now() });
  return json({ ok: true, id, scheduled_at: sched.value }, 201);
}

async function getCampaign(env: Env, db: ProjectScope, id: string): Promise<Response> {
  const row = await db.getCampaign(id);
  if (!row) return fail("not_found", 404);
  const open = row.status === "queued" || row.status === "sending";
  const [breakdown, waitingRows, estimated] = await Promise.all([
    db.getCampaignBreakdown(id),
    open ? db.getCampaignWaiting(id) : Promise.resolve(null),
    estimate(env, row.audience, row.platform, db.projectId),
  ]);
  return json({
    ok: true,
    campaign: { ...row, estimated },
    breakdown,
    waiting: waitingRows ? summarizeCampaignWaiting(waitingRows) : null,
  });
}

async function patchCampaign(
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

  const parsed = campaignFields(body);
  if (typeof parsed === "string") return fail(parsed);
  if (!parsed.sets.length) return fail("nothing_to_update");
  const row = await db.updateCampaignFields(id, parsed.sets, parsed.args, now());
  return json({ ok: true, campaign: row });
}

async function deleteCampaign(db: ProjectScope, id: string): Promise<Response> {
  const row = await db.getCampaign(id);
  if (!row) return fail("not_found", 404);
  if (row.status === "sending") return fail("campaign_sending", 409);
  await db.deleteCampaign(id);
  return ok({ id, deleted: true });
}

async function previewCampaign(
  request: Request,
  env: Env,
  db: ProjectScope,
  id: string,
): Promise<Response> {
  const body = (await readJson(request, JSON_BODY_CONTENT_MAX_BYTES)) ?? {};
  const row = await db.getCampaign(id);
  if (!row) return fail("not_found", 404);

  const subject = body.subject !== undefined ? str(body.subject, LIMITS.subject) : row.subject;
  const preview = body.preview !== undefined ? str(body.preview, LIMITS.preview) : row.preview;
  const markdown = body.body_md !== undefined ? str(body.body_md, LIMITS.body) : row.body_md;

  const origin = effectivePublicOrigin(env, (await getInstance(env))?.public_url);
  const config = await mailConfig(env);
  const rendered = renderEmail({
    subject,
    preview,
    markdown: markdown || "Nothing written yet.",
    name: str(body.name, LIMITS.name) || "Alex",
    manageUrl: `${origin}/subscribe/manage?t=preview`,
    unsubscribeUrl: `${origin}/subscribe/unsubscribe?t=preview`,
    footerAddress: config.footerAddress,
  });
  return json({ ok: true, subject: rendered.subject, html: rendered.html, text: rendered.text });
}

async function testCampaign(
  request: Request,
  env: Env,
  db: ProjectScope,
  id: string,
): Promise<Response> {
  const body = await readJson(request, JSON_BODY_CONTENT_MAX_BYTES);
  const to = normalizeEmail(body?.to);
  if (!to) return fail("invalid_email");
  const row = await db.getCampaign(id);
  if (!row) return fail("not_found", 404);

  const origin = effectivePublicOrigin(env, (await getInstance(env))?.public_url);
  const config = await mailConfig(env);
  const rendered = renderEmail({
    subject: `[TEST] ${row.subject}`,
    preview: row.preview,
    markdown: row.body_md || "Nothing written yet.",
    name: null,
    manageUrl: `${origin}/subscribe/manage?t=preview`,
    unsubscribeUrl: `${origin}/subscribe/unsubscribe?t=preview`,
    footerAddress: config.footerAddress,
    test: true,
  });
  const result = await sendMessage(
    env,
    { to, subject: rendered.subject, html: rendered.html, text: rendered.text },
    "test",
    db.projectId,
  );
  return json({
    ok: result.failed.length === 0,
    transport: result.transport,
    error: result.failed[0]?.error,
  });
}

async function queue(request: Request, env: Env, projectId: string, id: string): Promise<Response> {
  const body = (await readJson(request)) ?? {};
  try {
    const hasScheduledAt = Object.prototype.hasOwnProperty.call(body, "scheduled_at");
    const { total, scheduledAt } = await queueCampaign(env, id, projectId, {
      scheduledAt: body.scheduled_at,
      hasScheduledAt,
      allowEmpty: body.allow_empty === true,
    });
    return ok({ id, total, scheduled_at: scheduledAt });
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

async function batch(request: Request, env: Env, projectId: string, id: string): Promise<Response> {
  const body = await readJson(request);
  try {
    const outcome = await sendBatch(env, id, int(body?.size, 0) || undefined, projectId);
    return json({ ok: true, ...outcome });
  } catch (error) {
    const code = error instanceof Error ? error.message : "batch_failed";
    return fail(code, code === "campaign_not_found" ? 404 : 409);
  }
}

async function cancel(db: ProjectScope, id: string): Promise<Response> {
  const row = await db.getCampaign(id);
  if (!row) return fail("not_found", 404);
  if (row.status === "sent") return fail("already_sent", 409);
  const stopped = await db.cancelCampaign(id, now());
  return ok({ id, stopped });
}

// --- outbox --------------------------------------------------------------

async function outbox(env: Env, db: ProjectScope): Promise<Response> {
  const rows = await db.listOutbox(50);
  const activeConn = await resolveConnectionRow(env, {});
  return json({ ok: true, rows, transport: activeConn.adapter });
}

async function readOutboxMail(db: ProjectScope, id: string, principal: AdminPrincipal): Promise<Response> {
  const row = await db.getOutboxItem(id);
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

// --- settings ------------------------------------------------------------

async function settings(env: Env): Promise<Response> {
  const values = await readLegacySettings(env);
  const config = await mailConfig(env);
  return json({
    ok: true,
    settings: values,
    runtime: {
      mailMode: env.MAIL_MODE === "resend" && env.RESEND_API_KEY ? "resend" : "outbox",
      dailySendLimit: config.dailySendLimit,
      sentToday: await sentToday(env),
      siteOrigin: siteOrigin(env),
      environment: env.ENVIRONMENT ?? "dev",
    },
  });
}

const EDITABLE_SETTINGS = new Set([
  "from_name",
  "from_address",
  "reply_to",
  "footer_address",
  "daily_send_limit",
  "public_signup",
]);

async function saveSettings(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const entries: [string, string][] = [];
  for (const [key, raw] of Object.entries(body)) {
    if (!EDITABLE_SETTINGS.has(key)) continue;
    let value = str(raw, 250).replace(/[\r\n]+/g, " ");
    if (key === "public_signup") value = value === "on" ? "on" : "off";
    if (key === "daily_send_limit") {
      const n = Number.parseInt(value, 10);
      value = String(Number.isFinite(n) && n > 0 ? Math.min(n, 5000) : 90);
    }
    entries.push([key, value]);
  }
  if (!entries.length) return fail("nothing_to_update");
  await writeLegacySettings(env, entries);
  return settings(env);
}

// --- connections ---------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function withWebhookUrl(origin: string, conn: MaskedConnection) {
  return {
    ...conn,
    webhook_url: `${origin}/api/webhooks/${conn.id}`,
  };
}

async function resolveAdminOrigin(env: Env): Promise<string> {
  const inst = await getInstance(env);
  return effectivePublicOrigin(env, inst?.public_url);
}

async function createConnectionRoute(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const id = str(body.id, 64);
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return fail("invalid_connection_id", 400);
  const adapter = str(body.adapter, 32);
  const label = str(body.label, 120) || id;

  const res = await createValidatedConnection(env, {
    id,
    adapter,
    label,
    settings: asRecord(body.settings) as ConnectionSettings,
    secrets: asRecord(body.secrets) as ConnectionSecrets,
    webhookSecret: typeof body.webhook_secret === "string" ? body.webhook_secret : null,
    maxPerMinute: body.max_per_minute !== undefined ? int(body.max_per_minute, DEFAULT_MAX_PER_MINUTE) : undefined,
    dailyCap: body.daily_cap === null || body.daily_cap === undefined ? null : int(body.daily_cap, 0),
    queueHighWater:
      body.queue_high_water === null || body.queue_high_water === undefined
        ? null
        : int(body.queue_high_water, 0),
    isDefault: Boolean(body.is_default),
  });
  if (!res.ok) return fail("validation_failed", 400, { problems: res.problems });
  await recordConfigHistory(env, {
    projectId: null,
    entity: "connection",
    entityId: res.connection.id,
    before: null,
    after: res.connection,
  });
  return json({ ok: true, connection: withWebhookUrl(await resolveAdminOrigin(env), res.connection) }, 201);
}

async function updateConnectionRoute(request: Request, env: Env, id: string): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const before = await getMaskedConnection(env, id);
  const res = await updateValidatedConnection(env, id, {
    label: body.label !== undefined ? str(body.label, 120) : undefined,
    settings: body.settings !== undefined ? (asRecord(body.settings) as ConnectionSettings) : undefined,
    secrets: body.secrets !== undefined ? (asRecord(body.secrets) as ConnectionSecrets) : undefined,
    webhookSecret:
      body.webhook_secret !== undefined
        ? typeof body.webhook_secret === "string"
          ? body.webhook_secret
          : null
        : undefined,
    maxPerMinute: body.max_per_minute !== undefined ? int(body.max_per_minute, DEFAULT_MAX_PER_MINUTE) : undefined,
    dailyCap:
      body.daily_cap !== undefined
        ? body.daily_cap === null
          ? null
          : int(body.daily_cap, 0)
        : undefined,
    queueHighWater:
      body.queue_high_water !== undefined
        ? body.queue_high_water === null
          ? null
          : int(body.queue_high_water, 0)
        : undefined,
    isDefault: body.is_default !== undefined ? Boolean(body.is_default) : undefined,
  });
  if (!res.ok) {
    return fail(res.notFound ? "not_found" : "validation_failed", res.notFound ? 404 : 400, {
      problems: res.problems,
    });
  }
  await recordConfigHistory(env, {
    projectId: null,
    entity: "connection",
    entityId: res.connection.id,
    before,
    after: res.connection,
  });
  return json({ ok: true, connection: withWebhookUrl(await resolveAdminOrigin(env), res.connection) });
}

// --- security (S3: attack mode + disposable-domain list) -----------------

async function resolveAdminTargetProject(
  env: Env,
  url: URL,
  fallbackProjectId: string,
  principal: AdminPrincipal,
  bodyProjectId?: unknown,
): Promise<{ ok: true; project: NonNullable<Awaited<ReturnType<typeof getProject>>> } | { ok: false; response: Response }> {
  const raw =
    (typeof bodyProjectId === "string" && bodyProjectId.trim()) ||
    str(url.searchParams.get("project"), 64) ||
    fallbackProjectId;
  if (principal.projectId !== null && raw !== principal.projectId) {
    return {
      ok: false,
      response: fail("project_forbidden", 403, {
        allowed_project: principal.projectId,
        requested_project: raw,
      }),
    };
  }
  const project = await getProject(env, raw);
  if (!project) return { ok: false, response: fail("unknown_project", 404) };
  return { ok: true, project };
}

async function getAttackModeRoute(
  env: Env,
  url: URL,
  fallbackProjectId: string,
  principal: AdminPrincipal,
): Promise<Response> {
  const resolved = await resolveAdminTargetProject(env, url, fallbackProjectId, principal);
  if (!resolved.ok) return resolved.response;
  const status = await getProjectAttackModeStatus(env, resolved.project.id, parseProjectConfig(resolved.project.config));
  return json({ ok: true, attack_mode: status });
}

async function setAttackModeRoute(
  request: Request,
  env: Env,
  url: URL,
  fallbackProjectId: string,
  principal: AdminPrincipal,
): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  if (typeof body.manual !== "boolean") return fail("invalid_manual_flag", 400);

  const resolved = await resolveAdminTargetProject(env, url, fallbackProjectId, principal, body.project_id);
  if (!resolved.ok) return resolved.response;

  const status = await setManualAttackMode(env, resolved.project.id, body.manual, {
    resetAuto: body.reset_auto === true,
  });
  return json({ ok: true, attack_mode: status });
}

async function listDisposableDomainsRoute(env: Env, url: URL): Promise<Response> {
  const query = str(url.searchParams.get("query"), 120) || undefined;
  const limit = Math.min(Math.max(int(url.searchParams.get("limit"), 200), 1), 1000);
  const offset = Math.max(int(url.searchParams.get("offset"), 0), 0);
  const result = await getDisposableDomains(env, { query, limit, offset });
  return json({ ok: true, total: result.total, rows: result.rows });
}

async function addDisposableDomainsRoute(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const rawList: unknown[] = Array.isArray(body.domains)
    ? body.domains
    : typeof body.domain === "string"
      ? [body.domain]
      : [];
  if (!rawList.length) return fail("domains_required", 400);
  if (rawList.length > 500) return fail("too_many_domains", 400);

  const result = await upsertCustomDisposableDomains(env, rawList);
  if (!result.added.length) {
    return fail("invalid_domains", 400, { invalid: result.invalid });
  }
  return json({ ok: true, added: result.added, invalid: result.invalid }, 201);
}

async function deleteDisposableDomainRoute(env: Env, rawDomain: string): Promise<Response> {
  const removed = await deleteDisposableDomain(env, rawDomain);
  return removed ? ok({ domain: rawDomain.trim().toLowerCase(), deleted: true }) : fail("not_found", 404);
}

// --- project send API keys (H15) -----------------------------------------

async function listApiKeysRoute(
  env: Env,
  url: URL,
  fallbackProjectId: string,
  principal: AdminPrincipal,
): Promise<Response> {
  const resolved = await resolveAdminTargetProject(env, url, fallbackProjectId, principal);
  if (!resolved.ok) return resolved.response;
  const rows = await listProjectApiKeys(env, resolved.project.id);
  return json({ ok: true, rows });
}

async function getApiKeyRoute(
  env: Env,
  url: URL,
  fallbackProjectId: string,
  keyId: string,
  principal: AdminPrincipal,
): Promise<Response> {
  const resolved = await resolveAdminTargetProject(env, url, fallbackProjectId, principal);
  if (!resolved.ok) return resolved.response;
  const apiKey = await getProjectApiKey(env, resolved.project.id, keyId);
  return apiKey ? json({ ok: true, api_key: apiKey }) : fail("not_found", 404);
}

async function createApiKeyRoute(
  request: Request,
  env: Env,
  url: URL,
  fallbackProjectId: string,
  principal: AdminPrincipal,
): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const resolved = await resolveAdminTargetProject(env, url, fallbackProjectId, principal, body.project_id);
  if (!resolved.ok) return resolved.response;

  const res = await createProjectApiKey(env, resolved.project.id, {
    label: body.label,
    categories: body.categories,
    ...(body.permissions !== undefined ? { permissions: body.permissions } : {}),
  });
  if (!res.ok) {
    return fail(res.problems[0]?.code ?? "validation_failed", 400, { problems: res.problems });
  }
  return json({ ok: true, api_key: res.apiKey, key: res.key }, 201);
}

async function updateApiKeyRoute(
  request: Request,
  env: Env,
  url: URL,
  fallbackProjectId: string,
  keyId: string,
  principal: AdminPrincipal,
): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const resolved = await resolveAdminTargetProject(env, url, fallbackProjectId, principal, body.project_id);
  if (!resolved.ok) return resolved.response;

  const res = await updateProjectApiKey(env, resolved.project.id, keyId, {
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

async function revokeApiKeyRoute(
  request: Request,
  env: Env,
  url: URL,
  fallbackProjectId: string,
  keyId: string,
  principal: AdminPrincipal,
): Promise<Response> {
  const body = (await readJson(request)) ?? {};
  const resolved = await resolveAdminTargetProject(env, url, fallbackProjectId, principal, body.project_id);
  if (!resolved.ok) return resolved.response;

  const res = await revokeProjectApiKey(env, resolved.project.id, keyId);
  if (!res.ok) return fail("not_found", 404);
  return json({ ok: true, api_key: res.apiKey });
}

async function deleteApiKeyRoute(
  env: Env,
  url: URL,
  fallbackProjectId: string,
  keyId: string,
  principal: AdminPrincipal,
): Promise<Response> {
  const resolved = await resolveAdminTargetProject(env, url, fallbackProjectId, principal);
  if (!resolved.ok) return resolved.response;
  const deleted = await deleteProjectApiKey(env, resolved.project.id, keyId);
  return deleted ? ok({ id: keyId, deleted: true }) : fail("not_found", 404);
}

async function getTurnstileRoute(
  env: Env,
  url: URL,
  fallbackProjectId: string,
  principal: AdminPrincipal,
): Promise<Response> {
  const resolved = await resolveAdminTargetProject(env, url, fallbackProjectId, principal);
  if (!resolved.ok) return resolved.response;
  const turnstile = await getMaskedTurnstileSettings(env, resolved.project);
  return json({ ok: true, turnstile });
}

async function setTurnstileRoute(
  request: Request,
  env: Env,
  url: URL,
  fallbackProjectId: string,
  principal: AdminPrincipal,
): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const resolved = await resolveAdminTargetProject(env, url, fallbackProjectId, principal, body.project_id);
  if (!resolved.ok) return resolved.response;

  const res = await updateProjectTurnstileSettings(env, resolved.project, {
    mode: body.mode,
    site_key: body.site_key,
    secret_key: body.secret_key,
    allowed_hostnames: body.allowed_hostnames,
    min_submit_ms: body.min_submit_ms,
  });
  if (!res.ok) return fail("validation_failed", 400, { problems: res.errors });
  return json({ ok: true, turnstile: res.settings });
}


// --- instance (global, design/13-admin.md & 14.5) ------------------------

function publicUrlIsSet(publicUrl: string | null | undefined): boolean {
  const pub = normalizePublicOrigin(publicUrl);
  return pub !== null && pub !== "https://example.com";
}

async function buildInstancePayload(env: Env) {
  const [instance, defaults, sent, config, importantThreshold] = await Promise.all([
    getInstance(env),
    getInstanceDefaults(env),
    sentToday(env),
    mailConfig(env),
    getImportantComplaintThreshold(env),
  ]);
  return {
    instance,
    version: APP_VERSION,
    defaults: {
      daily_cap: defaults.daily_cap ? Number.parseInt(defaults.daily_cap, 10) : config.dailySendLimit,
      immediate_reserve: defaults.immediate_reserve ? Number.parseInt(defaults.immediate_reserve, 10) : 10,
      default_connection_id: defaults.default_connection_id ?? null,
      fallback_layout: defaults.fallback_layout ?? "default",
      confirmation: defaults.confirmation === "off" ? "off" : "on",
      important_complaint_threshold: importantThreshold,
      retention_days: defaults.retention_days ? Number.parseInt(defaults.retention_days, 10) : 90,
      alert_email: defaults.alert_email ?? null,
      landing_page: parseLandingPageSettings(defaults[LANDING_PAGE_DEFAULT_KEY]),
    },
    runtime: {
      sentToday: sent,
      dailyLimit: config.dailySendLimit,
      // SITE_ORIGIN is the deployment variable; the operator's Public URL (when set) wins over it for
      // links in email (env.ts effectivePublicOrigin). Both are reported so the admin can explain them.
      siteOrigin: siteOrigin(env),
      siteOriginSet: normalizePublicOrigin(env.SITE_ORIGIN) !== null,
      emailLinkOrigin: effectivePublicOrigin(env, instance?.public_url),
      emailLinkOriginSource: publicUrlIsSet(instance?.public_url)
        ? "public_url"
        : normalizePublicOrigin(env.SITE_ORIGIN)
          ? "site_origin"
          : "default",
      environment: env.ENVIRONMENT ?? "dev",
    },
  };
}

async function getInstanceRoute(env: Env): Promise<Response> {
  return json({ ok: true, ...(await buildInstancePayload(env)) });
}

async function updateInstanceRoute(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const nonConf = checkNonConfigurableOverrides(body);
  if (nonConf.length) return fail("non_configurable_field", 400, { problems: nonConf });

  const beforeInst = await getInstance(env);
  const beforeDefaults = await getInstanceDefaults(env);

  const instPatch: { name?: string; public_url?: string; setup_done_at?: string | null } = {};
  if (body.name !== undefined) {
    const name = str(body.name, 120);
    if (!name) return fail("invalid_name", 400);
    instPatch.name = name;
  }
  if (body.public_url !== undefined) {
    const rawPublicUrl = str(body.public_url, 300);
    if (rawPublicUrl) {
      const normalized = normalizePublicOrigin(rawPublicUrl);
      if (!normalized) return fail("invalid_public_url", 400);
      instPatch.public_url = normalized;
    } else {
      instPatch.public_url = "";
    }
  }
  if (body.setup_done === true) {
    instPatch.setup_done_at = now();
  } else if (body.setup_done_at !== undefined) {
    instPatch.setup_done_at = body.setup_done_at === null ? null : str(body.setup_done_at, 64);
  }

  const defInput = (body.defaults && typeof body.defaults === "object" && !Array.isArray(body.defaults)
    ? body.defaults
    : body) as Record<string, unknown>;

  let warning: string | undefined;
  let updatedDefaults = false;
  let confirmationTurnedOff = false;

  if (defInput.daily_cap !== undefined) {
    const cap = Number(defInput.daily_cap);
    if (!Number.isInteger(cap) || cap < 1 || cap > 1_000_000) return fail("invalid_daily_cap", 400);
    await setInstanceDefault(env, "daily_cap", String(cap));
    updatedDefaults = true;
  }
  if (defInput.immediate_reserve !== undefined) {
    const res = Number(defInput.immediate_reserve);
    if (!Number.isInteger(res) || res < 0 || res > 100_000) return fail("invalid_immediate_reserve", 400);
    await setInstanceDefault(env, "immediate_reserve", String(res));
    updatedDefaults = true;
  }
  if (defInput.default_connection_id !== undefined) {
    if (defInput.default_connection_id === null || defInput.default_connection_id === "") {
      await deleteInstanceDefault(env, "default_connection_id");
    } else {
      const connId = str(defInput.default_connection_id, 64);
      const okDefault = await makeDefaultConnection(env, connId);
      if (!okDefault) return fail("connection_not_found", 404);
    }
    updatedDefaults = true;
  }
  if (defInput.fallback_layout !== undefined) {
    const fl = str(defInput.fallback_layout, 64);
    if (!fl) return fail("invalid_fallback_layout", 400);
    await setInstanceDefault(env, "fallback_layout", fl);
    updatedDefaults = true;
  }
  if (defInput.confirmation !== undefined) {
    const conf = str(defInput.confirmation, 10);
    if (conf !== "on" && conf !== "off") return fail("invalid_confirmation", 400);
    if (conf === "off" && beforeDefaults.confirmation !== "off") {
      warning = CONFIRMATION_OFF_WARNING_TEXT;
      confirmationTurnedOff = true;
    }
    await setInstanceDefault(env, "confirmation", conf);
    updatedDefaults = true;
  }
  if (defInput.important_complaint_threshold !== undefined) {
    const thr = Number(defInput.important_complaint_threshold);
    if (!Number.isFinite(thr) || thr <= 0 || thr > 1) return fail("invalid_important_complaint_threshold", 400);
    await setImportantComplaintThreshold(env, thr);
    updatedDefaults = true;
  }
  if (defInput.retention_days !== undefined) {
    const days = Number(defInput.retention_days);
    if (!Number.isInteger(days) || days < 1 || days > 3650) return fail("invalid_retention_days", 400);
    await setInstanceDefault(env, "retention_days", String(days));
    updatedDefaults = true;
  }
  if (defInput.alert_email !== undefined) {
    if (defInput.alert_email === null || str(defInput.alert_email, 254) === "") {
      await deleteInstanceDefault(env, "alert_email");
    } else {
      const email = normalizeEmail(str(defInput.alert_email, 254));
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return fail("invalid_alert_email", 400);
      }
      await setInstanceDefault(env, "alert_email", email);
    }
    updatedDefaults = true;
  }

  // Public landing page at `/` (14.8): enabled toggle, custom title/text, and link toggles.
  if (defInput.landing_page !== undefined) {
    const currentLanding = parseLandingPageSettings(beforeDefaults[LANDING_PAGE_DEFAULT_KEY]);
    const validated = validateLandingPagePatch(defInput.landing_page, currentLanding);
    if (!validated.ok) return fail(validated.code, 400, { detail: validated.message });
    await setInstanceDefault(env, LANDING_PAGE_DEFAULT_KEY, JSON.stringify(validated.value));
    updatedDefaults = true;
  }

  const hasInstChanges = Object.keys(instPatch).length > 0;
  if (!hasInstChanges && !updatedDefaults) return fail("nothing_to_update", 400);

  if (hasInstChanges) {
    await updateInstance(env, instPatch);
  }

  // Automatic protections when instance confirmation is turned off (11.5):
  // Any active project that inherits the instance default gets Turnstile (for web) + welcome email enabled.
  const autoProtections: {
    turnstile_enabled_projects: string[];
    welcome_enabled_projects: string[];
  } = { turnstile_enabled_projects: [], welcome_enabled_projects: [] };
  if (confirmationTurnedOff && body.apply_protections !== false) {
    const projects = await listProjects(env);
    for (const proj of projects) {
      if (proj.status !== "active") continue;
      const cfg = parseProjectConfig(proj.config);
      const beforeEff = resolveEffectiveConfirmationFromConfig("on", cfg);
      const afterEff = resolveEffectiveConfirmationFromConfig("off", cfg);
      const tr = detectConfirmationTransitions(
        beforeEff,
        afterEff,
        cfg.confirmation.attack_fallback,
        cfg.confirmation.attack_fallback,
      );
      if (!tr.anyTurnedOff) continue;
      if (tr.webTurnedOff && cfg.turnstile?.mode !== "always") {
        const nextCfg = {
          ...cfg,
          turnstile: {
            ...(cfg.turnstile ?? { mode: "always" as const, site_key: null, allowed_hostnames: [] }),
            mode: "always" as const,
          },
        };
        await updateProject(env, proj.id, { config: JSON.stringify(nextCfg) });
        autoProtections.turnstile_enabled_projects.push(proj.id);
      }
      const projDb = scope(env, proj.id);
      if (await ensureWelcomeCategoryEnabled(projDb)) {
        autoProtections.welcome_enabled_projects.push(proj.id);
      }
    }
  }

  const afterInst = await getInstance(env);
  const afterDefaults = await getInstanceDefaults(env);
  await recordConfigHistory(env, {
    projectId: null,
    entity: "instance",
    entityId: afterInst?.id ?? beforeInst?.id ?? "instance",
    before: { instance: beforeInst, defaults: beforeDefaults },
    after: { instance: afterInst, defaults: afterDefaults },
  });

  const hasAutoProtections =
    autoProtections.turnstile_enabled_projects.length > 0 ||
    autoProtections.welcome_enabled_projects.length > 0;

  return json({
    ok: true,
    ...(warning ? { warning } : {}),
    ...(hasAutoProtections ? { auto_protections: autoProtections } : {}),
    ...(await buildInstancePayload(env)),
  });
}

// --- adapters catalog ----------------------------------------------------

function listAdaptersRoute(): Response {
  const rows = listAdapters().map((a) => ({
    kind: a.kind,
    label: a.label,
    capabilities: a.capabilities,
    settings_schema: a.settingsSchema,
  }));
  return json({ ok: true, rows });
}

// --- projects & all-projects overview ------------------------------------

async function listProjectsRoute(env: Env, restrictProjectId: string | null = null): Promise<Response> {
  const [allProjects, allHosts, statsMap] = await Promise.all([
    listProjects(env),
    listProjectHosts(env),
    allProjectsOverviewStats(env),
  ]);
  const projects = restrictProjectId ? allProjects.filter((p) => p.id === restrictProjectId) : allProjects;
  const hostsByProject = new Map<string, { host: string; is_primary: boolean }[]>();
  for (const h of allHosts) {
    const list = hostsByProject.get(h.project_id) ?? [];
    list.push({ host: h.host, is_primary: h.is_primary === 1 });
    hostsByProject.set(h.project_id, list);
  }
  const rows = projects.map((p) => {
    const st = statsMap.get(p.id);
    return {
      id: p.id,
      name: p.name,
      status: p.status,
      config: parseProjectConfig(p.config),
      hosts: hostsByProject.get(p.id) ?? [],
      counts: {
        subscribed: st?.subscribed ?? 0,
        pending: st?.pending ?? 0,
        unsubscribed: st?.unsubscribed ?? 0,
        bounced: st?.bounced ?? 0,
        complained: st?.complained ?? 0,
        campaigns_total: st?.campaigns_total ?? 0,
        campaigns_sent: st?.campaigns_sent ?? 0,
      },
      created_at: p.created_at,
      updated_at: p.updated_at,
    };
  });
  return json({ ok: true, rows });
}

async function allProjectsOverviewRoute(env: Env): Promise<Response> {
  const [projects, statsMap, sent, config, suppressionsTotal] = await Promise.all([
    listProjects(env),
    allProjectsOverviewStats(env),
    sentToday(env),
    mailConfig(env),
    countSuppressions(env),
  ]);
  const totals = {
    projects: projects.length,
    active_projects: projects.filter((p) => p.status === "active").length,
    subscribed: 0,
    pending: 0,
    unsubscribed: 0,
    bounced: 0,
    complained: 0,
    campaigns_total: 0,
    campaigns_sent: 0,
    suppressions: suppressionsTotal,
  };
  const perProject = projects.map((p) => {
    const st = statsMap.get(p.id);
    const subscribed = st?.subscribed ?? 0;
    const pending = st?.pending ?? 0;
    const unsubscribed = st?.unsubscribed ?? 0;
    const bounced = st?.bounced ?? 0;
    const complained = st?.complained ?? 0;
    const campaignsTotal = st?.campaigns_total ?? 0;
    const campaignsSent = st?.campaigns_sent ?? 0;
    totals.subscribed += subscribed;
    totals.pending += pending;
    totals.unsubscribed += unsubscribed;
    totals.bounced += bounced;
    totals.complained += complained;
    totals.campaigns_total += campaignsTotal;
    totals.campaigns_sent += campaignsSent;
    return {
      id: p.id,
      name: p.name,
      status: p.status,
      subscribed,
      pending,
      unsubscribed,
      bounced,
      complained,
      campaigns_total: campaignsTotal,
      campaigns_sent: campaignsSent,
    };
  });

  return json({
    ok: true,
    totals,
    projects: perProject,
    sending: { sentToday: sent, dailyLimit: config.dailySendLimit },
  });
}

async function createProjectRoute(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const nonConf = checkNonConfigurableOverrides(body);
  if (nonConf.length) return fail("non_configurable_field", 400, { problems: nonConf });

  const id = str(body.id, 32).toLowerCase();
  if (!isValidProjectSlug(id)) return fail("invalid_project_slug", 400);
  if (await getProject(env, id)) return fail("project_exists", 409);

  const name = str(body.name, 120) || id;
  const status = (["active", "paused", "archived"].includes(str(body.status, 20))
    ? str(body.status, 20)
    : "active") as ProjectStatus;

  const cfgInput = body.config !== undefined ? body.config : DEFAULT_PROJECT_CONFIG;
  const validated = validateProjectConfig(cfgInput);
  if (!validated.ok) return fail("invalid_config", 400, { errors: validated.errors });

  const instDefaults = await getInstanceDefaults(env);
  const instConfirm = normalizeInstanceConfirmation(instDefaults.confirmation);
  const effectiveConf = resolveEffectiveConfirmationFromConfig(instConfirm, validated.value);
  const anyOff = Object.values(effectiveConf).some((e) => e.value === "off");
  const webOff = effectiveConf.website.value === "off" || effectiveConf.hosted_page.value === "off";
  const explicitTurnstileMode =
    body.config &&
    typeof body.config === "object" &&
    !Array.isArray(body.config) &&
    (body.config as Record<string, unknown>).turnstile &&
    typeof (body.config as Record<string, unknown>).turnstile === "object" &&
    ((body.config as Record<string, unknown>).turnstile as Record<string, unknown>).mode !== undefined;

  const autoProtections: { turnstile_mode_set?: "always"; welcome_enabled?: boolean } = {};
  if (webOff && !explicitTurnstileMode && validated.value.turnstile?.mode !== "always") {
    validated.value.turnstile = {
      ...(validated.value.turnstile ?? { mode: "always", site_key: null, allowed_hostnames: [] }),
      mode: "always",
    };
    autoProtections.turnstile_mode_set = "always";
  }

  const hostsToAdd: { host: string; isPrimary: boolean }[] = [];
  if (Array.isArray(body.hosts)) {
    const seenHosts = new Set<string>();
    for (const rawH of body.hosts) {
      const rawHost =
        typeof rawH === "string"
          ? rawH
          : rawH && typeof rawH === "object"
            ? (rawH as Record<string, unknown>).host
            : null;
      const host = normalizeBareHostname(rawHost);
      if (!host || seenHosts.has(host)) {
        return fail("invalid_host", 400);
      }
      seenHosts.add(host);
      if (await getProjectHost(env, host)) return fail("host_taken", 409, { host });
      hostsToAdd.push({
        host,
        isPrimary: Boolean(rawH && typeof rawH === "object" && (rawH as Record<string, unknown>).is_primary),
      });
    }
  }

  // Newly created projects have no senders yet; leave defaults.sender_id empty until a sender is added (B2).
  validated.value.defaults.sender_id = "";

  await createProject(env, { id, name, status, config: JSON.stringify(validated.value) });
  for (const h of hostsToAdd) {
    await addProjectHost(env, h.host, id, h.isPrimary);
  }

  // Seed built-in system categories + requested presets (design/11-email-config.md 11.2)
  const presetsMode = str(body.presets, 20) || "default";
  if (presetsMode === "minimal") {
    await seedProjectCategories(env, id, { presetIds: [] });
  } else if (presetsMode === "release") {
    await seedProjectCategories(env, id, { includeReleasePresets: true });
  } else {
    await seedProjectCategories(env, id);
  }

  if (anyOff && body.enable_welcome !== false) {
    const projDb = scope(env, id);
    if (await ensureWelcomeCategoryEnabled(projDb)) {
      autoProtections.welcome_enabled = true;
    }
  }

  const created = (await getProject(env, id))!;
  await recordConfigHistory(env, {
    projectId: id,
    entity: "project",
    entityId: id,
    before: null,
    after: created,
  });

  const hasAuto = Object.keys(autoProtections).length > 0;
  return json(
    {
      ok: true,
      ...(anyOff ? { warning: CONFIRMATION_OFF_WARNING_TEXT } : {}),
      ...(hasAuto ? { auto_protections: autoProtections } : {}),
      project: {
        id: created.id,
        name: created.name,
        status: created.status,
        config: parseProjectConfig(created.config),
        hosts: hostsToAdd.map((h) => ({ host: h.host, is_primary: h.isPrimary })),
        effective_confirmation: effectiveConf,
        effective_confirmation_summary: formatConfirmationSummary(effectiveConf),
        created_at: created.created_at,
        updated_at: created.updated_at,
      },
    },
    201,
  );
}

// --- suppressions (global, rule 5.10) ------------------------------------

async function listSuppressionsRoute(env: Env, url: URL): Promise<Response> {
  const { limit, offset, page } = paging(url);
  const query = str(url.searchParams.get("query"), 120) || undefined;
  const reason = str(url.searchParams.get("reason"), 20) || undefined;
  const projectId = str(url.searchParams.get("project"), 64) || undefined;
  const res = await listSuppressions(env, { query, reason, projectId, limit, offset });
  return json({ ok: true, page, limit, total: res.total, rows: res.rows });
}

async function suppressionsCsvRoute(env: Env, url: URL): Promise<Response> {
  const query = str(url.searchParams.get("query"), 120) || undefined;
  const reason = str(url.searchParams.get("reason"), 20) || undefined;
  const projectId = str(url.searchParams.get("project"), 64) || undefined;
  const { rows } = await listSuppressions(env, { query, reason, projectId, limit: 10_000, offset: 0 });
  const lines = ["email,reason,project_id,created_at"];
  for (const r of rows) {
    lines.push([r.email, r.reason, r.project_id ?? "", r.created_at].map(csvCell).join(","));
  }
  return new Response(`${lines.join("\n")}\n`, {
    headers: {
      ...CSV_SECURITY_HEADERS,
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="bydel-suppressions-${new Date().toISOString().slice(0, 10)}.csv"`,
    },
  });
}

async function addSuppressionRoute(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const email = normalizeEmail(body.email);
  if (!email) return fail("invalid_email", 400);
  const reason = (str(body.reason, 20) || "manual") as SuppressionReason;
  if (!SUPPRESSION_REASONS.has(reason)) return fail("invalid_reason", 400);
  const projectId =
    body.project_id !== undefined && body.project_id !== null && body.project_id !== ""
      ? str(body.project_id, 64)
      : null;
  if (projectId && !(await getProject(env, projectId))) return fail("unknown_project", 404);

  const before = await getSuppression(env, email);
  await addSuppression(env, email, reason, projectId);
  const after = await getSuppression(env, email);
  await recordConfigHistory(env, {
    projectId,
    entity: "suppression",
    entityId: email,
    before,
    after,
  });
  return json({ ok: true, suppression: after }, 201);
}

async function deleteSuppressionRoute(env: Env, rawEmail: string): Promise<Response> {
  const email = rawEmail.trim().toLowerCase();
  const before = await getSuppression(env, email);
  if (!before) return fail("not_found", 404);
  await removeSuppression(env, email);
  await recordConfigHistory(env, {
    projectId: before.project_id,
    entity: "suppression",
    entityId: email,
    before,
    after: null,
  });
  return ok({ email, deleted: true });
}

// --- config history (global, rule 5.10) ----------------------------------

async function listHistoryRoute(env: Env, url: URL): Promise<Response> {
  const { limit, offset, page } = paging(url);
  const projectParam = url.searchParams.get("project");
  const projectId =
    projectParam === null || projectParam === ""
      ? undefined
      : projectParam === "instance"
        ? null
        : str(projectParam, 64);
  const entity = str(url.searchParams.get("entity"), 40) || undefined;
  const res = await listConfigHistoryPaged(env, { projectId, entity, limit, offset });
  return json({ ok: true, page, limit, total: res.total, rows: res.rows });
}

// --- config export & import (14.5) ---------------------------------------

async function exportConfigRoute(env: Env, url: URL): Promise<Response> {
  const projectId = str(url.searchParams.get("project"), 64) || undefined;
  const bundle = await exportConfig(env, { projectId });
  if (!bundle) return fail("unknown_project", 404);
  return json({ ok: true, ...bundle });
}

async function importConfigRoute(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request, JSON_BODY_LARGE_MAX_BYTES);
  if (!body) return fail("invalid_body");
  const dryRun = body.dry_run === true;
  const payload = body.config && typeof body.config === "object" ? body.config : body;
  const res = await importConfig(env, payload, { dryRun });
  if (!res.ok) return fail("validation_failed", 400, { problems: res.problems });
  return json({ ok: true, summary: res.summary });
}
