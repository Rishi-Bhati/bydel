// Bydel admin: per-project automated sequences (Q2, design/19-sequences.md).
// Talks to /api/admin/projects/<id>/sequences/* through papi(); the shell in admin.js routes here.

import {
  clearActiveRows,
  clearDirty,
  closeDrawer,
  confirmDiscard,
  currentProject,
  debounce,
  errText,
  fmtDateTime,
  fmtNum,
  fmtWhen,
  hasReleaseCategories,
  href,
  markDirty,
  navigate,
  papi,
  queryString,
  render,
  state,
} from "./core.js";
import { resolvedList } from "./screens-mail.js";
import {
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
  makeSelect,
  openDrawer,
  openModal,
  pageHeader,
  row,
  sectionHead,
  setEmailPreviewHtml,
  skeletonRows,
  switchControl,
  tag,
  toast,
  typeBadge,
} from "./ui.js";

const DAY_MINUTES = 24 * 60;

const TRIGGERS = [
  ["confirmed", "Subscriber confirmed", "Starts when a subscription becomes subscribed (confirmation click, or at once when confirmation is off)."],
  ["channel_changed", "Channel changed", "Starts when a subscriber changes their preferred channel."],
  ["topic_on", "Topic turned on", "Starts when a subscriber turns a topic on."],
  ["platform_seen", "New platform seen", "Starts when an app status ping reports a platform not seen before."],
  ["manual", "Manual only", "Enrolled by hand from this screen (one subscriber or a filtered group)."],
];

const TRIGGER_LABELS = Object.fromEntries(TRIGGERS.map(([k, label]) => [k, label]));
const TRIGGER_HINTS = Object.fromEntries(TRIGGERS.map(([k, _label, hint]) => [k, hint]));

const local = {
  listData: null,
  presets: null,
  categories: null,
  editor: null,
  enrollFilters: { status: "", query: "", page: 1 },
  enrollData: null,
};

export function resetSequencesScreens() {
  Object.assign(local, {
    listData: null,
    presets: null,
    categories: null,
    editor: null,
    enrollFilters: { status: "", query: "", page: 1 },
    enrollData: null,
  });
}

// --- Helpers ----------------------------------------------------------------

function parseJson(raw, fallback) {
  if (raw === null || raw === undefined || raw === "") return fallback;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function seqStatusTone(status) {
  if (status === "active") return "ok";
  if (status === "paused") return "wait";
  return "off";
}

function enrollStatusTone(status) {
  if (status === "active") return "ok";
  if (status === "paused") return "wait";
  if (status === "exited") return "fail";
  return "off";
}

function formatDelay(minutes) {
  const m = Number(minutes) || 0;
  if (m <= 0) return "At once";
  if (m % DAY_MINUTES === 0) {
    const d = m / DAY_MINUTES;
    return `${d} ${d === 1 ? "day" : "days"}`;
  }
  if (m % 60 === 0) {
    const h = m / 60;
    return `${h} ${h === 1 ? "hour" : "hours"}`;
  }
  return `${m} min`;
}

function decomposeDelay(minutes) {
  const m = Math.max(0, Number(minutes) || 0);
  if (m === 0) return { value: 0, unit: "days" };
  if (m % DAY_MINUTES === 0) return { value: m / DAY_MINUTES, unit: "days" };
  if (m % 60 === 0) return { value: m / 60, unit: "hours" };
  return { value: m, unit: "minutes" };
}

function composeDelay(value, unit) {
  const n = Math.max(0, Number(value) || 0);
  const mult = unit === "days" ? DAY_MINUTES : unit === "hours" ? 60 : 1;
  return Math.min(525_600, Math.round(n * mult));
}

function formatTriggerSummary(seq) {
  const filter = parseJson(seq.trigger_filter, null);
  if (seq.trigger === "channel_changed" && filter?.channel) return `channel_changed · ${filter.channel}`;
  if (seq.trigger === "topic_on" && filter?.topic) return `topic_on · ${filter.topic}`;
  if (seq.trigger === "platform_seen" && filter?.platform) return `platform_seen · ${filter.platform}`;
  return seq.trigger;
}

function formatPresetSpan(steps) {
  const total = (steps || []).reduce((acc, s) => acc + (Number(s.delay_minutes) || 0), 0);
  if (steps.length <= 1) return `${steps.length} step · ${formatDelay(total)}`;
  const endDays = Math.round(total / DAY_MINUTES);
  return `${steps.length} steps · ${endDays > 0 ? `Day 0 → Day ${endDays}` : formatDelay(total)}`;
}

function projectChannels(extra = []) {
  const configured = currentProject()?.config?.channels || [
    { id: "stable", label: "Stable releases" },
    { id: "beta", label: "Beta and stable" },
  ];
  const map = new Map(configured.map((c) => [c.id, c.label || c.id]));
  for (const id of extra) {
    if (id && !map.has(id)) map.set(id, id);
  }
  return [...map.entries()];
}

function projectPlatforms(extra = []) {
  const configured = currentProject()?.config?.platforms || ["linux", "windows", "android"];
  const list = [...new Set([...configured, "website", ...extra.filter(Boolean)])];
  return list.map((p) => [p, p]);
}

function eligibleCategories(includeId) {
  const cats = local.categories || [];
  const list = cats.filter((c) => c.type === "topic" || c.type === "important" || (includeId && c.id === includeId));
  if (includeId && !list.some((c) => c.id === includeId)) {
    list.push({ id: includeId, label: `${includeId} (missing)`, type: "topic" });
  }
  return list;
}

function topicCategories(includeId) {
  const cats = local.categories || [];
  const list = cats.filter((c) => c.type === "topic" || (includeId && c.id === includeId));
  if (includeId && !list.some((c) => c.id === includeId)) {
    list.push({ id: includeId, label: `${includeId} (missing)` });
  }
  return list;
}

function defaultStepCategoryId() {
  const cats = local.categories || [];
  const enabledTopic = cats.find((c) => c.type === "topic" && c.enabled);
  const anyEligible = cats.find((c) => (c.type === "topic" || c.type === "important") && c.enabled);
  const fallbackEligible = cats.find((c) => c.type === "topic" || c.type === "important");
  return enabledTopic?.id || anyEligible?.id || fallbackEligible?.id || "";
}

function seqErrorText(err, fallback) {
  const first = err?.data?.problems?.[0];
  if (first?.field) {
    const mapped = first.field.replace(/^steps\[(\d+)\]\./, (_, n) => `Step ${Number(n) + 1} `);
    return `${fallback} (${err?.code || "error"}). ${mapped}: ${first.message}`;
  }
  return errText(err, fallback);
}

async function ensureMeta() {
  const jobs = [];
  if (!local.categories) jobs.push(papi("/categories").then((r) => { local.categories = r.rows || []; state.categories = local.categories; }).catch(() => { local.categories = []; }));
  if (!local.presets) jobs.push(papi("/sequences/presets").then((r) => { local.presets = r.presets || []; }).catch(() => { local.presets = []; }));
  await Promise.all(jobs);
}

function visiblePresets(presets) {
  const list = presets || local.presets || [];
  if (hasReleaseCategories(local.categories || state.categories)) return list;
  return list.filter((p) => p.id !== "beta_onboarding" && p.trigger !== "channel_changed" && p.trigger !== "platform_seen");
}

async function refreshSequencesCount() {
  const pid = state.projectId;
  if (!pid) return;
  try {
    const res = await papi("/sequences");
    if (pid === state.projectId) state.counts.sequences = (res.rows || []).filter((s) => s.status !== "archived").length;
  } catch { /* ignore */ }
}

// --- Preset Copy Drawer -----------------------------------------------------

function openCopyPresetDrawer(presets, initialId, trigger) {
  const list = visiblePresets(presets);
  if (!list.length) { toast("No presets available.", "error"); return; }
  let chosenId = initialId && list.some((p) => p.id === initialId) ? initialId : list[0].id;
  const err = el("div", { class: "field-error", role: "alert" });
  const nameInput = el("input", { id: "cp-name", type: "text", maxlength: 120 });
  const idInput = el("input", { id: "cp-id", type: "text", maxlength: 64, pattern: "[a-z0-9][a-z0-9_-]{0,63}", placeholder: "Leave empty to auto-assign" });
  let status = "draft";

  const presetSel = makeSelect(
    "cp-preset",
    "Preset",
    chosenId,
    list.map((p) => [p.id, `${p.name} (${p.steps.length} ${p.steps.length === 1 ? "step" : "steps"})`]),
    (v) => {
      chosenId = v;
      const p = list.find((x) => x.id === v);
      if (p) nameInput.placeholder = p.name;
      descEl.textContent = p?.description || "";
    },
  );
  const first = list.find((x) => x.id === chosenId) || list[0];
  nameInput.placeholder = first.name;
  const descEl = el("p", { class: "prose-note" }, first.description);

  const form = el("form", { class: "form-grid" },
    presetSel,
    descEl,
    fieldWrap("cp-name", "Sequence name (optional)", nameInput, "Leave blank to keep the preset name."),
    fieldWrap("cp-id", "Sequence id (optional)", idInput, "Lowercase letters, digits, - and _. Auto-generated if blank."),
    makeSelect("cp-status", "Initial status", status, [["draft", "Draft (edit before turning on)"], ["active", "Active (starts enrolling immediately)"]], (v) => { status = v; }),
    err,
    el("div", { class: "btn-group" }, el("button", { type: "submit", class: "btn btn-primary" }, "Copy preset")),
  );

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    err.textContent = "";
    const submitBtn = form.querySelector("button[type=\"submit\"]");
    submitBtn.disabled = true;
    try {
      const body = { status };
      if (nameInput.value.trim()) body.name = nameInput.value.trim();
      if (idInput.value.trim()) body.id = idInput.value.trim().toLowerCase();
      const res = await papi(`/sequences/presets/${encodeURIComponent(chosenId)}/copy`, { method: "POST", body });
      toast(`Copied "${res.sequence.name}".`, "success");
      closeDrawer({ restoreFocus: false });
      await refreshSequencesCount();
      navigate(href("sequences", res.sequence.id));
    } catch (ex) {
      err.textContent = seqErrorText(ex, "Could not copy the preset");
    } finally {
      submitBtn.disabled = false;
    }
  });

  openDrawer("Copy a preset", el("div", { class: "stack" },
    el("p", { class: "prose-note" }, "Creates an independent sequence in this project that you can edit, preview, and test freely."),
    form,
  ), { trigger, eyebrow: "Sequence preset" });
}

