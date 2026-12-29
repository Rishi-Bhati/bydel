/**
 * Sequences engine (Q1/Q3, design/19-sequences.md).
 * Handles sequence CRUD validation, event triggers, exit rules, step conditions,
 * per-person daily pacing, pause/resume/delete, outbox test runs, and bounded cron delivery.
 */
import type { Env } from "../env";
import { now, uuid } from "../env";
import { parseProjectConfig, type ProjectConfig } from "../config";
import { isInsideSendWindow, nextWindowOpenIso } from "../send-window";
import {
  getInstance,
  getMessageByIdempotencyKey,
  getProject,
  isSuppressed,
  LIMITS,
  listDueSequenceEnrollments,
  markMessageUnknownById,
  recordConfigHistory,
  scope,
  sequenceScope,
  type DueSequenceEnrollmentRow,
  type ManualEnrollmentFilter,
  type MessageRow,
  type OutboxInsert,
  type SequenceRow,
  type SequenceStatus,
  type SequenceStepRow,
  type SequenceTrigger,
} from "../data";
import { oneLine, renderMarkdown, renderText } from "../markdown";
import {
  getImportantComplaintStatus,
  renderLayout,
  summarizeResolvedConfig,
  validateLayoutForCategoryType,
} from "../email-config";
import { buildSubscriberEmailLinks } from "../email-links";
import {
  CAMPAIGN_RETRY_WINDOW_MS,
  neverTaken,
  resolveDeliveryTarget,
  sendImmediateMessage,
  type PipelineOptions,
} from "../delivery";
import { listUnsubscribeHeaders } from "../delivery/list-unsubscribe";
import {
  buildSequenceIdempotencyKey,
  parseExitChannels,
  parseSequenceIdempotencyKey,
  parseStepConditions,
  parseTriggerFilter,
  SEQUENCE_ID_RE,
  SEQUENCE_TRIGGERS,
  validateExitChannelsInput,
  validateStepsList,
  validateTriggerFilterInput,
  type SequenceStepConditions,
  type SequenceValidationProblem,
} from "./types";
import { getSequencePreset, type CopyPresetOptions } from "./presets";

const DEFAULT_DAILY_CAP_PER_SUBSCRIBER = 1;
const DEFAULT_MAX_CRON_ENROLLMENTS = 50;
const MAX_CRON_ENROLLMENTS_CEILING = 200;
/** Stop starting new sequence enrollments above this many D1 queries so later cron steps still have room. */
const MAX_QUERIES_BEFORE_ENROLLMENT = 850;

function nextUtcDayStartIso(nowMs: number): string {
  const d = new Date(nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0)).toISOString();
}

function utcDayString(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function addMinutesIso(baseMs: number, delayMinutes: number): string {
  return new Date(baseMs + Math.max(0, delayMinutes) * 60_000).toISOString();
}

// ---------------------------------------------------------------------------
// CRUD & Preset Copy
// ---------------------------------------------------------------------------

export interface CreateSequenceInput {
  id?: string;
  name: string;
  trigger: string;
  trigger_filter?: unknown;
  exit_channels?: unknown;
  allow_reentry?: boolean;
  status?: "draft" | "active";
  steps?: unknown[];
}

const RESERVED_SEQUENCE_IDS = new Set(["new", "presets", "preview"]);

export async function createValidatedSequence(
  env: Env,
  projectId: string,
  input: CreateSequenceInput,
): Promise<
  | { ok: true; sequence: SequenceRow; steps: SequenceStepRow[] }
  | { ok: false; problems: SequenceValidationProblem[] }
> {
  const problems: SequenceValidationProblem[] = [];
  const seqDb = sequenceScope(env, projectId);
  const projDb = scope(env, projectId);

  const id = input.id !== undefined ? input.id.trim().toLowerCase() : `seq-${uuid().slice(0, 12)}`;
  if (!SEQUENCE_ID_RE.test(id)) {
    problems.push({ field: "id", message: "must match /^[a-z0-9][a-z0-9_-]{0,63}$/" });
  } else if (RESERVED_SEQUENCE_IDS.has(id)) {
    problems.push({ field: "id", message: `sequence id '${id}' is reserved` });
  } else if (await seqDb.getSequence(id)) {
    problems.push({ field: "id", message: `sequence '${id}' already exists in this project` });
  }

  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 120) {
    problems.push({ field: "name", message: "required, max 120 characters" });
  }

  const trigger = (typeof input.trigger === "string" ? input.trigger.trim() : "") as SequenceTrigger;
  if (!SEQUENCE_TRIGGERS.has(trigger)) {
    problems.push({
      field: "trigger",
      message: "must be one of confirmed, channel_changed, topic_on, platform_seen, manual",
    });
  }

  const triggerFilter = validateTriggerFilterInput(input.trigger_filter, problems);
  const exitChannels = validateExitChannelsInput(input.exit_channels, problems);
  const allowReentry = input.allow_reentry === true;

  const status: SequenceStatus = input.status === "active" ? "active" : "draft";
  if (input.status !== undefined && input.status !== "draft" && input.status !== "active") {
    problems.push({ field: "status", message: "initial status must be 'draft' or 'active'" });
  }

  const categories = await projDb.listCategories();
  const catMap = new Map(categories.map((c) => [c.id, { type: c.type, enabled: c.enabled }]));

  const validatedSteps =
    input.steps !== undefined ? validateStepsList(input.steps, catMap, problems) : [];

  if (status === "active" && validatedSteps.length === 0) {
    problems.push({ field: "steps", message: "an active sequence must have at least one step" });
  }

  if (problems.length) return { ok: false, problems };

  const at = now();
  await seqDb.createSequence({
    id,
    name,
    trigger,
    triggerFilter,
    exitChannels,
    allowReentry,
    status,
    at,
  });
  if (validatedSteps.length) {
    await seqDb.replaceSequenceSteps(id, validatedSteps);
  }

  const sequence = (await seqDb.getSequence(id))!;
  const steps = await seqDb.listSequenceSteps(id);
  await recordConfigHistory(env, {
    projectId,
    entity: "sequence",
    entityId: id,
    before: null,
    after: { sequence, steps },
    changedAt: at,
  });

  return { ok: true, sequence, steps };
}

