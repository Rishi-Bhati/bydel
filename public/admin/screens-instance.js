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
        err.textContent = ex.code === "project_exists" ? "A project with this id exists. Choose another id." : (ex.code === "host_taken" || ex.code === "host_in_use") ? "That host belongs to another project." : errText(ex, "Could not create the project");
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
        fieldWrap("cx-rate", "Most per minute", el("input", { id: "cx-rate", type: "number", min: 1, value: conn?.max_per_minute ?? 40 }), "On Cloudflare's free plan, one run can send about 50 mails with services that take one mail per call: SES, Mailgun and SendGrid. Above 40, other mail that is due may have to wait for the next run."),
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
        max_per_minute: Number(form.querySelector("#cx-rate").value) || 40,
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

const ORIGIN_SOURCE_WORDS = {
  public_url: "From the Public URL above.",
  site_origin: "From SITE_ORIGIN; set a Public URL above to change it here.",
  default: "Placeholder: set a Public URL above.",
};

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
    const lp = def.landing_page || {};
    const draft = {
      name: inst.name || "",
      public_url: inst.public_url || "",
      daily_cap: def.daily_cap,
      immediate_reserve: def.immediate_reserve,
      default_connection_id: def.default_connection_id || "",
      fallback_layout: def.fallback_layout,
      confirmation: def.confirmation,
      retention_days: def.retention_days,
      important_complaint_threshold: def.important_complaint_threshold,
      alert_email: def.alert_email || "",
      landing_page: {
        enabled: lp.enabled !== false,
        title: lp.title || "",
        text: lp.text || "",
        show_subscribe: lp.show_subscribe !== false,
        show_manage: lp.show_manage !== false,
        show_docs: lp.show_docs !== false,
      },
    };
    const dirty = () => markDirty("instance settings");
    const err = formError();
    const lpErr = formError();
    const num = (id, key, attrs = {}) => { const n = el("input", { id, type: "number", value: draft[key] ?? "", ...attrs }); n.addEventListener("input", () => { draft[key] = n.value === "" ? null : Number(n.value); dirty(); }); return n; };
    const txt = (id, key, attrs = {}) => { const n = el("input", { id, type: "text", value: draft[key] ?? "", ...attrs }); n.addEventListener("input", () => { draft[key] = n.value; dirty(); }); return n; };
    const lpTxt = (id, key, attrs = {}) => { const n = el("input", { id, type: "text", value: draft.landing_page[key] ?? "", ...attrs }); n.addEventListener("input", () => { draft.landing_page[key] = n.value; dirty(); }); return n; };
    const confWarn = el("div", {});
    const paintWarn = () => confWarn.replaceChildren(draft.confirmation === "off" ? el("div", { class: "alert is-error", role: "note" }, el("div", {}, el("p", { class: "alert-title" }, "Without confirmation emails anyone can sign up any address"), el("p", { class: "prose-note" }, "Projects that inherit this get the bot check and the welcome email switched on. You can still turn confirmation on per project or per source."))) : "");
    paintWarn();

    const save = async (ev) => {
      const btn = ev?.currentTarget || null;
      const advanced = Boolean(btn && btn.closest("#in-advanced"));
      err.textContent = "";
      lpErr.textContent = "";
      if (btn) { btn.disabled = true; btn.setAttribute("aria-busy", "true"); }
      try {
        const res = await api("/instance", {
          method: "PATCH",
          body: {
            name: draft.name,
            public_url: draft.public_url,
            defaults: {
              daily_cap: draft.daily_cap,
              immediate_reserve: draft.immediate_reserve,
              default_connection_id: draft.default_connection_id || null,
              fallback_layout: draft.fallback_layout,
              confirmation: draft.confirmation,
              retention_days: draft.retention_days,
              important_complaint_threshold: draft.important_complaint_threshold,
              alert_email: draft.alert_email.trim() || null,
              landing_page: {
                enabled: draft.landing_page.enabled,
                title: draft.landing_page.title.trim() || null,
                text: draft.landing_page.text.trim() || null,
                show_subscribe: draft.landing_page.show_subscribe,
                show_manage: draft.landing_page.show_manage,
                show_docs: draft.landing_page.show_docs,
              },
            },
          },
        });
        clearDirty();
        if (res.warning) toast(res.warning, "info");
        toast("Instance saved.", "success");
        await loadInstance(true);
      } catch (ex) {
        const msg = errText(ex, "Could not save");
        if (advanced) lpErr.textContent = msg;
        else err.textContent = msg;
      } finally {
        if (btn && btn.isConnected) { btn.disabled = false; btn.removeAttribute("aria-busy"); }
      }
    };

    canvas.appendChild(row("NAME", el("div", { class: "form-grid measure" },
      el("div", { class: "form-grid-2" },
        fieldWrap("in-name", "Instance name", txt("in-name", "name", { maxlength: 120 }), "Shown in the admin and on the public landing page."),
        fieldWrap("in-url", "Public URL", txt("in-url", "public_url", { type: "url", placeholder: "https://bydel.example.com" }), "Links in email (confirm, manage, unsubscribe) start with this, unless a project has its own host. It wins over the deployment's SITE_ORIGIN."),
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
        ["Links in email", el("span", { class: "kv-val" }, el("span", { class: "mono" }, rt.emailLinkOrigin || rt.siteOrigin || "—"), el("span", { class: "kv-note" }, ORIGIN_SOURCE_WORDS[rt.emailLinkOriginSource] || ""))],
        ["SITE_ORIGIN (deployment)", el("span", { class: "kv-val" }, el("span", { class: "mono" }, rt.siteOriginSet === false ? "not set" : rt.siteOrigin || "—"), el("span", { class: "kv-note" }, rt.emailLinkOriginSource === "public_url" ? "Set in wrangler.jsonc or .dev.vars. Not used for links while the Public URL is set." : "Set in wrangler.jsonc or .dev.vars."))],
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

    // Collapsed Advanced section -> Public landing page (design 14.8)
    const lpFields = el("div", { class: "form-grid measure" },
      sectionHead("Public landing page", el("span", { class: "section-meta" }, "shown at /")),
      el("div", { class: "switch-row" },
        el("div", {},
          el("label", { class: "switch-row-title", for: "in-lp-enabled" }, "Show public landing page at /"),
          el("p", { class: "prose-note" }, "When turned off, / redirects to the resolved project's /subscribe page."),
        ),
        switchControl({ id: "in-lp-enabled", checked: draft.landing_page.enabled, label: "Show public landing page at /", onChange: (on) => { draft.landing_page.enabled = on; dirty(); } }),
      ),
      el("div", { class: "form-grid-2" },
        fieldWrap("in-lp-title", "Title", lpTxt("in-lp-title", "title", { maxlength: 120, placeholder: draft.name || "Bydel" }), "Plain text only (up to 120 characters). Leave blank to use the instance name."),
        fieldWrap("in-lp-text", "Line of text", lpTxt("in-lp-text", "text", { maxlength: 280, placeholder: "Subscribe for updates or manage your email preferences." }), "One short line of plain text (up to 280 characters)."),
      ),
      el("div", { class: "switch-row" },
        el("div", {},
          el("label", { class: "switch-row-title", for: "in-lp-sub" }, "Subscribe button"),
          el("p", { class: "prose-note" }, "Primary button linking to the resolved project's subscribe page."),
        ),
        switchControl({ id: "in-lp-sub", checked: draft.landing_page.show_subscribe, label: "Subscribe button", onChange: (on) => { draft.landing_page.show_subscribe = on; dirty(); } }),
      ),
      el("div", { class: "switch-row" },
        el("div", {},
          el("label", { class: "switch-row-title", for: "in-lp-manage" }, "Manage subscription link"),
          el("p", { class: "prose-note" }, "Links to the resolved project's subscription preferences flow."),
        ),
        switchControl({ id: "in-lp-manage", checked: draft.landing_page.show_manage, label: "Manage subscription link", onChange: (on) => { draft.landing_page.show_manage = on; dirty(); } }),
      ),
      el("div", { class: "switch-row" },
        el("div", {},
          el("label", { class: "switch-row-title", for: "in-lp-docs" }, "Docs link"),
          el("p", { class: "prose-note" }, "Links to /docs on this instance."),
        ),
        switchControl({ id: "in-lp-docs", checked: draft.landing_page.show_docs, label: "Docs link", onChange: (on) => { draft.landing_page.show_docs = on; dirty(); } }),
      ),
      el("p", { class: "prose-note" }, "Projects are private by default and only appear on the landing page when enabled in that project's settings. The \"Built with Bydel\" footer is always shown."),
      lpErr,
      el("div", { class: "composer-bar" }, el("button", { type: "button", class: "btn btn-sm", onClick: save }, "Save landing page")),
    );
    canvas.appendChild(row("MORE", el("details", { class: "plain-details", id: "in-advanced" },
      el("summary", { class: "caption" }, "Advanced"),
      lpFields,
    )));
  },
};

// --- API tokens (design 22.1 & 22.2) ------------------------------------------

const TOKEN_SCOPES = [
  ["read", "read — read-only configuration, stats and logs"],
  ["draft", "draft — read plus drafts, previews and test emails"],
  ["admin", "admin — full Admin API access including mass sends"],
];

const TOKEN_EXPIRIES = [
  ["2592000", "30 days"],
  ["7776000", "90 days"],
  ["31536000", "1 year"],
  ["", "No expiry"],
];

function fmtEpoch(sec) {
  if (sec === null || sec === undefined) return "—";
  return fmtDateTime(new Date(Number(sec) * 1000).toISOString());
}

function projectNameFor(projectId) {
  if (!projectId) return "All projects";
  const proj = (state.projects || []).find((p) => p.id === projectId);
  return proj ? `${proj.name} (${proj.id})` : projectId;
}

function scopeTag(scope) {
  return tag(scope, scope === "admin" ? "wait" : scope === "draft" ? "ok" : "muted");
}

function tokenStatusCell(t, nowSec) {
  if (t.revoked_at) {
    return el("div", {}, tag("revoked", "off"), el("div", { class: "cell-secondary mono" }, fmtEpoch(t.revoked_at)));
  }
  if (t.expires_at && t.expires_at <= nowSec) {
    return tag("expired", "wait");
  }
  return tag("active", "ok");
}

async function loadTokens(quiet = false) {
  const prev = state.data.tokens || {};
  await load("tokens", async () => {
    const [tokRes, pendRes] = await Promise.all([
      api("/tokens?include_revoked=1"),
      api("/cli-auth/pending").catch(() => ({ pending: [] })),
    ]);
    const tokens = tokRes.tokens || [];
    // The one-time plaintext panel goes away once its token is revoked (or gone): it is useless then.
    const keepNew = prev.newToken && tokens.some((t) => t.id === prev.newToken.record?.id && !t.revoked_at);
    return {
      tokens,
      pending: pendRes.pending || [],
      filter: prev.filter || "all",
      newToken: keepNew ? prev.newToken : null,
    };
  }, { quiet });
}

export const apiTokensScreen = {
  load: () => loadTokens(),
  title: () => "API tokens",
  render(canvas) {
    const d = state.data.tokens;
    canvas.appendChild(pageHeader(
      "AUTH",
      "API tokens",
      el("p", { class: "page-sub" }, "Scoped tokens for the Bydel CLI, scripts and agents. Plaintext is shown once on creation; Bydel stores only a SHA-256 hash."),
    ));
    if (!d) { canvas.appendChild(skeletonRows(3)); return; }
    if (d.error) { canvas.appendChild(errorRow("API tokens did not load.", d.error, () => loadTokens())); return; }

    if (d.newToken) {
      canvas.appendChild(row("ONCE", el("div", { class: "alert is-ok measure", role: "status" },
        el("div", { class: "stack" },
          el("p", { class: "alert-title" }, "Copy this token now. You will not see it again."),
          el("p", { class: "prose-note" }, `Created "${d.newToken.record.label}" (${d.newToken.record.scope}, ${projectNameFor(d.newToken.record.project_id)}). Store it somewhere safe before dismissing this notice.`),
          el("div", { class: "copy-field" },
            el("code", { class: "mono" }, d.newToken.token),
            el("button", { type: "button", class: "btn btn-sm", onClick: () => copyText(d.newToken.token, toast) }, "Copy"),
          ),
          el("div", { class: "btn-group" },
            el("button", { type: "button", class: "btn btn-ghost btn-sm", onClick: () => { d.newToken = null; render(); } }, "Dismiss"),
          ),
        ),
      ), { node: "live" }));
    }

    // Create token form
    const err = formError();
    const labelInput = el("input", { id: "tok-label", type: "text", required: true, maxlength: 120, placeholder: "CI deploy script", autocomplete: "off" });
    const scopeSelect = el("select", { id: "tok-scope" }, TOKEN_SCOPES.map(([v, text]) => el("option", { value: v, selected: v === "draft" }, text)));
    const projSelect = el("select", { id: "tok-project" },
      el("option", { value: "" }, "All projects (instance-wide)"),
      (state.projects || []).map((p) => el("option", { value: p.id }, `${p.name} (${p.id})`)),
    );
    const expSelect = el("select", { id: "tok-expires" }, TOKEN_EXPIRIES.map(([v, text]) => el("option", { value: v, selected: v === "7776000" }, text)));
    const createBtn = el("button", { type: "submit", class: "btn btn-primary" }, icon("plus"), "Create token");
    const createForm = el("form", { class: "form-grid measure" },
      el("div", { class: "form-grid-2" },
        fieldWrap("tok-label", "Label", labelInput, "A name to recognize where this token is used."),
        fieldWrap("tok-scope", "Scope", scopeSelect, "read for metrics, draft for previews/drafts, admin for full access."),
      ),
      el("div", { class: "form-grid-2" },
        fieldWrap("tok-project", "Project restriction", projSelect, "Optional. Limit this token to one project."),
        fieldWrap("tok-expires", "Expiry", expSelect, "Optional. Expired tokens stop working automatically."),
      ),
      err,
      el("div", { class: "composer-bar" }, createBtn),
    );
    createForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      err.textContent = "";
      const label = labelInput.value.trim();
      if (!label) { err.textContent = "Enter a label for the token."; labelInput.focus(); return; }
      createBtn.disabled = true;
      try {
        const res = await api("/tokens", {
          method: "POST",
          body: {
            label,
            scope: scopeSelect.value,
            project_id: projSelect.value || null,
            expires_in: expSelect.value ? Number(expSelect.value) : null,
          },
        });
        state.data.tokens.newToken = { token: res.token, record: res.record };
        toast("API token created.", "success");
        await loadTokens(true);
      } catch (ex) {
        err.textContent = errText(ex, "Could not create the token");
      } finally {
        createBtn.disabled = false;
      }
    });
    canvas.appendChild(row("NEW", createForm, { node: "live" }));

    // Token list
    const nowSec = Math.floor(Date.now() / 1000);
    const activeCount = d.tokens.filter((t) => !t.revoked_at).length;
    const revokedCount = d.tokens.length - activeCount;
    const filtered = d.filter === "active"
      ? d.tokens.filter((t) => !t.revoked_at)
      : d.filter === "revoked"
        ? d.tokens.filter((t) => Boolean(t.revoked_at))
        : d.tokens;

    const filterBar = el("div", { class: "stack" },
      sectionHead("Issued tokens", segmented({
        label: "Filter tokens",
        value: d.filter,
        small: true,
        options: [
          ["all", `All (${d.tokens.length})`],
          ["active", `Active (${activeCount})`],
          ["revoked", `Revoked (${revokedCount})`],
        ],
        onChange: (v) => { d.filter = v; render(); },
      })),
      filtered.length
        ? dataTable([
            ["Token", false, (t) => el("div", {}, el("div", { class: "cell-primary" }, t.label), el("div", { class: "cell-secondary mono" }, `${t.prefix}…`))],
            ["Scope", false, (t) => scopeTag(t.scope)],
            ["Project", false, (t) => el("span", { class: t.project_id ? "cell-mono" : "prose-note" }, projectNameFor(t.project_id))],
            ["Created", false, (t) => el("span", { class: "cell-mono" }, fmtEpoch(t.created_at))],
            ["Last used", false, (t) => el("span", { class: t.last_used_at ? "cell-mono" : "prose-note" }, t.last_used_at ? fmtEpoch(t.last_used_at) : "Never")],
            ["Expiry", false, (t) => el("span", { class: t.expires_at ? "cell-mono" : "prose-note" }, t.expires_at ? fmtEpoch(t.expires_at) : "No expiry")],
            ["Status", false, (t) => tokenStatusCell(t, nowSec)],
            ["", false, (t) => (t.revoked_at ? "" : confirmButton({
              label: "Revoke",
              prompt: `Revoke "${t.label}"?`,
              confirmLabel: "Revoke",
              small: true,
              onConfirm: async () => {
                try {
                  await api(`/tokens/${encodeURIComponent(t.id)}/revoke`, { method: "POST", body: {} });
                  if (state.data.tokens?.newToken?.record?.id === t.id) state.data.tokens.newToken = null;
                  toast(`Token "${t.label}" revoked.`, "success");
                  await loadTokens(true);
                } catch (ex) { toast(errText(ex, "Revoke failed"), "error"); }
              },
            }))],
          ], filtered, { caption: "Scoped admin API tokens" })
        : emptyState({
            title: d.tokens.length ? "No tokens in this view" : "No API tokens yet",
            body: d.tokens.length
              ? "Switch the filter above to see other tokens."
              : "Create a token above or sign in from the terminal with bydel login.",
          }),
    );
    canvas.appendChild(row(`${filtered.length}`, filterBar));

    // Pending CLI authorizations (device-code flow)
    const pendingContent = el("div", { class: "stack" },
      sectionHead("Pending CLI authorizations", el("span", { class: "section-meta" }, `${d.pending.length} waiting`)),
      d.pending.length
        ? el("p", { class: "prose-note" }, "Labels are supplied by the requesting client (unverified). Confirm the code matches your terminal before approving.")
        : null,
      d.pending.length
        ? dataTable([
            ["Code", false, (r) => el("span", { class: "cell-mono" }, r.user_code)],
            ["Label (client-supplied)", false, (r) => el("span", {}, String(r.label || "bydel CLI").slice(0, 80))],
            ["Scope", false, (r) => scopeTag(r.scope || "draft")],
            ["Project", false, (r) => el("span", { class: r.project_id ? "cell-mono" : "prose-note" }, projectNameFor(r.project_id))],
            ["Expires", false, (r) => el("span", { class: "cell-mono" }, fmtEpoch(r.expires_at))],
            ["", false, (r) => el("div", { class: "btn-group" },
              el("button", {
                type: "button",
                class: "btn btn-primary btn-sm",
                onClick: async (ev) => {
                  ev.currentTarget.disabled = true;
                  try {
                    await api("/cli-auth/device/approve", {
                      method: "POST",
                      body: {
                        user_code: r.user_code,
                        label: r.label || "bydel CLI",
                        scope: r.scope || "draft",
                        project_id: r.project_id || null,
                        expires_in: r.token_expires_in ?? null,
                      },
                    });
                    toast(`Approved CLI request ${r.user_code}.`, "success");
                    await loadTokens(true);
                  } catch (ex) {
                    toast(errText(ex, "Approval failed"), "error");
                    ev.currentTarget.disabled = false;
                  }
                },
              }, "Approve"),
              confirmButton({
                label: "Deny",
                prompt: `Deny ${r.user_code}?`,
                confirmLabel: "Deny",
                small: true,
                onConfirm: async () => {
                  try {
                    await api("/cli-auth/device/deny", { method: "POST", body: { user_code: r.user_code } });
                    toast(`Denied CLI request ${r.user_code}.`, "success");
                    await loadTokens(true);
                  } catch (ex) { toast(errText(ex, "Deny failed"), "error"); }
                },
              }),
            )],
          ], d.pending, { caption: "Pending CLI device authorizations" })
        : el("p", { class: "prose-note" }, "No pending CLI authorizations. Device-code requests from bydel login --no-browser appear here."),
    );
    canvas.appendChild(row("CLI", pendingContent, { node: d.pending.length ? "wait" : "idle" }));
  },
};

