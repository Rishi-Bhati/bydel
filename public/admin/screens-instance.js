// Bydel admin: instance-wide screens (design 13): all projects, new project, connections, instance
// settings with export and import (14.5), and the reserved slot for the email dashboard (section 21, H18).

import { animateNumber, meterTicks } from "./charts.js";
import {
  api,
  clearActiveRows,
  clearDirty,
  closeDrawer,
  copyText,
  downloadJson,
  errText,
  fmtDateTime,
  fmtNum,
  fmtWhen,
  href,
  ihref,
  load,
  markDirty,
  navigate,
  pct,
  projectMark,
  render,
  state,
} from "./core.js";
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
  openDrawer,
  pageHeader,
  row,
  sectionHead,
  segmented,
  skeletonRows,
  switchControl,
  tag,
  toast,
} from "./ui.js";
import { connectionWords } from "./screens-mail.js";

let reloadProjects = async () => {};
export function setProjectsReloader(fn) { reloadProjects = fn; }

const section = (title, ...children) => el("section", { class: "drawer-section" }, el("h3", { class: "caption" }, title), ...children);
const formError = () => el("div", { class: "field-error", role: "alert" });

// --- All projects ----------------------------------------------------------

async function loadAll() {
  await load("all", () => api("/projects/overview"));
}

export const allProjectsScreen = {
  load: loadAll,
  render(canvas) {
    const d = state.data.all;
    canvas.appendChild(pageHeader("ALL", "All projects", el("p", { class: "page-sub" }, "Every project on this instance, side by side. Pick one to work in it."),
      el("a", { class: "btn btn-primary", href: ihref("new-project") }, icon("plus"), "New project")));
    if (!d) { canvas.appendChild(skeletonRows(3, { figures: true })); return; }
    if (d.error) { canvas.appendChild(errorRow("Projects did not load.", d.error, loadAll)); return; }
    const t = d.totals;
    const figs = el("div", { class: "figures" },
      figure({ value: fmtNum(t.subscribed), label: "Subscribed", tone: "ok", note: `across ${fmtNum(t.active_projects)} active` }),
      figure({ value: fmtNum(t.pending), label: "Pending confirmation", tone: "wait", note: `${pct(t.pending, t.pending + t.subscribed)} unconfirmed` }),
      figure({ value: fmtNum(t.campaigns_sent), label: "Campaigns sent", note: `${fmtNum(t.campaigns_total)} in all` }),
      figure({ value: fmtNum(t.projects), label: "Projects", note: `${fmtNum(t.suppressions)} suppressed addresses` }),
    );
    for (const f of figs.querySelectorAll(".figure-value")) { const n = Number(f.textContent.replace(/,/g, "")); if (Number.isFinite(n)) animateNumber(f, n, { animate: !state.data.allRevealed }); }
    state.data.allRevealed = true;
    const used = d.sending?.sentToday ?? 0;
    const limit = d.sending?.dailyLimit ?? 0;
    canvas.appendChild(row("METER", el("div", {}, figs,
      el("div", { class: "pane-pad" }, sectionHead("Instance sending today", el("span", { class: "section-meta" }, `${fmtNum(used)} / ${fmtNum(limit)}`)), meterTicks(used, limit || 1)),
    ), { flush: true, node: "live" }));

    if (!d.projects.length) { canvas.appendChild(row("0", emptyState({ title: "No projects yet", body: "Create the first project to collect signups.", action: el("a", { class: "btn btn-sm", href: ihref("new-project") }, "New project") }))); return; }
    const max = Math.max(1, ...d.projects.map((p) => p.subscribed));
    canvas.appendChild(row(`${d.projects.length}`, dataTable([
      ["Project", false, (p) => el("div", { class: "proj-cell" }, el("span", { class: "proj-mark", "aria-hidden": "true" }, projectMark(p)), el("div", {}, el("div", { class: "cell-primary" }, p.name), el("div", { class: "cell-secondary mono" }, p.id)))],
      ["Status", false, (p) => tag(p.status, p.status === "active" ? "ok" : p.status === "paused" ? "wait" : "off")],
      ["Subscribed", true, (p) => el("div", { class: "num-bar" }, el("span", { class: "num-bar-track", "aria-hidden": "true" }, el("span", { class: "num-bar-fill", style: `width:${Math.round((p.subscribed / max) * 100)}%` })), fmtNum(p.subscribed))],
      ["Pending", true, (p) => fmtNum(p.pending)],
      ["Unsub.", true, (p) => fmtNum(p.unsubscribed)],
      ["Bounced / compl.", true, (p) => `${fmtNum(p.bounced)} / ${fmtNum(p.complained)}`],
      ["Campaigns", true, (p) => `${fmtNum(p.campaigns_sent)} / ${fmtNum(p.campaigns_total)}`],
    ], d.projects, { onRowClick: (p) => navigate(href("overview", null, p.id)), caption: "Projects" })));
  },
};