export interface UpdateSequenceInput {
  name?: string;
  trigger?: string;
  trigger_filter?: unknown;
  exit_channels?: unknown;
  allow_reentry?: boolean;
  steps?: unknown[];
}

export async function updateValidatedSequence(
  env: Env,
  projectId: string,
  sequenceId: string,
  input: UpdateSequenceInput,
): Promise<
  | { ok: true; sequence: SequenceRow; steps: SequenceStepRow[] }
  | { ok: false; notFound?: boolean; problems: SequenceValidationProblem[] }
> {
  const seqDb = sequenceScope(env, projectId);
  const projDb = scope(env, projectId);

  const existing = await seqDb.getSequence(sequenceId);
  if (!existing) return { ok: false, notFound: true, problems: [] };

  const existingSteps = await seqDb.listSequenceSteps(sequenceId);
  const problems: SequenceValidationProblem[] = [];

  const patch: Parameters<typeof seqDb.updateSequence>[1] = {};
  if (input.name !== undefined) {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 120) {
      problems.push({ field: "name", message: "required, max 120 characters" });
    } else {
      patch.name = name;
    }
  }
  if (input.trigger !== undefined) {
    const trigger = (typeof input.trigger === "string" ? input.trigger.trim() : "") as SequenceTrigger;
    if (!SEQUENCE_TRIGGERS.has(trigger)) {
      problems.push({
        field: "trigger",
        message: "must be one of confirmed, channel_changed, topic_on, platform_seen, manual",
      });
    } else {
      patch.trigger = trigger;
    }
  }
  if (input.trigger_filter !== undefined) {
    patch.triggerFilter = validateTriggerFilterInput(input.trigger_filter, problems);
  }
  if (input.exit_channels !== undefined) {
    patch.exitChannels = validateExitChannelsInput(input.exit_channels, problems);
  }
  if (input.allow_reentry !== undefined) {
    if (typeof input.allow_reentry !== "boolean") {
      problems.push({ field: "allow_reentry", message: "must be a boolean" });
    } else {
      patch.allowReentry = input.allow_reentry;
    }
  }

  let validatedSteps: ReturnType<typeof validateStepsList> | null = null;
  if (input.steps !== undefined) {
    const categories = await projDb.listCategories();
    const catMap = new Map(categories.map((c) => [c.id, { type: c.type, enabled: c.enabled }]));
    validatedSteps = validateStepsList(input.steps, catMap, problems);
    if (existing.status === "active" && validatedSteps.length === 0) {
      problems.push({ field: "steps", message: "an active sequence must have at least one step" });
    }
  }

  if (problems.length) return { ok: false, problems };

  const at = now();
  if (Object.keys(patch).length) {
    await seqDb.updateSequence(sequenceId, { ...patch, at });
  }
  if (validatedSteps !== null) {
    await seqDb.replaceSequenceSteps(sequenceId, validatedSteps);
    if (!Object.keys(patch).length) {
      await seqDb.updateSequence(sequenceId, { name: existing.name, at });
    }
  }

  const afterSeq = (await seqDb.getSequence(sequenceId))!;
  const afterSteps = await seqDb.listSequenceSteps(sequenceId);
  await recordConfigHistory(env, {
    projectId,
    entity: "sequence",
    entityId: sequenceId,
    before: { sequence: existing, steps: existingSteps },
    after: { sequence: afterSeq, steps: afterSteps },
    changedAt: at,
  });

  return { ok: true, sequence: afterSeq, steps: afterSteps };
}

/**
 * Q3: Copy a built-in preset into a project, resolving each step's category to an existing
 * topic/important category in that project.
 */
export async function copyPresetToProject(
  env: Env,
  projectId: string,
  presetId: string,
  opts: CopyPresetOptions = {},
): Promise<
  | { ok: true; sequence: SequenceRow; steps: SequenceStepRow[] }
  | { ok: false; notFound?: boolean; problems: SequenceValidationProblem[] }
> {
  const preset = getSequencePreset(presetId);
  if (!preset) return { ok: false, notFound: true, problems: [] };

  const projDb = scope(env, projectId);
  const seqDb = sequenceScope(env, projectId);
  const categories = await projDb.listCategories();
  const eligible = categories.filter((c) => (c.type === "topic" || c.type === "important") && c.enabled === 1);
  const byId = new Map(eligible.map((c) => [c.id, c]));

  if (!eligible.length) {
    return {
      ok: false,
      problems: [{ field: "category_id", message: "project has no enabled topic or important categories" }],
    };
  }

  // Pick a non-colliding sequence id if caller didn't supply one
  let targetId = opts.id?.trim().toLowerCase() || preset.id;
  if (!opts.id) {
    let suffix = 1;
    while (await seqDb.getSequence(targetId)) {
      suffix += 1;
      targetId = `${preset.id}-${suffix}`;
    }
  }

  const steps = preset.steps.map((s) => {
    const exact = byId.get(s.preferred_category_id);
    const sameType = eligible.find((c) => c.type === s.preferred_category_type);
    const chosen = exact ?? sameType ?? eligible[0]!;
    return {
      delay_minutes: s.delay_minutes,
      category_id: chosen.id,
      subject: s.subject,
      preheader: s.preheader,
      body_md: s.body_md,
      conditions: s.conditions,
    };
  });

  return createValidatedSequence(env, projectId, {
    id: targetId,
    name: opts.name?.trim() || preset.name,
    trigger: preset.trigger,
    trigger_filter: preset.trigger_filter,
    exit_channels: preset.exit_channels,
    allow_reentry: preset.allow_reentry,
    status: opts.status ?? "draft",
    steps,
  });
}

// ---------------------------------------------------------------------------
// Lifecycle: activate, pause, resume, delete (finish | stop)
// ---------------------------------------------------------------------------

export async function activateSequence(
  env: Env,
  projectId: string,
  sequenceId: string,
  at = now(),
): Promise<{ ok: true; sequence: SequenceRow } | { ok: false; code: string; status: number }> {
  const seqDb = sequenceScope(env, projectId);
  const seq = await seqDb.getSequence(sequenceId);
  if (!seq) return { ok: false, code: "not_found", status: 404 };
  if (seq.status === "archived") return { ok: false, code: "sequence_archived", status: 409 };
  const steps = await seqDb.listSequenceSteps(sequenceId);
  if (!steps.length) return { ok: false, code: "no_steps", status: 400 };

  if (seq.status === "paused") {
    return resumeSequence(env, projectId, sequenceId, at);
  }
  await seqDb.updateSequence(sequenceId, { status: "active", pausedAt: null, at });
  const after = (await seqDb.getSequence(sequenceId))!;
  return { ok: true, sequence: after };
}

