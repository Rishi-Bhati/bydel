import type { Env } from "../env";
import { now, uuid, siteOrigin } from "../env";
import {
  DEFAULT_PROJECT_ID,
  getProject,
  LIMITS,
  normalizeName,
  readLegacySettings,
  scope,
  writeLegacySettings,
  type CampaignRow,
  type ProjectScope,
  type SubscriberFilterInput,
  type SubscriberStatus,
} from "../data";
import { getProjectAttackModeStatus, setManualAttackMode } from "../attack-mode";
import { getMaskedTurnstileSettings, updateProjectTurnstileSettings } from "../turnstile";
import {
  deleteDisposableDomain,
  getDisposableDomains,
  resetDisposableDomains,
  upsertCustomDisposableDomains,
} from "../disposable";
import { parseProjectConfig } from "../config";
import { fail, int, json, ok, readJson, str } from "../http";
import {
  adminPasswordState,
  checkAdminPassword,
  clearCookie,
  isAdmin,
  jsonWithCookie,
  newPasswordProblem,
  requireAdmin,
  sessionCookie,
  setAdminPassword,
  signSession,
} from "../auth";
import { allow } from "../ratelimit";
import { renderEmail } from "../template";
import { sendMessage, sentToday } from "../mail";
import { estimate, queueCampaign, sendBatch } from "../campaigns";
import { mailConfig } from "../settings";
import {
  createValidatedConnection,
  getMaskedConnection,
  listMaskedConnections,
  removeConnection,
  resolveConnectionRow,
  testSavedConnection,
  updateValidatedConnection,
} from "../delivery";
import type { ConnectionSecrets, ConnectionSettings } from "../adapters/types";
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

const DAY_MS = 86_400_000;

