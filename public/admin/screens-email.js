// Bydel admin: built-in Email dashboard (H18, design/21-email-dashboard.md, sections 21.1–21.8).
// Mounted in two scopes: all-projects (#/email[/<tab>][?<filters>]) and per-project
// (#/p/<project>/email[/<tab>][?<filters>]). Every filter round-trips through the URL hash query.
// Strict CSP: zero inline scripts and zero inline style attributes (only CSS classes or el()'s CSSOM).

import { animateNumber, meterTicks, renderEmailVolumeChart } from "./charts.js";
import {
  API_BASE,
  api,
  clearActiveRows,
  closeDrawer,
  copyText,
  currentProject,
  debounce,
  errText,
  every,
  fmtDateTime,
  fmtNum,
  fmtWhen,
  href,
  ihref,
  load,
  navigate,
  projectBase,
  queryString,
  render,
  state,
} from "./core.js";
import {
  CATEGORY_TYPES,
  confirmButton,
  dataTable,
  el,
  emailPreviewFrame,
  emptyState,
  errorRow,
  fieldWrap,
  figure,
  icon,
  kvList,
  openDrawer,
  openModal,
  pageHeader,
  row,
  sectionHead,
  segmented,
  skeletonRows,
  tag,
  toast,
  typeBadge,
} from "./ui.js";

const TABS = [
  ["overview", "Overview"],
  ["messages", "Messages"],
  ["connections", "Connections"],
  ["domains", "Domains"],
  ["suppressions", "Suppressions"],
  ["problems", "Problems"],
];
const TAB_IDS = new Set(TABS.map(([id]) => id));
const PERIODS = [
  ["24h", "24 h"],
  ["7d", "7 d"],
  ["30d", "30 d"],
  ["90d", "90 d"],
  ["custom", "Custom"],
];
const MSG_STATES = [
  ["", "All states"],
  ["delivered", "Delivered"],
  ["handed", "Handed"],
  ["sent", "Sent"],
  ["outbox", "Outbox"],
  ["pending", "Pending"],
  ["sending", "Sending"],
  ["queued", "Queued"],
  ["bounced", "Bounced"],
  ["complained", "Complained"],
  ["failed", "Failed"],
  ["unknown", "May have arrived"],
];
const SUPP_REASONS = [
  ["", "All reasons"],
  ["bounce", "Bounce"],
  ["complaint", "Complaint"],
  ["failed", "Failed"],
  ["manual", "Manual"],
];

// Local screen state (cursor stack for keyset pagination, cached filter options, live event cursor).
const local = {
  cursorStack: [],
  cursor: null,
  liveEvents: [],
  latestEventId: 0,
  connectionsMeta: [],
  categoriesMeta: [],
  campaignsMeta: [],
  revealed: false,
};

export function resetEmailScreens() {
  local.cursorStack = [];
  local.cursor = null;
  local.liveEvents = [];
  local.latestEventId = 0;
  local.categoriesMeta = [];
  local.campaignsMeta = [];
  local.revealed = false;
}

// --- Formatting helpers ------------------------------------------------------

function fmtPct1(r) {
  if (r === null || r === undefined || Number.isNaN(Number(r))) return "—";
  const v = Number(r) * 100;
  return v === 0 ? "0%" : v < 0.1 ? `${v.toFixed(2)}%` : `${v.toFixed(1)}%`;
}

function fmtDeltaCount(curr, prev) {
  const c = Number(curr || 0);
  const p = Number(prev || 0);
  if (p === 0) return c === 0 ? "0% vs prev" : `+${fmtNum(c)} vs 0`;
  const pctDiff = ((c - p) / p) * 100;
  const sign = pctDiff > 0 ? "+" : pctDiff < 0 ? "−" : "";
  return `${sign}${Math.abs(pctDiff).toFixed(Math.abs(pctDiff) < 10 ? 1 : 0)}% vs prev`;
}

function fmtDeltaRate(curr, prev) {
  const diff = (Number(curr || 0) - Number(prev || 0)) * 100;
  if (Math.abs(diff) < 0.05) return "steady";
  const sign = diff > 0 ? "+" : "−";
  return `${sign}${Math.abs(diff).toFixed(1)} pp`;
}

function fmtMs(ms) {
  if (ms === null || ms === undefined) return "—";
  const n = Number(ms);
  if (!Number.isFinite(n)) return "—";
  if (n < 1000) return `${Math.round(n)} ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(2)} s`;
  return `${(n / 60_000).toFixed(1)} min`;
}

function msgStatusLabel(s) {
  return s === "unknown" ? "May have arrived" : s;
}

function msgStatusTone(s) {
  if (s === "delivered" || s === "sent" || s === "outbox") return "ok";
  if (s === "bounced" || s === "complained" || s === "failed") return "fail";
  if (s === "pending" || s === "sending" || s === "queued" || s === "handed" || s === "unknown") return "wait";
  return "muted";
}

function connStateTone(s) {
  if (s === "healthy") return "ok";
  if (s === "degraded") return "wait";
  if (s === "failing") return "fail";
  return "off";
}

function eventTone(t) {
  if (t === "delivered" || t === "sent") return "ok";
  if (t === "bounced" || t === "complained" || t === "failed") return "fail";
  if (t === "deferred" || t === "delayed" || t === "unsubscribed") return "wait";
  return "muted";
}

// --- URL & scope helpers -----------------------------------------------------

function activeScope() {
  return state.route.scope === "project" ? "project" : "instance";
}

function activeTab() {
  const p = state.route.param;
  return p && TAB_IDS.has(p) ? p : "overview";
}

function readFilters() {
  const q = state.route.query || new URLSearchParams();
  const periodRaw = q.get("period") || "7d";
  const period = PERIODS.some(([k]) => k === periodRaw) ? periodRaw : "7d";
  return {
    period,
    from: q.get("from") || "",
    to: q.get("to") || "",
    project: activeScope() === "instance" ? (q.get("project") || "") : "",
    category: q.get("category") || "",
    type: q.get("type") || "",
    connection: q.get("connection") || "",
    campaign: q.get("campaign") || "",
    state: q.get("state") || "",
    q: q.get("q") || "",
    reason: q.get("reason") || "",
    page: Math.max(1, Number.parseInt(q.get("page") || "1", 10) || 1),
  };
}

function buildFilterQuery(f, { tab = activeTab(), includeTabExtras = true } = {}) {
  const params = {};
  if (f.period && f.period !== "7d") params.period = f.period;
  if (f.period === "custom") {
    if (f.from) params.from = f.from;
    if (f.to) params.to = f.to;
  }
  if (activeScope() === "instance" && f.project) params.project = f.project;
  if (f.category) params.category = f.category;
  if (f.type) params.type = f.type;
  if (f.connection) params.connection = f.connection;
  if (f.campaign) params.campaign = f.campaign;
  if (includeTabExtras && tab === "messages") {
    if (f.state) params.state = f.state;
    if (f.q) params.q = f.q;
  }
  if (includeTabExtras && tab === "suppressions") {
    if (f.reason) params.reason = f.reason;
    if (f.q) params.q = f.q;
    if (f.page > 1) params.page = f.page;
  }
  return queryString(params);
}

function emailHash(tab = activeTab(), overrides = {}, { keepTabExtras = false } = {}) {
  const merged = { ...readFilters(), ...overrides };
  const qs = buildFilterQuery(merged, { tab, includeTabExtras: keepTabExtras || tab === activeTab() });
  const param = tab === "overview" ? null : tab;
  return activeScope() === "project"
    ? href("email", param, state.projectId, qs)
    : ihref("email", param, qs);
}

function apiFilterParams(f) {
  const params = {};
  if (f.period === "custom") {
    if (f.from) params.from = `${f.from}T00:00:00.000Z`;
    if (f.to) params.to = `${f.to}T23:59:59.999Z`;
  } else {
    params.period = f.period || "7d";
  }
  if (activeScope() === "instance" && f.project) params.project = f.project;
  if (f.category) params.category = f.category;
  if (f.type) params.type = f.type;
  if (f.connection) params.connection = f.connection;
  if (f.campaign) params.campaign = f.campaign;
  return params;
}

function emailApiBase() {
  return activeScope() === "project" ? `${projectBase()}/email` : "/email";
}

function syncUrlAndReload(overrides, { replace = false, resetCursor = true } = {}) {
  const tab = activeTab();
  const target = emailHash(tab, overrides, { keepTabExtras: true });
  if (resetCursor) {
    local.cursorStack = [];
    local.cursor = null;
  }
  if (replace) {
    history.replaceState(null, "", target);
    const qIdx = target.indexOf("?");
    state.route.query = new URLSearchParams(qIdx >= 0 ? target.slice(qIdx + 1) : "");
    state.lastHash = target;
    loadActiveTab({ quiet: false });
  } else {
    navigate(target);
  }
}

