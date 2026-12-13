import type { Env } from "./env";
import { now } from "./env";
import { DEFAULT_PROJECT_ID, scope, type CampaignRow } from "./data";
import { sendCampaignBatch, type PipelineOptions } from "./delivery";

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
): Promise<{ total: number }> {
  const db = scope(env, projectId);
  const campaign = await db.getCampaign(campaignId);
  if (!campaign) throw new Error("campaign_not_found");
  if (campaign.status !== "draft" && campaign.status !== "cancelled") throw new Error("already_queued");

  const total = await db.queueCampaignRecipients(campaignId, campaign.audience, campaign.platform, now());
  return { total };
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
