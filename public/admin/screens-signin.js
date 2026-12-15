// Bydel admin: the instance Sign-in screen (design 17.6, S4): password, two-factor sign-in with QR setup and
// one-time recovery codes, sign-in alert emails, session timeouts and the active sessions list.

import {
  api,
  clearDirty,
  copyText,
  errText,
  fmtDateTime,
  load,
  markDirty,
  render,
  state,
} from "./core.js";
import { secondFactorPayload } from "./auth-code.js";
import { encodeQr, qrPath } from "./qr.js";
import {
  confirmButton,
  dataTable,
  el,
  emptyState,
  errorRow,
  fieldWrap,
  openModal,
  pageHeader,
  row,
  sectionHead,
  skeletonRows,
  svg,
  switchControl,
  tag,
  toast,
} from "./ui.js";
import { describeUserAgent } from "./ua.js";

const SESSIONS_SHOWN = 10;
const DAY = 86_400;
const HOUR = 3_600;
// API limits (src/auth.ts): idle 5 min to 30 days, absolute 15 min to 30 days.
const IDLE_PRESETS = [15 * 60, 30 * 60, HOUR, 4 * HOUR, 8 * HOUR, DAY, 3 * DAY, 7 * DAY];
const ABSOLUTE_PRESETS = [HOUR, 8 * HOUR, DAY, 3 * DAY, 7 * DAY, 14 * DAY, 30 * DAY];
const DEFAULT_IDLE = DAY;
const DEFAULT_ABSOLUTE = 7 * DAY;

const local = {
  setup: null, // { secret, otpauth_url } while two-factor setup is open
  recoveryCodes: null, // shown once, right after two-factor is turned on
  disableOpen: false,
  showAllSessions: false,
  reloadOnReturn: false,
  // Unsaved form edits survive re-renders (Show more, setup, revoke) until saved or the screen is left.
  alertsDraft: null,
  timeoutsDraft: null,
  focusAfterRender: null,
};

export function resetSigninScreen() {
  local.setup = null;
  local.recoveryCodes = null;
  local.disableOpen = false;
  local.showAllSessions = false;
  local.alertsDraft = null;
  local.timeoutsDraft = null;
  local.focusAfterRender = null;
}

// --- Formatting ----------------------------------------------------------------

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Seconds as the largest whole unit: "30 minutes", "8 hours", "7 days". */
export function humanDuration(sec) {
  const s = Number(sec) || 0;
  if (s >= DAY && s % DAY === 0) return plural(s / DAY, "day");
  if (s >= HOUR && s % HOUR === 0) return plural(s / HOUR, "hour");
  if (s >= 60 && s % 60 === 0) return plural(s / 60, "minute");
  return plural(s, "second");
}

function relative(sec, nowSec = Math.floor(Date.now() / 1000)) {
  if (!sec) return "—";
  const diff = Number(sec) - nowSec;
  const abs = Math.abs(diff);
  const unit = abs < 60 ? null : abs < HOUR ? plural(Math.round(abs / 60), "min") : abs < DAY ? plural(Math.round(abs / HOUR), "hour") : plural(Math.round(abs / DAY), "day");
  if (!unit) return diff > 0 ? "in under a minute" : "just now";
  return diff > 0 ? `in ${unit}` : `${unit} ago`;
}

const epochIso = (sec) => (sec ? new Date(Number(sec) * 1000).toISOString() : null);
const groupSecret = (secret) => String(secret).replace(/\s+/g, "").replace(/(.{4})(?=.)/g, "$1 ");

function downloadText(name, text) {
  const blob = new Blob([text], { type: "text/plain" });
  const a = el("a", { href: URL.createObjectURL(blob), download: name });
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
}

function qrSvg(text) {
  const qr = encodeQr(text);
  const n = qr.size + 8;
  const node = svg("svg", { class: "qr-code", viewBox: `0 0 ${n} ${n}`, role: "img", "aria-label": "QR code for your authenticator app", "shape-rendering": "crispEdges" });
  node.appendChild(svg("rect", { class: "qr-light", x: 0, y: 0, width: n, height: n }));
  node.appendChild(svg("path", { class: "qr-dark", d: qrPath(qr, 4) }));
  return node;
}

// --- Data --------------------------------------------------------------------------

