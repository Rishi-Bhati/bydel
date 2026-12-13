/**
 * Bydel sending pipeline (design sections 7.3, 7.6, 9, 11.1, 11.4.2).
 * Handles immediate mail (confirmations, system, test) and high-throughput batched campaign sends.
 */
import type { Env } from "../env";
import { now, siteOrigin, uuid } from "../env";
import type { Adapter, OutgoingMessage, SendResult as AdapterSendResult } from "../adapters/types";
import {
  applyBounceOrComplaintForProject,
  createMessageSending,
  fetchCampaignBatchCandidates,
  finishCampaignBatchSend,
  finishMessageSend,
  getInstance,
  getMessageByIdempotencyKey,
  isSuppressed,
  listStaleSendingMessages,
  markMessageRetrySending,
  markMessagesUnknown,
  prepareCampaignBatchSending,
  scope,
  suppressIfThreeConsecutiveFailures,
  type CampaignRow,
  type CampaignSendOutcomeItem,
  type MessageRow,
  type NewSendingMessage,
  type OutboxInsert,
} from "../data";
import { oneLine } from "../markdown";
import { renderEmail } from "../template";
import { linkToken } from "../tokens";
import { loadRuntimeConnection } from "./connections";
import { computeSendQuota } from "./limits";
import { resolveDeliveryTarget, type ResolvedDeliveryTarget } from "./resolve";

const ALLOWLISTED_HEADERS = new Set(["list-unsubscribe", "list-unsubscribe-post", "list-id"]);
const DEFAULT_STALE_SENDING_MS = 5 * 60_000;
const MAX_RETRY_ATTEMPTS = 5;

export type OutboxPersistHook = (env: Env, projectId: string, entries: OutboxInsert[]) => Promise<void>;

export const defaultOutboxPersistHook: OutboxPersistHook = async (env, projectId, entries) => {
  if (!entries.length) return;
  await scope(env, projectId).insertOutbox(entries);
};

export interface PipelineOptions {
  fetch?: typeof fetch;
  onOutboxPersist?: OutboxPersistHook;
  /** Test hook: simulate a crash after adapter.send() succeeds and before DB post-send write. */
  simulateCrashAfterSend?: boolean;
}

export function buildIdempotencyKey(
  instanceId: string,
  projectId: string,
  categoryId: string,
  messageId: string,
): string {
  return `bydel:${instanceId}:${projectId}:${categoryId}:${messageId}`;
}

function filterHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (ALLOWLISTED_HEADERS.has(k.toLowerCase()) && v) {
      out[k] = v;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function estimateBytes(msg: OutgoingMessage): number {
  const enc = new TextEncoder();
  return (
    enc.encode(msg.subject).byteLength +
    enc.encode(msg.html ?? "").byteLength +
    enc.encode(msg.text ?? "").byteLength
  );
}

function checkCategoryCapabilities(target: ResolvedDeliveryTarget): { ok: true } | { ok: false; code: string; message: string } {
  // Rule 11.4.2: topic and important mail require List-Unsubscribe headers -> customHeaders capability.
  if (
    (target.categoryType === "topic" || target.categoryType === "important") &&
    !target.adapter.capabilities.customHeaders
  ) {
    return {
      ok: false,
      code: "missing_capability_custom_headers",
      message: `Connection '${target.connectionRow.id}' (${target.adapter.kind}) does not support customHeaders, which is required for '${target.categoryType}' mail (rule 11.4.2).`,
    };
  }
  return { ok: true };
}

export interface SendImmediateInput {
  projectId: string;
  categoryId: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  headers?: Record<string, string>;
  subscriberId?: string | null;
  connectionId?: string;
  /** Optional explicit idempotency key for caller-driven retries. */
  idempotencyKey?: string;
  /** Optional pre-assigned message id. */
  messageId?: string;
}

export interface SendImmediateOutcome {
  ok: boolean;
  messageId?: string;
  remoteId?: string;
  status?: MessageRow["status"];
  connectionId?: string;
  adapterKind?: string;
  code?: string;
  error?: string;
  idempotentHit?: boolean;
  suppressed?: boolean;
}

/**
 * Send one immediate message (confirmations, system emails, test sends) synchronously during the request.
 * Never waits behind campaigns; uses the immediate reserve slice of the instance daily cap.
 */
export async function sendImmediateMessage(
  env: Env,
  input: SendImmediateInput,
  opts: PipelineOptions = {},
): Promise<SendImmediateOutcome> {
  const to = input.to.trim().toLowerCase();
  const target = await resolveDeliveryTarget(env, input.projectId, input.categoryId, {
    replyTo: input.replyTo,
    connectionId: input.connectionId,
  });

  // 1. Check capabilities (rule 11.4.2)
  const capCheck = checkCategoryCapabilities(target);
  if (!capCheck.ok) {
    return {
      ok: false,
      code: capCheck.code,
      error: capCheck.message,
      connectionId: target.connectionRow.id,
      adapterKind: target.adapter.kind,
    };
  }

  // 2. Check global suppression (rule 11.4.3)
  if (await isSuppressed(env, to)) {
    return {
      ok: false,
      code: "suppressed",
      error: "Recipient address is suppressed.",
      suppressed: true,
      connectionId: target.connectionRow.id,
      adapterKind: target.adapter.kind,
    };
  }

  // For topic / important, also honor subscriber status & topic opt-out when subscriberId is provided.
  if (input.subscriberId && (target.categoryType === "topic" || target.categoryType === "important")) {
    const db = scope(env, input.projectId);
    const sub = await db.subscriberById(input.subscriberId);
    if (!sub || sub.status !== "subscribed") {
      return {
        ok: false,
        code: "unsubscribed",
        error: "Subscriber is not subscribed.",
        connectionId: target.connectionRow.id,
        adapterKind: target.adapter.kind,
      };
    }
    if (target.categoryType === "topic" && (await db.isTopicOptedOut(input.subscriberId, input.categoryId))) {
      return {
        ok: false,
        code: "topic_opted_out",
        error: "Subscriber opted out of this topic.",
        connectionId: target.connectionRow.id,
        adapterKind: target.adapter.kind,
      };
    }
  }

  // 3. Check idempotency key & 7.6 guard
  const instance = await getInstance(env);
  const instanceId = instance?.id ?? "local";
  const messageId = input.messageId ?? uuid();
  const idempotencyKey =
    input.idempotencyKey ?? buildIdempotencyKey(instanceId, input.projectId, input.categoryId, messageId);

  const existing = await getMessageByIdempotencyKey(env, idempotencyKey);
  if (existing) {
    if (
      existing.status === "handed" ||
      existing.status === "sent" ||
      existing.status === "delivered" ||
      existing.status === "outbox"
    ) {
      return {
        ok: true,
        messageId: existing.id,
        remoteId: existing.remote_id ?? undefined,
        status: existing.status,
        connectionId: existing.connection_id,
        adapterKind: target.adapter.kind,
        idempotentHit: true,
      };
    }

    if (existing.status === "sending" && !target.adapter.capabilities.idempotency) {
      return {
        ok: false,
        messageId: existing.id,
        status: existing.status,
        code: "in_flight",
        error: "Message is currently sending on an adapter without service idempotency.",
        connectionId: existing.connection_id,
        adapterKind: target.adapter.kind,
      };
    }

    if (existing.status === "unknown" && !target.adapter.capabilities.idempotency) {
      // 7.6: System mail in unknown is resent ONCE; campaign mail in unknown is left alone.
      const allowSystemResendOnce = target.categoryType === "system" && existing.attempts < 2;
      if (!allowSystemResendOnce) {
        return {
          ok: false,
          messageId: existing.id,
          status: existing.status,
          code: "unknown_not_resent",
          error: "Message status is unknown and will not be automatically resent.",
          connectionId: existing.connection_id,
          adapterKind: target.adapter.kind,
        };
      }
    }
  }

  // 4. Check daily caps (immediate can use the immediate reserve)
  const quota = await computeSendQuota(env, {
    projectId: input.projectId,
    categoryId: input.categoryId,
    connectionId: target.connectionRow.id,
    priority: target.categoryPriority,
    connectionDailyCap: target.connectionRow.daily_cap,
    projectDailyShare: target.projectConfig.daily_share,
    categoryDailyShare: target.categoryDailyShare,
  });
  if (quota.allowed <= 0) {
    return {
      ok: false,
      code: "daily_limit_reached",
      error: `Daily send limit reached (${quota.cappedBy ?? "instance"}).`,
      connectionId: target.connectionRow.id,
      adapterKind: target.adapter.kind,
    };
  }

  const subject = oneLine(input.subject, 200);
  const headers = target.adapter.capabilities.customHeaders ? filterHeaders(input.headers) : undefined;
  const outgoing: OutgoingMessage = {
    to,
    from: target.from,
    ...(target.replyTo ? { reply_to: target.replyTo } : {}),
    subject,
    html: input.html,
    text: input.text,
    ...(headers ? { headers } : {}),
    idempotency_key: idempotencyKey,
    ...(target.adapter.capabilities.priority ? { priority: target.adapterPriority } : {}),
    ...(target.route ? { route: target.route } : {}),
    tags: {
      project: input.projectId,
      category: input.categoryId,
    },
  };

  if (estimateBytes(outgoing) > target.adapter.capabilities.maxMessageBytes) {
    return {
      ok: false,
      code: "message_too_large",
      error: `Message exceeds adapter maxMessageBytes (${target.adapter.capabilities.maxMessageBytes}).`,
      connectionId: target.connectionRow.id,
      adapterKind: target.adapter.kind,
    };
  }

  // 5. Write 'sending' BEFORE calling the adapter (7.6 guard)
  const startedMs = Date.now();
  const createdAt = existing?.created_at ?? now();
  const activeMsgId = existing?.id ?? messageId;

  if (existing) {
    await markMessageRetrySending(env, existing, now());
  } else {
    await createMessageSending(env, {
      id: activeMsgId,
      projectId: input.projectId,
      categoryId: input.categoryId,
      campaignId: null,
      subscriberId: input.subscriberId ?? null,
      senderId: target.senderId,
      connectionId: target.connectionRow.id,
      idempotencyKey,
      toAddress: to,
      subject,
      createdAt,
    });
  }

  // 6. Send via adapter
  const runtimeConn = await loadRuntimeConnection(env, target.connectionRow, { fetch: opts.fetch });
  let sendRes: AdapterSendResult;
  try {
    sendRes = await target.adapter.send(runtimeConn, outgoing);
  } catch (err) {
    sendRes = {
      ok: false,
      code: "adapter_error",
      message: err instanceof Error ? err.message : "adapter send threw",
      retryable: true,
    };
  }

  if (opts.simulateCrashAfterSend) {
    throw new Error("simulated_crash_after_send");
  }

  // Persist outbox messages through src/data/ hook when using outbox adapter
  if (sendRes.ok && target.adapter.kind === "outbox") {
    const persist = opts.onOutboxPersist ?? defaultOutboxPersistHook;
    await persist(env, input.projectId, [
      {
        id: sendRes.remote_id ?? activeMsgId,
        categoryId: input.categoryId,
        to,
        from: target.from,
        replyTo: target.replyTo ?? null,
        subject,
        headers: outgoing.headers,
        html: input.html,
        text: input.text,
        createdAt: now(),
      },
    ]);
  }

  // 7. Record outcome in a single D1 batch (messages + message_stats + message_latency + send_counts)
  const finishedAt = now();
  const latencyMs = Math.max(0, Date.now() - startedMs);
  const newStatus: "handed" | "outbox" | "failed" = sendRes.ok
    ? target.adapter.kind === "outbox"
      ? "outbox"
      : "handed"
    : "failed";
  const errorText = sendRes.ok
    ? null
    : [sendRes.code, sendRes.message].filter(Boolean).join(": ") || "send_failed";

  await finishMessageSend(env, {
    id: activeMsgId,
    projectId: input.projectId,
    categoryId: input.categoryId,
    connectionId: target.connectionRow.id,
    createdAt,
    finishedAt,
    newStatus,
    remoteId: sendRes.remote_id ?? null,
    error: errorText,
    isImmediate: target.categoryPriority === "immediate",
    latencyMs,
  });

  if (!sendRes.ok) {
    if (sendRes.permanent_recipient_failure) {
      await applyBounceOrComplaintForProject(env, to, "bounced", input.projectId, finishedAt);
    } else {
      await suppressIfThreeConsecutiveFailures(env, [to], input.projectId);
    }
  }

  return {
    ok: sendRes.ok,
    messageId: activeMsgId,
    remoteId: sendRes.remote_id,
    status: newStatus,
    connectionId: target.connectionRow.id,
    adapterKind: target.adapter.kind,
    code: sendRes.ok ? undefined : (sendRes.code ?? "send_failed"),
    error: errorText ?? undefined,
  };
}

export interface CampaignBatchOutcome {
  campaignId: string;
  projectId: string;
  connectionId: string;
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

/**
 * Send one batched slice of a queued/sending campaign.
 * Uses single-query recipient JOIN + chunked D1 batches so thousands of messages
 * complete well within Workers CPU limits with zero N+1 queries.
 */
export async function sendCampaignBatch(
  env: Env,
  projectId: string,
  campaignId: string,
  opts: PipelineOptions & {
    requested?: number;
    maxForConnection?: number;
  } = {},
): Promise<CampaignBatchOutcome> {
  const db = scope(env, projectId);
  const campaign = await db.getCampaign(campaignId);
  if (!campaign) throw new Error("campaign_not_found");
  if (campaign.status !== "queued" && campaign.status !== "sending") throw new Error("not_sendable");

  const target = await resolveDeliveryTarget(env, projectId, campaign.category_id);

  // Rule 11.4.2: refuse topic/important on connections without customHeaders.
  const capCheck = checkCategoryCapabilities(target);
  if (!capCheck.ok) {
    return {
      campaignId,
      projectId,
      connectionId: target.connectionRow.id,
      attempted: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
      remaining: Math.max(0, campaign.total - campaign.sent_count - campaign.failed_count),
      status: campaign.status,
      cappedByDailyLimit: false,
      refusedCode: capCheck.code,
    };
  }

  const runtimeConn = await loadRuntimeConnection(env, target.connectionRow, { fetch: opts.fetch });

  // Respect queueDepth / queue_high_water where adapter supports it.
  if (
    target.adapter.capabilities.queueDepth &&
    target.adapter.queueDepth &&
    target.connectionRow.queue_high_water != null
  ) {
    const depth = await target.adapter.queueDepth(runtimeConn);
    if (depth >= target.connectionRow.queue_high_water) {
      return {
        campaignId,
        projectId,
        connectionId: target.connectionRow.id,
        attempted: 0,
        sent: 0,
        failed: 0,
        skipped: 0,
        remaining: Math.max(0, campaign.total - campaign.sent_count - campaign.failed_count),
        status: campaign.status,
        cappedByDailyLimit: false,
        deferredByQueueDepth: true,
      };
    }
  }

  // Quota check (respects immediate reserve, instance cap, connection cap, project share, category share).
  const quota = await computeSendQuota(env, {
    projectId,
    categoryId: campaign.category_id,
    connectionId: target.connectionRow.id,
    priority: target.categoryPriority,
    connectionDailyCap: target.connectionRow.daily_cap,
    projectDailyShare: target.projectConfig.daily_share,
    categoryDailyShare: target.categoryDailyShare,
  });

  const connPaceCap = Math.min(
    target.connectionRow.max_per_minute,
    opts.maxForConnection ?? target.connectionRow.max_per_minute,
  );
  const requestedSize = opts.requested && opts.requested > 0 ? opts.requested : connPaceCap;
  const limit = Math.min(requestedSize, connPaceCap, quota.allowed);

  if (limit <= 0) {
    return {
      campaignId,
      projectId,
      connectionId: target.connectionRow.id,
      attempted: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
      remaining: Math.max(0, campaign.total - campaign.sent_count - campaign.failed_count),
      status: campaign.status,
      cappedByDailyLimit: quota.allowed <= 0,
    };
  }

  // Single JOIN query for recipients + subscriber + suppressions + topic opt-outs (zero N+1!).
  const candidates = await fetchCampaignBatchCandidates(env, projectId, campaignId, campaign.category_id, limit);

  if (!candidates.length) {
    await db.setCampaignStatus(campaignId, "sent", now());
    return {
      campaignId,
      projectId,
      connectionId: target.connectionRow.id,
      attempted: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
      remaining: 0,
      status: "sent",
      cappedByDailyLimit: false,
    };
  }

  const instance = await getInstance(env);
  const instanceId = instance?.id ?? "local";
  const origin = siteOrigin(env);
  const batchCreatedAt = now();
  const startedMs = Date.now();

  const skippedIds: string[] = [];
  const toSend: {
    subscriberId: string;
    messageId: string;
    to: string;
    outgoing: OutgoingMessage;
    newMsg: NewSendingMessage;
  }[] = [];

  for (const row of candidates) {
    const email = row.email?.trim().toLowerCase();
    const isOptedOut = target.categoryType === "topic" && row.is_topic_opted_out === 1;
    if (!email || row.sub_status !== "subscribed" || row.is_suppressed === 1 || isOptedOut) {
      skippedIds.push(row.subscriber_id);
      continue;
    }

    const manageUrl = `${origin}/subscribe/manage?t=${await linkToken(env, row.subscriber_id, "manage", projectId)}`;
    const unsubUrl = `${origin}/subscribe/unsubscribe?t=${await linkToken(env, row.subscriber_id, "unsubscribe", projectId)}`;
    const rendered = renderEmail({
      subject: campaign.subject,
      preview: campaign.preview,
      markdown: campaign.body_md,
      name: row.name,
      manageUrl,
      unsubscribeUrl: unsubUrl,
      footerAddress: target.footerAddress,
    });

    const msgId = uuid();
    const idempotencyKey = buildIdempotencyKey(instanceId, projectId, campaign.category_id, msgId);
    const headers: Record<string, string> = {
      "List-Unsubscribe": `<${unsubUrl}>, <mailto:${target.unsubscribeMailto}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    };

    const outgoing: OutgoingMessage = {
      to: email,
      from: target.from,
      ...(target.replyTo ? { reply_to: target.replyTo } : {}),
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      ...(target.adapter.capabilities.customHeaders ? { headers } : {}),
      idempotency_key: idempotencyKey,
      ...(target.adapter.capabilities.priority ? { priority: target.adapterPriority } : {}),
      ...(target.route ? { route: target.route } : {}),
      tags: {
        project: projectId,
        category: campaign.category_id,
        campaign: campaignId,
      },
    };

    toSend.push({
      subscriberId: row.subscriber_id,
      messageId: msgId,
      to: email,
      outgoing,
      newMsg: {
        id: msgId,
        projectId,
        categoryId: campaign.category_id,
        campaignId,
        subscriberId: row.subscriber_id,
        senderId: target.senderId,
        connectionId: target.connectionRow.id,
        idempotencyKey,
        toAddress: email,
        subject: rendered.subject,
        createdAt: batchCreatedAt,
      },
    });
  }

  // Pre-send 7.6 guard write (skipped + 'sending' messages + message_stats delta) in chunked D1 batches.
  await prepareCampaignBatchSending(env, {
    projectId,
    campaignId,
    categoryId: campaign.category_id,
    connectionId: target.connectionRow.id,
    skippedSubscriberIds: skippedIds,
    messages: toSend.map((x) => x.newMsg),
    at: batchCreatedAt,
  });

  let sent = 0;
  let failed = 0;

  if (toSend.length) {
    // Send via sendBatch when batchSize > 1, otherwise send() per item.
    const results: AdapterSendResult[] = [];
    const batchSize = Math.max(1, target.adapter.capabilities.batchSize);

    if (batchSize > 1 && target.adapter.sendBatch) {
      for (let i = 0; i < toSend.length; i += batchSize) {
        const chunk = toSend.slice(i, i + batchSize);
        try {
          const chunkResults = await target.adapter.sendBatch(
            runtimeConn,
            chunk.map((c) => c.outgoing),
          );
          for (let j = 0; j < chunk.length; j++) {
            results.push(
              chunkResults[j] ?? { ok: false, code: "missing_batch_result", message: "No result returned", retryable: true },
            );
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : "batch send threw";
          for (let j = 0; j < chunk.length; j++) {
            results.push({ ok: false, code: "adapter_error", message: msg, retryable: true });
          }
        }
      }
    } else {
      for (const item of toSend) {
        try {
          results.push(await target.adapter.send(runtimeConn, item.outgoing));
        } catch (err) {
          results.push({
            ok: false,
            code: "adapter_error",
            message: err instanceof Error ? err.message : "send threw",
            retryable: true,
          });
        }
      }
    }

    if (opts.simulateCrashAfterSend) {
      throw new Error("simulated_crash_after_send");
    }

    const finishedAt = now();
    const latencyMs = Math.max(0, Date.now() - startedMs);
    const isOutbox = target.adapter.kind === "outbox";
    const outboxEntries: OutboxInsert[] = [];
    const outcomes: CampaignSendOutcomeItem[] = [];
    const permanentFailEmails: string[] = [];
    const regularFailEmails: string[] = [];

    for (let i = 0; i < toSend.length; i++) {
      const item = toSend[i]!;
      const res = results[i]!;
      if (res.ok) {
        sent += 1;
        outcomes.push({
          messageId: item.messageId,
          subscriberId: item.subscriberId,
          toAddress: item.to,
          ok: true,
          newStatus: isOutbox ? "outbox" : "handed",
          recipientStatus: isOutbox ? "sent" : "handed",
          remoteId: res.remote_id ?? null,
          error: null,
        });
        if (isOutbox) {
          outboxEntries.push({
            id: res.remote_id ?? item.messageId,
            categoryId: campaign.category_id,
            to: item.to,
            from: target.from,
            replyTo: target.replyTo ?? null,
            subject: item.outgoing.subject,
            headers: item.outgoing.headers,
            html: item.outgoing.html ?? "",
            text: item.outgoing.text ?? "",
            createdAt: finishedAt,
          });
        }
      } else {
        failed += 1;
        const errStr = [res.code, res.message].filter(Boolean).join(": ") || "send_failed";
        const canRetry = Boolean(res.retryable) && target.adapter.capabilities.idempotency && MAX_RETRY_ATTEMPTS > 1;
        outcomes.push({
          messageId: item.messageId,
          subscriberId: item.subscriberId,
          toAddress: item.to,
          ok: false,
          newStatus: "failed",
          recipientStatus: canRetry ? "queued" : "failed",
          remoteId: null,
          error: errStr,
          permanentFailure: res.permanent_recipient_failure,
        });
        if (res.permanent_recipient_failure) permanentFailEmails.push(item.to);
        else regularFailEmails.push(item.to);
      }
    }

    if (outboxEntries.length) {
      const persist = opts.onOutboxPersist ?? defaultOutboxPersistHook;
      await persist(env, projectId, outboxEntries);
    }

    await finishCampaignBatchSend(env, {
      projectId,
      campaignId,
      categoryId: campaign.category_id,
      connectionId: target.connectionRow.id,
      createdAt: batchCreatedAt,
      finishedAt,
      outcomes,
      latencyMs,
    });

    for (const email of permanentFailEmails) {
      await applyBounceOrComplaintForProject(env, email, "bounced", projectId, finishedAt);
    }
    if (regularFailEmails.length) {
      await suppressIfThreeConsecutiveFailures(env, regularFailEmails, projectId);
    }
  }

  const counts = await db.getCampaignRecipientCounts(campaignId);
  const status: CampaignRow["status"] = counts.left > 0 ? "sending" : "sent";
  await db.setCampaignStatus(campaignId, status, now(), {
    sent: counts.sent,
    failed: counts.failed,
  });

  return {
    campaignId,
    projectId,
    connectionId: target.connectionRow.id,
    attempted: toSend.length,
    sent,
    failed,
    skipped: skippedIds.length,
    remaining: counts.left,
    status,
    cappedByDailyLimit: quota.allowed <= limit && counts.left > 0,
  };
}

/**
 * 7.6 stale `sending` recovery:
 * Any message stuck in `sending` past `staleMs` becomes `unknown`.
 * Campaign mail in `unknown` is left alone; system mail in `unknown` can be resent once
 * via `sendImmediateMessage` with the same `idempotencyKey` (or via an optional callback).
 */
export async function recoverStaleSending(
  env: Env,
  opts: { staleMs?: number; nowMs?: number; limit?: number } = {},
): Promise<{ recovered: MessageRow[] }> {
  const cutoffMs = (opts.nowMs ?? Date.now()) - (opts.staleMs ?? DEFAULT_STALE_SENDING_MS);
  const staleBeforeIso = new Date(cutoffMs).toISOString();
  const stale = await listStaleSendingMessages(env, staleBeforeIso, opts.limit ?? 100);
  if (!stale.length) return { recovered: [] };
  await markMessagesUnknown(env, stale, now());
  return { recovered: stale };
}

export type { Adapter };
