// Bydel admin shell: sign-in, the rail with the project switcher, routing and boot. Screens live in
// screens-*.js, components in ui.js, charts in charts.js, shared state and the API client in core.js, and
// every visual decision in the tokens in admin.css (design 20, "Precision").

import { describeLoginError, secondFactorPayload } from "./auth-code.js";
import {
  api,
  closeDrawer,
  confirmDiscard,
  currentProject,
  fmtNum,
  href,
  ihref,
  navigate,
  onPasswordRequired,
  onUnauthorized,
  parseHash,
  projectMark,
  rememberProject,
  setRenderer,
  state,
  stopTimers,
  storedProject,
} from "./core.js";
import {
  fieldWrap,
  el,
  icon,
  isDrawerOpen,
  row,
  themeSwitch,
  toast,
  wordmark,
} from "./ui.js";
import * as mail from "./screens-mail.js";
import * as config from "./screens-config.js";
import * as inst from "./screens-instance.js";
import * as sec from "./screens-security.js";
import * as emailDash from "./screens-email.js";
import * as seq from "./screens-sequences.js";
import * as signin from "./screens-signin.js";

const appEl = document.getElementById("app");

/** Every screen: its rail label, title, render and load. Project screens first, then instance screens. */
const PROJECT_SCREENS = {
  overview: { label: "Overview", render: mail.renderOverview, load: mail.loadOverview },
  subscribers: { label: "Subscribers", render: mail.renderSubscribers, load: async () => { render(); await mail.loadSubscribers(); }, count: "subscribers" },
  campaigns: { label: "Campaigns", render: (c) => (state.route.param ? mail.renderCampaignComposer : mail.renderCampaignsList)(c), load: (p) => (p ? mail.loadCampaignDetail(p) : mail.loadCampaigns()), count: "campaigns", title: () => (state.route.param === "new" ? "New campaign" : state.route.param ? "Campaign" : "Campaigns") },
  sequences: { label: "Sequences", render: (c) => (state.route.param ? seq.renderSequenceDetail : seq.renderSequencesList)(c), load: (p) => (p ? seq.loadSequenceDetail(p) : seq.loadSequences()), count: "sequences", title: () => (state.route.param === "new" ? "New sequence" : state.route.param ? "Sequence" : "Sequences") },
  templates: { label: "Templates", ...config.templatesScreen },
  integrate: { label: "Integrate", ...sec.integrateScreen },
  security: { label: "Security", ...sec.securityScreen },
  senders: { label: "Senders", ...config.sendersScreen },
  categories: { label: "Categories", ...config.categoriesScreen },
  layouts: { label: "Layouts", ...config.layoutsScreen },
  pages: { label: "Pages", ...config.pagesScreen },
  email: { label: "Email", ...emailDash.projectEmailScreen },
  outbox: { label: "Outbox", render: mail.renderOutbox, load: mail.loadOutbox, count: "outbox" },
  history: { label: "History", ...config.historyScreen },
  settings: { label: "Settings", ...config.projectSettingsScreen },
};
const INSTANCE_SCREENS = {
  all: { label: "All projects", ...inst.allProjectsScreen },
  "new-project": { label: "New project", ...inst.newProjectScreen },
  email: { label: "Email", ...emailDash.emailScreen },
  connections: { label: "Connections", ...inst.connectionsScreen },
  tokens: { label: "API tokens", ...inst.apiTokensScreen },
  signin: { label: "Sign-in", ...signin.signinScreen },
  people: { label: "People", ...inst.peopleScreen },
  history: { label: "History", ...config.instanceHistoryScreen },
  instance: { label: "Instance", ...inst.instanceScreen },
};
const NAV_PROJECT = [
  ["Mail", ["overview", "subscribers", "campaigns", "sequences", "templates"]],
  ["Set up", ["integrate", "security", "senders", "categories", "layouts", "pages", "settings"]],
  ["Records", ["email", "outbox", "history"]],
];
const NAV_INSTANCE = ["all", "email", "connections", "tokens", "signin", "people", "history", "instance"];
state.instanceNav = NAV_INSTANCE;

