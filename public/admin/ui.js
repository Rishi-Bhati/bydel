// Bydel admin components (design "Precision", docs/design/20-visual-design.md, section 20.7).
// Plain DOM helpers with no state about any one screen, so the multi-project admin can reuse them.
// Every visual decision lives in admin.css tokens; nothing here sets a colour.

import { sanitizePreviewAttributes, sanitizePreviewTree } from "./preview-sanitize.js";

const SVG_NS = "http://www.w3.org/2000/svg";

// --- DOM -----------------------------------------------------------------

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    // CSSOM, not a style attribute: the admin CSP (style-src 'self') blocks inline style attributes.
    else if (k === "style") node.style.cssText = String(v);
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k.startsWith("on") && typeof v === "function") {
      const evt = k.slice(2).toLowerCase();
      if (tag === "button" && evt === "click") {
        let inFlight = false;
        node.addEventListener("click", (e) => {
          if (inFlight || node.disabled) return;
          const res = v(e);
          if (res && typeof res.then === "function") {
            inFlight = true;
            const wasDisabled = node.disabled;
            node.disabled = true;
            node.setAttribute("aria-busy", "true");
            Promise.resolve(res).finally(() => {
              inFlight = false;
              node.removeAttribute("aria-busy");
              if (!wasDisabled) node.disabled = false;
            });
          }
        });
      } else {
        node.addEventListener(evt, v);
      }
    }
    else if (k in node && k !== "list" && k !== "role" && k !== "style" && k !== "sandbox" && !k.startsWith("aria-")) node[k] = v;
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.appendChild(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
  }
  return node;
}

export function svg(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  return node;
}

const ICONS = {
  close: ["M3.5 3.5l9 9", "M12.5 3.5l-9 9"],
  logout: ["M6 2.5H3v11h3", "M10.5 5l3 3-3 3", "M6 8h7.5"],
  key: ["M6.5 9.5a3 3 0 1 1 2-2L14 13v1.5h-2V13h-1.5v-1.5H9", "M5 6.5h.01"],
  menu: ["M2.5 4.5h11", "M2.5 8h11", "M2.5 11.5h11"],
  chevron: ["M5 6.5l3 3 3-3"],
  plus: ["M8 3v10", "M3 8h10"],
  download: ["M8 2.5v8", "M5 7.5l3 3 3-3", "M3 13.5h10"],
  arrow: ["M3 8h10", "M9.5 4.5L13 8l-3.5 3.5"],
  book: ["M8 4.5C6.6 3.4 4.8 3 2.5 3v9.5c2.3 0 4.1.4 5.5 1.5 1.4-1.1 3.2-1.5 5.5-1.5V3c-2.3 0-4.1.4-5.5 1.5z", "M8 4.5V14"],
};

export function icon(name, size = 15) {
  const node = svg("svg", { width: size, height: size, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": 1.5, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" });
  for (const d of ICONS[name] || []) node.appendChild(svg("path", { d }));
  return node;
}

// --- Brand ---------------------------------------------------------------

/** Lowercase wordmark with the magenta pulse blip. */
export function wordmark({ href, large = false } = {}) {
  const blip = svg("svg", { class: "wordmark-blip", viewBox: "0 0 30 14", "aria-hidden": "true" });
  blip.appendChild(svg("path", { d: "M1 8h7l2.2-5.5 3.6 10 2.6-7 1.6 2.5h4.5" }));
  blip.appendChild(svg("circle", { cx: 25.5, cy: 8, r: 1.9 }));
  const children = [el("span", {}, "bydel"), blip];
  return href
    ? el("a", { class: `wordmark${large ? " is-large" : ""}`, href, "aria-label": "Bydel, overview" }, children)
    : el("div", { class: `wordmark${large ? " is-large" : ""}`, role: "img", "aria-label": "Bydel" }, children);
}

// --- Theme ---------------------------------------------------------------

const THEME_KEY = "bydel-theme";

export function getTheme() {
  try {
    const t = localStorage.getItem(THEME_KEY);
    return t === "light" || t === "dark" ? t : "auto";
  } catch { return "auto"; }
}

export function setTheme(theme) {
  const root = document.documentElement;
  if (theme === "light" || theme === "dark") root.setAttribute("data-theme", theme);
  else root.removeAttribute("data-theme");
  try {
    if (theme === "auto") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, theme);
  } catch { /* storage blocked: the choice lasts for this page only */ }
}

