/**
 * Sequence filter, condition, validation, and idempotency key helpers (design/19-sequences.md).
 */
import type { SequenceStatus, SequenceTrigger } from "../data";
import { LIMITS } from "../data";

export const SEQUENCE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SEQUENCE_TRIGGERS = new Set<SequenceTrigger>([
  "confirmed",
  "channel_changed",
  "topic_on",
  "platform_seen",
  "manual",
]);
export const SEQUENCE_STATUSES = new Set<SequenceStatus>(["draft", "active", "paused", "archived"]);

export interface SequenceTriggerFilter {
  channel?: string;
  topic?: string;
  platform?: string;
}

export interface SequenceStepConditions {
  subscribed?: boolean;
  channel?: string;
  channel_not?: string;
  platform?: string;
  platform_not?: string;
  topic?: string;
}

export interface SequenceStepDraft {
  position?: number;
  delay_minutes: number;
  category_id: string;
  subject: string;
  preheader?: string;
  body_md: string;
  conditions?: SequenceStepConditions | null;
}

export interface SequenceValidationProblem {
  field: string;
  message: string;
}

/**
 * Design 19.3 idempotency key:
 * `bydel:{instance}:{project}:seq:{sequence}:{step}:{subscriber}`
 * For re-entry runs (runNumber > 1), appends `:r{runNumber}` so re-entered subscribers can receive steps again.
 */
export function buildSequenceIdempotencyKey(
  instanceId: string,
  projectId: string,
  sequenceId: string,
  stepPosition: number,
  subscriberId: string,
  runNumber = 1,
): string {
  const base = `bydel:${instanceId}:${projectId}:seq:${sequenceId}:${stepPosition}:${subscriberId}`;
  return runNumber > 1 ? `${base}:r${runNumber}` : base;
}

export interface ParsedSequenceIdempotencyKey {
  instanceId: string;
  projectId: string;
  sequenceId: string;
  stepPosition: number;
  subscriberId: string;
  runNumber: number;
}

export function parseSequenceIdempotencyKey(key: string): ParsedSequenceIdempotencyKey | null {
  const parts = key.split(":");
  if (parts.length < 7 || parts[0] !== "bydel" || parts[3] !== "seq") return null;
  const instanceId = parts[1]!;
  const projectId = parts[2]!;
  const sequenceId = parts[4]!;
  const stepPosition = Number.parseInt(parts[5]!, 10);
  const subscriberId = parts[6]!;
  if (!instanceId || !projectId || !sequenceId || !subscriberId || !Number.isInteger(stepPosition) || stepPosition < 1) {
    return null;
  }
  let runNumber = 1;
  if (parts.length === 8 && /^r\d+$/.test(parts[7]!)) {
    runNumber = Number.parseInt(parts[7]!.slice(1), 10);
  } else if (parts.length !== 7) {
    return null;
  }
  return { instanceId, projectId, sequenceId, stepPosition, subscriberId, runNumber };
}

export function parseTriggerFilter(raw: string | null): SequenceTriggerFilter | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const out: SequenceTriggerFilter = {};
    if (typeof obj.channel === "string" && obj.channel.trim()) out.channel = obj.channel.trim().toLowerCase();
    if (typeof obj.topic === "string" && obj.topic.trim()) out.topic = obj.topic.trim().toLowerCase();
    if (typeof obj.platform === "string" && obj.platform.trim()) out.platform = obj.platform.trim().toLowerCase();
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

export function parseExitChannels(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .map((x) => x.trim().toLowerCase());
  } catch {
    return [];
  }
}

export function parseStepConditions(raw: string | null): SequenceStepConditions | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const out: SequenceStepConditions = {};
    if (typeof obj.subscribed === "boolean") out.subscribed = obj.subscribed;
    if (typeof obj.channel === "string" && obj.channel.trim()) out.channel = obj.channel.trim().toLowerCase();
    if (typeof obj.channel_not === "string" && obj.channel_not.trim()) {
      out.channel_not = obj.channel_not.trim().toLowerCase();
    }
    if (typeof obj.platform === "string" && obj.platform.trim()) out.platform = obj.platform.trim().toLowerCase();
    if (typeof obj.platform_not === "string" && obj.platform_not.trim()) {
      out.platform_not = obj.platform_not.trim().toLowerCase();
    }
    if (typeof obj.topic === "string" && obj.topic.trim()) out.topic = obj.topic.trim().toLowerCase();
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

export function validateTriggerFilterInput(
  raw: unknown,
  problems: SequenceValidationProblem[],
): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    problems.push({ field: "trigger_filter", message: "must be an object or null" });
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const out: SequenceTriggerFilter = {};
  for (const key of ["channel", "topic", "platform"] as const) {
    if (obj[key] !== undefined && obj[key] !== null) {
      if (typeof obj[key] !== "string" || !obj[key].trim() || obj[key].trim().length > 64) {
        problems.push({ field: `trigger_filter.${key}`, message: "must be a non-empty string (<= 64 chars)" });
      } else {
        out[key] = obj[key].trim().toLowerCase();
      }
    }
  }
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

