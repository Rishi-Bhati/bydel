// Bydel admin: screens, data loading and routing. Components come from ui.js, charts from charts.js,
// every visual decision from the tokens in admin.css (design 20).

import { animateNumber, barRows, meterTicks, renderSignupsChart, sparkWithEnd, splitBar } from "./charts.js";
import {
  closeDrawer as closeDrawerPanel,
  confirmButton,
  dataTable,
  el,
  emptyState,
  errorRow,
  fieldWrap,
  figure,
  icon,
  isDrawerOpen,
  kvList,
  makeSelect,
  openDrawer,
  pageHeader,
  row,
  sectionHead,
  segmented,
  skeletonRows,
  switchControl,
  tag,
  themeSwitch,
  toast,
  typeBadge,
  wordmark,
} from "./ui.js";

const API_BASE = "/api/newsletter/admin";
const SECTIONS = ["overview", "subscribers", "campaigns", "outbox", "settings"];
const TITLES = { overview: "Overview", subscribers: "Subscribers", campaigns: "Campaigns", outbox: "Outbox", settings: "Settings" };

const state = {
  authed: null, // null = checking, false = login, true = ready
  loginError: "",
  passwordForm: null, // null, "required" (default password still in use) or "voluntary"
  defaultPasswordTyped: "", // kept in memory only, so the first change does not ask for it twice
  route: { section: "overview", param: null },
  runtime: null,
  counts: { subscribers: null, campaigns: null, outbox: null },
  overviewDays: 30,
  overviewData: null,
  hasRevealedOverview: false,
  subFilters: { query: "", status: "", channel: "", signupBuild: "", currentBuild: "", platform: "", source: "", page: 1 },
  subData: null,
  activeSubId: null,
  campaignsData: null,
  composer: null,
  outboxData: null,
  activeOutboxId: null,
  settingsData: null,
  menuOpen: false,
};

const appEl = document.getElementById("app");

const fmtNum = (n) => (n === null || n === undefined ? "—" : Number(n).toLocaleString("en-US"));
const fmtWhen = (iso) => {
  if (!iso) return "—";
  const s = String(iso);
  return s.slice(0, 10) === new Date().toISOString().slice(0, 10) && s.length >= 16 ? `${s.slice(11, 16)} UTC` : s.slice(0, 10);
};
const fmtDateTime = (iso) => (!iso ? "—" : String(iso).length >= 16 ? `${String(iso).slice(0, 10)} ${String(iso).slice(11, 16)} UTC` : String(iso));
const audienceLabel = (aud) => (aud === "beta" ? "Beta-aware" : aud === "stable" ? "Stable-only" : "Everyone");
const pct = (part, whole) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : "—");

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

function queryString(params) {
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") usp.set(k, String(v));
  }
  const s = usp.toString();
  return s ? `?${s}` : "";
}

/** Mail purpose to category type (design 11.2): campaigns are topics, everything Bydel sends itself is system. */
function purposeType(purpose) {
  return String(purpose || "").startsWith("campaign") ? "topic" : "system";
}

function purposeLabel(purpose) {
  const p = String(purpose || "");
  return p.startsWith("campaign:") ? `campaign · ${p.slice(9, 17)}` : p || "—";
}

// --- API client ----------------------------------------------------------

async function api(path, opts = {}) {
  const method = (opts.method || "GET").toUpperCase();
  const headers = new Headers(opts.headers || {});
  if (method !== "GET") {
    headers.set("X-Bydel-Admin", "1");
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    credentials: "same-origin",
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (res.status === 401 && path !== "/login") {
    closeDrawer({ restoreFocus: false });
    state.authed = false;
    state.loginError = "Session expired. Sign in again.";
    render();
    throw Object.assign(new Error("unauthorized"), { status: 401, code: "unauthorized" });
  }
  if (res.status === 403 && data?.error === "password_change_required" && state.passwordForm !== "required") {
    state.passwordForm = "required";
    render();
  }
  if (!res.ok || (data && data.ok === false)) {
    const code = data?.error || `http_${res.status}`;
    throw Object.assign(new Error(code), { status: res.status, code, data });
  }
  return data;
}

// --- Drawer --------------------------------------------------------------

function clearActiveRows() {
  document.querySelectorAll("tr.is-active").forEach((tr) => tr.classList.remove("is-active"));
}

function closeDrawer({ restoreFocus = true } = {}) {
  closeDrawerPanel({ restoreFocus });
  state.activeSubId = null;
  state.activeOutboxId = null;
  clearActiveRows();
}

const onDrawerClose = () => {
  state.activeSubId = null;
  state.activeOutboxId = null;
  clearActiveRows();
};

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

  const form = el(
    "form",
    {
      class: "login-form",
      onSubmit: async (e) => {
        e.preventDefault();
        if (!pwInput.value) { errEl.textContent = "Enter the admin password."; pwInput.setAttribute("aria-invalid", "true"); pwInput.focus(); return; }
        submitBtn.disabled = true;
        errEl.textContent = "";
        pwInput.removeAttribute("aria-invalid");
        try {
          const res = await api("/login", { method: "POST", body: { password: pwInput.value } });
          state.authed = true;
          state.loginError = "";
          if (res.must_change_password) {
            state.passwordForm = "required";
            state.defaultPasswordTyped = pwInput.value;
            render();
            return;
          }
          await bootstrapAfterLogin();
        } catch (err) {
          errEl.textContent = err.status === 401 ? "Wrong password." : err.status === 429 ? "Too many attempts. Try again in 15 minutes." : `Sign in failed (${err.code}).`;
          pwInput.setAttribute("aria-invalid", "true");
          pwInput.select();
        } finally {
          submitBtn.disabled = false;
        }
      },
    },
    fieldWrap("login-password", "Password", pwInput),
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
  password_not_new: "Choose a password that is not the default or your current one.",
  too_many_attempts: "Too many attempts. Try again in 15 minutes.",
};

function renderPasswordChange() {
  const required = state.passwordForm === "required";
  document.title = `${required ? "Set your password" : "Change password"} · Bydel`;
  const knowsCurrent = required && Boolean(state.defaultPasswordTyped);
  const currentInput = el("input", { id: "pw-current", type: "password", autocomplete: "current-password", required: true });
  const newInput = el("input", { id: "pw-new", type: "password", autocomplete: "new-password", minlength: "12", required: true, "aria-describedby": "pw-new-hint" });
  const repeatInput = el("input", { id: "pw-repeat", type: "password", autocomplete: "new-password", minlength: "12", required: true });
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
        if (newInput.value.length < 12) { errEl.textContent = PASSWORD_ERRORS.password_too_short; newInput.focus(); return; }
        if (newInput.value !== repeatInput.value) { errEl.textContent = "The two new passwords do not match."; repeatInput.focus(); return; }
        submitBtn.disabled = true;
        try {
          await api("/password", {
            method: "POST",
            body: { current_password: knowsCurrent ? state.defaultPasswordTyped : currentInput.value, new_password: newInput.value },
          });
          const wasRequired = required;
          state.passwordForm = null;
          state.defaultPasswordTyped = "";
          toast("Password saved. Other sessions are signed out.", "success");
          if (wasRequired) await bootstrapAfterLogin();
          else render();
        } catch (err) {
          if (err.status === 401 && err.code === "unauthorized") return;
          errEl.textContent = PASSWORD_ERRORS[err.code] || `Could not save the password (${err.code}).`;
        } finally {
          submitBtn.disabled = false;
        }
      },
    },
    knowsCurrent ? null : fieldWrap("pw-current", "Current password", currentInput),
    fieldWrap("pw-new", "New password", newInput, "12 characters or more."),
    fieldWrap("pw-repeat", "New password again", repeatInput),
    errEl,
    el("div", { class: "btn-row" }, cancelBtn, submitBtn),
  );

  const title = required ? "Set your admin password" : "Change admin password";
  const note = required
    ? "This instance still uses the default password. Choose your own before you continue."
    : "Changing the password signs out every other session.";
  appEl.replaceChildren(authScreen(title, note, form));
  (knowsCurrent ? newInput : currentInput).focus();
}