/** Auto / Light / Dark as a small radio group. */
export function themeSwitch() {
  return segmented({
    label: "Colour theme",
    value: getTheme(),
    options: [["auto", "Auto"], ["light", "Light"], ["dark", "Dark"]],
    small: true,
    radio: true,
    onChange: setTheme,
  });
}

// --- Layout: ledger rows and the signal spine ----------------------------

/**
 * One ledger row: a gutter with a mono label and a node on the spine, then the body.
 * node: "idle" (hollow), "live" (magenta, glowing), "error", "wait" (pulsing) or "none".
 */
export function row(label, content, { flush = false, node = "idle", className = "" } = {}) {
  return el(
    "section",
    { class: `row${className ? ` ${className}` : ""}`, dataset: { node } },
    el("div", { class: "gutter", "aria-hidden": "true" }, label ? el("span", { class: "gutter-label" }, label) : null),
    el("div", { class: `row-body${flush ? " flush" : ""}` }, content),
  );
}

/** Page head row: gutter label, title, one-line description, actions on the right. */
export function pageHeader(label, title, sub, actions, { eyebrow } = {}) {
  return el(
    "header",
    { class: "row row-head", dataset: { node: "idle" } },
    el("div", { class: "gutter", "aria-hidden": "true" }, el("span", { class: "gutter-label" }, label)),
    el(
      "div",
      { class: "row-body" },
      el("div", { class: "page-head-text" }, eyebrow ? el("span", { class: "eyebrow caption" }, eyebrow) : null, el("h1", { class: "page-title" }, title), sub),
      actions ? el("div", { class: "page-actions" }, actions) : null,
    ),
  );
}

export function sectionHead(title, meta) {
  return el("div", { class: "section-head" }, el("h2", { class: "section-title" }, title), meta || null);
}

// --- Figures -------------------------------------------------------------

/** A headline figure: thin Funnel Display number, label, optional note and sparkline. */
export function figure({ value, label, tone = "", note, noteTone = "", extra }) {
  const valueEl = el("div", { class: `figure-value${tone ? ` is-${tone}` : ""}` }, value);
  const node = el(
    "div",
    { class: "figure" },
    valueEl,
    extra || null,
    el("div", { class: "figure-foot" }, el("span", { class: "figure-label" }, label), note ? el("span", { class: `figure-note${noteTone ? ` is-${noteTone}` : ""}` }, note) : null),
  );
  node.valueEl = valueEl;
  return node;
}

// --- Status and type -----------------------------------------------------

/** Status tag: a dot and the state word, both in the status colour. */
export const tag = (label, tone) => el("span", { class: `tag tag-${tone || "muted"}` }, el("span", { class: "tag-dot", "aria-hidden": "true" }), label);

export const CATEGORY_TYPES = ["topic", "important", "transactional", "system"];

/** Category type badge (design 11.2): a shape and the written type. */
export function typeBadge(type) {
  const t = CATEGORY_TYPES.includes(type) ? type : "system";
  return el("span", { class: `type type-${t}` }, el("span", { class: "type-mark", "aria-hidden": "true" }), t);
}

// --- States --------------------------------------------------------------

/** Empty state: an oversized thin zero, what is missing, what to do, and the action when there is one. */
export function emptyState({ title, body, action, figure: fig = "0" }) {
  return el(
    "div",
    { class: "empty" },
    el("div", { class: "empty-figure", "aria-hidden": "true" }, fig),
    el("div", {}, el("p", { class: "empty-title" }, title), body ? el("p", { class: "prose-note" }, body) : null, action ? el("div", { class: "btn-group" }, action) : null),
  );
}

/** Error row: what failed, the code in mono, and Retry. */
export function errorRow(label, code, onRetry) {
  return row(
    "ERR",
    el(
      "div",
      { class: "alert is-error", role: "alert" },
      el("div", {}, el("p", { class: "alert-title" }, label), code ? el("p", { class: "alert-code" }, code) : null),
      onRetry ? el("button", { type: "button", class: "btn btn-sm", onClick: onRetry }, "Retry") : null,
    ),
    { node: "error" },
  );
}

