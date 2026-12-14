/**
 * Non-overridable email safety rules (design/11-email-config.md section 11.4).
 *
 * 11.4.1  Layouts used by `topic` or `important` categories must contain {{unsubscribe_url}} and {{footer_address}}.
 * 11.4.2  `topic` and `important` mail always carries List-Unsubscribe + List-Unsubscribe-Post (needs customHeaders).
 * 11.4.3  Suppressed addresses never mailed; unsubscribed never get topic/important; topic opt-out skips topic;
 *         transactional reaches unsubscribed but never suppressed.
 * 11.4.4  System and transactional mail carry only their own message, never promotion.
 * 11.4.5  A sender must pass its check before real sends.
 * 11.4.6  Tokens, idempotency keys, and project scoping are not configurable.
 * 11.4.7  Unsubscribed/complained addresses can only return via confirmation email; suppressed never return via signup.
 * 11.4.8  `important` shows required warning text, tracks complaint rate separately, and pauses above threshold.
 * 11.4.9  `transactional` is one-to-one via project send API only, never a campaign to a list.
 */
import type { Env } from "../env";
import { now } from "../env";
import {
  getInstanceDefault,
  normalizeEmail,
  recordConfigHistory,
  scope,
  setInstanceDefault,
  type CategoryType,
} from "../data";

export const IMPORTANT_WARNING_TEXT =
  "This reaches people who turned off every topic. Use it only for notices they need.";

export const CONFIRMATION_OFF_WARNING_TEXT =
  "Anyone can type any address into a signup form. Without confirmation emails, people can be added without asking, which causes spam complaints that hurt delivery for all your projects, and in some countries the law expects proof of consent. Bydel will require a bot check on web forms and send a welcome email with an unsubscribe link.";

export const DEFAULT_IMPORTANT_COMPLAINT_THRESHOLD = 0.001; // 0.1%

export const NON_CONFIGURABLE_FIELDS = new Set([
  "project_id",
  "projectId",
  "idempotency_key",
  "idempotencyKey",
  "idempotency_prefix",
  "token_secret",
  "tokenSecret",
  "confirm_token",
  "link_token",
  "manage_secret",
]);

const LIST_MARKETING_HEADERS = new Set([
  "list-unsubscribe",
  "list-unsubscribe-post",
  "list-id",
]);

export interface SafetyProblem {
  code: string;
  field?: string;
  message: string;
}

/** Rule 11.4.6: reject any attempt to configure tokens, idempotency keys, or project scoping. */
export function checkNonConfigurableOverrides(input: Record<string, unknown>): SafetyProblem[] {
  const problems: SafetyProblem[] = [];
  for (const key of Object.keys(input)) {
    if (NON_CONFIGURABLE_FIELDS.has(key)) {
      problems.push({
        code: "non_configurable_field",
        field: key,
        message: `Field '${key}' is not configurable (rule 11.4.6).`,
      });
    }
  }
  return problems;
}

/** Rule 11.4.9: campaigns may only send `topic` or `important` categories, never `transactional` or `system`. */
export function checkCampaignCategoryAllowed(categoryType: CategoryType): SafetyProblem | null {
  if (categoryType === "transactional") {
    return {
      code: "transactional_campaign_forbidden",
      field: "category_id",
      message:
        "A transactional category is sent only through the project send API, one recipient per call; it can never be a campaign (rule 11.4.9).",
    };
  }
  if (categoryType === "system") {
    return {
      code: "system_campaign_forbidden",
      field: "category_id",
      message: "System categories are sent only by Bydel and cannot be used for campaigns (rule 11.4.4).",
    };
  }
  return null;
}

/** Rule 11.4.9: transactional sends accept strictly one recipient per call. */
export function checkTransactionalSingleRecipient(to: string | string[]): SafetyProblem | null {
  if (Array.isArray(to)) {
    if (to.length !== 1) {
      return {
        code: "transactional_single_recipient_only",
        field: "to",
        message: "Transactional mail must target exactly one recipient per call (rule 11.4.9).",
      };
    }
    to = to[0] ?? "";
  }
  const trimmed = to.trim();
  if (!trimmed || /[,;\r\n]/.test(trimmed) || !normalizeEmail(trimmed)) {
    return {
      code: "transactional_single_recipient_only",
      field: "to",
      message: "Transactional mail must target a single recipient address per call (rule 11.4.9).",
    };
  }
  return null;
}

