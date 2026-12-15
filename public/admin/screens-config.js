// Bydel admin: per-project configuration screens (design 11 and 13): senders, categories, templates,
// layouts, page texts, history with revert, and project settings. Instance history reuses the history
// screen. Everything here talks to /api/admin/projects/<id>/* except the instance history.

import {
  API_BASE,
  api,
  clearActiveRows,
  clearDirty,
  closeDrawer,
  currentProject,
  debounce,
  errText,
  fmtDateTime,
  fmtNum,
  fmtWhen,
  hasReleaseCategories,
  href,
  ihref,
  load,
  markDirty,
  navigate,
  papi,
  projectBase,
  projectUrl,
  queryString,
  render,
  state,
} from "./core.js";
import { connectionWords, resolvedList, sourceWords } from "./screens-mail.js";
import {
  confirmButton,
  dataTable,
  el,
  emptyState,
  errorRow,
  fieldWrap,
  icon,
  kvList,
  makeSelect,
  openDrawer,
  pageHeader,
  row,
  sectionHead,
  skeletonRows,
  switchControl,
  emailPreviewFrame,
  setEmailPreviewHtml,
  tag,
  toast,
  typeBadge,
} from "./ui.js";

let reloadProjects = async () => {};
export function setProjectsReloader(fn) { reloadProjects = fn; }

/** Lists several screens share (selects in forms). Reset when the project changes. */
const lists = { connections: null, senders: null, layouts: null, categories: null };
export function resetConfigScreens() {
  lists.senders = null;
  lists.layouts = null;
  lists.categories = null;
}

async function ensureLists(...names) {
  const jobs = [];
  if (names.includes("connections") && !lists.connections) jobs.push(api("/connections").then((r) => { lists.connections = r.rows; }));
  if (names.includes("senders") && !lists.senders) jobs.push(papi("/senders").then((r) => { lists.senders = r.rows; }));
  if (names.includes("layouts") && !lists.layouts) jobs.push(papi("/layouts").then((r) => { lists.layouts = r.rows; }));
  if (names.includes("categories") && !lists.categories) jobs.push(papi("/categories").then((r) => { lists.categories = r.rows; state.categories = r.rows; }));
  await Promise.all(jobs);
}

const input = (id, value, attrs = {}) => el("input", { id, type: "text", value: value ?? "", ...attrs });
const section = (title, ...children) => el("section", { class: "drawer-section" }, el("h3", { class: "caption" }, title), ...children);
const formError = () => el("div", { class: "field-error", role: "alert" });

/** Read form controls by id into an object; empty strings become null when nullable lists the key. */
function readForm(root, keys, nullable = []) {
  const out = {};
  for (const k of keys) {
    const node = root.querySelector(`[data-key="${k}"]`);
    if (!node) continue;
    const v = node.type === "number" ? (node.value === "" ? null : Number(node.value)) : node.value;
    out[k] = nullable.includes(k) && v === "" ? null : v;
  }
  return out;
}

const keyed = (node, key) => { node.dataset.key = key; return node; };

// --- Senders ---------------------------------------------------------------

const CHECK_WORDS = { ok: ["checked", "ok"], rejected: ["rejected", "fail"], unchecked: ["not checked", "wait"] };
const senderCheckBadge = (s) => (!s?.checked_at ? CHECK_WORDS.unchecked : (CHECK_WORDS[s.check_status] || CHECK_WORDS.unchecked));

function senderDrawer(sender, rowEl) {
  const isNew = !sender;
  const s = sender || { id: "", label: "", from_name: "", from_address: "", reply_to: null, connection_id: null, route: null };
  const err = formError();
  const project = currentProject();
  const isDefault = project?.config?.defaults?.sender_id === s.id;
  const form = el("form", { class: "form-grid" },
    isNew ? fieldWrap("sd-id", "Sender id", keyed(input("sd-id", "", { required: true, pattern: "[a-z0-9][a-z0-9_-]{0,63}", placeholder: "news" }), "id"), "Lowercase letters, digits, - and _. Used in exports and the API.") : null,
    fieldWrap("sd-label", "Label", keyed(input("sd-label", s.label, { required: true, maxlength: 100, placeholder: "Newsletter" }), "label")),
    el("div", { class: "form-grid-2" },
      fieldWrap("sd-name", "From name", keyed(input("sd-name", s.from_name, { required: true, maxlength: 100 }), "from_name")),
      fieldWrap("sd-addr", "From address", keyed(input("sd-addr", s.from_address, { type: "email", required: true, placeholder: "news@example.com" }), "from_address")),
    ),
    fieldWrap("sd-reply", "Reply-To", keyed(input("sd-reply", s.reply_to, { type: "email", placeholder: "Leave empty for none" }), "reply_to"), "Dropped when the connection cannot set Reply-To; the category screen says so."),
    fieldWrap("sd-conn", "Connection", keyed(el("select", { id: "sd-conn" },
      el("option", { value: "", selected: !s.connection_id }, "Project default"),
      (lists.connections || []).map((c) => el("option", { value: c.id, selected: s.connection_id === c.id }, connectionWords(c))),
    ), "connection_id")),
    fieldWrap("sd-route", "Route", keyed(input("sd-route", s.route, { maxlength: 120, placeholder: "Optional" }), "route"), "Only for connections that route by sender, such as an Unsent route name."),
    err,
    el("div", { class: "btn-group" },
      el("button", { type: "submit", class: "btn btn-primary" }, isNew ? "Add sender" : "Save sender"),
      !isNew ? el("button", { type: "button", class: "btn", onClick: async (e) => {
        e.target.disabled = true;
        try {
          const res = await papi(`/senders/${s.id}/check`, { method: "POST", body: {}, allowNotOk: true });
          const ok = res.check?.ok ?? res.ok;
          toast(ok ? "Sender check passed." : `Sender check failed: ${res.check?.message || res.check?.code || "rejected"}.`, ok ? "success" : "error");
          await loadSenders(true);
        } catch (ex) { toast(errText(ex, "Check failed"), "error"); }
        finally { e.target.disabled = false; }
      } }, "Check sender") : null,
      !isNew && !isDefault ? el("button", { type: "button", class: "btn btn-ghost", onClick: async () => {
        try {
          await papi("", { method: "PATCH", body: { config: { defaults: { ...project.config.defaults, sender_id: s.id } } } });
          await reloadProjects();
          toast(`${s.label} is now the project default sender.`, "success");
          closeDrawer({ restoreFocus: false });
          render();
        } catch (ex) { toast(errText(ex, "Could not change the default"), "error"); }
      } }, "Make project default") : null,
    ),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    err.textContent = "";
    const body = readForm(form, ["id", "label", "from_name", "from_address", "reply_to", "connection_id", "route"], ["reply_to", "connection_id", "route"]);
    try {
      if (isNew) await papi("/senders", { method: "POST", body });
      else { delete body.id; await papi(`/senders/${s.id}`, { method: "PATCH", body }); }
      toast(isNew ? "Sender added. Run Check before sending." : "Sender saved.", "success");
      closeDrawer({ restoreFocus: false });
      await loadSenders(true);
    } catch (ex) { err.textContent = errText(ex, "Could not save the sender"); }
  });

  openDrawer(isNew ? "New sender" : s.label, [
    !isNew ? section("Check", kvList([
      ["State", tag(...senderCheckBadge(s))],
      ["Detail", s.check_detail || "—"],
      ["Checked", fmtDateTime(s.checked_at)],
      ["Project default", isDefault ? "yes" : "no"],
    ])) : null,
    section(isNew ? "Details" : "Edit", form),
    !isNew ? section("Remove", el("p", { class: "prose-note" }, "Categories that use this sender fall back to the project default."), confirmButton({
      label: "Delete sender", prompt: "Delete this sender?", confirmLabel: "Delete", small: true, disabled: isDefault,
      onConfirm: async () => {
        try { await papi(`/senders/${s.id}`, { method: "DELETE" }); toast("Sender deleted.", "success"); closeDrawer({ restoreFocus: false }); await loadSenders(true); }
        catch (ex) { toast(errText(ex, "Delete failed"), "error"); }
      },
    })) : null,
  ], { trigger: rowEl, eyebrow: "Sender", onClose: clearActiveRows });
}

