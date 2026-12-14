// Client script for /admin/cli-auth (loaded externally to satisfy strict ADMIN_CSP).
import { describeLoginError, secondFactorPayload } from "./auth-code.js";

function isValidLocalhostRedirectUri(raw) {
  let u;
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

function isValidLocalhostRedirectTarget(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return isValidLocalhostRedirectUri(`${u.origin}${u.pathname}`);
}

const params = new URLSearchParams(window.location.search);
const redirectUri = params.get("redirect_uri") || "";
const state = params.get("state") || "";
const codeChallenge = params.get("code_challenge") || "";
const codeChallengeMethod = params.get("code_challenge_method") || "S256";
const hasInvalidRedirectUri = Boolean(redirectUri && !isValidLocalhostRedirectUri(redirectUri));
const isCallbackMode = Boolean(!hasInvalidRedirectUri && redirectUri && state && codeChallenge);

const statusEl = document.getElementById("cli-auth-status");
const subtitleEl = document.getElementById("cli-auth-subtitle");
const signinForm = document.getElementById("cli-signin-form");
const totpRow = document.getElementById("cli-totp-row");
const approveForm = document.getElementById("cli-approve-form");
const userCodeRow = document.getElementById("cli-user-code-row");
const userCodeInput = document.getElementById("cli-user-code");
const scopeSelect = document.getElementById("cli-scope");
const projectSelect = document.getElementById("cli-project");
const denyBtn = document.getElementById("cli-deny-btn");

function showStatus(msg) {
  if (!statusEl) return;
  statusEl.textContent = msg;
  statusEl.hidden = false;
}

function hideStatus() {
  if (!statusEl) return;
  statusEl.hidden = true;
}

async function apiJson(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    headers["x-bydel-admin"] = "1";
  }
  const res = await fetch(path, {
    method: opts.method || "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({ ok: false, error: "invalid_response" }));
  return { status: res.status, data };
}

async function loadProjects() {
  const { data } = await apiJson("/api/admin/projects");
  if (!data.ok || !Array.isArray(data.rows) || !projectSelect) return;
  const requestedProject = params.get("project") || "";
  for (const proj of data.rows) {
    const opt = document.createElement("option");
    opt.value = proj.id;
    opt.textContent = `${proj.name} (${proj.id})`;
    if (requestedProject && proj.id === requestedProject) opt.selected = true;
    projectSelect.appendChild(opt);
  }
}

async function showApproveForm() {
  if (signinForm) signinForm.hidden = true;
  if (approveForm) approveForm.hidden = false;
  if (userCodeRow) userCodeRow.hidden = isCallbackMode;
  if (scopeSelect) {
    const def = scopeSelect.getAttribute("data-default");
    if (def === "read" || def === "draft" || def === "admin") scopeSelect.value = def;
  }
  if (subtitleEl) {
    subtitleEl.textContent = isCallbackMode
      ? "Review the permissions below and authorize the local Bydel CLI."
      : "Enter the verification code shown in your terminal and authorize CLI access.";
  }
  await loadProjects();
}

async function init() {
  if (hasInvalidRedirectUri) {
    showStatus("Invalid callback URL: only local loopback HTTP callbacks are allowed.");
    return;
  }
  const { data } = await apiJson("/api/admin/session");
  if (data.ok && data.admin) {
    if (data.must_change_password) {
      showStatus("Change the default admin password in /admin before authorizing CLI tokens.");
      return;
    }
    await showApproveForm();
  } else {
    if (signinForm) signinForm.hidden = false;
  }
}

if (signinForm) {
  signinForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    hideStatus();
    const passwordInput = document.getElementById("cli-password");
    const codeInput = document.getElementById("cli-totp");
    const password = passwordInput?.value || "";
    // Same routing as the main sign-in (auth-code.js): six digits are an authenticator code, anything
    // else is a recovery code. Sending a recovery code as totp_code fails and counts toward lockout.
    const codeShown = Boolean(totpRow && !totpRow.hidden);
    const payload = { password, ...(codeShown ? secondFactorPayload(codeInput?.value) : {}) };
    passwordInput?.removeAttribute("aria-invalid");
    codeInput?.removeAttribute("aria-invalid");
    const { status, data } = await apiJson("/api/admin/login", { method: "POST", body: payload });
    if (!data.ok) {
      const outcome = describeLoginError({ code: data.error || "unknown_error", status, firstPrompt: !codeShown });
      showStatus(outcome.message);
      if (outcome.needsCode && totpRow) {
        totpRow.hidden = false;
        codeInput?.setAttribute("aria-invalid", outcome.codeInvalid ? "true" : "false");
        if (outcome.passwordInvalid) passwordInput?.setAttribute("aria-invalid", "true");
        codeInput?.select?.();
        codeInput?.focus?.();
      } else {
        passwordInput?.setAttribute("aria-invalid", "true");
        passwordInput?.focus?.();
      }
      return;
    }
    if (data.must_change_password) {
      showStatus("Change the default admin password in /admin before authorizing CLI tokens.");
      return;
    }
    await showApproveForm();
  });
}

if (approveForm) {
  approveForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    hideStatus();
    const label = document.getElementById("cli-label")?.value || "bydel CLI";
    const scope = scopeSelect?.value || "draft";
    const projectId = projectSelect?.value || null;
    const expiresRaw = document.getElementById("cli-expires")?.value || "";
    const expiresIn = expiresRaw ? Number.parseInt(expiresRaw, 10) : null;

    if (isCallbackMode) {
      const { data } = await apiJson("/api/admin/cli-auth/approve", {
        method: "POST",
        body: {
          redirect_uri: redirectUri,
          state,
          code_challenge: codeChallenge,
          code_challenge_method: codeChallengeMethod,
          label,
          scope,
          project_id: projectId,
          expires_in: expiresIn,
        },
      });
      if (!data.ok) {
        showStatus(`Authorization failed: ${data.error || "unknown_error"}`);
        return;
      }
      if (!isValidLocalhostRedirectTarget(data.redirect_to)) {
        showStatus("Refused redirect to non-loopback callback URL.");
        return;
      }
      showStatus("Authorized! Redirecting back to CLI...");
      window.location.assign(data.redirect_to);
      return;
    }

    const userCode = userCodeInput?.value || "";
    const { data } = await apiJson("/api/admin/cli-auth/device/approve", {
      method: "POST",
      body: {
        user_code: userCode,
        label,
        scope,
        project_id: projectId,
        expires_in: expiresIn,
      },
    });
    if (!data.ok) {
      showStatus(`Approval failed: ${data.error || "unknown_error"}`);
      return;
    }
    approveForm.hidden = true;
    showStatus("Device authorized. You can close this tab and return to your terminal.");
  });
}

if (denyBtn) {
  denyBtn.addEventListener("click", async () => {
    hideStatus();
    if (isCallbackMode) {
      if (!isValidLocalhostRedirectUri(redirectUri)) {
        showStatus("Refused redirect to non-loopback callback URL.");
        return;
      }
      const target = `${redirectUri}?error=access_denied&state=${encodeURIComponent(state)}`;
      window.location.assign(target);
      return;
    }
    const userCode = userCodeInput?.value || "";
    const { data } = await apiJson("/api/admin/cli-auth/device/deny", {
      method: "POST",
      body: { user_code: userCode },
    });
    if (!data.ok) {
      showStatus(`Deny failed: ${data.error || "unknown_error"}`);
      return;
    }
    if (approveForm) approveForm.hidden = true;
    showStatus("Authorization request denied.");
  });
}

init();
