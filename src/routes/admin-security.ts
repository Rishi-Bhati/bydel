import type { Env } from "../env";
import { now } from "../env";
import {
  ADMIN_SETTING_KEYS,
  DEFAULT_PROJECT_ID,
  deleteAdminSettings,
  getAdminTokenById,
  getInstance,
  getProject,
  listActiveAdminSessions,
  listAdminTokens,
  normalizeEmail,
  readAdminSecuritySettings,
  recordConfigHistory,
  revokeAdminSession,
  revokeAdminToken,
  writeAdminSettings,
} from "../data";
import {
  adminPasswordState,
  checkAdminPassword,
  checkLoginLockout,
  clearCookie,
  clearLoginFailures,
  decodeVerifiedPayload,
  issueAdminSession,
  jsonWithCookie,
  LOCKOUT_BASE_SEC,
  LOCKOUT_MAX_ATTEMPTS,
  LOCKOUT_WINDOW_SEC,
  MAX_ADMIN_TOKEN_TTL_SEC,
  MAX_SESSION_SEC,
  MIN_SESSION_ABSOLUTE_SEC,
  MIN_SESSION_IDLE_SEC,
  mintAdminToken,
  recordLoginFailure,
  revokeAllSessions,
  sanitizeUserAgent,
  sessionCookie,
  sessionToken,
} from "../auth";
import { isValidAdminScope } from "../admin-scopes";
import { decryptString, encryptString } from "../delivery/secrets";
import { esc, fail, json, ok, readJson, str } from "../http";
import { sendMessage } from "../mail";
import { checkRateLimit } from "../ratelimit";
import {
  buildTotpUri,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  matchRecoveryCode,
  verifyTotpCode,
} from "../totp";

/** Best-effort operator alert email on successful admin sign-in (design 17.6). Never throws. */
export async function sendSigninAlertEmail(
  env: Env,
  request: Request,
  alertEmail: string,
): Promise<void> {
  try {
    const inst = await getInstance(env);
    const instName = inst?.name || "Bydel";
    const ua = sanitizeUserAgent(request);
    const at = now();
    const subject = `[${instName}] New admin sign-in`;
    const text = [
      `A new admin sign-in succeeded on ${instName}.`,
      "",
      `Time (UTC): ${at}`,
      `Client: ${ua}`,
      "",
      "If this was not you, sign in and use 'Log out everywhere', then change your admin password immediately.",
    ].join("\n");
    const html = [
      `<p>A new admin sign-in succeeded on <strong>${esc(instName)}</strong>.</p>`,
      `<p><strong>Time (UTC):</strong> ${esc(at)}<br /><strong>Client:</strong> ${esc(ua)}</p>`,
      `<p>If this was not you, sign in and use <strong>Log out everywhere</strong>, then change your admin password immediately.</p>`,
    ].join("");
    await sendMessage(env, { to: alertEmail, subject, html, text }, "confirm", DEFAULT_PROJECT_ID);
  } catch (err) {
    console.warn("admin signin alert email failed", err);
  }
}