async function copyPresetDirect(preset, btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await papi(`/sequences/presets/${encodeURIComponent(preset.id)}/copy`, { method: "POST", body: { status: "draft" } });
    toast(`Copied "${res.sequence.name}".`, "success");
    await refreshSequencesCount();
    navigate(href("sequences", res.sequence.id));
  } catch (ex) {
    toast(seqErrorText(ex, "Could not copy the preset"), "error");
    if (btn) btn.disabled = false;
  }
}

// --- List Screen ------------------------------------------------------------

export async function loadSequences() {
  local.listData = null;
  render();
  try {
    await ensureMeta();
    const res = await papi("/sequences");
    local.listData = res;
    state.counts.sequences = (res.rows || []).filter((s) => s.status !== "archived").length;
    render();
  } catch (err) {
    if (err.status !== 401) {
      local.listData = { error: err.code };
      render();
    }
  }
}

export function renderSequencesList(canvas) {
  const d = local.listData;
  const presets = visiblePresets(local.presets);
  const newBtn = el("button", { type: "button", class: "btn btn-primary", onClick: () => navigate(href("sequences", "new")) }, icon("plus"), "New sequence");
  const presetBtn = el("button", { type: "button", class: "btn", disabled: !d || Boolean(d.error) || !presets.length, onClick: (e) => openCopyPresetDrawer(presets, null, e.currentTarget) }, "Copy a preset");
  canvas.appendChild(pageHeader("FLOW", "Sequences", el("p", { class: "page-sub" }, "Automated email series sent on each subscriber's schedule after a trigger."), el("div", { class: "btn-group" }, presetBtn, newBtn)));

  if (!d) { canvas.appendChild(skeletonRows(2)); return; }
  if (d.error) { canvas.appendChild(errorRow("Sequences did not load.", d.error, loadSequences)); return; }

  const rows = d.rows || [];
  if (!rows.length) {
    canvas.appendChild(row("0", emptyState({
      title: "No sequences yet",
      body: "Copy one of the starting presets below or build a sequence from scratch.",
      action: newBtn,
    })));
  } else {
    const hasActive = rows.some((s) => s.status === "active");
    canvas.appendChild(row(`${rows.length}`, dataTable([
      ["Sequence", false, (s) => el("div", {},
        el("div", { class: "cell-primary" }, s.name, s.allow_reentry === 1 ? el("span", { class: "chip" }, "re-entry") : null),
        el("div", { class: "cell-secondary mono" }, s.id))],
      ["Trigger", false, (s) => el("span", { class: "cell-mono" }, formatTriggerSummary(s))],
      ["Steps", true, (s) => fmtNum(s.step_count)],
      ["Enrollments", false, (s) => el("div", {},
        el("div", { class: "mono small" },
          s.paused_enrollments > 0
            ? `${fmtNum(s.active_enrollments)} active · ${fmtNum(s.paused_enrollments)} paused`
            : `${fmtNum(s.active_enrollments)} active`),
        el("div", { class: "cell-secondary" }, `${fmtNum(s.finished_enrollments)} done · ${fmtNum(s.exited_enrollments)} exited`))],
      ["Status", false, (s) => tag(s.status, seqStatusTone(s.status))],
      ["Updated", true, (s) => fmtWhen(s.updated_at)],
    ], rows, { onRowClick: (s) => navigate(href("sequences", s.id)), caption: "Sequences" }), { node: hasActive ? "live" : "idle" }));
  }

  if (presets.length) {
    canvas.appendChild(row("PRESET", el("div", { class: "stack" },
      sectionHead("Starting presets", el("span", { class: "section-meta" }, "copy and edit")),
      el("div", { class: "choice-grid" }, presets.map((p) => el("article", { class: "seq-preset-card" },
        el("div", { class: "stack-sm" },
          el("div", { class: "seq-preset-head" },
            el("h3", { class: "seq-preset-title" }, p.name),
            el("span", { class: "chip" }, p.trigger),
          ),
          el("p", { class: "prose-note" }, p.description),
        ),
        el("div", { class: "seq-preset-foot" },
          el("span", { class: "section-meta" }, formatPresetSpan(p.steps)),
          el("button", { type: "button", class: "btn btn-sm", onClick: (e) => copyPresetDirect(p, e.currentTarget) }, "Copy preset"),
        ),
      ))),
    )));
  }
}

// --- Detail / Editor Screen -------------------------------------------------

function normalizeStepDraft(s) {
  const cond = parseJson(s.conditions, {});
  return {
    delay_minutes: Number(s.delay_minutes) || 0,
    category_id: s.category_id || defaultStepCategoryId(),
    subject: s.subject || "",
    preheader: s.preheader || "",
    body_md: s.body_md || "",
    conditions: cond && typeof cond === "object" && !Array.isArray(cond) ? { ...cond } : {},
  };
}

function serializeConditions(cond) {
  if (!cond || typeof cond !== "object") return null;
  const out = {};
  if (typeof cond.subscribed === "boolean") out.subscribed = cond.subscribed;
  for (const k of ["channel", "channel_not", "platform", "platform_not", "topic"]) {
    if (typeof cond[k] === "string" && cond[k].trim()) out[k] = cond[k].trim().toLowerCase();
  }
  return Object.keys(out).length ? out : null;
}