export function skeletonRows(rows = 3, { figures = false } = {}) {
  const frag = document.createDocumentFragment();
  for (let i = 0; i < rows; i++) {
    const lines = figures && i === 0
      ? [el("div", { class: "skel-line is-figure" }), el("div", { class: "skel-line w-30" })]
      : [el("div", { class: "skel-line w-40" }), el("div", { class: "skel-line w-80" }), el("div", { class: "skel-line w-60" })];
    frag.appendChild(row("", el("div", { class: "skel", "aria-hidden": "true" }, lines), { node: "wait" }));
  }
  return frag;
}

// --- Data display --------------------------------------------------------

export function kvList(rows, className = "") {
  return el(
    "div",
    { class: `kv-list${className ? ` ${className}` : ""}` },
    rows.filter(Boolean).map(([k, v]) =>
      el("div", { class: "kv-row" }, el("span", { class: "kv-key" }, k), typeof v === "string" || typeof v === "number" ? el("span", { class: "kv-val" }, String(v)) : v),
    ),
  );
}

/**
 * Data table. columns: [label, isNum, cellFn]. Rows are keyboard-reachable when onRowClick is given.
 */
export function dataTable(columns, rows, { activeId, onRowClick, caption } = {}) {
  return el(
    "div",
    { class: "table-wrap" },
    el(
      "table",
      { class: "data-table" },
      caption ? el("caption", { class: "visually-hidden" }, caption) : null,
      el("thead", {}, el("tr", {}, columns.map(([label, isNum]) => el("th", { scope: "col", class: isNum ? "num" : "" }, label)))),
      el(
        "tbody",
        {},
        rows.map((r) => {
          const tr = el(
            "tr",
            {
              class: `${onRowClick ? "is-clickable" : ""}${activeId && activeId === r.id ? " is-active" : ""}`,
              tabindex: onRowClick ? "0" : null,
              onClick: onRowClick ? () => onRowClick(r, tr) : null,
              onKeydown: onRowClick
                ? (e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onRowClick(r, tr);
                    }
                  }
                : null,
            },
            columns.map(([label, isNum, cellFn]) => el("td", { dataset: { label }, class: isNum ? "num" : "" }, cellFn(r))),
          );
          return tr;
        }),
      ),
    ),
  );
}

// --- Controls ------------------------------------------------------------

export function fieldWrap(id, label, control, hint) {
  // A hint is announced with its field: add `${id}-hint` to the control's aria-describedby, keeping any ids
  // already there (an error line, say) and never listing the hint twice.
  if (hint && control?.setAttribute) {
    const hintId = `${id}-hint`;
    const ids = (control.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
    if (!ids.includes(hintId)) control.setAttribute("aria-describedby", [...ids, hintId].join(" "));
  }
  return el("div", { class: "field" }, el("label", { class: "field-label", for: id }, label), control, hint ? el("p", { class: "field-hint", id: `${id}-hint` }, hint) : null);
}

export function makeSelect(id, label, value, options, onChange) {
  const sel = el(
    "select",
    { id, onChange: (e) => onChange(e.target.value) },
    options.map(([val, text]) => el("option", { value: val, selected: value === val }, text)),
  );
  return fieldWrap(id, label, sel);
}

/**
 * Segmented control. As buttons (aria-pressed) by default; as a radio group with radio: true.
 * Arrow keys move between options in both forms.
 */
export function segmented({ label, value, options, onChange, small = false, radio = false }) {
  let current = value;
  const group = el("div", { class: `seg${small ? " is-sm" : ""}`, role: radio ? "radiogroup" : "group", "aria-label": label });
  const buttons = options.map(([val, text]) => {
    const b = el("button", { type: "button", dataset: { value: String(val) } }, text);
    if (radio) b.setAttribute("role", "radio");
    b.addEventListener("click", () => select(val, true));
    b.addEventListener("keydown", (e) => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
      e.preventDefault();
      const i = options.findIndex(([v]) => v === val);
      const next = options[(i + (e.key === "ArrowLeft" || e.key === "ArrowUp" ? options.length - 1 : 1)) % options.length][0];
      select(next, true);
      buttons[options.findIndex(([v]) => v === next)].focus();
    });
    group.appendChild(b);
    return b;
  });
  function paint() {
    buttons.forEach((b, i) => {
      const on = options[i][0] === current;
      b.setAttribute(radio ? "aria-checked" : "aria-pressed", on ? "true" : "false");
      if (radio) b.tabIndex = on ? 0 : -1;
    });
  }
  function select(val, fire) {
    if (val === current) return;
    current = val;
    paint();
    if (fire) onChange(val);
  }
  paint();
  return group;
}

