/**
 * Inbound delivery webhooks and status polling (design 7.7).
 * - Signature is verified FIRST by each adapter's `parseWebhook` (401 on WebhookSignatureError).
 * - SES SNS SubscriptionConfirmation is confirmed via `confirmSnsSubscription()` and never applied to a message.
 * - SendGrid / Mailgun provider-side unsubscribes (`complained` + `detail: "unsubscribed"`) are stored as
 *   `unsubscribed` and unsubscribe that project's subscriber without global suppression or complaint rollup.
 * - Hard bounces and complaints add global suppressions and mark the project's subscriber.
 * - Three failures in a row, reported by the provider after it took the message, suppress the address (any project).
 */
import type { Env } from "../env";
import { now } from "../env";
import { getAdapter } from "../adapters/registry";
import { confirmSnsSubscription, snsConfirmationUrl } from "../adapters/ses";
import {
  WebhookSignatureError,
  type Connection,
  type DeliveryEvent,
  type MessageState,
} from "../adapters/types";
import {
  applyBounceOrComplaintForProject,
  consumeWebhookReplayToken,
  getConnection,
  getMessageByRemoteId,
  listConnections,
  listHandedMessagesForPolling,
  recordEventAndApplyMessageUpdate,
  suppressIfThreeConsecutiveFailures,
  unsubscribeProjectSubscriberByEmail,
  type MessageRow,
  type MessageStatus,
  type StoredDeliveryEventType,
} from "../data";
import { ensureEnvResendConnection, loadRuntimeConnection } from "./connections";

const POLL_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** Shared maximum inbound webhook payload size (1 MB, matching SES SNS cap). */
export const MAX_WEBHOOK_BODY_BYTES = 1_000_000;

async function readBoundedWebhookRequest(
  request: Request,
  maxBytes = MAX_WEBHOOK_BODY_BYTES,
): Promise<{ ok: true; request: Request } | { ok: false; status: 413; error: "payload_too_large" }> {
  const cl = request.headers.get("content-length");
  if (cl !== null && /^\d+$/.test(cl.trim())) {
    if (Number.parseInt(cl.trim(), 10) > maxBytes) {
      return { ok: false, status: 413, error: "payload_too_large" };
    }
  }

  let bodyBytes: Uint8Array;
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancel error
          }
          return { ok: false, status: 413, error: "payload_too_large" };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    bodyBytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bodyBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      return { ok: false, status: 413, error: "payload_too_large" };
    }
    bodyBytes = new Uint8Array(buf);
  }

  const bounded = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: bodyBytes.byteLength > 0 ? bodyBytes : undefined,
  });
  return { ok: true, request: bounded };
}

export interface WebhookHandleResult {
  ok: boolean;
  status: number;
  error?: string;
  processed?: number;
  duplicates?: number;
  snsConfirmed?: boolean;
}

function nextStatusForEvent(
  current: MessageStatus,
  eventType: StoredDeliveryEventType,
  deliveryUncertain?: boolean,
): { next: MessageStatus | null; deliveredAt?: string; recipientStatus?: "sent" | "failed" | null } {
  switch (eventType) {
    case "sent":
      if (current === "handed" || current === "queued" || current === "sending" || current === "pending") {
        return { next: "sent", recipientStatus: "sent" };
      }
      return { next: null };
    case "delivered":
      if (current !== "bounced" && current !== "complained") {
        return { next: "delivered", deliveredAt: "event", recipientStatus: "sent" };
      }
      return { next: null };
    case "bounced":
      return { next: "bounced", recipientStatus: "failed" };
    case "complained":
      return { next: "complained", recipientStatus: "failed" };
    case "failed":
      if (deliveryUncertain) {
        if (current !== "delivered" && current !== "bounced" && current !== "complained") {
          return { next: "unknown", recipientStatus: null };
        }
        return { next: null };
      }
      if (current !== "delivered") {
        return { next: "failed", recipientStatus: "failed" };
      }
      return { next: null };
    case "deferred":
    case "opened":
    case "clicked":
    case "unsubscribed":
      return { next: null };
  }
}