async function loadSignin(quiet = false) {
  await load("signin", async () => {
    const [sec, sess] = await Promise.all([
      api("/security/admin"),
      api("/sessions").catch((err) => {
        if (err.status === 401) throw err;
        return { error: err.code };
      }),
    ]);
    return { sec, sessions: sess.error ? null : sess.sessions || [], sessionsError: sess.error || null };
  }, { quiet });
}

/** The cookie is gone (this browser was signed out): back to the sign-in form. */
function signedOutHere(message) {
  clearDirty();
  state.authed = false;
  state.loginError = message;
  state.passwordForm = null;
  render();
}

// Every "Current password" field on this screen shares one width (half of a .measure form, via
// .form-grid-2) and this one hint, so the fields line up and read the same way.
const CURRENT_PASSWORD_HINT = "Needed to confirm it is you.";

const TOTP_ERRORS = {
  code_required: "Enter the 6-digit code from your app.",
  invalid_totp: "That code did not work. Codes change every 30 seconds; try the current one.",
  totp_setup_required: "Setup expired. Start again.",
  totp_already_enabled: "Two-factor sign-in is already on.",
  password_required: "Enter your current admin password.",
  invalid_password: "The current password is wrong.",
  totp_required: "Enter a code from your app or a recovery code.",
  invalid_recovery_code: "That recovery code did not work.",
  invalid_alert_email: "Enter a valid email address.",
  account_locked: "Too many wrong attempts. Sign-in and security changes are paused; try again later.",
  too_many_attempts: "Too many attempts. Try again in 15 minutes.",
  session_required: "Sign in with a browser session to change security settings.",
};
const totpError = (err, what) => {
  if (err?.code === "account_locked" && err?.data?.retry_after) {
    return `Too many wrong attempts. Try again in ${humanDuration(err.data.retry_after)}.`;
  }
  return TOTP_ERRORS[err.code] || errText(err, what);
};

const PASSWORD_CODES = new Set(["invalid_password", "password_required"]);
const SECOND_FACTOR_CODES = new Set(["invalid_totp", "totp_required", "invalid_recovery_code", "code_required"]);

/**
 * After a refused save, clear or select only the field the error is about and keep every other
 * typed value: a wrong password empties the password field and keeps the two-factor code (the code
 * was not used, so it can be sent again); a wrong code selects the code for retyping and keeps the
 * password. Any other error leaves every field as typed.
 */
export function markFailedFields(err, { password = null, code = null } = {}) {
  const c = err?.code;
  if (password && PASSWORD_CODES.has(c)) {
    password.value = "";
    password.setAttribute("aria-invalid", "true");
    password.focus();
    return "password";
  }
  if (code && SECOND_FACTOR_CODES.has(c)) {
    code.setAttribute("aria-invalid", "true");
    code.focus();
    code.select();
    return "code";
  }
  return null;
}

// --- Sections ----------------------------------------------------------------------

function passwordRow(sec) {
  const lock = sec.lockout || {};
  return row("PASS", el("div", { class: "stack measure" },
    sectionHead("Password"),
    el("div", { class: "switch-row" },
      el("div", {},
        el("p", { class: "switch-row-title" }, "Admin password"),
        el("p", { class: "prose-note" }, "Changing it signs out every other session."),
      ),
      el("button", { type: "button", class: "btn btn-sm", onClick: () => { local.reloadOnReturn = true; state.passwordForm = "voluntary"; render(); } }, "Change password"),
    ),
    lock.max_attempts
      ? el("p", { class: "prose-note" }, `After ${plural(lock.max_attempts, "wrong attempt")} within ${humanDuration(lock.window_sec)}, sign-in from that network is paused for ${humanDuration(lock.lockout_sec)}.`)
      : null,
  ));
}

