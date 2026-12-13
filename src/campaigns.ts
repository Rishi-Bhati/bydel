import type { Env } from "./env";
import { now, siteOrigin } from "./env";
import { DEFAULT_PROJECT_ID, scope, type CampaignRow } from "./data";
import { linkToken } from "./tokens";
import { renderEmail } from "./template";
import { mailMode, sendMessages, sentToday, type Message } from "./mail";
import { mailConfig } from "./settings";

const BATCH_MAX = 40;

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
}

export async function sendBatch(
  env: Env,
  campaignId: string,
  requested?: number,
  projectId = DEFAULT_PROJECT_ID,
): Promise<BatchOutcome> {
  const db = scope(env, projectId);
  const campaign = await db.getCampaign(campaignId);
  if (!campaign) throw new Error("campaign_not_found");
  if (campaign.status !== "queued" && campaign.status !== "sending") throw new Error("not_sendable");

  const config = await mailConfig(env);
  const limit = config.dailySendLimit;
  const used = await sentToday(env);
  const room = Math.max(0, limit - used);
  const size = Math.min(requested && requested > 0 ? requested : BATCH_MAX, BATCH_MAX, room);

  if (size === 0) {
    return {
      campaignId,
      attempted: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
      remaining: campaign.total - campaign.sent_count - campaign.failed_count,
      status: campaign.status,
      cappedByDailyLimit: true,
    };
  }

  const pending = await db.getPendingRecipients(campaignId, size);

  if (!pending.length) {
    await db.setCampaignStatus(campaignId, "sent", now());
    return {
      campaignId,
      attempted: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
      remaining: 0,
      status: "sent",
      cappedByDailyLimit: false,
    };
  }

  const origin = siteOrigin(env);
  const footer = config.footerAddress;

  const messages: Message[] = [];
  const skipped: string[] = [];

  for (const row of pending) {
    const sub = await db.subscriberById(row.subscriber_id);
    // Unsubscribes and bounces are honored right before sending, not only at queue time.
    if (!sub || sub.status !== "subscribed") {
      skipped.push(row.subscriber_id);
      continue;
    }
    const manageUrl = `${origin}/subscribe/manage?t=${await linkToken(env, sub.id, "manage", projectId)}`;
    const unsubUrl = `${origin}/subscribe/unsubscribe?t=${await linkToken(env, sub.id, "unsubscribe", projectId)}`;
    const rendered = renderEmail({
      subject: campaign.subject,
      preview: campaign.preview,
      markdown: campaign.body_md,
      name: sub.name,
      manageUrl,
      unsubscribeUrl: unsubUrl,
      footerAddress: footer,
    });
    messages.push({
      to: sub.email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      headers: {
        "List-Unsubscribe": `<${unsubUrl}>, <mailto:unsubscribe@example.com>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    });
  }

  if (skipped.length) {
    await db.markRecipientsSkipped(campaignId, skipped);
  }

  let sent = 0;
  let failed = 0;
  if (messages.length) {
    await db.setCampaignStatus(campaignId, "sending", now());
    const result = await sendMessages(env, messages, campaign.category_id, projectId);

    const okIds = new Map(result.ok.map((r) => [r.to, r.providerId]));
    const errors = new Map(result.failed.map((r) => [r.to, r.error]));
    const connectionId = mailMode(env) === "resend" ? "resend" : "outbox-default";

    for (const row of pending) {
      if (!messages.some((m) => m.to === row.email)) continue;
      const providerId = okIds.get(row.email);
      if (providerId) {
        sent += 1;
        await db.recordRecipientSendOutcome({
          campaignId,
          categoryId: campaign.category_id,
          subscriberId: row.subscriber_id,
          existingMessageId: row.message_id,
          providerId,
          connectionId,
          senderId: "default",
          at: now(),
        });
      } else {
        failed += 1;
        await db.recordRecipientSendOutcome({
          campaignId,
          categoryId: campaign.category_id,
          subscriberId: row.subscriber_id,
          existingMessageId: row.message_id,
          error: errors.get(row.email) ?? "send failed",
          connectionId,
          senderId: "default",
          at: now(),
        });
      }
    }
  }

  const counts = await db.getCampaignRecipientCounts(campaignId);
  const status: CampaignRow["status"] = counts.left > 0 ? "sending" : "sent";
  await db.setCampaignStatus(campaignId, status, now(), {
    sent: counts.sent || sent,
    failed: counts.failed || failed,
  });

  return {
    campaignId,
    attempted: messages.length,
    sent,
    failed,
    skipped: skipped.length,
    remaining: counts.left,
    status,
    cappedByDailyLimit: room <= BATCH_MAX,
  };
}