// --- Data loading ------------------------------------------------------------

async function loadFilterMetadata(f) {
  const jobs = [];
  if (!local.connectionsMeta.length) {
    jobs.push(api("/connections").then((r) => { local.connectionsMeta = r.rows || []; }).catch(() => {}));
  }
  const pid = activeScope() === "project" ? state.projectId : f.project;
  if (pid) {
    jobs.push(api(`/projects/${encodeURIComponent(pid)}/categories`).then((r) => { local.categoriesMeta = r.rows || []; }).catch(() => {}));
    jobs.push(api(`/projects/${encodeURIComponent(pid)}/campaigns`).then((r) => { local.campaignsMeta = r.rows || []; }).catch(() => {}));
  } else {
    local.categoriesMeta = [];
    local.campaignsMeta = [];
  }
  if (jobs.length) await Promise.allSettled(jobs);
}

async function refreshProblemCount() {
  try {
    const res = await api(`${emailApiBase()}/problems`);
    if (activeScope() === "project") state.counts.emailProblems = res.count || 0;
    else state.emailProblemsCount = res.count || 0;
    return res;
  } catch {
    return null;
  }
}

async function loadActiveTab({ quiet = false } = {}) {
  const tab = activeTab();
  const f = readFilters();
  const base = emailApiBase();
  const key = `email_${activeScope()}_${tab}`;

  await loadFilterMetadata(f);

  if (tab === "overview") {
    await load(key, async () => {
      const qs = queryString(apiFilterParams(f));
      const evQs = queryString({ limit: 20, ...(activeScope() === "instance" && f.project ? { project: f.project } : {}) });
      const [ov, ev, prob] = await Promise.all([
        api(`${base}/overview${qs}`),
        api(`${base}/events${evQs}`),
        refreshProblemCount(),
      ]);
      local.liveEvents = (ev.events || []).slice().reverse();
      local.latestEventId = ev.latest_id || 0;
      return { overview: ov, events: local.liveEvents, problemsCount: prob?.count ?? 0 };
    }, { quiet });

    // Live strip polling every 15s while tab is visible (21.2).
    const scopeSnap = activeScope();
    const pidSnap = state.projectId;
    const projFilterSnap = f.project;
    every(15_000, async () => {
      if (state.route.section !== "email" || activeTab() !== "overview" || activeScope() !== scopeSnap || (scopeSnap === "project" && state.projectId !== pidSnap) || document.hidden) return;
      try {
        const afterQs = queryString({
          after: local.latestEventId || undefined,
          limit: 20,
          ...(scopeSnap === "instance" && projFilterSnap ? { project: projFilterSnap } : {}),
        });
        const res = await api(`${base}/events${afterQs}`);
        if (res.events?.length) {
          local.latestEventId = Math.max(local.latestEventId, res.latest_id || 0);
          const merged = [...res.events.slice().reverse(), ...local.liveEvents];
          const seen = new Set();
          local.liveEvents = merged.filter((e) => { if (seen.has(e.id)) return false; seen.add(e.id); return true; }).slice(0, 20);
          const slot = document.getElementById("email-live-slot");
          if (slot) slot.replaceChildren(renderLiveStripTable(local.liveEvents));
        }
        const stamp = document.getElementById("email-live-stamp");
        if (stamp) stamp.textContent = `refreshed ${new Date().toISOString().slice(11, 19)} UTC · every 15 s`;
      } catch { /* retry next tick */ }
    });
    return;
  }

  if (tab === "messages") {
    await load(key, async () => {
      const params = { ...apiFilterParams(f), limit: 50 };
      if (f.state) params.state = f.state;
      if (f.q) params.q = f.q;
      if (local.cursor) params.cursor = local.cursor;
      const [page] = await Promise.all([
        api(`${base}/messages${queryString(params)}`),
        refreshProblemCount(),
      ]);
      return page;
    }, { quiet });
    return;
  }

  if (tab === "connections") {
    await load(key, async () => {
      const qs = activeScope() === "instance" && f.project ? queryString({ project: f.project }) : "";
      const [conns] = await Promise.all([
        api(`${base}/connections${qs}`),
        refreshProblemCount(),
      ]);
      return conns;
    }, { quiet });
    return;
  }

  if (tab === "domains") {
    await load(key, async () => {
      const qs = queryString(apiFilterParams(f));
      const [doms] = await Promise.all([
        api(`${base}/domains${qs}`),
        refreshProblemCount(),
      ]);
      return doms;
    }, { quiet });
    return;
  }

  if (tab === "suppressions") {
    await load(key, async () => {
      const params = { page: f.page, limit: 50 };
      if (f.q) params.query = f.q;
      if (f.reason) params.reason = f.reason;
      if (activeScope() === "instance" && f.project) params.project = f.project;
      const supPath = activeScope() === "project" ? `${projectBase()}/suppressions` : "/suppressions";
      const [res, globalRes] = await Promise.all([
        api(`${supPath}${queryString(params)}`),
        activeScope() === "project" ? api("/suppressions?limit=1") : Promise.resolve(null),
        refreshProblemCount(),
      ]);
      return { ...res, globalTotal: globalRes?.total ?? null };
    }, { quiet });
    return;
  }

  if (tab === "problems") {
    await load(key, async () => {
      const qs = activeScope() === "instance" && f.project ? queryString({ project: f.project }) : "";
      const res = await api(`${base}/problems${qs}`);
      if (activeScope() === "project") state.counts.emailProblems = res.count || 0;
      else state.emailProblemsCount = res.count || 0;
      return res;
    }, { quiet });
  }
}

// --- Shared chrome: header, sub-tabs, common filter bar ----------------------

function renderHeaderAndTabs(canvas, f) {
  const tab = activeTab();
  const isProj = activeScope() === "project";
  const p = currentProject();
  const probCount = isProj ? (state.counts.emailProblems || 0) : (state.emailProblemsCount || 0);

  const scopeAction = isProj
    ? el("a", { class: "btn btn-sm btn-ghost", href: ihref("email", tab === "overview" ? null : tab, buildFilterQuery(f, { tab, includeTabExtras: false })) }, icon("arrow"), "All projects")
    : state.projectId && p
      ? el("a", { class: "btn btn-sm btn-ghost", href: href("email", tab === "overview" ? null : tab, state.projectId, buildFilterQuery({ ...f, project: "" }, { tab, includeTabExtras: false })) }, icon("arrow"), `${p.name} only`)
      : null;

  const title = isProj ? "Email" : "Email";
  const sub = isProj
    ? el("p", { class: "page-sub" }, "Delivery, bounces, complaints and latency for ", el("span", { class: "mono" }, p?.name || state.projectId), ".")
    : el("p", { class: "page-sub" }, "Delivery across every project on this instance: volume, latency, connections, domains, suppressions and problems.");

  canvas.appendChild(pageHeader("MAIL", title, sub, scopeAction, { eyebrow: isProj ? p?.name : "All projects" }));

  const tabBar = el(
    "div",
    { class: "tabs", role: "tablist", "aria-label": "Email dashboard views" },
    TABS.map(([id, label]) =>
      el(
        "a",
        {
          class: "tab",
          role: "tab",
          href: emailHash(id, {}, { keepTabExtras: false }),
          "aria-selected": tab === id ? "true" : "false",
          onClick: (e) => {
            e.preventDefault();
            local.cursorStack = [];
            local.cursor = null;
            navigate(emailHash(id, {}, { keepTabExtras: false }));
          },
        },
        label,
        id === "problems" && probCount > 0 ? el("span", { class: "tab-badge is-fail" }, fmtNum(probCount)) : null,
      ),
    ),
  );
  canvas.appendChild(row("VIEW", tabBar, { node: "idle" }));
}