export async function handleAdmin(
  request: Request,
  env: Env,
  url: URL,
  projectId = DEFAULT_PROJECT_ID,
): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, "");
  const rest = path.slice("/api/newsletter/admin".length) || "/";
  const method = request.method.toUpperCase();

  // --- auth -------------------------------------------------------------
  if (rest === "/login" && method === "POST") return login(request, env);
  if (rest === "/logout" && method === "POST") {
    return json({ ok: true }, 200, { "set-cookie": clearCookie() });
  }
  if (rest === "/session" && method === "GET") {
    const state = await adminPasswordState(env);
    const admin = await isAdmin(request, env, state);
    return json({ ok: true, admin, ...(admin ? { must_change_password: state.isDefault } : {}) });
  }
  if (rest === "/password" && method === "POST") return changePassword(request, env);

  const denied = await requireAdmin(request, env);
  if (denied) return denied;

  const db = scope(env, projectId);

  // --- overview ---------------------------------------------------------
  if (rest === "/overview" && method === "GET") return overview(env, db, url);

  // --- subscribers ------------------------------------------------------
  if (rest === "/subscribers" && method === "GET") return subscriberList(db, url);
  if (rest === "/subscribers.csv" && method === "GET") return subscriberCsv(db, url);
  if (rest.startsWith("/subscribers/") && method === "PATCH") {
    return patchSubscriber(request, db, rest.slice("/subscribers/".length));
  }
  if (rest.startsWith("/subscribers/") && method === "DELETE") {
    return deleteSubscriber(db, rest.slice("/subscribers/".length));
  }

  // --- campaigns --------------------------------------------------------
  if (rest === "/campaigns" && method === "GET") return campaignList(env, db);
  if (rest === "/campaigns" && method === "POST") return createCampaign(request, db);

  const campaignMatch = /^\/campaigns\/([a-f0-9-]{36})(\/[a-z]+)?$/.exec(rest);
  if (campaignMatch) {
    const id = campaignMatch[1]!;
    const action = campaignMatch[2] ?? "";
    if (action === "" && method === "GET") return getCampaign(env, db, id);
    if (action === "" && method === "PATCH") return patchCampaign(request, db, id);
    if (action === "" && method === "DELETE") return deleteCampaign(db, id);
    if (action === "/preview" && method === "POST") return previewCampaign(request, env, db, id);
    if (action === "/test" && method === "POST") return testCampaign(request, env, db, id);
    if (action === "/queue" && method === "POST") return queue(env, db.projectId, id);
    if (action === "/batch" && method === "POST") return batch(request, env, db.projectId, id);
    if (action === "/cancel" && method === "POST") return cancel(db, id);
  }

  // --- outbox (development transport) -----------------------------------
  if (rest === "/outbox" && method === "GET") return outbox(env, db);
  if (rest === "/outbox" && method === "DELETE") {
    await db.clearOutbox();
    return ok({ cleared: true });
  }
  const mailMatch = /^\/outbox\/([a-f0-9-]{36})$/.exec(rest);
  if (mailMatch && method === "GET") return readOutboxMail(db, mailMatch[1]!);

  // --- settings ---------------------------------------------------------
  if (rest === "/settings" && method === "GET") return settings(env);
  if (rest === "/settings" && method === "PUT") return saveSettings(request, env);

  // --- connections (masked; secrets never returned) ---------------------
  if (rest === "/connections" && method === "GET") {
    return json({ ok: true, rows: await listMaskedConnections(env) });
  }
  if (rest === "/connections" && method === "POST") return createConnectionRoute(request, env);
  const connMatch = /^\/connections\/([a-zA-Z0-9_-]{1,64})(\/test)?$/.exec(rest);
  if (connMatch) {
    const connId = connMatch[1]!;
    const action = connMatch[2] ?? "";
    if (action === "" && method === "GET") {
      const conn = await getMaskedConnection(env, connId);
      return conn ? json({ ok: true, connection: conn }) : fail("not_found", 404);
    }
    if (action === "" && method === "PATCH") return updateConnectionRoute(request, env, connId);
    if (action === "" && method === "DELETE") {
      const deleted = await removeConnection(env, connId);
      return deleted ? ok({ id: connId, deleted: true }) : fail("not_found", 404);
    }
    if (action === "/test" && method === "POST") {
      const check = await testSavedConnection(env, connId);
      return json({ ok: check.ok, check }, check.code === "not_found" ? 404 : 200);
    }
  }

  // --- security (S2: Turnstile; S3: attack mode + disposable-domain list) -
  if (rest === "/security/turnstile") {
    if (method === "GET") return getTurnstileRoute(env, url, db.projectId);
    if (method === "PUT") return setTurnstileRoute(request, env, url, db.projectId);
  }
  if (rest === "/security/attack-mode") {
    if (method === "GET") return getAttackModeRoute(env, url, db.projectId);
    if (method === "PUT") return setAttackModeRoute(request, env, url, db.projectId);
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
    if (method === "GET") return listApiKeysRoute(env, url, db.projectId);
    if (method === "POST") return createApiKeyRoute(request, env, url, db.projectId);
  }
  const apiKeyMatch = /^\/api-keys\/([a-f0-9-]{36})(\/revoke)?$/.exec(rest);
  if (apiKeyMatch) {
    const keyId = apiKeyMatch[1]!;
    const action = apiKeyMatch[2] ?? "";
    if (action === "" && method === "GET") return getApiKeyRoute(env, url, db.projectId, keyId);
    if (action === "" && method === "PATCH") return updateApiKeyRoute(request, env, url, db.projectId, keyId);
    if (action === "" && method === "DELETE") return deleteApiKeyRoute(env, url, db.projectId, keyId);
    if (action === "/revoke" && method === "POST") return revokeApiKeyRoute(request, env, url, db.projectId, keyId);
  }

  return fail("not_found", 404);
}

async function login(request: Request, env: Env): Promise<Response> {
  if (!(await allow(env, request, "admin_login", 20, 900))) {
    return fail("too_many_attempts", 429);
  }
  const body = await readJson(request);
  const password = str(body?.password, 200);
  if (!password) return fail("password_required", 400);
  const state = await adminPasswordState(env);
  if (!(await checkAdminPassword(state, password))) {
    return fail("invalid_password", 401);
  }
  const token = await signSession(env, state.generation);
  return jsonWithCookie({ ok: true, admin: true, must_change_password: state.isDefault }, sessionCookie(token));
}

async function changePassword(request: Request, env: Env): Promise<Response> {
  const state = await adminPasswordState(env);
  const denied = await requireAdmin(request, env, { allowDefaultPassword: true, state });
  if (denied) return denied;
  if (!(await allow(env, request, "admin_password", 10, 900))) {
    return fail("too_many_attempts", 429);
  }
  const body = await readJson(request);
  const current = typeof body?.current_password === "string" ? body.current_password : "";
  const next = typeof body?.new_password === "string" ? body.new_password : "";
  if (!(await checkAdminPassword(state, current))) return fail("invalid_password", 401);
  const problem = newPasswordProblem(next, current);
  if (problem) return fail(problem, 400);
  const generation = await setAdminPassword(env, state, next);
  const token = await signSession(env, generation);
  return jsonWithCookie({ ok: true, admin: true, must_change_password: false }, sessionCookie(token));
}