function twoFactorRow(sec) {
  const on = sec.totp_enabled;
  const left = sec.recovery_codes_remaining;
  const content = el("div", { class: "stack measure" });
  content.appendChild(sectionHead("Two-factor sign-in", tag(on ? "on" : "off", on ? "ok" : "muted")));

  if (local.recoveryCodes) {
    content.appendChild(recoveryCodesBlock(local.recoveryCodes));
    return row("2FA", content, { node: "live" });
  }

  if (on) {
    content.appendChild(el("p", { class: "prose-note" }, "Signing in asks for a 6-digit code from your authenticator app after the password. A recovery code works once in place of the app code."));
    content.appendChild(el("div", { class: left <= 2 ? "alert is-warn" : "alert is-ok", role: "status" },
      el("div", {},
        el("p", { class: "alert-title" }, `${left} of 8 recovery codes left`),
        left <= 2 ? el("p", { class: "prose-note" }, "To get a fresh set, turn two-factor off and on again.") : null,
      ),
    ));
    content.appendChild(local.disableOpen ? disableForm() : el("div", { class: "btn-group" },
      el("button", { type: "button", class: "btn btn-danger btn-sm", onClick: () => { local.disableOpen = true; render(); document.getElementById("tf-off-password")?.focus(); } }, "Turn off two-factor"),
    ));
    return row("2FA", content, { node: "live" });
  }

  if (local.setup) {
    content.appendChild(setupBlock(local.setup));
    return row("2FA", content, { node: "wait" });
  }

  content.appendChild(el("p", { class: "prose-note" }, "Ask for a 6-digit code from an authenticator app (1Password, Bitwarden, Aegis, Google Authenticator and others) after the password. Someone who learns the password still cannot sign in."));
  const setupPw = el("input", { id: "tf-setup-password", type: "password", autocomplete: "current-password", required: true });
  const setupErr = el("p", { class: "field-error", role: "alert" });
  const setupBtn = el("button", { type: "submit", class: "btn btn-primary" }, "Set up two-factor");
  content.appendChild(el("form", { class: "form-grid measure", onSubmit: async (e) => {
    e.preventDefault();
    setupErr.textContent = "";
    setupPw.removeAttribute("aria-invalid");
    const currentPassword = setupPw.value;
    if (!currentPassword) { setupErr.textContent = TOTP_ERRORS.password_required; setupPw.setAttribute("aria-invalid", "true"); setupPw.focus(); return; }
    setupBtn.disabled = true; setupBtn.setAttribute("aria-busy", "true");
    try {
      const res = await api("/security/totp/setup", { method: "POST", body: { current_password: currentPassword } });
      local.setup = { secret: res.secret, otpauth_url: res.otpauth_url };
      markDirty("two-factor setup");
      render();
      document.getElementById("tf-code")?.focus();
    } catch (err) {
      if (err.status === 401 && err.code === "unauthorized") return;
      setupErr.textContent = totpError(err, "Could not start two-factor setup");
      markFailedFields(err, { password: setupPw });
    } finally {
      setupBtn.disabled = false; setupBtn.removeAttribute("aria-busy");
    }
  } },
    el("div", { class: "form-grid-2" }, fieldWrap("tf-setup-password", "Current password", setupPw, CURRENT_PASSWORD_HINT)),
    setupErr,
    el("div", { class: "btn-group" }, setupBtn),
  ));
  return row("2FA", content, { node: "idle" });
}