// --- Overview ------------------------------------------------------------

function renderOverview(canvas) {
  const seg = segmented({
    label: "Window length",
    value: state.overviewDays,
    options: [[30, "30d"], [60, "60d"], [90, "90d"]],
    onChange: (d) => { state.overviewDays = d; loadOverview(); },
  });
  canvas.appendChild(pageHeader("LOG", "Overview", el("p", { class: "page-sub" }, "Reach, prompt funnel and what can still go out today."), seg));

  const d = state.overviewData;
  if (!d) { canvas.appendChild(skeletonRows(4, { figures: true })); return; }
  if (d.error) { canvas.appendChild(errorRow("The overview did not load.", d.error, loadOverview)); return; }

  const animate = !state.hasRevealedOverview;
  const c = d.cards;
  const series = d.series || [];
  const today = series.length ? series[series.length - 1].n || 0 : 0;
  let running = 0;
  const cumulative = series.map((p) => (running += p.n || 0));

  const count = (fig, val) => { if (animate && val !== null && val !== undefined) animateNumber(fig.valueEl, val, { animate: true }); return fig; };
  const primary = el(
    "div",
    { class: "figures" },
    count(figure({ value: fmtNum(c.subscribed), label: "Subscribed", tone: "ok", note: `+${fmtNum(today)} today`, noteTone: today > 0 ? "ok" : "", extra: sparkWithEnd(cumulative, { label: `Signups over the last ${series.length} days` }) }), c.subscribed),
    count(figure({ value: fmtNum(c.pending), label: "Pending confirmation", tone: "wait", note: `${pct(c.pending, c.pending + c.subscribed)} unconfirmed` }), c.pending),
    count(figure({ value: fmtNum(c.skipped), label: "Skipped installs", tone: c.skipped === null ? "off" : "", note: c.skipped === null ? "quiet" : "devices" }), c.skipped),
    count(figure({ value: fmtNum(c.totalReached), label: "Total reached" }), c.totalReached),
  );
  const secondary = el(
    "div",
    { class: "figures is-secondary" },
    count(figure({ value: fmtNum(c.betaPreference), label: "Beta preference", tone: "beta" }), c.betaPreference),
    count(figure({ value: fmtNum(c.betaSignups), label: "Beta signups" }), c.betaSignups),
    count(figure({ value: fmtNum(c.betaCurrent), label: "Currently on beta" }), c.betaCurrent),
    count(figure({ value: fmtNum(c.unsubscribed), label: `Unsubscribed · ${fmtNum(c.bounced)} bounced · ${fmtNum(c.complained)} complained`, tone: "off" }), c.unsubscribed),
  );
  canvas.appendChild(row("METER", el(
    "div",
    {},
    primary,
    secondary,
    c.skipped === null ? el("div", { class: "figure-foot-note" }, "Skipped stays at — until an app build with the prompt reports prompt_shown.") : null,
  ), { flush: true, node: "live" }));

  const chartBox = el("div", { class: "chart" });
  const legend = el("div", { class: "legend", "aria-hidden": "true" });
  const readout = el("p", { class: "chart-readout", "aria-live": "polite" });
  canvas.appendChild(row(`${d.days}D`, el(
    "div",
    {},
    sectionHead(el("span", {}, "Daily signups ", el("span", { class: "section-meta" }, `${series[0]?.day || ""} → ${series[series.length - 1]?.day || ""}`)), legend),
    readout,
    chartBox,
  ), { node: "live" }));
  // Measure after insertion so the chart draws at its real width.
  requestAnimationFrame(() => { if (chartBox.isConnected) renderSignupsChart(chartBox, series, { animate, legendEl: legend, readoutEl: readout }); });

  const f = d.funnel || {};
  const shown = Number(f.promptShown || 0);
  const funnel = barRows([
    { label: "Prompt shown", value: shown, tone: "ink" },
    { label: "Deferred / never", value: Number(f.deferredOrNever || 0), tone: "wait", note: pct(Number(f.deferredOrNever || 0), shown) },
    { label: "Subscribed", value: Number(f.subscribedEvents || 0), tone: "ok", note: pct(Number(f.subscribedEvents || 0), shown) },
  ], { animate, label: "Prompt funnel" });
  canvas.appendChild(row("FLOW", el(
    "div",
    { class: "split" },
    el("div", { class: "pane" }, sectionHead("Prompt funnel", el("span", { class: "section-meta" }, "install events")), funnel, el("p", { class: "prose-note", style: "margin-top:16px" }, "Skipped counts installs (devices), not people; one person on two devices can count twice. Website signups have no install and count only as Subscribed.")),
    el("div", { class: "pane" }, sectionHead("Channel split", el("span", { class: "section-meta" }, `${fmtNum(c.subscribed)} confirmed`)), splitBar({ beta: c.betaPreference, stable: Math.max(0, c.subscribed - c.betaPreference) }), kvList([
      ["Wants beta + stable (preference)", fmtNum(c.betaPreference)],
      ["Signed up from a beta build", fmtNum(c.betaSignups)],
      ["Currently seen on beta", fmtNum(c.betaCurrent)],
      ["Signed up on the website", fmtNum(c.website)],
    ], "kv-tight")),
  ), { flush: true }));

  const platNode = d.platforms?.length
    ? barRows(d.platforms.map((p) => ({ label: p.platform, value: p.n, mono: true })), { animate, label: "Confirmed subscribers by platform" })
    : el("p", { class: "prose-note" }, "No confirmed platform records yet.");
  const used = d.sending?.sentToday ?? 0;
  const limit = d.sending?.dailyLimit ?? 90;
  const isFull = used >= limit;
  const capNode = el(
    "div",
    {},
    sectionHead("Daily sending capacity", el("span", { class: "section-meta" }, `${fmtNum(used)} / ${fmtNum(limit)} today`)),
    meterTicks(used, limit),
    el("p", { class: "prose-note" }, isFull ? "Daily limit reached. The next batch goes out after the UTC midnight reset." : `${fmtNum(limit - used)} sends left today before the daily cap pauses batches until tomorrow.`),
  );
  canvas.appendChild(row("NODES", el("div", { class: "split" }, el("div", { class: "pane" }, sectionHead("Platforms", el("span", { class: "section-meta" }, "confirmed")), platNode), el("div", { class: "pane" }, capNode)), { flush: true }));

  const recentNode = d.recent?.length
    ? dataTable([
        ["Subject", false, (r) => el("span", { class: "cell-primary" }, r.subject)],
        ["Audience", false, (r) => el("span", { class: "cell-mono" }, `${audienceLabel(r.audience)}${r.platform ? ` · ${r.platform}` : ""}`)],
        ["Status", false, (r) => tag(r.status, r.status)],
        ["Progress", true, (r) => (r.status === "draft" ? "—" : `${r.sent_count}/${r.total}${r.failed_count ? ` (${r.failed_count} failed)` : ""}`)],
        ["Created", true, (r) => fmtWhen(r.created_at)],
      ], d.recent, { onRowClick: (r) => navigate(`#campaigns/${r.id}`), caption: "Recent campaigns" })
    : emptyState({ title: "No campaigns yet", body: "Drafts and sent campaigns show up here." });
  canvas.appendChild(row("MAIL", el("div", {}, sectionHead("Recent campaigns", el("a", { href: "#campaigns", class: "section-meta" }, "All campaigns →")), recentNode)));

  state.hasRevealedOverview = true;
}