async function loadSenders(quiet = false) {
  await load("senders", async () => {
    await ensureLists("connections");
    const res = await papi("/senders");
    lists.senders = res.rows;
    return res;
  }, { quiet });
}

export const sendersScreen = {
  load: () => loadSenders(),
  render(canvas) {
    const d = state.data.senders;
    canvas.appendChild(pageHeader("FROM", "Senders", el("p", { class: "page-sub" }, "Who mail comes from. Each category picks a sender or uses the project default; Check asks the connection whether the address may send."),
      el("button", { type: "button", class: "btn btn-primary", disabled: !d || d.error, onClick: (e) => senderDrawer(null, e.currentTarget) }, icon("plus"), "Add sender")));
    if (!d) { canvas.appendChild(skeletonRows(2)); return; }
    if (d.error) { canvas.appendChild(errorRow("Senders did not load.", d.error, () => loadSenders())); return; }
    if (!d.rows.length) { canvas.appendChild(row("0", emptyState({ title: "No senders yet", body: "Add the address your mail comes from, then run Check." }))); return; }
    const def = currentProject()?.config?.defaults?.sender_id;
    const connName = (id) => (id ? lists.connections?.find((c) => c.id === id)?.label || id : "Project default");
    canvas.appendChild(row(`${d.rows.length}`, dataTable([
      ["Sender", false, (s) => el("div", {}, el("div", { class: "cell-primary" }, s.label, s.id === def ? el("span", { class: "chip" }, "default") : null), el("div", { class: "cell-secondary mono" }, s.id))],
      ["From", false, (s) => el("div", {}, el("div", {}, s.from_name), el("div", { class: "cell-secondary mono" }, s.from_address))],
      ["Reply-To", false, (s) => el("span", { class: "cell-mono" }, s.reply_to || "—")],
      ["Connection", false, (s) => el("span", { class: "cell-mono" }, connName(s.connection_id))],
      ["Check", false, (s) => tag(...senderCheckBadge(s))],
    ], d.rows, { onRowClick: (s, tr) => { clearActiveRows(); tr.classList.add("is-active"); senderDrawer(s, tr); }, caption: "Senders" })));
  },
};

// --- Categories ------------------------------------------------------------

const TYPE_HELP = {
  topic: "Newsletters people can opt out of, one topic at a time.",
  important: "Goes to every subscriber, ignoring topic opt-outs. Paused when complaints rise.",
  transactional: "One person at a time, from your server through the send API.",
  system: "Bydel's own mail: confirmation, welcome, preferences saved.",
};

function categoryDrawer(cat, rowEl) {
  const isNew = !cat;
  const c = cat || { id: "", type: "topic", label: "", description: "", enabled: true, sender_id: null, reply_to: null, layout_id: null, default_audience: null, daily_share: null, priority: "normal", builtin: false };
  const releaseMode = hasReleaseCategories(lists.categories || state.categories);
  const err = formError();
  let enabled = c.enabled;
  const form = el("form", { class: "form-grid" },
    isNew ? fieldWrap("cd-id", "Category id", keyed(input("cd-id", "", { required: true, pattern: "[a-z0-9][a-z0-9_-]{0,63}", placeholder: releaseMode ? "release-notes" : "weekly-digest" }), "id"), "Lowercase. Subscribers' topic choices refer to it.") : null,
    el("div", { class: "form-grid-2" },
      fieldWrap("cd-label", "Label", keyed(input("cd-label", c.label, { required: true, maxlength: 100 }), "label")),
      fieldWrap("cd-type", "Type", keyed(el("select", { id: "cd-type", disabled: c.builtin },
        ["topic", "important", "transactional", "system"].map((t) => el("option", { value: t, selected: c.type === t }, t))), "type"), TYPE_HELP[c.type]),
    ),
    fieldWrap("cd-desc", "Description", keyed(el("textarea", { id: "cd-desc", rows: 2, maxlength: 400 }, c.description || ""), "description"), "Shown to subscribers on the preferences page for topics."),
    el("div", { class: "switch-row" }, el("div", {}, el("label", { class: "switch-row-title", for: "cd-enabled" }, "Enabled"), el("p", { class: "prose-note" }, "Off stops new mail in this category.")),
      switchControl({ id: "cd-enabled", checked: enabled, label: "Category enabled", onChange: (on) => { enabled = on; } })),
    el("div", { class: "form-grid-2" },
      fieldWrap("cd-sender", "Sender", keyed(el("select", { id: "cd-sender" },
        el("option", { value: "", selected: !c.sender_id }, "Project default"),
        (lists.senders || []).map((s) => el("option", { value: s.id, selected: c.sender_id === s.id }, `${s.label} · ${s.from_address}`))), "sender_id")),
      fieldWrap("cd-layout", "Layout", keyed(el("select", { id: "cd-layout" },
        el("option", { value: "", selected: !c.layout_id }, "Project default"),
        (lists.layouts || []).map((l) => el("option", { value: l.id, selected: c.layout_id === l.id }, l.name))), "layout_id")),
    ),
    el("div", { class: "form-grid-2" },
      fieldWrap("cd-reply", "Reply-To", keyed(input("cd-reply", c.reply_to, { type: "email", placeholder: "From the sender" }), "reply_to")),
      releaseMode || c.default_audience ? fieldWrap("cd-aud", "Default audience", keyed(el("select", { id: "cd-aud" },
        [["", "Everyone"], ["stable", "Stable-only"], ["beta", "Beta-aware"]].map(([v, t]) => el("option", { value: v, selected: (c.default_audience || "") === v }, t))), "default_audience")) : null,
    ),
    el("div", { class: "form-grid-2" },
      fieldWrap("cd-share", "Daily share (%)", keyed(el("input", { id: "cd-share", type: "number", min: 0, max: 100, value: c.daily_share ?? "", placeholder: "No limit" }), "daily_share"), "Most of the daily cap this category may use."),
      fieldWrap("cd-prio", "Priority", keyed(el("select", { id: "cd-prio" },
        [["immediate", "immediate"], ["normal", "normal"], ["bulk", "bulk"]].map(([v, t]) => el("option", { value: v, selected: c.priority === v }, t))), "priority")),
    ),
    err,
    el("div", { class: "btn-group" },
      el("button", { type: "submit", class: "btn btn-primary" }, isNew ? "Add category" : "Save category"),
      !isNew ? el("a", { class: "btn", href: href("templates", c.id) }, "Edit template") : null,
    ),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    err.textContent = "";
    const body = readForm(form, ["id", "label", "type", "description", "sender_id", "layout_id", "reply_to", "default_audience", "daily_share", "priority"], ["sender_id", "layout_id", "reply_to", "default_audience"]);
    body.enabled = enabled;
    if (c.builtin) delete body.type;
    try {
      let res;
      if (isNew) res = await papi("/categories", { method: "POST", body });
      else { delete body.id; res = await papi(`/categories/${c.id}`, { method: "PATCH", body }); }
      if (res?.warning) toast(res.warning, "info");
      toast(isNew ? "Category added." : "Category saved.", "success");
      closeDrawer({ restoreFocus: false });
      await loadCategories(true);
    } catch (ex) { err.textContent = errText(ex, "Could not save the category"); }
  });

  openDrawer(isNew ? "New category" : c.label, [
    !isNew ? section("Resolved", el("p", { class: "prose-note" }, "What mail in this category uses today, and where each value comes from."), resolvedList(c.resolved)) : null,
    c.complaint_status?.paused ? section("Paused", el("div", { class: "alert is-error" },
      el("div", {}, el("p", { class: "alert-title" }, "Paused by complaints"), el("p", { class: "prose-note" }, "Complaints for this important category went over the threshold. Check the content, then resume.")),
      el("button", { type: "button", class: "btn btn-sm", onClick: async () => {
        try { await papi(`/categories/${c.id}/resume`, { method: "POST", body: {} }); toast("Category resumed.", "success"); closeDrawer({ restoreFocus: false }); await loadCategories(true); }
        catch (ex) { toast(errText(ex, "Resume failed"), "error"); }
      } }, "Resume"))) : null,
    section(isNew ? "Details" : "Edit", form),
    !isNew && !c.builtin ? section("Remove", confirmButton({
      label: "Delete category", prompt: "Delete this category and its template?", confirmLabel: "Delete", small: true,
      onConfirm: async () => {
        try { await papi(`/categories/${c.id}`, { method: "DELETE" }); toast("Category deleted.", "success"); closeDrawer({ restoreFocus: false }); await loadCategories(true); }
        catch (ex) { toast(errText(ex, "Delete failed"), "error"); }
      },
    })) : null,
  ], { trigger: rowEl, eyebrow: c.builtin ? "Built-in category" : "Category", onClose: clearActiveRows });
}

