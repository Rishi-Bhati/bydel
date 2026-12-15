/**
 * Server-side CLI authentication flows (design/22-cli-and-agents.md 22.2):
 * - GET  /admin/cli-auth                     (strict-CSP approve page, no inline scripts/styles)
 * - POST /api/admin/cli-auth/approve         (authenticated cookie session -> mints 120s PKCE auth code)
 * - POST /api/admin/cli-auth/exchange        (public -> exchanges code + PKCE verifier + state for admin token)
 * - POST /api/admin/cli-auth/device/start    (public -> starts device-code flow)
 * - POST /api/admin/cli-auth/device/approve  (authenticated cookie session -> approves user_code)
 * - POST /api/admin/cli-auth/device/deny     (authenticated cookie session -> denies user_code)
 * - POST /api/admin/cli-auth/device/poll     (public -> polls device_code; rate-limited; single-use)
 */
import { normalizePublicOrigin, type Env } from "../env";
import {
  approveCliDeviceCode,
  consumeCliAuthCode,
  consumeCliDeviceCode,
  denyCliDeviceCode,
  getCliAuthCodeByHash,
  getCliDeviceCodeByHash,
  getCliDeviceCodeByUserCode,
  getInstance,
  getProject,
  insertCliAuthCode,
  insertCliDeviceCode,
  listPendingCliDeviceCodes,
  recordConfigHistory,
  touchCliDeviceCodePoll,
  type AdminTokenScope,
} from "../data";
import {
  authenticateAdmin,
  MAX_ADMIN_TOKEN_TTL_SEC,
  mintAdminToken,
  sha256Hex,
  timingSafeEqual,
} from "../auth";
import { isValidAdminScope } from "../admin-scopes";
import { isValidProjectSlug } from "../config";
import { ADMIN_CSP, esc, fail, html, JSON_BODY_SMALL_MAX_BYTES, json, readJson, str } from "../http";
import { checkRateLimit } from "../ratelimit";

export const CLI_AUTH_CODE_TTL_SEC = 120; // 2 minutes
export const CLI_DEVICE_CODE_TTL_SEC = 600; // 10 minutes
export const CLI_DEVICE_POLL_INTERVAL_SEC = 5;
export const CLI_DEVICE_MAX_PENDING_PER_IP = 3; // cap active pending codes per IP within TTL (F7)
export const CLI_DEVICE_LABEL_MAX = 80;

function sanitizeDeviceLabel(raw: unknown): string {
  const cleaned = str(raw, CLI_DEVICE_LABEL_MAX)
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, CLI_DEVICE_LABEL_MAX);
  return cleaned || "bydel CLI";
}

const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function pkceS256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(verifier));
  return b64url(new Uint8Array(digest));
}

/** Only localhost loopback HTTP callbacks on non-privileged ports are accepted. */
export function isValidLocalhostRedirectUri(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "http:") return false;
  if (u.username || u.password) return false;
  if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost" && u.hostname !== "[::1]") return false;
  if (u.pathname !== "/callback") return false;
  if (u.search || u.hash) return false;
  const port = Number.parseInt(u.port, 10);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return false;
  return true;
}

function generateUserCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let chars = "";
  for (let i = 0; i < 8; i++) {
    chars += USER_CODE_ALPHABET[bytes[i]! % USER_CODE_ALPHABET.length];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}

