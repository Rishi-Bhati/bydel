/**
 * Bydel sending pipeline (design sections 7.3, 7.6, 9, 11.1, 11.4.2).
 * Handles immediate mail (confirmations, system, test) and high-throughput batched campaign sends.
 */
import type { Env } from "../env";
import { now, uuid } from "../env";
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
  normalizeEmail,
  prepareCampaignBatchSending,
  scope,
  suppressIfThreeConsecutiveFailures,
  type CampaignRow,
  type CampaignSendOutcomeItem,
  type MessageRow,
  type NewSendingMessage,
  type OutboxInsert,
} from "../data";
import { oneLine, renderMarkdown, renderText } from "../markdown";
import {
  checkCampaignCategoryAllowed,
  checkNoPromotionForCategory,
  checkTransactionalSingleRecipient,
  getImportantComplaintStatus,
  renderLayout,
  validateLayoutForCategoryType,
} from "../email-config";
import { buildSubscriberEmailLinks, resolveProjectEmailBase } from "../email-links";
import { loadRuntimeConnection } from "./connections";
import { computeSendQuota } from "./limits";
import { listUnsubscribeHeaders, withListUnsubscribe } from "./list-unsubscribe";
import { resolveDeliveryTarget, type ResolvedDeliveryTarget } from "./resolve";
import { isInsideSendWindow, nextWindowOpenIso } from "../send-window";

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
  /** Deterministic clock override for schedule and send-window checks. */
  nowMs?: number;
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