function paging(url: URL): { limit: number; offset: number; page: number } {
  const limit = Math.min(Math.max(int(url.searchParams.get("limit"), 25), 1), 200);
  const page = Math.max(int(url.searchParams.get("page"), 1), 1);
  return { limit, offset: (page - 1) * limit, page };
}

function subscriberFilter(url: URL): SubscriberFilterInput {
  const filter: SubscriberFilterInput = {};
  const q = str(url.searchParams.get("query"), 120);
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

function csvCell(value: unknown): string {
  const s = String(value ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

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
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="bydel-subscribers-${new Date()
        .toISOString()
        .slice(0, 10)}.csv"`,
      "cache-control": "no-store",
    },
  });
}

async function patchSubscriber(request: Request, db: ProjectScope, id: string): Promise<Response> {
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

  const updated = await db.updateSubscriberFields(id, patch);
  if (!updated) return fail("nothing_to_update");
  return ok({ id });
}

async function deleteSubscriber(db: ProjectScope, id: string): Promise<Response> {
  await db.deleteSubscriber(id);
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
        row.status === "draft" || row.status === "cancelled"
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
  return { sets, args };
}

async function createCampaign(request: Request, db: ProjectScope): Promise<Response> {
  const body = await readJson(request);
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

  const id = uuid();
  await db.createCampaign({ id, subject, preview, bodyMd, audience, platform, at: now() });
  return json({ ok: true, id }, 201);
}

async function getCampaign(env: Env, db: ProjectScope, id: string): Promise<Response> {
  const row = await db.getCampaign(id);
  if (!row) return fail("not_found", 404);
  const breakdown = await db.getCampaignBreakdown(id);
  return json({
    ok: true,
    campaign: { ...row, estimated: await estimate(env, row.audience, row.platform, db.projectId) },
    breakdown,
  });
}