function screenFor(route = state.route) {
  return (route.scope === "instance" ? INSTANCE_SCREENS : PROJECT_SCREENS)[route.section] || PROJECT_SCREENS.overview;
}

// --- Sign-in and password ------------------------------------------------

function authScreen(title, note, form) {
  return el(
    "main",
    { class: "login-wrap", id: "main" },
    el(
      "section",
      { class: "login-box", "aria-labelledby": "auth-title" },
      el("div", { class: "login-head" }, wordmark({ large: true }), el("div", {}, el("h1", { id: "auth-title" }, title), el("p", { class: "prose-note", style: "margin-top:6px" }, note))),
      form,
      el("div", { class: "login-foot" }, el("span", { class: "caption" }, "Admin"), themeSwitch()),
    ),
  );
}

function renderLogin() {
  document.title = "Sign in · Bydel";
  const pwInput = el("input", { id: "login-password", type: "password", autocomplete: "current-password", required: true, "aria-describedby": "login-error" });
  const errEl = el("div", { class: "field-error", id: "login-error", role: "alert" }, state.loginError || "");
  const submitBtn = el("button", { type: "submit", class: "btn btn-primary" }, "Sign in");
  // Second step when two-factor sign-in is on (S4): a 6-digit app code, or one of the recovery codes.
  const codeInput = el("input", { id: "login-code", class: "mono", type: "text", inputmode: "text", autocomplete: "one-time-code", maxlength: 32, spellcheck: false });
  const codeField = fieldWrap("login-code", "Code from your authenticator app", codeInput, "Or one of your recovery codes.");
  codeField.hidden = !state.loginNeedsCode;

  const form = el(
    "form",
    {
      class: "login-form",
      onSubmit: async (e) => {
        e.preventDefault();
        if (!pwInput.value) { errEl.textContent = "Enter the admin password."; pwInput.setAttribute("aria-invalid", "true"); pwInput.focus(); return; }
        submitBtn.disabled = true;
        submitBtn.setAttribute("aria-busy", "true");
        errEl.textContent = "";
        pwInput.removeAttribute("aria-invalid");
        try {
          const second = state.loginNeedsCode ? secondFactorPayload(codeInput.value) : {};
          const res = await api("/login", { method: "POST", body: { password: pwInput.value, ...second } });
          state.authed = true;
          state.totpEnabled = Boolean(res.totp_enabled);
          state.loginError = "";
          state.loginNeedsCode = false;
          if (res.must_change_password) {
            state.passwordForm = "required";
            state.defaultPasswordTyped = pwInput.value;
            render();
            return;
          }
          await bootstrapAfterLogin();
        } catch (err) {
          const first = !state.loginNeedsCode;
          const outcome = describeLoginError({ code: err.code, status: err.status, firstPrompt: first });
          errEl.textContent = outcome.message;
          if (outcome.needsCode) {
            state.loginNeedsCode = true;
            codeField.hidden = false;
            codeInput.setAttribute("aria-invalid", outcome.codeInvalid ? "true" : "false");
            if (outcome.passwordInvalid) pwInput.setAttribute("aria-invalid", "true");
            codeInput.select();
            codeInput.focus();
            return;
          }
          pwInput.setAttribute("aria-invalid", "true");
          pwInput.select();
        } finally {
          submitBtn.disabled = false;
          submitBtn.removeAttribute("aria-busy");
        }
      },
    },
    fieldWrap("login-password", "Password", pwInput, "New instance? Enter its setup code from the install output or server log."),
    codeField,
    errEl,
    submitBtn,
  );

  appEl.replaceChildren(authScreen("Sign in to Bydel", "Operator access to subscribers, campaigns and mail transport.", form));
  pwInput.focus();
}