async function loadCategories(quiet = false) {
  await load("categories", async () => {
    await ensureLists("senders", "layouts");
    const res = await papi("/categories");
    lists.categories = res.rows;
    state.categories = res.rows;
    return res;
  }, { quiet });
}

export const categoriesScreen = {
  load: () => loadCategories(),
  render(canvas) {
    const d = state.data.categories;
    canvas.appendChild(pageHeader("KIND", "Categories", el("p", { class: "page-sub" }, "Every kind of mail this project sends, with its type and the sender, layout and connection it resolves to."),
      el("button", { type: "button", class: "btn btn-primary", disabled: !d || d.error, onClick: (e) => categoryDrawer(null, e.currentTarget) }, icon("plus"), "Add category")));
    if (!d) { canvas.appendChild(skeletonRows(2)); return; }
    if (d.error) { canvas.appendChild(errorRow("Categories did not load.", d.error, () => loadCategories())); return; }
    canvas.appendChild(row("TYPES", el("div", { class: "type-legend" }, Object.entries(TYPE_HELP).map(([t, help]) => el("div", { class: "type-legend-item" }, typeBadge(t), el("span", { class: "prose-note" }, help))))));
    canvas.appendChild(row(`${d.rows.length}`, dataTable([
      ["Category", false, (c) => el("div", {},
        el("div", { class: "cell-primary" }, c.label, c.builtin ? el("span", { class: "chip" }, "built in") : null),
        el("div", { class: "cell-secondary mono" }, c.id),
        c.id === "welcome" ? el("div", { class: "cell-secondary" }, "Sent right after signup, but only in projects that do not ask people to confirm.") : null,
      )],
      ["Type", false, (c) => typeBadge(c.type)],
      ["State", false, (c) => (c.complaint_status?.paused ? tag("paused", "fail") : c.enabled ? tag("on", "ok") : tag("off", "off"))],
      ["From", false, (c) => el("div", {}, el("div", { class: "mono small" }, c.resolved?.sender?.value?.from_address || "—"), el("div", { class: "cell-secondary" }, sourceWords(c.resolved?.sender?.source)))],
      ["Layout", false, (c) => el("div", {}, el("div", {}, c.resolved?.layout?.value?.name || "—"), el("div", { class: "cell-secondary" }, sourceWords(c.resolved?.layout?.source)))],
      ["Priority", false, (c) => el("span", { class: "cell-mono" }, c.priority)],
    ], d.rows, { onRowClick: (c, tr) => { clearActiveRows(); tr.classList.add("is-active"); categoryDrawer(c, tr); }, caption: "Categories" })));
  },
};

// --- Editor helpers: split editor + live preview ------------------------------

function previewPane(title) {
  const frame = emailPreviewFrame(title);
  const meta = el("div", { class: "preview-meta" });
  const status = el("span", { class: "section-meta", "aria-live": "polite" }, "preview");
  const text = el("pre", { class: "plain-pre" }, "");
  const pane = el("div", { class: "pane editor-preview" },
    sectionHead(el("span", {}, "Live preview"), status),
    meta,
    frame,
    el("details", { class: "plain-details" }, el("summary", { class: "caption" }, "Plain-text version"), text),
  );
  return {
    pane,
    set(res, metaNode) {
      setEmailPreviewHtml(frame, res.html || "");
      text.textContent = res.text || "";
      meta.replaceChildren(metaNode || "");
      status.textContent = "up to date";
    },
    busy() { status.textContent = "rendering…"; },
    fail(code) { status.textContent = `preview failed (${code})`; },
  };
}

function itemList(items, activeId, hrefFn, extra) {
  const nav = el("nav", { class: "item-list", "aria-label": "Items" },
    items.map((it) => el("a", { href: hrefFn(it.id), class: `item-link${it.id === activeId ? " is-active" : ""}`, "aria-current": it.id === activeId ? "page" : null },
      el("span", { class: "item-link-main" }, el("span", {}, it.label), it.badge || null), it.meta ? el("span", { class: "item-link-meta" }, it.meta) : null)),
    extra || null,
  );
  // On phones the list is one scrolling row: bring the open item into view without moving the page.
  requestAnimationFrame(() => {
    const active = nav.querySelector(".is-active");
    if (active && nav.scrollWidth > nav.clientWidth) nav.scrollLeft = active.offsetLeft - nav.offsetLeft - 12;
  });
  return nav;
}

// --- Templates -------------------------------------------------------------

const PLACEHOLDERS = {
  system: ["{{subscriber.name}}", "{{confirm_url}}", "{{manage_url}}", "{{unsubscribe_url}}", "{{brand.wordmark}}", "{{brand.site_url}}"],
  topic: ["{{subscriber.name}}", "{{manage_url}}", "{{topic_unsubscribe_url}}", "{{brand.wordmark}}", "{{category.label}}"],
  important: ["{{subscriber.name}}", "{{manage_url}}", "{{brand.wordmark}}", "{{category.label}}"],
  transactional: ["{{subscriber.name}}", "{{vars.your_value}}", "{{brand.wordmark}}"],
};

async function loadTemplates(param) {
  await load("templates", async () => {
    await ensureLists("categories");
    const cats = lists.categories || [];
    const id = param && cats.some((c) => c.id === param) ? param : cats.find((c) => c.id === "confirm")?.id || cats[0]?.id;
    if (!id) return { cats, id: null };
    if (param !== id) history.replaceState(null, "", href("templates", id));
    state.lastHash = location.hash;
    const list = await papi("/templates");
    const tpl = (list.rows || []).find((t) => t.category_id === id) || null;
    return { cats, id, tpl, draft: { subject: tpl?.subject ?? "", preheader: tpl?.preheader ?? "", body_md: tpl?.body_md ?? "" } };
  });
}

