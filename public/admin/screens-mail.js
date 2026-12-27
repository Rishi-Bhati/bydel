// Bydel admin: the per-project mail screens (overview, subscribers, campaigns, outbox). They talk to
// /api/admin/projects/<id>/* through papi(); the shell in admin.js routes to them.

import { animateNumber, barRows, meterTicks, renderSignupsChart, sparkWithEnd, splitBar } from "./charts.js";
import {
  API_BASE,
  clearActiveRows,
  closeDrawer as closeDrawerBase,
  debounce,
  errText,
  fmtDateTime,
  fmtNum,
  fmtWhen,
  hasReleaseCategories,
  href,
  ihref,
  markDirty,
  clearDirty,
  navigate,
  papi,
  pct,
  projectBase,
  queryString,
  render,
  state,
} from "./core.js";

function formatScheduleInput(iso) {
  return iso ? String(iso) : "";
}

function parseScheduleInput(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const normalized = s.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/, "$1T$2");
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(normalized)) {
    return `${normalized}Z`;
  }
  return normalized;
}
import {
  confirmButton,
  dataTable,
  el,
  emptyState,
  errorRow,
  fieldWrap,
  figure,
  icon,
  kvList,
  makeSelect,
  openDrawer,
  pageHeader,
  row,
  sectionHead,
  segmented,
  skeletonRows,
  emailPreviewFrame,
  tag,
  toast,
  typeBadge,
} from "./ui.js";

/** Screen state for these screens; reset when the project changes. */
const blankFilters = () => ({ query: "", status: "", channel: "", signupBuild: "", currentBuild: "", platform: "", source: "", page: 1 });
export const local = {
  overviewDays: 30,
  overviewData: null,
  hasRevealedOverview: false,
  subFilters: blankFilters(),
  subData: null,
  activeSubId: null,
  campaignsData: null,
  composer: null,
  outboxData: null,
  activeOutboxId: null,
  categories: null,
  layouts: null,
};

export function resetMailScreens() {
  Object.assign(local, { overviewData: null, hasRevealedOverview: false, subFilters: blankFilters(), subData: null, activeSubId: null, campaignsData: null, composer: null, outboxData: null, activeOutboxId: null, categories: null, layouts: null });
}

const audienceLabel = (aud) => (aud === "beta" ? "Beta-aware" : aud === "stable" ? "Stable-only" : "Everyone");

/** Mail purpose to category type (design 11.2): campaigns are topics, everything Bydel sends itself is system. */
function purposeType(purpose) {
  return String(purpose || "").startsWith("campaign") ? "topic" : "system";
}

function purposeLabel(purpose) {
  const p = String(purpose || "");
  return p.startsWith("campaign:") ? `campaign · ${p.slice(9, 17)}` : p || "—";
}

function closeDrawer(opts) {
  closeDrawerBase(opts);
  local.activeSubId = null;
  local.activeOutboxId = null;
}

const onDrawerClose = () => {
  local.activeSubId = null;
  local.activeOutboxId = null;
  clearActiveRows();
};

/** "Source" words for resolved values (11.1 provenance). */
export function sourceWords(source) {
  return ({ campaign: "set on this campaign", category: "from the category", project: "project default", instance: "instance default", builtin: "built in", sender: "from the sender" })[source] || source || "—";
}

/** Resolved From, Reply-To, connection and layout, each with where it came from (design 13, 11.1). */
export function connectionWords(c) {
  const label = c.label || c.id || "";
  return label.toLowerCase().includes(String(c.adapter || "").toLowerCase()) ? label : `${label} (${c.adapter})`;
}

export function resolvedList(r) {
  if (!r) return null;
  const s = r.sender?.value;
  return kvList([
    ["From", el("span", { class: "kv-val" }, s ? `${s.from_name} <${s.from_address}>` : "—", el("span", { class: "muted small" }, ` · ${sourceWords(r.sender?.source)}`))],
    ["Reply-To", el("span", { class: "kv-val" }, r.reply_to?.effective_value || "—", el("span", { class: "muted small" }, ` · ${r.reply_to?.dropped_by_capability ? "dropped: the connection cannot set it" : sourceWords(r.reply_to?.source)}`))],
    ["Layout", el("span", { class: "kv-val" }, r.layout?.value?.name || "—", el("span", { class: "muted small" }, ` · ${sourceWords(r.layout?.source)}`))],
    ["Connection", el("span", { class: "kv-val mono" }, r.connection?.value ? connectionWords(r.connection.value) : "—", el("span", { class: "muted small" }, ` · ${sourceWords(r.connection?.source)}`))],
  ], "kv-tight");
}

// --- Overview ------------------------------------------------------------