function renderFilterBar(canvas, f, { showPeriod = true, showBreakdownFilters = true } = {}) {
  const isProj = activeScope() === "project";
  const ov = state.data[`email_${activeScope()}_overview`]?.overview;

  // Gather option lists from metadata + overview breakdowns + active value.
  const connOpts = [["", "All connections"]];
  const seenConn = new Set();
  for (const c of local.connectionsMeta) {
    if (!seenConn.has(c.id)) { seenConn.add(c.id); connOpts.push([c.id, c.label ? `${c.label} (${c.id})` : c.id]); }
  }
  for (const r of ov?.breakdowns?.by_connection || []) {
    if (!seenConn.has(r.key)) { seenConn.add(r.key); connOpts.push([r.key, r.key]); }
  }
  if (f.connection && !seenConn.has(f.connection)) connOpts.push([f.connection, f.connection]);

  const catOpts = [["", "All categories"]];
  const seenCat = new Set();
  for (const c of local.categoriesMeta) {
    if (!seenCat.has(c.id)) { seenCat.add(c.id); catOpts.push([c.id, (c.label || c.name) ? `${c.label || c.name} (${c.id})` : c.id]); }
  }
  for (const r of ov?.breakdowns?.by_category || []) {
    if (!seenCat.has(r.key)) { seenCat.add(r.key); catOpts.push([r.key, r.key]); }
  }
  if (f.category && !seenCat.has(f.category)) catOpts.push([f.category, f.category]);

  const campOpts = [["", "All campaigns"]];
  const seenCamp = new Set();
  const showProject = activeScope() === "instance";
  for (const c of local.campaignsMeta) {
    if (!seenCamp.has(c.id)) { seenCamp.add(c.id); campOpts.push([c.id, campaignOptionLabel(c, showProject)]); }
  }
  for (const r of ov?.breakdowns?.by_campaign || []) {
    if (!seenCamp.has(r.key)) { seenCamp.add(r.key); campOpts.push([r.key, campaignOptionLabel(r, showProject)]); }
  }
  if (f.campaign && !seenCamp.has(f.campaign)) campOpts.push([f.campaign, safeLabel(f.campaign)]);

  const projOpts = [["", "All projects"], ...(state.projects || []).map((p) => [p.id, `${p.name} (${p.id})`])];
  if (f.project && !projOpts.some(([id]) => id === f.project)) projOpts.push([f.project, f.project]);

  const typeOpts = [["", "All types"], ...CATEGORY_TYPES.map((t) => [t, t])];

  const hasActiveFilter = Boolean(
    (showPeriod && f.period !== "7d") ||
    (!isProj && f.project) ||
    (showBreakdownFilters && (f.category || f.type || f.connection || f.campaign)),
  );

  const controls = [];
  if (showPeriod) {
    const periodRow = el(
      "div",
      { class: "email-period-row" },
      segmented({
        label: "Period",
        value: f.period,
        options: PERIODS,
        small: true,
        onChange: (val) => {
          if (val === "custom") {
            const today = new Date().toISOString().slice(0, 10);
            const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
            syncUrlAndReload({ period: "custom", from: f.from || weekAgo, to: f.to || today }, { replace: true });
          } else {
            syncUrlAndReload({ period: val, from: "", to: "" }, { replace: true });
          }
        },
      }),
      f.period === "custom"
        ? el(
            "div",
            { class: "email-date-range" },
            el("input", {
              type: "date",
              "aria-label": "From date",
              value: f.from,
              onChange: (e) => syncUrlAndReload({ period: "custom", from: e.target.value }, { replace: true }),
            }),
            el("span", { class: "muted small" }, "to"),
            el("input", {
              type: "date",
              "aria-label": "To date",
              value: f.to,
              onChange: (e) => syncUrlAndReload({ period: "custom", to: e.target.value }, { replace: true }),
            }),
          )
        : null,
      hasActiveFilter
        ? el("button", {
            type: "button",
            class: "btn btn-ghost btn-sm",
            onClick: () => syncUrlAndReload({ period: "7d", from: "", to: "", project: "", category: "", type: "", connection: "", campaign: "", state: "", q: "", reason: "", page: 1 }, { replace: true }),
          }, "Clear filters")
        : null,
    );
    controls.push(periodRow);
  }

  const selects = [];
  if (!isProj) {
    selects.push(fieldWrap("ef-project", "Project", el("select", {
      id: "ef-project",
      onChange: (e) => syncUrlAndReload({ project: e.target.value, category: "", campaign: "" }, { replace: true }),
    }, projOpts.map(([v, t]) => el("option", { value: v, selected: f.project === v }, t)))));
  }
  if (showBreakdownFilters) {
    selects.push(
      fieldWrap("ef-conn", "Connection", el("select", {
        id: "ef-conn",
        onChange: (e) => syncUrlAndReload({ connection: e.target.value }, { replace: true }),
      }, connOpts.map(([v, t]) => el("option", { value: v, selected: f.connection === v }, t)))),
      fieldWrap("ef-cat", "Category", el("select", {
        id: "ef-cat",
        onChange: (e) => syncUrlAndReload({ category: e.target.value }, { replace: true }),
      }, catOpts.map(([v, t]) => el("option", { value: v, selected: f.category === v }, t)))),
      fieldWrap("ef-type", "Category type", el("select", {
        id: "ef-type",
        onChange: (e) => syncUrlAndReload({ type: e.target.value }, { replace: true }),
      }, typeOpts.map(([v, t]) => el("option", { value: v, selected: f.type === v }, t)))),
      fieldWrap("ef-camp", "Campaign", el("select", {
        id: "ef-camp",
        onChange: (e) => syncUrlAndReload({ campaign: e.target.value }, { replace: true }),
      }, campOpts.map(([v, t]) => el("option", { value: v, selected: f.campaign === v }, t)))),
    );
  }

  if (selects.length) {
    controls.push(el("div", { class: "email-filter-grid" }, selects));
  }

  if (controls.length) {
    canvas.appendChild(row("FILT", el("div", { class: "stack-sm" }, controls), { node: hasActiveFilter ? "live" : "idle" }));
  }
}

// --- 21.2 Overview -----------------------------------------------------------

function safeLabel(v) {
  if (v === null || v === undefined || v === "" || v === "null") return "Other";
  return String(v);
}

function campaignOptionLabel(r, showProject) {
  const name = safeLabel(r.label || r.subject || r.key || r.id).slice(0, 42);
  const proj = r.project_name || r.project_id;
  return showProject && proj ? `${name} (${proj})` : name;
}

function breakdownTable(title, rows, { emptyText = "No messages in this window.", formatKey, onSelect } = {}) {
  const max = Math.max(1, ...(rows || []).map((r) => r.handed || 0));
  return el(
    "div",
    { class: "pane stack-sm" },
    sectionHead(title, el("span", { class: "section-meta" }, `${fmtNum((rows || []).length)}`)),
    !rows || !rows.length
      ? el("p", { class: "prose-note" }, emptyText)
      : dataTable(
          [
            ["Name", false, (r) => (formatKey ? formatKey(r) : el("span", { class: "cell-primary mono" }, safeLabel(r.key)))],
            ["Handed", true, (r) => el("div", { class: "num-bar" }, el("span", { class: "num-bar-track", "aria-hidden": "true" }, el("span", { class: "num-bar-fill", style: `width:${Math.round(((r.handed || 0) / max) * 100)}%` })), fmtNum(r.handed))],
            ["Delivered", true, (r) => el("span", { class: "cell-mono" }, `${fmtNum(r.delivered)} (${r.handed > 0 ? Math.round((r.delivered / r.handed) * 100) : 0}%)`)],
            ["Bnc / fail", true, (r) => el("span", { class: (r.bounced + r.failed + r.complained) > 0 ? "cell-mono is-fail-text" : "cell-mono muted" }, `${fmtNum(r.bounced + r.complained)} / ${fmtNum(r.failed)}`)],
          ],
          rows.slice(0, 10),
          {
            caption: title,
            onRowClick: onSelect ? (r) => onSelect(r.key) : undefined,
          },
        ),
  );
}

