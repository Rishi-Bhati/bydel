import type { Env } from "../env";
import { effectivePublicOrigin, normalizePublicOrigin, now, siteOrigin } from "../env";
import {
  ADMIN_SETTING_KEYS,
  DEFAULT_PROJECT_ID,
  createProject,
  deleteAdminSettings,
  getDefaultConnection,
  getInstance,
  getProject,
  listProjects,
  normalizeEmail,
  readAdminSecuritySettings,
  recordConfigHistory,
  scope,
  updateInstance,
  updateProject,
  writeAdminSettings,
  type ProjectRow,
  type SenderRow,
} from "../data";
import {
  adminPasswordState,
  authenticateAdmin,
  sha256Hex,
  timingSafeEqual,
} from "../auth";
import { enforceAdminRoutePolicy } from "../admin-scopes";
import { logSetupCodeOnce } from "../setup-code";
import { DEFAULT_PROJECT_CONFIG, isValidProjectSlug, parseProjectConfig, type ProjectConfig } from "../config";
import { listAdapters } from "../adapters/registry";
import type { ConnectionSecrets, ConnectionSettings } from "../adapters/types";
import {
  createValidatedConnection,
  getMaskedConnection,
  listMaskedConnections,
  makeDefaultConnection,
  sendImmediateMessage,
  testSavedConnection,
  updateValidatedConnection,
} from "../delivery";
import { BUILTIN_PLAIN_LAYOUT, seedProjectCategories } from "../email-config";
import {
  ADMIN_CSP,
  canonicalizePathname,
  esc,
  fail,
  html,
  isHttpUrl,
  JSON_BODY_SMALL_MAX_BYTES,
  json,
  nonCanonicalPathResponse,
  readJson,
  str,
  withAdminSecurityHeaders,
} from "../http";
import { SETUP_PAGE_HTML, SETUP_PAGE_JS } from "../setup-page.generated";

export const SETUP_TOKEN_TTL_SEC = 3600; // 1 hour (design 17.6)

/** What the migrations put in a new instance's `default` project. Nobody chose these. */
const SEED = {
  projectName: "Bydel",
  fromAddress: "news@example.com",
  replyTo: "hello@example.com",
  senderLabel: "Default",
  siteUrl: "https://example.com",
};
/** What the setup page suggested before it showed saved values. An old open copy still submits these. */
const OLD_PAGE_NAME = "My Project";

/** The sender a project's mail goes out from, which setup shows and edits. */
async function projectSender(env: Env, projectId: string, config: ProjectConfig): Promise<SenderRow | null> {
  const db = scope(env, projectId);
  const chosen = config.defaults.sender_id ? await db.getSender(config.defaults.sender_id) : null;
  return chosen ?? db.getSender("default");
}

function chosenReplyTo(sender: SenderRow | null): string | null {
  return sender?.reply_to && sender.reply_to !== SEED.replyTo ? sender.reply_to : null;
}

function isUntouchedSeed(project: ProjectRow, sender: SenderRow | null): boolean {
  return (
    project.id === DEFAULT_PROJECT_ID &&
    project.name === SEED.projectName &&
    (!sender || (sender.from_name === SEED.projectName && sender.from_address === SEED.fromAddress)) &&
    !chosenReplyTo(sender)
  );
}

/** `saved: null` when there is nothing the operator chose, so the page may suggest its own values. */
async function describeProject(env: Env, project: ProjectRow) {
  const sender = await projectSender(env, project.id, parseProjectConfig(project.config));
  return {
    id: project.id,
    name: project.name,
    status: project.status,
    saved: isUntouchedSeed(project, sender)
      ? null
      : {
          name: project.name,
          from_name: sender?.from_name ?? null,
          from_address: sender?.from_address ?? null,
          reply_to: chosenReplyTo(sender),
        },
  };
}

const enc = new TextEncoder();

async function hashSetupToken(token: string): Promise<string> {
  return sha256Hex(`bydel:setup-token:v1:${token}`);
}

/** Embedded setup page/script response, bodyless for HEAD requests. */
function embeddedAsset(body: string, contentType: string, request: Request): Response {
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers: { "content-type": contentType },
  });
}