export async function pauseSequence(
  env: Env,
  projectId: string,
  sequenceId: string,
  at = now(),
): Promise<{ ok: true; sequence: SequenceRow; pausedEnrollments: number } | { ok: false; code: string; status: number }> {
  const seqDb = sequenceScope(env, projectId);
  const seq = await seqDb.getSequence(sequenceId);
  if (!seq) return { ok: false, code: "not_found", status: 404 };
  if (seq.status !== "active") return { ok: false, code: "not_active", status: 409 };

  await seqDb.updateSequence(sequenceId, { status: "paused", pausedAt: at, at });
  const pausedEnrollments = await seqDb.pauseSequenceEnrollments(sequenceId);
  const after = (await seqDb.getSequence(sequenceId))!;
  return { ok: true, sequence: after, pausedEnrollments };
}

export async function resumeSequence(
  env: Env,
  projectId: string,
  sequenceId: string,
  at = now(),
): Promise<{ ok: true; sequence: SequenceRow; resumedEnrollments: number } | { ok: false; code: string; status: number }> {
  const seqDb = sequenceScope(env, projectId);
  const seq = await seqDb.getSequence(sequenceId);
  if (!seq) return { ok: false, code: "not_found", status: 404 };
  if (seq.status !== "paused") return { ok: false, code: "not_paused", status: 409 };

  const nowMs = Date.parse(at);
  const pausedMs = seq.paused_at ? Date.parse(seq.paused_at) : nowMs;
  const deltaMs = Number.isFinite(nowMs) && Number.isFinite(pausedMs) ? Math.max(0, nowMs - pausedMs) : 0;

  const resumedEnrollments = await seqDb.resumeSequenceEnrollments(sequenceId, deltaMs);
  await seqDb.updateSequence(sequenceId, { status: "active", pausedAt: null, at });
  const after = (await seqDb.getSequence(sequenceId))!;
  return { ok: true, sequence: after, resumedEnrollments };
}

export async function deleteSequence(
  env: Env,
  projectId: string,
  sequenceId: string,
  mode: "finish" | "stop",
  at = now(),
): Promise<
  | { ok: true; sequence: SequenceRow; mode: "finish" | "stop"; stoppedEnrollments: number }
  | { ok: false; code: string; status: number }
> {
  const seqDb = sequenceScope(env, projectId);
  const seq = await seqDb.getSequence(sequenceId);
  if (!seq) return { ok: false, code: "not_found", status: 404 };

  let stoppedEnrollments = 0;
  if (mode === "stop") {
    stoppedEnrollments = await seqDb.stopAllSequenceEnrollments(sequenceId, "sequence_deleted", at);
  }
  await seqDb.updateSequence(sequenceId, { status: "archived", pausedAt: null, at });
  const after = (await seqDb.getSequence(sequenceId))!;
  await recordConfigHistory(env, {
    projectId,
    entity: "sequence",
    entityId: sequenceId,
    before: seq,
    after: { ...after, delete_mode: mode },
    changedAt: at,
  });
  return { ok: true, sequence: after, mode, stoppedEnrollments };
}

// ---------------------------------------------------------------------------
// Enrollment & Triggers (19.1, 19.2)
// ---------------------------------------------------------------------------

async function enrollInSequenceIfEligible(
  env: Env,
  projectId: string,
  seq: SequenceRow,
  subscriberId: string,
  at: string,
): Promise<boolean> {
  if (seq.status !== "active") return false;
  const projDb = scope(env, projectId);
  const seqDb = sequenceScope(env, projectId);

  const sub = await projDb.subscriberById(subscriberId);
  if (!sub || sub.status !== "subscribed") return false;
  if (await isSuppressed(env, sub.email)) return false;

  const existing = await seqDb.getEnrollment(seq.id, subscriberId);
  let runNumber = 1;
  if (existing) {
    // A person can be in each sequence only once at a time.
    if (existing.status === "active" || existing.status === "paused") return false;
    // Re-entry after finishing/exiting is off by default.
    if (seq.allow_reentry !== 1) return false;
    runNumber = existing.run_number + 1;
  }

  const firstStep = await seqDb.getFirstStep(seq.id);
  if (!firstStep) return false;

  const baseMs = Date.parse(at);
  const nextDueAt = addMinutesIso(Number.isFinite(baseMs) ? baseMs : Date.now(), firstStep.delay_minutes);
  await seqDb.upsertEnrollment({
    sequenceId: seq.id,
    subscriberId,
    runNumber,
    nextDueAt,
    startedAt: at,
  });
  return true;
}

export async function onSubscriberConfirmed(
  env: Env,
  projectId: string,
  subscriberId: string,
  at = now(),
): Promise<number> {
  const seqDb = sequenceScope(env, projectId);
  const active = await seqDb.listActiveSequencesByTrigger("confirmed");
  let enrolled = 0;
  for (const seq of active) {
    if (await enrollInSequenceIfEligible(env, projectId, seq, subscriberId, at)) {
      enrolled += 1;
    }
  }
  return enrolled;
}

export async function onSubscriberChannelChanged(
  env: Env,
  projectId: string,
  subscriberId: string,
  previousChannel: string,
  newChannel: string,
  at = now(),
): Promise<{ enrolled: number; exited: number }> {
  const prev = previousChannel.trim().toLowerCase();
  const next = newChannel.trim().toLowerCase();
  if (!next || prev === next) return { enrolled: 0, exited: 0 };

  const seqDb = sequenceScope(env, projectId);

  // 1. Exit any active/paused enrollment whose sequence excludes `next` channel.
  let exited = 0;
  const withExits = await seqDb.listActiveEnrollmentsWithExitChannels(subscriberId);
  for (const row of withExits) {
    const excluded = parseExitChannels(row.exit_channels);
    if (excluded.includes(next)) {
      if (await seqDb.exitEnrollment(row.sequence_id, subscriberId, "channel_changed", at)) {
        exited += 1;
      }
    }
  }

  // 2. Enroll in active `channel_changed` sequences matching `next`.
  let enrolled = 0;
  const active = await seqDb.listActiveSequencesByTrigger("channel_changed");
  for (const seq of active) {
    const filter = parseTriggerFilter(seq.trigger_filter);
    if (filter?.channel && filter.channel !== next) continue;
    if (await enrollInSequenceIfEligible(env, projectId, seq, subscriberId, at)) {
      enrolled += 1;
    }
  }

  return { enrolled, exited };
}