function renderLatencyTable(latencyRows) {
  if (!latencyRows || !latencyRows.length) {
    return el("p", { class: "prose-note" }, "No latency samples recorded in this period yet.");
  }
  // Group by connection_id, and surface confirmations (immediate_to_handed) on their own line (21.2).
  const byConn = new Map();
  const immediateRows = [];
  for (const r of latencyRows) {
    if (r.kind === "immediate_to_handed") {
      immediateRows.push(r);
      continue;
    }
    let entry = byConn.get(r.connection_id);
    if (!entry) {
      entry = { connection_id: r.connection_id, created_to_handed: null, handed_to_delivered: null };
      byConn.set(r.connection_id, entry);
    }
    entry[r.kind] = r;
  }

  const rows = [];
  for (const r of immediateRows) {
    rows.push({
      id: `imm:${r.connection_id}`,
      label: el("div", {}, el("span", { class: "cell-primary" }, "Confirmations (immediate)"), el("span", { class: "chip is-signal" }, r.connection_id)),
      handedP50: fmtMs(r.p50),
      handedP95: fmtMs(r.p95),
      delivP50: "—",
      delivP95: "—",
      samples: r.samples,
    });
  }
  for (const entry of byConn.values()) {
    rows.push({
      id: entry.connection_id,
      label: el("span", { class: "cell-primary mono" }, entry.connection_id),
      handedP50: fmtMs(entry.created_to_handed?.p50),
      handedP95: fmtMs(entry.created_to_handed?.p95),
      delivP50: fmtMs(entry.handed_to_delivered?.p50),
      delivP95: fmtMs(entry.handed_to_delivered?.p95),
      samples: (entry.created_to_handed?.samples || 0) + (entry.handed_to_delivered?.samples || 0),
    });
  }

  return dataTable(
    [
      ["Connection / lane", false, (r) => r.label],
      ["Created → handed p50", true, (r) => r.handedP50],
      ["Created → handed p95", true, (r) => r.handedP95],
      ["Handed → delivered p50", true, (r) => r.delivP50],
      ["Handed → delivered p95", true, (r) => r.delivP95],
      ["Samples", true, (r) => fmtNum(r.samples)],
    ],
    rows,
    { caption: "Delivery latency percentiles" },
  );
}

function renderLiveStripTable(events) {
  if (!events || !events.length) {
    return el("div", { class: "waiting" }, el("span", { class: "boot-node", "aria-hidden": "true" }), el("span", {}, "No delivery events yet. New events appear here every 15 seconds while this tab is open."));
  }
  const cols = [
    ["Time", false, (e) => el("span", { class: "cell-mono" }, fmtWhen(e.created_at))],
    ["Event", false, (e) => el("div", {}, tag(e.type, eventTone(e.type)), e.bounce_kind ? el("span", { class: "chip" }, e.bounce_kind) : null)],
    ...(activeScope() === "instance" ? [["Project", false, (e) => el("span", { class: "cell-mono" }, e.project_id || "—")]] : []),
    ["Connection", false, (e) => el("span", { class: "cell-mono" }, e.connection_id || "—")],
    ["Message", false, (e) => el("span", { class: "cell-mono" }, e.message_id ? String(e.message_id).slice(0, 18) : "—")],
    ["Detail", false, (e) => el("span", { class: "cell-secondary" }, e.detail ? String(e.detail).slice(0, 64) : "—")],
  ];
  return dataTable(cols, events, {
    caption: "Live delivery events",
    onRowClick: (e, tr) => {
      if (!e.message_id) return;
      clearActiveRows();
      tr.classList.add("is-active");
      openMessageDrawer(e.message_id, tr);
    },
  });
}

function renderOverviewTab(canvas, f) {
  renderFilterBar(canvas, f, { showPeriod: true, showBreakdownFilters: true });
  const key = `email_${activeScope()}_overview`;
  const d = state.data[key];
  if (!d) { canvas.appendChild(skeletonRows(4, { figures: true })); return; }
  if (d.error) { canvas.appendChild(errorRow("Email overview did not load.", d.error, () => loadActiveTab())); return; }

  const ov = d.overview;
  const cur = ov.current;
  const prev = ov.previous;
  const inFlightTotal = (cur.in_flight?.pending || 0) + (cur.in_flight?.sending || 0) + (cur.in_flight?.queued || 0);

  // 1. Headline figures (primary + secondary)
  const primaryFigs = el(
    "div",
    { class: "figures" },
    figure({ value: fmtNum(cur.handed), label: "Handed", note: fmtDeltaCount(cur.handed, prev.handed) }),
    figure({
      value: fmtNum(cur.delivered),
      label: `Delivered · ${fmtPct1(cur.delivery_rate)}`,
      tone: "ok",
      note: fmtDeltaRate(cur.delivery_rate, prev.delivery_rate),
      noteTone: cur.delivery_rate >= prev.delivery_rate ? "ok" : "",
    }),
    figure({
      value: fmtNum(cur.bounced),
      label: `Bounced · ${fmtPct1(cur.bounce_rate)}`,
      tone: cur.bounced > 0 ? "fail" : "",
      note: `${fmtNum(cur.bounced_hard)} hard · ${fmtNum(cur.bounced_soft)} soft`,
    }),
    figure({
      value: fmtNum(cur.complaints),
      label: `Complaints · ${fmtPct1(cur.complaint_rate)}`,
      tone: cur.complaints > 0 ? "fail" : "",
      note: fmtDeltaCount(cur.complaints, prev.complaints),
    }),
  );

  const secondaryFigs = el(
    "div",
    { class: "figures is-secondary" },
    figure({ value: fmtNum(cur.failed), label: "Failed", tone: cur.failed > 0 ? "fail" : "", note: fmtDeltaCount(cur.failed, prev.failed) }),
    figure({ value: fmtNum(cur.unknown), label: "May have arrived", tone: cur.unknown > 0 ? "wait" : "", note: fmtDeltaCount(cur.unknown, prev.unknown) }),
    figure({
      value: fmtNum(inFlightTotal),
      label: "In flight",
      tone: inFlightTotal > 0 ? "wait" : "",
      note: `${fmtNum(cur.in_flight?.pending)} pend · ${fmtNum(cur.in_flight?.sending)} send · ${fmtNum(cur.in_flight?.queued)} q`,
    }),
    figure({ value: fmtNum(cur.suppressions_added), label: "Suppressions added", note: fmtDeltaCount(cur.suppressions_added, prev.suppressions_added) }),
  );

  for (const vEl of primaryFigs.querySelectorAll(".figure-value")) {
    const n = Number(vEl.textContent.replace(/,/g, ""));
    if (Number.isFinite(n)) animateNumber(vEl, n, { animate: !local.revealed });
  }
  local.revealed = true;

  canvas.appendChild(row("KPI", el("div", {}, primaryFigs, secondaryFigs), { flush: true, node: "live" }));

  // 2. Volume over time chart
  const legendEl = el("div", { class: "legend" });
  const readoutEl = el("div", { class: "chart-readout", "aria-live": "polite" });
  const chartBox = el("div", { class: "chart" });
  canvas.appendChild(
    row(
      ov.granularity === "hour" ? "HOUR" : "DAY",
      el(
        "div",
        { class: "stack-sm" },
        sectionHead("Volume over time", legendEl),
        chartBox,
        readoutEl,
      ),
      { node: "live" },
    ),
  );
  requestAnimationFrame(() => {
    renderEmailVolumeChart(chartBox, ov.series, {
      granularity: ov.granularity,
      campaigns: local.campaignsMeta,
      legendEl,
      readoutEl,
    });
  });

  // 3. Speed (latency)
  canvas.appendChild(
    row(
      "SPEED",
      el(
        "div",
        { class: "stack-sm" },
        sectionHead("Delivery speed", el("span", { class: "section-meta" }, "p50 / p95 · confirmations highlighted")),
        renderLatencyTable(ov.latency),
      ),
    ),
  );

  // 4. Breakdowns (by connection, category, type, project, campaign, recipient domain)
  const br = ov.breakdowns || {};
  canvas.appendChild(
    row(
      "CONN",
      el(
        "div",
        { class: "split" },
        breakdownTable("By connection", br.by_connection, {
          onSelect: (k) => syncUrlAndReload({ connection: f.connection === k ? "" : k }, { replace: true }),
        }),
        breakdownTable("By category", br.by_category, {
          onSelect: (k) => syncUrlAndReload({ category: f.category === k ? "" : k }, { replace: true }),
        }),
      ),
      { flush: true },
    ),
  );

  canvas.appendChild(
    row(
      "TYPE",
      el(
        "div",
        { class: "split" },
        breakdownTable("By category type", br.by_type, {
          formatKey: (r) => typeBadge(r.key),
          onSelect: (k) => syncUrlAndReload({ type: f.type === k ? "" : k }, { replace: true }),
        }),
        activeScope() === "instance"
          ? breakdownTable("By project", br.by_project, {
              onSelect: (k) => syncUrlAndReload({ project: f.project === k ? "" : k }, { replace: true }),
            })
          : breakdownTable("By campaign", br.by_campaign, {
              formatKey: (r) => el("span", { class: "cell-primary" }, campaignOptionLabel(r, false)),
              onSelect: (k) => syncUrlAndReload({ campaign: f.campaign === k ? "" : k }, { replace: true }),
            }),
      ),
      { flush: true },
    ),
  );

  if (activeScope() === "instance") {
    canvas.appendChild(
      row(
        "DOM",
        el(
          "div",
          { class: "split" },
          breakdownTable("By recipient domain", br.by_domain),
          breakdownTable("By campaign", br.by_campaign, {
            formatKey: (r) => el("span", { class: "cell-primary" }, campaignOptionLabel(r, true)),
            onSelect: (k) => syncUrlAndReload({ campaign: f.campaign === k ? "" : k }, { replace: true }),
          }),
        ),
        { flush: true },
      ),
    );
  } else {
    canvas.appendChild(
      row(
        "DOM",
        el(
          "div",
          { class: "stack-sm" },
          sectionHead("By recipient domain", el("span", { class: "section-meta" }, `${fmtNum((br.by_domain || []).length)}`)),
          !(br.by_domain || []).length
            ? el("p", { class: "prose-note" }, "No recipient domains recorded in this period.")
            : dataTable(
                [
                  ["Domain", false, (r) => el("span", { class: "cell-primary mono" }, r.key)],
                  ["Handed", true, (r) => fmtNum(r.handed)],
                  ["Delivered", true, (r) => `${fmtNum(r.delivered)} (${r.handed > 0 ? Math.round((r.delivered / r.handed) * 100) : 0}%)`],
                  ["Bnc / fail", true, (r) => `${fmtNum(r.bounced + r.complained)} / ${fmtNum(r.failed)}`],
                ],
                br.by_domain.slice(0, 10),
                { caption: "Recipient domains" },
              ),
        ),
      ),
    );
  }

  // 5. Live strip
  canvas.appendChild(
    row(
      "LIVE",
      el(
        "div",
        { class: "stack-sm" },
        sectionHead("Live delivery events", el("span", { class: "section-meta", id: "email-live-stamp" }, "refreshes every 15 s")),
        el("div", { id: "email-live-slot" }, renderLiveStripTable(local.liveEvents)),
      ),
      { node: "live" },
    ),
  );
}