export const templatesScreen = {
  load: (param) => loadTemplates(param),
  title: () => "Templates",
  render(canvas) {
    const d = state.data.templates;
    canvas.appendChild(pageHeader("TEXT", "Templates", el("p", { class: "page-sub" }, "Subject and body for each category, in Markdown. The preview renders with the resolved layout and a sample subscriber.")));
    if (!d) { canvas.appendChild(skeletonRows(3)); return; }
    if (d.error) { canvas.appendChild(errorRow("Templates did not load.", d.error, () => loadTemplates(state.route.param))); return; }
    if (!d.id) { canvas.appendChild(row("0", emptyState({ title: "No categories yet", body: "Add a category first; each one gets a template.", action: el("a", { class: "btn btn-sm", href: href("categories") }, "Open categories") }))); return; }

    const cat = d.cats.find((c) => c.id === d.id);
    const dr = d.draft;
    const preview = previewPane("Template preview");
    const err = formError();
    const refresh = debounce(async () => {
      preview.busy();
      try {
        // Empty fields are left out so the server previews its own placeholder text rather than a blank email.
        const sent = Object.fromEntries(Object.entries(dr).filter(([, v]) => typeof v !== "string" || v.trim() !== ""));
        const res = await papi(`/templates/${d.id}/preview`, { method: "POST", body: sent });
        preview.set(res, el("div", { class: "stack-sm" }, el("p", { class: "preview-subject" }, res.subject || "(no subject)"), res.preheader ? el("p", { class: "prose-note" }, res.preheader) : null, resolvedList(res.resolved)));
      } catch (ex) { preview.fail(ex.code); }
    }, 350);
    const onEdit = (k) => (e) => { dr[k] = e.target.value; markDirty("template edits"); refresh(); };
    const subject = input("t-subject", dr.subject, { maxlength: 200, placeholder: cat ? `${cat.label}` : "", onInput: onEdit("subject") });
    const pre = input("t-pre", dr.preheader, { maxlength: 250, placeholder: "The line inboxes show after the subject", onInput: onEdit("preheader") });
    const body = el("textarea", { id: "t-body", class: "mono-area", rows: 16, placeholder: "Write in Markdown…", onInput: onEdit("body_md") });
    body.value = dr.body_md;
    const testTo = el("input", { id: "t-test", type: "email", placeholder: "you@example.com", autocomplete: "email" });

    const editor = el("div", { class: "pane stack" },
      el("div", { class: "preview-head" }, el("h2", { class: "section-title" }, cat?.label || d.id), typeBadge(cat?.type)),
      !d.tpl ? el("p", { class: "prose-note" }, "No custom template yet: Bydel uses its built-in wording. Write here to replace it.") : null,
      fieldWrap("t-subject", "Subject", subject),
      fieldWrap("t-pre", "Preheader", pre),
      el("div", { class: "field" }, el("label", { class: "field-label", for: "t-body" }, "Body (Markdown)"), body,
        el("p", { class: "prose-note composer-hint" }, "Placeholders: ", (PLACEHOLDERS[cat?.type] || PLACEHOLDERS.topic).map((p, i) => [i ? ", " : "", el("code", {}, p)]), ". Unknown placeholders are refused on save.")),
      err,
      el("div", { class: "composer-bar" },
        el("div", { class: "btn-group" },
          el("button", { type: "button", class: "btn btn-primary", onClick: async () => {
            err.textContent = "";
            try { await papi(`/templates/${d.id}`, { method: "PUT", body: dr }); clearDirty(); toast("Template saved.", "success"); await loadTemplates(d.id); }
            catch (ex) { err.textContent = errText(ex, "Could not save the template"); }
          } }, "Save template"),
          d.tpl ? confirmButton({ label: "Use built-in wording", prompt: "Remove the custom template?", confirmLabel: "Remove", small: true, onConfirm: async () => {
            try { await papi(`/templates/${d.id}`, { method: "DELETE" }); clearDirty(); toast("Back to the built-in wording.", "success"); await loadTemplates(d.id); }
            catch (ex) { toast(errText(ex, "Could not remove it"), "error"); }
          } }) : null,
        ),
        el("span", { class: "result-line" }, d.tpl ? `saved ${fmtWhen(d.tpl.updated_at)}` : "built-in"),
      ),
      el("div", { class: "test-bar" },
        el("label", { class: "field-label", for: "t-test" }, "Send a test to"), testTo,
        el("button", { type: "button", class: "btn btn-sm", onClick: async () => {
          if (!testTo.value.includes("@")) { toast("Enter an email address for the test.", "error"); testTo.focus(); return; }
          try {
            const res = await papi(`/templates/${d.id}/test`, { method: "POST", body: { to: testTo.value.trim() }, allowNotOk: true });
            toast(res.ok ? "Test sent (saved version)." : `Test failed (${res.error || "send_error"}).`, res.ok ? "success" : "error");
          } catch (ex) { toast(errText(ex, "Test failed"), "error"); }
        } }, "Send test"),
        el("span", { class: "prose-note" }, "Sends the saved template."),
      ),
    );

    const list = itemList(d.cats.map((c) => ({ id: c.id, label: c.label, badge: typeBadge(c.type) })), d.id, (id) => href("templates", id));
    canvas.appendChild(row("EDIT", el("div", { class: "editor-grid" }, el("div", { class: "pane editor-list" }, el("h2", { class: "caption" }, "Categories"), list), editor, preview.pane), { flush: true, node: "live" }));
    refresh();
  },
};

// --- Layouts ---------------------------------------------------------------

async function loadLayouts(param) {
  await load("layouts", async () => {
    const res = await papi("/layouts");
    lists.layouts = res.rows;
    const rows = res.rows;
    if (param === "new") {
      const base = rows[0];
      return { rows, id: "new", draft: { id: "", name: "", html: base?.html || "", text: base?.text || "" } };
    }
    const id = param && rows.some((l) => l.id === param) ? param : rows[0]?.id || null;
    if (id && param !== id) { history.replaceState(null, "", href("layouts", id)); state.lastHash = location.hash; }
    const l = rows.find((x) => x.id === id);
    return { rows, id, draft: l ? { id: l.id, name: l.name, html: l.html, text: l.text } : null };
  });
}

export const layoutsScreen = {
  load: (param) => loadLayouts(param),
  render(canvas) {
    const d = state.data.layouts;
    canvas.appendChild(pageHeader("FRAME", "Layouts", el("p", { class: "page-sub" }, "The HTML and text frame around every email. A layout must keep the unsubscribe link and the postal address for topic and important mail."),
      el("a", { class: "btn btn-primary", href: href("layouts", "new") }, icon("plus"), "New layout")));
    if (!d) { canvas.appendChild(skeletonRows(3)); return; }
    if (d.error) { canvas.appendChild(errorRow("Layouts did not load.", d.error, () => loadLayouts(state.route.param))); return; }
    if (!d.draft) { canvas.appendChild(row("0", emptyState({ title: "No layouts yet", body: "Mail uses Bydel's built-in layout until you add one.", action: el("a", { class: "btn btn-sm", href: href("layouts", "new") }, "New layout") }))); return; }

    const isNew = d.id === "new";
    const dr = d.draft;
    const preview = previewPane("Layout preview");
    const err = formError();
    const refresh = debounce(async () => {
      if (isNew) { preview.set({ html: dr.html, text: dr.text }, el("p", { class: "prose-note" }, "Save the layout to render it with sample content.")); return; }
      preview.busy();
      try { preview.set(await papi(`/layouts/${dr.id}/preview`, { method: "POST", body: { html: dr.html, text: dr.text } })); }
      catch (ex) { preview.fail(ex.code); }
    }, 400);
    const onEdit = (k) => (e) => { dr[k] = e.target.value; markDirty("layout edits"); refresh(); };
    const html = el("textarea", { id: "l-html", class: "mono-area", rows: 18, spellcheck: false, onInput: onEdit("html") });
    html.value = dr.html;
    const text = el("textarea", { id: "l-text", class: "mono-area", rows: 8, spellcheck: false, onInput: onEdit("text") });
    text.value = dr.text;

    const editor = el("div", { class: "pane stack" },
      isNew ? el("div", { class: "form-grid-2" },
        fieldWrap("l-id", "Layout id", input("l-id", "", { pattern: "[a-z0-9][a-z0-9_-]{0,63}", placeholder: "brand", onInput: (e) => { dr.id = e.target.value.trim(); } })),
        fieldWrap("l-name", "Name", input("l-name", "", { maxlength: 100, onInput: (e) => { dr.name = e.target.value; markDirty("layout edits"); } })),
      ) : fieldWrap("l-name", "Name", input("l-name", dr.name, { maxlength: 100, onInput: (e) => { dr.name = e.target.value; markDirty("layout edits"); } })),
      el("div", { class: "field" }, el("label", { class: "field-label", for: "l-html" }, "HTML"), html,
        el("p", { class: "prose-note composer-hint" }, "Needs ", el("code", {}, "{{content}}"), "; topic and important mail also need ", el("code", {}, "{{unsubscribe_url}}"), " and ", el("code", {}, "{{footer_address}}"), ". Values are escaped for you.")),
      fieldWrap("l-text", "Plain text", text),
      err,
      el("div", { class: "composer-bar" },
        el("div", { class: "btn-group" },
          el("button", { type: "button", class: "btn btn-primary", onClick: async () => {
            err.textContent = "";
            try {
              if (isNew) await papi("/layouts", { method: "POST", body: { id: dr.id, name: dr.name, html: dr.html, text: dr.text } });
              else await papi(`/layouts/${dr.id}`, { method: "PATCH", body: { name: dr.name, html: dr.html, text: dr.text } });
              clearDirty();
              lists.layouts = null;
              toast("Layout saved.", "success");
              if (isNew) navigate(href("layouts", dr.id)); else await loadLayouts(dr.id);
            } catch (ex) { err.textContent = errText(ex, "Could not save the layout"); }
          } }, isNew ? "Create layout" : "Save layout"),
          !isNew ? confirmButton({ label: "Delete", prompt: "Delete this layout?", confirmLabel: "Delete", small: true, onConfirm: async () => {
            try { await papi(`/layouts/${dr.id}`, { method: "DELETE" }); clearDirty(); lists.layouts = null; toast("Layout deleted.", "success"); navigate(href("layouts")); }
            catch (ex) { toast(errText(ex, "Delete failed (still in use?)"), "error"); }
          } }) : null,
        ),
        !isNew ? el("span", { class: "result-line" }, `saved ${fmtWhen(d.rows.find((l) => l.id === dr.id)?.updated_at)}`) : null,
      ),
    );
    const items = d.rows.map((l) => ({ id: l.id, label: l.name, meta: l.id }));
    if (isNew) items.push({ id: "new", label: "New layout", meta: "not saved" });
    canvas.appendChild(row("EDIT", el("div", { class: "editor-grid" }, el("div", { class: "pane editor-list" }, el("h2", { class: "caption" }, "Layouts"), itemList(items, d.id, (id) => href("layouts", id))), editor, preview.pane), { flush: true, node: "live" }));
    refresh();
  },
};

