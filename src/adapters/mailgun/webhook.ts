// Mailgun webhooks: HMAC-SHA256 over timestamp + token, then event mapping (design 7.7).
// Docs: https://documentation.mailgun.com/docs/mailgun/user-manual/webhooks/securing-webhooks
//        https://documentation.mailgun.com/docs/mailgun/user-manual/webhooks/webhook-payloads

import type { Connection, DeliveryEvent } from "../types";
import { WebhookSignatureError } from "../types";

/** Mailgun warns that delivery can lag; 15 minutes is the usual default window. */
const TIMESTAMP_TOLERANCE_SECONDS = 900;
/** Allow at most 60 seconds of future clock skew. */
const MAX_FUTURE_SKEW_SECONDS = 60;

interface SignatureBlock {
  timestamp?: string;
  token?: string;
  signature?: string;
}

interface MailgunEvent {
  event?: string;
  id?: string;
  timestamp?: number;
  recipient?: string;
  severity?: string;
  reason?: string;
  "delivery-status"?: { message?: string; code?: number; "bounce-type"?: string };
  message?: { headers?: { "message-id"?: string } };
}

function secret(conn: Connection): string {
  const value = conn.secrets.webhook_signing_key;
  return typeof value === "string" ? value.trim() : "";
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** Length check plus a full XOR accumulate, so a wrong signature takes the same path as a short one. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

async function verifySignature(conn: Connection, signature: SignatureBlock | undefined): Promise<void> {
  const signingKey = secret(conn);
  const timestamp = signature?.timestamp ?? "";
  const token = signature?.token ?? "";
  const provided = (signature?.signature ?? "").toLowerCase();
  if (!signingKey || !timestamp || !token || !provided) {
    throw new WebhookSignatureError("Missing Mailgun webhook signature.");
  }

  if (!/^\d+$/.test(timestamp)) {
    throw new WebhookSignatureError("The Mailgun webhook timestamp must be an integer.");
  }
  const seconds = Number(timestamp);
  const nowSeconds = Date.now() / 1000;
  if (
    !Number.isSafeInteger(seconds) ||
    nowSeconds - seconds > TIMESTAMP_TOLERANCE_SECONDS ||
    seconds - nowSeconds > MAX_FUTURE_SKEW_SECONDS
  ) {
    throw new WebhookSignatureError("The Mailgun webhook timestamp is stale or invalid.");
  }
  if (!/^[0-9a-f]{64}$/.test(provided)) {
    throw new WebhookSignatureError("The Mailgun webhook signature is not a hex HMAC-SHA256 value.");
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(signingKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const computed = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(timestamp + token));
  const expected = bytesToHex(new Uint8Array(computed));
  if (!constantTimeEqual(expected, provided)) {
    throw new WebhookSignatureError("The Mailgun webhook signature does not verify.");
  }
}

function isoTime(value: unknown): string {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number <= 0) return new Date(0).toISOString();
  // The Events API reports nanoseconds; webhooks report fractional seconds.
  const seconds = number > 1e14 ? number / 1e9 : number > 1e11 ? number / 1e3 : number;
  return new Date(seconds * 1000).toISOString();
}

function messageId(event: MailgunEvent): string | undefined {
  const id = event.message?.headers?.["message-id"];
  return id ? id.replace(/^<|>$/g, "") : undefined;
}

function detail(event: MailgunEvent): string | undefined {
  return event["delivery-status"]?.message ?? event.reason ?? event.severity;
}

function mapEvent(event: MailgunEvent): DeliveryEvent | null {
  if (!event.event) return null;
  const common = {
    remote_id: messageId(event),
    email: event.recipient?.toLowerCase(),
    at: isoTime(event.timestamp),
    event_id: event.id,
  };
  const status = event["delivery-status"];

  switch (event.event) {
    case "accepted":
      return { ...common, type: "sent" };
    case "delivered":
      return { ...common, type: "delivered" };
    case "failed":
      if (event.severity === "temporary") {
        return { ...common, type: "deferred", bounce_kind: "soft", detail: detail(event) };
      }
      return {
        ...common,
        type: "bounced",
        bounce_kind: status?.["bounce-type"] === "soft" ? "soft" : "hard",
        detail: detail(event),
      };
    case "rejected":
      return { ...common, type: "failed", detail: detail(event) };
    case "complained":
      return { ...common, type: "complained", detail: detail(event) };
    case "unsubscribed":
      // DeliveryEventType has no "unsubscribed"; treat it as a do-not-mail signal.
      return { ...common, type: "complained", detail: "unsubscribed" };
    case "opened":
      return { ...common, type: "opened" };
    case "clicked":
      return { ...common, type: "clicked" };
    default:
      return null;
  }
}

export async function parseWebhookRequest(conn: Connection, request: Request): Promise<DeliveryEvent[]> {
  const rawBody = await request.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new WebhookSignatureError("The Mailgun webhook body is not valid JSON.");
  }

  const payload = parsed as { signature?: SignatureBlock; "event-data"?: MailgunEvent };
  await verifySignature(conn, payload.signature);

  const event = payload["event-data"];
  if (!event) return [];
  const mapped = mapEvent(event);
  return mapped ? [mapped] : [];
}