// --- New project --------------------------------------------------------------

const PRESETS = [
  ["default", "Newsletter", "Updates, promotions, important notices and the system mail. For a website or a product newsletter."],
  ["release", "App releases", "Adds stable and beta release notes on top of the newsletter set. For desktop and mobile apps."],
  ["minimal", "Empty", "Only the system mail (confirmation, welcome). Add your own categories."],
];

export const newProjectScreen = {
  load: async () => { render(); },
  title: () => "New project",
  render(canvas) {
    canvas.appendChild(pageHeader("NEW", "New project", el("p", { class: "page-sub" }, "A project is one list with its own brand, senders, categories and pages. Nothing is shared with other projects except suppressed addresses.")));
    const err = formError();
    const draft = { id: "", name: "", presets: "default", host: "" };
    const idInput = el("input", { id: "np-id", type: "text", required: true, maxlength: 32, pattern: "[a-z0-9][a-z0-9-]{1,31}", placeholder: "acme-news", "aria-describedby": "np-id-hint", autocomplete: "off" });
    const nameInput = el("input", { id: "np-name", type: "text", required: true, maxlength: 120, placeholder: "Acme News" });
    nameInput.addEventListener("input", () => {
      draft.name = nameInput.value;
      if (!idInput.dataset.touched) { idInput.value = nameInput.value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32); draft.id = idInput.value; }
      markDirty("new project details");
    });
    idInput.addEventListener("input", () => { idInput.dataset.touched = "1"; draft.id = idInput.value; markDirty("new project details"); });
    const hostInput = el("input", { id: "np-host", type: "text", placeholder: "news.example.com (optional)", onInput: (e) => { draft.host = e.target.value.trim(); } });
    const presetGroup = el("div", { class: "choice-grid", role: "radiogroup", "aria-label": "Preset" }, PRESETS.map(([v, title, body]) =>
      el("label", { class: "choice" }, el("input", { type: "radio", name: "np-preset", value: v, checked: v === draft.presets, onChange: () => { draft.presets = v; } }),
        el("span", { class: "choice-body" }, el("span", { class: "choice-title" }, title), el("span", { class: "prose-note" }, body)))));
    const form = el("form", { class: "form-grid measure" },
      el("div", { class: "form-grid-2" }, fieldWrap("np-name", "Name", nameInput), fieldWrap("np-id", "Project id", idInput, "2 to 32 lowercase letters, digits and dashes. Part of the project URL; cannot change later.")),
      el("fieldset", { class: "fieldset" }, el("legend", { class: "field-label" }, "Start from"), presetGroup),
      fieldWrap("np-host", "Own host", hostInput, "Optional. Without one the project answers under this instance at /p/<id>."),
      err,
      el("div", { class: "composer-bar" }, el("button", { type: "submit", class: "btn btn-primary" }, "Create project"), el("a", { class: "btn btn-ghost", href: ihref("all") }, "Cancel")),
    );
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      err.textContent = "";
      try {
        const res = await api("/projects", { method: "POST", body: { id: draft.id || idInput.value, name: draft.name || nameInput.value, presets: draft.presets, hosts: draft.host ? [{ host: draft.host, is_primary: true }] : [] } });
        clearDirty();
        if (res.warning) toast(res.warning, "info");
        toast(`${res.project.name} created. Next: add a sender.`, "success");
        await reloadProjects();
        navigate(href("senders", null, res.project.id));
      } catch (ex) {
        err.textContent = ex.code === "project_exists" ? "A project with this id exists. Choose another id." : ex.code === "host_in_use" ? "That host belongs to another project." : errText(ex, "Could not create the project");
      }
    });
    canvas.appendChild(row("SETUP", form, { node: "live" }));
    canvas.appendChild(row("NEXT", el("ol", { class: "steps" },
      el("li", {}, "Add a sender and run Check."),
      el("li", {}, "Open Integrate and copy the snippet into your site or app."),
      el("li", {}, "Watch the live check for the first request, then send a test signup."),
    )));
    setTimeout(() => nameInput.focus(), 0);
  },
};