const PASSWORD_ERRORS = {
  invalid_password: "The current password is wrong.",
  password_too_short: "Use at least 12 characters.",
  password_too_long: "Use at most 200 characters.",
  password_not_new: "Choose a password that is not the setup code or your current one.",
  password_already_set: "A password was already set for this instance. Sign in with it.",
  totp_required: "Enter a 6-digit authenticator code or a recovery code.",
  invalid_totp: "That code did not work. Codes change every 30 seconds.",
  invalid_recovery_code: "That recovery code did not work.",
  account_locked: "Too many attempts. Try again later.",
  too_many_attempts: "Too many attempts. Try again in 15 minutes.",
  session_required: "Sign in with a browser session to change the admin password.",
};

function renderPasswordChange() {
  const required = state.passwordForm === "required";
  document.title = `${required ? "Set your password" : "Change password"} · Bydel`;
  const knowsCurrent = required && Boolean(state.defaultPasswordTyped);
  const currentInput = el("input", { id: "pw-current", type: "password", autocomplete: "current-password", required: true });
  const newInput = el("input", { id: "pw-new", type: "password", autocomplete: "new-password", minlength: "12", required: true, "aria-describedby": "pw-new-hint" });
  const repeatInput = el("input", { id: "pw-repeat", type: "password", autocomplete: "new-password", minlength: "12", required: true });
  const codeInput = el("input", { id: "pw-code", class: "mono", type: "text", inputmode: "text", autocomplete: "one-time-code", maxlength: 32, spellcheck: false });
  const codeField = fieldWrap("pw-code", "Code from your authenticator app", codeInput, "Or one of your recovery codes. Required because two-factor sign-in is on.");
  codeField.hidden = !state.totpEnabled;
  const errEl = el("div", { class: "field-error", role: "alert" }, "");
  const submitBtn = el("button", { type: "submit", class: "btn btn-primary" }, required ? "Set password" : "Change password");
  const cancelBtn = required ? null : el("button", { type: "button", class: "btn", onClick: () => { state.passwordForm = null; render(); } }, "Cancel");

  const form = el(
    "form",
    {
      class: "login-form",
      onSubmit: async (e) => {
        e.preventDefault();
        errEl.textContent = "";
        currentInput.removeAttribute("aria-invalid");
        newInput.removeAttribute("aria-invalid");
        repeatInput.removeAttribute("aria-invalid");
        codeInput.removeAttribute("aria-invalid");
        if (newInput.value.length < 12) { errEl.textContent = PASSWORD_ERRORS.password_too_short; newInput.setAttribute("aria-invalid", "true"); newInput.focus(); return; }
        if (newInput.value !== repeatInput.value) { errEl.textContent = "The two new passwords do not match."; repeatInput.setAttribute("aria-invalid", "true"); repeatInput.focus(); return; }
        const codeRaw = codeInput.value.trim();
        if (!codeField.hidden && !codeRaw) {
          errEl.textContent = PASSWORD_ERRORS.totp_required;
          codeInput.setAttribute("aria-invalid", "true");
          codeInput.focus();
          return;
        }
        const second = secondFactorPayload(codeRaw);
        submitBtn.disabled = true;
        submitBtn.setAttribute("aria-busy", "true");
        try {
          const res = await api("/password", {
            method: "POST",
            body: {
              current_password: knowsCurrent ? state.defaultPasswordTyped : currentInput.value,
              new_password: newInput.value,
              ...second,
            },
          });
          const wasRequired = required;
          state.passwordForm = null;
          state.defaultPasswordTyped = "";
          if (typeof res?.totp_enabled === "boolean") state.totpEnabled = res.totp_enabled;
          toast("Password saved. Other sessions are signed out.", "success");
          if (wasRequired) await bootstrapAfterLogin();
          else render();
        } catch (err) {
          if (err.status === 401 && err.code === "unauthorized") return;
          if (err.code === "totp_required") {
            state.totpEnabled = true;
            codeField.hidden = false;
            errEl.textContent = PASSWORD_ERRORS.totp_required;
            codeInput.setAttribute("aria-invalid", "true");
            codeInput.focus();
            return;
          }
          if (err.code === "invalid_totp" || err.code === "invalid_recovery_code") {
            codeInput.setAttribute("aria-invalid", "true");
            codeInput.select();
            codeInput.focus();
          } else if (err.code === "password_already_set") {
            state.passwordForm = null;
            state.defaultPasswordTyped = "";
            state.authed = false;
            state.loginError = PASSWORD_ERRORS.password_already_set;
            render();
            return;
          } else if (err.code === "invalid_password") {
            // Same as the Sign-in screen (markFailedFields): a wrong password is cleared, not kept.
            currentInput.setAttribute("aria-invalid", "true");
            currentInput.value = "";
            currentInput.focus();
          } else if (err.code === "password_too_short" || err.code === "password_too_long" || err.code === "password_not_new") {
            newInput.setAttribute("aria-invalid", "true");
            newInput.select();
            newInput.focus();
          }
          errEl.textContent =
            required && err.code === "invalid_password"
              ? "The setup code is wrong."
              : PASSWORD_ERRORS[err.code] || `Could not save the password (${err.code}).`;
        } finally {
          submitBtn.disabled = false;
          submitBtn.removeAttribute("aria-busy");
        }
      },
    },
    knowsCurrent
      ? null
      : required
        ? fieldWrap("pw-current", "Setup code", currentInput, "The one-time code from the install output or server log.")
        : fieldWrap("pw-current", "Current password", currentInput),
    fieldWrap("pw-new", "New password", newInput, "12 characters or more."),
    fieldWrap("pw-repeat", "New password again", repeatInput),
    codeField,
    errEl,
    el("div", { class: "btn-row" }, cancelBtn, submitBtn),
  );

  const title = required ? "Set your admin password" : "Change admin password";
  const note = required
    ? "You signed in with the one-time setup code. Choose your own password before you continue."
    : "Changing the password signs out every other session.";
  appEl.replaceChildren(authScreen(title, note, form));
  (knowsCurrent ? newInput : currentInput).focus();
}