function setupBlock(setup) {
  let qr;
  try { qr = qrSvg(setup.otpauth_url); } catch { qr = el("p", { class: "prose-note" }, "The setup link is too long for a QR code here. Enter the key by hand."); }
  const codeInput = el("input", { id: "tf-code", type: "text", inputmode: "numeric", autocomplete: "one-time-code", maxlength: 7, pattern: "[0-9 ]{6,7}", spellcheck: false, class: "mono input-code", "aria-describedby": "tf-code-hint tf-code-error" });
  const pwInput = el("input", { id: "tf-enable-password", type: "password", autocomplete: "current-password", required: true });
  const errEl = el("p", { class: "field-error", id: "tf-code-error", role: "alert" });
  const form = el("form", { class: "form-grid measure", onSubmit: async (e) => {
    e.preventDefault();
    const code = codeInput.value.replace(/\s/g, "");
    const currentPassword = pwInput.value;
    errEl.textContent = "";
    codeInput.removeAttribute("aria-invalid");
    pwInput.removeAttribute("aria-invalid");
    if (!/^\d{6}$/.test(code)) { errEl.textContent = TOTP_ERRORS.code_required; codeInput.setAttribute("aria-invalid", "true"); codeInput.focus(); return; }
    if (!currentPassword) { errEl.textContent = TOTP_ERRORS.password_required; pwInput.setAttribute("aria-invalid", "true"); pwInput.focus(); return; }
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true; btn.setAttribute("aria-busy", "true");
    try {
      const res = await api("/security/totp/enable", { method: "POST", body: { code, current_password: currentPassword } });
      local.setup = null;
      local.recoveryCodes = res.recovery_codes || [];
      markDirty("recovery codes");
      toast("Two-factor sign-in is on.", "success");
      await loadSignin(true);
      document.getElementById("tf-codes-title")?.focus();
    } catch (err) {
      if (err.status === 401 && err.code === "unauthorized") return;
      errEl.textContent = totpError(err, "Could not turn on two-factor");
      markFailedFields(err, { password: pwInput, code: codeInput });
      if (err.code === "totp_setup_required") {
        toast(totpError(err, "Could not turn on two-factor"), "error");
        local.setup = null; clearDirty(); render();
      }
    } finally {
      btn.disabled = false; btn.removeAttribute("aria-busy");
    }
  } },
    fieldWrap("tf-code", "3. Enter the 6-digit code the app shows", codeInput, "Checks that the app and Bydel agree before two-factor is switched on."),
    el("div", { class: "form-grid-2" }, fieldWrap("tf-enable-password", "Current password", pwInput, CURRENT_PASSWORD_HINT)),
    errEl,
    el("div", { class: "btn-group" },
      el("button", { type: "submit", class: "btn btn-primary" }, "Turn on two-factor"),
      el("button", { type: "button", class: "btn btn-ghost", onClick: () => { local.setup = null; clearDirty(); render(); } }, "Cancel"),
    ),
  );

  return el("div", { class: "stack" },
    el("div", { class: "totp-setup" },
      el("div", { class: "totp-qr" }, qr),
      el("div", { class: "stack" },
        el("div", { class: "stack-sm" },
          el("p", { class: "switch-row-title" }, "1. Scan the code with your authenticator app"),
          el("p", { class: "prose-note" }, "Or copy the setup link if the app is on this device."),
          el("div", { class: "btn-group" }, el("button", { type: "button", class: "btn btn-sm", onClick: () => copyText(setup.otpauth_url, toast) }, "Copy setup link")),
        ),
        el("div", { class: "stack-sm" },
          el("p", { class: "switch-row-title", id: "tf-key-label" }, "2. Or type the key by hand"),
          el("div", { class: "copy-field" },
            el("code", { class: "mono", "aria-labelledby": "tf-key-label" }, groupSecret(setup.secret)),
            el("button", { type: "button", class: "btn btn-sm", "aria-label": "Copy the key", onClick: () => copyText(setup.secret, toast) }, "Copy"),
          ),
          el("p", { class: "field-hint" }, "Time-based, SHA-1, 6 digits, every 30 seconds."),
        ),
      ),
    ),
    form,
  );
}

function recoveryCodesBlock(codes) {
  const name = state.instance?.instance?.name || "Bydel";
  const text = [
    `${name} admin recovery codes`,
    `Created ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC. Each code works once, in place of the app code.`,
    "",
    ...codes,
    "",
  ].join("\n");
  const done = () => { local.recoveryCodes = null; clearDirty(); render(); };
  return el("div", { class: "alert is-warn", role: "status" },
    el("div", { class: "stack" },
      el("div", {},
        el("p", { class: "alert-title", id: "tf-codes-title", tabindex: "-1" }, "Save these recovery codes now"),
        el("p", { class: "prose-note" }, "They are shown only this once. If you lose your phone, each code signs you in one time. Keep them in a password manager or print them."),
      ),
      el("ol", { class: "recovery-codes", "aria-label": "Recovery codes" }, codes.map((c) => el("li", {}, c))),
      el("div", { class: "btn-group" },
        el("button", { type: "button", class: "btn btn-sm", onClick: () => copyText(text, toast) }, "Copy all"),
        el("button", { type: "button", class: "btn btn-sm", onClick: () => downloadText("bydel-recovery-codes.txt", text) }, "Download .txt"),
        el("button", { type: "button", class: "btn btn-primary btn-sm", onClick: done }, "I have saved them"),
      ),
    ),
  );
}