// --- Pages (public page texts) ----------------------------------------------

const PAGE_NAMES = [["subscribe", "Signup"], ["confirm", "Confirm"], ["unsubscribe", "Unsubscribe"], ["manage", "Preferences"], ["prompt", "App prompt"]];
const keyLabel = (k) => k.replace(/[_.]/g, " ").replace(/^./, (m) => m.toUpperCase());

async function loadPages(param) {
  await load("pages", async () => {
    const res = await papi("/pages");
    const page = PAGE_NAMES.some(([p]) => p === param) ? param : "subscribe";
    return { ...res, page, draft: {} };
  });
}

export const pagesScreen = {
  load: (param) => loadPages(param),
  render(canvas) {
    const d = state.data.pages;
    const purl = projectUrl();
    canvas.appendChild(pageHeader("PAGE", "Pages", el("p", { class: "page-sub" }, "The words on the hosted signup, confirm, unsubscribe and preferences pages, the drop-in form and the app prompt. Empty fields use the built-in wording."),
      purl ? el("a", { class: "btn-link", href: `${purl}/subscribe`, target: "_blank", rel: "noopener" }, "Open signup page", icon("arrow")) : null));
    if (!d) { canvas.appendChild(skeletonRows(3)); return; }
    if (d.error) { canvas.appendChild(errorRow("Page texts did not load.", d.error, () => loadPages(state.route.param))); return; }

    const tabs = el("div", { class: "tabs", role: "tablist", "aria-label": "Pages" }, PAGE_NAMES.map(([p, label]) => {
      const n = Object.keys(d.pages?.[p] || {}).length;
      return el("a", { href: href("pages", p), class: "tab", role: "tab", "aria-selected": d.page === p ? "true" : "false" }, label, n ? el("span", { class: "nav-count" }, String(n)) : null);
    }));
    const defaults = d.defaults?.[d.page] || {};
    const current = d.pages?.[d.page] || {};
    const err = formError();
    const fields = Object.keys({ ...defaults, ...current }).map((key) => {
      const def = defaults[key] || "";
      const id = `pg-${d.page}-${key}`;
      const long = def.length > 70;
      const node = long
        ? el("textarea", { id, rows: 3, maxlength: 2000, placeholder: def })
        : el("input", { id, type: "text", maxlength: 2000, placeholder: def });
      node.value = current[key] ?? "";
      node.addEventListener("input", () => { d.draft[`${d.page}\u0000${key}`] = node.value; markDirty("page text edits"); });
      return el("div", { class: "field page-field" },
        el("div", { class: "page-field-head" }, el("label", { class: "field-label", for: id }, keyLabel(key)), current[key] !== undefined ? el("span", { class: "chip" }, "custom") : el("span", { class: "chip is-muted" }, "built-in")),
        node);
    });
    const save = async () => {
      err.textContent = "";
      const entries = [];
      const deletes = [];
      for (const [k, v] of Object.entries(d.draft)) {
        const [page, key] = k.split("\u0000");
        if (v.trim()) entries.push({ page, key, value: v });
        else if (d.pages?.[page]?.[key] !== undefined) deletes.push([page, key]);
      }
      if (!entries.length && !deletes.length) { toast("Nothing changed.", "info"); return; }
      try {
        if (entries.length) await papi("/pages", { method: "PUT", body: { entries } });
        for (const [page, key] of deletes) await papi(`/pages/${page}/${key}`, { method: "DELETE" });
        clearDirty();
        toast("Page texts saved.", "success");
        await loadPages(d.page);
      } catch (ex) { err.textContent = errText(ex, "Could not save"); }
    };
    canvas.appendChild(row("TEXT", el("div", { class: "stack" }, tabs,
      el("div", { class: "page-fields" }, fields),
      err,
      el("div", { class: "composer-bar" }, el("button", { type: "button", class: "btn btn-primary", onClick: save }, "Save texts"), el("span", { class: "prose-note" }, "Clear a field to go back to the built-in wording.")),
    ), { node: "live" }));
  },
};

// --- History (project and instance) -------------------------------------------

const ENTITIES = ["project", "project_host", "sender", "category", "layout", "template", "page_text", "connection", "instance", "suppression", "api_key"];

function changeKind(r) {
  if (!r.before_json && r.after_json) return tag("created", "ok");
  if (r.before_json && !r.after_json) return tag("deleted", "fail");
  return tag("changed", "wait");
}

// Stored rows keep nested config as JSON text; parse those strings too so Before and After read as one tree.
function deepParse(v) {
  if (typeof v === "string" && /^\s*[[{]/.test(v)) { try { return deepParse(JSON.parse(v)); } catch { return v; } }
  if (Array.isArray(v)) return v.map(deepParse);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepParse(x)]));
  return v;
}

function parseEntry(raw) {
  if (!raw) return undefined;
  try { return deepParse(JSON.parse(raw)); } catch { return raw; }
}

function prettyJson(raw) {
  const v = parseEntry(raw);
  return v === undefined ? "—" : typeof v === "string" ? v : JSON.stringify(v, null, 2);
}

// Leaf paths whose value differs, e.g. "config.brand.accent".
function changedPaths(a, b, prefix = "", out = []) {
  const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);
  if (isObj(a) && isObj(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (k === "updated_at") continue;
      changedPaths(a[k], b[k], prefix ? `${prefix}.${k}` : k, out);
    }
  } else if (JSON.stringify(a) !== JSON.stringify(b)) {
    out.push([prefix || "value", a, b]);
  }
  return out;
}

function shortValue(v) {
  if (v === undefined) return "—";
  const t = typeof v === "string" ? v : JSON.stringify(v);
  return t.length > 80 ? `${t.slice(0, 79)}…` : t;
}

/**
 * One line naming what a "changed" entry changed ("name, public url"), so two entries for the same thing in
 * the same minute (setup saving the instance details, then marking setup done) do not read as duplicates.
 */
export function changeSummary(r) {
  if (!r.before_json || !r.after_json) return "";
  const tops = [...new Set(changedPaths(parseEntry(r.before_json), parseEntry(r.after_json)).map(([path]) => path.split(".")[0]))];
  if (!tops.length) return "no visible change";
  const words = tops.slice(0, 3).map((k) => k.replace(/_/g, " "));
  return `${words.join(", ")}${tops.length > 3 ? ` and ${tops.length - 3} more` : ""}`;
}

/** "2026-12-14 20:01:07 UTC": history rows show seconds, so entries made in one minute can be told apart. */
const fmtSeconds = (iso) => (!iso || String(iso).length < 19 ? fmtDateTime(iso) : `${String(iso).slice(0, 10)} ${String(iso).slice(11, 19)} UTC`);