// --- 21.3 Messages log + 21.4 Message detail drawer --------------------------

async function openMessageDrawer(messageId, triggerEl) {
  const body = el("div", { class: "stack" }, skeletonRows(2));
  openDrawer(`Message ${String(messageId).slice(0, 16)}`, body, {
    trigger: triggerEl,
    eyebrow: "Message detail",
    onClose: clearActiveRows,
  });

  try {
    const res = await api(`${emailApiBase()}/messages/${encodeURIComponent(messageId)}`);
    const m = res.message;
    const events = res.events || [];
    const connMeta = local.connectionsMeta.find((c) => c.id === m.connection_id);

    const parts = [];

    // Envelope
    parts.push(
      el(
        "section",
        { class: "drawer-section" },
        el("h3", { class: "caption" }, "Envelope"),
        kvList([
          ["Status", tag(msgStatusLabel(m.status), msgStatusTone(m.status))],
          ["To", el("span", { class: "kv-val mono" }, m.to_address || "—")],
          ["Subject", m.subject || "—"],
          ["Project", el("span", { class: "kv-val mono" }, m.project_id)],
          ["Category", el("span", { class: "kv-val mono" }, m.category_id || "—")],
          ["Sender", el("span", { class: "kv-val mono" }, m.sender_id || "—")],
          ["Connection", el("span", { class: "kv-val mono" }, m.connection_id || "—")],
          m.campaign_id ? ["Campaign", el("a", { class: "kv-val mono", href: href("campaigns", m.campaign_id, m.project_id) }, m.campaign_id)] : null,
          ["Attempts", el("span", { class: "kv-val mono" }, String(m.attempts ?? 0))],
          ["Message id", el("span", { class: "kv-val mono" }, m.id)],
          m.remote_id ? ["Remote id", el("span", { class: "kv-val mono" }, m.remote_id)] : null,
          m.idempotency_key ? ["Idempotency key", el("span", { class: "kv-val mono" }, m.idempotency_key)] : null,
          m.error ? ["Error", el("span", { class: "kv-val mono is-fail-text" }, m.error)] : null,
        ]),
      ),
    );

    // Timeline (21.4)
    const steps = [];
    steps.push({ at: m.created_at, label: "created", tone: "muted", detail: `Queued for ${m.connection_id || "default"}` });
    if (m.handed_at) steps.push({ at: m.handed_at, label: "handed", tone: "wait", detail: m.remote_id ? `Remote id ${m.remote_id}` : "Accepted by connection" });
    if (m.delivered_at) steps.push({ at: m.delivered_at, label: "delivered", tone: "ok", detail: "Delivery confirmed" });
    for (const ev of events) {
      steps.push({
        at: ev.created_at,
        label: ev.bounce_kind ? `${ev.type} (${ev.bounce_kind})` : ev.type,
        tone: eventTone(ev.type),
        detail: [ev.event_id ? `event ${ev.event_id}` : "", ev.detail || ""].filter(Boolean).join(" · "),
      });
    }
    if (m.status === "failed" && m.error) {
      steps.push({ at: m.updated_at, label: "failed", tone: "fail", detail: m.error });
    }
    if (m.status === "unknown") {
      steps.push({ at: m.updated_at, label: "May have arrived", tone: "wait", detail: m.error || "The mail service gave no clear answer. It may have arrived; check before resending." });
    }
    steps.sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));

    parts.push(
      el(
        "section",
        { class: "drawer-section" },
        el("h3", { class: "caption" }, `Timeline (${steps.length})`),
        el(
          "ol",
          { class: "timeline" },
          steps.map((s) =>
            el(
              "li",
              { class: `timeline-item is-${s.tone}` },
              el("div", { class: "timeline-head" }, tag(s.label, s.tone), el("span", { class: "cell-mono" }, fmtDateTime(s.at))),
              s.detail ? el("p", { class: "timeline-detail mono" }, s.detail) : null,
            ),
          ),
        ),
      ),
    );

    // Preview (21.4)
    const previewParts = [];
    if (res.body) {
      if (res.body.html) {
        previewParts.push(emailPreviewFrame("Email HTML preview", res.body.html, "preview-frame is-short"));
      }
      if (res.body.text) {
        previewParts.push(el("details", { class: "plain-details" }, el("summary", { class: "caption" }, "Plain text"), el("pre", { class: "code" }, res.body.text)));
      }
    } else {
      previewParts.push(
        el("p", { class: "prose-note" }, res.body_note || "Bydel does not keep email bodies for this connection."),
        m.category_id
          ? el("div", { class: "btn-group" }, el("a", { class: "btn btn-sm", href: href("templates", m.category_id, m.project_id), onClick: () => closeDrawer({ restoreFocus: false }) }, "Render again from the template"))
          : null,
      );
    }
    parts.push(el("section", { class: "drawer-section" }, el("h3", { class: "caption" }, "Preview"), ...previewParts));

    // Actions (21.4)
    const resendHistory = Array.isArray(res.resends) ? res.resends : [];
    const resendCount = Number(res.resend_count || resendHistory.length || 0);
    const lastResentAt = res.last_resent_at || null;
    if (resendCount > 0) {
      parts.push(
        el(
          "section",
          { class: "drawer-section" },
          el("p", { class: "prose-note" }, `Sent again ${resendCount === 1 ? "once" : `${resendCount} times`}${lastResentAt ? ` (last at ${fmtDateTime(lastResentAt)})` : ""}.`),
        ),
      );
    }
    const actionOut = el("p", { class: "result-line", "aria-live": "polite" });
    let nextResendNumber = resendCount + 1;
    let resendBusy = false;
    const doResend = async (confirm = false) => {
      if (resendBusy) return;
      resendBusy = true;
      actionOut.textContent = "Resending…";
      try {
        const r = await api(`${emailApiBase()}/messages/${encodeURIComponent(m.id)}/resend`, {
          method: "POST",
          body: { confirm, resend_number: nextResendNumber },
        });
        if (typeof r.resend_count === "number") nextResendNumber = r.resend_count + 1;
        toast(r.queued ? "Message re-queued for next batch." : r.duplicate ? "Already sent again." : "Message resent.", "success");
        actionOut.textContent = r.queued
          ? "Re-queued for delivery."
          : r.duplicate
            ? "Already sent again (no duplicate sent)."
            : `Sent again${r.last_resent_at ? ` at ${fmtDateTime(r.last_resent_at)}` : ""}${r.message_id ? ` (${r.message_id})` : ""}.`;
        await loadActiveTab({ quiet: true });
      } catch (ex) {
        if (ex.code === "campaign_unknown_warning") {
          actionOut.textContent = "";
          openModal({
            title: "Resend mail that may have arrived?",
            body: el("p", { class: "prose-note" }, ex.data?.warning || "This person may already have this mail. Sending it again can give them two."),
            actions: [
              { label: "Cancel", onClick: (close) => close() },
              { label: "Resend anyway", kind: "danger", onClick: (close) => { close(); doResend(true); } },
            ],
          });
          return;
        }
        actionOut.textContent = ex.data?.warning || errText(ex, "Resend failed");
      } finally {
        resendBusy = false;
      }
    };

    const actionBtns = [];
    if (m.status === "failed" || m.status === "unknown") {
      actionBtns.push(el("button", { type: "button", class: "btn btn-sm btn-primary", onClick: () => doResend(false) }, "Resend"));
    }
    if (m.to_address) {
      actionBtns.push(confirmButton({
        label: "Suppress address",
        prompt: `Suppress ${m.to_address} across all projects?`,
        confirmLabel: "Suppress",
        small: true,
        onConfirm: async () => {
          try {
            await api("/suppressions", { method: "POST", body: { email: m.to_address, reason: "manual", project_id: m.project_id } });
            toast(`${m.to_address} added to suppressions.`, "success");
          } catch (ex) {
            toast(errText(ex, "Could not suppress address"), "error");
          }
        },
      }));
    }
    if (connMeta?.adapter === "unsent" && m.remote_id) {
      const baseUrl = String(connMeta.settings?.base_url || "").replace(/\/+$/, "");
      if (baseUrl) {
        actionBtns.push(el("a", { class: "btn btn-sm", href: `${baseUrl}/emails/${encodeURIComponent(m.remote_id)}`, target: "_blank", rel: "noopener noreferrer" }, "Open in Unsent"));
      }
    }
    actionBtns.push(el("button", { type: "button", class: "btn btn-sm btn-ghost", onClick: () => copyText(JSON.stringify({ message: m, events, body: res.body }, null, 2), toast) }, "Copy as JSON"));

    parts.push(el("section", { class: "drawer-section" }, el("h3", { class: "caption" }, "Actions"), el("div", { class: "btn-group" }, actionBtns), actionOut));

    body.replaceChildren(...parts);
  } catch (ex) {
    body.replaceChildren(el("div", { class: "alert is-error", role: "alert" }, el("p", { class: "alert-title" }, errText(ex, "Could not load message detail"))));
  }
}