// --- Shell: rail, project switcher, top bar -------------------------------

function deliveryStatus() {
  const adapter = state.defaultAdapter || "outbox";
  return el("div", { class: "rail-status" }, `${state.instance?.instance?.name || "bydel"} · `, el("b", { class: adapter === "outbox" ? "" : "is-live" }, adapter));
}

function setMenu(open) {
  state.menuOpen = open;
  document.getElementById("rail-el")?.classList.toggle("is-open", open);
  document.getElementById("menu-btn")?.setAttribute("aria-expanded", open ? "true" : "false");
}

function closeSwitcher({ focus = false } = {}) {
  if (!state.switcherOpen) return;
  state.switcherOpen = false;
  document.getElementById("proj-menu")?.remove();
  const btn = document.getElementById("proj-switch");
  btn?.setAttribute("aria-expanded", "false");
  if (focus) btn?.focus();
}

function openSwitcher() {
  const btn = document.getElementById("proj-switch");
  if (!btn) return;
  state.switcherOpen = true;
  btn.setAttribute("aria-expanded", "true");
  const projects = state.projects || [];
  const search = projects.length > 6 ? el("input", { type: "search", class: "proj-menu-search", placeholder: "Find a project", "aria-label": "Find a project" }) : null;
  const list = el("div", { class: "proj-menu-list", role: "group", "aria-label": "Projects" });
  const paint = (q = "") => {
    const needle = q.trim().toLowerCase();
    list.replaceChildren(...projects
      .filter((p) => !needle || p.id.includes(needle) || String(p.name).toLowerCase().includes(needle))
      .map((p) => el("a", {
        href: href(state.route.scope === "project" ? state.route.section === "campaigns" ? "campaigns" : state.route.section : "overview", null, p.id),
        class: `proj-menu-item${p.id === state.projectId ? " is-current" : ""}`,
        "aria-current": p.id === state.projectId ? "true" : null,
        onClick: () => closeSwitcher(),
      },
      el("span", { class: "proj-mark", "aria-hidden": "true" }, projectMark(p)),
      el("span", { class: "proj-menu-text" }, el("span", { class: "proj-name" }, p.name), el("span", { class: "proj-menu-meta" }, `${p.id} · ${fmtNum(p.counts?.subscribed)} subscribed${p.status !== "active" ? ` · ${p.status}` : ""}`)),
      )));
  };
  paint();
  search?.addEventListener("input", () => paint(search.value));
  const menu = el("div", { id: "proj-menu", class: "proj-menu" },
    search,
    list,
    el("div", { class: "proj-menu-foot" },
      el("a", { href: ihref("all"), class: "proj-menu-link", onClick: () => closeSwitcher() }, icon("arrow"), "All projects"),
      el("a", { href: ihref("new-project"), class: "proj-menu-link", onClick: () => closeSwitcher() }, icon("plus"), "New project"),
    ),
  );
  menu.addEventListener("keydown", (e) => {
    const items = [...menu.querySelectorAll("a, input")];
    const i = items.indexOf(document.activeElement);
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeSwitcher({ focus: true }); }
    else if (e.key === "ArrowDown") { e.preventDefault(); items[(i + 1) % items.length]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus(); }
  });
  btn.after(menu);
  (search || menu.querySelector(".is-current") || menu.querySelector("a"))?.focus();
}

