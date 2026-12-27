// Bydel admin core: shared state, the API client, routes and formatting. Screens import from here; the
// shell in admin.js registers the renderer. No DOM building beyond small helpers lives in this file.

import { closeDrawer as closeDrawerPanel, el, openModal } from "./ui.js";

export const API_BASE = "/api/admin";
const PROJECT_KEY = "bydel-project";

export const state = {
  authed: null, // null = checking, false = login, true = ready
  loginError: "",
  totpEnabled: false,
  passwordForm: null, // null, "required" (default password still in use) or "voluntary"
  defaultPasswordTyped: "",
  route: { scope: "project", section: "overview", param: null },
  projectId: null,
  projects: null, // rows from GET /projects
  categories: null, // rows from GET /projects/:id/categories
  instance: null, // GET /instance payload
  counts: {},
  menuOpen: false,
  switcherOpen: false,
  dirty: null, // a short description of unsaved edits, or null
  lastHash: "",
  // Per-screen data; reset on project switch.
  data: {},
  // Timers to stop on route change (live check refresh).
  timers: [],
};

let renderer = () => {};
export function setRenderer(fn) { renderer = fn; }
export function render() { renderer(); }

let unauthorizedHandler = () => {};
export function onUnauthorized(fn) { unauthorizedHandler = fn; }
let passwordRequiredHandler = () => {};
export function onPasswordRequired(fn) { passwordRequiredHandler = fn; }

// --- Formatting -----------------------------------------------------------

export const fmtNum = (n) => (n === null || n === undefined ? "—" : Number(n).toLocaleString("en-US"));
export const fmtWhen = (iso) => {
  if (!iso) return "—";
  const s = String(iso);
  return s.slice(0, 10) === new Date().toISOString().slice(0, 10) && s.length >= 16 ? `${s.slice(11, 16)} UTC` : s.slice(0, 10);
};
export const fmtDateTime = (iso) => (!iso ? "—" : String(iso).length >= 16 ? `${String(iso).slice(0, 10)} ${String(iso).slice(11, 16)} UTC` : String(iso));
/** Whole percent; "100%" only when nothing is missing. */
export const pct = (part, whole) => (whole > 0 ? `${part < whole ? Math.min(99, Math.round((part / whole) * 100)) : 100}%` : "—");
export const fmtRate = (r) => (r === null || r === undefined ? "—" : `${Math.round(r * 100)}%`);

export function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

export function queryString(params) {
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") usp.set(k, String(v));
  const s = usp.toString();
  return s ? `?${s}` : "";
}

/** Plain-words message for an API error, with the code kept for support. */
export function errText(err, what) {
  const first = err?.data?.problems?.[0] || err?.data?.errors?.[0];
  const detail = first ? ` ${first.field || first.path || ""}${first.field || first.path ? ": " : ""}${first.message || first.code || ""}` : err?.data?.message ? ` ${err.data.message}` : "";
  return `${what} (${err?.code || "error"}).${detail}`;
}

// --- API client -------------------------------------------------------------

const CREDENTIAL_ERRORS = new Set([
  "invalid_password",
  "invalid_totp",
  "invalid_recovery_code",
  "totp_required",
  "invalid_credentials",
]);

export async function api(path, opts = {}) {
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
  // A 401 means the session is gone, except when the request itself checked a password or code (changing the
  // password, turning two-factor off): then it is a wrong answer and the screen shows it.
  if (res.status === 401 && path !== "/login" && !CREDENTIAL_ERRORS.has(data?.error)) {
    unauthorizedHandler();
    throw Object.assign(new Error("unauthorized"), { status: 401, code: "unauthorized" });
  }
  if (res.status === 403 && data?.error === "password_change_required") passwordRequiredHandler();
  if (!res.ok || (data && data.ok === false && !opts.allowNotOk)) {
    const code = data?.error || `http_${res.status}`;
    throw Object.assign(new Error(code), { status: res.status, code, data });
  }
  return data;
}

/** The current project's admin API. */
export const projectBase = (pid = state.projectId) => `/projects/${encodeURIComponent(pid)}`;
export const papi = (path, opts) => api(`${projectBase()}${path}`, opts);

/**
 * Load into state.data[key] with the standard loading/error pattern: null while loading, { error } on
 * failure. Returns the payload or null.
 */
export async function load(key, fetcher, { quiet = false } = {}) {
  if (!quiet) { state.data[key] = null; render(); }
  try {
    const res = await fetcher();
    state.data[key] = res;
    render();
    return res;
  } catch (err) {
    if (err.status !== 401) { state.data[key] = { error: err.code }; render(); }
    return null;
  }
}

// --- Projects ---------------------------------------------------------------

export function currentProject() {
  return state.projects?.find((p) => p.id === state.projectId) || null;
}

const RELEASE_CATEGORY_IDS = new Set(["release", "beta_release"]);

/** True when the project has at least one release category (`release` or `beta_release`). */
export function hasReleaseCategories(cats = state.categories) {
  if (!Array.isArray(cats)) return false;
  return cats.some((c) => RELEASE_CATEGORY_IDS.has(c.id));
}

export function rememberProject(pid) {
  try { localStorage.setItem(PROJECT_KEY, pid); } catch { /* storage blocked */ }
}

export function storedProject() {
  try { return localStorage.getItem(PROJECT_KEY); } catch { return null; }
}

/** The one public value a site or app needs (16): project host when there is one, else the path form. */
export function projectUrl(project = currentProject()) {
  if (!project) return "";
  const hosts = project.hosts || [];
  const primary = hosts.find((h) => h.is_primary) || hosts[0];
  if (primary) return `https://${primary.host}`;
  const base = (state.instance?.instance?.public_url || location.origin).replace(/\/+$/, "");
  return `${base}/p/${project.id}`;
}