async function patchCampaign(request: Request, db: ProjectScope, id: string): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const existing = await db.getCampaign(id);
  if (!existing) return fail("not_found", 404);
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
  const body = (await readJson(request)) ?? {};
  const row = await db.getCampaign(id);
  if (!row) return fail("not_found", 404);

  const subject = body.subject !== undefined ? str(body.subject, LIMITS.subject) : row.subject;
  const preview = body.preview !== undefined ? str(body.preview, LIMITS.preview) : row.preview;
  const markdown = body.body_md !== undefined ? str(body.body_md, LIMITS.body) : row.body_md;

  const origin = siteOrigin(env);
  const config = await mailConfig(env);
  const rendered = renderEmail({
    subject,
    preview,
    markdown: markdown || "_Nothing written yet._",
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
  const body = await readJson(request);
  const to = str(body?.to, LIMITS.email).toLowerCase();
  if (!to.includes("@")) return fail("invalid_email");
  const row = await db.getCampaign(id);
  if (!row) return fail("not_found", 404);

  const origin = siteOrigin(env);
  const config = await mailConfig(env);
  const rendered = renderEmail({
    subject: `[TEST] ${row.subject}`,
    preview: row.preview,
    markdown: row.body_md || "_Nothing written yet._",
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

async function queue(env: Env, projectId: string, id: string): Promise<Response> {
  try {
    const { total } = await queueCampaign(env, id, projectId);
    return ok({ id, total });
  } catch (error) {
    const code = error instanceof Error ? error.message : "queue_failed";
    return fail(code, code === "campaign_not_found" ? 404 : 409);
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

async function readOutboxMail(db: ProjectScope, id: string): Promise<Response> {
  const row = await db.getOutboxItem(id);
  if (!row) return fail("not_found", 404);
  return json({
    ok: true,
    html: row.html,
    text: row.text,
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
    maxPerMinute: body.max_per_minute !== undefined ? int(body.max_per_minute, 60) : 60,
    dailyCap: body.daily_cap === null || body.daily_cap === undefined ? null : int(body.daily_cap, 0),
    queueHighWater:
      body.queue_high_water === null || body.queue_high_water === undefined
        ? null
        : int(body.queue_high_water, 0),
    isDefault: Boolean(body.is_default),
  });
  if (!res.ok) return fail("validation_failed", 400, { problems: res.problems });
  return json({ ok: true, connection: res.connection }, 201);
}

async function updateConnectionRoute(request: Request, env: Env, id: string): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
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
    maxPerMinute: body.max_per_minute !== undefined ? int(body.max_per_minute, 60) : undefined,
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
  return json({ ok: true, connection: res.connection });
}

// --- security (S3: attack mode + disposable-domain list) -----------------

async function resolveAdminTargetProject(env: Env, url: URL, fallbackProjectId: string, bodyProjectId?: unknown) {
  const raw =
    (typeof bodyProjectId === "string" && bodyProjectId.trim()) ||
    str(url.searchParams.get("project"), 64) ||
    fallbackProjectId;
  const project = await getProject(env, raw);
  return project;
}

async function getAttackModeRoute(env: Env, url: URL, fallbackProjectId: string): Promise<Response> {
  const project = await resolveAdminTargetProject(env, url, fallbackProjectId);
  if (!project) return fail("unknown_project", 404);
  const status = await getProjectAttackModeStatus(env, project.id, parseProjectConfig(project.config));
  return json({ ok: true, attack_mode: status });
}

async function setAttackModeRoute(
  request: Request,
  env: Env,
  url: URL,
  fallbackProjectId: string,
): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  if (typeof body.manual !== "boolean") return fail("invalid_manual_flag", 400);

  const project = await resolveAdminTargetProject(env, url, fallbackProjectId, body.project_id);
  if (!project) return fail("unknown_project", 404);

  const status = await setManualAttackMode(env, project.id, body.manual, {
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

async function listApiKeysRoute(env: Env, url: URL, fallbackProjectId: string): Promise<Response> {
  const project = await resolveAdminTargetProject(env, url, fallbackProjectId);
  if (!project) return fail("unknown_project", 404);
  const rows = await listProjectApiKeys(env, project.id);
  return json({ ok: true, rows });
}

async function getApiKeyRoute(
  env: Env,
  url: URL,
  fallbackProjectId: string,
  keyId: string,
): Promise<Response> {
  const project = await resolveAdminTargetProject(env, url, fallbackProjectId);
  if (!project) return fail("unknown_project", 404);
  const apiKey = await getProjectApiKey(env, project.id, keyId);
  return apiKey ? json({ ok: true, api_key: apiKey }) : fail("not_found", 404);
}

async function createApiKeyRoute(
  request: Request,
  env: Env,
  url: URL,
  fallbackProjectId: string,
): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const project = await resolveAdminTargetProject(env, url, fallbackProjectId, body.project_id);
  if (!project) return fail("unknown_project", 404);

  const res = await createProjectApiKey(env, project.id, {
    label: body.label,
    categories: body.categories,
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
): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const project = await resolveAdminTargetProject(env, url, fallbackProjectId, body.project_id);
  if (!project) return fail("unknown_project", 404);

  const res = await updateProjectApiKey(env, project.id, keyId, {
    ...(body.label !== undefined ? { label: body.label } : {}),
    ...(body.categories !== undefined ? { categories: body.categories } : {}),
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
): Promise<Response> {
  const body = (await readJson(request)) ?? {};
  const project = await resolveAdminTargetProject(env, url, fallbackProjectId, body.project_id);
  if (!project) return fail("unknown_project", 404);

  const res = await revokeProjectApiKey(env, project.id, keyId);
  if (!res.ok) return fail("not_found", 404);
  return json({ ok: true, api_key: res.apiKey });
}

async function deleteApiKeyRoute(
  env: Env,
  url: URL,
  fallbackProjectId: string,
  keyId: string,
): Promise<Response> {
  const project = await resolveAdminTargetProject(env, url, fallbackProjectId);
  if (!project) return fail("unknown_project", 404);
  const deleted = await deleteProjectApiKey(env, project.id, keyId);
  return deleted ? ok({ id: keyId, deleted: true }) : fail("not_found", 404);
}

async function getTurnstileRoute(env: Env, url: URL, fallbackProjectId: string): Promise<Response> {
  const project = await resolveAdminTargetProject(env, url, fallbackProjectId);
  if (!project) return fail("unknown_project", 404);
  const turnstile = await getMaskedTurnstileSettings(env, project);
  return json({ ok: true, turnstile });
}

async function setTurnstileRoute(
  request: Request,
  env: Env,
  url: URL,
  fallbackProjectId: string,
): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("invalid_body");
  const project = await resolveAdminTargetProject(env, url, fallbackProjectId, body.project_id);
  if (!project) return fail("unknown_project", 404);

  const res = await updateProjectTurnstileSettings(env, project, {
    mode: body.mode,
    site_key: body.site_key,
    secret_key: body.secret_key,
    allowed_hostnames: body.allowed_hostnames,
    min_submit_ms: body.min_submit_ms,
  });
  if (!res.ok) return fail("validation_failed", 400, { problems: res.errors });
  return json({ ok: true, turnstile: res.settings });
}