export async function onSubscriberTopicsChanged(
  env: Env,
  projectId: string,
  subscriberId: string,
  newlyTurnedOnTopics: string[],
  at = now(),
): Promise<number> {
  const turnedOn = new Set(newlyTurnedOnTopics.map((t) => t.trim().toLowerCase()).filter(Boolean));
  if (!turnedOn.size) return 0;

  const seqDb = sequenceScope(env, projectId);
  const active = await seqDb.listActiveSequencesByTrigger("topic_on");
  let enrolled = 0;
  for (const seq of active) {
    const filter = parseTriggerFilter(seq.trigger_filter);
    if (filter?.topic && !turnedOn.has(filter.topic)) continue;
    if (await enrollInSequenceIfEligible(env, projectId, seq, subscriberId, at)) {
      enrolled += 1;
    }
  }
  return enrolled;
}

export async function onSubscriberPlatformSeen(
  env: Env,
  projectId: string,
  subscriberId: string,
  platform: string,
  isNewPlatform: boolean,
  at = now(),
): Promise<number> {
  if (!isNewPlatform) return 0;
  const norm = platform.trim().toLowerCase();
  if (!norm) return 0;

  const seqDb = sequenceScope(env, projectId);
  const active = await seqDb.listActiveSequencesByTrigger("platform_seen");
  let enrolled = 0;
  for (const seq of active) {
    const filter = parseTriggerFilter(seq.trigger_filter);
    if (filter?.platform && filter.platform !== norm) continue;
    if (await enrollInSequenceIfEligible(env, projectId, seq, subscriberId, at)) {
      enrolled += 1;
    }
  }
  return enrolled;
}

export async function onSubscriberUnsubscribed(
  env: Env,
  projectId: string,
  subscriberId: string,
  at = now(),
): Promise<number> {
  const seqDb = sequenceScope(env, projectId);
  return seqDb.exitAllEnrollmentsForSubscriber(subscriberId, "unsubscribed", at);
}

export async function manualEnrollSubscribers(
  env: Env,
  projectId: string,
  sequenceId: string,
  input: { subscriberIds?: string[]; filter?: ManualEnrollmentFilter; limit?: number },
  at = now(),
): Promise<
  | { ok: true; enrolled: number; skipped: number }
  | { ok: false; code: string; status: number }
> {
  const seqDb = sequenceScope(env, projectId);
  const seq = await seqDb.getSequence(sequenceId);
  if (!seq) return { ok: false, code: "not_found", status: 404 };
  if (seq.status !== "active") return { ok: false, code: "sequence_not_active", status: 409 };

  let targetIds: string[];
  if (input.subscriberIds && input.subscriberIds.length > 0) {
    targetIds = [...new Set(input.subscriberIds.map((s) => s.trim()).filter(Boolean))].slice(0, 500);
  } else if (input.filter) {
    targetIds = await seqDb.findMatchingSubscribersForManualEnroll(input.filter, input.limit ?? 500);
  } else {
    return { ok: false, code: "missing_targets", status: 400 };
  }

  let enrolled = 0;
  let skipped = 0;
  for (const subId of targetIds) {
    const ok = await enrollInSequenceIfEligible(env, projectId, seq, subId, at);
    if (ok) enrolled += 1;
    else skipped += 1;
  }
  return { ok: true, enrolled, skipped };
}

// ---------------------------------------------------------------------------
// Step condition evaluation (19.2)
// ---------------------------------------------------------------------------

async function evaluateStepConditions(
  env: Env,
  projectId: string,
  subscriberId: string,
  subscriberChannel: string,
  step: SequenceStepRow,
  categoryType: string,
): Promise<{ pass: boolean; reason?: string }> {
  const projDb = scope(env, projectId);

  // If the step's own category is a topic, respect topic opt-out (19.2).
  if (categoryType === "topic" && (await projDb.isTopicOptedOut(subscriberId, step.category_id))) {
    return { pass: false, reason: "step_category_opted_out" };
  }

  const cond: SequenceStepConditions | null = parseStepConditions(step.conditions);
  if (!cond) return { pass: true };

  const normChannel = subscriberChannel.trim().toLowerCase();
  if (cond.channel && normChannel !== cond.channel) {
    return { pass: false, reason: "channel_mismatch" };
  }
  if (cond.channel_not && normChannel === cond.channel_not) {
    return { pass: false, reason: "channel_excluded" };
  }

  if (cond.platform || cond.platform_not) {
    const platforms = new Set((await projDb.listSubscriberPlatforms(subscriberId)).map((p) => p.toLowerCase()));
    if (cond.platform && !platforms.has(cond.platform)) {
      return { pass: false, reason: "platform_not_seen" };
    }
    if (cond.platform_not && platforms.has(cond.platform_not)) {
      return { pass: false, reason: "platform_excluded" };
    }
  }

  if (cond.topic && (await projDb.isTopicOptedOut(subscriberId, cond.topic))) {
    return { pass: false, reason: "topic_opted_out" };
  }

  return { pass: true };
}

// ---------------------------------------------------------------------------
// Rendering helper for sequence step emails
// ---------------------------------------------------------------------------