export async function applyDeliveryEvent(
  env: Env,
  connectionId: string,
  runtimeConn: Connection,
  event: DeliveryEvent,
): Promise<{ duplicate: boolean; snsConfirmed?: boolean }> {
  // 1. SES SNS SubscriptionConfirmation: confirm and never apply to a message.
  const confirmUrl = snsConfirmationUrl(event);
  if (confirmUrl) {
    await confirmSnsSubscription(runtimeConn, confirmUrl);
    return { duplicate: false, snsConfirmed: true };
  }

  // 2. Match message via (connection_id, remote_id) when possible.
  const matched: MessageRow | null = event.remote_id
    ? await getMessageByRemoteId(env, connectionId, event.remote_id)
    : null;
  const projectId = matched?.project_id ?? null;
  const email = (event.email ?? matched?.to_address ?? "").trim().toLowerCase() || null;

  // 3. SendGrid / Mailgun provider-side unsubscribe:
  //    arrives as `complained` with `detail: "unsubscribed"`.
  //    Treat as project-scoped unsubscribe ONLY: no global suppression, not counted as complaint.
  if (event.type === "complained" && event.detail === "unsubscribed") {
    const rec = await recordEventAndApplyMessageUpdate(env, {
      connectionId,
      projectId,
      message: matched,
      eventId: event.event_id ?? null,
      type: "unsubscribed",
      bounceKind: null,
      detail: event.detail ?? "unsubscribed",
      at: event.at || now(),
      nextMessageStatus: null,
      campaignRecipientStatus: null,
    });
    if (!rec.duplicate && projectId && email) {
      await unsubscribeProjectSubscriberByEmail(env, projectId, email, event.at || now());
    }
    return { duplicate: rec.duplicate };
  }

  // 4. Standard delivery event
  const storedType: StoredDeliveryEventType = event.type;
  const transition = matched
    ? nextStatusForEvent(matched.status, storedType, event.delivery_uncertain)
    : { next: null, deliveredAt: undefined, recipientStatus: null };

  const rec = await recordEventAndApplyMessageUpdate(env, {
    connectionId,
    projectId,
    message: matched,
    eventId: event.event_id ?? null,
    type: storedType,
    bounceKind: event.bounce_kind ?? null,
    detail: event.detail ?? null,
    at: event.at || now(),
    nextMessageStatus: transition.next,
    deliveredAt: transition.deliveredAt === "event" ? (event.at || now()) : null,
    error: storedType === "failed" || storedType === "bounced" ? (event.detail ?? storedType) : null,
    campaignRecipientStatus: transition.recipientStatus ?? null,
  });

  if (rec.duplicate) return { duplicate: true };

  // 5. Suppressions & subscriber status updates
  if (email) {
    if (storedType === "bounced" && event.bounce_kind !== "soft") {
      await applyBounceOrComplaintForProject(env, email, "bounced", projectId, event.at || now());
    } else if (storedType === "complained") {
      await applyBounceOrComplaintForProject(env, email, "complained", projectId, event.at || now());
    } else if (storedType === "failed" && !event.delivery_uncertain) {
      await suppressIfThreeConsecutiveFailures(env, [email], projectId);
    }
  }

  return { duplicate: false };
}