// --- Subscribers ---------------------------------------------------------

function subscribersCsvUrl() {
  const { page: _p, ...filters } = state.subFilters;
  return `${API_BASE}/subscribers.csv${queryString(filters)}`;
}

function renderSubscribers(canvas) {
  const f = state.subFilters;
  canvas.appendChild(pageHeader("LIST", "Subscribers", el("p", { id: "sub-total-sub", class: "page-sub", "aria-live": "polite" }, "Subscriber directory"), el("a", { id: "sub-csv-link", class: "btn-link", href: subscribersCsvUrl() }, icon("download"), "Export CSV")));

  const searchInput = el("input", {
    id: "sub-search",
    type: "search",
    value: f.query,
    placeholder: "Email or name  ( / )",
    onInput: debounce((e) => { f.query = e.target.value.trim(); f.page = 1; loadSubscribers(); }, 300),
  });
  const setFilter = (key) => (v) => { f[key] = v; f.page = 1; loadSubscribers(); };

  canvas.appendChild(row("FILTER", el(
    "div",
    { class: "filter-grid", role: "search" },
    el("div", { class: "field filter-search" }, el("label", { class: "field-label", for: "sub-search" }, "Search"), searchInput),
    makeSelect("f-status", "Status", f.status, [["", "All"], ["subscribed", "subscribed"], ["pending", "pending"], ["unsubscribed", "unsubscribed"], ["bounced", "bounced"], ["complained", "complained"]], setFilter("status")),
    makeSelect("f-channel", "Wants", f.channel, [["", "All"], ["stable", "stable"], ["beta", "beta"]], setFilter("channel")),
    makeSelect("f-signup", "Signup build", f.signupBuild, [["", "All"], ["stable", "stable"], ["beta", "beta"], ["website", "website"], ["unknown", "unknown"]], setFilter("signupBuild")),
    makeSelect("f-current", "Current build", f.currentBuild, [["", "All"], ["stable", "stable"], ["beta", "beta"], ["unknown", "unknown"]], setFilter("currentBuild")),
    makeSelect("f-platform", "Platform", f.platform, [["", "All"], ["linux", "linux"], ["windows", "windows"], ["android", "android"], ["website", "website"]], setFilter("platform")),
    makeSelect("f-source", "Source", f.source, [["", "All"], ["website", "website"], ["linux", "linux"], ["windows", "windows"], ["android", "android"], ["unknown", "unknown"]], setFilter("source")),
  )));

  // Results live in their own slot so typing in search never rebuilds the filter controls.
  canvas.appendChild(el("div", { id: "sub-results" }));
  renderSubscribersResults();
}

function renderSubscribersResults() {
  const resultsSlot = document.getElementById("sub-results");
  if (!resultsSlot) return;

  const f = state.subFilters;
  const d = state.subData;
  const headerSub = document.getElementById("sub-total-sub");
  const csvLink = document.getElementById("sub-csv-link");
  if (csvLink) csvLink.setAttribute("href", subscribersCsvUrl());

  if (!d) { if (headerSub) headerSub.textContent = "Loading subscribers…"; resultsSlot.replaceChildren(skeletonRows(2)); return; }
  if (d.error) { if (headerSub) headerSub.textContent = "Subscribers did not load"; resultsSlot.replaceChildren(errorRow("Subscribers did not load.", d.error, loadSubscribers)); return; }
  if (headerSub) headerSub.replaceChildren(el("span", { class: "mono" }, fmtNum(d.total)), d.total === 1 ? " subscriber matches" : " subscribers match");

  if (!d.rows.length) {
    const hasFilters = Boolean(f.query || f.status || f.channel || f.signupBuild || f.currentBuild || f.platform || f.source);
    resultsSlot.replaceChildren(row("0", emptyState(hasFilters
      ? {
          title: "No subscribers match these filters",
          body: "Loosen a filter or clear them all.",
          action: el("button", { type: "button", class: "btn btn-sm", onClick: () => { state.subFilters = { query: "", status: "", channel: "", signupBuild: "", currentBuild: "", platform: "", source: "", page: 1 }; render(); loadSubscribers(); } }, "Clear filters"),
        }
      : { title: "No subscribers yet", body: "The first ones arrive from the website signup form or the in-app release-notes prompt." })));
    return;
  }

  const table = dataTable([
    ["Subscriber", false, (s) => el("div", {}, el("div", { class: "cell-primary mono" }, s.email), s.name ? el("div", { class: "cell-secondary" }, s.name) : null)],
    ["Status", false, (s) => tag(s.status, s.status)],
    ["Signed up from", false, (s) => tag(s.signup_build_channel, s.signup_build_channel === "beta" ? "beta" : "stable")],
    ["Wants", false, (s) => tag(s.channel === "beta" ? "beta + stable" : "stable only", s.channel)],
    ["Platforms", false, (s) => el("span", { class: "cell-mono" }, (s.platforms?.length ? s.platforms.map((p) => p.platform).join(", ") : s.source) || "—")],
    ["Signup ver", false, (s) => el("span", { class: "cell-mono" }, s.signup_version || "—")],
    ["Created", true, (s) => fmtWhen(s.created_at)],
  ], d.rows, { activeId: state.activeSubId, onRowClick: openSubscriberDrawer, caption: "Subscribers" });

  const totalPages = Math.max(1, Math.ceil(d.total / d.limit));
  const pager = el("nav", { class: "pager", "aria-label": "Pages" },
    el("span", {}, `Page ${d.page} of ${totalPages} · ${fmtNum(d.total)} total`),
    el("div", { class: "btn-group" },
      el("button", { type: "button", class: "btn btn-sm", disabled: d.page <= 1, onClick: () => { f.page -= 1; loadSubscribers(); } }, "Previous"),
      el("button", { type: "button", class: "btn btn-sm", disabled: d.page >= totalPages, onClick: () => { f.page += 1; loadSubscribers(); } }, "Next"),
    ),
  );
  resultsSlot.replaceChildren(row(`${d.page}/${totalPages}`, el("div", {}, table, pager)));
}