export function validateExitChannelsInput(
  raw: unknown,
  problems: SequenceValidationProblem[],
): string | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) {
    problems.push({ field: "exit_channels", message: "must be an array of channel ids" });
    return null;
  }
  const channels: string[] = [];
  const seen = new Set<string>();
  raw.forEach((item, idx) => {
    if (typeof item !== "string" || !item.trim() || item.trim().length > 64) {
      problems.push({ field: `exit_channels[${idx}]`, message: "must be a non-empty channel id" });
      return;
    }
    const norm = item.trim().toLowerCase();
    if (!seen.has(norm)) {
      seen.add(norm);
      channels.push(norm);
    }
  });
  return channels.length ? JSON.stringify(channels) : null;
}

export function validateStepConditionsInput(
  raw: unknown,
  fieldPrefix: string,
  problems: SequenceValidationProblem[],
): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    problems.push({ field: `${fieldPrefix}.conditions`, message: "must be an object or null" });
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const out: SequenceStepConditions = {};
  if (obj.subscribed !== undefined) {
    if (typeof obj.subscribed !== "boolean") {
      problems.push({ field: `${fieldPrefix}.conditions.subscribed`, message: "must be a boolean" });
    } else {
      out.subscribed = obj.subscribed;
    }
  }
  for (const key of ["channel", "channel_not", "platform", "platform_not", "topic"] as const) {
    if (obj[key] !== undefined && obj[key] !== null) {
      if (typeof obj[key] !== "string" || !obj[key].trim() || obj[key].trim().length > 64) {
        problems.push({
          field: `${fieldPrefix}.conditions.${key}`,
          message: "must be a non-empty string (<= 64 chars)",
        });
      } else {
        out[key] = obj[key].trim().toLowerCase();
      }
    }
  }
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

export function validateStepsList(
  rawSteps: unknown,
  allowedCategories: Map<string, { type: string; enabled: number }>,
  problems: SequenceValidationProblem[],
): {
  position: number;
  delayMinutes: number;
  categoryId: string;
  subject: string;
  preheader: string;
  bodyMd: string;
  conditions: string | null;
}[] {
  if (!Array.isArray(rawSteps)) {
    problems.push({ field: "steps", message: "must be an array" });
    return [];
  }
  if (rawSteps.length > 50) {
    problems.push({ field: "steps", message: "maximum 50 steps per sequence" });
    return [];
  }

  const out: {
    position: number;
    delayMinutes: number;
    categoryId: string;
    subject: string;
    preheader: string;
    bodyMd: string;
    conditions: string | null;
  }[] = [];

  rawSteps.forEach((item, idx) => {
    const prefix = `steps[${idx}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      problems.push({ field: prefix, message: "must be an object" });
      return;
    }
    const obj = item as Record<string, unknown>;
    const position = idx + 1;

    const rawDelay = obj.delay_minutes;
    const delayMinutes =
      typeof rawDelay === "number" && Number.isInteger(rawDelay) && rawDelay >= 0 && rawDelay <= 525_600
        ? rawDelay
        : -1;
    if (delayMinutes < 0) {
      problems.push({
        field: `${prefix}.delay_minutes`,
        message: "must be an integer between 0 and 525600 (1 year)",
      });
    }

    const categoryId = typeof obj.category_id === "string" ? obj.category_id.trim() : "";
    const cat = allowedCategories.get(categoryId);
    if (!categoryId || !cat) {
      problems.push({
        field: `${prefix}.category_id`,
        message: `category '${categoryId}' does not exist in this project`,
      });
    } else if (cat.type !== "topic" && cat.type !== "important") {
      problems.push({
        field: `${prefix}.category_id`,
        message: `sequence steps must use a 'topic' or 'important' category (got '${cat.type}')`,
      });
    }

    const subject = typeof obj.subject === "string" ? obj.subject.trim() : "";
    if (!subject || subject.length > LIMITS.subject) {
      problems.push({
        field: `${prefix}.subject`,
        message: `required, max ${LIMITS.subject} characters`,
      });
    }

    const preheader = typeof obj.preheader === "string" ? obj.preheader.trim().slice(0, LIMITS.preview) : "";
    const bodyMd = typeof obj.body_md === "string" ? obj.body_md.trim() : "";
    if (!bodyMd || bodyMd.length > LIMITS.body) {
      problems.push({
        field: `${prefix}.body_md`,
        message: `required, max ${LIMITS.body} characters`,
      });
    }

    const conditions = validateStepConditionsInput(obj.conditions, prefix, problems);

    out.push({
      position,
      delayMinutes: Math.max(0, delayMinutes),
      categoryId,
      subject,
      preheader,
      bodyMd,
      conditions,
    });
  });

  return out;
}