// --- Email dashboard slot (H18) -------------------------------------------------

export const emailSlotScreen = {
  load: async () => { render(); },
  title: () => "Email",
  render(canvas) {
    canvas.appendChild(pageHeader("MAIL", "Email", el("p", { class: "page-sub" }, "Delivery across every project: what went out, what bounced, and how each connection is doing.")));
    canvas.appendChild(row("SOON", emptyState({
      figure: "21",
      title: "The email dashboard arrives in the next release",
      body: "The data is already being kept. Until then, campaign progress is on each campaign, captured mail is in each project's Outbox, and connection health is on Connections.",
      action: el("a", { class: "btn btn-sm", href: ihref("connections") }, "Open connections"),
    }), { node: "wait" }));
  },
};

// --- Connections ---------------------------------------------------------------

const CAP_WORDS = {
  replyTo: ["Sets Reply-To", "Cannot set Reply-To: replies go to the From address"],
  customHeaders: ["One-click unsubscribe headers", "No custom headers: no one-click unsubscribe header"],
  idempotency: ["Drops repeated sends itself", "Bydel guards against repeats"],
  statusLookup: ["Bydel can ask for delivery status", null],
  webhooks: ["Reports delivery events by webhook", "No webhook: delivery events are not reported"],
  bounces: ["Reports bounces and complaints", "Does not report bounces"],
  priority: ["Priority lanes", null],
  queueDepth: ["Reports its queue length", null],
};

function capList(caps) {
  if (!caps) return el("p", { class: "prose-note" }, "Unknown adapter.");
  const items = [];
  for (const [k, [yes, no]] of Object.entries(CAP_WORDS)) {
    if (caps[k]) items.push(el("li", { class: "cap is-yes" }, yes));
    else if (no) items.push(el("li", { class: "cap is-no" }, no));
  }
  if (caps.batchSize > 1) items.push(el("li", { class: "cap is-yes" }, `Sends up to ${caps.batchSize} at once`));
  if (caps.maxMessageBytes) {
    const mb = caps.maxMessageBytes / (1024 * 1024);
    items.push(el("li", { class: "cap" }, `Messages up to ${mb >= 1 ? `${fmtNum(Math.round(mb))} MB` : `${fmtNum(Math.round(caps.maxMessageBytes / 1024))} KB`}`));
  }
  return el("ul", { class: "cap-list" }, items);
}

const statusTone = (s) => (s === "ok" ? "ok" : s === "error" || s === "failed" ? "fail" : "wait");

function fieldControl(f, value, isEdit) {
  const id = `cx-${f.key}`;
  let node;
  if (f.type === "select") node = el("select", { id }, (f.options || []).map((o) => el("option", { value: o.value, selected: String(value ?? f.default ?? "") === o.value }, o.label)));
  else if (f.type === "boolean") node = el("select", { id }, [["true", "Yes"], ["false", "No"]].map(([v, t]) => el("option", { value: v, selected: String(value ?? f.default ?? false) === v }, t)));
  else node = el("input", {
    id, type: f.secret || f.type === "password" ? "password" : f.type === "number" ? "number" : f.type === "url" ? "url" : "text",
    value: f.secret ? "" : value ?? f.default ?? "", placeholder: f.secret && isEdit ? "Saved. Leave empty to keep it." : f.placeholder || "",
    autocomplete: f.secret ? "new-password" : "off", required: f.required && !(f.secret && isEdit),
  });
  node.dataset.field = f.key;
  node.dataset.secret = f.secret ? "1" : "";
  node.dataset.kind = f.type;
  return fieldWrap(id, `${f.label}${f.required ? "" : " (optional)"}`, node, f.help);
}