function renderSetupStatusPage(title: string, heading: string, body: string, status: number): Response {
  const doc = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <meta name="color-scheme" content="dark light" />
  <title>${esc(title)} — Bydel</title>
  <link rel="icon" type="image/svg+xml" href="/admin/favicon.svg" />
  <script src="/admin/theme.js"></script>
  <link rel="stylesheet" href="/admin/admin.css" />
</head>
<body>
  <main class="signin" id="main">
    <section class="signin-card">
      <div class="signin-head">
        <h1>${esc(heading)}</h1>
        <p class="muted">${esc(body)}</p>
      </div>
      <div class="signin-actions">
        <a class="btn primary" href="/admin">Open admin</a>
      </div>
    </section>
  </main>
</body>
</html>`;
  return withAdminSecurityHeaders(
    html(doc, status, {
      "content-security-policy": ADMIN_CSP,
      "x-robots-tag": "noindex, nofollow",
    }),
  );
}

/** The bare layout migration 0002 seeds for the default project (see the swap in POST /setup/project). */
const MIGRATION_SEED_LAYOUT_HTML =
  '{{content}}<p>{{footer_address}}</p><p><a href="{{manage_url}}">Manage</a> · <a href="{{unsubscribe_url}}">Unsubscribe</a></p>';
/** The bare layout earlier versions of setup created for a new project. */
const OLD_SETUP_LAYOUT_HTML = '{{content}}<p>{{footer_address}}</p><a href="{{unsubscribe_url}}">Unsubscribe</a>';

/** Serves GET /setup and /setup/* with 1-hour token validation, post-setup 410 lock, and admin security headers (design 14.3, 17.6). */
export async function handleSetupPage(request: Request, env: Env, url: URL): Promise<Response> {
  const canon = canonicalizePathname(url.pathname);
  if (!canon.ok || !canon.isCanonical) {
    return nonCanonicalPathResponse(url.pathname, canon);
  }
  const canonPath = canon.canonical.replace(/\/+$/, "") || "/";
  const isSetupDoc = canonPath === "/setup" || canonPath === "/setup/index.html";
  const isSetupScript = canonPath === "/setup/setup.js";

  const inst = await getInstance(env);
  if (inst?.setup_done_at) {
    if (isSetupDoc) {
      return renderSetupStatusPage(
        "Setup complete",
        "Setup is already complete",
        "This Bydel instance has finished first-run setup. Sign in at the admin console to change settings.",
        410,
      );
    }
    return withAdminSecurityHeaders(
      new Response("Gone", {
        status: 410,
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
    );
  }

  // The setup page and its script are compiled into the Worker bundle (src/setup-page.generated.ts),
  // never served from the static assets directory, so neither can bypass this gate or its headers.
  if (isSetupScript) {
    return withAdminSecurityHeaders(embeddedAsset(SETUP_PAGE_JS, "application/javascript; charset=utf-8", request));
  }
  if (!isSetupDoc) {
    return withAdminSecurityHeaders(
      new Response("Not Found", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
    );
  }

  // While the instance is unclaimed, opening /setup prints the setup code to the runtime log, where only
  // the deployer can read it (Cloudflare Workers Logs or `wrangler tail`; Node and Docker process output).
  const pwState = await adminPasswordState(env);
  if (pwState.isDefault) await logSetupCodeOnce(env, pwState.generation, url.origin);

  const token = url.searchParams.get("token")?.trim();
  if (token) {
    const sec = await readAdminSecuritySettings(env);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!sec.setupTokenHash) {
      return renderSetupStatusPage(
        "Invalid setup link",
        "Setup link is invalid",
        "This setup link is not active. Generate a new link or sign in with the admin password.",
        403,
      );
    }
    const givenHash = await hashSetupToken(token);
    if (!timingSafeEqual(enc.encode(givenHash), enc.encode(sec.setupTokenHash))) {
      return renderSetupStatusPage(
        "Invalid setup link",
        "Setup link is invalid",
        "This setup link does not match the active setup token.",
        403,
      );
    }
    if (sec.setupTokenExpiresAt <= nowSec) {
      return renderSetupStatusPage(
        "Setup link expired",
        "Setup link has expired",
        "One-time setup links expire after 1 hour. Sign in at /setup or generate a fresh link.",
        410,
      );
    }
  }

  return withAdminSecurityHeaders(embeddedAsset(SETUP_PAGE_HTML, "text/html; charset=utf-8", request));
}

/** Handles /api/admin/setup/* and /api/newsletter/admin/setup/* routes. */
export async function handleSetupApi(
  request: Request,
  env: Env,
  url: URL,
  rest: string,
  method: string,
): Promise<Response | null> {
  if (!rest.startsWith("/setup")) return null;

  // Status allows the default password so the /setup UI can show the password step first.
  if (rest === "/setup/status" && method === "GET") {
    const state = await adminPasswordState(env);
    const authRes = await authenticateAdmin(request, env, { allowDefaultPassword: true, state });
    if (!authRes.ok) return authRes.response;
    const denied = enforceAdminRoutePolicy(authRes.principal, {
      requiredScope: "read",
      projectAccess: "instance",
    });
    if (denied) return denied;
    const [inst, connections, projects] = await Promise.all([
      getInstance(env),
      listMaskedConnections(env),
      listProjects(env).then((rows) => Promise.all(rows.map((row) => describeProject(env, row)))),
    ]);
    return json({
      ok: true,
      setup_done: Boolean(inst?.setup_done_at),
      setup_done_at: inst?.setup_done_at ?? null,
      must_change_password: state.isDefault,
      instance: inst
        ? { id: inst.id, name: inst.name, public_url: inst.public_url, schema_version: inst.schema_version }
        : null,
      connections,
      projects,
      adapters: listAdapters().map((a) => ({
        kind: a.kind,
        label: a.label,
        capabilities: a.capabilities,
        settings_schema: a.settingsSchema,
      })),
    });
  }

  // All remaining setup routes require a changed password + admin scope + CSRF header (for cookie).
  const authRes = await authenticateAdmin(request, env);
  if (!authRes.ok) return authRes.response;
  const denied = enforceAdminRoutePolicy(authRes.principal, {
    requiredScope: "admin",
    projectAccess: "instance",
  });
  if (denied) return denied;

  const inst = await getInstance(env);
  if (inst?.setup_done_at) {
    return fail("setup_already_done", 410, { setup_done_at: inst.setup_done_at });
  }

  // Mint a 1-hour one-time setup token link.
  if (rest === "/setup/token" && method === "POST") {
    const rawBytes = crypto.getRandomValues(new Uint8Array(24));
    const token = [...rawBytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAt = nowSec + SETUP_TOKEN_TTL_SEC;
    await writeAdminSettings(env, [
      [ADMIN_SETTING_KEYS.setupTokenHash, await hashSetupToken(token)],
      [ADMIN_SETTING_KEYS.setupTokenExpiresAt, String(expiresAt)],
    ]);
    const pub = normalizePublicOrigin(inst?.public_url);
    const envOrigin = normalizePublicOrigin(env.SITE_ORIGIN);
    const origin = pub && pub !== "https://example.com" ? pub : (envOrigin ?? url.origin);
    return json({
      ok: true,
      token,
      expires_at: expiresAt,
      url: `${origin}/setup?token=${token}`,
    });
  }

  // Step 2: Instance name and public URL.
  if (rest === "/setup/instance" && method === "POST") {
    const body = await readJson(request, JSON_BODY_SMALL_MAX_BYTES);
    if (!body) return fail("invalid_body", 400);
    const name = str(body.name, 120);
    const rawPublicUrl = str(body.public_url, 250);
    const publicUrl = normalizePublicOrigin(rawPublicUrl);
    if (!name) return fail("name_required", 400);
    if (!publicUrl) return fail("invalid_public_url", 400);

    const updated = await updateInstance(env, { name, public_url: publicUrl });
    await recordConfigHistory(env, {
      projectId: null,
      entity: "instance",
      entityId: updated?.id ?? "instance",
      before: inst ? { name: inst.name, public_url: inst.public_url } : null,
      after: updated ? { name: updated.name, public_url: updated.public_url } : null,
    });
    return json({ ok: true, instance: updated });
  }

  // Step 3: First delivery connection + optional immediate Test.
  if (rest === "/setup/connection" && method === "POST") {
    const body = await readJson(request, JSON_BODY_SMALL_MAX_BYTES);
    if (!body) return fail("invalid_body", 400);
    const adapter = str(body.adapter, 40).toLowerCase();
    if (!adapter) return fail("adapter_required", 400);

    const requestedId = str(body.id, 64) || (adapter === "outbox" ? "outbox-default" : `${adapter}-primary`);
    const settings =
      body.settings && typeof body.settings === "object" && !Array.isArray(body.settings)
        ? (body.settings as ConnectionSettings)
        : {};
    const secrets =
      body.secrets && typeof body.secrets === "object" && !Array.isArray(body.secrets)
        ? (body.secrets as ConnectionSecrets)
        : {};
    const maxPerMinute = typeof body.max_per_minute === "number" ? body.max_per_minute : undefined;
    const dailyCap = typeof body.daily_cap === "number" ? body.daily_cap : undefined;
    const runTest = body.test !== false;

    const existing = await getMaskedConnection(env, requestedId);
    const label = str(body.label, 120) || existing?.label || `${adapter.toUpperCase()} primary`;

    // Outbox is what the page starts on, so saving it is no decision to stop sending for real. It takes
    // the default from another service only when asked to by name.
    const current = await getDefaultConnection(env);
    const wouldStopRealMail = adapter === "outbox" && current !== null && current.adapter !== "outbox";
    const setDefault = body.set_default === true || (body.set_default !== false && !wouldStopRealMail);

    let connId = requestedId;
    if (existing && existing.adapter === adapter) {
      // What is left out stays as saved. An empty setting clears it; an empty secret never does.
      const nextSettings: ConnectionSettings = { ...existing.settings };
      for (const [key, value] of Object.entries(settings)) {
        if (value === "" || value === null) delete nextSettings[key];
        else nextSettings[key] = value;
      }
      const updated = await updateValidatedConnection(env, requestedId, {
        label,
        settings: nextSettings,
        secrets: Object.fromEntries(Object.entries(secrets).filter(([, value]) => value !== "")),
        maxPerMinute,
        dailyCap,
      });
      if (!updated.ok) return fail("invalid_connection", 400, { problems: updated.problems });
      connId = updated.connection.id;
    } else {
      const created = await createValidatedConnection(env, {
        id: requestedId,
        adapter,
        label,
        settings,
        secrets,
        maxPerMinute,
        dailyCap,
        isDefault: setDefault,
      });
      if (!created.ok) return fail("invalid_connection", 400, { problems: created.problems });
      connId = created.connection.id;
    }

    if (setDefault) {
      await makeDefaultConnection(env, connId);
    }

    const check = runTest ? await testSavedConnection(env, connId) : null;
    const masked = await getMaskedConnection(env, connId);
    return json({ ok: true, connection: masked, check });
  }

  // Step 4: First project from preset (or configure default project) + sender.
  if (rest === "/setup/project" && method === "POST") {
    const body = await readJson(request, JSON_BODY_SMALL_MAX_BYTES);
    if (!body) return fail("invalid_body", 400);

    const projectId = str(body.id, 32).toLowerCase() || DEFAULT_PROJECT_ID;
    if (projectId !== DEFAULT_PROJECT_ID && !isValidProjectSlug(projectId)) {
      return fail("invalid_project_slug", 400);
    }
    const existing = await getProject(env, projectId);
    const config = existing ? parseProjectConfig(existing.config) : structuredClone(DEFAULT_PROJECT_CONFIG);
    const sender = existing ? await projectSender(env, projectId, config) : null;
    // Only what the operator chose counts as saved, not what the migrations put there.
    const saved = existing && !isUntouchedSeed(existing, sender) ? { project: existing, sender } : null;
    /** What was submitted, or what is saved when it was left out or is only an old page's suggestion. */
    const chosen = (submitted: string, suggestion: string, savedValue: string | null | undefined): string =>
      savedValue && (!submitted || submitted === suggestion) ? savedValue : submitted;

    const name = chosen(str(body.name, 120), OLD_PAGE_NAME, saved?.project.name);
    if (!name) return fail("name_required", 400);

    const presetRaw = str(body.preset, 20).toLowerCase() || "newsletter";
    const preset =
      presetRaw === "newsletter" || presetRaw === "release" || presetRaw === "empty"
        ? presetRaw
        : null;
    if (!preset) return fail("invalid_preset", 400);

    const fromName = chosen(str(body.from_name, 120), OLD_PAGE_NAME, saved?.sender?.from_name) || name;
    const fromAddress = normalizeEmail(
      chosen(str(body.from_address, 254), SEED.fromAddress, saved?.sender?.from_address),
    );
    if (!fromAddress || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fromAddress)) {
      return fail("invalid_from_address", 400);
    }
    const replyToRaw =
      typeof body.reply_to === "string" ? str(body.reply_to, 254) : (chosenReplyTo(sender) ?? "");
    const replyTo = replyToRaw ? normalizeEmail(replyToRaw) : null;
    if (replyToRaw && (!replyTo || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyTo))) {
      return fail("invalid_reply_to", 400);
    }
    const rawSiteUrl = str(body.site_url, 250);
    if (rawSiteUrl && !isHttpUrl(rawSiteUrl)) {
      return fail("invalid_site_url", 400);
    }
    const connectionId = str(body.connection_id, 64) || null;

    if (rawSiteUrl) config.brand.site_url = rawSiteUrl;
    else if (!saved || !config.brand.site_url || config.brand.site_url === SEED.siteUrl) {
      config.brand.site_url = effectivePublicOrigin(env, inst?.public_url);
    }
    // A wordmark of its own stays when only the project is renamed.
    if (!saved || !config.brand.wordmark || config.brand.wordmark === saved.project.name) {
      config.brand.wordmark = name;
    }
    if (connectionId) config.defaults.connection_id = connectionId;

    const db = scope(env, projectId);
    const senderId = sender?.id ?? "default";
    config.defaults.sender_id = senderId;
    if (existing) {
      await updateProject(env, projectId, { name, config: JSON.stringify(config) });
    } else {
      config.defaults.layout_id = "default";
      await createProject(env, { id: projectId, name, status: "active", config: JSON.stringify(config) });
    }
    const project = await getProject(env, projectId);

    const newLabel = `${name} default`;
    if (sender) {
      const generatedLabel = sender.label === SEED.senderLabel || sender.label === `${existing?.name} default`;
      await db.updateSender(senderId, {
        label: generatedLabel ? newLabel : undefined,
        fromName,
        fromAddress,
        replyTo,
        connectionId: connectionId ?? undefined,
      });
    } else {
      await db.createSender({ id: senderId, label: newLabel, fromName, fromAddress, replyTo, connectionId });
    }
    const savedSender = await db.getSender(senderId);

    // The project's "default" layout is the styled built-in plain layout (wordmark, card, manage and
    // unsubscribe links, footer), so mail sent and previewed after setup does not render with bare browser
    // defaults. A fresh instance's default project starts with the bare seed layout from migration 0002;
    // setup swaps it only while it is still that untouched seed, never a layout the operator edited.
    const defaultLayout = await db.getLayout("default");
    if (!defaultLayout) {
      await db.createLayout({
        id: "default",
        name: "Default",
        html: BUILTIN_PLAIN_LAYOUT.html,
        text: BUILTIN_PLAIN_LAYOUT.text,
      });
    } else if (defaultLayout.html === MIGRATION_SEED_LAYOUT_HTML || defaultLayout.html === OLD_SETUP_LAYOUT_HTML) {
      await db.updateLayout("default", { html: BUILTIN_PLAIN_LAYOUT.html, text: BUILTIN_PLAIN_LAYOUT.text, at: now() });
    }

    if (!existing) {
      const seedOpts =
        preset === "empty"
          ? { presetIds: [] as string[] }
          : preset === "release"
            ? { includeReleasePresets: true }
            : { presetIds: ["updates", "promotions"] };
      await seedProjectCategories(env, projectId, seedOpts);
    }

    return json({ ok: true, project, sender: savedSender, preset }, existing ? 200 : 201);
  }

  // Step 5: Send a test email through the configured delivery connection.
  if (rest === "/setup/test-email" && method === "POST") {
    const body = await readJson(request, JSON_BODY_SMALL_MAX_BYTES);
    if (!body) return fail("invalid_body", 400);
    const to = normalizeEmail(str(body.to, 254));
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      return fail("invalid_recipient", 400);
    }
    const projectId = str(body.project_id, 32).toLowerCase() || DEFAULT_PROJECT_ID;
    const project = await getProject(env, projectId);
    if (!project) return fail("unknown_project", 404);
    const connectionId = str(body.connection_id, 64) || undefined;

    const instName = inst?.name || "Bydel";
    const subject = `[${instName}] Setup test email`;
    const text = `Your Bydel instance (${instName}) is configured and able to send email for project "${project.name}".`;
    const htmlBody = `<p>Your Bydel instance (<strong>${esc(instName)}</strong>) is configured and able to send email for project <strong>${esc(project.name)}</strong>.</p>`;

    const outcome = await sendImmediateMessage(env, {
      projectId,
      categoryId: "test",
      to,
      subject,
      html: htmlBody,
      text,
      connectionId,
    });

    return json(
      {
        ok: outcome.ok,
        project_id: projectId,
        to,
        outcome: {
          ok: outcome.ok,
          status: outcome.status,
          message_id: outcome.messageId,
          error: outcome.error ?? null,
        },
      },
      outcome.ok ? 200 : 502,
    );
  }

  // Step 6: Mark setup complete and lock /setup.
  if (rest === "/setup/complete" && method === "POST") {
    const doneAt = now();
    const updated = await updateInstance(env, { setup_done_at: doneAt });
    await deleteAdminSettings(env, [
      ADMIN_SETTING_KEYS.setupTokenHash,
      ADMIN_SETTING_KEYS.setupTokenExpiresAt,
    ]);
    await recordConfigHistory(env, {
      projectId: null,
      entity: "instance",
      entityId: updated?.id ?? "instance",
      before: { setup_done_at: null },
      after: { setup_done_at: doneAt },
    });
    return json({ ok: true, setup_done_at: doneAt });
  }

  return fail("not_found", 404);
}