export async function handleConnectionWebhook(
  env: Env,
  connectionId: string,
  request: Request,
  opts: { fetch?: typeof fetch } = {},
): Promise<WebhookHandleResult> {
  const bounded = await readBoundedWebhookRequest(request);
  if (!bounded.ok) {
    return { ok: false, status: bounded.status, error: bounded.error };
  }
  const safeRequest = bounded.request;

  let connRow = await getConnection(env, connectionId);
  if (!connRow && connectionId === "resend" && env.RESEND_API_KEY) {
    connRow = await ensureEnvResendConnection(env);
  }
  if (!connRow) {
    return { ok: false, status: 404, error: "connection_not_found" };
  }

  const adapter = getAdapter(connRow.adapter);
  if (!adapter || !adapter.capabilities.webhooks || !adapter.parseWebhook) {
    return { ok: false, status: 400, error: "webhooks_not_supported" };
  }

  const runtimeConn = await loadRuntimeConnection(env, connRow, { fetch: opts.fetch });
  // Clone Mailgun webhook request so we can enforce single-use replay protection on signature.token
  // after HMAC verification succeeds (Mailgun's HMAC covers timestamp+token, not event-data).
  const mailgunClone = connRow.adapter === "mailgun" ? safeRequest.clone() : null;

  let events: DeliveryEvent[];
  try {
    events = await adapter.parseWebhook(runtimeConn, safeRequest);
  } catch (err) {
    if (err instanceof WebhookSignatureError || (err as { code?: string })?.code === "bad_signature") {
      return { ok: false, status: 401, error: "invalid_signature" };
    }
    return { ok: false, status: 400, error: err instanceof Error ? err.message : "invalid_webhook" };
  }

  if (mailgunClone) {
    let mgReplayKey = "";
    try {
      const parsed = (await mailgunClone.json()) as {
        signature?: { token?: string; timestamp?: string; signature?: string };
      };
      const sig = typeof parsed?.signature?.signature === "string" ? parsed.signature.signature.toLowerCase() : "";
      if (!sig) return { ok: false, status: 401, error: "invalid_signature" };
      // Key on the verified HMAC signature (which binds timestamp + token unseparated) with
      // TTL >= 2x the 900s tolerance window so no split or delayed replay can pass.
      mgReplayKey = sig;
    } catch {
      return { ok: false, status: 401, error: "invalid_signature" };
    }
    const fresh = await consumeWebhookReplayToken(env, connRow.id, mgReplayKey, 1800, now());
    if (!fresh) {
      return { ok: false, status: 401, error: "invalid_signature" };
    }
  }

  let processed = 0;
  let duplicates = 0;
  let snsConfirmed = false;

  for (const event of events) {
    const res = await applyDeliveryEvent(env, connRow.id, runtimeConn, event);
    if (res.snsConfirmed) snsConfirmed = true;
    else if (res.duplicate) duplicates += 1;
    else processed += 1;
  }

  return { ok: true, status: 200, processed, duplicates, snsConfirmed };
}

function mapStateToEventType(state: MessageState): DeliveryEvent["type"] | null {
  switch (state) {
    case "sent":
      return "sent";
    case "delivered":
      return "delivered";
    case "bounced":
      return "bounced";
    case "complained":
      return "complained";
    case "failed":
      return "failed";
    case "deferred":
      return "deferred";
    case "handed":
      return null;
  }
}

/**
 * Polling for adapters that support `statusLookup` and do NOT have `webhooks` (design 7.7).
 */
export async function pollPendingStatuses(
  env: Env,
  opts: { fetch?: typeof fetch; sinceIso?: string; limitPerConnection?: number } = {},
): Promise<{ polled: number; updated: number }> {
  const connections = await listConnections(env);
  const sinceIso = opts.sinceIso ?? new Date(Date.now() - POLL_WINDOW_MS).toISOString();
  const limit = opts.limitPerConnection ?? 100;

  let polled = 0;
  let updated = 0;

  for (const connRow of connections) {
    const adapter = getAdapter(connRow.adapter);
    if (!adapter || !adapter.capabilities.statusLookup || adapter.capabilities.webhooks || !adapter.status) {
      continue;
    }

    const handed = await listHandedMessagesForPolling(env, connRow.id, sinceIso, limit);
    if (!handed.length) continue;

    const remoteIds = handed.map((m) => m.remote_id).filter((id): id is string => Boolean(id));
    if (!remoteIds.length) continue;

    polled += remoteIds.length;
    const runtimeConn = await loadRuntimeConnection(env, connRow, { fetch: opts.fetch });
    let updates;
    try {
      updates = await adapter.status(runtimeConn, remoteIds);
    } catch {
      continue;
    }

    for (const u of updates) {
      const eventType = mapStateToEventType(u.state);
      if (!eventType) continue;
      const res = await applyDeliveryEvent(env, connRow.id, runtimeConn, {
        type: eventType,
        remote_id: u.remote_id,
        at: u.at ?? now(),
        detail: u.detail,
        event_id: `poll:${u.remote_id}:${u.state}${u.delivery_uncertain ? ":uncertain" : ""}`,
        ...(u.delivery_uncertain ? { delivery_uncertain: true } : {}),
      });
      if (!res.duplicate) updated += 1;
    }
  }

  return { polled, updated };
}