export function renderOverview(canvas) {
  const seg = segmented({
    label: "Window length",
    value: local.overviewDays,
    options: [[30, "30d"], [60, "60d"], [90, "90d"]],
    onChange: (d) => { local.overviewDays = d; loadOverview(); },
  });
  const overviewRelease = hasReleaseCategories(local.categories || state.categories);
  canvas.appendChild(pageHeader("LOG", "Overview", el("p", { class: "page-sub" }, overviewRelease
    ? "Reach, prompt funnel and what can still go out today."
    : "Subscribers, recent signups and what can still go out today."), seg));

  const d = local.overviewData;
  if (!d) { canvas.appendChild(skeletonRows(4, { figures: true })); return; }
  if (d.error) { canvas.appendChild(errorRow("The overview did not load.", d.error, loadOverview)); return; }
  if (d.attackMode?.active) {
    canvas.appendChild(row("ALERT", el("div", { class: "alert is-error", role: "alert" },
      el("div", {}, el("p", { class: "alert-title" }, "Attack mode is on"), el("p", { class: "prose-note" }, d.attackMode.manual ? "Switched on by hand. Signups without a bot check get a challenge until you switch it off." : "Signups jumped above the usual rate. Signups without a bot check get a challenge until the rate calms down.")),
      el("a", { class: "btn btn-sm", href: href("security") }, "Open Security"),
    ), { node: "error" }));
  }
  for (const w of d.warnings || []) {
    canvas.appendChild(row("WARN", el("div", { class: "alert is-error", role: "alert" },
      el("div", {}, el("p", { class: "alert-title" }, w.message)),
      w.code === "no_sender" ? el("a", { class: "btn btn-sm", href: href("senders") }, "Open Senders") : null,
    ), { node: "error" }));
  }

  const animate = !local.hasRevealedOverview;
  const releaseMode = overviewRelease;
  const c = d.cards;
  const series = d.series || [];
  const today = series.length ? series[series.length - 1].n || 0 : 0;
  let running = 0;
  const cumulative = series.map((p) => (running += p.n || 0));

  const count = (fig, val) => { if (animate && val !== null && val !== undefined) animateNumber(fig.valueEl, val, { animate: true }); return fig; };
  const unsubFig = count(figure({ value: fmtNum(c.unsubscribed), label: `Unsubscribed · ${fmtNum(c.bounced)} bounced · ${fmtNum(c.complained)} complained`, tone: "off" }), c.unsubscribed);
  const primary = el(
    "div",
    { class: "figures" },
    count(figure({ value: fmtNum(c.subscribed), label: "Subscribed", tone: "ok", note: `+${fmtNum(today)} today`, noteTone: today > 0 ? "ok" : "", extra: sparkWithEnd(cumulative, { label: `Signups over the last ${series.length} days` }) }), c.subscribed),
    count(figure({ value: fmtNum(c.pending), label: "Pending confirmation", tone: "wait", note: `${pct(c.pending, c.pending + c.subscribed)} unconfirmed` }), c.pending),
    releaseMode
      ? count(figure({ value: fmtNum(c.skipped), label: "Skipped installs", tone: c.skipped === null ? "off" : "", note: c.skipped === null ? "quiet" : "devices" }), c.skipped)
      : unsubFig,
    count(figure({ value: fmtNum(c.totalReached), label: "Total reached" }), c.totalReached),
  );
  const secondary = releaseMode ? el(
    "div",
    { class: "figures is-secondary" },
    count(figure({ value: fmtNum(c.betaPreference), label: "Beta preference", tone: "beta" }), c.betaPreference),
    count(figure({ value: fmtNum(c.betaSignups), label: "Beta signups" }), c.betaSignups),
    count(figure({ value: fmtNum(c.betaCurrent), label: "Currently on beta" }), c.betaCurrent),
    unsubFig,
  ) : null;
  canvas.appendChild(row("METER", el(
    "div",
    {},
    primary,
    secondary,
    releaseMode && c.skipped === null ? el("div", { class: "figure-foot-note" }, "Skipped stays at — until an app build with the prompt reports prompt_shown.") : null,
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

  if (releaseMode) {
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
  }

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
  if (releaseMode) {
    const platNode = d.platforms?.length
      ? barRows(d.platforms.map((p) => ({ label: p.platform, value: p.n, mono: true })), { animate, label: "Confirmed subscribers by platform" })
      : el("p", { class: "prose-note" }, "No confirmed platform records yet.");
    canvas.appendChild(row("NODES", el("div", { class: "split" }, el("div", { class: "pane" }, sectionHead("Platforms", el("span", { class: "section-meta" }, "confirmed")), platNode), el("div", { class: "pane" }, capNode)), { flush: true }));
  } else {
    canvas.appendChild(row("CAP", capNode));
  }

  const recentCols = [
    ["Subject", false, (r) => el("span", { class: "cell-primary" }, r.subject)],
    ...(releaseMode ? [["Audience", false, (r) => el("span", { class: "cell-mono" }, `${audienceLabel(r.audience)}${r.platform ? ` · ${r.platform}` : ""}`)]] : []),
    ["Status", false, (r) => tag(r.status, r.status)],
    ["Progress", true, (r) => (r.status === "draft" ? "—" : `${r.sent_count}/${r.total}${r.failed_count ? ` (${r.failed_count} failed)` : ""}`)],
    ["Created", true, (r) => fmtWhen(r.created_at)],
  ];
  const recentNode = d.recent?.length
    ? dataTable(recentCols, d.recent, { onRowClick: (r) => navigate(href("campaigns", r.id)), caption: "Recent campaigns" })
    : emptyState({ title: "No campaigns yet", body: "Drafts and sent campaigns show up here." });
  canvas.appendChild(row("MAIL", el("div", {}, sectionHead("Recent campaigns", el("a", { href: href("campaigns"), class: "section-meta" }, "All campaigns →")), recentNode)));

  local.hasRevealedOverview = true;
}

// --- Subscribers ---------------------------------------------------------

function subscribersCsvUrl() {
  const { page: _p, ...filters } = local.subFilters;
  return `${API_BASE}${projectBase()}/subscribers.csv${queryString(filters)}`;
}

export function renderSubscribers(canvas) {
  const f = local.subFilters;
  canvas.appendChild(pageHeader("LIST", "Subscribers", el("p", { id: "sub-total-sub", class: "page-sub", "aria-live": "polite" }, "Subscriber directory"), [
    el("a", { id: "sub-csv-link", class: "btn-link", href: subscribersCsvUrl() }, icon("download"), "Export CSV"),
    addSubscriberButton(),
  ]));

  const searchInput = el("input", {
    id: "sub-search",
    type: "search",
    value: f.query,
    placeholder: "Email or name  ( / )",
    onInput: debounce((e) => { f.query = e.target.value.trim(); f.page = 1; loadSubscribers(); }, 300),
  });
  const setFilter = (key) => (v) => { f[key] = v; f.page = 1; loadSubscribers(); };
  const releaseMode = hasReleaseCategories(local.categories || state.categories);

  canvas.appendChild(row("FILTER", el(
    "div",
    { class: releaseMode ? "filter-grid" : "filter-grid is-narrow", role: "search" },
    el("div", { class: "field filter-search" }, el("label", { class: "field-label", for: "sub-search" }, "Search"), searchInput),
    makeSelect("f-status", "Status", f.status, [["", "All"], ["subscribed", "subscribed"], ["pending", "pending"], ["unsubscribed", "unsubscribed"], ["bounced", "bounced"], ["complained", "complained"]], setFilter("status")),
    releaseMode ? makeSelect("f-channel", "Wants", f.channel, [["", "All"], ["stable", "stable"], ["beta", "beta"]], setFilter("channel")) : null,
    releaseMode ? makeSelect("f-signup", "Signup build", f.signupBuild, [["", "All"], ["stable", "stable"], ["beta", "beta"], ["website", "website"], ["unknown", "unknown"]], setFilter("signupBuild")) : null,
    releaseMode ? makeSelect("f-current", "Current build", f.currentBuild, [["", "All"], ["stable", "stable"], ["beta", "beta"], ["unknown", "unknown"]], setFilter("currentBuild")) : null,
    releaseMode ? makeSelect("f-platform", "Platform", f.platform, [["", "All"], ["linux", "linux"], ["windows", "windows"], ["android", "android"], ["website", "website"]], setFilter("platform")) : null,
    releaseMode ? makeSelect("f-source", "Source", f.source, [["", "All"], ["website", "website"], ["linux", "linux"], ["windows", "windows"], ["android", "android"], ["unknown", "unknown"]], setFilter("source")) : null,
  )));

  // Results live in their own slot so typing in search never rebuilds the filter controls.
  canvas.appendChild(el("div", { id: "sub-results" }));
  renderSubscribersResults();
}

function renderSubscribersResults() {
  const resultsSlot = document.getElementById("sub-results");
  if (!resultsSlot) return;

  const f = local.subFilters;
  const d = local.subData;
  const headerSub = document.getElementById("sub-total-sub");
  const csvLink = document.getElementById("sub-csv-link");
  if (csvLink) csvLink.setAttribute("href", subscribersCsvUrl());

  if (!d) { if (headerSub) headerSub.textContent = "Loading subscribers…"; resultsSlot.replaceChildren(skeletonRows(2)); return; }
  if (d.error) { if (headerSub) headerSub.textContent = "Subscribers did not load"; resultsSlot.replaceChildren(errorRow("Subscribers did not load.", d.error, loadSubscribers)); return; }
  if (headerSub) headerSub.replaceChildren(el("span", { class: "mono" }, fmtNum(d.total)), d.total === 1 ? " subscriber matches" : " subscribers match");

  const releaseMode = hasReleaseCategories(local.categories || state.categories);
  if (!d.rows.length) {
    const hasFilters = Boolean(f.query || f.status || f.channel || f.signupBuild || f.currentBuild || f.platform || f.source);
    resultsSlot.replaceChildren(row("0", emptyState(hasFilters
      ? {
          title: "No subscribers match these filters",
          body: "Loosen a filter or clear them all.",
          action: el("button", { type: "button", class: "btn btn-sm", onClick: () => { local.subFilters = { query: "", status: "", channel: "", signupBuild: "", currentBuild: "", platform: "", source: "", page: 1 }; render(); loadSubscribers(); } }, "Clear filters"),
        }
      : {
          title: "No subscribers yet",
          body: releaseMode
            ? "The first ones arrive from the website signup form or the in-app release-notes prompt. Integrate has the form and API snippets; you can also add someone who already agreed by hand."
            : "The first ones arrive from the signup form. Integrate has the hosted form link and snippets; you can also add someone who already agreed by hand.",
          action: el("div", { class: "btn-group" },
            el("a", { class: "btn btn-sm", href: href("integrate") }, "Open Integrate"),
            // Secondary here: the page header's "Add subscriber" is the one primary action on this screen.
            addSubscriberButton({ small: true, primary: false, id: "sub-add-empty" }),
          ),
        })));
    return;
  }

  const subCols = [
    ["Subscriber", false, (s) => el("div", {}, el("div", { class: "cell-primary mono" }, s.email), s.name ? el("div", { class: "cell-secondary" }, s.name) : null)],
    ["Status", false, (s) => tag(s.status, s.status)],
    ...(releaseMode ? [
      ["Signed up from", false, (s) => tag(s.signup_build_channel, s.signup_build_channel === "beta" ? "beta" : "stable")],
      ["Wants", false, (s) => tag(s.channel === "beta" ? "beta + stable" : "stable only", s.channel)],
      ["Platforms", false, (s) => el("span", { class: "cell-mono" }, (s.platforms?.length ? s.platforms.map((p) => p.platform).join(", ") : s.source) || "—")],
      ["Signup ver", false, (s) => el("span", { class: "cell-mono" }, s.signup_version || "—")],
    ] : []),
    ["Created", true, (s) => fmtWhen(s.created_at)],
  ];
  const table = dataTable(subCols, d.rows, { activeId: local.activeSubId, onRowClick: openSubscriberDrawer, caption: "Subscribers" });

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

function addSubscriberButton({ small = false, primary = true, id = "sub-add" } = {}) {
  const btn = el("button", { type: "button", id, class: `btn${primary ? " btn-primary" : ""}${small ? " btn-sm" : ""}`, onClick: () => openAddSubscriberDrawer(btn) }, icon("plus"), "Add subscriber");
  return btn;
}

const ADD_SUB_ERRORS = {
  invalid_email: "Enter a valid email address.",
  subscriber_exists: "That address is already in this project's list.",
  suppressed: "This address is suppressed (it bounced, complained, unsubscribed everywhere or asked to be erased), so it cannot be added.",
};

/** Add one person by hand (POST /subscribers). They are added as subscribed, so consent is confirmed first. */
function openAddSubscriberDrawer(trigger) {
  const releaseMode = hasReleaseCategories(local.categories || state.categories);
  const emailInput = el("input", { id: "add-sub-email", type: "email", required: true, autocomplete: "off", spellcheck: false, placeholder: "reader@example.com" });
  const nameInput = el("input", { id: "add-sub-name", type: "text", maxlength: 100, autocomplete: "off", placeholder: "Optional" });
  const consent = el("input", { id: "add-sub-consent", type: "checkbox", required: true });
  let channel = "stable";
  const errEl = el("div", { class: "field-error", role: "alert" });
  const saveBtn = el("button", { type: "submit", class: "btn btn-primary" }, "Add subscriber");
  const form = el("form", { class: "form-grid", onSubmit: async (e) => {
    e.preventDefault();
    errEl.textContent = "";
    emailInput.removeAttribute("aria-invalid");
    consent.removeAttribute("aria-invalid");
    const email = emailInput.value.trim();
    if (!email || !emailInput.checkValidity()) { errEl.textContent = ADD_SUB_ERRORS.invalid_email; emailInput.setAttribute("aria-invalid", "true"); emailInput.focus(); return; }
    if (!consent.checked) { errEl.textContent = "Confirm that this person agreed to get email from this project."; consent.setAttribute("aria-invalid", "true"); consent.focus(); return; }
    saveBtn.disabled = true;
    saveBtn.setAttribute("aria-busy", "true");
    try {
      await papi("/subscribers", { method: "POST", body: { email, name: nameInput.value.trim() || undefined, channel } });
      toast(`${email} added.`, "success");
      closeDrawer();
      // Keep the rail's Subscribers count in step with the list.
      await papi("/overview?days=7").then((o) => { state.counts.subscribers = o.cards.subscribed; }).catch(() => {});
      await loadSubscribers();
      render();
      renderSubscribersResults();
    } catch (err) {
      errEl.textContent = ADD_SUB_ERRORS[err.code] || errText(err, "Could not add the subscriber");
      if (err.code === "invalid_email" || err.code === "subscriber_exists" || err.code === "suppressed") { emailInput.setAttribute("aria-invalid", "true"); emailInput.focus(); }
    } finally { saveBtn.disabled = false; saveBtn.removeAttribute("aria-busy"); }
  } },
    fieldWrap("add-sub-email", "Email", emailInput),
    fieldWrap("add-sub-name", "Name", nameInput),
    releaseMode ? makeSelect("add-sub-channel", "Wants", channel, [["stable", "Stable only"], ["beta", "Beta + stable"]], (v) => { channel = v; }) : null,
    el("label", { class: "check-block", for: "add-sub-consent" }, consent, el("span", {}, "This person agreed to get email from this project. They are added as subscribed, with no confirmation email.")),
    errEl,
    el("div", { class: "btn-group" }, saveBtn),
  );
  openDrawer("Add subscriber", [
    el("p", { class: "prose-note" }, "For someone who signed up elsewhere, such as on paper or at an event. Everyone else should use the signup form, which asks them to confirm."),
    form,
  ], { trigger, eyebrow: "Subscribers" });
  emailInput.focus();
}

function openSubscriberDrawer(sub, rowEl) {
  clearActiveRows();
  if (rowEl) rowEl.classList.add("is-active");
  local.activeSubId = sub.id;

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
        await papi(`/subscribers/${sub.id}`, { method: "PATCH", body: { name: nameInput.value } });
        toast("Name saved.", "success");
        await loadSubscribers();
      } catch (err) { nameErr.textContent = `Could not save the name (${err.code}).`; }
      finally { saveNameBtn.disabled = false; }
    },
  }, el("label", { class: "field-label", for: "d-sub-name" }, "Name"), el("div", { class: "btn-group", style: "flex-wrap:nowrap" }, el("div", { style: "flex:1;min-width:0" }, nameInput), saveNameBtn), nameErr);

  const patchField = async (body, msg) => {
    try {
      await papi(`/subscribers/${sub.id}`, { method: "PATCH", body });
      toast(msg, "success");
      await loadSubscribers();
    } catch (err) { toast(err.code === "suppressed" ? ADD_SUB_ERRORS.suppressed : `Update failed (${err.code}).`, "error"); }
  };

  const releaseMode = hasReleaseCategories(local.categories || state.categories);
  const platRows = sub.platforms?.length
    ? kvList(sub.platforms.map((p) => [p.platform, `${p.version || "—"} · ${p.build || "—"} · ${fmtWhen(p.lastSeen)}`]))
    : el("p", { class: "prose-note" }, "No app platform pings recorded.");

  const section = (title, ...children) => el("section", { class: "drawer-section" }, el("h3", { class: "caption" }, title), ...children);

  openDrawer(sub.email, [
    section("Record", kvList([
      ["Status", tag(sub.status, sub.status)],
      releaseMode ? ["Wants", tag(sub.channel === "beta" ? "beta + stable" : "stable only", sub.channel)] : null,
      releaseMode ? ["Linked installs", fmtNum(sub.linkedInstalls)] : null,
      ["Created", fmtDateTime(sub.created_at)],
      sub.confirm_expires_at ? ["Confirm link expires", fmtDateTime(sub.confirm_expires_at)] : null,
      ["Confirmed", fmtDateTime(sub.confirmed_at)],
      ["Unsubscribed", fmtDateTime(sub.unsubscribed_at)],
      ["Last seen", fmtDateTime(sub.last_seen_at)],
      ["Updated", fmtDateTime(sub.updated_at)],
      ["ID", sub.id],
    ])),
    releaseMode ? section("Provenance", el("p", { class: "prose-note" }, "Where this person signed up. Never overwritten by later app updates."), kvList([
      ["Signed up from", sub.signup_build_channel],
      ["Signup version", sub.signup_version || "—"],
      ["Source", sub.source],
    ])) : null,
    releaseMode ? section("Platforms", platRows) : null,
    section("Actions", el("div", { class: "drawer-actions" },
      nameForm,
      el("div", { class: "btn-group" },
        releaseMode ? el("button", { type: "button", class: "btn btn-sm", disabled: sub.channel === "stable", onClick: () => patchField({ channel: "stable" }, "Switched to stable only.") }, "Switch to stable") : null,
        releaseMode ? el("button", { type: "button", class: "btn btn-sm", disabled: sub.channel === "beta", onClick: () => patchField({ channel: "beta" }, "Switched to beta + stable.") }, "Switch to beta") : null,
        sub.status !== "unsubscribed" ? el("button", { type: "button", class: "btn btn-sm", onClick: () => patchField({ status: "unsubscribed" }, `Unsubscribed ${sub.email}.`) }, "Unsubscribe") : null,
      ),
      el("div", {}, confirmButton({
        label: "Delete subscriber", prompt: "Delete this subscriber for good?", confirmLabel: "Delete", small: true,
        onConfirm: async () => {
          try {
            await papi(`/subscribers/${sub.id}`, { method: "DELETE" });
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
  return el("button", { type: "button", class: `btn${primary ? " btn-primary" : ""}`, onClick: () => navigate(href("campaigns", "new")) }, icon("plus"), "New campaign");
}

export function renderCampaignsList(canvas) {
  canvas.appendChild(pageHeader("MAIL", "Campaigns", el("p", { class: "page-sub" }, "Markdown newsletters, previews and daily-capped batches."), newCampaignButton()));
  const d = local.campaignsData;
  if (!d) { canvas.appendChild(skeletonRows(2)); return; }
  if (d.error) { canvas.appendChild(errorRow("Campaigns did not load.", d.error, loadCampaigns)); return; }
  if (!d.rows.length) {
    canvas.appendChild(row("0", emptyState({ title: "No campaigns yet", body: "Start a draft to preview the email and send yourself a test.", action: newCampaignButton(false) })));
    return;
  }

  const releaseMode = hasReleaseCategories(local.categories || state.categories);
  const catLabel = (id) => local.categories?.find((c) => c.id === id)?.label || id || "—";
  const campCols = [
    ["Subject", false, (c) => el("div", {}, el("div", { class: "cell-primary" }, c.subject), c.preview ? el("div", { class: "cell-secondary" }, c.preview) : null)],
    ["Category", false, (c) => el("span", { class: "cell-mono" }, catLabel(c.category_id))],
    ...(releaseMode ? [["Audience", false, (c) => el("span", { class: "cell-mono" }, `${audienceLabel(c.audience)}${c.platform ? ` · ${c.platform}` : ""}`)]] : []),
    ["Status", false, (c) => tag(c.status, c.status)],
    ["Sent / total", true, (c) => (c.status === "draft" || (c.status === "cancelled" && !c.total) ? `~${fmtNum(c.estimated)} est.` : `${fmtNum(c.sent_count)} / ${fmtNum(c.total)}${c.failed_count ? ` (${c.failed_count} failed)` : ""}`)],
    ["Created", true, (c) => fmtWhen(c.created_at)],
    ["Sent", true, (c) => (c.sent_at ? fmtWhen(c.sent_at) : c.scheduled_at ? `sched. ${fmtWhen(c.scheduled_at)}` : el("span", { class: "cell-muted" }, "not sent"))],
  ];
  canvas.appendChild(row(`${d.rows.length}`, dataTable(campCols, d.rows, { onRowClick: (c) => navigate(href("campaigns", c.id)), caption: "Campaigns" })));
}

export function renderCampaignComposer(canvas) {
  const comp = local.composer;
  const isNew = state.route.param === "new";
  const head = comp?.data
    ? el("p", { class: "page-sub" }, tag(comp.data.status, comp.data.status), comp.data.id ? el("span", { class: "mono", style: "margin-left:10px" }, comp.data.id) : null)
    : el("p", { class: "page-sub" }, "Draft");
  canvas.appendChild(pageHeader(isNew ? "NEW" : "EDIT", isNew ? "New campaign" : comp?.data?.subject || "Campaign", head, el("a", { class: "btn-link", href: href("campaigns") }, "All campaigns"), { eyebrow: "Campaign" }));

  if (!comp || (!isNew && !comp.data && !comp.error)) { canvas.appendChild(skeletonRows(2)); return; }
  if (comp.error) { canvas.appendChild(errorRow("The campaign did not load.", comp.error, () => loadCampaignDetail(state.route.param))); return; }

  const c = comp.data;
  const releaseMode = hasReleaseCategories(local.categories || state.categories);
  const locked = c.status !== "draft";
  const scheduleLocked = c.status !== "draft" && c.status !== "queued" && c.status !== "cancelled";
  const subjInput = el("input", { id: "c-subject", type: "text", value: c.subject, maxlength: 200, disabled: locked, placeholder: releaseMode ? "Release notes for 1.2" : "Weekly update", onInput: () => { c.subject = subjInput.value; comp.dirty = true; markDirty("campaign edits"); } });
  const prevInput = el("input", { id: "c-preview", type: "text", value: c.preview, maxlength: 250, disabled: locked, placeholder: "The line inboxes show after the subject", onInput: () => { c.preview = prevInput.value; comp.dirty = true; markDirty("campaign edits"); } });
  const schedInput = el("input", { id: "c-scheduled-at", type: "text", class: "mono", value: formatScheduleInput(c.scheduled_at), disabled: scheduleLocked, placeholder: "2026-12-31T15:00Z (blank = send now)", onInput: () => { c.scheduled_at = schedInput.value; comp.dirty = true; markDirty("campaign edits"); } });
  const bodyArea = el("textarea", {
    id: "c-body", class: "mono-area", disabled: locked, placeholder: releaseMode ? "## What changed\n\nWrite in Markdown…" : "## Hello\n\nWrite in Markdown…", "aria-describedby": "c-body-hint",
    onInput: () => { c.body_md = bodyArea.value; comp.dirty = true; markDirty("campaign edits"); },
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
    const payload = { subject: c.subject, preview: c.preview, body_md: c.body_md, audience: c.audience, platform: c.platform || "", category_id: c.category_id || "updates", layout_id: c.layout_id || null, scheduled_at: parseScheduleInput(schedInput.value) };
    if (!c.id) {
      const created = await papi("/campaigns", { method: "POST", body: payload });
      c.id = created.id;
      comp.dirty = false;
      clearDirty();
      history.replaceState(null, "", href("campaigns", c.id)); state.lastHash = location.hash;
      state.route = { ...state.route, param: c.id };
      await loadCampaignDetail(c.id);
      return c.id;
    }
    if (comp.dirty && c.status === "draft") {
      await papi(`/campaigns/${c.id}`, { method: "PATCH", body: payload });
      comp.dirty = false;
      clearDirty();
      await loadCampaignDetail(c.id);
    }
    return c.id;
  };

  const listEst = local.campaignsData?.rows?.find((r) => r.id === c.id)?.estimated;
  const estCount = c.id ? (c.estimated ?? listEst) : null;
  const estLabel = estCount !== null && estCount !== undefined ? `~${fmtNum(estCount)} recipients` : "Save the draft to estimate recipients";
  const testInput = el("input", { id: "c-test-to", type: "email", value: comp.testTo || "", placeholder: "you@example.com", autocomplete: "email", onInput: () => { comp.testTo = testInput.value; } });
  const sendingNow = c.status === "queued" || c.status === "sending";

  // Queue, or (allowEmpty) queue after the operator confirmed that nobody will receive it. The
  // server refuses an empty audience with `no_recipients` unless `allow_empty` is sent.
  const queueCampaign = async (allowEmpty) => {
    formErr.textContent = "";
    try {
      const scheduled_at = parseScheduleInput(schedInput.value);
      if (c.status === "draft" && c.id) comp.dirty = true;
      const id = await ensureSaved();
      const res = await papi(`/campaigns/${id}/queue`, { method: "POST", body: { scheduled_at, ...(allowEmpty ? { allow_empty: true } : {}) } });
      comp.dirty = false;
      comp.emptyAudience = false;
      clearDirty();
      toast(scheduled_at ? `Scheduled for ${fmtNum(res.total)} recipients.` : `Queued for ${fmtNum(res.total)} recipients.`, res.total ? "success" : "info");
      await loadCampaignDetail(id);
    } catch (e) {
      if (e.code === "no_recipients") {
        // ensureSaved() may have reloaded the campaign, which replaces local.composer: flag the
        // current composer, not the one this render closed over.
        if (local.composer) local.composer.emptyAudience = true;
        render();
        document.getElementById("c-empty-keep")?.focus();
        return;
      }
      if (e.message !== "subject_required") {
        formErr.textContent = errText(e, "Queue failed");
        toast(errText(e, "Queue failed"), "error");
      }
    }
  };
  const emptyAudienceAlert = comp.emptyAudience && (c.status === "draft" || c.status === "cancelled")
    // An inline warning, not a dialog: a labelled region (no focus trap is implied). Focus moves to "Keep as
    // draft", which carries the explanation as its description, so it is read out on arrival.
    ? el("div", { class: "alert is-warn", role: "region", "aria-labelledby": "c-empty-title" },
      el("div", { class: "stack-sm" },
        el("p", { class: "alert-title", id: "c-empty-title" }, "Nobody will receive this campaign"),
        el("p", { class: "prose-note", id: "c-empty-body" }, `The audience has 0 confirmed subscribers${c.audience && c.audience !== "all" ? ` in "${audienceLabel(c.audience)}"` : ""}${c.platform ? ` on ${c.platform}` : ""}. Queueing now sends 0 emails, and people who confirm later are not added.`),
        el("div", { class: "btn-group" },
          el("button", { type: "button", class: "btn btn-sm", id: "c-empty-keep", "aria-describedby": "c-empty-body", onClick: () => { comp.emptyAudience = false; render(); document.getElementById("c-queue")?.focus(); } }, "Keep as draft"),
          el("button", { type: "button", class: "btn btn-danger btn-sm", onClick: () => queueCampaign(true) }, "Queue for 0 recipients"),
        ),
      ),
    )
    : null;

  const actions = el("div", { class: "btn-group" },
    !locked ? el("button", { type: "button", class: "btn btn-primary", onClick: async () => { try { comp.dirty = true; await ensureSaved(); toast("Draft saved.", "success"); } catch (e) { if (e.message !== "subject_required") { formErr.textContent = errText(e, "Save failed"); toast(errText(e, "Save failed"), "error"); } } } }, "Save draft") : null,
    c.id && c.status === "queued" ? el("button", {
      type: "button", class: "btn btn-primary",
      onClick: async () => {
        formErr.textContent = "";
        try {
          const scheduled_at = parseScheduleInput(schedInput.value);
          await papi(`/campaigns/${c.id}`, { method: "PATCH", body: { scheduled_at } });
          comp.dirty = false;
          clearDirty();
          toast(scheduled_at ? "Schedule updated." : "Schedule cleared; will send on next cron.", "success");
          await loadCampaignDetail(c.id);
        } catch (e) {
          formErr.textContent = errText(e, "Schedule update failed");
          toast(errText(e, "Schedule update failed"), "error");
        }
      },
    }, "Save schedule") : null,
    sendingNow ? el("button", {
      type: "button", class: "btn btn-signal",
      onClick: async () => {
        try {
          const res = await papi(`/campaigns/${c.id}/batch`, { method: "POST", body: {} });
          const summary = res.deferredBySchedule
            ? `Not due yet (scheduled for ${fmtDateTime(c.scheduled_at)}).`
            : res.deferredByWindow
              ? `Outside send window${res.nextWindowAt ? ` (opens ${fmtDateTime(res.nextWindowAt)})` : ""}.`
              : `Attempted ${res.attempted}: ${res.sent} sent, ${res.failed} failed, ${res.skipped} skipped, ${res.remaining} left${res.cappedByDailyLimit ? " (daily cap reached)" : ""}`;
          await loadCampaignDetail(c.id);
          if (local.composer) { local.composer.batchResult = summary; render(); }
          toast(
            res.deferredBySchedule
              ? "Campaign is scheduled for later."
              : res.deferredByWindow
                ? "Outside project send window."
                : `Batch done: ${res.sent} sent, ${res.remaining} left.`,
            res.deferredBySchedule || res.deferredByWindow ? "info" : "success",
          );
        } catch (err) { toast(`Batch failed (${err.code}).`, "error"); }
      },
    }, "Send next batch") : null,
    el("button", { type: "button", class: "btn", onClick: async () => { try { const id = await ensureSaved(); comp.preview = await papi(`/campaigns/${id}/preview`, { method: "POST", body: { subject: c.subject, preview: c.preview, body_md: c.body_md } }); render(); document.getElementById("preview-row")?.scrollIntoView({ behavior: "smooth", block: "start" }); } catch (e) { if (e.message !== "subject_required") toast(`Preview failed (${e.code}).`, "error"); } } }, "Preview"),
    c.status === "draft" || c.status === "cancelled" ? el("button", {
      type: "button", class: "btn", id: "c-queue",
      onClick: () => queueCampaign(false),
    }, "Queue") : null,
    c.id && sendingNow ? confirmButton({
      label: "Cancel campaign", prompt: "Stop the rest?", confirmLabel: "Stop sending", cancelLabel: "Keep",
      onConfirm: async () => { try { const res = await papi(`/campaigns/${c.id}/cancel`, { method: "POST", body: {} }); clearDirty(); toast(`Cancelled. ${res.stopped} not sent.`, "success"); await loadCampaignDetail(c.id); } catch (e) { toast(`Cancel failed (${e.code}).`, "error"); } },
    }) : null,
  );

  const testBar = el("div", { class: "test-bar" },
    el("label", { class: "field-label", for: "c-test-to" }, "Send a test to"), testInput,
    el("button", { type: "button", class: "btn btn-sm", onClick: async () => {
      const to = testInput.value.trim();
      if (!to.includes("@")) { toast("Enter an email address for the test.", "error"); testInput.focus(); return; }
      try {
        const id = await ensureSaved();
        const res = await papi(`/campaigns/${id}/test`, { method: "POST", body: { to } });
        comp.testTo = to;
        comp.testResult = res.ok ? `Sent · ${res.status || "accepted"}` : `Failed: ${res.error || "send_error"}`;
        // The test lands in the Outbox (outbox transport): refresh its nav count before re-rendering.
        await papi("/outbox").then((o) => { state.counts.outbox = (o.rows || []).length; }).catch(() => {});
        toast(res.ok ? "Test sent." : `Test failed (${res.error || "send_error"}).`, res.ok ? "success" : "error");
        render();
      } catch (e) { if (e.message !== "subject_required") toast(`Test failed (${e.code}).`, "error"); }
    } }, "Send test"),
    comp.testResult ? el("span", { class: "result-line" }, comp.testResult) : null,
  );

  const audSel = makeSelect("c-audience", "Audience", c.audience, [["all", "Everyone (all confirmed)"], ["beta", "Beta-aware (wants beta)"], ["stable", "Stable-only (wants stable)"]], (v) => { c.audience = v; comp.dirty = true; });
  const platSel = makeSelect("c-platform", "Platform", c.platform || "", [["", "Any platform"], ["linux", "linux"], ["windows", "windows"], ["android", "android"], ["website", "website"]], (v) => { c.platform = v || null; comp.dirty = true; });
  const topicCats = (local.categories || []).filter((x) => x.type === "topic" || x.type === "important" || x.id === c.category_id);
  const catSel = makeSelect("c-category", "Category", c.category_id || "updates", topicCats.length ? topicCats.map((x) => [x.id, `${x.label} · ${x.type}`]) : [[c.category_id || "updates", c.category_id || "updates"]], (v) => { c.category_id = v; comp.dirty = true; markDirty("campaign edits"); render(); });
  const laySel = makeSelect("c-layout", "Layout", c.layout_id || "", [["", "From the category"], ...(local.layouts || []).map((l) => [l.id, l.name])], (v) => { c.layout_id = v || null; comp.dirty = true; markDirty("campaign edits"); });
  if (locked) for (const sel of [audSel, platSel, catSel, laySel]) sel.querySelector("select").disabled = true;
  const chosenCat = topicCats.find((x) => x.id === c.category_id);

  canvas.appendChild(row("WRITE", el("div", { class: "composer-grid" },
    fieldWrap("c-subject", "Subject", subjInput),
    fieldWrap("c-preview", "Preview text", prevInput),
    el("div", { class: "form-grid-2" }, catSel, laySel),
    chosenCat?.type === "important" ? el("div", { class: "alert", role: "note" }, el("div", {}, el("p", { class: "alert-title" }, "Important mail goes to everyone"), el("p", { class: "prose-note" }, "Important messages ignore topic opt-outs. Use it only for things every subscriber must know, such as a security notice."))) : null,
    fieldWrap("c-scheduled-at", "Schedule send (UTC ISO-8601, optional)", schedInput, "Leave blank to send when queued. Max 1 year ahead."),
    releaseMode || (c.audience && c.audience !== "all") || Boolean(c.platform) ? el("div", { class: "form-grid-2" }, audSel, platSel) : null,
    el("div", { class: "field" },
      el("label", { class: "field-label", for: "c-body" }, "Body (Markdown)"),
      bodyArea,
      el("p", { class: "prose-note composer-hint", id: "c-body-hint" }, "Supports ", el("code", {}, "# headings"), ", ", el("code", {}, "**bold**"), ", ", el("code", {}, "*italic*"), ", ", el("code", {}, "[links](https://…)"), ", lists, ", el("code", {}, "> quotes"), ", ", el("code", {}, "---"), " and ", el("code", {}, "`code`"), ". Raw HTML is escaped. Tab indents; Esc leaves the editor."),
    ),
    formErr,
    emptyAudienceAlert,
    el("div", { class: "composer-bar" }, actions, el("span", { class: "result-line" + (estCount === 0 ? " is-warn" : "") }, estCount === 0 ? "0 recipients: no confirmed subscriber matches yet" : estLabel)),
    comp.batchResult ? el("p", { class: "result-line" }, comp.batchResult) : null,
    testBar,
    c.id && c.status !== "sending" ? el("div", {}, confirmButton({
      label: "Delete campaign", prompt: "Delete this campaign?", confirmLabel: "Delete", small: true,
      onConfirm: async () => { try { await papi(`/campaigns/${c.id}`, { method: "DELETE" }); toast("Campaign deleted.", "success"); local.composer = null; navigate(href("campaigns")); } catch (e) { toast(`Delete failed (${e.code}).`, "error"); } },
    })) : null,
  )));

  if (c.status !== "draft") {
    const rt = state.instance?.runtime;
    const capNote = rt ? `${rt.sentToday} / ${rt.dailyLimit} sent today${rt.sentToday >= rt.dailyLimit ? ". Next batch tomorrow." : ""}` : "Batches obey the daily send limit.";
    const bk = (comp.breakdown || []).map((b) => `${b.status} ${fmtNum(b.n)}`).join(" · ");
    const w = comp.waiting;
    const waitingTotal = w ? w.busy + w.limited + w.uncertain : 0;
    const waitingSummary = () => {
      const onlyLeft = w.not_tried + w.sending === 0;
      const head = onlyLeft
        ? (waitingTotal === 1 ? "1 person has not got it yet." : `${fmtNum(waitingTotal)} people have not got it yet.`)
        : (waitingTotal === 1 ? "1 person will be tried again." : `${fmtNum(waitingTotal)} people will be tried again.`);
      const reasons = [
        w.busy ? [w.busy, `The mail server refuses ${w.busy === 1 ? "this mail" : "these mails"} for now: the mailbox is full, or the server's quota is used up. Tried again about every half hour.`] : null,
        w.limited ? [w.limited, "The mail service took nothing: it refuses the key, its quota is used up, or it cannot be reached. Tried again in every run."] : null,
        w.uncertain ? [w.uncertain, "The mail service gave no clear answer. Tried again for up to 23 hours, then counted as failed."] : null,
      ].filter(Boolean);
      const multi = reasons.length > 1;
      const ageDays = w.since ? (Date.now() - Date.parse(w.since)) / 86_400_000 : 0;
      const periodQs = ageDays > 30 ? "&period=90d" : ageDays > 7 ? "&period=30d" : "";
      const seeWhoHref = href("email", "messages", state.projectId, `?campaign=${encodeURIComponent(c.id)}&state=failed${periodQs}`);
      const showConn = w.limited > 0 && state.instanceNav?.includes("connections");
      return el("div", { class: "kv-text" },
        el("p", {}, head),
        ...reasons.map(([n, text]) => el("p", { class: "prose-note" }, multi ? `${fmtNum(n)}: ${text}` : text)),
        el("p", { class: "prose-note" }, `First tried ${fmtWhen(w.since)}, last tried ${fmtWhen(w.last_try)}.`),
        onlyLeft ? el("p", { class: "prose-note" }, "If you do not want to wait, cancel the campaign. Whoever still waits then does not get it.") : null,
        el("p", { class: "prose-note" }, "The list under See who shows their last try as failed. They have not been given up."),
        el("div", { class: "btn-group" },
          el("a", { class: "btn-link", href: seeWhoHref }, "See who"),
          showConn ? el("a", { class: "btn-link", href: ihref("connections") }, "Connections") : null,
        ),
      );
    };
    canvas.appendChild(row("STATE", el("div", { class: "measure" },
      c.total ? barRows([{ label: "Sent", value: c.sent_count, tone: "ok", note: pct(c.sent_count, c.total) }, { label: "Failed", value: c.failed_count, tone: c.failed_count ? "wait" : "", note: pct(c.failed_count, c.total) }], { max: c.total, animate: false, label: "Progress" }) : null,
      kvList([
        ["Status", tag(c.status, c.status)],
        c.scheduled_at ? ["Scheduled", fmtDateTime(c.scheduled_at)] : null,
        ["Progress", `${fmtNum(c.sent_count)} / ${fmtNum(c.total)} sent · ${fmtNum(c.failed_count)} failed`],
        bk ? ["Recipients", bk] : null,
        waitingTotal > 0 ? ["Waiting for", waitingSummary()] : null,
        ["Daily cap", capNote],
      ], c.total ? "kv-spaced" : ""),
    ), { node: sendingNow ? "live" : "idle" }));
  }

  if (comp.preview) {
    const previewRow = row("VIEW", el("div", { class: "stack measure" },
      el("div", { class: "preview-head" }, el("h2", { class: "section-title" }, comp.preview.subject), el("span", { class: "section-meta" }, "rendered email · sandboxed")),
      comp.preview.resolved ? el("div", { class: "panel" }, el("h3", { class: "caption" }, "Sent as"), resolvedList(comp.preview.resolved)) : null,
      emailPreviewFrame("Email preview", comp.preview.html || ""),
      el("h3", { class: "caption" }, "Plain-text version"),
      el("pre", { class: "plain-pre" }, comp.preview.text || ""),
    ));
    previewRow.id = "preview-row";
    canvas.appendChild(previewRow);
  }
}

// --- Outbox --------------------------------------------------------------

export function renderOutbox(canvas) {
  const d = local.outboxData;
  const clearBtn = confirmButton({
    label: "Clear outbox", prompt: "Remove every captured message?", confirmLabel: "Clear", disabled: !d?.rows?.length,
    onConfirm: async () => {
      try {
        await papi("/outbox", { method: "DELETE" });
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
  ], d.rows, { activeId: local.activeOutboxId, onRowClick: (m, tr) => openOutboxMessage(m, tr), caption: "Captured messages" }), { node: "live" }));
}

async function openOutboxMessage(row, rowEl) {
  clearActiveRows();
  if (rowEl) rowEl.classList.add("is-active");
  local.activeOutboxId = row.id;
  try {
    const mail = { purpose: row.purpose, ...(await papi(`/outbox/${row.id}`)) };
    openDrawer(mail.subject, [
      kvList([["To", mail.to_address], ["Type", typeBadge(purposeType(mail.purpose))], ["Purpose", purposeLabel(mail.purpose)], ["Time", fmtDateTime(mail.created_at)]]),
      el("section", { class: "drawer-section" }, el("h3", { class: "caption" }, "HTML"), emailPreviewFrame("Message preview", mail.html || "")),
      el("section", { class: "drawer-section" }, el("h3", { class: "caption" }, "Plain text"), el("pre", { class: "plain-pre" }, mail.text || "")),
    ], { trigger: rowEl, eyebrow: "Captured message", onClose: onDrawerClose });
  } catch (err) { toast(`Could not open the message (${err.code}).`, "error"); }
}

// --- Data loaders --------------------------------------------------------

export async function loadOverview() {
  local.overviewData = null; render();
  try {
    const [res, cats] = await Promise.all([
      papi(`/overview?days=${local.overviewDays}`),
      state.categories ? Promise.resolve(null) : papi("/categories").catch(() => ({ rows: [] })),
    ]);
    if (cats) { local.categories = cats.rows || []; state.categories = local.categories; }
    local.overviewData = res;
    state.counts.subscribers = res.cards.subscribed;
    render();
  } catch (err) { if (err.status !== 401) { local.overviewData = { error: err.code }; render(); } }
}

export async function loadSubscribers() {
  try {
    const hadCategories = Boolean(state.categories);
    const [res, cats] = await Promise.all([
      papi(`/subscribers${queryString({ ...local.subFilters, limit: 25 })}`),
      hadCategories ? Promise.resolve(null) : papi("/categories").catch(() => ({ rows: [] })),
    ]);
    if (cats) { local.categories = cats.rows || []; state.categories = local.categories; }
    local.subData = res;
    if (local.activeSubId) {
      const updated = res.rows.find((r) => r.id === local.activeSubId);
      if (updated) openSubscriberDrawer(updated);
      else closeDrawer({ restoreFocus: false });
    }
    if (!hadCategories && cats) render();
    else renderSubscribersResults();
  } catch (err) { if (err.status !== 401) { local.subData = { error: err.code }; renderSubscribersResults(); } }
}

export async function loadCampaigns() {
  local.campaignsData = null; render();
  try {
    await loadComposerLists();
    const res = await papi("/campaigns");
    local.campaignsData = res;
    state.counts.campaigns = res.rows.length;
    render();
  } catch (err) { if (err.status !== 401) { local.campaignsData = { error: err.code }; render(); } }
}

async function loadComposerLists() {
  if (local.categories && local.layouts) return;
  const [cats, lays] = await Promise.all([papi("/categories").catch(() => ({ rows: [] })), papi("/layouts").catch(() => ({ rows: [] }))]);
  local.categories = cats.rows || [];
  state.categories = local.categories;
  local.layouts = lays.rows || [];
}

export async function loadCampaignDetail(id) {
  await loadComposerLists();
  if (id === "new") {
    local.composer = { data: { id: null, subject: "", preview: "", body_md: "", audience: "all", platform: null, status: "draft", category_id: "updates", layout_id: null, scheduled_at: null }, dirty: false, preview: null, breakdown: [], waiting: null, testResult: "", batchResult: "" };
    render();
    return;
  }
  const samePreview = local.composer?.data?.id === id ? local.composer.preview : null;
  local.composer = { data: null, dirty: false, preview: samePreview };
  render();
  try {
    const res = await papi(`/campaigns/${id}`);
    local.composer = { data: res.campaign, dirty: false, preview: samePreview, breakdown: res.breakdown || [], waiting: res.waiting || null, testResult: "", batchResult: "" };
    render();
  } catch (err) { if (err.status !== 401) { local.composer = { error: err.code }; render(); } }
}

export async function loadOutbox() {
  local.outboxData = null; render();
  try {
    const res = await papi("/outbox");
    local.outboxData = res;
    state.counts.outbox = res.rows.length;
    render();
  } catch (err) { if (err.status !== 401) { local.outboxData = { error: err.code }; render(); } }
}