function openSubscriberDrawer(sub, rowEl) {
  clearActiveRows();
  if (rowEl) rowEl.classList.add("is-active");
  state.activeSubId = sub.id;

  const nameInput = el("input", { id: "d-sub-name", type: "text", value: sub.name || "", maxlength: 100, placeholder: "Optional name" });
  const nameErr = el("div", { class: "field-error", role: "alert" });
  const saveNameBtn = el("button", { type: "submit", class: "btn" }, "Save name");

  const nameForm = el("form", {
    class: "field",
    onSubmit: async (e) => {
      e.preventDefault();
      saveNameBtn.disabled = true;
      nameErr.textContent = "";
      try {
        await api(`/subscribers/${sub.id}`, { method: "PATCH", body: { name: nameInput.value } });
        toast("Name saved.", "success");
        await loadSubscribers();
      } catch (err) { nameErr.textContent = `Could not save the name (${err.code}).`; }
      finally { saveNameBtn.disabled = false; }
    },
  }, el("label", { class: "field-label", for: "d-sub-name" }, "Name"), el("div", { class: "btn-group", style: "flex-wrap:nowrap" }, el("div", { style: "flex:1;min-width:0" }, nameInput), saveNameBtn), nameErr);

  const patchField = async (body, msg) => {
    try {
      await api(`/subscribers/${sub.id}`, { method: "PATCH", body });
      toast(msg, "success");
      await loadSubscribers();
    } catch (err) { toast(`Update failed (${err.code}).`, "error"); }
  };

  const platRows = sub.platforms?.length
    ? kvList(sub.platforms.map((p) => [p.platform, `${p.version || "—"} · ${p.build || "—"} · ${fmtWhen(p.lastSeen)}`]))
    : el("p", { class: "prose-note" }, "No app platform pings recorded.");

  const section = (title, ...children) => el("section", { class: "drawer-section" }, el("h3", { class: "caption" }, title), ...children);

  openDrawer(sub.email, [
    section("Record", kvList([
      ["Status", tag(sub.status, sub.status)],
      ["Wants", tag(sub.channel === "beta" ? "beta + stable" : "stable only", sub.channel)],
      ["Linked installs", fmtNum(sub.linkedInstalls)],
      ["Created", fmtDateTime(sub.created_at)],
      sub.confirm_expires_at ? ["Confirm link expires", fmtDateTime(sub.confirm_expires_at)] : null,
      ["Confirmed", fmtDateTime(sub.confirmed_at)],
      ["Unsubscribed", fmtDateTime(sub.unsubscribed_at)],
      ["Last seen", fmtDateTime(sub.last_seen_at)],
      ["Updated", fmtDateTime(sub.updated_at)],
      ["ID", sub.id],
    ])),
    section("Provenance", el("p", { class: "prose-note" }, "Where this person signed up. Never overwritten by later app updates."), kvList([
      ["Signed up from", sub.signup_build_channel],
      ["Signup version", sub.signup_version || "—"],
      ["Source", sub.source],
    ])),
    section("Platforms", platRows),
    section("Actions", el("div", { class: "drawer-actions" },
      nameForm,
      el("div", { class: "btn-group" },
        el("button", { type: "button", class: "btn btn-sm", disabled: sub.channel === "stable", onClick: () => patchField({ channel: "stable" }, "Switched to stable only.") }, "Switch to stable"),
        el("button", { type: "button", class: "btn btn-sm", disabled: sub.channel === "beta", onClick: () => patchField({ channel: "beta" }, "Switched to beta + stable.") }, "Switch to beta"),
        sub.status !== "unsubscribed" ? el("button", { type: "button", class: "btn btn-sm", onClick: () => patchField({ status: "unsubscribed" }, `Unsubscribed ${sub.email}.`) }, "Unsubscribe") : null,
      ),
      el("div", {}, confirmButton({
        label: "Delete subscriber", prompt: "Delete this subscriber for good?", confirmLabel: "Delete", small: true,
        onConfirm: async () => {
          try {
            await api(`/subscribers/${sub.id}`, { method: "DELETE" });
            toast(`Deleted ${sub.email}.`, "success");
            closeDrawer({ restoreFocus: false });
            await loadSubscribers();
          } catch (err) { toast(`Delete failed (${err.code}).`, "error"); }
        },
      })),
    )),
  ], { trigger: rowEl, eyebrow: "Subscriber", onClose: onDrawerClose });
}

// --- Campaigns -----------------------------------------------------------

function newCampaignButton(primary = true) {
  return el("button", { type: "button", class: `btn${primary ? " btn-primary" : ""}`, onClick: () => navigate("#campaigns/new") }, icon("plus"), "New campaign");
}

function renderCampaignsList(canvas) {
  canvas.appendChild(pageHeader("MAIL", "Campaigns", el("p", { class: "page-sub" }, "Markdown newsletters, previews and daily-capped batches."), newCampaignButton()));
  const d = state.campaignsData;
  if (!d) { canvas.appendChild(skeletonRows(2)); return; }
  if (d.error) { canvas.appendChild(errorRow("Campaigns did not load.", d.error, loadCampaigns)); return; }
  if (!d.rows.length) {
    canvas.appendChild(row("0", emptyState({ title: "No campaigns yet", body: "Start a draft to preview the email and send yourself a test.", action: newCampaignButton(false) })));
    return;
  }

  canvas.appendChild(row(`${d.rows.length}`, dataTable([
    ["Subject", false, (c) => el("div", {}, el("div", { class: "cell-primary" }, c.subject), c.preview ? el("div", { class: "cell-secondary" }, c.preview) : null)],
    ["Audience", false, (c) => el("span", { class: "cell-mono" }, `${audienceLabel(c.audience)}${c.platform ? ` · ${c.platform}` : ""}`)],
    ["Status", false, (c) => tag(c.status, c.status)],
    ["Sent / total", true, (c) => (c.status === "draft" || c.status === "cancelled" ? `~${fmtNum(c.estimated)} est.` : `${fmtNum(c.sent_count)} / ${fmtNum(c.total)}${c.failed_count ? ` (${c.failed_count} failed)` : ""}`)],
    ["Created", true, (c) => fmtWhen(c.created_at)],
    ["Sent", true, (c) => fmtWhen(c.sent_at)],
  ], d.rows, { onRowClick: (c) => navigate(`#campaigns/${c.id}`), caption: "Campaigns" })));
}

