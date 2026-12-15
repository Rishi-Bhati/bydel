import type { Env } from "./env";
import { now } from "./env";
import { DEFAULT_PROJECT_ID, scope, type CampaignRow, type ProjectScope } from "./data";
import { resolveDeliveryTarget, sendCampaignBatch, type PipelineOptions } from "./delivery";
import {
  checkCampaignCategoryAllowed,
  getImportantComplaintStatus,
  IMPORTANT_WARNING_TEXT,
  validateLayoutForCategoryType,
} from "./email-config";

const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:\d{2})$/;

export type ScheduledAtValidation =
  | { ok: true; value: string | null }
  | { ok: false; code: "invalid_scheduled_at" | "scheduled_at_in_past" | "scheduled_at_too_far"; message: string };

/**
 * Validate `scheduled_at` for campaigns: must be null/empty or a valid ISO-8601 UTC/offset
 * timestamp strictly in the future and at most 1 year ahead.
 */
export function validateScheduledAt(raw: unknown, nowMs = Date.now()): ScheduledAtValidation {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== "string") {
    return { ok: false, code: "invalid_scheduled_at", message: "scheduled_at must be an ISO-8601 timestamp or null." };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }

  const m = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!m) {
    return {
      ok: false,
      code: "invalid_scheduled_at",
      message: "scheduled_at must be an ISO-8601 UTC timestamp (e.g. 2026-12-20T09:00:00Z).",
    };
  }
  const year = Number.parseInt(m[1]!, 10);
  const month = Number.parseInt(m[2]!, 10);
  const day = Number.parseInt(m[3]!, 10);
  const hour = Number.parseInt(m[4]!, 10);
  const minute = Number.parseInt(m[5]!, 10);
  const second = m[6] ? Number.parseInt(m[6], 10) : 0;
  const cal = new Date(Date.UTC(year, month - 1, day));
  if (
    cal.getUTCFullYear() !== year ||
    cal.getUTCMonth() !== month - 1 ||
    cal.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return { ok: false, code: "invalid_scheduled_at", message: "scheduled_at is not a valid calendar date/time." };
  }
  const offset = m[8]!;
  if (offset !== "Z") {
    const offH = Number.parseInt(offset.slice(1, 3), 10);
    const offM = Number.parseInt(offset.slice(4, 6), 10);
    if (offH > 23 || offM > 59) {
      return { ok: false, code: "invalid_scheduled_at", message: "scheduled_at has an invalid timezone offset." };
    }
  }

  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    return { ok: false, code: "invalid_scheduled_at", message: "scheduled_at could not be parsed." };
  }
  if (ms <= nowMs) {
    return { ok: false, code: "scheduled_at_in_past", message: "scheduled_at must be in the future." };
  }
  const maxDate = new Date(nowMs);
  maxDate.setUTCFullYear(maxDate.getUTCFullYear() + 1);
  if (ms > maxDate.getTime()) {
    return { ok: false, code: "scheduled_at_too_far", message: "scheduled_at cannot be more than 1 year ahead." };
  }

  return { ok: true, value: new Date(ms).toISOString() };
}

export async function estimate(
  env: Env,
  audience: CampaignRow["audience"],
  platform: string | null,
  projectId = DEFAULT_PROJECT_ID,
): Promise<number> {
  return scope(env, projectId).estimateAudience(audience, platform);
}