async function renderSequenceStepEmail(
  env: Env,
  projectId: string,
  subscriber: { id: string; email: string; name: string | null },
  step: Pick<SequenceStepRow, "category_id" | "subject" | "preheader" | "body_md">,
  target: Awaited<ReturnType<typeof resolveDeliveryTarget>>,
): Promise<{ subject: string; html: string; text: string; headers: Record<string, string> }> {
  const { manageUrl, unsubscribeUrl: unsubUrl, topicUnsubscribeUrl } = await buildSubscriberEmailLinks(
    env,
    projectId,
    subscriber.id,
  );

  const subjectLine = oneLine(step.subject, 200);
  const preheaderLine = oneLine(step.preheader, 250);
  const escName =
    subscriber.name && subscriber.name.trim()
      ? subscriber.name
          .trim()
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
      : "";
  const greetingHtml = escName ? `<p style="margin:0 0 16px;">Hi ${escName},</p>` : "";
  const greetingText = subscriber.name && subscriber.name.trim() ? `Hi ${subscriber.name.trim()},\n\n` : "";

  const renderedLayout = renderLayout(target.layout, {
    contentHtml: `${greetingHtml}${renderMarkdown(step.body_md)}`,
    contentText: `${greetingText}${renderText(step.body_md)}`,
    subject: subjectLine,
    preheader: preheaderLine,
    manageUrl,
    unsubscribeUrl: unsubUrl,
    topicUnsubscribeUrl,
    footerAddress: target.footerAddress,
    brand: target.projectConfig.brand,
    subscriber: { email: subscriber.email, name: subscriber.name },
    category: {
      id: target.categoryId,
      label: target.categoryLabel,
      description: target.categoryDescription,
    },
  });

  return {
    subject: subjectLine,
    html: renderedLayout.html,
    text: renderedLayout.text,
    headers: listUnsubscribeHeaders(unsubUrl, target.unsubscribeMailto),
  };
}

// ---------------------------------------------------------------------------
// Step Preview & Outbox Test Run (19.7)
// ---------------------------------------------------------------------------

export async function previewSequenceStep(
  env: Env,
  projectId: string,
  input: {
    categoryId: string;
    subject?: string;
    preheader?: string;
    bodyMd?: string;
    subscriberName?: string;
  },
): Promise<
  | {
      ok: true;
      subject: string;
      preheader: string;
      html: string;
      text: string;
      resolved: ReturnType<typeof summarizeResolvedConfig>;
    }
  | { ok: false; code: string; status: number }
> {
  const categoryId = input.categoryId.trim();
  if (!categoryId) return { ok: false, code: "category_required", status: 400 };
  const projDb = scope(env, projectId);
  const cat = await projDb.getCategory(categoryId);
  if (!cat) return { ok: false, code: "category_not_found", status: 404 };
  if (cat.type !== "topic" && cat.type !== "important") {
    return { ok: false, code: "invalid_category_type", status: 400 };
  }

  const target = await resolveDeliveryTarget(env, projectId, cat.id);
  const subject = oneLine(input.subject?.trim() || `${cat.label} preview`, LIMITS.subject);
  const preheader = oneLine(input.preheader ?? "", LIMITS.preview);
  const bodyMd = input.bodyMd?.trim() ? input.bodyMd.slice(0, LIMITS.body) : "Nothing written yet.";
  const rendered = await renderSequenceStepEmail(
    env,
    projectId,
    { id: "preview", email: "alex@example.com", name: input.subscriberName?.trim() || "Alex" },
    { category_id: cat.id, subject, preheader, body_md: bodyMd },
    target,
  );

  return {
    ok: true,
    subject: rendered.subject,
    preheader,
    html: rendered.html,
    text: rendered.text,
    resolved: summarizeResolvedConfig(target.emailConfig),
  };
}

export interface SequenceTestRunItem {
  id: string;
  position: number;
  category_id: string;
  subject: string;
  created_at: string;
}

export async function testRunSequence(
  env: Env,
  projectId: string,
  sequenceId: string,
  toEmail: string,
  at = now(),
): Promise<
  | { ok: true; sent: number; outboxIds: string[]; items: SequenceTestRunItem[] }
  | { ok: false; code: string; status: number }
> {
  const seqDb = sequenceScope(env, projectId);
  const projDb = scope(env, projectId);
  const seq = await seqDb.getSequence(sequenceId);
  if (!seq) return { ok: false, code: "not_found", status: 404 };

  const steps = await seqDb.listSequenceSteps(sequenceId);
  if (!steps.length) return { ok: false, code: "no_steps", status: 400 };

  const to = toEmail.trim().toLowerCase();
  const baseMs = Number.isFinite(Date.parse(at)) ? Date.parse(at) : Date.now();
  const outboxEntries: OutboxInsert[] = [];
  const outboxIds: string[] = [];
  const items: SequenceTestRunItem[] = [];

  for (let idx = 0; idx < steps.length; idx += 1) {
    const step = steps[idx]!;
    const target = await resolveDeliveryTarget(env, projectId, step.category_id);
    const rendered = await renderSequenceStepEmail(
      env,
      projectId,
      { id: "test-preview", email: to, name: "Test Subscriber" },
      step,
      target,
    );
    const outId = `seq-test-${uuid().slice(0, 12)}`;
    const stepAt = new Date(baseMs + idx).toISOString();
    const subject = `[Step ${step.position}] ${rendered.subject}`;
    outboxIds.push(outId);
    outboxEntries.push({
      id: outId,
      categoryId: step.category_id,
      to,
      from: target.from,
      replyTo: target.replyTo ?? null,
      subject,
      headers: rendered.headers,
      html: rendered.html,
      text: rendered.text,
      createdAt: stepAt,
    });
    items.push({
      id: outId,
      position: step.position,
      category_id: step.category_id,
      subject,
      created_at: stepAt,
    });
  }

  await projDb.insertOutbox(outboxEntries);
  return { ok: true, sent: outboxEntries.length, outboxIds, items };
}

// ---------------------------------------------------------------------------
// Bounded Cron Runner (19.3)
// ---------------------------------------------------------------------------

export interface SequencesCronOptions extends PipelineOptions {
  nowMs?: number;
  maxEnrollments?: number;
  /** Shared per-connection sent counts from the same cron tick (to respect max_per_minute). */
  usedPerConnection?: Map<string, number>;
  /** Test hook: simulate a crash after sendImmediateMessage succeeds and before enrollment advances. */
  simulateCrashBeforeAdvance?: boolean;
}

export interface SequencesCronResult {
  processed: number;
  sent: number;
  idempotentHits: number;
  skipped: number;
  exited: number;
  finished: number;
  deferredByPacing: number;
  deferredByWindow: number;
  deferredByLimit: number;
  errors: number;
}