function disableForm() {
  const pw = el("input", { id: "tf-off-password", type: "password", autocomplete: "current-password", required: true });
  const code = el("input", { id: "tf-off-code", type: "text", autocomplete: "one-time-code", maxlength: 32, spellcheck: false, class: "mono", required: true });
  const errEl = el("p", { class: "field-error", role: "alert" });
  const form = el("form", { class: "form-grid panel", onSubmit: async (e) => {
    e.preventDefault();
    errEl.textContent = "";
    pw.removeAttribute("aria-invalid");
    code.removeAttribute("aria-invalid");
    if (!pw.value) { errEl.textContent = TOTP_ERRORS.password_required; pw.setAttribute("aria-invalid", "true"); pw.focus(); return; }
    const c = code.value.trim();
    if (!c) { errEl.textContent = TOTP_ERRORS.totp_required; code.setAttribute("aria-invalid", "true"); code.focus(); return; }
    const second = secondFactorPayload(c, { totpField: "code" });
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true; btn.setAttribute("aria-busy", "true");
    try {
      await api("/security/totp/disable", { method: "POST", body: { password: pw.value, ...second } });
      local.disableOpen = false;
      toast("Two-factor sign-in is off.", "success");
      await loadSignin(true);
    } catch (err) {
      if (err.status === 401 && err.code === "unauthorized") return;
      errEl.textContent = totpError(err, "Could not turn off two-factor");
      markFailedFields(err, { password: pw, code });
    } finally { btn.disabled = false; btn.removeAttribute("aria-busy"); }
  } },
    el("p", { class: "prose-note" }, "Confirm with your password and a current code. Sign-in will then ask for the password only."),
    el("div", { class: "form-grid-2" },
      fieldWrap("tf-off-password", "Current password", pw, CURRENT_PASSWORD_HINT),
      fieldWrap("tf-off-code", "Code from your app", code, "Or one of your recovery codes."),
    ),
    errEl,
    el("div", { class: "btn-group" },
      el("button", { type: "submit", class: "btn btn-danger" }, "Turn off two-factor"),
      el("button", { type: "button", class: "btn btn-ghost", onClick: () => { local.disableOpen = false; render(); } }, "Cancel"),
    ),
  );
  return form;
}

function alertsRow(sec) {
  const draft = local.alertsDraft || { email: sec.alert_email || "", on: Boolean(sec.alert_on_signin) };
  const emailInput = el("input", { id: "al-email", type: "email", autocomplete: "email", value: draft.email, placeholder: "you@example.com", "aria-describedby": "al-email-hint" });
  emailInput.addEventListener("input", () => { draft.email = emailInput.value; local.alertsDraft = draft; markDirty("sign-in alert settings"); });
  const pwInput = el("input", { id: "al-password", type: "password", autocomplete: "current-password", required: true });
  const codeInput = sec.totp_enabled
    ? el("input", { id: "al-code", type: "text", autocomplete: "one-time-code", maxlength: 32, spellcheck: false, class: "mono" })
    : null;
  const saveBtn = el("button", { type: "submit", class: "btn" }, "Save alerts");
  const errEl = el("p", { class: "field-error", role: "alert" });
  const form = el("form", { class: "form-grid measure", onSubmit: async (e) => {
    e.preventDefault();
    errEl.textContent = "";
    emailInput.removeAttribute("aria-invalid");
    pwInput.removeAttribute("aria-invalid");
    codeInput?.removeAttribute("aria-invalid");
    const email = draft.email.trim();
    const currentPassword = pwInput.value;
    if (draft.on && !email) { errEl.textContent = "Add the address the alerts go to."; emailInput.setAttribute("aria-invalid", "true"); emailInput.focus(); return; }
    if (email && !emailInput.checkValidity()) { errEl.textContent = "Enter a valid email address."; emailInput.setAttribute("aria-invalid", "true"); emailInput.focus(); return; }
    if (!currentPassword) { errEl.textContent = TOTP_ERRORS.password_required; pwInput.setAttribute("aria-invalid", "true"); pwInput.focus(); return; }
    const rawCode = codeInput ? codeInput.value.trim() : "";
    const second = secondFactorPayload(rawCode);
    saveBtn.disabled = true; saveBtn.setAttribute("aria-busy", "true");
    try {
      await api("/security/admin", { method: "PUT", body: { alert_email: email || null, alert_on_signin: draft.on, current_password: currentPassword, ...second } });
      local.alertsDraft = null;
      clearDirty();
      toast("Sign-in alerts saved.", "success");
      await loadSignin(true);
    } catch (err) {
      if (err.status === 401 && err.code === "unauthorized") return;
      errEl.textContent = totpError(err, "Could not save sign-in alerts");
      if (err.code === "invalid_alert_email") {
        emailInput.setAttribute("aria-invalid", "true");
        emailInput.focus();
      } else {
        markFailedFields(err, { password: pwInput, code: codeInput });
      }
    } finally { saveBtn.disabled = false; saveBtn.removeAttribute("aria-busy"); }
  } },
    sectionHead("Sign-in alerts", sec.alert_on_signin && !sec.alert_email ? tag("no address yet", "wait") : tag(sec.alert_on_signin ? "on" : "off", sec.alert_on_signin ? "ok" : "muted")),
    fieldWrap("al-email", "Alert email", emailInput, "Also gets an alert whenever two-factor is turned on or off, so set it before changing two-factor. Sent through the instance's default connection; with the Outbox connection, alerts land in the Outbox."),
    el("div", { class: "switch-row" },
      el("div", {}, el("label", { class: "switch-row-title", for: "al-on" }, "Email me on every new sign-in"), el("p", { class: "prose-note" }, "Each alert says when and from which browser. If it was not you, use Log out everywhere below and change the password.")),
      switchControl({ id: "al-on", checked: draft.on, label: "Email me on every new sign-in", onChange: (v) => { draft.on = v; local.alertsDraft = draft; markDirty("sign-in alert settings"); } }),
    ),
    codeInput
      ? el("div", { class: "form-grid-2" },
        fieldWrap("al-password", "Current password", pwInput, CURRENT_PASSWORD_HINT),
        fieldWrap("al-code", "Two-factor code", codeInput, "Required when turning alerts off or changing the alert address. App code or recovery code."),
      )
      : el("div", { class: "form-grid-2" }, fieldWrap("al-password", "Current password", pwInput, CURRENT_PASSWORD_HINT)),
    errEl,
    el("div", { class: "composer-bar" }, saveBtn),
  );
  return row("ALERT", form, { node: sec.alert_on_signin && sec.alert_email ? "live" : "idle" });
}