function readFields(root, isEdit) {
  const settings = {};
  const secrets = {};
  for (const node of root.querySelectorAll("[data-field]")) {
    const k = node.dataset.field;
    let v = node.value;
    if (node.dataset.kind === "number") v = v === "" ? undefined : Number(v);
    if (node.dataset.kind === "boolean") v = v === "true";
    if (node.dataset.secret) { if (v !== "" && v !== undefined) secrets[k] = v; }
    else if (v !== "" && v !== undefined) settings[k] = v;
  }
  return { settings, secrets: isEdit && !Object.keys(secrets).length ? undefined : secrets };
}

function secretNames(conn, adapters) {
  const set = Array.isArray(conn.secrets_set) ? conn.secrets_set : Object.keys(conn.secrets_set || {});
  if (conn.has_webhook_secret) set.push("webhook_secret");
  if (!set.length) return "none saved";
  const schema = adapters.find((a) => a.kind === conn.adapter)?.settings_schema || [];
  return set.map((k) => schema.find((f) => f.key === k)?.label || k).join(", ");
}

async function connectionDrawer(conn, rowEl) {
  const adapters = state.data.connections?.adapters || [];
  const isNew = !conn;
  let adapterKind = conn?.adapter || adapters.find((a) => a.kind !== "outbox")?.kind || adapters[0]?.kind;
  const body = el("div", { class: "stack" });
  const paint = async () => {
    const ad = adapters.find((a) => a.kind === adapterKind);
    const err = formError();
    let isDefault = conn?.is_default || false;
    const fields = el("div", { class: "form-grid" }, (ad?.settings_schema || []).map((f) => fieldControl(f, conn?.settings?.[f.key], !isNew)));
    const form = el("form", { class: "form-grid" },
      isNew ? el("div", { class: "form-grid-2" },
        fieldWrap("cx-adapter", "Service", el("select", { id: "cx-adapter", onChange: (e) => { adapterKind = e.target.value; paint(); } }, adapters.map((a) => el("option", { value: a.kind, selected: a.kind === adapterKind }, a.label)))),
        fieldWrap("cx-id", "Connection id", el("input", { id: "cx-id", type: "text", required: true, pattern: "[a-zA-Z0-9_-]{1,64}", placeholder: `${adapterKind}-main` })),
      ) : null,
      fieldWrap("cx-label", "Label", el("input", { id: "cx-label", type: "text", maxlength: 120, value: conn?.label || "", placeholder: ad?.label || "" })),
      fields,
      el("div", { class: "form-grid-2" },
        fieldWrap("cx-rate", "Most per minute", el("input", { id: "cx-rate", type: "number", min: 1, value: conn?.max_per_minute ?? 60 })),
        fieldWrap("cx-cap", "Daily cap (optional)", el("input", { id: "cx-cap", type: "number", min: 0, value: conn?.daily_cap ?? "", placeholder: "No cap" })),
      ),
      // Adapters that verify webhooks themselves declare that secret in their own schema; show the generic one only otherwise.
      (ad?.settings_schema || []).some((f) => f.secret && /webhook/.test(f.key)) ? null : fieldWrap("cx-whsec", "Webhook signing secret (optional)", el("input", { id: "cx-whsec", type: "password", autocomplete: "new-password", placeholder: conn?.has_webhook_secret ? "Saved. Leave empty to keep it." : "From the service's webhook settings" })),
      el("div", { class: "switch-row" }, el("div", {}, el("label", { class: "switch-row-title", for: "cx-default" }, "Instance default"), el("p", { class: "prose-note" }, "Used by every project and sender that does not pick one.")),
        switchControl({ id: "cx-default", checked: isDefault, label: "Instance default connection", onChange: (on) => { isDefault = on; } })),
      err,
      el("div", { class: "btn-group" }, el("button", { type: "submit", class: "btn btn-primary" }, isNew ? "Add connection" : "Save connection")),
    );
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      err.textContent = "";
      const { settings, secrets } = readFields(fields, !isNew);
      const whsec = form.querySelector("#cx-whsec")?.value || "";
      const capVal = form.querySelector("#cx-cap").value;
      const payload = {
        label: form.querySelector("#cx-label").value.trim() || undefined,
        settings,
        ...(secrets ? { secrets } : {}),
        ...(whsec ? { webhook_secret: whsec } : {}),
        max_per_minute: Number(form.querySelector("#cx-rate").value) || 60,
        daily_cap: capVal === "" ? null : Number(capVal),
        is_default: isDefault,
      };
      try {
        if (isNew) await api("/connections", { method: "POST", body: { ...payload, id: form.querySelector("#cx-id").value.trim(), adapter: adapterKind } });
        else await api(`/connections/${conn.id}`, { method: "PATCH", body: payload });
        toast(isNew ? "Connection added. Press Test to check it." : "Connection saved.", "success");
        closeDrawer({ restoreFocus: false });
        await loadConnections(true);
      } catch (ex) { err.textContent = errText(ex, "Could not save the connection"); }
    });

    const parts = [];
    if (!isNew) {
      const testOut = el("p", { class: "result-line", "aria-live": "polite" }, conn.status_detail || "");
      parts.push(section("State", kvList([
        ["Service", `${ad?.label || conn.adapter}`],
        ["Status", tag(conn.status || "unchecked", statusTone(conn.status))],
        ["Checked", fmtDateTime(conn.checked_at)],
        ["Secrets", secretNames(conn, adapters)],
      ]), el("div", { class: "btn-group" },
        el("button", { type: "button", class: "btn btn-sm", onClick: async (e) => {
          e.target.disabled = true;
          testOut.textContent = "Testing…";
          try {
            const res = await api(`/connections/${conn.id}/test`, { method: "POST", body: {}, allowNotOk: true });
            testOut.textContent = `${res.check.ok ? "OK" : "Failed"} · ${res.check.code}: ${res.check.message}`;
            toast(res.check.ok ? "Connection works." : `Test failed: ${res.check.message}`, res.check.ok ? "success" : "error");
          } catch (ex) { testOut.textContent = errText(ex, "Test failed"); }
          finally { e.target.disabled = false; }
        } }, "Test"),
        !conn.is_default ? el("button", { type: "button", class: "btn btn-sm btn-ghost", onClick: async () => {
          try { await api(`/connections/${conn.id}/default`, { method: "POST", body: {} }); toast(`${conn.label} is now the instance default.`, "success"); state.defaultAdapter = conn.adapter; closeDrawer({ restoreFocus: false }); await loadConnections(true); }
          catch (ex) { toast(errText(ex, "Could not make it the default"), "error"); }
        } }, "Make default") : null,
      ), testOut));
      parts.push(section("What it can do", capList(conn.capabilities)));
      parts.push(section("Webhook", el("p", { class: "prose-note" }, "Paste this URL into the service's webhook settings so bounces and complaints reach Bydel."),
        el("div", { class: "copy-field" }, el("code", { class: "mono" }, conn.webhook_url), el("button", { type: "button", class: "btn btn-sm", onClick: () => copyText(conn.webhook_url, toast) }, "Copy"))));
      const events = el("div", {}, skeletonRows(1));
      parts.push(section("Recent delivery events", events));
      api(`/connections/${conn.id}/events?limit=10`).then((res) => {
        events.replaceChildren(res.rows.length
          ? dataTable([
              ["Time", false, (r) => el("span", { class: "cell-mono" }, fmtWhen(r.created_at || r.occurred_at))],
              ["Event", false, (r) => tag(r.type || r.event || "event", /bounce|complain|fail/.test(r.type || r.event || "") ? "fail" : "ok")],
              ["Message", false, (r) => el("span", { class: "cell-mono" }, String(r.message_id || r.remote_id || "—").slice(0, 18))],
            ], res.rows, { caption: "Recent delivery events" })
          : el("p", { class: "prose-note" }, "No events yet."));
      }).catch((ex) => events.replaceChildren(el("p", { class: "prose-note" }, errText(ex, "Events did not load"))));
    }
    parts.push(section(isNew ? "Details" : "Edit", form));
    if (!isNew) parts.push(section("Remove", el("p", { class: "prose-note" }, "Senders and projects that use it fall back to the instance default."), confirmButton({
      label: "Delete connection", prompt: "Delete this connection and its saved secrets?", confirmLabel: "Delete", small: true,
      onConfirm: async () => {
        try { await api(`/connections/${conn.id}`, { method: "DELETE" }); toast("Connection deleted.", "success"); closeDrawer({ restoreFocus: false }); await loadConnections(true); }
        catch (ex) { toast(errText(ex, "Delete failed"), "error"); }
      },
    })));
    body.replaceChildren(...parts);
  };
  await paint();
  openDrawer(isNew ? "New connection" : conn.label, body, { trigger: rowEl, eyebrow: "Delivery connection", onClose: clearActiveRows });
}

