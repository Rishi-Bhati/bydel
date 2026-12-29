/**
 * Bydel sending pipeline (design sections 7.3, 7.6, 9, 11.1, 11.4.2).
 * Handles immediate mail (confirmations, system, test) and high-throughput batched campaign sends.
 */
import type { Env } from "../env";
import { now, uuid } from "../env";
import { NOT_CONNECTED, RECIPIENT_BUSY, type Adapter, type OutgoingMessage, type SendResult as AdapterSendResult } from "../adapters/types";
import { batchKeyFromMessageKeys } from "../adapters/resend";
import {
  adoptOldBatches,
  applyBounceOrComplaintForProject,
  batchMessageKey,
  claimCampaignMessages,
  closeCampaignRound,
  countUncertainMails,
  createMessageSending,
  fetchCampaignBatchCandidates,
  finishCampaignBatchSend,
  finishMessageSend,
  getInstance,
  getMessageByIdempotencyKey,
  giveUpCampaignRecipients,
  isSuppressed,
  listStaleSendingMessages,
  markCampaignRecipientsUnknownByIds,
  markCampaignUnclearOnOtherConnectionUnknown,
  markMessageRetrySending,
  markMessageUnknownById,
  markMessagesUnknown,
  normalizeEmail,
  scope,
  settleCampaignRecipients,
  skipCampaignRecipients,
  type CampaignBatchCandidate,
  type CampaignClaimItem,
  type CampaignRetryState,
  type CampaignRow,
  type CampaignSendOutcomeItem,
  type MessageRow,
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
import { computeSendQuota, roomBesideRepeats } from "./limits";
import { listUnsubscribeHeaders, withListUnsubscribe } from "./list-unsubscribe";
import { resolveDeliveryTarget, type ResolvedDeliveryTarget } from "./resolve";
import { isInsideSendWindow, nextWindowOpenIso } from "../send-window";

const ALLOWLISTED_HEADERS = new Set(["list-unsubscribe", "list-unsubscribe-post", "list-id"]);
const DEFAULT_STALE_SENDING_MS = 5 * 60_000;
/**
 * How long a campaign message is tried again. Resend and Unsent remember an idempotency key for 24 hours; after that
 * a retry could reach somebody twice.
 */
export const CAMPAIGN_RETRY_WINDOW_MS = 23 * 60 * 60_000;
/** A round stops after this many retryable failures in a row: the provider is down, not the addresses. */
const MAX_FAILURES_IN_A_ROW = 5;
/** Stop starting new chunks above this many D1 queries so later cron steps still have room. */
const MAX_QUERIES_BEFORE_CHUNK = 800;
/**
 * A round starts no more requests after this long; the others wait for the next one. With the time limit per request
 * (`PROVIDER_TIMEOUT_MS`) it ends well before stale recovery would call its messages `unknown`.
 */
const MAX_ROUND_SEND_MS = 2 * 60_000;
/** Mails sent one by one are claimed and written back in chunks of this many. */
const SINGLES_PER_CLAIM = 25;
/** How long a repeated batch that needs a round of its own waits while others can be mailed. */
const BIG_BATCH_WAIT_MS = 10 * 60_000;
/**
 * The provider refused a batch as a whole. One bad address is enough for that, and the answer does not say which, so these
 * people are mailed one by one from then on.
 */
const BATCH_REFUSED = "batch_refused";
/** Codes that say the provider took nothing, so repeating is safe on any adapter. */
const NOT_TAKEN_CODES = new Set([
  "bad_credentials",
  "rate_limited",
  NOT_CONNECTED,
  BATCH_REFUSED,
  "quota_exceeded",
  "access_denied",
  "account_suspended",
  "sending_paused",
  "sender_not_verified",
  "forbidden",
  "domain_not_found",
  "domain_not_active",
  "domain_not_verified",
  "missing_scope",
  "invalid_key",
  "server_misconfigured",
  "invalid_config",
  "bad_settings",
  "request_expired",
  "sending_disabled",
]);
/** Refusal codes that are strictly about this single recipient or message (never account/setup faults). */
const PERMANENT_MESSAGE_CODES = new Set([
  "inactive_recipient",
  "recipient_rejected",
  "message_too_large",
  "payload_too_large",
  "too_large",
  "invalid_message",
  "validation_error",
  "bad_request",
  "invalid_reply_to",
  "invalid_headers",
  "header_not_allowed",
  "invalid_header_value",
  "invalid_priority",
  "invalid_metadata",
  "invalid_from",
  "invalid_sender",
  "unauthorized_sender",
]);
/** Wait before retrying a sequence step blocked by an account/setup/unknown refusal. */
export const SEQUENCE_SETUP_RETRY_WAIT_MS = 60 * 60_000;
/** Give up on a sequence step after 7 days of account/setup/unknown refusals and surface in Problems. */
export const SEQUENCE_SETUP_RETRY_MAX_MS = 7 * 24 * 60 * 60_000;
const LAST_TRY = "; last try: ";
/** How long somebody whose mailbox is full or busy is left alone between two tries. */
export const BUSY_WAIT_MS = 30 * 60_000;

/** Sequence-only shared classification for first try and retry guard (includes generic non-recipient `rejected`). */
const SEQUENCE_NOT_TAKEN_CODES = new Set([...NOT_TAKEN_CODES, RECIPIENT_BUSY, "rejected"]);
function isSequenceNotTaken(error: string | null): boolean {
  return SEQUENCE_NOT_TAKEN_CODES.has(error?.split(":")[0] ?? "");
}

/**
 * From the error of a failed message: the provider certainly never took it. It can go out in another batch, under a new
 * key, whenever the provider works again. Anything else may have arrived: only the same request under the same key is
 * safe, for as long as the provider remembers that key.
 */
export function neverTaken(error: string | null): boolean {
  return NOT_TAKEN_CODES.has(error?.split(":")[0] ?? "");
}

/**
 * Not taken either. SMTP servers answer the same for one full mailbox and for a used up quota, and nothing tells them apart
 * for sure. So these people are tried again now and then, on their own, and never given up: a newsletter that stays open
 * can be cancelled, a mail nobody sent cannot be seen.
 */
const isBusy = (retry: CampaignRetryState | null) => retry?.error?.split(":")[0] === RECIPIENT_BUSY;

/** A request of their own: whatever is wrong with this address costs nobody else a try. */
const goesAlone = (retry: CampaignRetryState | null) => Boolean(retry?.error?.startsWith(BATCH_REFUSED)) || isBusy(retry);

/** The error to keep. A refusal does not make an earlier try certain, so that one stays in front (see `neverTaken`). */
function errorAfter(before: CampaignRetryState | null, error: string, certain: boolean): string {
  if (!before || !certain) return error;
  // Who has to be mailed alone stays so until the provider says yes or no to this one mail.
  if (neverTaken(before.error) && !(goesAlone(before) && neverTaken(error))) return error;
  return `${(before.error ?? "unknown").split(LAST_TRY)[0]}${LAST_TRY}${error}`;
}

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
  /** Per-cron-run state for D1 query budgeting and outbound call-limit detection. */
  run?: { queries: () => number; callsUsedUp: boolean };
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
  /** True for automated sequence (series) mails: enables newsletter-matching unclear/idempotency rules. */
  isSequence?: boolean;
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
  /** True when a non-ok sequence send is a definite permanent refusal (do not retry forever). */
  permanentRefusal?: boolean;
  /** How long a sequence step should wait before retrying a clearly-not-taken refusal (e.g. 1 hour). */
  retryAfterMs?: number;
  /** True when a failure affects the whole connection so cron should skip remaining enrollments on it this run. */
  connectionBlocked?: boolean;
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
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = opts.nowMs !== undefined ? new Date(nowMs).toISOString() : now();
  const isSequence = Boolean(input.isSequence);
  const hasIdempotency = target.adapter.capabilities.idempotency;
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

    const firstTryMs = Date.parse(existing.created_at);
    const pastRetryWindow = Number.isFinite(firstTryMs) && nowMs - firstTryMs >= CAMPAIGN_RETRY_WINDOW_MS;
    const isSafeNotTaken = isSequenceNotTaken(existing.error);
    const sameConnection = existing.connection_id === target.connectionRow.id;
    const connUpdatedMs = Date.parse(target.connectionRow.updated_at);
    const connWasEdited = target.connectionRow.updated_at !== target.connectionRow.created_at;
    // Only an edited connection whose updated_at falls between the first try and now can have changed settings.
    const connUnchanged =
      !connWasEdited ||
      !Number.isFinite(connUpdatedMs) ||
      !Number.isFinite(firstTryMs) ||
      connUpdatedMs <= firstTryMs ||
      connUpdatedMs > nowMs;

    if (isSequence && !isSafeNotTaken && (!sameConnection || !connUnchanged)) {
      // Never repeat an unclear attempt through a different connection or after connection settings changed.
      if (existing.status !== "unknown") {
        await markMessageUnknownById(env, existing.id, existing.error, nowIso);
      }
      return {
        ok: false,
        messageId: existing.id,
        status: "unknown",
        code: "unknown_not_resent",
        error: "Connection changed after an unclear attempt; will not automatically resend.",
        connectionId: existing.connection_id,
        adapterKind: target.adapter.kind,
      };
    }

    if (existing.status === "sending") {
      if (!hasIdempotency) {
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
      if (isSequence && pastRetryWindow) {
        await markMessageUnknownById(env, existing.id, existing.error, nowIso);
        return {
          ok: false,
          messageId: existing.id,
          status: "unknown",
          code: "unknown_not_resent",
          error: "Idempotency window expired before a clear answer arrived; will not automatically resend.",
          connectionId: existing.connection_id,
          adapterKind: target.adapter.kind,
        };
      }
    }

    if (existing.status === "unknown") {
      if (isSequence) {
        // On the same unchanged idempotent adapter, a row recovered from a mid-send crash (`interrupted_while_sending`)
        // or empty/unreadable 2xx (`invalid_response`) may retry with the same key while inside the 23h window.
        // Any other `unknown` (window expired, connection changed, already_accepted, delivery_uncertain) is never resent automatically.
        const retryableUnknownError =
          existing.error === "interrupted_while_sending" || Boolean(existing.error?.startsWith("invalid_response"));
        const allowIdempotentRetry = hasIdempotency && retryableUnknownError && !pastRetryWindow;
        if (!allowIdempotentRetry) {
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
      } else if (!hasIdempotency) {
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

    if (isSequence && existing.status === "failed") {
      const priorCode = existing.error?.split(":")[0] ?? "";
      if (isSafeNotTaken) {
        const pastSetupMax = Number.isFinite(firstTryMs) && nowMs - firstTryMs >= SEQUENCE_SETUP_RETRY_MAX_MS;
        if (pastSetupMax) {
          return {
            ok: false,
            messageId: existing.id,
            status: "failed",
            code: priorCode || "send_failed",
            error: existing.error ?? "Repeated setup/account failures exceeded 7 days.",
            connectionId: existing.connection_id,
            adapterKind: target.adapter.kind,
            permanentRefusal: true,
          };
        }
        const lastTryMs = Date.parse(existing.updated_at);
        if (Number.isFinite(lastTryMs) && nowMs - lastTryMs < SEQUENCE_SETUP_RETRY_WAIT_MS) {
          return {
            ok: false,
            messageId: existing.id,
            status: "failed",
            code: "deferred_setup_retry",
            error: existing.error ?? "Waiting before retrying a refused connection.",
            connectionId: existing.connection_id,
            adapterKind: target.adapter.kind,
            retryAfterMs: SEQUENCE_SETUP_RETRY_WAIT_MS - (nowMs - lastTryMs),
            ...(priorCode !== RECIPIENT_BUSY ? { connectionBlocked: true } : {}),
          };
        }
      } else {
        if (!hasIdempotency) {
          return {
            ok: false,
            messageId: existing.id,
            status: existing.status,
            code: "unknown_not_resent",
            error: "Previous attempt got no clear answer on a non-idempotent provider; will not automatically resend.",
            connectionId: existing.connection_id,
            adapterKind: target.adapter.kind,
          };
        }
        if (pastRetryWindow) {
          await markMessageUnknownById(env, existing.id, existing.error, nowIso);
          return {
            ok: false,
            messageId: existing.id,
            status: "unknown",
            code: "unknown_not_resent",
            error: "Idempotency window expired before a clear answer arrived; will not automatically resend.",
            connectionId: existing.connection_id,
            adapterKind: target.adapter.kind,
          };
        }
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
  const createdAt = existing?.created_at ?? nowIso;
  const activeMsgId = existing?.id ?? messageId;

  if (existing) {
    const claimed = await markMessageRetrySending(env, existing, nowIso);
    if (!claimed) {
      return {
        ok: false,
        messageId: existing.id,
        status: existing.status,
        code: "in_flight",
        error: "Another attempt already claimed this message.",
        connectionId: existing.connection_id,
        adapterKind: target.adapter.kind,
      };
    }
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
  runtimeConn.onCallLimit = () => {
    if (opts.run) opts.run.callsUsedUp = true;
  };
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
  const finishedAt = opts.nowMs !== undefined ? new Date(nowMs).toISOString() : now();
  const latencyMs = Math.max(0, Date.now() - startedMs);
  const rawErrorText = sendRes.ok
    ? null
    : [sendRes.code, sendRes.message].filter(Boolean).join(": ") || "send_failed";
  const beforeRetry: CampaignRetryState | null = existing
    ? { batchKey: null, idempotencyKey, error: existing.error, createdAt: existing.created_at, updatedAt: existing.updated_at }
    : null;
  const errStr = rawErrorText ?? "send_failed";
  const isInvalidResponse = !sendRes.ok && sendRes.code === "invalid_response";
  const isSingleMessageRefusal =
    !sendRes.ok &&
    !isInvalidResponse &&
    (Boolean(sendRes.permanent_recipient_failure) ||
      (!sendRes.retryable && PERMANENT_MESSAGE_CODES.has(sendRes.code ?? "")));
  const definiteNotTaken =
    !sendRes.ok &&
    !isInvalidResponse &&
    (isSequenceNotTaken(errStr) || (!sendRes.retryable && !isSingleMessageRefusal));
  const takenBefore = !sendRes.ok && Boolean(sendRes.already_accepted && existing);
  const firstTryMs = Date.parse(createdAt);
  const pastWindow = Number.isFinite(firstTryMs) && nowMs - firstTryMs >= CAMPAIGN_RETRY_WINDOW_MS;
  const pastSetupMax = Number.isFinite(firstTryMs) && nowMs - firstTryMs >= SEQUENCE_SETUP_RETRY_MAX_MS;
  const priorWasUnclear = Boolean(beforeRetry && !isSequenceNotTaken(beforeRetry.error));

  const markUnknownForSequence =
    isSequence &&
    !sendRes.ok &&
    (takenBefore ||
      isInvalidResponse ||
      (!definiteNotTaken &&
        ((Boolean(sendRes.retryable) && (!hasIdempotency || pastWindow)) ||
          (!sendRes.retryable && priorWasUnclear))));

  const permanentRefusal =
    isSequence &&
    !sendRes.ok &&
    !markUnknownForSequence &&
    ((isSingleMessageRefusal && !priorWasUnclear) || (definiteNotTaken && pastSetupMax));

  const setupRetryLater = isSequence && !sendRes.ok && definiteNotTaken && !pastSetupMax && !markUnknownForSequence;
  const connectionBlocked =
    isSequence && !sendRes.ok && ((definiteNotTaken && sendRes.code !== RECIPIENT_BUSY) || (!sendRes.ok && sendRes.retryable && !isSingleMessageRefusal));

  const errorText = sendRes.ok
    ? null
    : isSequence
      ? errorAfter(beforeRetry, errStr, !sendRes.retryable || definiteNotTaken)
      : rawErrorText;

  const newStatus: "handed" | "outbox" | "failed" | "unknown" = sendRes.ok
    ? target.adapter.kind === "outbox"
      ? "outbox"
      : "handed"
    : markUnknownForSequence
      ? "unknown"
      : "failed";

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

  if (!sendRes.ok && sendRes.permanent_recipient_failure) {
    await applyBounceOrComplaintForProject(env, to, "bounced", input.projectId, finishedAt);
  }

  return {
    ok: sendRes.ok,
    messageId: activeMsgId,
    remoteId: sendRes.remote_id,
    status: newStatus,
    connectionId: target.connectionRow.id,
    adapterKind: target.adapter.kind,
    code: sendRes.ok
      ? undefined
      : markUnknownForSequence && !(isInvalidResponse && hasIdempotency && !pastWindow)
        ? "unknown_not_resent"
        : (sendRes.code ?? "send_failed"),
    error: errorText ?? undefined,
    ...(permanentRefusal ? { permanentRefusal: true } : {}),
    ...(setupRetryLater ? { retryAfterMs: SEQUENCE_SETUP_RETRY_WAIT_MS } : {}),
    ...(connectionBlocked ? { connectionBlocked: true } : {}),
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
  /** Nobody mailed: what the day leaves is kept for uncertain mails of the campaigns `owners` (`project/campaign`). */
  heldForRepeats?: { by: "connection" | "project" | "category"; owners: string[] };
}

/** Failed tries as they have to be repeated: whole batches, in their old order, unless the provider took nothing. */
function groupByBatch<T>(rows: T[], retryOf: (row: T) => CampaignRetryState): T[][] {
  const batches = new Map<string, T[]>();
  for (const row of rows) {
    const { batchKey, idempotencyKey, error } = retryOf(row);
    const key = batchKey && !neverTaken(error) ? batchKey : idempotencyKey;
    const batch = batches.get(key);
    if (batch) batch.push(row);
    else batches.set(key, [row]);
  }
  const place = (row: T) => Number(retryOf(row).idempotencyKey.split("#")[1] ?? 0);
  return [...batches.values()].map((batch) => batch.sort((a, b) => place(a) - place(b)));
}

/**
 * Pick this round's recipients. Repeats get at most half the round while others still wait for their first try, so
 * addresses that keep failing cannot hold up the rest. For a batch provider with idempotency keys the repeat of a batch
 * is all or nothing: the key stands for the whole batch, so sending part of it would lose the other part. A batch too big
 * for that (the pace was lowered since, or an older version made it) gets a round of its own, `maxBatch` at most: when
 * nobody else can be mailed, or when its last try was before `overdue`.
 * Mails that may have arrived have to be repeated within 23 hours, everybody else can wait: new people and those the
 * provider never took get at most `spare`, what the day leaves beside those repeats (`roomBesideRepeats`).
 */
export function pickCampaignRound(
  fresh: CampaignBatchCandidate[],
  retries: CampaignBatchCandidate[],
  limit: number,
  opts: { wholeBatches: boolean; maxBatch: number; overdue: string; spare: number },
): { fresh: CampaignBatchCandidate[]; retryBatches: CampaignBatchCandidate[][] } {
  const batches = opts.wholeBatches ? groupByBatch(retries, (row) => row.retry!) : retries.map((row) => [row]);
  const canWait = (batch: CampaignBatchCandidate[]) => neverTaken(batch[0]!.retry!.error) || isBusy(batch[0]!.retry);
  let spare = opts.spare;
  fresh = fresh.slice(0, spare);
  const share = Math.max(Math.floor(limit / 2), limit - fresh.length);
  let room = share;
  const retryBatches: CampaignBatchCandidate[][] = [];
  let alone = 0;
  for (const batch of batches) {
    if (batch.length > room || (canWait(batch) && batch.length > spare)) continue;
    // A request each: not more than a run may make on the smallest plan.
    if (goesAlone(batch[0]!.retry) && ++alone > SINGLES_PER_CLAIM) continue;
    retryBatches.push(batch);
    room -= batch.length;
    if (canWait(batch)) spare -= batch.length;
  }
  const nobodyElse = !fresh.length && !retryBatches.length;
  const big = batches.find(
    (batch) =>
      batch.length > share &&
      batch.length <= opts.maxBatch &&
      (nobodyElse || batch[0]!.retry!.updatedAt <= opts.overdue),
  );
  if (big) return { fresh: [], retryBatches: [big] };
  const used = retryBatches.reduce((n, batch) => n + batch.length, 0);
  return { fresh: fresh.slice(0, Math.min(limit - used, spare)), retryBatches };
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
  let callsUsedUp = false;
  runtimeConn.onCallLimit = () => {
    callsUsedUp = true;
    if (opts.run) opts.run.callsUsedUp = true;
  };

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

  const connectionId = target.connectionRow.id;
  const batchSize = Math.max(1, target.adapter.capabilities.batchSize);
  const useBatches = batchSize > 1 && Boolean(target.adapter.sendBatch);
  const wholeBatches = useBatches && target.adapter.capabilities.idempotency;

  // JOIN queries for recipients + subscriber + suppressions + topic opt-outs (zero N+1!).
  const retryLimit = limit + batchSize + 1;
  const notTakenCodes = [...NOT_TAKEN_CODES, RECIPIENT_BUSY];
  // Unclear tries that belonged to another connection must become 'unknown', never resent here.
  await markCampaignUnclearOnOtherConnectionUnknown(env, projectId, campaignId, connectionId, notTakenCodes, now());
  const readCandidates = () =>
    fetchCampaignBatchCandidates(env, {
      projectId,
      campaignId,
      categoryId: campaign.category_id,
      connectionId,
      freshLimit: limit,
      retryLimit,
      notTakenCodes,
    });
  let found = await readCandidates();
  if (wholeBatches) {
    const old = found.retries.filter((row) => !row.retry!.batchKey && !neverTaken(row.retry!.error));
    const oldRounds = new Set(old.map((row) => row.retry!.createdAt));
    for (const at of oldRounds) {
      await adoptOldBatches(env, projectId, campaignId, connectionId, at, batchSize, batchKeyFromMessageKeys);
    }
    if (oldRounds.size) found = await readCandidates();
  }
  // What the provider never took does not run out: it can wait until the key or the quota is in order again.
  // An unclear try whose connection settings changed since its first try becomes 'unknown' and is never resent.
  const cutoff = new Date(effectiveNowMs - CAMPAIGN_RETRY_WINDOW_MS).toISOString();
  const busySince = new Date(effectiveNowMs - BUSY_WAIT_MS).toISOString();
  const connUpdatedMs = Date.parse(target.connectionRow.updated_at);
  const connWasEdited = target.connectionRow.updated_at !== target.connectionRow.created_at;
  // Only an edited connection whose updated_at falls between the first try and now can have changed settings.
  const connChangedFor = (row: CampaignBatchCandidate) =>
    connWasEdited &&
    !neverTaken(row.retry!.error) &&
    !isBusy(row.retry) &&
    Number.isFinite(connUpdatedMs) &&
    connUpdatedMs <= effectiveNowMs &&
    connUpdatedMs > Date.parse(row.retry!.createdAt);
  const changedUnclear = found.retries.filter(connChangedFor);
  if (changedUnclear.length) {
    await markCampaignRecipientsUnknownByIds(
      env,
      projectId,
      campaignId,
      changedUnclear.map((r) => r.subscriber_id),
      now(),
    );
  }
  const isOver = (row: CampaignBatchCandidate) =>
    row.retry!.createdAt < cutoff && !neverTaken(row.retry!.error) && !isBusy(row.retry);
  await giveUpCampaignRecipients(
    env,
    projectId,
    campaignId,
    found.retries.filter((r) => isOver(r) && !connChangedFor(r)).map((r) => r.subscriber_id),
  );
  // The query may have cut the last batch in two. (Those who are over are given up all the same, in parts if need be.)
  const cut = wholeBatches && found.retries.length === retryLimit ? found.retries[retryLimit - 1]!.retry!.batchKey : null;
  found.retries = found.retries.filter(
    (row) =>
      !connChangedFor(row) &&
      !isOver(row) &&
      !(isBusy(row.retry) && row.retry!.updatedAt > busySince) &&
      (!cut || row.retry!.batchKey !== cut || neverTaken(row.retry!.error)),
  );
  // Whose turn it is goes by the last try alone.
  found.retries.sort(
    (a, b) => a.retry!.updatedAt.localeCompare(b.retry!.updatedAt) || a.retry!.createdAt.localeCompare(b.retry!.createdAt),
  );
  // Counted in the database: this visit may have read only some of them, and other campaigns share the caps.
  const uncertain = await countUncertainMails(env, { connectionId, since: cutoff, notTakenCodes, lastTry: LAST_TRY });
  const beside = roomBesideRepeats(quota.rooms, uncertain, { projectId, categoryId: campaign.category_id, campaignId });
  const round = pickCampaignRound(found.fresh, found.retries, limit, {
    spare: beside.room,
    wholeBatches,
    // More than the pace of one minute if it must be, but never more than the day allows or the operator asked for.
    maxBatch: opts.requested && opts.requested > 0 ? limit : quota.allowed,
    overdue: new Date(effectiveNowMs - BIG_BATCH_WAIT_MS).toISOString(),
  });

  if (!round.fresh.length && !round.retryBatches.length) {
    // Nobody to send to now. Somebody may still wait: for stale recovery, or for a round with more room.
    await settleCampaignRecipients(env, projectId, campaignId);
    const { status, left } = await closeCampaignRound(env, projectId, campaign, now());
    const owners = [...new Set(uncertain.map((row) => `${row.project_id}/${row.campaign_id}`))];
    const held =
      beside.usedUpBy && (found.fresh.length > 0 || found.retries.length > 0) && !owners.includes(`${projectId}/${campaignId}`);
    return {
      campaignId,
      projectId,
      connectionId: target.connectionRow.id,
      attempted: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
      remaining: left,
      status,
      cappedByDailyLimit: Boolean(held),
      ...(held ? { heldForRepeats: { by: beside.usedUpBy!, owners } } : {}),
    };
  }

  const instance = await getInstance(env);
  const instanceId = instance?.id ?? "local";
  const emailBase = await resolveProjectEmailBase(env, projectId);
  const startedMs = Date.now();

  interface CampaignSendItem {
    subscriberId: string;
    messageId: string;
    to: string;
    outgoing: OutgoingMessage;
    newMsg: CampaignClaimItem;
    retry: CampaignRetryState | null;
  }
  const skippedIds: string[] = [];
  const freshItems: CampaignSendItem[] = [];
  const retryItems: CampaignSendItem[] = [];

  for (const row of [...round.fresh, ...round.retryBatches.flat()]) {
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

    // A retry is the same mail: same id, same key. The provider may have taken it although its reply got lost.
    const msgId = row.retry && row.message_id ? row.message_id : uuid();
    const idempotencyKey =
      row.retry?.idempotencyKey ?? buildIdempotencyKey(instanceId, projectId, campaign.category_id, msgId);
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

    (row.retry ? retryItems : freshItems).push({
      subscriberId: row.subscriber_id,
      messageId: msgId,
      to: email,
      outgoing,
      retry: row.retry,
      newMsg: {
        previousMessageId: row.message_id,
        ...(row.retry ? { retryOf: row.retry.updatedAt } : {}),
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
        createdAt: row.retry?.createdAt ?? "",
      },
    });
  }

  // Several busy people in a row stop the round: they go last.
  retryItems.sort((a, b) => Number(isBusy(a.retry)) - Number(isBusy(b.retry)));

  // One request each. First tries go first, so repeats that keep failing cannot stop the round before them.
  const requests: { key?: string; repeat?: boolean; items: CampaignSendItem[] }[] = [];
  if (!useBatches) {
    for (const item of [...freshItems, ...retryItems]) requests.push({ items: [item] });
  } else if (!wholeBatches) {
    const items = [...freshItems, ...retryItems.filter((item) => !goesAlone(item.retry))];
    for (let i = 0; i < items.length; i += batchSize) requests.push({ items: items.slice(i, i + batchSize) });
    for (const item of retryItems) if (goesAlone(item.retry)) requests.push({ items: [item] });
  } else {
    // At most half a round per batch, so that a repeat fits next to first tries.
    const size = Math.max(1, Math.min(batchSize, Math.floor(limit / 2)));
    const refusedItems = retryItems.filter((item) => neverTaken(item.retry!.error));
    const parts = [
      { free: freshItems, size },
      { free: refusedItems.filter((item) => !goesAlone(item.retry)), size },
      { free: refusedItems.filter((item) => goesAlone(item.retry)), size: 1 },
    ];
    for (const { free, size } of parts) {
      for (let i = 0; i < free.length; i += size) {
        const items = free.slice(i, i + size);
        const key = `${buildIdempotencyKey(instanceId, projectId, campaign.category_id, uuid())}:batch`;
        items.forEach((item, place) => {
          item.outgoing.idempotency_key = item.newMsg.idempotencyKey = batchMessageKey(key, place);
        });
        requests.push({ key, items });
      }
    }
    const uncertain = retryItems.filter((item) => !neverTaken(item.retry!.error));
    for (const items of groupByBatch(uncertain, (item) => item.retry!)) {
      const { batchKey, idempotencyKey } = items[0]!.retry!;
      requests.push({ key: batchKey ?? idempotencyKey, repeat: true, items });
    }
  }

  await skipCampaignRecipients(env, projectId, campaignId, skippedIds);

  let sent = 0;
  let failed = 0;
  let attempted = 0;
  let failuresInARow = 0;
  let stopped = false;
  const outOfTime = () => Date.now() - startedMs > MAX_ROUND_SEND_MS;

  // Claim, send and write back one chunk at a time: a crash or a database error in between costs at most that chunk.
  // A chunk is one batch request, or up to 25 requests with one person each.
  const chunks: (typeof requests)[] = [];
  for (const request of requests) {
    const last = chunks[chunks.length - 1];
    if (request.items.length === 1 && last?.[0]!.items.length === 1 && last.length < SINGLES_PER_CLAIM) last.push(request);
    else chunks.push([request]);
  }
  for (const planned of chunks) {
    if (stopped || outOfTime() || (opts.run && opts.run.queries() > MAX_QUERIES_BEFORE_CHUNK)) break;
    const claimMs = Date.now();
    const claimedAt = new Date(claimMs).toISOString();
    const wanted = planned.flatMap((request) => request.items);
    // The time for repeats runs from the first try that may have arrived.
    for (const item of wanted) if (!item.retry || neverTaken(item.retry.error)) item.newMsg.createdAt = claimedAt;
    const asUntried = (item: CampaignSendItem) => ({
      messageId: item.messageId,
      subscriberId: item.subscriberId,
      retry: item.retry,
    });
    const finish = (outcomes: CampaignSendOutcomeItem[], untried: CampaignSendItem[], more: { latencyMs?: number; undoClaim?: boolean }) =>
      finishCampaignBatchSend(env, {
        projectId,
        campaignId,
        categoryId: campaign.category_id,
        connectionId,
        finishedAt: now(),
        outcomes,
        untried: untried.map(asUntried),
        claimedAt,
        ...more,
      });

    // Pre-send 7.6 guard write.
    let claimed: Set<string>;
    try {
      claimed = await claimCampaignMessages(env, {
        projectId,
        campaign,
        messages: wanted.map((item) => item.newMsg),
        // The key of a batch stands for the whole batch.
        allOrNone: planned.some((request) => request.repeat && request.items.length > 1),
        at: claimedAt,
      });
    } catch (err) {
      // The answer of the database may have got lost after it stored the claim. Nothing was sent: undo it.
      await finish([], wanted, { undoClaim: true }).catch(() => undefined);
      throw err;
    }
    // Another round has these people, or the newsletter was cancelled: leave the rest to the next round.
    if (!claimed.size) break;
    const chunk = planned
      .map((request) => ({ ...request, items: request.items.filter((item) => claimed.has(item.messageId)) }))
      .filter((request) => request.items.length);
    const toSend = chunk.flatMap((request) => request.items);

    const results: AdapterSendResult[] = [];
    /** Per result: how a batch of more than one person was refused as a whole. */
    const refusedBatch: ("new" | "repeat" | null)[] = [];
    for (const { key, items, repeat } of chunk) {
      if (outOfTime()) break;
      let part: AdapterSendResult[];
      try {
        part = useBatches
          ? await target.adapter.sendBatch!(
              runtimeConn,
              items.map((item) => item.outgoing),
              key ? { idempotencyKey: key } : {},
            )
          : [await target.adapter.send(runtimeConn, items[0]!.outgoing)];
      } catch (err) {
        const message = err instanceof Error ? err.message : "send threw";
        part = items.map(() => ({ ok: false, code: "adapter_error", message, retryable: true }));
      }
      if (callsUsedUp) stopped = true;
      // This request never left. A provider that knows the key can be asked again anyway; for the others it was no try.
      if (callsUsedUp && !target.adapter.capabilities.idempotency && !part.some((res) => res.ok)) break;
      const answers = items.map(
        (_, j) => part[j] ?? { ok: false, code: "missing_batch_result", message: "No result returned", retryable: true },
      );
      results.push(...answers);
      for (const res of answers) {
        refusedBatch.push(items.length > 1 && !res.ok && res.whole_request ? (repeat ? "repeat" : "new") : null);
      }
      for (const res of answers) failuresInARow = !res.ok && res.retryable ? failuresInARow + 1 : 0;
      // Provider down, or it refuses the key: the others keep their place instead of failing too.
      const wholeBatchDown = items.length > 1 && failuresInARow >= items.length;
      const refused = answers.every((res) => !res.ok && res.code === "bad_credentials");
      if (stopped || refused || wholeBatchDown || failuresInARow >= MAX_FAILURES_IN_A_ROW) {
        stopped = true;
        break;
      }
    }
    attempted += results.length;

    if (opts.simulateCrashAfterSend) {
      throw new Error("simulated_crash_after_send");
    }

    const finishedAt = now();
    const latencyMs = Math.max(0, Date.now() - claimMs);
    const isOutbox = target.adapter.kind === "outbox";
    const outboxEntries: OutboxInsert[] = [];
    const outcomes: CampaignSendOutcomeItem[] = [];
    const permanentFailEmails: string[] = [];

    for (let i = 0; i < results.length; i++) {
      const item = toSend[i]!;
      const res = results[i]!;
      if (res.ok) {
        sent += 1;
        outcomes.push({
          messageId: item.messageId,
          subscriberId: item.subscriberId,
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
        let errStr = [res.code, res.message].filter(Boolean).join(": ") || "send_failed";
        // A repeated batch cannot be split: an earlier try may have arrived. Those people become `failed`.
        const nowAlone =
          refusedBatch[i] === "new" && !res.retryable && !res.already_accepted && !neverTaken(res.code ?? null);
        if (nowAlone) errStr = `${BATCH_REFUSED}: ${errStr}`;
        // The first try went through after all, its reply got lost. Do not send again (7.6).
        const takenBefore = Boolean(res.already_accepted && item.retry);
        const isInvalidRespUnknown = res.code === "invalid_response" && !target.adapter.capabilities.idempotency;
        const canRetry =
          neverTaken(errStr) ||
          res.code === RECIPIENT_BUSY ||
          (Boolean(res.retryable) && target.adapter.capabilities.idempotency);
        outcomes.push({
          messageId: item.messageId,
          subscriberId: item.subscriberId,
          ok: false,
          newStatus: takenBefore || isInvalidRespUnknown ? "unknown" : "failed",
          recipientStatus: takenBefore || isInvalidRespUnknown ? "unknown" : canRetry ? "queued" : "failed",
          remoteId: null,
          error: errorAfter(item.retry, errStr, !res.retryable || neverTaken(errStr)),
        });
        if (res.permanent_recipient_failure && !refusedBatch[i]) permanentFailEmails.push(item.to);
      }
    }

    if (outboxEntries.length) {
      const persist = opts.onOutboxPersist ?? defaultOutboxPersistHook;
      await persist(env, projectId, outboxEntries);
    }

    // These mails are out: try twice to write that down before giving up on it.
    const write = () => finish(outcomes, toSend.slice(results.length), { latencyMs });
    await write().catch(write);

    for (const email of permanentFailEmails) {
      await applyBounceOrComplaintForProject(env, email, "bounced", projectId, finishedAt);
    }
  }

  const { status, left } = await closeCampaignRound(env, projectId, campaign, now());

  return {
    campaignId,
    projectId,
    connectionId: target.connectionRow.id,
    attempted,
    sent,
    failed,
    skipped: skippedIds.length,
    remaining: left,
    status,
    cappedByDailyLimit: quota.allowed <= limit && left > 0,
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
  await markMessagesUnknown(env, stale, staleBeforeIso, now());
  return { recovered: stale };
}

export type { Adapter };