function serializeTriggerFilter(trigger, filter) {
  if (!filter || typeof filter !== "object") return null;
  if (trigger === "channel_changed" && filter.channel) return { channel: filter.channel };
  if (trigger === "topic_on" && filter.topic) return { topic: filter.topic };
  if (trigger === "platform_seen" && filter.platform) return { platform: filter.platform };
  return null;
}

export async function loadSequenceDetail(param) {
  await ensureMeta();
  if (param === "new") {
    clearDirty();
    local.enrollData = null;
    local.enrollFilters = { status: "", query: "", page: 1 };
    local.editor = {
      isNew: true,
      id: "",
      idTouched: false,
      sequence: {
        id: "",
        name: "",
        trigger: "confirmed",
        trigger_filter: {},
        exit_channels: [],
        allow_reentry: false,
        status: "draft",
      },
      steps: [
        {
          delay_minutes: 0,
          category_id: defaultStepCategoryId(),
          subject: "",
          preheader: "",
          body_md: "",
          conditions: { subscribed: true },
        },
      ],
      stats: [],
      selectedStepIdx: 0,
      dirty: false,
      testTo: "",
      testResult: null,
      error: null,
    };
    render();
    return;
  }

  local.editor = null;
  local.enrollData = null;
  local.enrollFilters = { status: "", query: "", page: 1 };
  render();
  try {
    const res = await papi(`/sequences/${encodeURIComponent(param)}`);
    const seq = res.sequence;
    const steps = (res.steps || []).map(normalizeStepDraft);
    local.editor = {
      isNew: false,
      id: seq.id,
      idTouched: true,
      sequence: {
        ...seq,
        trigger_filter: parseJson(seq.trigger_filter, {}) || {},
        exit_channels: parseJson(seq.exit_channels, []) || [],
        allow_reentry: seq.allow_reentry === 1,
      },
      steps,
      stats: res.stats || [],
      selectedStepIdx: 0,
      dirty: false,
      testTo: "",
      testResult: null,
      error: null,
    };
    clearDirty();
    render();
    await loadEnrollments();
  } catch (err) {
    if (err.status !== 401) {
      local.editor = { error: err.code };
      render();
    }
  }
}

async function loadEnrollments() {
  const ed = local.editor;
  if (!ed || ed.isNew || !ed.sequence?.id) return;
  try {
    const f = local.enrollFilters;
    let res = await papi(`/sequences/${encodeURIComponent(ed.sequence.id)}/enrollments${queryString({ status: f.status, query: f.query, page: f.page, limit: 25 })}`);
    if (f.page > 1 && (!res.rows || !res.rows.length) && res.total > 0) {
      f.page = Math.max(1, Math.ceil(res.total / (res.limit || 25)));
      res = await papi(`/sequences/${encodeURIComponent(ed.sequence.id)}/enrollments${queryString({ status: f.status, query: f.query, page: f.page, limit: 25 })}`);
    }
    local.enrollData = res;
    renderEnrollmentsSection();
  } catch (err) {
    if (err.status !== 401) {
      local.enrollData = { error: err.code };
      renderEnrollmentsSection();
    }
  }
}

function openDeleteSequenceModal(seq) {
  let mode = "finish";
  const body = el("div", { class: "stack" },
    el("p", { class: "prose-note" }, `Deleting "${seq.name}" archives it so no new subscribers enroll. Choose what happens to subscribers who are mid-sequence:`),
    el("div", { class: "form-grid", role: "radiogroup", "aria-label": "Mid-sequence subscribers" },
      el("label", { class: "choice" },
        el("input", { type: "radio", name: "seq-del-mode", value: "finish", checked: true, onChange: () => { mode = "finish"; } }),
        el("span", { class: "choice-body" },
          el("span", { class: "choice-title" }, "Finish remaining steps"),
          el("span", { class: "prose-note" }, "Current active and paused subscribers continue until they finish or exit."),
        ),
      ),
      el("label", { class: "choice" },
        el("input", { type: "radio", name: "seq-del-mode", value: "stop", onChange: () => { mode = "stop"; } }),
        el("span", { class: "choice-body" },
          el("span", { class: "choice-title" }, "Stop everyone now"),
          el("span", { class: "prose-note" }, "Exits every active and paused enrollment immediately."),
        ),
      ),
    ),
  );

  openModal({
    title: "Delete sequence?",
    body,
    actions: [
      { label: "Cancel", onClick: (close) => close() },
      {
        label: "Delete sequence",
        kind: "danger",
        onClick: async (close) => {
          try {
            const res = await papi(`/sequences/${encodeURIComponent(seq.id)}?mode=${mode}`, { method: "DELETE" });
            close();
            clearDirty();
            toast(mode === "stop" ? `Sequence deleted; ${fmtNum(res.stopped_enrollments)} stopped.` : "Sequence archived to finish existing runs.", "success");
            await refreshSequencesCount();
            await loadSequenceDetail(seq.id);
          } catch (ex) {
            toast(seqErrorText(ex, "Could not delete sequence"), "error");
          }
        },
      },
    ],
  });
}

function openManualEnrollDrawer(seq, trigger) {
  let searchQ = "";
  let candidates = null;
  let searchErr = "";
  const groupFilter = { channel: "", platform: "", consent_method: "", limit: 500 };

  const searchSlot = el("div", { class: "stack-sm" });
  const groupResult = el("div", { class: "result-line", "aria-live": "polite" });

  const paintCandidates = () => {
    if (searchErr) { searchSlot.replaceChildren(el("p", { class: "field-error" }, searchErr)); return; }
    if (!candidates) { searchSlot.replaceChildren(el("p", { class: "prose-note" }, "Loading subscribed members…")); return; }
    if (!candidates.length) { searchSlot.replaceChildren(el("p", { class: "prose-note" }, "No subscribed people match.")); return; }
    searchSlot.replaceChildren(el("div", {}, candidates.map((s) => el("div", { class: "seq-enroll-pick" },
      el("div", { class: "seq-enroll-pick-meta" },
        el("span", { class: "mono small" }, s.email),
        el("span", { class: "cell-secondary" }, `${s.name ? `${s.name} · ` : ""}${s.channel} · ${s.consent_method}`),
      ),
      el("button", {
        type: "button",
        class: "btn btn-sm",
        onClick: async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          try {
            const res = await papi(`/sequences/${encodeURIComponent(seq.id)}/enrollments`, { method: "POST", body: { subscriber_id: s.id } });
            if (res.enrolled > 0) {
              toast(`Enrolled ${s.email}.`, "success");
              btn.textContent = "Enrolled";
            } else {
              toast(`${s.email} was skipped (already active or re-entry off).`, "info");
              btn.textContent = "Skipped";
            }
            await loadEnrollments();
            await refreshSequencesCount();
          } catch (ex) {
            toast(seqErrorText(ex, "Could not enroll subscriber"), "error");
            btn.disabled = false;
          }
        },
      }, "Enroll"),
    ))));
  };

  const fetchCandidates = async () => {
    candidates = null;
    searchErr = "";
    paintCandidates();
    try {
      const res = await papi(`/subscribers${queryString({ status: "subscribed", query: searchQ, limit: 8 })}`);
      candidates = res.rows || [];
    } catch (ex) {
      searchErr = seqErrorText(ex, "Search failed");
    }
    paintCandidates();
  };

  const searchInput = el("input", {
    id: "enr-pick-search",
    type: "search",
    placeholder: "Email or name",
    onInput: debounce((e) => { searchQ = e.target.value.trim(); fetchCandidates(); }, 250),
  });

  const releaseMode = hasReleaseCategories(local.categories || state.categories);
  const groupForm = el("form", { class: "form-grid" },
    releaseMode ? el("div", { class: "form-grid-2" },
      makeSelect("enr-f-channel", "Channel", groupFilter.channel, [["", "Any channel"], ...projectChannels()], (v) => { groupFilter.channel = v; }),
      makeSelect("enr-f-platform", "Platform", groupFilter.platform, [["", "Any platform"], ...projectPlatforms()], (v) => { groupFilter.platform = v; }),
    ) : null,
    el("div", { class: "form-grid-2" },
      makeSelect("enr-f-consent", "Consent method", groupFilter.consent_method, [
        ["", "Any consent"],
        ["double_opt_in", "double_opt_in"],
        ["single_opt_in", "single_opt_in"],
        ["imported", "imported"],
        ["admin", "admin"],
      ], (v) => { groupFilter.consent_method = v; }),
      fieldWrap("enr-f-limit", "Max subscribers", el("input", {
        id: "enr-f-limit",
        type: "number",
        min: 1,
        max: 1000,
        value: groupFilter.limit,
        onInput: (e) => { groupFilter.limit = Math.min(1000, Math.max(1, Number(e.target.value) || 500)); },
      })),
    ),
    el("div", { class: "btn-group" },
      el("button", { type: "submit", class: "btn btn-primary" }, "Enroll matching group"),
    ),
    groupResult,
  );

  groupForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = groupForm.querySelector("button[type=\"submit\"]");
    btn.disabled = true;
    groupResult.textContent = "Enrolling…";
    try {
      const filter = {};
      if (groupFilter.channel) filter.channel = groupFilter.channel;
      if (groupFilter.platform) filter.platform = groupFilter.platform;
      if (groupFilter.consent_method) filter.consent_method = groupFilter.consent_method;
      const res = await papi(`/sequences/${encodeURIComponent(seq.id)}/enrollments`, {
        method: "POST",
        body: { filter, limit: groupFilter.limit },
      });
      const msg = `Enrolled ${fmtNum(res.enrolled)}, skipped ${fmtNum(res.skipped)}.`;
      groupResult.textContent = msg;
      toast(msg, "success");
      await loadEnrollments();
      await refreshSequencesCount();
    } catch (ex) {
      groupResult.textContent = seqErrorText(ex, "Group enroll failed");
    } finally {
      btn.disabled = false;
    }
  });

  openDrawer("Enroll subscribers", [
    el("section", { class: "drawer-section" },
      el("h3", { class: "caption" }, "One subscriber"),
      el("p", { class: "prose-note" }, "Pick an active, subscribed person to start at Step 1."),
      fieldWrap("enr-pick-search", "Find subscriber", searchInput),
      searchSlot,
    ),
    el("section", { class: "drawer-section" },
      el("h3", { class: "caption" }, "Filtered group"),
      el("p", { class: "prose-note" }, "Enroll all matching subscribed, non-suppressed people who are not already active in this sequence."),
      groupForm,
    ),
  ], { trigger, eyebrow: seq.name });

  fetchCandidates();
}