function normalizeUserCode(raw: string): string {
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleaned.length !== 8) return "";
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4, 8)}`;
}

/** Serves GET /admin/cli-auth reusing admin.css + theme.js + external cli-auth.js under strict ADMIN_CSP. */
export async function handleCliAuthPage(_request: Request, env: Env, url: URL): Promise<Response> {
  const inst = await getInstance(env);
  const instName = inst?.name || "Bydel";
  const rawRedirectUri = url.searchParams.get("redirect_uri") ?? "";
  if (rawRedirectUri && !isValidLocalhostRedirectUri(rawRedirectUri)) {
    const errDoc = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <meta name="color-scheme" content="dark light" />
  <title>Invalid CLI callback — ${esc(instName)}</title>
  <link rel="icon" type="image/svg+xml" href="/admin/favicon.svg" />
  <script src="/admin/theme.js"></script>
  <link rel="stylesheet" href="/admin/admin.css" />
</head>
<body>
  <main class="login-wrap" id="main">
    <section class="login-box" aria-labelledby="cli-auth-title">
      <div class="login-head">
        <h1 id="cli-auth-title">Invalid authorization request</h1>
        <p class="muted">The callback URL must be a local loopback HTTP URL (<code>127.0.0.1</code>, <code>[::1]</code>, or <code>localhost</code>). Run the sign-in command in your terminal again.</p>
      </div>
    </section>
  </main>
</body>
</html>`;
    return html(errDoc, 400, {
      "content-security-policy": ADMIN_CSP,
      "x-robots-tag": "noindex, nofollow",
    });
  }
  const userCode = esc(url.searchParams.get("user_code") ?? "");
  const label = esc(sanitizeDeviceLabel(url.searchParams.get("label")));
  const rawScope = (url.searchParams.get("scope") ?? "draft").trim().toLowerCase();
  const scope = esc(isValidAdminScope(rawScope) ? rawScope : "draft");

  const doc = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <meta name="color-scheme" content="dark light" />
  <title>Authorize CLI — ${esc(instName)}</title>
  <link rel="icon" type="image/svg+xml" href="/admin/favicon.svg" />
  <script src="/admin/theme.js"></script>
  <link rel="stylesheet" href="/admin/admin.css" />
</head>
<body>
  <main class="login-wrap" id="main">
    <section class="login-box" aria-labelledby="cli-auth-title">
      <div class="login-head">
        <h1 id="cli-auth-title">Authorize CLI access</h1>
        <p class="muted" id="cli-auth-subtitle">Sign in to ${esc(instName)} to mint a scoped API token for the Bydel CLI.</p>
      </div>

      <div id="cli-auth-status" class="alert cli-auth-status" role="status" hidden>
        <div>
          <p class="alert-title" id="cli-auth-status-text"></p>
          <p class="alert-code" id="cli-auth-status-code" hidden></p>
          <p class="cli-auth-status-link" id="cli-auth-status-link" hidden><a class="btn btn-sm" href="/admin">Open the admin</a></p>
        </div>
      </div>

      <form id="cli-signin-form" class="login-form" hidden>
        <div class="field">
          <label class="field-label" for="cli-password">Admin password</label>
          <input id="cli-password" name="password" type="password" autocomplete="current-password" required />
        </div>
        <div class="field" id="cli-totp-row" hidden>
          <label class="field-label" for="cli-totp">Code from your authenticator app</label>
          <input id="cli-totp" name="second_factor" class="mono" type="text" inputmode="text" autocomplete="one-time-code" maxlength="32" spellcheck="false" aria-describedby="cli-totp-hint" />
          <p class="field-hint" id="cli-totp-hint">Or one of your recovery codes.</p>
        </div>
        <p id="cli-signin-error" class="field-error" role="alert"></p>
        <div class="btn-row">
          <button type="submit" class="btn btn-primary" id="cli-signin-btn">Sign in</button>
        </div>
      </form>

      <form id="cli-approve-form" class="login-form" hidden>
        <div class="field" id="cli-user-code-row" hidden>
          <label class="field-label" for="cli-user-code">Device verification code</label>
          <input id="cli-user-code" name="user_code" class="mono" type="text" value="${userCode}" placeholder="XXXX-XXXX" spellcheck="false" autocomplete="off" />
        </div>
        <div class="field">
          <label class="field-label" for="cli-label">Token label</label>
          <input id="cli-label" name="label" type="text" value="${label}" maxlength="120" required />
        </div>
        <div class="field">
          <label class="field-label" for="cli-scope">Permission scope</label>
          <select id="cli-scope" name="scope" data-default="${scope}">
            <option value="read">read — read-only configuration, stats, and logs</option>
            <option value="draft" selected>draft — read plus drafts, previews, and test emails (recommended)</option>
            <option value="admin">admin — full Admin API access including mass sends</option>
          </select>
        </div>
        <div class="field">
          <label class="field-label" for="cli-project">Project restriction</label>
          <select id="cli-project" name="project_id">
            <option value="">All projects</option>
          </select>
        </div>
        <div class="field">
          <label class="field-label" for="cli-expires">Expiry</label>
          <select id="cli-expires" name="expires_in">
            <option value="2592000">30 days</option>
            <option value="7776000" selected>90 days</option>
            <option value="31536000">1 year</option>
            <option value="">No expiry</option>
          </select>
        </div>
        <div class="btn-row">
          <button type="submit" class="btn btn-primary" id="cli-approve-btn">Authorize</button>
          <button type="button" class="btn" id="cli-deny-btn">Deny</button>
        </div>
      </form>
    </section>
  </main>
  <script type="module" src="/admin/cli-auth.js"></script>
