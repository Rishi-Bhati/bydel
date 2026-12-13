import type { Env } from "./env";
import { now } from "./env";
import { DEFAULT_PROJECT_ID, scope, type CampaignRow } from "./data";
import { resolveDeliveryTarget, sendCampaignBatch, type PipelineOptions } from "./delivery";
import {
  checkCampaignCategoryAllowed,
  getImportantComplaintStatus,
  IMPORTANT_WARNING_TEXT,
  validateLayoutForCategoryType,
} from "./email-config";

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
): Promise<{ total: number; warning?: string }> {
  const db = scope(env, projectId);
  const campaign = await db.getCampaign(campaignId);
  if (!campaign) throw new Error("campaign_not_found");
  if (campaign.status !== "draft" && campaign.status !== "cancelled") throw new Error("already_queued");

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

  const total = await db.queueCampaignRecipients(campaignId, campaign.audience, campaign.platform, now());
  return {
    total,
    ...(target.categoryType === "important" ? { warning: IMPORTANT_WARNING_TEXT } : {}),
  };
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
    ...(outcome.refusedCode ? { refusedCode: outcome.refusedCode } : {}),
  };
}