async function loadConnections(quiet = false) {
  await load("connections", async () => {
    const [conns, adapters] = await Promise.all([api("/connections"), api("/adapters")]);
    state.defaultAdapter = conns.rows.find((c) => c.is_default)?.adapter || null;
    return { rows: conns.rows, adapters: adapters.rows };
  }, { quiet });
}

export const connectionsScreen = {
  load: () => loadConnections(),
  render(canvas) {
    const d = state.data.connections;
    canvas.appendChild(pageHeader("WIRE", "Connections", el("p", { class: "page-sub" }, "The services that deliver mail for every project on this instance. Secrets are encrypted and never shown again after saving."),
      el("button", { type: "button", class: "btn btn-primary", disabled: !d || d.error, onClick: (e) => connectionDrawer(null, e.currentTarget) }, icon("plus"), "Add connection")));
    if (!d) { canvas.appendChild(skeletonRows(2)); return; }
    if (d.error) { canvas.appendChild(errorRow("Connections did not load.", d.error, () => loadConnections())); return; }
    if (!d.rows.length) {
      canvas.appendChild(row("0", emptyState({ title: "No connections yet", body: "Mail stays in each project's Outbox until you add one. Unsent is recommended; Resend, Postmark, SES, SendGrid, Mailgun and SMTP work too.", action: el("button", { type: "button", class: "btn btn-sm", onClick: (e) => connectionDrawer(null, e.currentTarget) }, "Add connection") })));
      return;
    }
    const label = (kind) => d.adapters.find((a) => a.kind === kind)?.label || kind;
    canvas.appendChild(row(`${d.rows.length}`, dataTable([
      ["Connection", false, (c) => el("div", {}, el("div", { class: "cell-primary" }, c.label, c.is_default ? el("span", { class: "chip is-signal" }, "default") : null), el("div", { class: "cell-secondary mono" }, c.id))],
      ["Service", false, (c) => el("span", {}, label(c.adapter))],
      ["Status", false, (c) => tag(c.status || "unchecked", statusTone(c.status))],
      ["Limits", false, (c) => el("span", { class: "cell-mono" }, `${fmtNum(c.max_per_minute)}/min${c.daily_cap ? ` · ${fmtNum(c.daily_cap)}/day` : ""}`)],
      ["Checked", true, (c) => fmtWhen(c.checked_at)],
    ], d.rows, { onRowClick: (c, tr) => { clearActiveRows(); tr.classList.add("is-active"); connectionDrawer(c, tr); }, caption: "Delivery connections" }), { node: "live" }));
  },
};