function diffSection(entry) {
  if (!entry.before_json || !entry.after_json) return null;
  const diffs = changedPaths(parseEntry(entry.before_json), parseEntry(entry.after_json));
  if (!diffs.length) return section("What changed", el("p", { class: "prose-note" }, "Nothing visible changed (only the timestamp)."));
  return section("What changed", kvList(diffs.slice(0, 30).map(([path, a, b]) => [
    el("span", { class: "mono small" }, path),
    el("span", { class: "kv-val mono" }, el("span", { class: "muted" }, shortValue(a)), " → ", shortValue(b)),
  ]), "kv-tight"), diffs.length > 30 ? el("p", { class: "prose-note" }, `and ${diffs.length - 30} more below.`) : null);
}

function historyDrawer(entry, rowEl, scope) {
  const revertPath = scope === "project" ? `${projectBase()}/history/${entry.id}/revert` : `/history/${entry.id}/revert`;
  openDrawer(`${entry.entity} · ${entry.entity_id}`, [
    section("Change", kvList([["When", fmtSeconds(entry.changed_at)], ["Kind", changeKind(entry)], ["Project", entry.project_id || "instance"], ["Entry", `#${entry.id}`]])),
    diffSection(entry),
    section("Before", el("pre", { class: "plain-pre" }, prettyJson(entry.before_json))),
    section("After", el("pre", { class: "plain-pre" }, prettyJson(entry.after_json))),
    section("Revert", el("p", { class: "prose-note" }, "Puts back the Before value. The revert is itself recorded, so it can be undone too. Secrets are never stored here; a reverted connection keeps its current secrets."), confirmButton({
      label: "Revert this change", prompt: "Put back the Before value?", confirmLabel: "Revert", small: true,
      onConfirm: async () => {
        try {
          await api(revertPath, { method: "POST", body: {} });
          toast("Change reverted.", "success");
          closeDrawer({ restoreFocus: false });
          if (entry.entity === "project" || entry.entity === "project_host") await reloadProjects();
          await loadHistory(scope, true);
        } catch (ex) { toast(errText(ex, "Revert failed"), "error"); }
      },
    })),
  ], { trigger: rowEl, eyebrow: "History entry", onClose: clearActiveRows });
}

const historyFilters = { project: { entity: "", page: 1 }, instance: { entity: "", project: "", page: 1 } };

async function loadHistory(scope, quiet = false) {
  const f = historyFilters[scope];
  await load(`history-${scope}`, () => (scope === "project"
    ? papi(`/history${queryString({ entity: f.entity, page: f.page, limit: 30 })}`)
    : api(`/history${queryString({ entity: f.entity, project: f.project, page: f.page, limit: 30 })}`)), { quiet });
}

function renderHistory(canvas, scope) {
  const d = state.data[`history-${scope}`];
  const f = historyFilters[scope];
  canvas.appendChild(pageHeader("LOG", scope === "project" ? "History" : "Instance history", el("p", { class: "page-sub" }, scope === "project" ? "Every change to this project's settings, newest first. Open an entry to see before and after, and revert it." : "Every configuration change across the instance. Filter to instance-only changes or one project.")));
  const setF = (k) => (v) => { f[k] = v; f.page = 1; loadHistory(scope); };
  canvas.appendChild(row("FILTER", el("div", { class: "filter-grid is-narrow" },
    makeSelect(`h-${scope}-entity`, "What changed", f.entity, [["", "Everything"], ...ENTITIES.map((e) => [e, e.replace("_", " ")])], setF("entity")),
    scope === "instance" ? makeSelect("h-proj", "Where", f.project, [["", "Everywhere"], ["instance", "Instance only"], ...(state.projects || []).map((p) => [p.id, p.name])], setF("project")) : null,
  )));
  if (!d) { canvas.appendChild(skeletonRows(2)); return; }
  if (d.error) { canvas.appendChild(errorRow("History did not load.", d.error, () => loadHistory(scope))); return; }
  if (!d.rows.length) { canvas.appendChild(row("0", emptyState({ title: "No changes recorded", body: f.entity ? "Nothing of this kind changed yet." : "Changes made in the admin or through the API appear here." }))); return; }
  const cols = [
    ["When", false, (r) => el("span", { class: "cell-mono" }, fmtSeconds(r.changed_at))],
    ["What", false, (r) => el("div", {}, el("div", { class: "cell-primary" }, r.entity.replace("_", " ")), el("div", { class: "cell-secondary mono" }, r.entity_id))],
    ["Change", false, (r) => { const sum = changeSummary(r); return el("div", {}, changeKind(r), sum ? el("div", { class: "cell-secondary" }, sum) : null); }],
  ];
  if (scope === "instance") cols.push(["Project", false, (r) => el("span", { class: "cell-mono" }, r.project_id || "instance")]);
  const totalPages = Math.max(1, Math.ceil(d.total / d.limit));
  canvas.appendChild(row(`${d.page}/${totalPages}`, el("div", {},
    dataTable(cols, d.rows, { onRowClick: (r, tr) => { clearActiveRows(); tr.classList.add("is-active"); historyDrawer(r, tr, scope); }, caption: "Configuration history" }),
    el("nav", { class: "pager", "aria-label": "Pages" },
      el("span", {}, `Page ${d.page} of ${totalPages} · ${fmtNum(d.total)} changes`),
      el("div", { class: "btn-group" },
        el("button", { type: "button", class: "btn btn-sm", disabled: d.page <= 1, onClick: () => { f.page -= 1; loadHistory(scope); } }, "Previous"),
        el("button", { type: "button", class: "btn btn-sm", disabled: d.page >= totalPages, onClick: () => { f.page += 1; loadHistory(scope); } }, "Next"),
      ),
    ),
  )));
}

export const historyScreen = { load: () => loadHistory("project"), render: (c) => renderHistory(c, "project") };
export const instanceHistoryScreen = { load: () => loadHistory("instance"), render: (c) => renderHistory(c, "instance"), title: () => "Instance history" };

// --- Project settings ------------------------------------------------------------

const CONF_SOURCES = [["default", "Every source"], ["website", "Website form"], ["hosted_page", "Hosted page"], ["app", "Apps"], ["api", "API"]];

async function loadProjectSettings(quiet = false) {
  await load("settings", async () => {
    await ensureLists("connections", "senders", "layouts");
    const [detail, keys] = await Promise.all([papi(""), api(`/api-keys${queryString({ project: state.projectId })}`).catch(() => ({ rows: [] }))]);
    return { project: detail.project, keys: keys.rows || [], newKey: state.data.settings?.newKey || null };
  }, { quiet });
}

function warnBlock(res) {
  const notes = [res.warning, ...(res.warnings || [])].filter((w, i, a) => w && a.indexOf(w) === i);
  if (res.auto_protections?.turnstile_mode_set) notes.push("Bot check switched to Always for web signups.");
  if (res.auto_protections?.welcome_enabled) notes.push("Welcome email switched on.");
  for (const n of notes) toast(n, "info");
}