function checkSenderReady(
  target: ResolvedDeliveryTarget,
  opts: { isTestSend?: boolean } = {},
): { ok: true } | { ok: false; code: string; message: string } {
  // Table 11.1 row 1: a project must have a sender (no instance default sender).
  if (!target.senderRow) {
    return {
      ok: false,
      code: "sender_missing",
      message: `No sender found for project '${target.projectId}' and category '${target.categoryId}' (section 11.1).`,
    };
  }
  // Rule 11.4.5: a sender must pass its check before real sends.
  if (!opts.isTestSend && target.senderRow.check_status !== "ok") {
    const code = target.senderRow.check_status === "rejected" ? "sender_rejected" : "sender_not_checked";
    return {
      ok: false,
      code,
      message: `Sender '${target.senderRow.id}' has check_status '${target.senderRow.check_status}' and must pass its adapter check before real sends (rule 11.4.5).`,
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
  /** Explicit promotional flag rejected for system/transactional categories (rule 11.4.4). */
  promotional?: boolean;
  /** Optional priority override (e.g., sequences always run at normal/bulk, never immediate). */
  priorityOverride?: "normal" | "bulk";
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
 * Pre-flight check: whether a project currently has a valid, checked sender and
 * delivery connection configured for immediate sends of the given category.
 * Used before consuming confirmation throttle slots so deterministically broken
 * projects do not consume-then-refund in a loop (security audit F6).
 */
export async function canSendImmediateCategory(
  env: Env,
  projectId: string,
  categoryId: string,
): Promise<{ ok: true } | { ok: false; code: string; error: string }> {
  try {
    const target = await resolveDeliveryTarget(env, projectId, categoryId);
    const senderCheck = checkSenderReady(target, { isTestSend: categoryId === "test" });
    if (!senderCheck.ok) {
      return { ok: false, code: senderCheck.code, error: senderCheck.message };
    }
    const capCheck = checkCategoryCapabilities(target);
    if (!capCheck.ok) {
      return { ok: false, code: capCheck.code, error: capCheck.message };
    }
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message.slice(0, 120) : "delivery_not_configured";
    return { ok: false, code: "delivery_not_configured", error: msg };
  }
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

  // 0a. Rule 11.4.5 + 11.1: sender must exist and pass its adapter check before real sends.
  const senderCheck = checkSenderReady(target, { isTestSend: input.categoryId === "test" });
  if (!senderCheck.ok) {
    return {
      ok: false,
      code: senderCheck.code,
      error: senderCheck.message,
      connectionId: target.connectionRow.id,
      adapterKind: target.adapter.kind,
    };
  }

  // 0b. Rule 11.4.9: every immediate send (including test and system sends) must target a single recipient.
  const singleErr = checkTransactionalSingleRecipient(input.to);
  if (singleErr) {
    return {
      ok: false,
      code: singleErr.code,
      error: singleErr.message,
      connectionId: target.connectionRow.id,
      adapterKind: target.adapter.kind,
    };
  }

  // 0c. Rule 11.4.4: system and transactional mail carry only their own message, never promotion or list headers.
  const promoErr = checkNoPromotionForCategory(target.categoryType, {
    headers: input.headers,
    promotional: input.promotional,
  });
  if (promoErr) {
    return {
      ok: false,
      code: promoErr.code,
      error: promoErr.message,
      connectionId: target.connectionRow.id,
      adapterKind: target.adapter.kind,
    };
  }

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

  // 2. Check global suppression (rule 11.4.3) — applies to ALL category types including transactional.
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

  // Whose unsubscribe link the mail carries: the subscriber it is for, also when only the address was given.
  let linkSubscriberId = input.subscriberId ?? null;

  // Rule 11.4.3: for topic / important, honor subscriber status & topic opt-out (by subscriberId or email).
  if (target.categoryType === "topic" || target.categoryType === "important") {
    const db = scope(env, input.projectId);
    const sub = input.subscriberId
      ? await db.subscriberById(input.subscriberId)
      : await db.subscriberByEmail(to);
    if (input.subscriberId && (!sub || sub.status !== "subscribed")) {
      return {
        ok: false,
        code: "unsubscribed",
        error: "Subscriber is not subscribed.",
        connectionId: target.connectionRow.id,
        adapterKind: target.adapter.kind,
      };
    }
    if (!input.subscriberId && sub && sub.status !== "subscribed") {
      return {
        ok: false,
        code: "unsubscribed",
        error: "Subscriber is not subscribed.",
        connectionId: target.connectionRow.id,
        adapterKind: target.adapter.kind,
      };
    }
    linkSubscriberId = sub?.id ?? null;
    if (sub && target.categoryType === "topic" && (await db.isTopicOptedOut(sub.id, input.categoryId))) {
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
  const effectivePriority = input.priorityOverride ?? target.categoryPriority;
  const quota = await computeSendQuota(env, {
    projectId: input.projectId,
    categoryId: input.categoryId,
    connectionId: target.connectionRow.id,
    priority: effectivePriority,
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
  let headers = target.adapter.capabilities.customHeaders ? filterHeaders(input.headers) : undefined;
  // Rule 11.4.2: topic and important mail always carries List-Unsubscribe and List-Unsubscribe-Post.
  // Someone who is not a subscriber has no link of their own, only the project's address. Without one
  // they would have no way out, so the mail is refused.
  if (target.categoryType === "topic" || target.categoryType === "important") {
    const link = linkSubscriberId
      ? (await buildSubscriberEmailLinks(env, input.projectId, linkSubscriberId)).unsubscribeUrl
      : null;
    const complete = withListUnsubscribe(headers, link, target.unsubscribeMailto);
    if (!complete) {
      return {
        ok: false,
        code: "no_unsubscribe_target",
        error: `'${input.categoryId}' mail must offer a way to unsubscribe (rule 11.4.2), but the recipient is not a subscriber and the project has no unsubscribe address.`,
        connectionId: target.connectionRow.id,
        adapterKind: target.adapter.kind,
      };
    }
    headers = complete;
  }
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
  deferredByWindow?: boolean;
  deferredBySchedule?: boolean;
  nextWindowAt?: string;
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

  const target = await resolveDeliveryTarget(env, projectId, campaign.category_id, {
    campaignLayoutId: campaign.layout_id,
  });

  const makeRefused = (refusedCode: string): CampaignBatchOutcome => ({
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
    refusedCode,
  });

  // Rule 11.4.9 & 11.4.4: transactional and system categories can never be sent as campaigns.
  const campCatErr = checkCampaignCategoryAllowed(target.categoryType);
  if (campCatErr) return makeRefused(campCatErr.code);

  // Rule 11.4.5 + 11.1: sender must exist and pass its check before real sends.
  const senderCheck = checkSenderReady(target);
  if (!senderCheck.ok) return makeRefused(senderCheck.code);

  // Rule 11.4.1: layout used by topic or important category must contain {{unsubscribe_url}} and {{footer_address}}.
  const layoutProblems = validateLayoutForCategoryType(target.layout, target.categoryType);
  if (layoutProblems.length) return makeRefused(layoutProblems[0]!.code);

  // Rule 11.4.2: refuse topic/important on connections without customHeaders.
  const capCheck = checkCategoryCapabilities(target);
  if (!capCheck.ok) return makeRefused(capCheck.code);

  // Rule 11.4.8: pause important campaigns if complaint rate exceeds instance threshold until operator resumes.
  if (target.categoryType === "important") {
    const complaintStatus = await getImportantComplaintStatus(env, projectId, campaign.category_id);
    if (complaintStatus.paused) return makeRefused("important_complaint_paused");
  }

  const effectiveNowMs = opts.nowMs ?? Date.now();
  const initialRemaining = Math.max(0, campaign.total - campaign.sent_count - campaign.failed_count);

  // Scheduled campaign: do not start before scheduled_at.
  if (campaign.status === "queued" && campaign.scheduled_at) {
    const schedMs = Date.parse(campaign.scheduled_at);
    if (Number.isFinite(schedMs) && schedMs > effectiveNowMs) {
      return {
        campaignId,
        projectId,
        connectionId: target.connectionRow.id,
        attempted: 0,
        sent: 0,
        failed: 0,
        skipped: 0,
        remaining: initialRemaining,
        status: campaign.status,
        cappedByDailyLimit: false,
        deferredBySchedule: true,
      };
    }
  }

  // Project send window: defer campaign batches outside local delivery hours.
  const sendWindow = target.projectConfig.send_window;
  if (sendWindow?.enabled && !isInsideSendWindow(effectiveNowMs, sendWindow)) {
    return {
      campaignId,
      projectId,
      connectionId: target.connectionRow.id,
      attempted: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
      remaining: initialRemaining,
      status: campaign.status,
      cappedByDailyLimit: false,
      deferredByWindow: true,
      nextWindowAt: nextWindowOpenIso(effectiveNowMs, sendWindow),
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
    const counts = await db.getCampaignRecipientCounts(campaignId);
    await db.setCampaignStatus(campaignId, "sent", now(), {
      sent: counts.sent,
      failed: counts.failed,
    });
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
  const emailBase = await resolveProjectEmailBase(env, projectId);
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
    const email = normalizeEmail(row.email);
    const singleErr = email ? checkTransactionalSingleRecipient(email) : null;
    const isOptedOut = target.categoryType === "topic" && row.is_topic_opted_out === 1;
    if (!email || singleErr || row.sub_status !== "subscribed" || row.is_suppressed === 1 || isOptedOut) {
      skippedIds.push(row.subscriber_id);
      continue;
    }

    const { manageUrl, unsubscribeUrl: unsubUrl, topicUnsubscribeUrl } = await buildSubscriberEmailLinks(
      env,
      projectId,
      row.subscriber_id,
      { base: emailBase },
    );
    const subjectLine = oneLine(campaign.subject, 200);
    const previewLine = oneLine(campaign.preview, 250);
    const escName = row.name && row.name.trim()
      ? row.name.trim().replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
      : "";
    const greetingHtml = escName ? `<p style="margin:0 0 16px;">Hi ${escName},</p>` : "";
    const greetingText = row.name && row.name.trim() ? `Hi ${row.name.trim()},\n\n` : "";
    const renderedLayout = renderLayout(target.layout, {
      contentHtml: `${greetingHtml}${renderMarkdown(campaign.body_md)}`,
      contentText: `${greetingText}${renderText(campaign.body_md)}`,
      subject: subjectLine,
      preheader: previewLine,
      manageUrl,
      unsubscribeUrl: unsubUrl,
      topicUnsubscribeUrl,
      footerAddress: target.footerAddress,
      brand: target.projectConfig.brand,
      subscriber: { email, name: row.name },
      category: {
        id: target.categoryId,
        label: target.categoryLabel,
        description: target.categoryDescription,
      },
    });
    const rendered = { subject: subjectLine, html: renderedLayout.html, text: renderedLayout.text };

    const msgId = uuid();
    const idempotencyKey = buildIdempotencyKey(instanceId, projectId, campaign.category_id, msgId);
    const headers = listUnsubscribeHeaders(unsubUrl, target.unsubscribeMailto);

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