const debouncedMsgSearch = debounce((val) => syncUrlAndReload({ q: val }, { replace: true }), 280);

function renderMessagesTab(canvas, f) {
  renderFilterBar(canvas, f, { showPeriod: true, showBreakdownFilters: true });

  const csvParams = { ...apiFilterParams(f) };
  if (f.state) csvParams.state = f.state;
  if (f.q) csvParams.q = f.q;
  const csvUrl = `${API_BASE}${emailApiBase()}/messages.csv${queryString(csvParams)}`;

  const searchInput = el("input", {
    id: "email-msg-search",
    type: "search",
    value: f.q,
    placeholder: "Recipient, subject, message id, remote id, idempotency key…",
    onInput: (e) => debouncedMsgSearch(e.target.value.trim()),
  });

  canvas.appendChild(
    row(
      "FIND",
      el(
        "div",
        { class: "email-search-bar" },
        fieldWrap("email-msg-search", "Search messages", searchInput),
        fieldWrap("email-msg-state", "State", el("select", {
          id: "email-msg-state",
          onChange: (e) => syncUrlAndReload({ state: e.target.value }, { replace: true }),
        }, MSG_STATES.map(([v, t]) => el("option", { value: v, selected: f.state === v }, t)))),
        el("div", { class: "email-bar-action" }, el("a", { class: "btn btn-sm", href: csvUrl, download: "bydel-messages.csv" }, icon("download"), "Export CSV")),
      ),
    ),
  );

  const key = `email_${activeScope()}_messages`;
  const d = state.data[key];
  if (!d) { canvas.appendChild(skeletonRows(3)); return; }
  if (d.error) { canvas.appendChild(errorRow("Messages did not load.", d.error, () => loadActiveTab())); return; }

  const rows = d.rows || [];
  if (!rows.length) {
    canvas.appendChild(row("0", emptyState({
      title: "No messages match these filters",
      body: "Widen the period, clear a filter, or wait for the next send.",
    })));
    return;
  }

  const cols = [
    ["Time", false, (m) => el("span", { class: "cell-mono" }, fmtWhen(m.created_at))],
    ...(activeScope() === "instance" ? [["Project", false, (m) => el("span", { class: "cell-mono" }, m.project_id)]] : []),
    ["Category", false, (m) => el("span", { class: "cell-mono" }, m.category_id || "—")],
    ["Recipient", false, (m) => el("div", { class: "cell-primary mono" }, m.to_address || "—")],
    ["Subject", false, (m) => el("div", { class: "cell-primary" }, m.subject || "—")],
    ["Connection", false, (m) => el("span", { class: "cell-mono" }, m.connection_id || "—")],
    ["State", false, (m) => tag(msgStatusLabel(m.status), msgStatusTone(m.status))],
    ["Att.", true, (m) => fmtNum(m.attempts)],
    ["Last event", true, (m) => fmtWhen(m.last_event_at || m.delivered_at || m.handed_at)],
  ];

  const pager = el(
    "div",
    { class: "pager" },
    el("span", {}, `Showing ${fmtNum(rows.length)} ${rows.length === 1 ? "message" : "messages"} · page ${local.cursorStack.length + 1}`),
    el(
      "div",
      { class: "btn-group" },
      el("button", {
        type: "button",
        class: "btn btn-sm",
        disabled: local.cursorStack.length === 0,
        onClick: () => {
          local.cursor = local.cursorStack.pop() || null;
          loadActiveTab();
        },
      }, "Previous"),
      el("button", {
        type: "button",
        class: "btn btn-sm",
        disabled: !d.next_cursor,
        onClick: () => {
          local.cursorStack.push(local.cursor);
          local.cursor = d.next_cursor;
          loadActiveTab();
        },
      }, "Next"),
    ),
  );

  canvas.appendChild(
    row(
      `${rows.length}`,
      el("div", {}, dataTable(cols, rows, {
        caption: "Email messages",
        onRowClick: (m, tr) => {
          clearActiveRows();
          tr.classList.add("is-active");
          openMessageDrawer(m.id, tr);
        },
      }), pager),
      { node: "live" },
    ),
  );
}

// --- 21.5 Connections health -------------------------------------------------

function renderConnectionsTab(canvas, f) {
  if (activeScope() === "instance") {
    renderFilterBar(canvas, f, { showPeriod: false, showBreakdownFilters: false });
  }
  const key = `email_${activeScope()}_connections`;
  const d = state.data[key];
  if (!d) { canvas.appendChild(skeletonRows(2)); return; }
  if (d.error) { canvas.appendChild(errorRow("Connection health did not load.", d.error, () => loadActiveTab())); return; }

  const rows = d.rows || [];
  if (!rows.length) {
    canvas.appendChild(row("0", emptyState({
      title: "No delivery connections configured",
      body: "Add a connection so Bydel can send mail and track its health here.",
      action: el("a", { class: "btn btn-sm", href: ihref("connections") }, "Open connections"),
    })));
    return;
  }

  const cards = rows.map((c) => {
    const total1h = (c.ok_last_hour || 0) + (c.fail_last_hour || 0);
    const successRate = total1h > 0 ? `${((1 - (c.failure_rate_last_hour || 0)) * 100).toFixed(1)}%` : "—";
    const capNote = c.daily_cap ? `${fmtNum(c.today_count)} / ${fmtNum(c.daily_cap)} today` : `${fmtNum(c.today_count)} today (no cap)`;
    return el(
      "article",
      { class: `panel conn-card is-${connStateTone(c.state)}` },
      el(
        "div",
        { class: "conn-card-head" },
        el("div", {}, el("div", { class: "cell-primary" }, c.label || c.id, c.is_default ? el("span", { class: "chip is-signal" }, "default") : null), el("div", { class: "cell-secondary mono" }, `${c.adapter} · ${c.id}`)),
        tag(c.state, connStateTone(c.state)),
      ),
      kvList([
        ["1h success rate", total1h > 0 ? `${successRate} (${fmtNum(c.ok_last_hour)} ok / ${fmtNum(c.fail_last_hour)} fail)` : "no sends in last hour"],
        ["Last success", fmtDateTime(c.last_success_at)],
        ["Last webhook", fmtDateTime(c.last_webhook_at)],
        c.queue_depth !== null && c.queue_depth !== undefined ? ["Queue depth", el("span", { class: "kv-val mono" }, fmtNum(c.queue_depth))] : null,
        c.last_error ? ["Last error", el("span", { class: "kv-val mono is-fail-text" }, String(c.last_error).slice(0, 80))] : null,
      ], "kv-tight"),
      el(
        "div",
        { class: "stack-sm" },
        sectionHead("Today", el("span", { class: "section-meta" }, capNote)),
        c.daily_cap ? meterTicks(c.today_count || 0, c.daily_cap) : null,
      ),
      c.missing_data?.length
        ? el("div", { class: "alert is-warn", role: "note" }, el("div", {}, el("p", { class: "alert-title" }, "Adapter limitation"), el("p", { class: "prose-note" }, c.missing_data.join(" · "))))
        : null,
      el(
        "div",
        { class: "btn-group" },
        el("a", { class: "btn btn-sm", href: emailHash("messages", { connection: c.id }) }, "Messages"),
        el("a", { class: "btn btn-sm btn-ghost", href: emailHash("overview", { connection: c.id }) }, "Overview"),
        el("a", { class: "btn btn-sm btn-ghost", href: ihref("connections") }, "Settings"),
      ),
    );
  });

  canvas.appendChild(row(`${rows.length}`, el("div", { class: "conn-health-grid" }, cards), { node: rows.some((r) => r.state === "failing") ? "error" : "live" }));
}

