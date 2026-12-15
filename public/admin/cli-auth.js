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
const statusTextEl = document.getElementById("cli-auth-status-text");
const statusCodeEl = document.getElementById("cli-auth-status-code");
const statusLinkEl = document.getElementById("cli-auth-status-link");
const signinErrorEl = document.getElementById("cli-signin-error");
const signinBtn = document.getElementById("cli-signin-btn");
const approveBtn = document.getElementById("cli-approve-btn");
const passwordInput = document.getElementById("cli-password");
const subtitleEl = document.getElementById("cli-auth-subtitle");
const signinForm = document.getElementById("cli-signin-form");
const totpRow = document.getElementById("cli-totp-row");
const approveForm = document.getElementById("cli-approve-form");
const userCodeRow = document.getElementById("cli-user-code-row");
const userCodeInput = document.getElementById("cli-user-code");
const labelInput = document.getElementById("cli-label");
const scopeSelect = document.getElementById("cli-scope");
const projectSelect = document.getElementById("cli-project");
const denyBtn = document.getElementById("cli-deny-btn");

let pendingDeviceCodes = [];
let labelDirty = false;
let scopeDirty = false;
let projectDirty = false;

labelInput?.addEventListener("input", () => {
  labelDirty = true;
});
scopeSelect?.addEventListener("change", () => {
  scopeDirty = true;
});
projectSelect?.addEventListener("change", () => {
  projectDirty = true;
});