/** Two-letter mark for a project (switcher, all-projects table). */
export function projectMark(project) {
  const name = String(project?.name || project?.id || "?").trim();
  const parts = name.split(/[\s_-]+/).filter(Boolean);
  return ((parts[0]?.[0] || "") + (parts[1]?.[0] || parts[0]?.[1] || "")).toUpperCase();
}

// --- Routes -----------------------------------------------------------------
// #/p/<project>/<section>[/<param>]  project screens
// #/all, #/connections, #/tokens, #/signin, #/instance, #/history, #/email, #/new-project  instance screens

export const PROJECT_SECTIONS = ["overview", "subscribers", "campaigns", "sequences", "templates", "integrate", "security", "senders", "categories", "layouts", "pages", "email", "outbox", "history", "settings"];
export const INSTANCE_SECTIONS = ["all", "email", "connections", "tokens", "signin", "people", "instance", "history", "new-project"];

export function parseHash(hash = location.hash) {
  const raw = hash.replace(/^#\/?/, "");
  const qIdx = raw.indexOf("?");
  const pathPart = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  const query = new URLSearchParams(qIdx >= 0 ? raw.slice(qIdx + 1) : "");
  const parts = pathPart.split("/").filter(Boolean).map(decodeURIComponent);
  if (parts[0] === "p" && parts[1]) {
    const section = PROJECT_SECTIONS.includes(parts[2]) ? parts[2] : "overview";
    return { scope: "project", projectId: parts[1], section, param: parts[3] || null, query };
  }
  if (INSTANCE_SECTIONS.includes(parts[0])) return { scope: "instance", section: parts[0], param: parts[1] || null, query };
  // Older single-project hashes (#overview, #campaigns/<id>) keep working.
  if (PROJECT_SECTIONS.includes(parts[0])) return { scope: "project", projectId: null, section: parts[0], param: parts[1] || null, query };
  return { scope: "project", projectId: null, section: "overview", param: null, query };
}

export const href = (section, param, pid = state.projectId, qs = "") =>
  `#/p/${encodeURIComponent(pid)}/${section}${param ? `/${encodeURIComponent(param)}` : ""}${qs}`;
export const ihref = (section, param, qs = "") =>
  `#/${section}${param ? `/${encodeURIComponent(param)}` : ""}${qs}`;

export function navigate(hash) {
  if (location.hash === hash) window.dispatchEvent(new HashChangeEvent("hashchange"));
  else location.hash = hash;
}

// --- Unsaved edits ----------------------------------------------------------

export function markDirty(what = "edits") { state.dirty = what; }
export function clearDirty() { state.dirty = null; }

/** Ask before leaving a screen with unsaved edits. Resolves true when it is fine to go on. */
export function confirmDiscard() {
  if (!state.dirty) return Promise.resolve(true);
  return new Promise((resolve) => {
    openModal({
      title: "Discard unsaved changes?",
      body: el("p", { class: "prose-note" }, `You have unsaved ${state.dirty}. Leave this screen and lose them?`),
      onCancel: () => resolve(false),
      actions: [
        { label: "Stay here", onClick: (close) => { close(); resolve(false); } },
        { label: "Discard and leave", kind: "danger", onClick: (close) => { clearDirty(); close(); resolve(true); } },
      ],
    });
  });
}

window.addEventListener("beforeunload", (e) => {
  if (state.dirty) { e.preventDefault(); e.returnValue = ""; }
});

// --- Drawer and timers --------------------------------------------------------

export function clearActiveRows() {
  document.querySelectorAll("tr.is-active").forEach((tr) => tr.classList.remove("is-active"));
}

export function closeDrawer({ restoreFocus = true } = {}) {
  closeDrawerPanel({ restoreFocus });
  clearActiveRows();
}

export function every(ms, fn) {
  const id = setInterval(fn, ms);
  state.timers.push(id);
}

export function stopTimers() {
  for (const id of state.timers) clearInterval(id);
  state.timers = [];
}

/** Copy through a hidden, read-only textarea: works where the async clipboard API is missing or stalls. */
function legacyCopy(text) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.setAttribute("aria-hidden", "true");
  ta.style.position = "fixed";
  ta.style.top = "0";
  ta.style.left = "0";
  ta.style.opacity = "0";
  ta.style.pointerEvents = "none";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch { ok = false; }
  ta.remove();
  return ok;
}

/**
 * Copy text and always say what happened: a "Copied" toast and, on the button that was pressed, a short
 * "Copied" label. The async clipboard API can stall without an answer (no permission prompt shown, page
 * not focused), so it gets a short time limit before the textarea fallback is tried.
 */
export async function copyText(text, toastFn) {
  const btn = typeof HTMLButtonElement !== "undefined" && document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
  let ok = false;
  if (navigator.clipboard?.writeText) {
    try {
      ok = await Promise.race([
        navigator.clipboard.writeText(text).then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 1200)),
      ]);
    } catch { ok = false; }
  }
  if (!ok) {
    ok = legacyCopy(text);
    btn?.focus();
  }
  if (ok) {
    toastFn?.("Copied", "success");
    if (btn && btn.childElementCount === 0 && !btn.dataset.copiedLabel) {
      btn.dataset.copiedLabel = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => { if (btn.dataset.copiedLabel) { btn.textContent = btn.dataset.copiedLabel; delete btn.dataset.copiedLabel; } }, 1600);
    }
  } else {
    toastFn?.("Copy did not work here. Select the text and copy it by hand.", "error");
  }
}

/** Download JSON as a file without leaving the page. */
export function downloadJson(name, data) {
  const blob = new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: "application/json" });
  const a = el("a", { href: URL.createObjectURL(blob), download: name });
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
}