function renderCampaignComposer(canvas) {
  const comp = state.composer;
  const isNew = state.route.param === "new";
  const head = comp?.data
    ? el("p", { class: "page-sub" }, tag(comp.data.status, comp.data.status), comp.data.id ? el("span", { class: "mono", style: "margin-left:10px" }, comp.data.id) : null)
    : el("p", { class: "page-sub" }, "Draft");
  canvas.appendChild(pageHeader(isNew ? "NEW" : "EDIT", isNew ? "New campaign" : comp?.data?.subject || "Campaign", head, el("a", { class: "btn-link", href: "#campaigns" }, "All campaigns"), { eyebrow: "Campaign" }));

  if (!comp || (!isNew && !comp.data && !comp.error)) { canvas.appendChild(skeletonRows(2)); return; }
  if (comp.error) { canvas.appendChild(errorRow("The campaign did not load.", comp.error, () => loadCampaignDetail(state.route.param))); return; }

  const c = comp.data;
  const locked = c.status !== "draft";
  const subjInput = el("input", { id: "c-subject", type: "text", value: c.subject, maxlength: 200, disabled: locked, placeholder: "Release notes for 1.2", onInput: () => { c.subject = subjInput.value; comp.dirty = true; } });
  const prevInput = el("input", { id: "c-preview", type: "text", value: c.preview, maxlength: 250, disabled: locked, placeholder: "The line inboxes show after the subject", onInput: () => { c.preview = prevInput.value; comp.dirty = true; } });
  const bodyArea = el("textarea", {
    id: "c-body", class: "mono-area", disabled: locked, placeholder: "## What changed\n\nWrite in Markdown…", "aria-describedby": "c-body-hint",
    onInput: () => { c.body_md = bodyArea.value; comp.dirty = true; },
    onKeydown: (e) => {
      if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        const s = bodyArea.selectionStart;
        bodyArea.value = `${bodyArea.value.slice(0, s)}  ${bodyArea.value.slice(bodyArea.selectionEnd)}`;
        bodyArea.selectionStart = bodyArea.selectionEnd = s + 2;
        c.body_md = bodyArea.value;
        comp.dirty = true;
      } else if (e.key === "Escape") bodyArea.blur();
    },
  });
  bodyArea.value = c.body_md || "";

  const formErr = el("div", { class: "field-error", role: "alert" });
  const ensureSaved = async () => {
    if (!c.subject.trim()) { formErr.textContent = "Add a subject first."; subjInput.setAttribute("aria-invalid", "true"); subjInput.focus(); throw new Error("subject_required"); }
    formErr.textContent = "";
    subjInput.removeAttribute("aria-invalid");
    const payload = { subject: c.subject, preview: c.preview, body_md: c.body_md, audience: c.audience, platform: c.platform || "" };
    if (!c.id) {
      const created = await api("/campaigns", { method: "POST", body: payload });
      c.id = created.id;
      comp.dirty = false;
      history.replaceState(null, "", `#campaigns/${c.id}`);
      state.route = { section: "campaigns", param: c.id };
      await loadCampaignDetail(c.id);
      return c.id;
    }
    if (comp.dirty && c.status === "draft") {
      await api(`/campaigns/${c.id}`, { method: "PATCH", body: payload });
      comp.dirty = false;
      await loadCampaignDetail(c.id);
    }
    return c.id;
  };

  const listEst = state.campaignsData?.rows?.find((r) => r.id === c.id)?.estimated;
  const estCount = c.id ? (c.estimated ?? listEst) : null;
  const estLabel = estCount !== null && estCount !== undefined ? `~${fmtNum(estCount)} recipients` : "Save the draft to estimate recipients";
  const testInput = el("input", { id: "c-test-to", type: "email", placeholder: "you@example.com", autocomplete: "email" });
  const sendingNow = c.status === "queued" || c.status === "sending";

  const actions = el("div", { class: "btn-group" },
    !locked ? el("button", { type: "button", class: "btn btn-primary", onClick: async () => { try { comp.dirty = true; await ensureSaved(); toast("Draft saved.", "success"); } catch (e) { if (e.message !== "subject_required") toast(`Save failed (${e.code}).`, "error"); } } }, "Save draft") : null,
    sendingNow ? el("button", {
      type: "button", class: "btn btn-signal",
      onClick: async () => {
        try {
          const res = await api(`/campaigns/${c.id}/batch`, { method: "POST", body: {} });
          const summary = `Attempted ${res.attempted}: ${res.sent} sent, ${res.failed} failed, ${res.skipped} skipped, ${res.remaining} left${res.cappedByDailyLimit ? " (daily cap reached)" : ""}`;
          await loadCampaignDetail(c.id);
          if (state.composer) { state.composer.batchResult = summary; render(); }
          toast(`Batch done: ${res.sent} sent, ${res.remaining} left.`, "success");
        } catch (err) { toast(`Batch failed (${err.code}).`, "error"); }
      },
    }, "Send next batch") : null,
    el("button", { type: "button", class: "btn", onClick: async () => { try { const id = await ensureSaved(); comp.preview = await api(`/campaigns/${id}/preview`, { method: "POST", body: { subject: c.subject, preview: c.preview, body_md: c.body_md } }); render(); document.getElementById("preview-row")?.scrollIntoView({ behavior: "smooth", block: "start" }); } catch (e) { if (e.message !== "subject_required") toast(`Preview failed (${e.code}).`, "error"); } } }, "Preview"),
    c.status === "draft" || c.status === "cancelled" ? el("button", { type: "button", class: "btn", onClick: async () => { try { const id = await ensureSaved(); const res = await api(`/campaigns/${id}/queue`, { method: "POST", body: {} }); toast(`Queued for ${fmtNum(res.total)} recipients.`, "success"); await loadCampaignDetail(id); } catch (e) { if (e.message !== "subject_required") toast(`Queue failed (${e.code}).`, "error"); } } }, "Queue") : null,
    c.id && sendingNow ? confirmButton({
      label: "Cancel campaign", prompt: "Stop the rest?", confirmLabel: "Stop sending", cancelLabel: "Keep",
      onConfirm: async () => { try { const res = await api(`/campaigns/${c.id}/cancel`, { method: "POST", body: {} }); toast(`Cancelled. ${res.stopped} not sent.`, "success"); await loadCampaignDetail(c.id); } catch (e) { toast(`Cancel failed (${e.code}).`, "error"); } },
    }) : null,
  );

  const testBar = el("div", { class: "test-bar" },
    el("label", { class: "field-label", for: "c-test-to" }, "Send a test to"), testInput,
    el("button", { type: "button", class: "btn btn-sm", onClick: async () => {
      const to = testInput.value.trim();
      if (!to.includes("@")) { toast("Enter an email address for the test.", "error"); testInput.focus(); return; }
      try {
        const id = await ensureSaved();
        const res = await api(`/campaigns/${id}/test`, { method: "POST", body: { to } });
        comp.testResult = res.ok ? `Sent via ${res.transport}` : `Failed: ${res.error || "send_error"}`;
        toast(res.ok ? `Test sent via ${res.transport}.` : `Test failed (${res.error || "send_error"}).`, res.ok ? "success" : "error");
        render();
      } catch (e) { if (e.message !== "subject_required") toast(`Test failed (${e.code}).`, "error"); }
    } }, "Send test"),
    comp.testResult ? el("span", { class: "result-line" }, comp.testResult) : null,
  );

  const audSel = makeSelect("c-audience", "Audience", c.audience, [["all", "Everyone (all confirmed)"], ["beta", "Beta-aware (wants beta)"], ["stable", "Stable-only (wants stable)"]], (v) => { c.audience = v; comp.dirty = true; });
  const platSel = makeSelect("c-platform", "Platform", c.platform || "", [["", "Any platform"], ["linux", "linux"], ["windows", "windows"], ["android", "android"], ["website", "website"]], (v) => { c.platform = v || null; comp.dirty = true; });
  if (locked) { audSel.querySelector("select").disabled = true; platSel.querySelector("select").disabled = true; }

  canvas.appendChild(row("WRITE", el("div", { class: "composer-grid" },
    fieldWrap("c-subject", "Subject", subjInput),
    fieldWrap("c-preview", "Preview text", prevInput),
    el("div", { class: "form-grid-2" }, audSel, platSel),
    el("div", { class: "field" },
      el("label", { class: "field-label", for: "c-body" }, "Body (Markdown)"),
      bodyArea,
      el("p", { class: "prose-note composer-hint", id: "c-body-hint" }, "Supports ", el("code", {}, "# headings"), ", ", el("code", {}, "**bold**"), ", ", el("code", {}, "*italic*"), ", ", el("code", {}, "[links](https://…)"), ", lists, ", el("code", {}, "> quotes"), ", ", el("code", {}, "---"), " and ", el("code", {}, "`code`"), ". Raw HTML is escaped. Tab indents; Esc leaves the editor."),
    ),
    formErr,
    el("div", { class: "composer-bar" }, actions, el("span", { class: "result-line" }, estLabel)),
    comp.batchResult ? el("p", { class: "result-line" }, comp.batchResult) : null,
    testBar,
    c.id && c.status !== "sending" ? el("div", {}, confirmButton({
      label: "Delete campaign", prompt: "Delete this campaign?", confirmLabel: "Delete", small: true,
      onConfirm: async () => { try { await api(`/campaigns/${c.id}`, { method: "DELETE" }); toast("Campaign deleted.", "success"); state.composer = null; navigate("#campaigns"); } catch (e) { toast(`Delete failed (${e.code}).`, "error"); } },
    })) : null,
  )));

  if (c.status !== "draft") {
    const rt = state.runtime;
    const capNote = rt ? `${rt.sentToday} / ${rt.dailySendLimit} sent today${rt.sentToday >= rt.dailySendLimit ? ". Next batch tomorrow." : ""}` : "Batches obey the daily send limit.";
    const bk = (comp.breakdown || []).map((b) => `${b.status} ${fmtNum(b.n)}`).join(" · ");
    canvas.appendChild(row("STATE", el("div", { class: "measure" },
      c.total ? barRows([{ label: "Sent", value: c.sent_count, tone: "ok", note: pct(c.sent_count, c.total) }, { label: "Failed", value: c.failed_count, tone: c.failed_count ? "wait" : "", note: pct(c.failed_count, c.total) }], { max: c.total, animate: false, label: "Progress" }) : null,
      kvList([
        ["Status", tag(c.status, c.status)],
        ["Progress", `${fmtNum(c.sent_count)} / ${fmtNum(c.total)} sent · ${fmtNum(c.failed_count)} failed`],
        bk ? ["Recipients", bk] : null,
        ["Daily cap", capNote],
      ], c.total ? "kv-spaced" : ""),
    ), { node: sendingNow ? "live" : "idle" }));
  }

  if (comp.preview) {
    const previewRow = row("VIEW", el("div", { class: "stack measure" },
      el("div", { class: "preview-head" }, el("h2", { class: "section-title" }, comp.preview.subject), el("span", { class: "section-meta" }, "rendered email · sandboxed")),
      el("iframe", { class: "preview-frame", title: "Email preview", sandbox: "allow-same-origin", srcdoc: comp.preview.html || "" }),
      el("h3", { class: "caption" }, "Plain-text version"),
      el("pre", { class: "plain-pre" }, comp.preview.text || ""),
    ));
    previewRow.id = "preview-row";
    canvas.appendChild(previewRow);
  }
}