/** On/off switch with role="switch" and the written state. */
export function switchControl({ id, checked, label, describedBy, onChange }) {
  let on = Boolean(checked);
  const word = el("span", {}, on ? "On" : "Off");
  const btn = el("button", { type: "button", id, class: "switch", role: "switch", "aria-checked": on ? "true" : "false", "aria-label": label, "aria-describedby": describedBy || null }, el("span", { class: "switch-track", "aria-hidden": "true" }), word);
  btn.addEventListener("click", () => {
    on = !on;
    btn.setAttribute("aria-checked", on ? "true" : "false");
    word.textContent = on ? "On" : "Off";
    onChange?.(on);
  });
  return btn;
}

/** A destructive button that asks once more inline before acting. */
export function confirmButton({ label, ariaLabel, prompt, confirmLabel = "Confirm", cancelLabel = "Cancel", small = false, disabled = false, onConfirm }) {
  const slot = el("div", { style: "display:inline-flex" });
  const reset = (focus) => {
    const btn = el("button", {
      type: "button",
      class: `btn btn-danger${small ? " btn-sm" : ""}`,
      disabled,
      "aria-label": ariaLabel || null,
      onClick: () => {
        const yes = el("button", { type: "button", class: "btn btn-danger btn-sm", onClick: onConfirm }, confirmLabel);
        slot.replaceChildren(el(
          "div",
          { class: "inline-confirm", role: "group", "aria-label": prompt },
          el("span", { class: "inline-confirm-prompt" }, prompt),
          yes,
          el("button", { type: "button", class: "btn btn-ghost btn-sm", onClick: () => reset(true) }, cancelLabel),
        ));
        yes.focus();
      },
    }, label);
    slot.replaceChildren(btn);
    if (focus) btn.focus();
  };
  reset(false);
  return slot;
}

// --- Toast ---------------------------------------------------------------

export function toast(message, kind = "info") {
  const root = document.getElementById("toast-root");
  if (!root) return;
  const item = el(
    "div",
    { class: `toast${kind === "success" ? " is-success" : kind === "error" ? " is-error" : ""}`, role: kind === "error" ? "alert" : "status" },
    el("span", { class: "toast-node", "aria-hidden": "true" }),
    el("span", {}, message),
  );
  root.appendChild(item);
  setTimeout(() => item.remove(), kind === "error" ? 6000 : 4200);
}

// --- Overlays: drawer and modal -------------------------------------------

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"])';