function durationSelect(id, value, presets, def) {
  const values = presets.includes(value) ? presets : [...presets, value].sort((a, b) => a - b);
  return el("select", { id }, values.map((v) => el("option", { value: String(v), selected: v === value }, `${humanDuration(v)}${v === def ? " (default)" : ""}`)));
}

function timeoutsRow(sec) {
  const td = local.timeoutsDraft;
  const idle = durationSelect("to-idle", td?.idle ?? (Number(sec.session_idle_sec) || DEFAULT_IDLE), IDLE_PRESETS, DEFAULT_IDLE);
  const absolute = durationSelect("to-absolute", td?.absolute ?? (Number(sec.session_absolute_sec) || DEFAULT_ABSOLUTE), ABSOLUTE_PRESETS, DEFAULT_ABSOLUTE);
  const pwInput = el("input", { id: "to-password", type: "password", autocomplete: "current-password", required: true });
  const saveBtn = el("button", { type: "submit", class: "btn" }, "Save timeouts");
  const note = el("p", { class: "field-hint", role: "status" });
  const check = () => {
    note.textContent = Number(idle.value) >= Number(absolute.value)
      ? `Every session ends after ${humanDuration(Number(absolute.value))} anyway, so the idle limit never applies.`
      : "";
  };
  for (const s of [idle, absolute]) s.addEventListener("change", () => {
    local.timeoutsDraft = { idle: Number(idle.value), absolute: Number(absolute.value) };
    check(); markDirty("session timeouts");
  });
  check();
  const errEl = el("p", { class: "field-error", role: "alert" });
  const form = el("form", { class: "form-grid measure", onSubmit: async (e) => {
    e.preventDefault();
    errEl.textContent = "";
    pwInput.removeAttribute("aria-invalid");
    const currentPassword = pwInput.value;
    if (!currentPassword) { errEl.textContent = TOTP_ERRORS.password_required; pwInput.setAttribute("aria-invalid", "true"); pwInput.focus(); return; }
    saveBtn.disabled = true; saveBtn.setAttribute("aria-busy", "true");
    try {
      await api("/security/admin", { method: "PUT", body: { session_idle_sec: Number(idle.value), session_absolute_sec: Number(absolute.value), current_password: currentPassword } });
      local.timeoutsDraft = null;
      clearDirty();
      toast("Session timeouts saved.", "success");
      await loadSignin(true);
    } catch (err) {
      if (err.status === 401 && err.code === "unauthorized") return;
      errEl.textContent = totpError(err, "Could not save session timeouts");
      markFailedFields(err, { password: pwInput });
    } finally { saveBtn.disabled = false; saveBtn.removeAttribute("aria-busy"); }
  } },
    sectionHead("Session timeouts", el("span", { class: "section-meta" }, `${humanDuration(Number(sec.session_idle_sec) || DEFAULT_IDLE)} idle · ${humanDuration(Number(sec.session_absolute_sec) || DEFAULT_ABSOLUTE)} at most`)),
    el("div", { class: "form-grid-2" },
      fieldWrap("to-idle", "Sign out after no activity for", idle, "Applies to every session straight away."),
      fieldWrap("to-absolute", "Sign out after, at most", absolute, "However active. Lowering it applies to existing sessions straight away."),
    ),
    note,
    el("div", { class: "form-grid-2" }, fieldWrap("to-password", "Current password", pwInput, CURRENT_PASSWORD_HINT)),
    errEl,
    el("div", { class: "composer-bar" }, saveBtn),
  );
  return row("TIME", form);
}