/** Rule 11.4.4: system and transactional mail carry only their own message, never promotion or list headers. */
export function checkNoPromotionForCategory(
  categoryType: CategoryType,
  opts: { campaignId?: string | null; headers?: Record<string, string>; promotional?: boolean },
): SafetyProblem | null {
  if (categoryType !== "system" && categoryType !== "transactional") return null;
  if (opts.campaignId) {
    return {
      code: "promotion_not_allowed",
      message: `Category type '${categoryType}' cannot carry campaign or promotional content (rule 11.4.4).`,
    };
  }
  if (opts.promotional) {
    return {
      code: "promotion_not_allowed",
      message: `Category type '${categoryType}' cannot include promotional content (rule 11.4.4).`,
    };
  }
  if (opts.headers) {
    for (const k of Object.keys(opts.headers)) {
      if (LIST_MARKETING_HEADERS.has(k.toLowerCase())) {
        return {
          code: "list_headers_not_allowed",
          field: "headers",
          message: `Category type '${categoryType}' cannot carry list header '${k}' (rule 11.4.4).`,
        };
      }
    }
  }
  return null;
}

/** Rule 11.4.8: instance-wide complaint rate threshold for `important` categories. */
export async function getImportantComplaintThreshold(env: Env): Promise<number> {
  const raw = await getInstanceDefault(env, "important_complaint_threshold");
  if (raw !== null) {
    const parsed = Number.parseFloat(raw);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 1) return parsed;
  }
  return DEFAULT_IMPORTANT_COMPLAINT_THRESHOLD;
}

export async function setImportantComplaintThreshold(env: Env, threshold: number): Promise<void> {
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new Error("invalid_threshold");
  }
  const before = await getInstanceDefault(env, "important_complaint_threshold");
  await setInstanceDefault(env, "important_complaint_threshold", String(threshold));
  await recordConfigHistory(env, {
    projectId: null,
    entity: "instance_default",
    entityId: "important_complaint_threshold",
    before: before === null ? null : { value: before },
    after: { value: String(threshold) },
  });
}

function importantResumedKey(projectId: string, categoryId: string): string {
  return `important_resumed_at:${projectId}:${categoryId}`;
}

export interface ImportantComplaintStatus {
  projectId: string;
  categoryId: string;
  sent: number;
  complained: number;
  complaintRate: number;
  threshold: number;
  paused: boolean;
  resumedAt: string | null;
}

/**
 * Rule 11.4.8: calculate an `important` category's complaint rate on its own.
 * Above the instance threshold, its campaigns pause until the operator resumes them.
 */
export async function getImportantComplaintStatus(
  env: Env,
  projectId: string,
  categoryId: string,
): Promise<ImportantComplaintStatus> {
  const [threshold, resumedAt] = await Promise.all([
    getImportantComplaintThreshold(env),
    getInstanceDefault(env, importantResumedKey(projectId, categoryId)),
  ]);
  const stats = await scope(env, projectId).getCategoryComplaintStats(categoryId, resumedAt);
  const complaintRate = stats.sent > 0 ? stats.complained / stats.sent : 0;
  const paused = stats.sent > 0 && complaintRate > threshold;
  return {
    projectId,
    categoryId,
    sent: stats.sent,
    complained: stats.complained,
    complaintRate,
    threshold,
    paused,
    resumedAt,
  };
}

/** Rule 11.4.8: operator explicitly resumes a paused `important` category. */
export async function resumeImportantCategory(
  env: Env,
  projectId: string,
  categoryId: string,
  at = now(),
): Promise<ImportantComplaintStatus> {
  const before = await getImportantComplaintStatus(env, projectId, categoryId);
  await setInstanceDefault(env, importantResumedKey(projectId, categoryId), at);
  await recordConfigHistory(env, {
    projectId,
    entity: "category_important_resume",
    entityId: categoryId,
    before: { paused: before.paused, complaintRate: before.complaintRate, resumedAt: before.resumedAt },
    after: { paused: false, resumedAt: at },
    changedAt: at,
  });
  return getImportantComplaintStatus(env, projectId, categoryId);
}