// --- Instance ------------------------------------------------------------------

async function loadInstance(quiet = false) {
  await load("instance", async () => {
    const [inst, conns, health] = await Promise.all([api("/instance"), api("/connections"), fetch("/health").then((r) => r.json()).catch(() => null)]);
    state.instance = inst;
    return { ...inst, connections: conns.rows, health, importResult: state.data.instance?.importResult || null };
  }, { quiet });
}

export const instanceScreen = {
  load: () => loadInstance(),
  title: () => "Instance",
  render(canvas) {
    const d = state.data.instance;
    canvas.appendChild(pageHeader("INST", "Instance", el("p", { class: "page-sub" }, "Settings every project shares: name, public URL, sending caps, the default connection and confirmation, retention, and moving configuration in and out.")));
    if (!d) { canvas.appendChild(skeletonRows(3)); return; }
    if (d.error) { canvas.appendChild(errorRow("Instance settings did not load.", d.error, () => loadInstance())); return; }
    const inst = d.instance || {};
    const def = d.defaults;
    const draft = { name: inst.name || "", public_url: inst.public_url || "", daily_cap: def.daily_cap, immediate_reserve: def.immediate_reserve, default_connection_id: def.default_connection_id || "", fallback_layout: def.fallback_layout, confirmation: def.confirmation, retention_days: def.retention_days, important_complaint_threshold: def.important_complaint_threshold, alert_email: def.alert_email || "" };
    const dirty = () => markDirty("instance settings");
    const err = formError();
    const num = (id, key, attrs = {}) => { const n = el("input", { id, type: "number", value: draft[key] ?? "", ...attrs }); n.addEventListener("input", () => { draft[key] = n.value === "" ? null : Number(n.value); dirty(); }); return n; };
    const txt = (id, key, attrs = {}) => { const n = el("input", { id, type: "text", value: draft[key] ?? "", ...attrs }); n.addEventListener("input", () => { draft[key] = n.value; dirty(); }); return n; };
    const confWarn = el("div", {});
    const paintWarn = () => confWarn.replaceChildren(draft.confirmation === "off" ? el("div", { class: "alert is-error", role: "note" }, el("div", {}, el("p", { class: "alert-title" }, "Without confirmation emails anyone can sign up any address"), el("p", { class: "prose-note" }, "Projects that inherit this get the bot check and the welcome email switched on. You can still turn confirmation on per project or per source."))) : "");
    paintWarn();

    const save = async () => {
      err.textContent = "";
      try {
        const res = await api("/instance", { method: "PATCH", body: { name: draft.name, public_url: draft.public_url, defaults: { daily_cap: draft.daily_cap, immediate_reserve: draft.immediate_reserve, default_connection_id: draft.default_connection_id || null, fallback_layout: draft.fallback_layout, confirmation: draft.confirmation, retention_days: draft.retention_days, important_complaint_threshold: draft.important_complaint_threshold, alert_email: draft.alert_email.trim() || null } } });
        clearDirty();
        if (res.warning) toast(res.warning, "info");
        toast("Instance saved.", "success");
        await loadInstance(true);
      } catch (ex) { err.textContent = errText(ex, "Could not save"); }
    };

    canvas.appendChild(row("NAME", el("div", { class: "form-grid measure" },
      el("div", { class: "form-grid-2" },
        fieldWrap("in-name", "Instance name", txt("in-name", "name", { maxlength: 120 }), "Shown in the admin."),
        fieldWrap("in-url", "Public URL", txt("in-url", "public_url", { type: "url", placeholder: "https://bydel.example.com" }), "Project URLs without their own host start with this."),
      ),
    )));
    canvas.appendChild(row("SEND", el("div", { class: "form-grid measure" },
      el("div", { class: "form-grid-2" },
        fieldWrap("in-cap", "Daily cap (all projects)", num("in-cap", "daily_cap", { min: 1 })),
        fieldWrap("in-reserve", "Kept for immediate mail", num("in-reserve", "immediate_reserve", { min: 0 }), "Confirmations and transactional mail can still go out when campaigns used the rest."),
      ),
      el("div", { class: "form-grid-2" },
        fieldWrap("in-conn", "Default connection", (() => { const s = el("select", { id: "in-conn" }, el("option", { value: "", selected: !draft.default_connection_id }, "Outbox (no delivery)"), d.connections.map((c) => el("option", { value: c.id, selected: draft.default_connection_id === c.id }, connectionWords(c)))); s.addEventListener("change", () => { draft.default_connection_id = s.value; dirty(); }); return s; })()),
        fieldWrap("in-layout", "Fallback layout id", txt("in-layout", "fallback_layout", { maxlength: 64 }), "Used when a project has no layout of that id."),
      ),
    )));
    canvas.appendChild(row("RULES", el("div", { class: "form-grid measure" },
      el("div", { class: "form-grid-2" },
        fieldWrap("in-conf", "Confirmation emails", (() => { const s = el("select", { id: "in-conf" }, [["on", "On: confirm every signup"], ["off", "Off: subscribed at once"]].map(([v, t]) => el("option", { value: v, selected: draft.confirmation === v }, t))); s.addEventListener("change", () => { draft.confirmation = s.value; dirty(); paintWarn(); }); return s; })(), "Projects and sources can override this."),
        fieldWrap("in-ret", "Keep message details (days)", num("in-ret", "retention_days", { min: 1, max: 3650 }), "Daily totals are kept after details are deleted."),
      ),
      confWarn,
      el("div", { class: "form-grid-2" },
        fieldWrap("in-thr", "Pause important mail at complaint rate", num("in-thr", "important_complaint_threshold", { min: 0.0001, max: 1, step: 0.0001 }), `Now ${(Number(def.important_complaint_threshold) * 100).toFixed(2)}%.`),
        fieldWrap("in-alert", "Security alert email", txt("in-alert", "alert_email", { type: "email", maxlength: 254, placeholder: "ops@example.com" }), "Daily summary of unusual signup activity goes here. Leave blank to turn off."),
      ),
      err,
      el("div", { class: "composer-bar" }, el("button", { type: "button", class: "btn btn-primary", onClick: save }, "Save instance")),
    ), { node: "live" }));

    const rt = d.runtime || {};
    canvas.appendChild(row("RUN", el("div", { class: "split" },
      el("div", { class: "pane" }, sectionHead("Runtime", el("span", { class: "section-meta" }, rt.environment || "dev")), kvList([
        ["Version", el("span", { class: "kv-val mono" }, d.version)],
        ["Schema version", el("span", { class: "kv-val mono" }, String(inst.schema_version ?? d.health?.instance?.schema_version ?? "—"))],
        ["Sent today", `${fmtNum(rt.sentToday)} / ${fmtNum(rt.dailyLimit)}`],
        ["Site origin", el("span", { class: "kv-val mono" }, rt.siteOrigin || "—")],
        ["Set up", inst.setup_done_at ? fmtDateTime(inst.setup_done_at) : "not finished"],
      ])),
      el("div", { class: "pane" }, sectionHead("Sending today", el("span", { class: "section-meta" }, `${fmtNum(rt.sentToday)} / ${fmtNum(rt.dailyLimit)}`)), meterTicks(rt.sentToday || 0, rt.dailyLimit || 1)),
    ), { flush: true }));

    // Export and import (14.5)
    const fileInput = el("input", { id: "in-import", type: "file", accept: "application/json,.json" });
    const importOut = el("div", { "aria-live": "polite" });
    let bundle = null;
    const summaryList = (s) => kvList(Object.entries(s || {}).filter(([, v]) => typeof v === "number" || typeof v === "string").map(([k, v]) => [k.replace(/_/g, " "), String(v)]), "kv-tight");
    const runImport = async (dryRun) => {
      if (!bundle) { toast("Choose a configuration file first.", "error"); return; }
      try {
        const res = await api("/config/import", { method: "POST", body: { config: bundle, dry_run: dryRun } });
        const needs = res.summary?.connections_needing_secrets || [];
        importOut.replaceChildren(el("div", { class: `alert ${dryRun ? "" : "is-ok"}` }, el("div", {},
          el("p", { class: "alert-title" }, dryRun ? "Dry run: nothing was changed" : "Imported"),
          summaryList(res.summary),
          needs.length ? el("p", { class: "prose-note" }, `Connections that need their secrets entered again: ${needs.join(", ")}.`) : null,
        ), dryRun ? el("button", { type: "button", class: "btn btn-sm btn-primary", onClick: () => runImport(false) }, "Import for real") : null));
        if (!dryRun) { toast("Configuration imported.", "success"); await reloadProjects(); }
      } catch (ex) { importOut.replaceChildren(el("div", { class: "alert is-error" }, el("div", {}, el("p", { class: "alert-title" }, errText(ex, "Import refused"))))); }
    };
    fileInput.addEventListener("change", async () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      try { bundle = JSON.parse(await f.text()); importOut.replaceChildren(el("p", { class: "result-line" }, `${f.name} read. Run a dry run first.`)); }
      catch { bundle = null; importOut.replaceChildren(el("p", { class: "field-error" }, "That file is not JSON.")); }
    });
    canvas.appendChild(row("MOVE", el("div", { class: "split" },
      el("div", { class: "pane stack" }, sectionHead("Export", el("span", { class: "section-meta" }, "no subscribers, no secrets")),
        el("p", { class: "prose-note" }, "Every project's configuration, senders, categories, layouts, templates and page texts as one JSON file."),
        el("div", {}, el("button", { type: "button", class: "btn btn-sm", onClick: async () => {
          try { const res = await api("/config/export"); delete res.ok; downloadJson(`bydel-config-${new Date().toISOString().slice(0, 10)}.json`, res); }
          catch (ex) { toast(errText(ex, "Export failed"), "error"); }
        } }, icon("download"), "Export configuration"))),
      el("div", { class: "pane stack" }, sectionHead("Import", el("span", { class: "section-meta" }, "dry run first")),
        fieldWrap("in-import", "Configuration file", fileInput),
        el("div", { class: "btn-group" }, el("button", { type: "button", class: "btn btn-sm", onClick: () => runImport(true) }, "Dry run")),
        importOut),
    ), { flush: true }));
  },
};