function projectSwitcher() {
  const p = currentProject();
  const label = p ? p.name : state.route.scope === "instance" ? "Choose a project" : "Loading…";
  return el("div", { class: "proj-switch-wrap" },
    el("button", {
      type: "button", id: "proj-switch", class: "proj-switch",
      "aria-haspopup": "true", "aria-expanded": "false", "aria-label": `Project: ${label}. Switch project`,
      onClick: () => (state.switcherOpen ? closeSwitcher({ focus: true }) : openSwitcher()),
    },
    el("span", { class: "proj-mark", "aria-hidden": "true" }, p ? projectMark(p) : "··"),
    el("span", { class: "proj-switch-text" }, el("span", { class: "proj-eyebrow" }, "Project"), el("span", { class: "proj-name" }, label)),
    el("span", { class: "proj-chevron" }, icon("chevron", 14)),
    ),
  );
}

function navItem(hrefValue, label, active, count, extra) {
  return el("a", { href: hrefValue, class: `nav-item${active ? " is-active" : ""}`, "aria-current": active ? "page" : null, onClick: () => setMenu(false) },
    el("span", {}, label),
    extra || (count !== null && count !== undefined ? el("span", { class: "nav-count", "aria-label": `${count} items` }, fmtNum(count)) : null),
  );
}

function buildRail() {
  const { scope, section } = state.route;
  const pid = state.projectId;
  const projectNav = pid
    ? NAV_PROJECT.map(([group, ids]) => [
        el("div", { class: "nav-group-label caption" }, group),
        ids.map((id) => navItem(
          href(id, null, pid),
          PROJECT_SCREENS[id].label,
          scope === "project" && section === id,
          PROJECT_SCREENS[id].count ? state.counts[PROJECT_SCREENS[id].count] : null,
          id === "email" && state.counts.emailProblems > 0
            ? el("span", { class: "nav-count is-fail", "aria-label": `${state.counts.emailProblems} email problems` }, fmtNum(state.counts.emailProblems))
            : null,
        )),
      ])
    : [];
  return el("aside", { id: "rail-el", class: `rail${state.menuOpen ? " is-open" : ""}`, "aria-label": "Main" },
    el("div", { class: "rail-head" }, wordmark({ href: pid ? href("overview") : ihref("all") }), deliveryStatus()),
    el("div", { class: "rail-slot", dataset: { slot: "project" } }, projectSwitcher()),
    el("nav", { class: "rail-nav", "aria-label": "Sections" },
      projectNav,
      el("div", { class: "nav-group-label caption" }, "Instance"),
      NAV_INSTANCE.map((id) => navItem(ihref(id), INSTANCE_SCREENS[id].label, scope === "instance" && section === id, null,
        id === "email"
          ? (state.emailProblemsCount > 0 ? el("span", { class: "nav-count is-fail", "aria-label": `${state.emailProblemsCount} email problems` }, fmtNum(state.emailProblemsCount)) : null)
          : id === "all" && state.projects ? el("span", { class: "nav-count" }, fmtNum(state.projects.length)) : null)),
    ),
    el("div", { class: "rail-foot" },
      el("div", { class: "theme-row" }, el("span", { class: "caption" }, "Theme"), themeSwitch()),
      // The user guide, served by every deployment at /docs (design 14.8). A new tab keeps the admin open.
      el("a", { class: "btn btn-ghost btn-sm", href: "/docs/", target: "_blank", rel: "noopener", "aria-label": "Docs (opens in a new tab)" }, icon("book"), "Docs"),
      el("div", { class: "rail-foot-actions" },
      el("button", {
        type: "button", class: "btn btn-ghost btn-sm",
        onClick: () => { setMenu(false); closeDrawer({ restoreFocus: false }); state.passwordForm = "voluntary"; render(); },
      }, icon("key"), "Password"),
      el("button", {
        type: "button", class: "btn btn-ghost btn-sm",
        onClick: async () => { try { await api("/logout", { method: "POST", body: {} }); } catch {} setMenu(false); closeDrawer({ restoreFocus: false }); state.authed = false; state.totpEnabled = false; state.loginError = ""; state.passwordForm = null; state.defaultPasswordTyped = ""; render(); },
      }, icon("logout"), "Log out"),
      ),
    ),
  );
}