function buildStepPreviewPane() {
  const frame = emailPreviewFrame("Step email preview");
  const meta = el("div", { class: "preview-meta" });
  const status = el("span", { class: "section-meta", "aria-live": "polite" }, "preview");
  const text = el("pre", { class: "plain-pre" }, "");
  const pane = el("div", { id: "seq-step-preview", class: "pane editor-preview" },
    sectionHead(el("span", {}, "Live preview"), status),
    meta,
    frame,
    el("details", { class: "plain-details" }, el("summary", { class: "caption" }, "Plain-text version"), text),
  );
  return {
    pane,
    set(res) {
      setEmailPreviewHtml(frame, res.html || "");
      text.textContent = res.text || "";
      meta.replaceChildren(
        el("div", { class: "stack-sm" },
          el("p", { class: "preview-subject" }, res.subject || "(no subject)"),
          res.preheader ? el("p", { class: "prose-note" }, res.preheader) : null,
          resolvedList(res.resolved),
        ),
      );
      status.textContent = "up to date";
    },
    busy() { status.textContent = "rendering…"; },
    fail(code) { status.textContent = `preview failed (${code})`; },
    empty(note = "no step") {
      setEmailPreviewHtml(frame, "");
      text.textContent = "";
      meta.replaceChildren();
      status.textContent = note;
    },
  };
}