function orderDueRoundRobin(rows: DueSequenceEnrollmentRow[]): DueSequenceEnrollmentRow[] {
  const byProject = new Map<string, DueSequenceEnrollmentRow[]>();
  const projectOrder: string[] = [];
  for (const r of rows) {
    let q = byProject.get(r.project_id);
    if (!q) {
      q = [];
      byProject.set(r.project_id, q);
      projectOrder.push(r.project_id);
    }
    q.push(r);
  }
  const ordered: DueSequenceEnrollmentRow[] = [];
  let remaining = rows.length;
  while (remaining > 0) {
    for (const pid of projectOrder) {
      const q = byProject.get(pid);
      if (q && q.length > 0) {
        ordered.push(q.shift()!);
        remaining -= 1;
      }
    }
  }
  return ordered;
}

async function advanceEnrollmentPastStep(
  seqDb: ReturnType<typeof sequenceScope>,
  sequenceId: string,
  subscriberId: string,
  stepPosition: number,
  lastSentStep: number | null,
  nowMs: number,
  nowIso: string,
): Promise<boolean> {
  const following = await seqDb.getNextStepAfter(sequenceId, stepPosition);
  if (!following) {
    await seqDb.updateEnrollmentProgress(sequenceId, subscriberId, {
      currentStep: stepPosition,
      lastSentStep,
      nextDueAt: null,
      status: "finished",
      endedAt: nowIso,
      endReason: "finished",
    });
    return true;
  }
  await seqDb.updateEnrollmentProgress(sequenceId, subscriberId, {
    currentStep: stepPosition,
    lastSentStep,
    nextDueAt: addMinutesIso(nowMs, following.delay_minutes),
  });
  return false;
}

/** Re-render a sequence message from its step definition so an operator can manually resend it without mail_outbox. */
export async function renderSequenceMessageForResend(
  env: Env,
  msg: Pick<MessageRow, "project_id" | "subscriber_id" | "idempotency_key">,
): Promise<{ subject: string; html: string; text: string; headers: Record<string, string> } | null> {
  const parsed = parseSequenceIdempotencyKey(msg.idempotency_key);
  if (!parsed || parsed.projectId !== msg.project_id) return null;
  const subId = msg.subscriber_id ?? parsed.subscriberId;
  const [candidateStep, sub] = await Promise.all([
    sequenceScope(env, parsed.projectId).getNextStepAfter(parsed.sequenceId, parsed.stepPosition - 1),
    scope(env, parsed.projectId).subscriberById(subId),
  ]);
  const step = candidateStep && candidateStep.position === parsed.stepPosition ? candidateStep : null;
  if (!step || !sub) return null;
  const target = await resolveDeliveryTarget(env, parsed.projectId, step.category_id);
  return renderSequenceStepEmail(
    env,
    parsed.projectId,
    { id: sub.id, email: sub.email, name: sub.name },
    step,
    target,
  );
}