// --- Outbox --------------------------------------------------------------

function renderOutbox(canvas) {
  const d = state.outboxData;
  const clearBtn = confirmButton({
    label: "Clear outbox", prompt: "Remove every captured message?", confirmLabel: "Clear", disabled: !d?.rows?.length,
    onConfirm: async () => {
      try {
        await api("/outbox", { method: "DELETE" });
        toast("Outbox cleared.", "success");
        closeDrawer({ restoreFocus: false });
        await loadOutbox();
      } catch (err) { toast(`Clear failed (${err.code}).`, "error"); }
    },
  });

  canvas.appendChild(pageHeader("DEV", "Outbox", el("p", { class: "page-sub" }, d?.transport ? ["Transport ", el("span", { class: "mono" }, d.transport)] : "Local mail sink"), clearBtn));
  canvas.appendChild(row("NOTE", el("p", { class: "prose-note" }, "Messages land here only while the mail transport is “outbox” (development). With a delivery connection configured, mail goes out directly and this list stays empty.")));

  if (!d) { canvas.appendChild(skeletonRows(2)); return; }
  if (d.error) { canvas.appendChild(errorRow("The outbox did not load.", d.error, loadOutbox)); return; }
  if (!d.rows.length) { canvas.appendChild(row("0", emptyState({ title: "The outbox is empty", body: "Send a test from a campaign, or sign up on a public page, and the message appears here." }))); return; }

  canvas.appendChild(row(`${d.rows.length}`, dataTable([
    ["To", false, (m) => el("span", { class: "cell-primary mono" }, m.to_address)],
    ["Subject", false, (m) => el("span", { class: "cell-primary" }, m.subject)],
    ["Type", false, (m) => typeBadge(purposeType(m.purpose))],
    ["Purpose", false, (m) => el("span", { class: "cell-mono" }, purposeLabel(m.purpose))],
    ["Time", true, (m) => fmtWhen(m.created_at)],
  ], d.rows, { activeId: state.activeOutboxId, onRowClick: (m, tr) => openOutboxMessage(m, tr), caption: "Captured messages" }), { node: "live" }));
}