function buildTopbar() {
  const p = currentProject();
  return el("header", { class: "topbar" },
    el("div", { class: "topbar-brand" }, wordmark({ href: state.projectId ? href("overview") : ihref("all") }), el("div", { class: "rail-status" }, p ? `${p.name} · ${screenFor().label}` : screenFor().label)),
    el("button", { type: "button", id: "menu-btn", class: "btn btn-sm menu-btn", "aria-controls": "rail-el", "aria-expanded": state.menuOpen ? "true" : "false", onClick: () => setMenu(!state.menuOpen) }, icon("menu"), "Menu"),
  );
}

function render() {
  if (state.authed === null) {
    document.title = "Bydel admin";
    appEl.replaceChildren(el("div", { class: "boot", role: "status" }, wordmark({ large: true }), el("span", { class: "caption" }, el("span", { class: "boot-node", "aria-hidden": "true" }), "Checking session")));
    return;
  }
  if (!state.authed) { renderLogin(); return; }
  if (state.passwordForm) { renderPasswordChange(); return; }
  const screen = screenFor();
  const p = currentProject();
  const title = screen.title ? screen.title() : screen.label;
  document.title = `${title}${state.route.scope === "project" && p ? ` · ${p.name}` : ""} · Bydel admin`;
  const canvas = el("main", { class: "canvas", id: "main", tabindex: "-1" });
  if (state.route.scope === "project" && !state.projectId) {
    canvas.appendChild(el("div", { class: "skel" }));
  } else {
    screen.render(canvas);
  }
  // The setup banner (or one-time post-setup docs notice) goes under the screen's page header, so the <h1> stays first.
  const banner = setupBanner();
  if (banner) {
    const head = canvas.querySelector(".row-head");
    if (head) head.after(banner);
    else canvas.prepend(banner);
  } else {
    const notice = docsNotice();
    if (notice) {
      const head = canvas.querySelector(".row-head");
      if (head) head.after(notice);
      else canvas.prepend(notice);
    }
  }
  state.switcherOpen = false;
  appEl.replaceChildren(el("div", { class: "shell" }, buildTopbar(), buildRail(), canvas));
}
setRenderer(render);

const DOCS_NOTICE_KEY = "bydel_docs_notice_seen";
let docsNoticeActive = false;

/**
 * Shown once in the admin after first-run setup is complete so the operator knows where this instance's
 * built-in documentation lives. Marked seen in localStorage on first display so reloads do not repeat it.
 */