function trapFocus(container, e) {
  if (e.key !== "Tab") return;
  const items = [...container.querySelectorAll(FOCUSABLE)].filter((n) => n.offsetParent !== null || n === document.activeElement);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

let drawerTrigger = null;
let drawerOnClose = null;

/** Right-hand detail panel. Escape (handled by the caller) or Close closes it; focus returns to the trigger. */
export function openDrawer(title, body, { trigger, eyebrow, onClose } = {}) {
  const root = document.getElementById("drawer-root");
  if (!root.firstChild) drawerTrigger = trigger || document.activeElement;
  drawerOnClose = onClose || null;
  const closeBtn = el("button", { type: "button", class: "btn btn-ghost btn-sm", "aria-label": "Close panel", onClick: () => closeDrawer() }, icon("close"), "Close");
  const titleId = "drawer-title";
  const panel = el(
    "div",
    { class: "drawer-panel", role: "dialog", "aria-modal": "true", "aria-labelledby": titleId, onKeydown: (e) => trapFocus(panel, e) },
    el("div", { class: "drawer-head" }, el("div", {}, eyebrow ? el("span", { class: "caption" }, eyebrow) : null, el("h2", { class: "drawer-title", id: titleId }, title)), closeBtn),
    el("div", { class: "drawer-body" }, body),
  );
  const backdrop = el("div", { class: "drawer-backdrop", onClick: (e) => { if (e.target === backdrop) closeDrawer(); } }, panel);
  root.replaceChildren(backdrop);
  closeBtn.focus();
}

export function closeDrawer({ restoreFocus = true } = {}) {
  const root = document.getElementById("drawer-root");
  const wasOpen = Boolean(root?.firstChild);
  root?.replaceChildren();
  const hook = drawerOnClose;
  drawerOnClose = null;
  if (wasOpen && hook) hook();
  if (restoreFocus && drawerTrigger?.isConnected) drawerTrigger.focus();
  drawerTrigger = null;
}

export const isDrawerOpen = () => Boolean(document.getElementById("drawer-root")?.firstChild);

let modalClose = null;

/**
 * Centred dialog for a decision that blocks the page (H10: switching projects with unsaved edits, deleting a
 * project). Returns a close function. actions: [{ label, kind, onClick }]; Escape and the backdrop cancel.
 */
export function openModal({ title, body, actions = [], onCancel }) {
  closeModal();
  const trigger = document.activeElement;
  const titleId = "modal-title";
  const close = () => {
    backdrop.remove();
    document.removeEventListener("keydown", onKey, true);
    modalClose = null;
    if (trigger?.isConnected) trigger.focus();
  };
  const cancel = () => { close(); onCancel?.(); };
  const onKey = (e) => {
    if (e.key === "Escape") { e.stopPropagation(); cancel(); }
    else trapFocus(dialog, e);
  };
  const buttons = actions.map((a) => el("button", { type: "button", class: `btn${a.kind ? ` btn-${a.kind}` : ""}`, onClick: () => a.onClick?.(close) }, a.label));
  const dialog = el(
    "div",
    { class: "modal", role: "dialog", "aria-modal": "true", "aria-labelledby": titleId },
    el("div", { class: "modal-head" }, el("h2", { class: "modal-title", id: titleId }, title)),
    el("div", { class: "modal-body" }, body),
    buttons.length ? el("div", { class: "modal-foot" }, buttons) : null,
  );
  const backdrop = el("div", { class: "modal-backdrop", onClick: (e) => { if (e.target === backdrop) cancel(); } }, dialog);
  document.body.appendChild(backdrop);
  document.addEventListener("keydown", onKey, true);
  (buttons[buttons.length - 1] || dialog.querySelector(FOCUSABLE))?.focus();
  modalClose = close;
  return close;
}

export function closeModal() { modalClose?.(); }

const PREVIEW_FRAME_SRC = "/admin/preview-frame";

function applyEmailPreviewHtml(frame, rawHtml) {
  const doc = frame.contentDocument;
  if (!doc || !doc.body || !doc.head) return;
  const parsed = new DOMParser().parseFromString(rawHtml || "", "text/html");
  // Strip active elements and URL/value attributes from the whole parsed tree before importing it.
  sanitizePreviewTree(parsed.documentElement || parsed);

  // Keep only <style> nodes from the parsed <head>; preserve the frame's charset/viewport meta tags.
  for (const existing of [...doc.head.querySelectorAll("style")]) existing.remove();
  for (const styleEl of parsed.head.querySelectorAll("style")) {
    doc.head.appendChild(doc.importNode(styleEl, true));
  }

  // Copy <body> attributes (such as style/bgcolor) and child nodes without calling document.open(),
  // so the iframe keeps its own EMAIL_PREVIEW_CSP instead of inheriting the admin page's style-src 'self'.
  for (const attr of [...doc.body.attributes]) doc.body.removeAttribute(attr.name);
  sanitizePreviewAttributes(parsed.body);
  for (const attr of [...parsed.body.attributes]) doc.body.setAttribute(attr.name, attr.value);
  doc.body.replaceChildren(...[...parsed.body.childNodes].map((node) => doc.importNode(node, true)));
}

/** Update an email preview iframe created by emailPreviewFrame(). */
export function setEmailPreviewHtml(frame, html) {
  frame._previewHtml = html || "";
  if (frame._previewLoaded) {
    applyEmailPreviewHtml(frame, frame._previewHtml);
  }
}

/**
 * Sandboxed email preview iframe backed by /admin/preview-frame.html (script-src 'none', style-src 'unsafe-inline',
 * frame-ancestors 'self') so email inline styles render without relaxing the admin page's strict CSP.
 */
export function emailPreviewFrame(title, html = "", className = "preview-frame") {
  const frame = el("iframe", {
    class: className,
    title,
    sandbox: "allow-same-origin",
    src: PREVIEW_FRAME_SRC,
  });
  frame._previewHtml = html || "";
  frame._previewLoaded = false;
  frame.addEventListener("load", () => {
    frame._previewLoaded = true;
    applyEmailPreviewHtml(frame, frame._previewHtml);
  });
  return frame;
}