</body>
</html>`;

  return html(doc, 200, {
    "content-security-policy": ADMIN_CSP,
    "x-robots-tag": "noindex, nofollow",
  });
}

/** Handles /api/admin/cli-auth/* (and /api/newsletter/admin/cli-auth/*) endpoints. */
export async function handleCliAuthApi(
  request: Request,
  env: Env,
  url: URL,
  rest: string,
  method: string,
): Promise<Response | null> {
  if (!rest.startsWith("/cli-auth")) return null;

  // --- Public PKCE exchange ---------------------------------------------
  if (rest === "/cli-auth/exchange" && method === "POST") {
    const rl = await checkRateLimit(env, request, "cli_auth_exchange", 30, 600);
    if (!rl.allowed) {
      return json(
        { ok: false, error: "rate_limited", retry_after: rl.retryAfter },
        429,
        { "retry-after": String(rl.retryAfter) },
      );
    }
    const body = await readJson(request, JSON_BODY_SMALL_MAX_BYTES);
    if (!body) return fail("invalid_body", 400);

    const code = str(body.code, 256);
    const verifier = str(body.code_verifier, 256);
    const state = str(body.state, 256);
    const redirectUri = str(body.redirect_uri, 256);

    if (!code || !verifier || !state || !redirectUri) {
      return fail("missing_parameters", 400);
    }
    if (verifier.length < 43 || verifier.length > 128 || !/^[A-Za-z0-9._~-]+$/.test(verifier)) {
      return fail("invalid_code_verifier", 400);
    }

    const codeHash = await sha256Hex(code);
    const row = await getCliAuthCodeByHash(env, codeHash);
    if (!row) return fail("invalid_code", 400);

    const nowSec = Math.floor(Date.now() / 1000);
    if (row.used_at !== null) return fail("code_already_used", 400);
    if (row.expires_at <= nowSec) return fail("code_expired", 400);

    if (!timingSafeEqual(enc.encode(row.state), enc.encode(state))) {
      return fail("state_mismatch", 400);
    }
    if (row.redirect_uri !== redirectUri) {
      return fail("redirect_uri_mismatch", 400);
    }

    const expectedChallenge = await pkceS256Challenge(verifier);
    if (!timingSafeEqual(enc.encode(row.code_challenge), enc.encode(expectedChallenge))) {
      return fail("invalid_code_verifier", 400);
    }

    const consumed = await consumeCliAuthCode(env, codeHash, nowSec);
    if (!consumed) return fail("code_already_used", 400);

    const minted = await mintAdminToken(env, {
      label: row.label,
      scope: row.scope,
      projectId: row.project_id,
      expiresInSec: row.token_expires_in,
      nowSec,
    });

    await recordConfigHistory(env, {
      projectId: row.project_id,
      entity: "admin_token",
      entityId: minted.record.id,
      before: null,
      after: {
        id: minted.record.id,
        prefix: minted.record.prefix,
        label: minted.record.label,
        scope: minted.record.scope,
        project_id: minted.record.project_id,
        expires_at: minted.record.expires_at,
        via: "cli_pkce",
      },
    });

    return json({ ok: true, token: minted.token, record: minted.record });
  }

  // --- Public device-code start -----------------------------------------
  if (rest === "/cli-auth/device/start" && method === "POST") {
    const rl = await checkRateLimit(
      env,
      request,
      "cli_device_start",
      CLI_DEVICE_MAX_PENDING_PER_IP,
      CLI_DEVICE_CODE_TTL_SEC,
    );
    if (!rl.allowed) {
      return json(
        { ok: false, error: "rate_limited", retry_after: rl.retryAfter },
        429,
        { "retry-after": String(rl.retryAfter) },
      );
    }
    const body = (await readJson(request, JSON_BODY_SMALL_MAX_BYTES)) ?? {};
    const label = sanitizeDeviceLabel(body.label);
    const scopeRaw = body.scope === undefined ? "draft" : str(body.scope, 20).toLowerCase();
    if (!isValidAdminScope(scopeRaw)) {
      return fail("invalid_scope", 400, { allowed: ["read", "draft", "admin"] });
    }
    const requestedScope: AdminTokenScope = scopeRaw;
    let requestedProject: string | null = null;
    if (body.project_id !== undefined && body.project_id !== null && str(body.project_id, 64) !== "") {
      const candidate = str(body.project_id, 64);
      if (!isValidProjectSlug(candidate)) {
        return fail("invalid_project_slug", 400);
      }
      requestedProject = candidate;
    }

    let expiresInSec: number | null = null;
    if (body.expires_in !== undefined && body.expires_in !== null) {
      const v = Number(body.expires_in);
      if (Number.isInteger(v) && v >= 60 && v <= MAX_ADMIN_TOKEN_TTL_SEC) {
        expiresInSec = v;
      }
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const rawDeviceCode = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const deviceCodeHash = await sha256Hex(rawDeviceCode);
    const userCode = generateUserCode();

    // Never reveal project existence on unauthenticated /device/start. The table's project_id column
    // has a foreign key to projects(id), so only bind an existing project row while keeping the
    // requested slug in verification_uri_complete for authenticated approval to validate.
    const storedProjectId = requestedProject && (await getProject(env, requestedProject)) ? requestedProject : null;

    await insertCliDeviceCode(env, {
      device_code_hash: deviceCodeHash,
      user_code: userCode,
      label,
      scope: requestedScope,
      project_id: storedProjectId,
      token_expires_in: expiresInSec,
      created_at: nowSec,
      expires_at: nowSec + CLI_DEVICE_CODE_TTL_SEC,
      interval_sec: CLI_DEVICE_POLL_INTERVAL_SEC,
    });

    const inst = await getInstance(env);
    const pub = normalizePublicOrigin(inst?.public_url);
    const envOrigin = normalizePublicOrigin(env.SITE_ORIGIN);
    const origin = pub && pub !== "https://example.com" ? pub : (envOrigin ?? url.origin);

    const verifyParams = new URLSearchParams({ user_code: userCode });
    if (label && label !== "bydel CLI") verifyParams.set("label", label);
    if (requestedScope !== "draft") verifyParams.set("scope", requestedScope);
    if (requestedProject) verifyParams.set("project", requestedProject);

    return json({
      ok: true,
      device_code: rawDeviceCode,
      user_code: userCode,
      verification_uri: `${origin}/admin/cli-auth`,
      verification_uri_complete: `${origin}/admin/cli-auth?${verifyParams.toString()}`,
      expires_in: CLI_DEVICE_CODE_TTL_SEC,
      interval: CLI_DEVICE_POLL_INTERVAL_SEC,
    });
  }

  // --- Public device-code poll ------------------------------------------
  if (rest === "/cli-auth/device/poll" && method === "POST") {
    const rl = await checkRateLimit(env, request, "cli_device_poll", 120, 600);
    if (!rl.allowed) {
      return json(
        { ok: false, error: "rate_limited", retry_after: rl.retryAfter },
        429,
        { "retry-after": String(rl.retryAfter) },
      );
    }
    const body = await readJson(request, JSON_BODY_SMALL_MAX_BYTES);
    if (!body) return fail("invalid_body", 400);
    const deviceCode = str(body.device_code, 256);
    if (!deviceCode) return fail("device_code_required", 400);

    const deviceCodeHash = await sha256Hex(deviceCode);
    const row = await getCliDeviceCodeByHash(env, deviceCodeHash);
    if (!row) return fail("invalid_device_code", 400);

    const nowSec = Math.floor(Date.now() / 1000);
    if (row.expires_at <= nowSec) return fail("expired_token", 400);
    if (row.status === "denied") return fail("access_denied", 403);
    if (row.status === "consumed") return fail("code_already_used", 400);

    // Enforce polling interval rate limit
    if (row.last_polled_at !== null && nowSec - row.last_polled_at < row.interval_sec) {
      return json(
        { ok: false, error: "slow_down", retry_after: row.interval_sec },
        429,
        { "retry-after": String(row.interval_sec) },
      );
    }

    if (row.status === "pending") {
      await touchCliDeviceCodePoll(env, deviceCodeHash, nowSec);
      return json({ ok: false, error: "authorization_pending", interval: row.interval_sec }, 202);
    }

    // status === "approved": atomically consume and mint token once
    const consumed = await consumeCliDeviceCode(env, deviceCodeHash, nowSec);
    if (!consumed) return fail("code_already_used", 400);

    const minted = await mintAdminToken(env, {
      label: row.label || "bydel CLI",
      scope: row.scope || "draft",
      projectId: row.project_id,
      expiresInSec: row.token_expires_in,
      nowSec,
    });

    await recordConfigHistory(env, {
      projectId: row.project_id,
      entity: "admin_token",
      entityId: minted.record.id,
      before: null,
      after: {
        id: minted.record.id,
        prefix: minted.record.prefix,
        label: minted.record.label,
        scope: minted.record.scope,
        project_id: minted.record.project_id,
        expires_at: minted.record.expires_at,
        via: "cli_device_code",
      },
    });

    return json({ ok: true, token: minted.token, record: minted.record });
  }

  // --- Authenticated browser-session pending list -----------------------
  if (rest === "/cli-auth/pending" && method === "GET") {
    const authRes = await authenticateAdmin(request, env);
    if (!authRes.ok) return authRes.response;
    if (authRes.principal.kind !== "session") {
      return fail("session_required", 403);
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const rows = await listPendingCliDeviceCodes(env, nowSec);
    return json({
      ok: true,
      pending: rows.map((r) => ({
        user_code: r.user_code,
        label: r.label,
        scope: r.scope,
        project_id: r.project_id,
        token_expires_in: r.token_expires_in,
        created_at: r.created_at,
        expires_at: r.expires_at,
      })),
    });
  }

  // --- Authenticated browser-session approval endpoints -----------------
  if (
    (rest === "/cli-auth/approve" ||
      rest === "/cli-auth/device/approve" ||
      rest === "/cli-auth/device/deny") &&
    method === "POST"
  ) {
    const authRes = await authenticateAdmin(request, env);
    if (!authRes.ok) return authRes.response;
    // Only an interactive browser session (password + TOTP verified) may approve CLI tokens.
    if (authRes.principal.kind !== "session") {
      return fail("session_required", 403);
    }

    const body = await readJson(request, JSON_BODY_SMALL_MAX_BYTES);
    if (!body) return fail("invalid_body", 400);
    const nowSec = Math.floor(Date.now() / 1000);

    if (rest === "/cli-auth/device/deny") {
      const userCode = normalizeUserCode(str(body.user_code, 32));
      if (!userCode) return fail("invalid_user_code", 400);
      const denied = await denyCliDeviceCode(env, userCode, nowSec);
      if (!denied) return fail("not_found", 404);
      return json({ ok: true, denied: true, user_code: userCode });
    }

    // Validate shared token parameters
    const label = str(body.label, 120) || "bydel CLI";
    const scopeRaw = body.scope === undefined ? "draft" : str(body.scope, 20).toLowerCase();
    if (!isValidAdminScope(scopeRaw)) {
      return fail("invalid_scope", 400, { allowed: ["read", "draft", "admin"] });
    }

    let projectId: string | null = null;
    if (body.project_id !== undefined && body.project_id !== null && str(body.project_id, 64) !== "") {
      projectId = str(body.project_id, 64);
      const proj = await getProject(env, projectId);
      if (!proj) return fail("unknown_project", 404);
    }

    let expiresInSec: number | null = null;
    if (body.expires_in !== undefined && body.expires_in !== null && String(body.expires_in) !== "") {
      const v = Number(body.expires_in);
      if (!Number.isInteger(v) || v < 60 || v > MAX_ADMIN_TOKEN_TTL_SEC) {
        return fail("invalid_expires_in", 400, { min: 60, max: MAX_ADMIN_TOKEN_TTL_SEC });
      }
      expiresInSec = v;
    }

    if (rest === "/cli-auth/device/approve") {
      const userCode = normalizeUserCode(str(body.user_code, 32));
      if (!userCode) return fail("invalid_user_code", 400);
      const existing = await getCliDeviceCodeByUserCode(env, userCode);
      if (!existing) return fail("not_found", 404);
      if (existing.expires_at <= nowSec) return fail("expired_token", 410);
      if (existing.status !== "pending") return fail("code_already_used", 409);

      const deviceLabel =
        body.label !== undefined && str(body.label, CLI_DEVICE_LABEL_MAX) !== ""
          ? sanitizeDeviceLabel(body.label)
          : sanitizeDeviceLabel(existing.label);

      const approved = await approveCliDeviceCode(env, userCode, {
        label: deviceLabel,
        scope: scopeRaw,
        project_id: projectId,
        token_expires_in: expiresInSec,
        approved_at: nowSec,
      });
      if (!approved) return fail("code_already_used", 409);
      return json({
        ok: true,
        approved: true,
        user_code: userCode,
        scope: scopeRaw,
        project_id: projectId,
      });
    }

    // POST /cli-auth/approve (localhost callback + PKCE)
    const redirectUri = str(body.redirect_uri, 256);
    const state = str(body.state, 256);
    const codeChallenge = str(body.code_challenge, 256);
    const methodParam = str(body.code_challenge_method, 16) || "S256";

    if (!isValidLocalhostRedirectUri(redirectUri)) {
      return fail("invalid_redirect_uri", 400);
    }
    if (state.length < 16 || state.length > 256) {
      return fail("invalid_state", 400);
    }
    if (methodParam !== "S256") {
      return fail("invalid_code_challenge_method", 400);
    }
    if (codeChallenge.length < 43 || codeChallenge.length > 128 || !/^[A-Za-z0-9_-]+$/.test(codeChallenge)) {
      return fail("invalid_code_challenge", 400);
    }

    const rawCode = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const codeHash = await sha256Hex(rawCode);

    await insertCliAuthCode(env, {
      code_hash: codeHash,
      state,
      code_challenge: codeChallenge,
      redirect_uri: redirectUri,
      label,
      scope: scopeRaw,
      project_id: projectId,
      token_expires_in: expiresInSec,
      created_at: nowSec,
      expires_at: nowSec + CLI_AUTH_CODE_TTL_SEC,
    });

    const redirectTo = `${redirectUri}?code=${encodeURIComponent(rawCode)}&state=${encodeURIComponent(state)}`;
    return json({
      ok: true,
      code: rawCode,
      redirect_to: redirectTo,
      expires_in: CLI_AUTH_CODE_TTL_SEC,
    });
  }

  return null;
}