async function openOutboxMessage(row, rowEl) {
  clearActiveRows();
  if (rowEl) rowEl.classList.add("is-active");
  state.activeOutboxId = row.id;
  try {
    const mail = { purpose: row.purpose, ...(await api(`/outbox/${row.id}`)) };
    openDrawer(mail.subject, [
      kvList([["To", mail.to_address], ["Type", typeBadge(purposeType(mail.purpose))], ["Purpose", purposeLabel(mail.purpose)], ["Time", fmtDateTime(mail.created_at)]]),
      el("section", { class: "drawer-section" }, el("h3", { class: "caption" }, "HTML"), el("iframe", { class: "preview-frame", title: "Message preview", sandbox: "allow-same-origin", srcdoc: mail.html || "" })),
      el("section", { class: "drawer-section" }, el("h3", { class: "caption" }, "Plain text"), el("pre", { class: "plain-pre" }, mail.text || "")),
    ], { trigger: rowEl, eyebrow: "Captured message", onClose: onDrawerClose });
  } catch (err) { toast(`Could not open the message (${err.code}).`, "error"); }
}

// --- Settings ------------------------------------------------------------

function renderSettings(canvas) {
  canvas.appendChild(pageHeader("CONF", "Settings", el("p", { class: "page-sub" }, "Sender identity, daily send limit and the public signup switch.")));
  const d = state.settingsData;
  if (!d) { canvas.appendChild(skeletonRows(2)); return; }
  if (d.error) { canvas.appendChild(errorRow("Settings did not load.", d.error, loadSettings)); return; }

  const orig = d.settings || {};
  const fields = {
    from_name: el("input", { id: "s-from-name", type: "text", value: orig.from_name ?? "", maxlength: 250 }),
    from_address: el("input", { id: "s-from-address", type: "email", value: orig.from_address ?? "", maxlength: 250 }),
    reply_to: el("input", { id: "s-reply-to", type: "email", value: orig.reply_to ?? "", maxlength: 250 }),
    footer_address: el("input", { id: "s-footer", type: "text", value: orig.footer_address ?? "", maxlength: 250 }),
    daily_send_limit: el("input", { id: "s-limit", type: "number", min: 1, max: 5000, value: orig.daily_send_limit ?? "90", "aria-describedby": "s-limit-hint" }),
  };

  let signupState = orig.public_signup === "off" ? "off" : "on";
  const toggle = switchControl({ id: "s-signup", checked: signupState === "on", label: "Public website signup", onChange: (on) => { signupState = on ? "on" : "off"; } });

  const formErr = el("div", { class: "field-error", role: "alert" });
  const saveBtn = el("button", { type: "submit", class: "btn btn-primary" }, "Save changes");

  const form = el("form", {
    class: "form-grid measure-sm",
    onSubmit: async (e) => {
      e.preventDefault();
      formErr.textContent = "";
      const changed = {};
      for (const [k, input] of Object.entries(fields)) {
        if (input.value !== String(orig[k] ?? "")) changed[k] = input.value;
      }
      if (signupState !== (orig.public_signup === "off" ? "off" : "on")) changed.public_signup = signupState;
      if (!Object.keys(changed).length) { toast("Nothing changed.", "info"); return; }
      saveBtn.disabled = true;
      try {
        const res = await api("/settings", { method: "PUT", body: changed });
        state.settingsData = res;
        state.runtime = res.runtime;
        toast("Settings saved.", "success");
        render();
      } catch (err) { formErr.textContent = `Could not save (${err.code}).`; }
      finally { saveBtn.disabled = false; }
    },
  },
    el("div", { class: "form-grid-2" }, fieldWrap("s-from-name", "From name", fields.from_name), fieldWrap("s-from-address", "From address", fields.from_address)),
    fieldWrap("s-reply-to", "Reply-to", fields.reply_to),
    fieldWrap("s-footer", "Postal address in the footer", fields.footer_address),
    fieldWrap("s-limit", "Daily send limit", fields.daily_send_limit, "Between 1 and 5000 emails a day."),
    el("div", { class: "switch-row" }, el("div", {}, el("label", { class: "switch-row-title", for: "s-signup" }, "Public website signup"), el("p", { class: "prose-note" }, "Accept new signups from the public subscribe endpoint.")), toggle),
    formErr,
    el("div", { class: "btn-group" }, saveBtn, el("span", { class: "prose-note" }, "Test sends live in ", el("a", { href: "#campaigns" }, "Campaigns"), ".")),
  );
  canvas.appendChild(row("EDIT", form));

  const rt = d.runtime || {};
  canvas.appendChild(row("RUN", el("div", { class: "measure-sm" },
    sectionHead("Worker runtime", el("span", { class: "section-meta" }, rt.environment || "dev")),
    kvList([
      ["Mail transport", tag(rt.mailMode || "outbox", rt.mailMode === "resend" ? "ok" : "wait")],
      ["Sent today / limit", `${fmtNum(rt.sentToday)} / ${fmtNum(rt.dailySendLimit)}`],
      ["Site origin", rt.siteOrigin || "—"],
      ["Environment", rt.environment || "—"],
    ]),
  ), { node: "live" }));
}

// --- Data loaders --------------------------------------------------------

async function loadOverview() {
  state.overviewData = null; render();
  try {
    const res = await api(`/overview?days=${state.overviewDays}`);
    state.overviewData = res;
    state.counts.subscribers = res.cards.subscribed;
    render();
  } catch (err) { if (err.status !== 401) { state.overviewData = { error: err.code }; render(); } }
}

async function loadSubscribers() {
  try {
    const res = await api(`/subscribers${queryString({ ...state.subFilters, limit: 25 })}`);
    state.subData = res;
    if (state.activeSubId) {
      const updated = res.rows.find((r) => r.id === state.activeSubId);
      if (updated) openSubscriberDrawer(updated);
      else closeDrawer({ restoreFocus: false });
    }
    renderSubscribersResults();
  } catch (err) { if (err.status !== 401) { state.subData = { error: err.code }; renderSubscribersResults(); } }
}

async function loadCampaigns() {
  state.campaignsData = null; render();
  try {
    const res = await api("/campaigns");
    state.campaignsData = res;
    state.counts.campaigns = res.rows.length;
    render();
  } catch (err) { if (err.status !== 401) { state.campaignsData = { error: err.code }; render(); } }
}