// --- 21.6 Domains ------------------------------------------------------------

function renderDomainsTab(canvas, f) {
  renderFilterBar(canvas, f, { showPeriod: true, showBreakdownFilters: true });
  const key = `email_${activeScope()}_domains`;
  const d = state.data[key];
  if (!d) { canvas.appendChild(skeletonRows(2)); return; }
  if (d.error) { canvas.appendChild(errorRow("Domain stats did not load.", d.error, () => loadActiveTab())); return; }

  const recv = d.recipient_domains || [];
  const send = d.sending_domains || [];
  const maxRecv = Math.max(1, ...recv.map((r) => r.total || 0));

  canvas.appendChild(
    row(
      "RECV",
      el(
        "div",
        { class: "stack-sm" },
        sectionHead("Recipient domains", el("span", { class: "section-meta" }, `${fmtNum(recv.length)} domains`)),
        !recv.length
          ? el("p", { class: "prose-note" }, "No recipient domains in this period.")
          : dataTable(
              [
                ["Domain", false, (r) => el("span", { class: "cell-primary mono" }, r.domain)],
                ["Total", true, (r) => el("div", { class: "num-bar" }, el("span", { class: "num-bar-track", "aria-hidden": "true" }, el("span", { class: "num-bar-fill", style: `width:${Math.round((r.total / maxRecv) * 100)}%` })), fmtNum(r.total))],
                ["Delivered", true, (r) => fmtNum(r.delivered)],
                ["Delivery rate", true, (r) => el("span", { class: "cell-mono" }, fmtPct1(r.delivery_rate))],
                ["Bounced", true, (r) => el("span", { class: r.bounce_rate > 0.02 ? "cell-mono is-fail-text" : "cell-mono" }, `${fmtNum(r.bounced)} (${fmtPct1(r.bounce_rate)})`)],
                ["Complaints", true, (r) => el("span", { class: r.complained > 0 ? "cell-mono is-fail-text" : "cell-mono" }, fmtNum(r.complained))],
              ],
              recv,
              { caption: "Recipient domain delivery rates" },
            ),
      ),
      { node: recv.some((r) => r.bounce_rate > 0.02 || r.complained > 0) ? "error" : "live" },
    ),
  );

  canvas.appendChild(
    row(
      "SEND",
      el(
        "div",
        { class: "stack-sm" },
        sectionHead("Sending domains", el("span", { class: "section-meta" }, `${fmtNum(send.length)} in use`)),
        !send.length
          ? el("p", { class: "prose-note" }, "No senders configured yet.")
          : dataTable(
              [
                ["Domain", false, (r) => el("span", { class: "cell-primary mono" }, r.domain)],
                ["Senders", true, (r) => fmtNum(r.senders)],
                ["Verified", true, (r) => `${fmtNum(r.verified)} / ${fmtNum(r.senders)}`],
                ["Check", false, (r) => tag(r.verified === r.senders && r.senders > 0 ? "verified" : r.verified > 0 ? "partial" : "unverified", r.verified === r.senders && r.senders > 0 ? "ok" : r.verified > 0 ? "wait" : "off")],
              ],
              send,
              { caption: "Sending domains" },
            ),
      ),
    ),
  );
}

// --- 21.7 Suppressions -------------------------------------------------------

const debouncedSuppSearch = debounce((val) => syncUrlAndReload({ q: val, page: 1 }, { replace: true }), 280);

function renderSuppressionsTab(canvas, f) {
  const isProj = activeScope() === "project";
  if (!isProj) {
    renderFilterBar(canvas, f, { showPeriod: false, showBreakdownFilters: false });
  }

  const csvQs = queryString({
    query: f.q || undefined,
    reason: f.reason || undefined,
    project: isProj ? state.projectId : (f.project || undefined),
  });
  const csvUrl = `${API_BASE}/suppressions.csv${csvQs}`;

  const searchInput = el("input", {
    id: "email-supp-search",
    type: "search",
    value: f.q,
    placeholder: "Search email address…",
    onInput: (e) => debouncedSuppSearch(e.target.value.trim()),
  });

  // Add suppression form
  const addInput = el("input", { id: "supp-add-email", type: "email", required: true, placeholder: "someone@example.com" });
  const addReason = el("select", { id: "supp-add-reason" }, SUPP_REASONS.slice(1).map(([v, t]) => el("option", { value: v, selected: v === "manual" }, t)));
  const addForm = el(
    "form",
    {
      class: "test-bar",
      onSubmit: async (e) => {
        e.preventDefault();
        const email = addInput.value.trim();
        if (!email) return;
        try {
          await api("/suppressions", {
            method: "POST",
            body: {
              email,
              reason: addReason.value || "manual",
              project_id: isProj ? state.projectId : (f.project || null),
            },
          });
          addInput.value = "";
          toast(`${email} suppressed.`, "success");
          await loadActiveTab({ quiet: true });
        } catch (ex) {
          toast(errText(ex, "Could not add suppression"), "error");
        }
      },
    },
    el("label", { class: "field-label", for: "supp-add-email" }, "Add"),
    addInput,
    addReason,
    el("button", { type: "submit", class: "btn btn-sm btn-primary" }, icon("plus"), "Suppress"),
  );

  canvas.appendChild(
    row(
      "SUPP",
      el(
        "div",
        { class: "stack-sm" },
        el(
          "div",
          { class: "email-search-bar" },
          fieldWrap("email-supp-search", "Search suppressions", searchInput),
          fieldWrap("email-supp-reason", "Reason", el("select", {
            id: "email-supp-reason",
            onChange: (e) => syncUrlAndReload({ reason: e.target.value, page: 1 }, { replace: true }),
          }, SUPP_REASONS.map(([v, t]) => el("option", { value: v, selected: f.reason === v }, t)))),
          el("div", { class: "email-bar-action" }, el("a", { class: "btn btn-sm", href: csvUrl, download: "bydel-suppressions.csv" }, icon("download"), "Export CSV")),
        ),
        addForm,
      ),
    ),
  );

  const key = `email_${activeScope()}_suppressions`;
  const d = state.data[key];
  if (!d) { canvas.appendChild(skeletonRows(2)); return; }
  if (d.error) { canvas.appendChild(errorRow("Suppressions did not load.", d.error, () => loadActiveTab())); return; }

  const rows = d.rows || [];
  const scopeNote = isProj && d.globalTotal !== null
    ? el("p", { class: "prose-note" }, `Showing suppressions caused by this project (${fmtNum(d.total)}). All ${fmtNum(d.globalTotal)} global suppressions on the instance protect every project.`)
    : el("p", { class: "prose-note" }, "Suppressions are instance-wide: a bounced or complained address is never mailed by any project.");

  if (!rows.length) {
    canvas.appendChild(row("0", el("div", { class: "stack-sm" }, scopeNote, emptyState({ title: "No suppressed addresses", body: "Hard bounces, complaints, repeated failures and manual entries appear here." }))));
    return;
  }

  const totalPages = Math.max(1, Math.ceil((d.total || 0) / (d.limit || 50)));
  const pager = el(
    "div",
    { class: "pager" },
    el("span", {}, `${fmtNum(d.total)} total · page ${d.page || f.page} of ${totalPages}`),
    el(
      "div",
      { class: "btn-group" },
      el("button", { type: "button", class: "btn btn-sm", disabled: f.page <= 1, onClick: () => syncUrlAndReload({ page: f.page - 1 }, { replace: true }) }, "Previous"),
      el("button", { type: "button", class: "btn btn-sm", disabled: f.page >= totalPages, onClick: () => syncUrlAndReload({ page: f.page + 1 }, { replace: true }) }, "Next"),
    ),
  );

  const cols = [
    ["Email", false, (r) => el("span", { class: "cell-primary mono" }, r.email)],
    ["Reason", false, (r) => tag(r.reason, r.reason === "manual" ? "wait" : "fail")],
    ["Project", false, (r) => el("span", { class: "cell-mono" }, r.project_id || "instance")],
    ["Added", true, (r) => fmtDateTime(r.created_at)],
    ["Action", true, (r) => confirmButton({
      label: "Remove",
      prompt: `Remove ${r.email} from suppressions?`,
      confirmLabel: "Remove",
      small: true,
      onConfirm: async () => {
        try {
          await api(`/suppressions/${encodeURIComponent(r.email)}`, { method: "DELETE" });
          toast(`${r.email} removed from suppressions.`, "success");
          await loadActiveTab({ quiet: true });
        } catch (ex) {
          toast(errText(ex, "Could not remove suppression"), "error");
        }
      },
    })],
  ];

  canvas.appendChild(row(`${d.total}`, el("div", { class: "stack-sm" }, scopeNote, dataTable(cols, rows, { caption: "Suppressed addresses" }), pager)));
}