export async function handleAdminSecurityRoutes(
  request: Request,
  env: Env,
  rest: string,
  method: string,
): Promise<Response | null> {
  // --- sessions & logout-all --------------------------------------------
  if (rest === "/sessions" && method === "GET") {
    const nowSec = Math.floor(Date.now() / 1000);
    const payload = await decodeVerifiedPayload(env, sessionToken(request));
    const currentJti = payload?.jti ?? null;
    const rows = await listActiveAdminSessions(env, nowSec);
    return json({
      ok: true,
      sessions: rows.map((r) => ({
        jti: r.jti,
        created_at: r.created_at,
        last_seen: r.last_seen,
        expires_at: r.expires_at,
        user_agent: r.user_agent,
        current: r.jti === currentJti,
      })),
    });
  }

  if ((rest === "/sessions/revoke-all" || rest === "/logout-all") && method === "POST") {
    const body = (await readJson(request)) ?? {};
    const keepCurrent = body.keep_current === true;
    const revokeTokens = body.revoke_tokens !== false;
    const state = await adminPasswordState(env);
    const { generation, revokedCount, revokedTokens } = await revokeAllSessions(env, state, {
      revokeTokens,
    });
    if (keepCurrent) {
      const issued = await issueAdminSession(env, request, generation);
      return jsonWithCookie(
        {
          ok: true,
          revoked: revokedCount,
          revoked_tokens: revokedTokens,
          kept_current: true,
          session_expires_at: issued.expiresAt,
        },
        sessionCookie(issued.token, issued.maxAgeSec),
      );
    }
    return jsonWithCookie(
      { ok: true, revoked: revokedCount, revoked_tokens: revokedTokens, kept_current: false },
      clearCookie(),
    );
  }

  const sessMatch = /^\/sessions\/([a-f0-9-]{36})$/.exec(rest);
  if (sessMatch && method === "DELETE") {
    const targetJti = sessMatch[1]!;
    const nowSec = Math.floor(Date.now() / 1000);
    const revoked = await revokeAdminSession(env, targetJti, nowSec);
    if (!revoked) return fail("not_found", 404);
    const payload = await decodeVerifiedPayload(env, sessionToken(request));
    if (payload?.jti === targetJti) {
      return jsonWithCookie({ ok: true, revoked: true, jti: targetJti }, clearCookie());
    }
    return ok({ revoked: true, jti: targetJti });
  }

  // --- admin security settings (timeouts, sign-in alerts) ---------------
  if (rest === "/security/admin") {
    if (method === "GET") {
      const sec = await readAdminSecuritySettings(env);
      return json({
        ok: true,
        totp_enabled: sec.totpEnabled,
        totp_pending: Boolean(sec.totpPendingEnc),
        recovery_codes_remaining: sec.totpRecoveryHashes.length,
        alert_email: sec.alertEmail,
        alert_on_signin: sec.alertOnSignin,
        session_idle_sec: sec.sessionIdleSec,
        session_absolute_sec: sec.sessionAbsoluteSec,
        lockout: {
          max_attempts: LOCKOUT_MAX_ATTEMPTS,
          window_sec: LOCKOUT_WINDOW_SEC,
          lockout_sec: LOCKOUT_BASE_SEC,
        },
      });
    }
    if (method === "PUT" || method === "PATCH") {
      const body = await readJson(request);
      if (!body) return fail("invalid_body", 400);
      const before = await readAdminSecuritySettings(env);
      const updates: [string, string][] = [];
      const deletes: string[] = [];

      if (body.alert_email !== undefined) {
        if (body.alert_email === null || str(body.alert_email, 254) === "") {
          deletes.push(ADMIN_SETTING_KEYS.alertEmail);
        } else {
          const email = normalizeEmail(str(body.alert_email, 254));
          if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return fail("invalid_alert_email", 400);
          }
          updates.push([ADMIN_SETTING_KEYS.alertEmail, email]);
        }
      }

      if (body.alert_on_signin !== undefined) {
        updates.push([ADMIN_SETTING_KEYS.alertOnSignin, body.alert_on_signin ? "1" : "0"]);
      }

      if (body.session_idle_sec !== undefined) {
        const v = Number(body.session_idle_sec);
        if (!Number.isInteger(v) || v < MIN_SESSION_IDLE_SEC || v > MAX_SESSION_SEC) {
          return fail("invalid_session_idle_sec", 400, {
            min: MIN_SESSION_IDLE_SEC,
            max: MAX_SESSION_SEC,
          });
        }
        updates.push([ADMIN_SETTING_KEYS.sessionIdleSec, String(v)]);
      }

      if (body.session_absolute_sec !== undefined) {
        const v = Number(body.session_absolute_sec);
        if (!Number.isInteger(v) || v < MIN_SESSION_ABSOLUTE_SEC || v > MAX_SESSION_SEC) {
          return fail("invalid_session_absolute_sec", 400, {
            min: MIN_SESSION_ABSOLUTE_SEC,
            max: MAX_SESSION_SEC,
          });
        }
        updates.push([ADMIN_SETTING_KEYS.sessionAbsoluteSec, String(v)]);
      }

      if (updates.length) await writeAdminSettings(env, updates);
      if (deletes.length) await deleteAdminSettings(env, deletes);

      const after = await readAdminSecuritySettings(env);
      await recordConfigHistory(env, {
        projectId: null,
        entity: "admin_security",
        entityId: "admin",
        before: {
          alert_email: before.alertEmail,
          alert_on_signin: before.alertOnSignin,
          session_idle_sec: before.sessionIdleSec,
          session_absolute_sec: before.sessionAbsoluteSec,
        },
        after: {
          alert_email: after.alertEmail,
          alert_on_signin: after.alertOnSignin,
          session_idle_sec: after.sessionIdleSec,
          session_absolute_sec: after.sessionAbsoluteSec,
        },
      });

      return json({
        ok: true,
        totp_enabled: after.totpEnabled,
        totp_pending: Boolean(after.totpPendingEnc),
        recovery_codes_remaining: after.totpRecoveryHashes.length,
        alert_email: after.alertEmail,
        alert_on_signin: after.alertOnSignin,
        session_idle_sec: after.sessionIdleSec,
        session_absolute_sec: after.sessionAbsoluteSec,
      });
    }
  }

  // --- TOTP two-factor authentication -----------------------------------
  if (rest === "/security/totp" && method === "GET") {
    const sec = await readAdminSecuritySettings(env);
    return json({
      ok: true,
      enabled: sec.totpEnabled,
      pending: Boolean(sec.totpPendingEnc),
      recovery_codes_remaining: sec.totpRecoveryHashes.length,
    });
  }

  if (rest === "/security/totp/setup" && method === "POST") {
    const sec = await readAdminSecuritySettings(env);
    if (sec.totpEnabled) return fail("totp_already_enabled", 409);
    const secret = generateTotpSecret();
    const encSecret = await encryptString(env, secret);
    await writeAdminSettings(env, [[ADMIN_SETTING_KEYS.totpPendingEnc, encSecret]]);
    const inst = await getInstance(env);
    const otpauthUrl = buildTotpUri(secret, inst?.name || "Bydel", "admin");
    return json({ ok: true, secret, otpauth_url: otpauthUrl });
  }

  if (rest === "/security/totp/enable" && method === "POST") {
    const lock = await checkLoginLockout(env, request);
    if (lock.locked) {
      return json(
        { ok: false, error: "account_locked", retry_after: lock.retryAfter },
        429,
        { "retry-after": String(lock.retryAfter) },
      );
    }
    const rl = await checkRateLimit(env, request, "admin_totp_enable", 10, 900);
    if (!rl.allowed) {
      return json(
        { ok: false, error: "too_many_attempts", retry_after: rl.retryAfter },
        429,
        { "retry-after": String(rl.retryAfter) },
      );
    }
    const body = await readJson(request);
    const code = str(body?.code, 32);
    if (!code) return fail("code_required", 400);
    const sec = await readAdminSecuritySettings(env);
    if (sec.totpEnabled) return fail("totp_already_enabled", 409);
    if (!sec.totpPendingEnc) return fail("totp_setup_required", 400);

    const secret = await decryptString(env, sec.totpPendingEnc);
    const check = await verifyTotpCode(secret, code);
    if (!check.valid || check.step === undefined) {
      const rec = await recordLoginFailure(env, request);
      if (rec.locked) {
        return json(
          { ok: false, error: "account_locked", retry_after: rec.retryAfter },
          429,
          { "retry-after": String(rec.retryAfter) },
        );
      }
      return fail("invalid_totp", 400);
    }

    await clearLoginFailures(env, request);
    const recoveryCodes = generateRecoveryCodes();
    const hashes = await Promise.all(recoveryCodes.map((c) => hashRecoveryCode(c)));
    await writeAdminSettings(env, [
      [ADMIN_SETTING_KEYS.totpEnabled, "1"],
      [ADMIN_SETTING_KEYS.totpSecretEnc, sec.totpPendingEnc],
      [ADMIN_SETTING_KEYS.totpLastStep, String(check.step)],
      [ADMIN_SETTING_KEYS.totpRecoveryHashes, JSON.stringify(hashes)],
    ]);
    await deleteAdminSettings(env, [ADMIN_SETTING_KEYS.totpPendingEnc]);
    return json({ ok: true, enabled: true, recovery_codes: recoveryCodes });
  }

  if (rest === "/security/totp/disable" && method === "POST") {
    const lock = await checkLoginLockout(env, request);
    if (lock.locked) {
      return json(
        { ok: false, error: "account_locked", retry_after: lock.retryAfter },
        429,
        { "retry-after": String(lock.retryAfter) },
      );
    }
    const rl = await checkRateLimit(env, request, "admin_totp_disable", 10, 900);
    if (!rl.allowed) {
      return json(
        { ok: false, error: "too_many_attempts", retry_after: rl.retryAfter },
        429,
        { "retry-after": String(rl.retryAfter) },
      );
    }
    const body = await readJson(request);
    const password = typeof body?.password === "string" ? body.password : "";
    if (!password) return fail("password_required", 400);
    const state = await adminPasswordState(env);
    if (!(await checkAdminPassword(state, password))) {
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

    const sec = await readAdminSecuritySettings(env);
    if (sec.totpEnabled && sec.totpSecretEnc) {
      const code = str(body?.code, 32);
      const recovery = str(body?.recovery_code, 32);
      if (!code && !recovery) return fail("totp_required", 400);
      if (code) {
        const secret = await decryptString(env, sec.totpSecretEnc);
        const check = await verifyTotpCode(secret, code, { lastAcceptedStep: sec.totpLastStep });
        if (!check.valid) {
          const rec = await recordLoginFailure(env, request);
          if (rec.locked) {
            return json(
              { ok: false, error: "account_locked", retry_after: rec.retryAfter },
              429,
              { "retry-after": String(rec.retryAfter) },
            );
          }
          return fail("invalid_totp", 401);
        }
      } else {
        const idx = await matchRecoveryCode(recovery, sec.totpRecoveryHashes);
        if (idx < 0) {
          const rec = await recordLoginFailure(env, request);
          if (rec.locked) {
            return json(
              { ok: false, error: "account_locked", retry_after: rec.retryAfter },
              429,
              { "retry-after": String(rec.retryAfter) },
            );
          }
          return fail("invalid_recovery_code", 401);
        }
      }
    }

    await clearLoginFailures(env, request);
    await deleteAdminSettings(env, [
      ADMIN_SETTING_KEYS.totpEnabled,
      ADMIN_SETTING_KEYS.totpSecretEnc,
      ADMIN_SETTING_KEYS.totpPendingEnc,
      ADMIN_SETTING_KEYS.totpLastStep,
      ADMIN_SETTING_KEYS.totpRecoveryHashes,
    ]);
    return json({ ok: true, enabled: false });
  }

  // --- scoped admin API tokens (design/22-cli-and-agents.md 22.1) -------
  if (rest === "/tokens") {
    if (method === "GET") {
      const url = new URL(request.url);
      const includeRevoked = url.searchParams.get("include_revoked") === "1";
      const rows = await listAdminTokens(env, { includeRevoked });
      return json({
        ok: true,
        tokens: rows.map((r) => ({
          id: r.id,
          prefix: r.prefix,
          label: r.label,
          scope: r.scope,
          project_id: r.project_id,
          created_at: r.created_at,
          expires_at: r.expires_at,
          last_used_at: r.last_used_at,
          revoked_at: r.revoked_at,
        })),
      });
    }
    if (method === "POST") {
      const body = await readJson(request);
      if (!body) return fail("invalid_body", 400);
      const label = str(body.label, 120);
      if (!label) return fail("label_required", 400);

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
      if (body.expires_in !== undefined && body.expires_in !== null) {
        const v = Number(body.expires_in);
        if (!Number.isInteger(v) || v < 60 || v > MAX_ADMIN_TOKEN_TTL_SEC) {
          return fail("invalid_expires_in", 400, { min: 60, max: MAX_ADMIN_TOKEN_TTL_SEC });
        }
        expiresInSec = v;
      }

      const minted = await mintAdminToken(env, {
        label,
        scope: scopeRaw,
        projectId,
        expiresInSec,
      });

      await recordConfigHistory(env, {
        projectId,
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
        },
      });

      return json({ ok: true, token: minted.token, record: minted.record }, 201);
    }
  }

  const tokenMatch = /^\/tokens\/([a-f0-9-]{36})(\/revoke)?$/.exec(rest);
  if (tokenMatch) {
    const tokenId = tokenMatch[1]!;
    const action = tokenMatch[2] ?? "";
    if (action === "" && method === "GET") {
      const row = await getAdminTokenById(env, tokenId);
      if (!row) return fail("not_found", 404);
      return json({
        ok: true,
        record: {
          id: row.id,
          prefix: row.prefix,
          label: row.label,
          scope: row.scope,
          project_id: row.project_id,
          created_at: row.created_at,
          expires_at: row.expires_at,
          last_used_at: row.last_used_at,
          revoked_at: row.revoked_at,
        },
      });
    }
    if ((action === "" && method === "DELETE") || (action === "/revoke" && method === "POST")) {
      const before = await getAdminTokenById(env, tokenId);
      if (!before) return fail("not_found", 404);
      const nowSec = Math.floor(Date.now() / 1000);
      const revoked = await revokeAdminToken(env, tokenId, nowSec);
      if (revoked) {
        await recordConfigHistory(env, {
          projectId: before.project_id,
          entity: "admin_token",
          entityId: tokenId,
          before: { id: before.id, prefix: before.prefix, label: before.label, scope: before.scope, revoked_at: null },
          after: { id: before.id, prefix: before.prefix, label: before.label, scope: before.scope, revoked_at: nowSec },
        });
      }
      return ok({ id: tokenId, revoked: true });
    }
  }

  return null;
}