export async function queueCampaign(
  env: Env,
  campaignId: string,
  projectId = DEFAULT_PROJECT_ID,
  opts: { scheduledAt?: unknown; hasScheduledAt?: boolean; nowMs?: number; allowEmpty?: boolean } = {},
): Promise<{ total: number; scheduledAt: string | null; warning?: string }> {
  const db = scope(env, projectId);
  const campaign = await db.getCampaign(campaignId);
  if (!campaign) throw new Error("campaign_not_found");
  if (campaign.status !== "draft" && campaign.status !== "cancelled") throw new Error("already_queued");

  const nowMs = opts.nowMs ?? Date.now();
  let scheduledAt: string | null;
  if (opts.hasScheduledAt || opts.scheduledAt !== undefined) {
    const check = validateScheduledAt(opts.scheduledAt, nowMs);
    if (!check.ok) throw new Error(check.code);
    scheduledAt = check.value;
  } else if (campaign.status === "draft" && campaign.scheduled_at) {
    const check = validateScheduledAt(campaign.scheduled_at, nowMs);
    if (!check.ok) throw new Error(check.code);
    scheduledAt = check.value;
  } else {
    scheduledAt = null;
  }

  const target = await resolveDeliveryTarget(env, projectId, campaign.category_id, {
    campaignLayoutId: campaign.layout_id,
  });

  // Rule 11.4.9 & 11.4.4: transactional and system categories can never be queued as campaigns.
  const catErr = checkCampaignCategoryAllowed(target.categoryType);
  if (catErr) throw new Error(catErr.code);

  // Rule 11.4.1: layout used by topic or important category must contain {{unsubscribe_url}} and {{footer_address}}.
  const layoutProblems = validateLayoutForCategoryType(target.layout, target.categoryType);
  if (layoutProblems.length) throw new Error(layoutProblems[0]!.code);

  // Rule 11.4.8: pause important campaigns if complaint rate exceeds instance threshold.
  if (target.categoryType === "important") {
    const complaintStatus = await getImportantComplaintStatus(env, projectId, campaign.category_id);
    if (complaintStatus.paused) throw new Error("important_complaint_paused");
  }

  // Queueing to nobody is refused unless the caller confirmed it (`allow_empty`): an empty
  // audience is almost always a mistake (no subscriber yet, wrong channel or platform filter).
  if (!opts.allowEmpty && (await db.estimateAudience(campaign.audience, campaign.platform)) === 0) {
    throw new Error("no_recipients");
  }

  const total = await db.queueCampaignRecipients(
    campaignId,
    campaign.audience,
    campaign.platform,
    now(),
    scheduledAt,
  );
  return {
    total,
    scheduledAt,
    ...(target.categoryType === "important" ? { warning: IMPORTANT_WARNING_TEXT } : {}),
  };
}

const LOCKED_CAMPAIGN_KEYS = [
  "category_id",
  "layout_id",
  "subject",
  "preview",
  "body_md",
  "audience",
  "platform",
] as const;

export async function rescheduleQueuedCampaign(
  db: ProjectScope,
  campaign: CampaignRow,
  body: Record<string, unknown>,
  nowMs = Date.now(),
): Promise<{ ok: true; campaign: CampaignRow } | { ok: false; code: string; status: number; extra?: Record<string, unknown> }> {
  if (campaign.status !== "queued") {
    return { ok: false, code: "campaign_locked", status: 409, extra: { status: campaign.status } };
  }
  if (LOCKED_CAMPAIGN_KEYS.some((k) => body[k] !== undefined)) {
    return { ok: false, code: "campaign_locked", status: 409, extra: { status: campaign.status } };
  }
  if (body.scheduled_at === undefined) {
    return { ok: false, code: "nothing_to_update", status: 400 };
  }
  const check = validateScheduledAt(body.scheduled_at, nowMs);
  if (!check.ok) {
    return { ok: false, code: check.code, status: 400, extra: { message: check.message } };
  }
  const updated = (await db.updateCampaignFields(campaign.id, ["scheduled_at = ?"], [check.value], now()))!;
  return { ok: true, campaign: updated };
}

export interface BatchOutcome {
  campaignId: string;
  attempted: number;
  sent: number;
  failed: number;
  skipped: number;
  remaining: number;
  status: CampaignRow["status"];
  cappedByDailyLimit: boolean;
  deferredByQueueDepth?: boolean;
  deferredByWindow?: boolean;
  deferredBySchedule?: boolean;
  nextWindowAt?: string;
  refusedCode?: string;
}

export async function sendBatch(
  env: Env,
  campaignId: string,
  requested?: number,
  projectId = DEFAULT_PROJECT_ID,
  opts?: PipelineOptions & { maxForConnection?: number },
): Promise<BatchOutcome> {
  const outcome = await sendCampaignBatch(env, projectId, campaignId, {
    ...opts,
    requested,
  });
  return {
    campaignId: outcome.campaignId,
    attempted: outcome.attempted,
    sent: outcome.sent,
    failed: outcome.failed,
    skipped: outcome.skipped,
    remaining: outcome.remaining,
    status: outcome.status,
    cappedByDailyLimit: outcome.cappedByDailyLimit,
    ...(outcome.deferredByQueueDepth ? { deferredByQueueDepth: true } : {}),
    ...(outcome.deferredByWindow ? { deferredByWindow: true } : {}),
    ...(outcome.deferredBySchedule ? { deferredBySchedule: true } : {}),
    ...(outcome.nextWindowAt ? { nextWindowAt: outcome.nextWindowAt } : {}),
    ...(outcome.refusedCode ? { refusedCode: outcome.refusedCode } : {}),
  };
}