// --- People (per-person export and erasure, design 13) ------------------------

function personFilename(email) {
  const slug = String(email || "person").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "person";
  return `bydel-person-${slug}-${new Date().toISOString().slice(0, 10)}.json`;
}

function summarizeCounts(counts) {
  const parts = Object.entries(counts || {})
    .filter(([, v]) => Number(v) > 0)
    .map(([k, v]) => `${fmtNum(v)} ${k.replace(/_/g, " ")}`);
  return parts.length ? parts.join(" · ") : "none";
}

function renderPersonProject(p) {
  const sub = p.subscriber;
  const rows = [];
  if (sub) {
    rows.push(["Subscriber status", tag(sub.status || "unknown", sub.status === "subscribed" ? "ok" : sub.status === "pending" ? "wait" : "off")]);
    if (sub.name) rows.push(["Name", sub.name]);
    rows.push(["Channel", el("span", { class: "kv-val mono" }, sub.channel || "email")]);
    const consentParts = [p.consent?.method || sub.consent_method, p.consent?.source || sub.consent_source].filter(Boolean).join(" · ");
    if (consentParts) rows.push(["Consent", `${consentParts}${p.consent?.at ? ` (${fmtDateTime(p.consent.at)})` : ""}`]);
    if (sub.created_at) rows.push(["Added", fmtDateTime(sub.created_at)]);
  }
  if (p.topics?.length) rows.push(["Opted-out topics", p.topics.map((t) => t.label || t.category_id).join(", ")]);
  if (p.platforms?.length) rows.push(["Platforms", p.platforms.map((x) => x.platform).join(", ")]);
  if (p.installs?.length || p.install_events?.length) rows.push(["Installs", `${fmtNum(p.installs?.length || 0)} linked · ${fmtNum(p.install_events?.length || 0)} events`]);
  rows.push(["Messages", `${fmtNum(p.messages?.length || 0)} sent · ${fmtNum(p.delivery_events?.length || 0)} delivery events`]);
  if (p.sequence_enrollments?.length) rows.push(["Sequences", p.sequence_enrollments.map((s) => `${s.sequence_name || s.sequence_id} (${s.status || "enrolled"})`).join(", ")]);
  if (p.sequence_pacing?.length) rows.push(["Sequence pacing", `${fmtNum(p.sequence_pacing.length)} day records`]);
  if (p.reconfirm_recipients?.length) rows.push(["Re-confirmations", `${fmtNum(p.reconfirm_recipients.length)} records`]);
  if (p.outbox?.length) rows.push(["Outbox copies", `${fmtNum(p.outbox.length)} captured`]);
  if (p.suppressions?.length) rows.push(["Project suppressions", p.suppressions.map((s) => `${s.reason} (${fmtWhen(s.created_at)})`).join(", ")]);

  const recentMsgs = (p.messages || []).slice(0, 10);
  return el("div", { class: "panel stack" },
    sectionHead(p.project_name, el("span", { class: "section-meta" }, el("span", { class: "mono" }, p.project_id), " · ", tag(p.project_status || "active", p.project_status === "active" ? "ok" : p.project_status === "paused" ? "wait" : "off"))),
    kvList(rows, "kv-tight"),
    recentMsgs.length ? dataTable([
      ["When", false, (m) => el("span", { class: "cell-mono" }, fmtWhen(m.created_at))],
      ["Subject", false, (m) => m.subject || "(no subject)"],
      ["Category", false, (m) => el("span", { class: "cell-mono" }, m.category_id || "—")],
      ["Status", false, (m) => tag(m.status || "unknown", m.status === "delivered" ? "ok" : /bounce|fail|complain/.test(m.status || "") ? "fail" : "wait")],
    ], recentMsgs, { caption: `Messages in ${p.project_name}` }) : null,
  );
}