export const projectSettingsScreen = {
  load: () => loadProjectSettings(),
  render(canvas) {
    const d = state.data.settings;
    canvas.appendChild(pageHeader("CONF", "Project settings", el("p", { class: "page-sub" }, "Name, brand, signup rules, defaults, hosts and send API keys for this project.")));
    if (!d) { canvas.appendChild(skeletonRows(4)); return; }
    if (d.error) { canvas.appendChild(errorRow("Project settings did not load.", d.error, () => loadProjectSettings())); return; }
    const p = d.project;
    const cfg = p.config;
    const winRaw = cfg.send_window || {};
    const draft = {
      name: p.name,
      status: p.status,
      brand: { ...cfg.brand },
      public_signup: cfg.public_signup,
      list_on_home: cfg.list_on_home === true,
      confirmation: { ...cfg.confirmation },
      defaults: { ...cfg.defaults },
      send_window: {
        enabled: winRaw.enabled === true,
        days: Array.isArray(winRaw.days) ? [...winRaw.days] : [1, 2, 3, 4, 5],
        start_hour: Number.isInteger(winRaw.start_hour) ? winRaw.start_hour : 9,
        end_hour: Number.isInteger(winRaw.end_hour) ? winRaw.end_hour : 17,
        timezone: typeof winRaw.timezone === "string" && winRaw.timezone ? winRaw.timezone : "UTC",
      },
    };
    const dirty = () => markDirty("project settings");
    const err = formError();
    const bind = (obj, key, node, cast = (v) => v) => { node.addEventListener("input", () => { obj[key] = cast(node.value); dirty(); }); node.addEventListener("change", () => { obj[key] = cast(node.value); dirty(); }); return node; };
    const nullIfEmpty = (v) => (v.trim() ? v.trim() : null);

    const accentText = input("ps-accent", draft.brand.accent, { pattern: "#[0-9a-fA-F]{6}", maxlength: 7, class: "mono" });
    const accentPick = el("input", { type: "color", value: draft.brand.accent, "aria-label": "Pick the accent colour", class: "color-pick" });
    accentPick.addEventListener("input", () => { accentText.value = accentPick.value; draft.brand.accent = accentPick.value; dirty(); });
    bind(draft.brand, "accent", accentText);

    const save = async () => {
      err.textContent = "";
      try {
        const winToSave = {
          ...draft.send_window,
          timezone: (draft.send_window.timezone || "").trim() || (draft.send_window.enabled ? "" : "UTC"),
        };
        const res = await papi("", { method: "PATCH", body: { name: draft.name, status: draft.status, config: { brand: draft.brand, public_signup: draft.public_signup, list_on_home: draft.list_on_home, confirmation: draft.confirmation, defaults: draft.defaults, send_window: winToSave } } });
        clearDirty();
        warnBlock(res);
        toast("Project saved.", "success");
        await reloadProjects();
        await loadProjectSettings(true);
      } catch (ex) { err.textContent = errText(ex, "Could not save the project"); }
    };

    canvas.appendChild(row("NAME", el("div", { class: "form-grid measure-sm" },
      el("div", { class: "form-grid-2" },
        fieldWrap("ps-name", "Name", bind(draft, "name", input("ps-name", draft.name, { maxlength: 120 }))),
        fieldWrap("ps-status", "Status", bind(draft, "status", el("select", { id: "ps-status" }, [["active", "Active"], ["paused", "Paused: no sending"], ["archived", "Archived"]].map(([v, t]) => el("option", { value: v, selected: draft.status === v, disabled: v === "archived" && p.id === "default" }, t))))),
      ),
      kvList([["Project id", el("span", { class: "kv-val mono" }, p.id)], ["Project URL", el("span", { class: "kv-val mono" }, projectUrl(p))], ["Created", fmtDateTime(p.created_at)]], "kv-tight"),
    )));

    canvas.appendChild(row("BRAND", el("div", { class: "form-grid measure" },
      el("div", { class: "form-grid-2" },
        fieldWrap("ps-wordmark", "Wordmark", bind(draft.brand, "wordmark", input("ps-wordmark", draft.brand.wordmark, { maxlength: 80 })), "The name on pages and emails."),
        fieldWrap("ps-accent", "Accent colour", el("div", { class: "color-field" }, accentPick, accentText)),
      ),
      el("div", { class: "form-grid-2" },
        fieldWrap("ps-site", "Website", bind(draft.brand, "site_url", input("ps-site", draft.brand.site_url, { type: "url" }))),
        fieldWrap("ps-privacy", "Privacy page", bind(draft.brand, "privacy_url", input("ps-privacy", draft.brand.privacy_url, { type: "url", placeholder: "Optional" }), nullIfEmpty)),
      ),
      el("div", { class: "form-grid-2" },
        fieldWrap("ps-logo", "Logo URL", bind(draft.brand, "logo_url", input("ps-logo", draft.brand.logo_url, { type: "url", placeholder: "Optional" }), nullIfEmpty)),
        fieldWrap("ps-footer", "Postal address", bind(draft.brand, "footer_address", input("ps-footer", draft.brand.footer_address)), "Required in the footer of topic and important mail."),
      ),
    )));

    const confSelect = (key, label) => {
      const node = el("select", { id: `ps-conf-${key}` }, [["inherit", key === "default" ? "Instance default" : "Same as every source"], ["on", "Confirmation email"], ["off", "Subscribed at once"]].map(([v, t]) => el("option", { value: v, selected: draft.confirmation[key] === v }, t)));
      return fieldWrap(`ps-conf-${key}`, label, bind(draft.confirmation, key, node));
    };
    const summary = p.effective_confirmation_summary || {};
    canvas.appendChild(row("SIGNUP", el("div", { class: "form-grid measure" },
      el("div", { class: "switch-row" }, el("div", {}, el("label", { class: "switch-row-title", for: "ps-signup" }, "Public signup"), el("p", { class: "prose-note" }, "Accept new signups from the website, hosted page and apps.")),
        switchControl({ id: "ps-signup", checked: draft.public_signup, label: "Public signup", onChange: (on) => { draft.public_signup = on; dirty(); } })),
      el("div", { class: "switch-row" }, el("div", {}, el("label", { class: "switch-row-title", for: "ps-home" }, "List on the instance home page"), el("p", { class: "prose-note" }, "Shows the wordmark and a link to the hosted signup page on this instance's home page. Off by default, so the home page does not reveal this project.")),
        switchControl({ id: "ps-home", checked: draft.list_on_home, label: "List on the instance home page", onChange: (on) => { draft.list_on_home = on; dirty(); } })),
      sectionHead("Confirmation emails", el("span", { class: "section-meta" }, "per source")),
      el("div", { class: "conf-grid" }, CONF_SOURCES.map(([k, l]) => confSelect(k, l))),
      el("div", { class: "panel" }, el("h3", { class: "caption" }, "In effect now"), el("ul", { class: "plain-list" }, Object.values(summary).map((s) => el("li", {}, s)))),
      el("div", { class: "switch-row" }, el("div", {}, el("label", { class: "switch-row-title", for: "ps-fallback" }, "Confirm everyone during an attack"), el("p", { class: "prose-note" }, "While attack mode is on, every signup gets a confirmation email even where it is normally off.")),
        switchControl({ id: "ps-fallback", checked: draft.confirmation.attack_fallback, label: "Attack fallback", onChange: (on) => { draft.confirmation.attack_fallback = on; dirty(); } })),
    )));

    const tzZones = typeof Intl.supportedValuesOf === "function" ? ["UTC", ...Intl.supportedValuesOf("timeZone")] : ["UTC", "Europe/Berlin", "Europe/London", "America/New_York", "America/Los_Angeles", "Asia/Tokyo"];
    const tzList = el("datalist", { id: "ps-win-tz-list" }, tzZones.map((z) => el("option", { value: z })));
    const tzInput = bind(draft.send_window, "timezone", el("input", { id: "ps-win-tz", type: "text", class: "mono", list: "ps-win-tz-list", value: draft.send_window.timezone, placeholder: "Europe/Berlin" }), (v) => v.trim());
    const startInput = bind(draft.send_window, "start_hour", el("input", { id: "ps-win-start", type: "number", min: 0, max: 23, value: String(draft.send_window.start_hour) }), (v) => (v.trim() === "" ? null : Number(v)));
    const endInput = bind(draft.send_window, "end_hour", el("input", { id: "ps-win-end", type: "number", min: 1, max: 24, value: String(draft.send_window.end_hour) }), (v) => (v.trim() === "" ? null : Number(v)));
    const daySet = new Set(draft.send_window.days);
    const weekdays = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [0, "Sun"]];
    const dayBoxes = [];
    const dayChecks = weekdays.map(([dayNum, label]) => {
      const box = el("input", {
        type: "checkbox",
        checked: daySet.has(dayNum),
        onChange: () => {
          if (box.checked) daySet.add(dayNum);
          else daySet.delete(dayNum);
          draft.send_window.days = [...daySet].sort((a, b) => a - b);
          dirty();
        },
      });
      dayBoxes.push(box);
      return el("label", { class: "check-inline" }, box, label);
    });
    const syncWinDisabled = (on) => {
      tzInput.disabled = !on;
      startInput.disabled = !on;
      endInput.disabled = !on;
      for (const b of dayBoxes) b.disabled = !on;
    };
    syncWinDisabled(draft.send_window.enabled);
    canvas.appendChild(row("WINDOW", el("div", { class: "form-grid measure" },
      el("p", { class: "prose-note" }, "Defer campaign and sequence sends outside these hours. Transactional emails ignore the window."),
      switchControl({
        id: "ps-win-enabled",
        checked: draft.send_window.enabled,
        label: "Restrict to send window",
        onChange: (on) => {
          draft.send_window.enabled = on;
          syncWinDisabled(on);
          dirty();
        },
      }),
      el("div", { class: "conf-grid" },
        fieldWrap("ps-win-tz", "Time zone", tzInput, "Named IANA zone, e.g. Europe/Berlin or UTC."),
        fieldWrap("ps-win-start", "Start hour (0–23)", startInput),
        fieldWrap("ps-win-end", "End hour (1–24)", endInput),
      ),
      el("fieldset", { class: "fieldset" },
        el("legend", { class: "field-label" }, "Days"),
        el("div", { class: "check-group" }, dayChecks),
      ),
      tzList,
    ), { node: "live" }));

    canvas.appendChild(row("DEFAULT", el("div", { class: "form-grid measure" },
      el("p", { class: "prose-note" }, "Used by every category that does not set its own."),
      el("div", { class: "conf-grid" },
        fieldWrap("ps-def-sender", "Sender", bind(draft.defaults, "sender_id", el("select", { id: "ps-def-sender" }, (lists.senders || []).map((s) => el("option", { value: s.id, selected: draft.defaults.sender_id === s.id }, `${s.label} · ${s.from_address}`))))),
        fieldWrap("ps-def-layout", "Layout", bind(draft.defaults, "layout_id", el("select", { id: "ps-def-layout" }, el("option", { value: "default", selected: draft.defaults.layout_id === "default" }, (lists.layouts || []).find((l) => l.id === "default")?.name || "Default"), (lists.layouts || []).filter((l) => l.id !== "default").map((l) => el("option", { value: l.id, selected: draft.defaults.layout_id === l.id }, l.name))))),
        fieldWrap("ps-def-conn", "Connection", bind(draft.defaults, "connection_id", el("select", { id: "ps-def-conn" }, el("option", { value: "", selected: !draft.defaults.connection_id }, "Instance default"), (lists.connections || []).map((c) => el("option", { value: c.id, selected: draft.defaults.connection_id === c.id }, connectionWords(c)))), nullIfEmpty)),
      ),
      err,
      el("div", { class: "composer-bar" }, el("button", { type: "button", class: "btn btn-primary", onClick: save }, "Save project"), el("span", { class: "prose-note" }, "Saves name, brand, signup, window and defaults together.")),
    ), { node: "live" }));

    // Hosts
    const hostInput = input("ps-host", "", { placeholder: "news.example.com", "aria-label": "Host name" });
    let hostPrimary = !p.hosts.length;
    canvas.appendChild(row("HOSTS", el("div", { class: "stack measure" },
      sectionHead("Hosts", el("span", { class: "section-meta" }, "the project URL uses the primary host")),
      p.hosts.length ? el("ul", { class: "plain-list host-list" }, p.hosts.map((h) => el("li", {},
        el("span", { class: "mono" }, h.host), h.is_primary ? el("span", { class: "chip" }, "primary") : null,
        confirmButton({ label: "Remove", prompt: `Remove ${h.host}?`, confirmLabel: "Remove", small: true, onConfirm: async () => {
          try { await papi(`/hosts/${encodeURIComponent(h.host)}`, { method: "DELETE" }); toast("Host removed.", "success"); await reloadProjects(); await loadProjectSettings(true); }
          catch (ex) { toast(errText(ex, "Remove failed"), "error"); }
        } }),
      ))) : el("p", { class: "prose-note" }, `No hosts. The project answers at ${projectUrl(p)}.`),
      el("div", { class: "test-bar" }, el("label", { class: "field-label", for: "ps-host" }, "Add host"), hostInput,
        el("label", { class: "check-inline" }, el("input", { type: "checkbox", checked: hostPrimary, onChange: (e) => { hostPrimary = e.target.checked; } }), "Primary"),
        el("button", { type: "button", class: "btn btn-sm", onClick: async () => {
          try { await papi("/hosts", { method: "POST", body: { host: hostInput.value.trim(), is_primary: hostPrimary } }); toast("Host added. Point its DNS at this instance.", "success"); await reloadProjects(); await loadProjectSettings(true); }
          catch (ex) { toast(errText(ex, "Could not add the host"), "error"); }
        } }, "Add")),
    )));

    // Send API keys (design 12)
    const keyLabelInput = input("ps-key-label", "", { placeholder: "Billing server", maxlength: 100, "aria-label": "Key label" });
    const txCats = (lists.categories || []).filter((c) => c.type === "transactional");
    const keyCats = new Set();
    canvas.appendChild(row("KEYS", el("div", { class: "stack measure" },
      sectionHead("Send API keys", el("span", { class: "section-meta" }, "server side only")),
      el("p", { class: "prose-note" }, "A key lets your server send transactional mail through POST /v1/send. It is shown once; Bydel keeps only a hash."),
      d.newKey ? el("div", { class: "alert is-ok", role: "status" }, el("div", {}, el("p", { class: "alert-title" }, "Copy this key now. It will not be shown again."), el("code", { class: "secret-once" }, d.newKey))) : null,
      d.keys.length ? dataTable([
        ["Key", false, (k) => el("div", {}, el("div", { class: "cell-primary" }, k.label), el("div", { class: "cell-secondary mono" }, `${k.key_prefix}…`))],
        ["Categories", false, (k) => el("span", { class: "cell-mono" }, (k.categories || []).join(", ") || "—")],
        ["Last used", true, (k) => fmtWhen(k.last_used_at)],
        ["State", false, (k) => (k.active ? tag("active", "ok") : tag("revoked", "off"))],
        ["", false, (k) => (k.active ? confirmButton({ label: "Revoke", prompt: "Revoke this key?", confirmLabel: "Revoke", small: true, onConfirm: async () => {
          try { await api(`/api-keys/${k.id}/revoke${queryString({ project: state.projectId })}`, { method: "POST", body: { project_id: state.projectId } }); toast("Key revoked.", "success"); await loadProjectSettings(true); }
          catch (ex) { toast(errText(ex, "Revoke failed"), "error"); }
        } }) : "")],
      ], d.keys, { caption: "Send API keys" }) : el("p", { class: "prose-note" }, "No keys yet."),
      el("div", { class: "test-bar" }, el("label", { class: "field-label", for: "ps-key-label" }, "New key"), keyLabelInput,
        txCats.length ? el("div", { class: "check-group" }, txCats.map((c) => el("label", { class: "check-inline" }, el("input", { type: "checkbox", onChange: (e) => (e.target.checked ? keyCats.add(c.id) : keyCats.delete(c.id)) }), c.label))) : el("span", { class: "prose-note" }, "Add a transactional category first."),
        el("button", { type: "button", class: "btn btn-sm", disabled: !txCats.length, onClick: async () => {
          try {
            const res = await api(`/api-keys${queryString({ project: state.projectId })}`, { method: "POST", body: { project_id: state.projectId, label: keyLabelInput.value.trim() || "Server key", categories: [...keyCats] } });
            state.data.settings.newKey = res.key;
            toast("Key created. Copy it now.", "success");
            await loadProjectSettings(true);
          } catch (ex) { toast(errText(ex, "Could not create the key"), "error"); }
        } }, "Create key")),
    )));

    canvas.appendChild(row("MOVE", el("div", { class: "stack measure" },
      sectionHead("Export", el("span", { class: "section-meta" }, "JSON")),
      el("p", { class: "prose-note" }, "Download this project's configuration (no subscribers, no secrets) to keep or import elsewhere."),
      el("div", { class: "btn-group" }, el("a", { class: "btn btn-sm", href: `${API_BASE}/config/export${queryString({ project: p.id })}`, download: `bydel-${p.id}-config.json` }, icon("download"), "Export configuration")),
    )));
  },
};

// Categories must be known for the key form; load them lazily with the settings.
const baseSettingsLoad = projectSettingsScreen.load;
projectSettingsScreen.load = async () => { await ensureLists("categories").catch(() => {}); await baseSettingsLoad(); };