function logoutEverywhere(keepCurrent) {
  const revokeTokens = el("input", { id: "lo-tokens", type: "checkbox", checked: !keepCurrent });
  openModal({
    title: keepCurrent ? "Log out everywhere else?" : "Log out everywhere?",
    body: el("div", { class: "stack" },
      el("p", { class: "prose-note" }, keepCurrent
        ? "Every other browser signed in to this admin is signed out straight away. This browser stays signed in."
        : "Every browser signed in to this admin is signed out straight away, this one too. You will need the password (and code) to come back."),
      el("label", { class: "check-inline", for: "lo-tokens" }, revokeTokens, "Also revoke every API token (CLI, scripts and agents)"),
    ),
    actions: [
      { label: "Cancel", onClick: (close) => close() },
      { label: keepCurrent ? "Log out everywhere else" : "Log out everywhere", kind: "danger", onClick: async (close) => {
        try {
          const res = await api("/sessions/revoke-all", { method: "POST", body: { keep_current: keepCurrent, revoke_tokens: revokeTokens.checked } });
          close();
          const tokens = res.revoked_tokens ? ` and ${plural(res.revoked_tokens, "API token")}` : "";
          if (!keepCurrent) { signedOutHere("Signed out everywhere."); return; }
          toast(`Signed out ${plural(Math.max(0, (res.revoked || 0) - 1), "other session")}${tokens}.`, "success");
          await loadSignin(true);
        } catch (err) {
          close();
          if (err.status === 401 && err.code === "unauthorized") return;
          toast(errText(err, "Could not sign sessions out"), "error");
        }
      } },
    ],
  });
}

async function revokeSession(s) {
  try {
    await api(`/sessions/${encodeURIComponent(s.jti)}`, { method: "DELETE" });
    if (s.current) { signedOutHere("You signed this browser out."); return; }
    toast(`Signed out ${describeUserAgent(s.user_agent)}.`, "success");
    await loadSignin(true);
  } catch (err) {
    if (err.status === 401 && err.code === "unauthorized") return;
    toast(errText(err, "Could not sign that session out"), "error");
  }
}