async function loadCampaignDetail(id) {
  if (id === "new") {
    state.composer = { data: { id: null, subject: "", preview: "", body_md: "", audience: "all", platform: null, status: "draft" }, dirty: false, preview: null, breakdown: [], testResult: "", batchResult: "" };
    render();
    return;
  }
  const samePreview = state.composer?.data?.id === id ? state.composer.preview : null;
  state.composer = { data: null, dirty: false, preview: samePreview };
  render();
  try {
    const res = await api(`/campaigns/${id}`);
    state.composer = { data: res.campaign, dirty: false, preview: samePreview, breakdown: res.breakdown || [], testResult: "", batchResult: "" };
    render();
  } catch (err) { if (err.status !== 401) { state.composer = { error: err.code }; render(); } }
}

async function loadOutbox() {
  state.outboxData = null; render();
  try {
    const res = await api("/outbox");
    state.outboxData = res;
    state.counts.outbox = res.rows.length;
    render();
  } catch (err) { if (err.status !== 401) { state.outboxData = { error: err.code }; render(); } }
}

async function loadSettings() {
  state.settingsData = null; render();
  try {
    const res = await api("/settings");
    state.settingsData = res;
    state.runtime = res.runtime;
    render();
  } catch (err) { if (err.status !== 401) { state.settingsData = { error: err.code }; render(); } }
}

// --- Shell, routing, boot ------------------------------------------------

function transportStatus() {
  const transport = state.runtime?.mailMode || "outbox";
  return el("div", { class: "rail-status" }, "transport · ", el("b", { class: transport === "outbox" ? "" : "is-live" }, transport));
}

function setMenu(open) {
  state.menuOpen = open;
  document.getElementById("rail-el")?.classList.toggle("is-open", open);
  document.getElementById("menu-btn")?.setAttribute("aria-expanded", open ? "true" : "false");
}

function buildRail() {
  const sec = state.route.section;
  const navDefs = [
    ["overview", "Overview", null],
    ["subscribers", "Subscribers", state.counts.subscribers],
    ["campaigns", "Campaigns", state.counts.campaigns],
    ["outbox", "Outbox", state.counts.outbox],
    ["settings", "Settings", null],
  ];
  return el("aside", { id: "rail-el", class: `rail${state.menuOpen ? " is-open" : ""}`, "aria-label": "Main" },
    el("div", { class: "rail-head" }, wordmark({ href: "#overview" }), transportStatus()),
    // Reserved for the project switcher (H10). Empty until then.
    el("div", { class: "rail-slot", dataset: { slot: "project" } }),
    el("nav", { class: "rail-nav", "aria-label": "Sections" }, navDefs.map(([id, label, count]) =>
      el("a", { href: `#${id}`, class: `nav-item${sec === id ? " is-active" : ""}`, "aria-current": sec === id ? "page" : null, onClick: () => setMenu(false) },
        el("span", {}, label),
        count !== null && count !== undefined ? el("span", { class: "nav-count", "aria-label": `${count} items` }, fmtNum(count)) : null,
      ),
    )),
    el("div", { class: "rail-foot" },
      el("div", { class: "theme-row" }, el("span", { class: "caption" }, "Theme"), themeSwitch()),
      el("button", {
        type: "button", class: "btn btn-ghost btn-sm",
        onClick: () => { setMenu(false); closeDrawer({ restoreFocus: false }); state.passwordForm = "voluntary"; render(); },
      }, icon("key"), "Change password"),
      el("button", {
        type: "button", class: "btn btn-ghost btn-sm",
        onClick: async () => { try { await api("/logout", { method: "POST", body: {} }); } catch {} setMenu(false); closeDrawer({ restoreFocus: false }); state.authed = false; state.loginError = ""; state.passwordForm = null; state.defaultPasswordTyped = ""; render(); },
      }, icon("logout"), "Log out"),
    ),
  );
}

function buildTopbar() {
  return el("header", { class: "topbar" },
    el("div", { class: "topbar-brand" }, wordmark({ href: "#overview" }), transportStatus()),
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
  const sec = state.route.section;
  document.title = `${sec === "campaigns" && state.route.param ? (state.route.param === "new" ? "New campaign" : "Campaign") : TITLES[sec]} · Bydel`;
  const canvas = el("main", { class: "canvas", id: "main", tabindex: "-1" });
  if (sec === "overview") renderOverview(canvas);
  else if (sec === "subscribers") renderSubscribers(canvas);
  else if (sec === "campaigns") (state.route.param ? renderCampaignComposer : renderCampaignsList)(canvas);
  else if (sec === "outbox") renderOutbox(canvas);
  else if (sec === "settings") renderSettings(canvas);
  appEl.replaceChildren(el("div", { class: "shell" }, buildTopbar(), buildRail(), canvas));
}

function parseHash() {
  const [head, tail] = location.hash.replace(/^#/, "").trim().split("/");
  if (head === "campaigns") return { section: "campaigns", param: tail || null };
  return SECTIONS.includes(head) ? { section: head, param: null } : { section: "overview", param: null };
}

function navigate(hash) {
  if (location.hash === hash) onRoute();
  else location.hash = hash;
}

async function onRoute() {
  closeDrawer({ restoreFocus: false });
  setMenu(false);
  state.route = parseHash();
  if (!state.authed || state.passwordForm === "required") return;
  const { section, param } = state.route;
  if (section === "overview") await loadOverview();
  else if (section === "subscribers") { render(); await loadSubscribers(); }
  else if (section === "campaigns") await (param ? loadCampaignDetail(param) : loadCampaigns());
  else if (section === "outbox") await loadOutbox();
  else if (section === "settings") await loadSettings();
}

async function bootstrapAfterLogin() {
  if (!location.hash) history.replaceState(null, "", "#overview");
  state.route = parseHash();
  render();
  Promise.allSettled([
    api("/settings").then((r) => { state.settingsData = state.settingsData || r; state.runtime = r.runtime; }),
    api("/overview?days=30").then((r) => { state.counts.subscribers = r.cards.subscribed; }),
    api("/campaigns").then((r) => { state.counts.campaigns = r.rows.length; }),
    api("/outbox").then((r) => { state.counts.outbox = r.rows.length; }),
  ]).then(() => {
    if (!state.authed || state.passwordForm) return;
    document.getElementById("rail-el")?.replaceWith(buildRail());
    document.querySelector(".topbar")?.replaceWith(buildTopbar());
  });
  await onRoute();
}

window.addEventListener("hashchange", onRoute);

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
    if (state.authed && sess.must_change_password) { state.passwordForm = "required"; render(); }
    else if (state.authed) await bootstrapAfterLogin();
    else render();
  } catch (err) {
    state.authed = false;
    state.loginError = err.status === 401 ? "" : `Session check failed (${err.code}).`;
    render();
  }
})();