function renderEnrollmentsSection() {
  const slot = document.getElementById("seq-enroll-slot");
  const ed = local.editor;
  if (!slot || !ed || ed.isNew) return;
  const seq = ed.sequence;
  const d = local.enrollData;
  const f = local.enrollFilters;

  if (!d) { slot.replaceChildren(skeletonRows(1)); return; }
  if (d.error) { slot.replaceChildren(errorRow("Enrollments did not load.", d.error, loadEnrollments)); return; }

  const rows = d.rows || [];
  if (!rows.length) {
    const hasFilter = Boolean(f.status || f.query);
    slot.replaceChildren(emptyState(hasFilter
      ? {
          title: "No enrollments match these filters",
          body: "Clear the status or search filter to see everyone.",
          action: el("button", { type: "button", class: "btn btn-sm", onClick: () => { local.enrollFilters = { status: "", query: "", page: 1 }; render(); loadEnrollments(); } }, "Clear filters"),
        }
      : {
          title: "No enrollments yet",
          body: seq.status === "active"
            ? "People enter automatically on the trigger, or you can enroll subscribers by hand."
            : "Activate the sequence to start enrolling subscribers.",
        }));
    return;
  }

  const totalSteps = ed.steps.length;
  const table = dataTable([
    ["Subscriber", false, (e) => el("div", {},
      el("div", { class: "cell-primary mono" }, e.email),
      e.name ? el("div", { class: "cell-secondary" }, e.name) : null)],
    ["Status", false, (e) => el("div", {},
      tag(e.status, enrollStatusTone(e.status)),
      e.end_reason && e.status === "exited" ? el("div", { class: "cell-secondary mono" }, e.end_reason) : null)],
    ["Progress", false, (e) => el("span", { class: "cell-mono" },
      `Step ${e.current_step}/${totalSteps}${e.run_number > 1 ? ` · run #${e.run_number}` : ""}`)],
    ["Next due / Ended", false, (e) => el("span", { class: "cell-mono" },
      fmtDateTime(e.status === "active" || e.status === "paused" ? e.next_due_at : e.ended_at))],
    ["", false, (e) => (e.status === "active" || e.status === "paused"
      ? confirmButton({
          label: "Remove",
          prompt: `Remove ${e.email}?`,
          confirmLabel: "Remove",
          small: true,
          onConfirm: async () => {
            try {
              await papi(`/sequences/${encodeURIComponent(seq.id)}/enrollments/${encodeURIComponent(e.subscriber_id)}`, { method: "DELETE" });
              toast(`Removed ${e.email} from sequence.`, "success");
              await loadEnrollments();
              await refreshSequencesCount();
            } catch (ex) {
              toast(seqErrorText(ex, "Could not remove subscriber"), "error");
            }
          },
        })
      : el("span", { class: "muted small" }, "—"))],
  ], rows, { caption: "Sequence enrollments" });

  const totalPages = Math.max(1, Math.ceil((d.total || 0) / (d.limit || 25)));
  const pager = el("nav", { class: "pager", "aria-label": "Enrollment pages" },
    el("span", {}, `Page ${d.page} of ${totalPages} · ${fmtNum(d.total)} total`),
    el("div", { class: "btn-group" },
      el("button", { type: "button", class: "btn btn-sm", disabled: d.page <= 1, onClick: () => { f.page -= 1; loadEnrollments(); } }, "Previous"),
      el("button", { type: "button", class: "btn btn-sm", disabled: d.page >= totalPages, onClick: () => { f.page += 1; loadEnrollments(); } }, "Next"),
    ),
  );
  slot.replaceChildren(table, pager);
}

export function renderSequenceDetail(canvas) {
  const ed = local.editor;
  if (!ed) {
    canvas.appendChild(pageHeader("FLOW", "Sequence", el("p", { class: "page-sub" }, "Loading…"), el("a", { class: "btn-link", href: href("sequences") }, "All sequences"), { eyebrow: "Sequence" }));
    canvas.appendChild(skeletonRows(3));
    return;
  }
  if (ed.error) {
    canvas.appendChild(pageHeader("FLOW", "Sequence", el("p", { class: "page-sub" }, "Could not load"), el("a", { class: "btn-link", href: href("sequences") }, "All sequences"), { eyebrow: "Sequence" }));
    canvas.appendChild(errorRow("The sequence did not load.", ed.error, () => loadSequenceDetail(state.route.param)));
    return;
  }

  const seq = ed.sequence;
  const isNew = ed.isNew;
  const locked = seq.status === "archived";
  const steps = ed.steps;
  if (ed.selectedStepIdx >= steps.length) ed.selectedStepIdx = Math.max(0, steps.length - 1);
  const stepIdx = ed.selectedStepIdx;
  const step = steps[stepIdx] || null;
  const setupErr = el("div", { class: "field-error", role: "alert" });
  const stepErr = el("div", { class: "field-error", role: "alert" });
  const setFormError = (msg) => {
    setupErr.textContent = msg;
    stepErr.textContent = msg;
  };

  const dirtyLabels = [];
  const markSeqDirty = () => {
    ed.dirty = true;
    markDirty("sequence edits");
    for (const n of dirtyLabels) n.textContent = "unsaved edits";
  };

  const saveSequence = async () => {
    setFormError("");
    if (!seq.name.trim()) {
      setFormError("Sequence name is required.");
      document.getElementById("seq-name")?.focus();
      throw new Error("validation");
    }
    const payload = {
      name: seq.name.trim(),
      trigger: seq.trigger,
      trigger_filter: serializeTriggerFilter(seq.trigger, seq.trigger_filter),
      exit_channels: seq.exit_channels.length ? seq.exit_channels : null,
      allow_reentry: Boolean(seq.allow_reentry),
      steps: steps.map((s) => ({
        delay_minutes: Math.max(0, Number(s.delay_minutes) || 0),
        category_id: s.category_id,
        subject: s.subject,
        preheader: s.preheader || "",
        body_md: s.body_md,
        conditions: serializeConditions(s.conditions),
      })),
    };
    if (isNew) {
      if (ed.id.trim()) payload.id = ed.id.trim().toLowerCase();
      const created = await papi("/sequences", { method: "POST", body: payload });
      ed.dirty = false;
      clearDirty();
      await refreshSequencesCount();
      history.replaceState(null, "", href("sequences", created.sequence.id));
      state.lastHash = location.hash;
      state.route = { ...state.route, param: created.sequence.id };
      await loadSequenceDetail(created.sequence.id);
      return created.sequence.id;
    }
    await papi(`/sequences/${encodeURIComponent(seq.id)}`, { method: "PATCH", body: payload });
    ed.dirty = false;
    clearDirty();
    await refreshSequencesCount();
    await loadSequenceDetail(seq.id);
    return seq.id;
  };

  const runLifecycle = async (action, label) => {
    try {
      if (action === "activate" && ed.dirty) await saveSequence();
      else if (ed.dirty) {
        if (!(await confirmDiscard())) return;
        ed.dirty = false;
        clearDirty();
      }
      const res = await papi(`/sequences/${encodeURIComponent(seq.id)}/${action}`, { method: "POST", body: {} });
      toast(
        action === "pause"
          ? `Sequence paused (${fmtNum(res.paused_enrollments)} enrollments paused).`
          : action === "resume"
            ? `Sequence resumed (${fmtNum(res.resumed_enrollments)} enrollments shifted).`
            : `${label}.`,
        "success",
      );
      await refreshSequencesCount();
      await loadSequenceDetail(seq.id);
    } catch (ex) {
      if (ex.message !== "validation") {
        const msg = seqErrorText(ex, `Could not ${action}`);
        setFormError(msg);
        toast(msg, "error");
      }
    }
  };

  // --- Header --------------------------------------------------------------
  const dailyCap = currentProject()?.config?.sequences?.daily_cap_per_subscriber ?? 1;
  const pacingWords = dailyCap > 0 ? `max ${dailyCap}/person/day` : "daily cap off";
  const subHead = el("p", { class: "page-sub" },
    tag(seq.status, seqStatusTone(seq.status)),
    seq.id ? el("span", { class: "chip" }, seq.id) : null,
    el("span", { class: "chip is-muted" }, pacingWords),
  );
  const headActions = el("div", { class: "btn-group" },
    !isNew && seq.status === "draft" ? el("button", { type: "button", class: "btn btn-signal", onClick: () => runLifecycle("activate", "Sequence activated") }, "Activate") : null,
    !isNew && seq.status === "active" ? el("button", { type: "button", class: "btn", onClick: () => runLifecycle("pause", "Sequence paused") }, "Pause") : null,
    !isNew && seq.status === "paused" ? el("button", { type: "button", class: "btn btn-signal", onClick: () => runLifecycle("resume", "Sequence resumed") }, "Resume") : null,
    !isNew && !locked ? el("button", { type: "button", class: "btn btn-danger", onClick: () => openDeleteSequenceModal(seq) }, "Delete") : null,
    el("a", { class: "btn-link", href: href("sequences") }, "All sequences"),
  );

  canvas.appendChild(pageHeader(isNew ? "NEW" : "FLOW", isNew ? "New sequence" : (seq.name || seq.id), subHead, headActions, { eyebrow: "Sequence" }));

  if (locked) {
    canvas.appendChild(row("NOTE", el("div", { class: "alert" },
      el("div", {},
        el("p", { class: "alert-title" }, "This sequence is archived"),
        el("p", { class: "prose-note" }, "No new subscribers can enroll. Any enrollments left in finish mode keep running until they complete; editing is locked."),
      ),
    )));
  }

  // --- Row 1: SETUP (name, trigger, trigger_filter, exits, allow_reentry) --
  const nameInput = el("input", {
    id: "seq-name",
    type: "text",
    value: seq.name,
    maxlength: 120,
    disabled: locked,
    placeholder: "Welcome series",
  });
  const idInput = isNew
    ? el("input", {
        id: "seq-id",
        type: "text",
        value: ed.id,
        maxlength: 64,
        pattern: "[a-z0-9][a-z0-9_-]{0,63}",
        placeholder: "welcome-series (optional)",
        onInput: (e) => { ed.idTouched = true; ed.id = e.target.value; markSeqDirty(); },
      })
    : null;
  nameInput.addEventListener("input", () => {
    seq.name = nameInput.value;
    if (isNew && !ed.idTouched) {
      ed.id = nameInput.value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
      if (idInput) idInput.value = ed.id;
    }
    markSeqDirty();
  });

  const filterSlot = el("div", {});
  const triggerHint = el("p", { class: "field-hint" }, TRIGGER_HINTS[seq.trigger] || "");
  const paintTriggerFilter = () => {
    triggerHint.textContent = TRIGGER_HINTS[seq.trigger] || "";
    if (seq.trigger === "channel_changed") {
      const val = seq.trigger_filter?.channel || "";
      filterSlot.replaceChildren(makeSelect("seq-tf-channel", "Filter to channel", val, [["", "Any channel change"], ...projectChannels(val ? [val] : [])], (v) => {
        seq.trigger_filter = v ? { channel: v } : {};
        markSeqDirty();
      }));
    } else if (seq.trigger === "topic_on") {
      const val = seq.trigger_filter?.topic || "";
      filterSlot.replaceChildren(makeSelect("seq-tf-topic", "Filter to topic", val, [["", "Any topic"], ...topicCategories(val).map((c) => [c.id, c.label])], (v) => {
        seq.trigger_filter = v ? { topic: v } : {};
        markSeqDirty();
      }));
    } else if (seq.trigger === "platform_seen") {
      const val = seq.trigger_filter?.platform || "";
      filterSlot.replaceChildren(makeSelect("seq-tf-platform", "Filter to platform", val, [["", "Any platform"], ...projectPlatforms(val ? [val] : [])], (v) => {
        seq.trigger_filter = v ? { platform: v } : {};
        markSeqDirty();
      }));
    } else {
      filterSlot.replaceChildren(el("div", { class: "field" },
        el("span", { class: "field-label" }, "Trigger filter"),
        el("p", { class: "prose-note" }, seq.trigger === "manual" ? "Manual sequences do not auto-enroll on events." : "Fires for every confirmed subscription."),
      ));
    }
    if (locked) {
      const sel = filterSlot.querySelector("select");
      if (sel) sel.disabled = true;
    }
  };
  paintTriggerFilter();

  const releaseMode = hasReleaseCategories(local.categories || state.categories);
  const availableTriggers = TRIGGERS.filter(([v]) => releaseMode || (v !== "channel_changed" && v !== "platform_seen") || seq.trigger === v);
  const triggerSel = el("select", {
    id: "seq-trigger",
    disabled: locked,
    onChange: (e) => {
      seq.trigger = e.target.value;
      seq.trigger_filter = {};
      markSeqDirty();
      paintTriggerFilter();
    },
  }, availableTriggers.map(([v, label]) => el("option", { value: v, selected: seq.trigger === v }, label)));

  const exitChannels = projectChannels(seq.exit_channels);
  const exitFieldset = el("fieldset", { class: "fieldset" },
    el("legend", { class: "field-label" }, "Exit on channel switch"),
    el("div", { class: "check-group" }, exitChannels.map(([cid, label]) =>
      el("label", { class: "check-inline" },
        el("input", {
          type: "checkbox",
          checked: seq.exit_channels.includes(cid),
          disabled: locked,
          onChange: (e) => {
            if (e.target.checked) {
              if (!seq.exit_channels.includes(cid)) seq.exit_channels.push(cid);
            } else {
              seq.exit_channels = seq.exit_channels.filter((x) => x !== cid);
            }
            markSeqDirty();
          },
        }),
        `${label} (${cid})`,
      ))),
    el("p", { class: "field-hint" }, "Unsubscribing or address suppression always exits the sequence immediately."),
  );

  const reentrySwitch = switchControl({
    id: "seq-reentry",
    checked: seq.allow_reentry,
    label: "Allow re-entry",
    onChange: (on) => {
      if (locked) return;
      seq.allow_reentry = on;
      markSeqDirty();
    },
  });
  if (locked) reentrySwitch.disabled = true;

  canvas.appendChild(row("SETUP", el("div", { class: "form-grid measure" },
    isNew
      ? el("div", { class: "form-grid-2" }, fieldWrap("seq-name", "Name", nameInput), fieldWrap("seq-id", "Sequence id", idInput, "Lowercase letters, digits, - and _."))
      : fieldWrap("seq-name", "Name", nameInput),
    el("div", { class: "form-grid-2" },
      fieldWrap("seq-trigger", "Trigger", triggerSel, triggerHint),
      filterSlot,
    ),
    releaseMode || seq.exit_channels.length ? exitFieldset : null,
    el("div", { class: "switch-row" },
      el("div", {},
        el("label", { class: "switch-row-title", for: "seq-reentry" }, "Allow re-entry"),
        el("p", { class: "prose-note" }, "When on, a subscriber who finished or exited can re-enter on a future trigger. Never runs twice at once."),
      ),
      reentrySwitch,
    ),
    setupErr,
    !locked ? (() => {
      const lbl = el("span", { class: "result-line" }, ed.dirty ? "unsaved edits" : isNew ? "not saved yet" : "saved");
      dirtyLabels.push(lbl);
      return el("div", { class: "composer-bar" },
        el("button", {
          type: "button",
          class: "btn btn-primary",
          onClick: async () => {
            try {
              await saveSequence();
              toast("Sequence saved.", "success");
            } catch (ex) {
              if (ex.message !== "validation") setFormError(seqErrorText(ex, "Could not save sequence"));
            }
          },
        }, isNew ? "Create sequence" : "Save sequence"),
        lbl,
      );
    })() : null,
  )));

  // --- Row 2: STEPS (list | step editor | live step preview) ---------------
  const preview = buildStepPreviewPane();
  const refreshPreview = async () => {
    const cur = local.editor?.steps?.[local.editor.selectedStepIdx];
    if (!cur) { preview.empty(); return; }
    if (!cur.category_id) { preview.empty("select a category"); return; }
    preview.busy();
    try {
      const res = await papi("/sequences/preview", {
        method: "POST",
        body: {
          category_id: cur.category_id,
          subject: cur.subject,
          preheader: cur.preheader,
          body_md: cur.body_md,
        },
      });
      if (!preview.pane.isConnected) return;
      preview.set(res);
    } catch (ex) {
      if (preview.pane.isConnected) preview.fail(ex.code || "error");
    }
  };
  const debouncedPreview = debounce(refreshPreview, 350);

  const addStep = () => {
    steps.push({
      delay_minutes: steps.length === 0 ? 0 : 2 * DAY_MINUTES,
      category_id: defaultStepCategoryId(),
      subject: "",
      preheader: "",
      body_md: "",
      conditions: { subscribed: true },
    });
    ed.selectedStepIdx = steps.length - 1;
    markSeqDirty();
    render();
  };

  let activeStepTitleEl = null;
  let activeStepMetaEl = null;
  const formatStepMeta = (s, idx) => {
    const st = (ed.stats || []).find((x) => x.position === idx + 1);
    const parts = [formatDelay(s.delay_minutes), s.category_id || "no category"];
    if (st && (st.sent_count || st.skipped_count || st.unsubscribed_count)) {
      parts.push(`${fmtNum(st.sent_count)} sent`);
    }
    return parts.join(" · ");
  };

  const stepListItems = steps.map((s, idx) => {
    const titleEl = el("span", {}, `Step ${idx + 1} · ${s.subject?.trim() || "Untitled"}`);
    const metaEl = el("span", { class: "item-link-meta" }, formatStepMeta(s, idx));
    if (idx === stepIdx) {
      activeStepTitleEl = titleEl;
      activeStepMetaEl = metaEl;
    }
    return el("button", {
      type: "button",
      class: `item-link${idx === stepIdx ? " is-active" : ""}`,
      "aria-current": idx === stepIdx ? "step" : null,
      onClick: () => {
        ed.selectedStepIdx = idx;
        render();
      },
    },
    el("span", { class: "item-link-main" }, titleEl),
    metaEl,
    );
  });

  const stepNav = steps.length
    ? el("nav", { class: "item-list", "aria-label": "Sequence steps" }, stepListItems)
    : el("p", { class: "prose-note" }, "Add at least one step to activate.");
  if (steps.length) {
    requestAnimationFrame(() => {
      const active = stepNav.querySelector(".is-active");
      if (active && stepNav.scrollWidth > stepNav.clientWidth) stepNav.scrollLeft = active.offsetLeft - stepNav.offsetLeft - 12;
    });
  }

  const leftListPane = el("div", { class: "pane editor-list stack" },
    el("div", { class: "seq-step-bar" },
      el("h2", { class: "caption" }, `Steps (${steps.length})`),
      !locked ? el("button", { type: "button", class: "btn btn-sm", onClick: addStep }, icon("plus"), "Add step") : null,
    ),
    stepNav,
  );

  let editorPane;
  if (!step) {
    editorPane = el("div", { class: "pane stack" },
      emptyState({
        title: "No steps yet",
        body: "Add the first email step to edit delays, conditions, and content.",
        action: !locked ? el("button", { type: "button", class: "btn btn-primary btn-sm", onClick: addStep }, icon("plus"), "Add first step") : null,
      }),
    );
  } else {
    const cats = eligibleCategories(step.category_id);
    const chosenCat = cats.find((c) => c.id === step.category_id);
    const { value: delayVal, unit: delayUnit } = decomposeDelay(step.delay_minutes);
    const delayNumInput = el("input", {
      id: "st-delay-val",
      type: "number",
      min: 0,
      max: 525_600,
      step: "any",
      value: delayVal,
      disabled: locked,
      "aria-label": "Wait amount",
    });
    const delayUnitSel = el("select", {
      id: "st-delay-unit",
      disabled: locked,
      "aria-label": "Wait unit",
    }, [["minutes", "Minutes"], ["hours", "Hours"], ["days", "Days"]].map(([v, label]) => el("option", { value: v, selected: delayUnit === v }, label)));
    const updateDelay = () => {
      step.delay_minutes = composeDelay(delayNumInput.value, delayUnitSel.value);
      if (activeStepMetaEl) activeStepMetaEl.textContent = formatStepMeta(step, stepIdx);
      markSeqDirty();
    };
    delayNumInput.addEventListener("input", updateDelay);
    delayUnitSel.addEventListener("change", updateDelay);

    const catOpts = cats.length ? cats.map((c) => [c.id, `${c.label} · ${c.type}`]) : [["", "No topic or important categories"]];
    const catSel = makeSelect(
      "st-category",
      "Category",
      step.category_id,
      catOpts,
      (v) => {
        step.category_id = v;
        markSeqDirty();
        render();
      },
    );
    if (locked || !cats.length) catSel.querySelector("select").disabled = true;

    const subjInput = el("input", {
      id: "st-subject",
      type: "text",
      value: step.subject,
      maxlength: 200,
      disabled: locked,
      placeholder: "Welcome aboard",
      onInput: () => {
        step.subject = subjInput.value;
        if (activeStepTitleEl) activeStepTitleEl.textContent = `Step ${stepIdx + 1} · ${step.subject.trim() || "Untitled"}`;
        markSeqDirty();
        debouncedPreview();
      },
    });
    const preInput = el("input", {
      id: "st-preheader",
      type: "text",
      value: step.preheader,
      maxlength: 250,
      disabled: locked,
      placeholder: "The line inboxes show after the subject",
      onInput: () => { step.preheader = preInput.value; markSeqDirty(); debouncedPreview(); },
    });
    const bodyArea = el("textarea", {
      id: "st-body",
      class: "mono-area",
      rows: 12,
      disabled: locked,
      placeholder: "Write this step's email in Markdown…",
      onInput: () => { step.body_md = bodyArea.value; markSeqDirty(); debouncedPreview(); },
      onKeydown: (e) => {
        if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
          e.preventDefault();
          const s = bodyArea.selectionStart;
          bodyArea.value = `${bodyArea.value.slice(0, s)}  ${bodyArea.value.slice(bodyArea.selectionEnd)}`;
          bodyArea.selectionStart = bodyArea.selectionEnd = s + 2;
          step.body_md = bodyArea.value;
          markSeqDirty();
          debouncedPreview();
        } else if (e.key === "Escape") {
          bodyArea.blur();
        }
      },
    });
    bodyArea.value = step.body_md || "";

    const cond = step.conditions || (step.conditions = {});
    const condChannel = cond.channel || "";
    const condChannelNot = cond.channel_not || "";
    const condPlatform = cond.platform || "";
    const condPlatformNot = cond.platform_not || "";
    const condTopic = cond.topic || "";

    const condSelect = (id, label, val, opts, key) => {
      const wrap = makeSelect(id, label, val, opts, (v) => {
        if (v) cond[key] = v;
        else delete cond[key];
        markSeqDirty();
      });
      if (locked) wrap.querySelector("select").disabled = true;
      return wrap;
    };

    const moveStep = (delta) => {
      const nextIdx = stepIdx + delta;
      if (nextIdx < 0 || nextIdx >= steps.length) return;
      [steps[stepIdx], steps[nextIdx]] = [steps[nextIdx], steps[stepIdx]];
      ed.selectedStepIdx = nextIdx;
      markSeqDirty();
      render();
    };
    const removeStep = () => {
      steps.splice(stepIdx, 1);
      ed.selectedStepIdx = Math.max(0, Math.min(stepIdx, steps.length - 1));
      markSeqDirty();
      render();
    };

    editorPane = el("div", { class: "pane stack" },
      el("div", { class: "seq-step-bar" },
        el("div", { class: "btn-group" },
          el("h2", { class: "section-title" }, `Step ${stepIdx + 1} of ${steps.length}`),
          typeBadge(chosenCat?.type || "topic"),
        ),
        !locked ? el("div", { class: "btn-group" },
          el("button", { type: "button", class: "btn btn-sm", disabled: stepIdx === 0, onClick: () => moveStep(-1) }, "Up"),
          el("button", { type: "button", class: "btn btn-sm", disabled: stepIdx >= steps.length - 1, onClick: () => moveStep(1) }, "Down"),
          el("button", { type: "button", class: "btn btn-sm btn-danger", onClick: removeStep }, "Remove"),
        ) : null,
      ),
      el("div", { class: "form-grid-2" },
        fieldWrap("st-delay-val", stepIdx === 0 ? "Wait after trigger" : "Wait after previous step", el("div", { class: "seq-delay-pair" }, delayNumInput, delayUnitSel), "0 sends immediately."),
        catSel,
      ),
      !cats.length ? el("div", { class: "alert is-warn", role: "note" },
        el("div", {}, el("p", { class: "alert-title" }, "No topic or important categories yet"), el("p", { class: "prose-note" }, "Add at least one topic or important category before saving sequence steps.")),
        el("a", { class: "btn btn-sm", href: href("categories") }, "Open Categories"),
      ) : null,
      chosenCat?.type === "important" ? el("div", { class: "alert", role: "note" },
        el("div", {}, el("p", { class: "alert-title" }, "Important mail ignores topic opt-outs"), el("p", { class: "prose-note" }, "Use important only when every subscriber must receive this step.")),
      ) : null,
      fieldWrap("st-subject", "Subject", subjInput),
      fieldWrap("st-preheader", "Preheader", preInput),
      el("div", { class: "field" },
        el("label", { class: "field-label", for: "st-body" }, "Body (Markdown)"),
        bodyArea,
        el("p", { class: "prose-note composer-hint" }, "Supports headings, ", el("code", {}, "**bold**"), ", ", el("code", {}, "*italic*"), ", ", el("code", {}, "[links](https://…)"), ", lists and quotes. Raw HTML is escaped. Tab indents."),
      ),
      el("div", { class: "seq-cond-box" },
        el("div", { class: "seq-step-bar" },
          el("span", { class: "caption" }, "Step conditions (skip if not met)"),
          el("label", { class: "check-inline" },
            el("input", {
              type: "checkbox",
              checked: cond.subscribed !== false,
              disabled: locked,
              onChange: (e) => {
                cond.subscribed = e.target.checked;
                markSeqDirty();
              },
            }),
            "Require subscribed",
          ),
        ),
        releaseMode || condChannel || condChannelNot || condPlatform || condPlatformNot ? el("div", { class: "form-grid-2" },
          condSelect("st-c-ch", "Channel is", condChannel, [["", "Any channel"], ...projectChannels(condChannel ? [condChannel] : [])], "channel"),
          condSelect("st-c-chnot", "Channel is not", condChannelNot, [["", "None"], ...projectChannels(condChannelNot ? [condChannelNot] : [])], "channel_not"),
          condSelect("st-c-pl", "Platform seen", condPlatform, [["", "Any platform"], ...projectPlatforms(condPlatform ? [condPlatform] : [])], "platform"),
          condSelect("st-c-plnot", "Platform not seen", condPlatformNot, [["", "None"], ...projectPlatforms(condPlatformNot ? [condPlatformNot] : [])], "platform_not"),
        ) : null,
        condSelect("st-c-top", "Topic not opted out", condTopic, [["", "None"], ...topicCategories(condTopic).map((c) => [c.id, c.label])], "topic"),
        el("p", { class: "prose-note" }, "A step whose conditions fail is skipped and the sequence moves on."),
      ),
      stepErr,
      (() => {
        const stepDirtyLabel = el("span", { class: "result-line" }, ed.dirty ? "unsaved edits" : isNew ? "not saved yet" : "edits apply to unsent steps");
        dirtyLabels.push(stepDirtyLabel);
        return el("div", { class: "composer-bar" },
          el("div", { class: "btn-group" },
            !locked ? el("button", {
              type: "button",
              class: "btn btn-primary",
              onClick: async () => {
                try {
                  await saveSequence();
                  toast("Sequence saved.", "success");
                } catch (ex) {
                  if (ex.message !== "validation") setFormError(seqErrorText(ex, "Could not save sequence"));
                }
              },
            }, isNew ? "Create sequence" : "Save sequence") : null,
            el("button", {
              type: "button",
              class: "btn",
              onClick: () => {
                refreshPreview();
                document.getElementById("seq-step-preview")?.scrollIntoView({ behavior: "smooth", block: "start" });
              },
            }, "Preview step"),
          ),
          stepDirtyLabel,
        );
      })(),
    );
  }

  canvas.appendChild(row("STEPS", el("div", { class: "editor-grid" }, leftListPane, editorPane, preview.pane), { flush: true, node: "live" }));
  requestAnimationFrame(() => { if (preview.pane.isConnected) refreshPreview(); });

  // --- Row 3: TEST (outbox test run) ---------------------------------------
  const testEmail = el("input", {
    id: "seq-test-to",
    type: "email",
    value: ed.testTo || "",
    placeholder: "you@example.com",
    autocomplete: "email",
    onInput: (e) => { ed.testTo = e.target.value; },
  });
  const testRunOut = ed.testResult;
  canvas.appendChild(row("TEST", el("div", { class: "stack measure" },
    sectionHead("Outbox test run", el("a", { class: "section-meta", href: href("outbox") }, "Open Outbox →")),
    el("p", { class: "prose-note" }, "Renders every step in order with a sample subscriber and writes them all to this project's Outbox at once."),
    el("div", { class: "test-bar" },
      el("label", { class: "field-label", for: "seq-test-to" }, "Deliver to outbox as"),
      testEmail,
      el("button", {
        type: "button",
        class: "btn btn-sm btn-primary",
        disabled: !steps.length,
        onClick: async (e) => {
          const to = testEmail.value.trim();
          ed.testTo = testEmail.value;
          if (!to.includes("@")) { toast("Enter an email address for the test run.", "error"); testEmail.focus(); return; }
          const btn = e.currentTarget;
          btn.disabled = true;
          try {
            const seqId = ed.dirty || isNew ? await saveSequence() : seq.id;
            const res = await papi(`/sequences/${encodeURIComponent(seqId)}/test-run`, { method: "POST", body: { to } });
            local.editor.testTo = to;
            local.editor.testResult = {
              text: `Delivered ${fmtNum(res.sent)} ${res.sent === 1 ? "step" : "steps"} in order to Outbox for ${to}.`,
              items: res.items || [],
            };
            await papi("/outbox").then((o) => { state.counts.outbox = (o.rows || []).length; }).catch(() => {});
            toast(`Test run delivered ${fmtNum(res.sent)} steps to Outbox.`, "success");
            render();
          } catch (ex) {
            if (ex.message !== "validation") {
              const msg = seqErrorText(ex, "Test run failed");
              setFormError(msg);
              toast(msg, "error");
            }
          } finally {
            btn.disabled = false;
          }
        },
      }, "Run test to outbox"),
    ),
    testRunOut ? el("div", { class: "alert is-ok seq-test-alert", role: "status" },
      el("div", {},
        el("p", { class: "alert-title" }, testRunOut.text),
        testRunOut.items?.length ? el("ol", { class: "seq-test-items" }, testRunOut.items.map((it) => el("li", {}, `${it.subject} (${it.id})`))) : null,
      ),
      el("a", { class: "btn btn-sm", href: href("outbox") }, "View in Outbox"),
    ) : null,
  )));

  if (!isNew) {
    // --- Row 4: STATS (per-step numbers) -----------------------------------
    const statsByPos = new Map((ed.stats || []).map((st) => [st.position, st]));
    const totalSent = (ed.stats || []).reduce((a, b) => a + (b.sent_count || 0), 0);
    const totalSkipped = (ed.stats || []).reduce((a, b) => a + (b.skipped_count || 0), 0);
    const totalUnsub = (ed.stats || []).reduce((a, b) => a + (b.unsubscribed_count || 0), 0);
    const catName = (id) => local.categories?.find((c) => c.id === id)?.label || id;

    const statsRows = steps.map((s, idx) => ({ ...s, _idx: idx, _pos: idx + 1 }));
    canvas.appendChild(row("STATS", el("div", { class: "stack" },
      sectionHead("Per-step numbers", el("span", { class: "section-meta" }, "click a step to edit and preview")),
      el("div", { class: "figures is-secondary seq-stats-strip" },
        figure({ value: fmtNum(steps.length), label: "Steps" }),
        figure({ value: fmtNum(totalSent), label: "Emails sent", tone: "ok" }),
        figure({ value: fmtNum(totalSkipped), label: "Skipped by conditions", tone: totalSkipped ? "wait" : "off" }),
        figure({ value: fmtNum(totalUnsub), label: "Unsubscribed after step", tone: "off" }),
      ),
      statsRows.length ? dataTable([
        ["Step", false, (s) => el("div", {}, el("div", { class: "cell-primary" }, `Step ${s._pos} · ${s.subject || "Untitled"}`))],
        ["Wait", false, (s) => el("span", { class: "cell-mono" }, formatDelay(s.delay_minutes))],
        ["Category", false, (s) => el("span", { class: "cell-mono" }, catName(s.category_id))],
        ["Sent", true, (s) => fmtNum(statsByPos.get(s._pos)?.sent_count ?? 0)],
        ["Skipped", true, (s) => fmtNum(statsByPos.get(s._pos)?.skipped_count ?? 0)],
        ["Unsubscribed", true, (s) => fmtNum(statsByPos.get(s._pos)?.unsubscribed_count ?? 0)],
      ], statsRows, {
        onRowClick: (s) => {
          ed.selectedStepIdx = s._idx;
          render();
          document.querySelector(".editor-grid")?.scrollIntoView({ behavior: "smooth", block: "start" });
        },
        caption: "Per-step numbers",
      }) : el("p", { class: "prose-note" }, "Add steps to track per-step numbers."),
    )));

    // --- Row 5: PEOPLE (enrollment list + manual enroll / remove) ----------
    const f = local.enrollFilters;
    const enrollBtn = el("button", {
      type: "button",
      class: "btn btn-primary btn-sm",
      disabled: seq.status !== "active",
      onClick: (e) => openManualEnrollDrawer(seq, e.currentTarget),
    }, icon("plus"), "Enroll subscribers");

    const enrollSearch = el("input", {
      id: "enr-search",
      type: "search",
      value: f.query,
      placeholder: "Filter by email or name",
      onInput: debounce((e) => { f.query = e.target.value.trim(); f.page = 1; loadEnrollments(); }, 250),
    });

    canvas.appendChild(row("PEOPLE", el("div", { class: "stack" },
      sectionHead("Enrollments", enrollBtn),
      seq.status !== "active" ? el("p", { class: "prose-note" }, "Activate the sequence to enroll new subscribers.") : null,
      el("div", { class: "filter-grid is-narrow", role: "search" },
        makeSelect("enr-status", "Status", f.status, [
          ["", "All statuses"],
          ["active", "active"],
          ["paused", "paused"],
          ["finished", "finished"],
          ["exited", "exited"],
        ], (v) => { f.status = v; f.page = 1; loadEnrollments(); }),
        fieldWrap("enr-search", "Search", enrollSearch),
      ),
      el("div", { id: "seq-enroll-slot" }),
    ), { node: seq.status === "active" ? "live" : "idle" }));
    renderEnrollmentsSection();
  }
}