function docsNotice() {
  const inst = state.instance?.instance;
  if (!inst || !inst.setup_done_at) return null;
  if (!docsNoticeActive) {
    try {
      if (localStorage.getItem(DOCS_NOTICE_KEY) === "1") return null;
      localStorage.setItem(DOCS_NOTICE_KEY, "1");
    } catch {
      return null;
    }
    docsNoticeActive = true;
  }
  const docsUrl = `${window.location.origin}/docs`;
  return row("DOCS", el("div", { class: "alert", role: "region", "aria-label": "Instance documentation", id: "docs-notice" },
    el("div", { class: "stack-sm" },
      el("p", { class: "prose-note" },
        "Your instance's user guide is always available at ",
        el("a", { href: "/docs", target: "_blank", rel: "noopener" }, docsUrl),
        ".",
      ),
      el("div", { class: "btn-group" },
        el("button", {
          class: "btn btn-sm",
          type: "button",
          onClick: () => {
            docsNoticeActive = false;
            document.getElementById("docs-notice")?.closest(".row")?.remove();
          },
        }, "Dismiss"),
      ),
    ),
  ));
}

/**
 * Until first-run setup is finished (design 14.3), every screen says so: the project the admin shows is the
 * built-in default project ("Bydel" until setup names it), not one the operator made. Nothing is hidden, so
 * instances that skipped setup keep working; the banner goes away once setup is marked done.
 */
export function setupBanner() {
  const inst = state.instance?.instance;
  if (!inst || inst.setup_done_at) return null;
  const pid = "default";
  const defaultName = state.projects?.find((p) => p.id === pid)?.name || "Bydel";
  // A labelled region, not a live region: it is rebuilt on every render and must not be re-announced on every
  // navigation. Its link is a secondary button so it never competes with the screen's own primary action.
  return row("SETUP", el("div", { class: "alert is-warn", role: "region", "aria-label": "First-run setup", id: "setup-banner" },
    el("div", { class: "stack-sm" },
      el("p", { class: "alert-title" }, "First-run setup is not finished"),
      el("p", { class: "prose-note" }, `The project "${defaultName}" is the built-in default project, created with the instance. Setup gives it its real name and sender address, adds the delivery connection and sets the public URL.`),
      el("div", { class: "btn-group" }, el("a", { class: "btn btn-sm", href: "/setup" }, "Continue setup")),
    ),
  ), { node: "wait" });
}

/** Rebuild only the rail and top bar (counts changed) without touching the screen. */
function refreshChrome() {
  if (!state.authed || state.passwordForm) return;
  document.getElementById("rail-el")?.replaceWith(buildRail());
  document.querySelector(".topbar")?.replaceWith(buildTopbar());
}

// --- Routing ----------------------------------------------------------------

async function loadProjects() {
  try {
    const res = await api("/projects");
    state.projects = res.rows;
  } catch (err) {
    if (err.status !== 401) state.projects = state.projects || [];
  }
}

function switchProject(pid) {
  if (state.projectId === pid) return;
  state.projectId = pid;
  rememberProject(pid);
  state.data = {};
  state.counts = {};
  state.categories = null;
  mail.resetMailScreens();
  config.resetConfigScreens?.();
  sec.resetSecurityScreens?.();
  emailDash.resetEmailScreens?.();
  seq.resetSequencesScreens?.();
  loadCounts();
}

async function loadCounts() {
  const pid = state.projectId;
  if (!pid) return;
  const base = `/projects/${encodeURIComponent(pid)}`;
  await Promise.allSettled([
    api(`${base}/overview?days=7`).then((r) => { if (pid === state.projectId) state.counts.subscribers = r.cards.subscribed; }),
    api(`${base}/categories`).then((r) => { if (pid === state.projectId) { state.categories = r.rows || []; render(); } }),
    api(`${base}/campaigns`).then((r) => { if (pid === state.projectId) state.counts.campaigns = r.rows.length; }),
    api(`${base}/sequences`).then((r) => { if (pid === state.projectId) state.counts.sequences = r.rows.filter((s) => s.status !== "archived").length; }),
    api(`${base}/outbox`).then((r) => { if (pid === state.projectId) state.counts.outbox = r.rows.length; }),
    api(`${base}/email/problems`).then((r) => { if (pid === state.projectId) state.counts.emailProblems = r.count || 0; }),
  ]);
  refreshChrome();
}