async function lookupPerson(rawEmail, { preserveErase = false } = {}) {
  const email = String(rawEmail || "").trim();
  const prevErase = preserveErase ? state.data.people?.eraseResult || null : null;
  state.data.people = { query: email, loading: true, error: null, result: null, eraseResult: prevErase };
  render();
  try {
    const res = await api(`/people/export?email=${encodeURIComponent(email)}`);
    state.data.people = { query: res.email || email, loading: false, error: null, result: res, eraseResult: prevErase };
    render();
  } catch (ex) {
    if (ex.status === 401) return;
    state.data.people = { query: email, loading: false, error: errText(ex, "Lookup failed"), result: null, eraseResult: prevErase };
    render();
  }
}

export const peopleScreen = {
  load: async () => {
    if (!state.data.people) state.data.people = { query: "", loading: false, error: null, result: null, eraseResult: null };
    render();
  },
  title: () => "People",
  render(canvas) {
    const d = state.data.people || { query: "", loading: false, error: null, result: null, eraseResult: null };
    canvas.appendChild(pageHeader(
      "DATA",
      "People",
      el("p", { class: "page-sub" }, "Look up everything Bydel holds about one email address across every project, export it as JSON, or erase it permanently."),
    ));

    // Lookup form
    const emailInput = el("input", {
      id: "pe-email",
      type: "email",
      required: true,
      maxlength: 254,
      value: d.query || "",
      placeholder: "person@example.com",
      autocomplete: "off",
    });
    const findErr = formError();
    const findForm = el("form", { class: "form-grid measure-sm" },
      el("div", { class: "test-bar" },
        el("label", { class: "field-label", for: "pe-email" }, "Email address"),
        emailInput,
        el("button", { type: "submit", class: "btn btn-primary btn-sm", disabled: d.loading }, d.loading ? "Looking up…" : "Look up"),
      ),
      findErr,
    );
    findForm.addEventListener("submit", (e) => {
      e.preventDefault();
      findErr.textContent = "";
      const val = emailInput.value.trim();
      if (!val || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) {
        findErr.textContent = "Enter a valid email address.";
        emailInput.focus();
        return;
      }
      lookupPerson(val);
    });
    canvas.appendChild(row("FIND", findForm, { node: "live" }));

    if (d.loading) { canvas.appendChild(skeletonRows(2)); return; }
    if (d.error) { canvas.appendChild(errorRow(d.error, "", () => lookupPerson(d.query))); return; }

    if (d.eraseResult) {
      canvas.appendChild(row("DONE", el("div", { class: "alert is-ok measure", role: "status" },
        el("div", { class: "stack" },
          el("p", { class: "alert-title" }, `Erased ${d.eraseResult.email}`),
          el("p", { class: "prose-note" }, d.eraseResult.note || "All personal data was removed. Only a keyed HMAC-SHA-256 hash remains so this address is never mailed again."),
          el("p", { class: "result-line" }, `Removed: ${summarizeCounts(d.eraseResult.totals)}`),
        ),
      ), { node: "live" }));
    }

    if (!d.result) {
      canvas.appendChild(row("INFO", emptyState({
        figure: "@",
        title: "Search by email address",
        body: "Enter an address above to inspect its subscriptions, consent records, messages and suppressions across every project.",
      })));
      return;
    }

    const res = d.result;
    const projects = res.projects || [];
    const globalSup = res.global?.suppressions || [];
    const hashedSup = res.global?.hashed_suppression || null;
    const hasAny = projects.length > 0 || globalSup.length > 0 || Boolean(hashedSup);
    const exportCopy = () => {
      const copy = { ...res };
      delete copy.ok;
      return copy;
    };

    const summaryHead = el("div", { class: "pane-pad stack" },
      sectionHead(
        res.email,
        el("div", { class: "btn-group" },
          el("span", { class: "section-meta" }, `exported ${fmtDateTime(res.exported_at)}`),
          el("button", { type: "button", class: "btn btn-sm", onClick: () => downloadJson(personFilename(res.email), exportCopy()) }, icon("download"), "Download JSON"),
        ),
      ),
      hashedSup ? el("div", { class: "alert", role: "note" },
        el("div", {},
          el("p", { class: "alert-title" }, "Keyed hash suppression on file"),
          el("p", { class: "prose-note" }, `This address was previously erased (${hashedSup.reason}, ${fmtDateTime(hashedSup.created_at)}). Only a keyed HMAC-SHA-256 hash is kept so it is never mailed again and new signups are silently accepted without storing anything.`),
        ),
      ) : null,
      globalSup.length ? el("div", { class: "stack" },
        el("h3", { class: "caption" }, "Instance-level suppressions"),
        dataTable([
          ["Reason", false, (s) => tag(s.reason, "fail")],
          ["Added", false, (s) => el("span", { class: "cell-mono" }, fmtDateTime(s.created_at))],
        ], globalSup, { caption: "Instance-level suppressions" }),
      ) : null,
    );

    const figs = el("div", { class: "figures" },
      figure({ value: fmtNum(res.totals?.projects ?? projects.length), label: "Projects" }),
      figure({ value: fmtNum(res.totals?.subscribers ?? 0), label: "Subscriptions", tone: (res.totals?.subscribers ?? 0) > 0 ? "ok" : "" }),
      figure({ value: fmtNum(res.totals?.messages ?? 0), label: "Messages", note: `${fmtNum(res.totals?.delivery_events ?? 0)} delivery events` }),
      figure({ value: fmtNum((res.totals?.suppressions ?? 0) + globalSup.length), label: "Suppressions", note: hashedSup ? "plus keyed hash" : "plaintext rows" }),
    );

    canvas.appendChild(row("DATA", el("div", {}, figs, summaryHead), { flush: true, node: hasAny ? "live" : "idle" }));

    if (!hasAny) {
      canvas.appendChild(row("0", emptyState({
        title: "No records found",
        body: `Bydel holds no subscriber rows, messages, or suppressions for ${res.email}.`,
      })));
    } else if (projects.length) {
      canvas.appendChild(row(`${projects.length}`, el("div", { class: "stack" }, projects.map(renderPersonProject))));
    }

    // Erase person section
    const confirmInput = el("input", {
      id: "pe-confirm",
      type: "email",
      required: true,
      maxlength: 254,
      placeholder: res.email,
      autocomplete: "off",
    });
    const eraseErr = formError();
    const eraseBtn = el("button", { type: "submit", class: "btn btn-danger", disabled: true }, "Erase permanently");
    confirmInput.addEventListener("input", () => {
      eraseBtn.disabled = confirmInput.value.trim().toLowerCase() !== res.email.toLowerCase();
    });
    const eraseForm = el("form", { class: "panel stack measure" },
      sectionHead("Erase this person", el("span", { class: "section-meta" }, "cannot be undone")),
      el("p", { class: "prose-note" }, "Erasing removes this address across every project: subscriber rows, messages, delivery events, sequence enrollments, outbox copies, and suppressions. Only a keyed HMAC-SHA-256 hash is kept so the address is never mailed again and future signups are silently accepted without storing anything. History records the erasure by hash, never by address."),
      fieldWrap("pe-confirm", `Type ${res.email} again to confirm`, confirmInput),
      eraseErr,
      el("div", { class: "composer-bar" }, eraseBtn),
    );
    eraseForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      eraseErr.textContent = "";
      const typed = confirmInput.value.trim();
      if (typed.toLowerCase() !== res.email.toLowerCase()) {
        eraseErr.textContent = "Type the exact email address to confirm erasure.";
        confirmInput.focus();
        return;
      }
      eraseBtn.disabled = true;
      try {
        const delRes = await api("/people/delete", { method: "POST", body: { email: res.email, confirm: typed } });
        state.data.people.eraseResult = delRes;
        toast(`Erased ${res.email}. Only a keyed hash remains.`, "success");
        await lookupPerson(res.email, { preserveErase: true });
      } catch (ex) {
        eraseErr.textContent = errText(ex, "Erasure failed");
        eraseBtn.disabled = false;
      }
    });
    canvas.appendChild(row("ERASE", eraseForm, { node: "error" }));
  },
};