// --- 21.8 Problems -----------------------------------------------------------

function renderProblemsTab(canvas, f) {
  if (activeScope() === "instance") {
    renderFilterBar(canvas, f, { showPeriod: false, showBreakdownFilters: false });
  }
  const key = `email_${activeScope()}_problems`;
  const d = state.data[key];
  if (!d) { canvas.appendChild(skeletonRows(2)); return; }
  if (d.error) { canvas.appendChild(errorRow("Problems did not load.", d.error, () => loadActiveTab())); return; }

  const p = d.problems || {};
  if (!d.count) {
    canvas.appendChild(row("OK", el("p", { class: "all-clear" }, tag("all clear", "ok"), "No delivery problems detected."), { node: "live" }));
    return;
  }

  if (p.unknown_stuck?.count > 0) {
    canvas.appendChild(
      row(
        "UNK",
        el(
          "div",
          { class: "alert is-warn", role: "alert" },
          el(
            "div",
            {},
            el("p", { class: "alert-title" }, `${fmtNum(p.unknown_stuck.count)} ${p.unknown_stuck.count === 1 ? "message" : "messages"} may have arrived`),
            el("p", { class: "prose-note" }, `Oldest: ${fmtDateTime(p.unknown_stuck.oldest_at)}. The mail service gave no clear answer. Check before resending, because resending may deliver it twice.`),
          ),
          el("a", { class: "btn btn-sm", href: emailHash("messages", { state: "unknown" }) }, "See which"),
        ),
        { node: "error" },
      ),
    );
  }

  if (p.series_failed?.count > 0) {
    canvas.appendChild(
      row(
        "SEQ",
        el(
          "div",
          { class: "alert is-warn", role: "alert" },
          el(
            "div",
            {},
            el("p", { class: "alert-title" }, `${fmtNum(p.series_failed.count)} series ${p.series_failed.count === 1 ? "mail" : "mails"} failed`),
            el("p", { class: "prose-note" }, `Oldest: ${fmtDateTime(p.series_failed.oldest_at)}. Check the connection and error before resending.`),
          ),
          el("a", { class: "btn btn-sm", href: emailHash("messages", { state: "failed" }) }, "See which"),
        ),
        { node: "error" },
      ),
    );
  }

  if (p.connections?.length) {
    canvas.appendChild(
      row(
        "CONN",
        el(
          "div",
          { class: "stack-sm" },
          sectionHead("Failing or degraded connections", el("span", { class: "section-meta" }, `${p.connections.length}`)),
          dataTable(
            [
              ["Connection", false, (c) => el("div", {}, el("div", { class: "cell-primary" }, c.label || c.id), el("div", { class: "cell-secondary mono" }, c.id))],
              ["State", false, (c) => tag(c.state, connStateTone(c.state))],
              ["Action", true, (c) => el("a", { class: "btn btn-sm btn-ghost", href: emailHash("connections") }, "Inspect")],
            ],
            p.connections,
            { caption: "Connection problems" },
          ),
        ),
        { node: "error" },
      ),
    );
  }

  if (p.high_bounce_rate?.length) {
    canvas.appendChild(
      row(
        "BNC",
        el(
          "div",
          { class: "stack-sm" },
          sectionHead("High bounce rate (> 2% over 7 days)", el("span", { class: "section-meta" }, `${p.high_bounce_rate.length}`)),
          dataTable(
            [
              ["Scope", false, (r) => tag(r.scope, "muted")],
              ["Target", false, (r) => el("span", { class: "cell-primary mono" }, r.key)],
              ["Bounce rate", true, (r) => el("span", { class: "cell-mono is-fail-text" }, fmtPct1(r.bounce_rate))],
              ["Handed (7d)", true, (r) => fmtNum(r.handed)],
              ["Messages", true, (r) => el("a", { class: "btn btn-sm btn-ghost", href: emailHash("messages", { state: "bounced", ...(r.scope === "connection" ? { connection: r.key } : r.scope === "project" && activeScope() === "instance" ? { project: r.key } : {}) }) }, "View bounced")],
            ],
            p.high_bounce_rate,
            { caption: "High bounce rates" },
          ),
        ),
        { node: "error" },
      ),
    );
  }

  if (p.high_complaint_rate?.length) {
    canvas.appendChild(
      row(
        "CMPL",
        el(
          "div",
          { class: "stack-sm" },
          sectionHead("High complaint rate (> 0.1% over 7 days)", el("span", { class: "section-meta" }, `${p.high_complaint_rate.length}`)),
          dataTable(
            [
              ["Scope", false, (r) => tag(r.scope, "muted")],
              ["Target", false, (r) => el("span", { class: "cell-primary mono" }, r.key)],
              ["Complaint rate", true, (r) => el("span", { class: "cell-mono is-fail-text" }, fmtPct1(r.complaint_rate))],
              ["Handed (7d)", true, (r) => fmtNum(r.handed)],
              ["Messages", true, (r) => el("a", { class: "btn btn-sm btn-ghost", href: emailHash("messages", { state: "complained", ...(r.scope === "connection" ? { connection: r.key } : r.scope === "project" && activeScope() === "instance" ? { project: r.key } : {}) }) }, "View complaints")],
            ],
            p.high_complaint_rate,
            { caption: "High complaint rates" },
          ),
        ),
        { node: "error" },
      ),
    );
  }

  if (p.stalled_campaigns?.length) {
    canvas.appendChild(
      row(
        "CAMP",
        el(
          "div",
          { class: "stack-sm" },
          sectionHead("Stalled campaigns", el("span", { class: "section-meta" }, `${p.stalled_campaigns.length}`)),
          dataTable(
            [
              ["Project", false, (c) => c.project_name],
              ["Campaign", false, (c) => el("a", { class: "cell-primary", href: href("campaigns", c.campaign_id, c.project_id) }, c.subject || c.campaign_id)],
              ["Status", false, (c) => tag(c.status, "wait")],
              ["Open since", true, (c) => fmtDateTime(c.open_since)],
            ],
            p.stalled_campaigns,
            { caption: "Stalled campaigns" },
          ),
        ),
        { node: "error" },
      ),
    );
  }
}

// --- Screen entrypoints (instance & project scopes) --------------------------

function renderEmailScreen(canvas) {
  const f = readFilters();
  renderHeaderAndTabs(canvas, f);
  const tab = activeTab();
  if (tab === "overview") renderOverviewTab(canvas, f);
  else if (tab === "messages") renderMessagesTab(canvas, f);
  else if (tab === "connections") renderConnectionsTab(canvas, f);
  else if (tab === "domains") renderDomainsTab(canvas, f);
  else if (tab === "suppressions") renderSuppressionsTab(canvas, f);
  else if (tab === "problems") renderProblemsTab(canvas, f);
}

const TAB_TITLES = {
  overview: "Email",
  messages: "Email · Messages",
  connections: "Email · Connections",
  domains: "Email · Domains",
  suppressions: "Email · Suppressions",
  problems: "Email · Problems",
};

export const emailScreen = {
  load: () => loadActiveTab(),
  title: () => TAB_TITLES[activeTab()] || "Email",
  render: renderEmailScreen,
};

export const projectEmailScreen = {
  load: () => loadActiveTab(),
  title: () => TAB_TITLES[activeTab()] || "Email",
  render: renderEmailScreen,
};