export async function runSequencesCron(
  env: Env,
  opts: SequencesCronOptions = {},
): Promise<SequencesCronResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const today = utcDayString(nowMs);
  const limit = Math.min(Math.max(opts.maxEnrollments ?? DEFAULT_MAX_CRON_ENROLLMENTS, 1), MAX_CRON_ENROLLMENTS_CEILING);
  const fetchLimit = Math.min(limit * 4, MAX_CRON_ENROLLMENTS_CEILING);

  const dueRows = await listDueSequenceEnrollments(env, nowIso, fetchLimit);

  const result: SequencesCronResult = {
    processed: 0,
    sent: 0,
    idempotentHits: 0,
    skipped: 0,
    exited: 0,
    finished: 0,
    deferredByPacing: 0,
    deferredByWindow: 0,
    deferredByLimit: 0,
    errors: 0,
  };
  if (!dueRows.length) return result;

  const instance = await getInstance(env);
  const instanceId = instance?.id ?? "local";
  const usedPerConnection = opts.usedPerConnection ?? new Map<string, number>();
  const projectConfigCache = new Map<string, ProjectConfig | null>();

  const getConfigForProject = async (projectId: string): Promise<ProjectConfig | null> => {
    const cached = projectConfigCache.get(projectId);
    if (cached !== undefined) return cached;
    const proj = await getProject(env, projectId);
    const cfg = proj ? parseProjectConfig(proj.config) : null;
    projectConfigCache.set(projectId, cfg);
    return cfg;
  };

  // Defer closed-window enrollments first so open-window projects are not starved within bounded batches.
  const openRows: DueSequenceEnrollmentRow[] = [];
  const enough = () => Boolean(opts.run && (opts.run.callsUsedUp || opts.run.queries() > MAX_QUERIES_BEFORE_ENROLLMENT));
  let stoppedByLimit = false;
  for (const row of dueRows) {
    if (enough()) {
      stoppedByLimit = true;
      break;
    }
    const projCfg = await getConfigForProject(row.project_id);
    const sendWindow = projCfg?.send_window;
    if (sendWindow?.enabled && !isInsideSendWindow(nowMs, sendWindow)) {
      result.processed += 1;
      const seqDb = sequenceScope(env, row.project_id);
      if (row.is_suppressed === 1) {
        await seqDb.exitEnrollment(row.sequence_id, row.subscriber_id, "suppressed", nowIso);
        result.exited += 1;
      } else if (row.subscriber_status !== "subscribed") {
        await seqDb.exitEnrollment(row.sequence_id, row.subscriber_id, "unsubscribed", nowIso);
        result.exited += 1;
      } else {
        const nextOpenIso = nextWindowOpenIso(nowMs, sendWindow);
        const nextOpenMs = Date.parse(nextOpenIso);
        const nextStep = await seqDb.getNextStepAfter(row.sequence_id, row.current_step);
        let expiredOverClosedWindow = false;
        if (nextStep && Number.isFinite(nextOpenMs)) {
          const key = buildSequenceIdempotencyKey(
            instanceId,
            row.project_id,
            row.sequence_id,
            nextStep.position,
            row.subscriber_id,
            row.run_number,
          );
          const existing = await getMessageByIdempotencyKey(env, key);
          if (
            existing &&
            (existing.status === "failed" || existing.status === "sending") &&
            !neverTaken(existing.error) &&
            nextOpenMs - Date.parse(existing.created_at) >= CAMPAIGN_RETRY_WINDOW_MS
          ) {
            await markMessageUnknownById(env, existing.id, existing.error, nowIso);
            const finished = await advanceEnrollmentPastStep(
              seqDb,
              row.sequence_id,
              row.subscriber_id,
              nextStep.position,
              row.last_sent_step,
              nowMs,
              nowIso,
            );
            if (finished) result.finished += 1;
            expiredOverClosedWindow = true;
          }
        }
        if (!expiredOverClosedWindow) {
          await seqDb.updateEnrollmentProgress(row.sequence_id, row.subscriber_id, {
            currentStep: row.current_step,
            nextDueAt: nextOpenIso,
          });
          result.deferredByWindow += 1;
        }
      }
      continue;
    }
    openRows.push(row);
  }

  const ordered = orderDueRoundRobin(openRows).slice(0, limit);
  if (!ordered.length) {
    if (stoppedByLimit) result.deferredByLimit = dueRows.length - result.processed;
    return result;
  }

  const blockedConnections = new Set<string>();

  for (const row of ordered) {
    if (enough()) {
      result.deferredByLimit += 1;
      continue;
    }
    result.processed += 1;
    const seqDb = sequenceScope(env, row.project_id);

    // 1. Immediate exit checks (unsubscribed or suppressed)
    if (row.is_suppressed === 1) {
      await seqDb.exitEnrollment(row.sequence_id, row.subscriber_id, "suppressed", nowIso);
      result.exited += 1;
      continue;
    }
    if (row.subscriber_status !== "subscribed") {
      await seqDb.exitEnrollment(row.sequence_id, row.subscriber_id, "unsubscribed", nowIso);
      result.exited += 1;
      continue;
    }

    // 2. Walk steps starting after current_step (skipping failed conditions until a sendable step, a future delay, or end)
    let cursorStep = row.current_step;
    let lastSentStep = row.last_sent_step;
    let guard = 0;

    while (guard < 50) {
      guard += 1;
      const step = await seqDb.getNextStepAfter(row.sequence_id, cursorStep);
      if (!step) {
        await seqDb.updateEnrollmentProgress(row.sequence_id, row.subscriber_id, {
          currentStep: cursorStep,
          lastSentStep,
          nextDueAt: null,
          status: "finished",
          endedAt: nowIso,
          endReason: "finished",
        });
        result.finished += 1;
        break;
      }

      // Resolve delivery target for this step's category
      let target: Awaited<ReturnType<typeof resolveDeliveryTarget>>;
      try {
        target = await resolveDeliveryTarget(env, row.project_id, step.category_id);
      } catch {
        result.errors += 1;
        break;
      }

      // Safety: only topic or important categories are allowed in sequences (19.2)
      if (target.categoryType !== "topic" && target.categoryType !== "important") {
        await seqDb.incrementStepStat(row.sequence_id, step.position, "skipped_count");
        cursorStep = step.position;
        result.skipped += 1;
        const following = await seqDb.getNextStepAfter(row.sequence_id, cursorStep);
        if (!following) {
          await seqDb.updateEnrollmentProgress(row.sequence_id, row.subscriber_id, {
            currentStep: cursorStep,
            lastSentStep,
            nextDueAt: null,
            status: "finished",
            endedAt: nowIso,
            endReason: "finished",
          });
          result.finished += 1;
          break;
        }
        if (following.delay_minutes > 0) {
          await seqDb.updateEnrollmentProgress(row.sequence_id, row.subscriber_id, {
            currentStep: cursorStep,
            nextDueAt: addMinutesIso(nowMs, following.delay_minutes),
          });
          break;
        }
        continue;
      }

      // 3. Evaluate step conditions (19.2)
      const condRes = await evaluateStepConditions(
        env,
        row.project_id,
        row.subscriber_id,
        row.subscriber_channel,
        step,
        target.categoryType,
      );
      if (!condRes.pass) {
        await seqDb.incrementStepStat(row.sequence_id, step.position, "skipped_count");
        cursorStep = step.position;
        result.skipped += 1;
        const following = await seqDb.getNextStepAfter(row.sequence_id, cursorStep);
        if (!following) {
          await seqDb.updateEnrollmentProgress(row.sequence_id, row.subscriber_id, {
            currentStep: cursorStep,
            lastSentStep,
            nextDueAt: null,
            status: "finished",
            endedAt: nowIso,
            endReason: "finished",
          });
          result.finished += 1;
          break;
        }
        if (following.delay_minutes > 0) {
          await seqDb.updateEnrollmentProgress(row.sequence_id, row.subscriber_id, {
            currentStep: cursorStep,
            nextDueAt: addMinutesIso(nowMs, following.delay_minutes),
          });
          break;
        }
        continue;
      }

      // 4. Project send window (7.x / 9.1): defer due sequence steps outside the local delivery window.
      const projCfg = await getConfigForProject(row.project_id);
      const sendWindow = projCfg?.send_window;
      if (sendWindow?.enabled && !isInsideSendWindow(nowMs, sendWindow)) {
        await seqDb.updateEnrollmentProgress(row.sequence_id, row.subscriber_id, {
          currentStep: cursorStep,
          nextDueAt: nextWindowOpenIso(nowMs, sendWindow),
        });
        result.deferredByWindow += 1;
        break;
      }

      // 5. Per-person daily pacing (19.2)
      const dailyCap = projCfg?.sequences?.daily_cap_per_subscriber ?? DEFAULT_DAILY_CAP_PER_SUBSCRIBER;
      if (dailyCap > 0) {
        const sentForSubToday = await seqDb.getSubscriberDailySequenceSends(row.subscriber_id, today);
        if (sentForSubToday >= dailyCap) {
          await seqDb.updateEnrollmentProgress(row.sequence_id, row.subscriber_id, {
            currentStep: cursorStep,
            nextDueAt: nextUtcDayStartIso(nowMs),
          });
          result.deferredByPacing += 1;
          break;
        }
      }

      // 5. Connection per-minute budget check (and skip connections already known failing this run)
      const connId = target.connectionRow.id;
      if (blockedConnections.has(connId)) {
        result.deferredByLimit += 1;
        break;
      }
      const alreadyUsed = usedPerConnection.get(connId) ?? 0;
      if (alreadyUsed >= target.connectionRow.max_per_minute) {
        result.deferredByLimit += 1;
        break;
      }

      // 6. Safety checks: important complaint pause (11.4.8) & layout unsubscribe (11.4.2)
      if (target.categoryType === "important") {
        const complaintStatus = await getImportantComplaintStatus(env, row.project_id, step.category_id);
        if (complaintStatus.paused) {
          result.deferredByLimit += 1;
          break;
        }
      }
      const layoutProblems = validateLayoutForCategoryType(target.layout, target.categoryType);
      if (layoutProblems.length > 0) {
        result.errors += 1;
        break;
      }

      // 7. Render & send idempotently through the delivery pipeline (19.3)
      const rendered = await renderSequenceStepEmail(
        env,
        row.project_id,
        { id: row.subscriber_id, email: row.subscriber_email, name: row.subscriber_name },
        step,
        target,
      );
      const idempotencyKey = buildSequenceIdempotencyKey(
        instanceId,
        row.project_id,
        row.sequence_id,
        step.position,
        row.subscriber_id,
        row.run_number,
      );
      const priorityOverride: "normal" | "bulk" = target.categoryPriority === "bulk" ? "bulk" : "normal";

      let sendOutcome: Awaited<ReturnType<typeof sendImmediateMessage>>;
      try {
        sendOutcome = await sendImmediateMessage(
          env,
          {
            projectId: row.project_id,
            categoryId: step.category_id,
            to: row.subscriber_email,
            subject: rendered.subject,
            html: rendered.html,
            text: rendered.text,
            headers: rendered.headers,
            subscriberId: row.subscriber_id,
            idempotencyKey,
            priorityOverride,
            isSequence: true,
          },
          opts,
        );
      } catch (err) {
        if (opts.simulateCrashAfterSend) throw err;
        result.errors += 1;
        break;
      }

      if (sendOutcome.ok) {
        if (opts.simulateCrashBeforeAdvance) {
          throw new Error("simulated_crash_before_advance");
        }

        if (sendOutcome.idempotentHit) {
          result.idempotentHits += 1;
        } else {
          result.sent += 1;
          usedPerConnection.set(connId, alreadyUsed + 1);
          await seqDb.incrementSubscriberDailySequenceSends(row.subscriber_id, today);
          await seqDb.incrementStepStat(row.sequence_id, step.position, "sent_count");
        }

        cursorStep = step.position;
        lastSentStep = step.position;
        const following = await seqDb.getNextStepAfter(row.sequence_id, cursorStep);
        if (!following) {
          await seqDb.updateEnrollmentProgress(row.sequence_id, row.subscriber_id, {
            currentStep: cursorStep,
            lastSentStep,
            nextDueAt: null,
            status: "finished",
            endedAt: nowIso,
            endReason: "finished",
          });
          result.finished += 1;
        } else {
          await seqDb.updateEnrollmentProgress(row.sequence_id, row.subscriber_id, {
            currentStep: cursorStep,
            lastSentStep,
            nextDueAt: addMinutesIso(nowMs, following.delay_minutes),
          });
        }
        break;
      }

      // Handle non-ok delivery outcomes cleanly
      if (sendOutcome.code === "suppressed") {
        await seqDb.exitEnrollment(row.sequence_id, row.subscriber_id, "suppressed", nowIso);
        result.exited += 1;
        break;
      }
      if (sendOutcome.code === "unsubscribed") {
        await seqDb.exitEnrollment(row.sequence_id, row.subscriber_id, "unsubscribed", nowIso);
        result.exited += 1;
        break;
      }
      if (sendOutcome.code === "topic_opted_out") {
        await seqDb.incrementStepStat(row.sequence_id, step.position, "skipped_count");
        cursorStep = step.position;
        result.skipped += 1;
        const following = await seqDb.getNextStepAfter(row.sequence_id, cursorStep);
        if (!following) {
          await seqDb.updateEnrollmentProgress(row.sequence_id, row.subscriber_id, {
            currentStep: cursorStep,
            lastSentStep,
            nextDueAt: null,
            status: "finished",
            endedAt: nowIso,
            endReason: "finished",
          });
          result.finished += 1;
          break;
        }
        if (following.delay_minutes > 0) {
          await seqDb.updateEnrollmentProgress(row.sequence_id, row.subscriber_id, {
            currentStep: cursorStep,
            nextDueAt: addMinutesIso(nowMs, following.delay_minutes),
          });
          break;
        }
        continue;
      }
      if (sendOutcome.code === "unknown_not_resent") {
        // 7.6 guard: outcome is unknown (may have arrived) and will not be resent automatically.
        // Advance enrollment past this step so it does not retry forever.
        cursorStep = step.position;
        if (await advanceEnrollmentPastStep(seqDb, row.sequence_id, row.subscriber_id, cursorStep, lastSentStep, nowMs, nowIso)) {
          result.finished += 1;
        }
        break;
      }
      if (sendOutcome.permanentRefusal) {
        // Definite permanent refusal (e.g. 400 validation_error/rejected): match newsletter behavior and stop retrying forever.
        cursorStep = step.position;
        result.errors += 1;
        if (await advanceEnrollmentPastStep(seqDb, row.sequence_id, row.subscriber_id, cursorStep, lastSentStep, nowMs, nowIso)) {
          result.finished += 1;
        }
        break;
      }
      if (sendOutcome.connectionBlocked) {
        blockedConnections.add(connId);
      }
      if (sendOutcome.retryAfterMs && !sendOutcome.permanentRefusal && sendOutcome.code !== "unknown_not_resent") {
        // Account/setup/unknown refusal (clearly not taken): wait before trying again (default 1 hour) without dropping the step.
        await seqDb.updateEnrollmentProgress(row.sequence_id, row.subscriber_id, {
          currentStep: cursorStep,
          nextDueAt: new Date(nowMs + sendOutcome.retryAfterMs).toISOString(),
        });
        result.deferredByLimit += 1;
        break;
      }
      if (sendOutcome.code === "daily_limit_reached" || sendOutcome.code === "in_flight") {
        result.deferredByLimit += 1;
        break;
      }

      result.errors += 1;
      break;
    }
  }

  return result;
}