function sessionsRow(d) {
  const content = el("div", { class: "stack" });
  const all = [...(d.sessions || [])].sort((a, b) => (b.current ? 1 : 0) - (a.current ? 1 : 0) || Number(b.created_at) - Number(a.created_at));
  const others = all.filter((s) => !s.current).length;
  content.appendChild(sectionHead("Active sessions", el("span", { class: "section-meta" }, d.sessions ? plural(all.length, "session") : "")));
  content.appendChild(el("p", { class: "prose-note" }, "Browsers signed in to this admin, for every project. Signing one out takes effect on its next request."));

  if (d.sessionsError) {
    content.appendChild(el("div", { class: "alert is-error", role: "alert" },
      el("div", {}, el("p", { class: "alert-title" }, "Sessions did not load."), el("p", { class: "alert-code" }, d.sessionsError)),
      el("button", { type: "button", class: "btn btn-sm", onClick: () => loadSignin(true) }, "Retry"),
    ));
    return row("SESS", content, { node: "error" });
  }
  if (!all.length) {
    content.appendChild(emptyState({ title: "No browser sessions", body: "This admin is being used with an API token, not a browser sign-in." }));
    return row("SESS", content);
  }

  const shown = local.showAllSessions ? all : all.slice(0, SESSIONS_SHOWN);
  const nowSec = Math.floor(Date.now() / 1000);
  const when = (sec, mode) => el("span", { class: "cell-mono", title: fmtDateTime(epochIso(sec)) }, mode === "abs" ? fmtDateTime(epochIso(sec)) : relative(sec, nowSec));
  content.appendChild(dataTable([
    ["Client", false, (s) => el("div", {},
      el("span", { class: "cell-primary", title: s.user_agent || "No user agent sent" }, describeUserAgent(s.user_agent)),
      s.current ? el("span", { class: "chip is-signal" }, "this session") : null,
    )],
    ["Signed in", false, (s) => when(s.created_at, "abs")],
    ["Last active", false, (s) => when(s.last_seen)],
    ["Expires", false, (s) => when(s.expires_at)],
    ["", true, (s) => (s.current
      ? confirmButton({ label: "Revoke", ariaLabel: `Revoke this session (${describeUserAgent(s.user_agent)})`, prompt: "Sign this browser out?", confirmLabel: "Sign out", small: true, onConfirm: () => revokeSession(s) })
      : el("button", { type: "button", class: "btn btn-sm", "aria-label": `Revoke ${describeUserAgent(s.user_agent)}, signed in ${fmtDateTime(epochIso(s.created_at))}`, onClick: () => revokeSession(s) }, "Revoke"))],
  ], shown, { caption: "Active admin sessions" }));

  const more = all.length - shown.length;
  // Expanding the table is separate from the bulk sign-out actions; focus stays on the toggle.
  const toggle = more > 0
    ? el("button", { type: "button", id: "sess-toggle", class: "btn btn-ghost btn-sm", onClick: () => { local.showAllSessions = true; local.focusAfterRender = "sess-toggle"; render(); } }, `Show ${more} more`)
    : local.showAllSessions && all.length > SESSIONS_SHOWN
      ? el("button", { type: "button", id: "sess-toggle", class: "btn btn-ghost btn-sm", onClick: () => { local.showAllSessions = false; local.focusAfterRender = "sess-toggle"; render(); } }, "Show fewer")
      : null;
  if (toggle) content.appendChild(el("div", {}, toggle));
  content.appendChild(el("div", { class: "btn-group" },
    el("button", { type: "button", class: "btn btn-sm", disabled: others === 0, onClick: () => logoutEverywhere(true) }, "Log out everywhere else"),
    el("button", { type: "button", class: "btn btn-danger btn-sm", onClick: () => logoutEverywhere(false) }, "Log out everywhere"),
  ));
  return row("SESS", content, { node: "live" });
}

// --- Screen ------------------------------------------------------------------------

export const signinScreen = {
  load: () => { resetSigninScreen(); return loadSignin(); },
  title: () => "Sign-in",
  render(canvas) {
    const d = state.data.signin;
    canvas.appendChild(pageHeader("LOGIN", "Sign-in", el("p", { class: "page-sub" }, "How you sign in to this admin: password, two-factor codes, alerts, timeouts and the browsers signed in now. Applies to the whole instance.")));
    if (local.reloadOnReturn) { local.reloadOnReturn = false; queueMicrotask(() => loadSignin(true)); }
    if (!d) { canvas.appendChild(skeletonRows(4)); return; }
    if (d.error) { canvas.appendChild(errorRow("Sign-in settings did not load.", d.error, () => loadSignin())); return; }
    state.totpEnabled = Boolean(d.sec?.totp_enabled);
    canvas.appendChild(passwordRow(d.sec));
    canvas.appendChild(twoFactorRow(d.sec));
    canvas.appendChild(alertsRow(d.sec));
    canvas.appendChild(timeoutsRow(d.sec));
    canvas.appendChild(sessionsRow(d));
    if (local.focusAfterRender) {
      const target = canvas.querySelector(`#${local.focusAfterRender}`);
      local.focusAfterRender = null;
      // The canvas is mounted after render returns, so focus once it is in the document.
      if (target) queueMicrotask(() => target.focus());
    }
  },
};