async function onRoute() {
  const next = parseHash();
  // Unsaved edits: put the old address back while asking, then go on only if the operator agrees.
  if (state.dirty && location.hash !== state.lastHash) {
    const target = location.hash;
    history.replaceState(null, "", state.lastHash);
    if (!(await confirmDiscard())) return;
    history.replaceState(null, "", target);
  }
  closeSwitcher();
  closeDrawer({ restoreFocus: false });
  setMenu(false);
  stopTimers();
  if (!state.authed || state.passwordForm === "required") return;

  const known = (id) => state.projects?.some((p) => p.id === id);
  const pickProject = () => (next.projectId && known(next.projectId) && next.projectId)
    || (state.projectId && known(state.projectId) && state.projectId)
    || (known(storedProject()) && storedProject())
    || (known("default") && "default")
    || [...(state.projects || [])].sort((a, b) => a.id.localeCompare(b.id))[0]?.id;
  if (next.scope === "project") {
    const pid = pickProject();
    if (!pid) { navigate(ihref("all")); return; }
    if (next.projectId !== pid) {
      const qs = next.query?.toString() ? `?${next.query.toString()}` : "";
      history.replaceState(null, "", href(next.section, next.param, pid, qs));
    }
    switchProject(pid);
    next.projectId = pid;
  } else if (!state.projectId) {
    // Instance screens keep the project nav: reopen the last project the operator worked in.
    const pid = pickProject();
    if (pid) switchProject(pid);
  }
  state.route = next;
  state.lastHash = location.hash;
  const screen = screenFor(next);
  render();
  document.getElementById("main")?.focus({ preventScroll: true });
  await screen.load?.(next.param);
}

async function bootstrapAfterLogin() {
  render();
  await Promise.allSettled([
    loadProjects(),
    api("/instance").then((r) => { state.instance = r; }),
    api("/connections").then((r) => { state.defaultAdapter = r.rows.find((c) => c.is_default)?.adapter || null; }),
    api("/email/problems").then((r) => { state.emailProblemsCount = r.count || 0; }),
  ]);
  if (!location.hash) history.replaceState(null, "", "#/p/");
  await onRoute();
}

/** Screens call this after they create, rename or archive a project. */
export async function reloadProjects() {
  await loadProjects();
  refreshChrome();
}
inst.setProjectsReloader(reloadProjects);
config.setProjectsReloader(reloadProjects);

onUnauthorized(() => {
  closeDrawer({ restoreFocus: false });
  state.authed = false;
  state.loginError = "Session expired. Sign in again.";
  render();
});
onPasswordRequired(() => {
  if (state.passwordForm !== "required") { state.passwordForm = "required"; render(); }
});

window.addEventListener("hashchange", onRoute);

document.addEventListener("click", (e) => {
  if (state.switcherOpen && !e.target.closest?.(".proj-switch-wrap")) closeSwitcher();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && isDrawerOpen()) { closeDrawer(); return; }
  if (e.key === "Escape" && state.menuOpen) { setMenu(false); document.getElementById("menu-btn")?.focus(); return; }
  if (e.key === "/" && state.authed && state.route.section === "subscribers" && !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) {
    const search = document.getElementById("sub-search");
    if (search) { e.preventDefault(); search.focus(); }
  }
});

(async function init() {
  render();
  try {
    const sess = await api("/session");
    state.authed = Boolean(sess.admin);
    state.totpEnabled = Boolean(sess.totp_enabled);
    if (state.authed && sess.must_change_password) { state.passwordForm = "required"; render(); }
    else if (state.authed) await bootstrapAfterLogin();
    else render();
  } catch (err) {
    state.authed = false;
    state.loginError = err.status === 401 ? "" : `Session check failed (${err.code}).`;
    render();
  }
})();