function normalizeUserCodeInput(raw) {
  const cleaned = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleaned.length !== 8) return "";
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4, 8)}`;
}

function applyPendingDeviceCode(rawCode) {
  const normalized = normalizeUserCodeInput(rawCode);
  if (!normalized) return;
  const match = pendingDeviceCodes.find((r) => r.user_code === normalized);
  if (!match) return;
  if (labelInput && !labelDirty && typeof match.label === "string" && match.label.trim()) {
    labelInput.value = match.label;
  }
  if (scopeSelect && !scopeDirty && (match.scope === "read" || match.scope === "draft" || match.scope === "admin")) {
    scopeSelect.value = match.scope;
  }
  if (projectSelect && !projectDirty && typeof match.project_id === "string" && match.project_id) {
    for (const opt of projectSelect.options) {
      if (opt.value === match.project_id) {
        projectSelect.value = match.project_id;
        break;
      }
    }
  }
}

async function loadPendingDeviceCodes() {
  if (isCallbackMode) return;
  const { data } = await apiJson("/api/admin/cli-auth/pending");
  if (!data.ok || !Array.isArray(data.pending)) return;
  pendingDeviceCodes = data.pending;
  applyPendingDeviceCode(userCodeInput?.value || "");
}

userCodeInput?.addEventListener("input", () => {
  applyPendingDeviceCode(userCodeInput.value);
});

// Page-level notice above the form card. Errors are announced at once (role="alert"); confirmations and
// neutral notices are polite (role="status"). The role is set before the text so the change is announced.
function showStatus(msg, kind = "error", code = "", { adminLink = false } = {}) {
  if (!statusEl) return;
  if (statusLinkEl) statusLinkEl.hidden = !adminLink;
  statusEl.classList.toggle("is-error", kind === "error");
  statusEl.classList.toggle("is-ok", kind === "ok");
  statusEl.setAttribute("role", kind === "error" ? "alert" : "status");
  if (statusTextEl) statusTextEl.textContent = msg;
  if (statusCodeEl) {
    statusCodeEl.textContent = code ? `Error code: ${code}` : "";
    statusCodeEl.hidden = !code;
  }
  statusEl.hidden = false;
}

function hideStatus() {
  if (!statusEl) return;
  statusEl.hidden = true;
}

// fetch() rejects when the server cannot be reached; say so instead of failing silently.
const NETWORK_ERROR = "Could not reach the server. Check your connection and try again.";

// Sign-in failures sit inside the sign-in form, next to the fields they are about (like the main sign-in).
function showSigninError(msg) {
  if (signinErrorEl) signinErrorEl.textContent = msg;
}

// One request at a time: the buttons stay disabled and busy until the request settles, so a double click
// cannot spend a recovery code twice, add a second lockout strike, or approve a device twice.
function setBusy(buttons, busy) {
  for (const btn of buttons) {
    if (!btn) continue;
    btn.disabled = busy;
    if (busy) btn.setAttribute("aria-busy", "true");
    else btn.removeAttribute("aria-busy");
  }
}

// Plain-English text for the approve and deny endpoints' error codes. Unknown codes fall back to a generic
// line and the raw code is shown underneath, so it can still be quoted when asking for help.
const APPROVAL_ERRORS = {
  session_required: "Your admin session has ended. Reload this page and sign in again.",
  unauthorized: "Your admin session has ended. Reload this page and sign in again.",
  forbidden: "This request was refused. Reload this page and try again.",
  rate_limited: "Too many attempts. Wait a minute and try again.",
  invalid_body: "The request could not be read. Reload this page and try again.",
  invalid_user_code: "Enter the 8-character code shown in your terminal, like ABCD-1234.",
  not_found: "No waiting request matches that code. Check the code in your terminal.",
  expired_token: "That request has expired. Run the sign-in command in your terminal again.",
  code_already_used: "That request was already approved or denied. Run the sign-in command again for a new one.",
  invalid_scope: "Choose a permission scope from the list.",
  unknown_project: "That project no longer exists. Choose another project or All projects.",
  invalid_expires_in: "Choose an expiry from the list.",
  invalid_redirect_uri: "The CLI sent an invalid callback. Run the sign-in command in your terminal again.",
  invalid_state: "The CLI sent an invalid request. Run the sign-in command in your terminal again.",
  invalid_code_challenge: "The CLI sent an invalid request. Run the sign-in command in your terminal again.",
  invalid_code_challenge_method: "The CLI sent an invalid request. Run the sign-in command in your terminal again.",
};

function showApprovalError(prefix, code) {
  const known = APPROVAL_ERRORS[code];
  showStatus(known || `${prefix} Try again.`, "error", known ? "" : code || "unknown_error");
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

const MUST_CHANGE_PASSWORD = "Change the default admin password in the admin before authorizing CLI tokens.";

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
  // The sign-in button that had focus is now hidden; move focus to the first thing to fill in.
  const first = !isCallbackMode && userCodeInput && !userCodeInput.value ? userCodeInput : document.getElementById("cli-label");
  first?.focus?.();
  await loadProjects().catch(() => {});
  await loadPendingDeviceCodes().catch(() => {});
}

async function init() {
  if (hasInvalidRedirectUri) {
    showStatus("Invalid callback URL: only local loopback HTTP callbacks are allowed.", "error");
    return;
  }
  const { data } = await apiJson("/api/admin/session");
  if (data.ok && data.admin) {
    if (data.must_change_password) {
      showStatus(MUST_CHANGE_PASSWORD, "info", "", { adminLink: true });
      return;
    }
    await showApproveForm();
  } else {
    if (signinForm) signinForm.hidden = false;
    passwordInput?.focus?.();
  }
}

if (signinForm) {
  signinForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (signinBtn?.disabled) return;
    hideStatus();
    showSigninError("");
    const codeInput = document.getElementById("cli-totp");
    const password = passwordInput?.value || "";
    // Same routing as the main sign-in (auth-code.js): six digits are an authenticator code, anything
    // else is a recovery code. Sending a recovery code as totp_code fails and counts toward lockout.
    const codeShown = Boolean(totpRow && !totpRow.hidden);
    const payload = { password, ...(codeShown ? secondFactorPayload(codeInput?.value) : {}) };
    passwordInput?.removeAttribute("aria-invalid");
    codeInput?.removeAttribute("aria-invalid");
    setBusy([signinBtn], true);
    try {
      const { status, data } = await apiJson("/api/admin/login", { method: "POST", body: payload });
      if (!data.ok) {
        const outcome = describeLoginError({ code: data.error || "unknown_error", status, firstPrompt: !codeShown });
        showSigninError(outcome.message);
        if (outcome.needsCode && totpRow) {
          totpRow.hidden = false;
          codeInput?.setAttribute("aria-invalid", outcome.codeInvalid ? "true" : "false");
          if (outcome.passwordInvalid) passwordInput?.setAttribute("aria-invalid", "true");
          codeInput?.select?.();
          codeInput?.focus?.();
        } else {
          passwordInput?.setAttribute("aria-invalid", "true");
          passwordInput?.select?.();
          passwordInput?.focus?.();
        }
        return;
      }
      if (data.must_change_password) {
        // Signed in, but nothing can be authorized yet: hide the form so it is not submitted again.
        signinForm.hidden = true;
        showStatus(MUST_CHANGE_PASSWORD, "info", "", { adminLink: true });
        return;
      }
      await showApproveForm();
    } catch {
      showSigninError(NETWORK_ERROR);
    } finally {
      setBusy([signinBtn], false);
    }
  });
}

if (approveForm) {
  approveForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (approveBtn?.disabled) return;
    hideStatus();
    const label = document.getElementById("cli-label")?.value || "bydel CLI";
    const scope = scopeSelect?.value || "draft";
    const projectId = projectSelect?.value || null;
    const expiresRaw = document.getElementById("cli-expires")?.value || "";
    const expiresIn = expiresRaw ? Number.parseInt(expiresRaw, 10) : null;
    userCodeInput?.removeAttribute("aria-invalid");

    setBusy([approveBtn, denyBtn], true);
    let leaving = false;
    try {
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
          showApprovalError("Authorization failed.", data.error);
          return;
        }
        if (!isValidLocalhostRedirectTarget(data.redirect_to)) {
          showStatus("Refused redirect to non-loopback callback URL.", "error");
          return;
        }
        showStatus("Authorized. Returning you to the CLI…", "ok");
        // Keep the buttons disabled while the browser leaves for the CLI callback.
        leaving = true;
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
        showApprovalError("Approval failed.", data.error);
        if (data.error === "invalid_user_code" || data.error === "not_found") {
          userCodeInput?.setAttribute("aria-invalid", "true");
          userCodeInput?.focus?.();
        }
        return;
      }
      approveForm.hidden = true;
      showStatus("Device authorized. You can close this tab and return to your terminal.", "ok");
    } catch {
      showStatus(NETWORK_ERROR, "error");
    } finally {
      if (!leaving) setBusy([approveBtn, denyBtn], false);
    }
  });
}

if (denyBtn) {
  denyBtn.addEventListener("click", async () => {
    if (denyBtn.disabled) return;
    hideStatus();
    if (isCallbackMode) {
      if (!isValidLocalhostRedirectUri(redirectUri)) {
        showStatus("Refused redirect to non-loopback callback URL.", "error");
        return;
      }
      // Keep both buttons disabled while the browser leaves for the CLI callback.
      setBusy([approveBtn, denyBtn], true);
      const target = `${redirectUri}?error=access_denied&state=${encodeURIComponent(state)}`;
      window.location.assign(target);
      return;
    }
    const userCode = userCodeInput?.value || "";
    userCodeInput?.removeAttribute("aria-invalid");
    setBusy([approveBtn, denyBtn], true);
    try {
      const { data } = await apiJson("/api/admin/cli-auth/device/deny", {
        method: "POST",
        body: { user_code: userCode },
      });
      if (!data.ok) {
        showApprovalError("Deny failed.", data.error);
        if (data.error === "invalid_user_code" || data.error === "not_found") {
          userCodeInput?.setAttribute("aria-invalid", "true");
          userCodeInput?.focus?.();
        }
        return;
      }
      if (approveForm) approveForm.hidden = true;
      showStatus("Authorization request denied.", "ok");
    } catch {
      showStatus(NETWORK_ERROR, "error");
    } finally {
      setBusy([approveBtn, denyBtn], false);
    }
  });
}

// Coming back with the browser's Back button restores this page from cache with the buttons still disabled
// from the redirect above; turn them back on.
window.addEventListener("pageshow", (e) => {
  if (e.persisted) setBusy([signinBtn, approveBtn, denyBtn], false);
});

init().catch(() => showStatus(NETWORK_ERROR, "error"));
