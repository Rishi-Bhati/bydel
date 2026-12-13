import type { Env } from "./env";
import { listPendingCampaignsAcrossProjects } from "./data";
import { sendBatch } from "./campaigns";

/**
 * Every five minutes: advance queued campaigns by one batch.
 * Bounded so a cron run never approaches the Worker CPU or provider limits.
 */
export async function runCron(env: Env): Promise<void> {
  const campaigns = await listPendingCampaignsAcrossProjects(env, 3);

  for (const campaign of campaigns) {
    try {
      const outcome = await sendBatch(env, campaign.id, undefined, campaign.project_id);
      if (outcome.cappedByDailyLimit && outcome.attempted === 0) break;
    } catch (error) {
      console.error("cron: campaign batch failed", campaign.project_id, campaign.id, error);
    }
  }
}
