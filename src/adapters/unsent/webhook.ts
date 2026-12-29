import { WebhookSignatureError } from "../types";
import type { Connection, DeliveryEvent, DeliveryEventType } from "../types";
import { epochMsToIso } from "./map";

const TIMESTAMP_TOLERANCE_SECONDS = 300;
const encoder = new TextEncoder();

function decodeHex(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

/**
 * Verify an Unsent U4 webhook signature:
 *   signed_payload = webhook_id + "." + timestamp + "." + raw_body
 *   signature      = lowercase hex HMAC-SHA256(key = full secret incl. "whsec_" as UTF-8, msg = signed_payload)
 *
 * Supports multiple space-separated `v1=<hex>` tokens during secret rotation and enforces a 5-minute timestamp window.
 */
async function verifyUnsentWebhookSignature(
  secret: string,
  webhookId: string,
  timestamp: string,
  signatureHeader: string,
  rawBody: string,
): Promise<void> {
  if (!/^\d+$/.test(timestamp)) {
    throw new WebhookSignatureError("Invalid Unsent webhook timestamp.");
  }
  const ts = Number.parseInt(timestamp, 10);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > TIMESTAMP_TOLERANCE_SECONDS) {
    throw new WebhookSignatureError("Unsent webhook timestamp outside 5-minute tolerance.");
  }

  const keyBytes = encoder.encode(secret);
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signedPayload = `${webhookId}.${timestamp}.${rawBody}`;
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(signedPayload)));

  const tokens = signatureHeader.trim().split(/\s+/);
  let matched = false;
  for (const token of tokens) {
    if (!token.startsWith("v1=")) continue;
    const hexSig = token.slice(3);
    const sigBytes = decodeHex(hexSig);
    if (!sigBytes) continue;
    if (timingSafeEqual(sigBytes, expected)) {
      matched = true;
    }
  }

  if (!matched) {
    throw new WebhookSignatureError("Invalid Unsent webhook signature.");
  }
}

interface UnsentWebhookEventDetail {
  kind?: "hard" | "soft" | "unknown" | string;
  recipient?: string;
  reason?: string;
  provider_event?: string;
  occurred_at?: number;
}

interface UnsentWebhookPayload {
  id?: string;
  type?: string;
  created_at?: number;
  data?: {
    email_id?: number | string;
    status?: string;
    idempotency_key?: string;
    metadata?: Record<string, string>;
    to?: string[] | string;
    error?: string | null;
    delivery_uncertain?: boolean;
    event?: UnsentWebhookEventDetail | null;
  };
}

const EVENT_TYPE_MAP: Record<string, DeliveryEventType> = {
  "email.sent": "sent",
  "email.failed": "failed",
  "email.bounced": "bounced",
  "email.complained": "complained",
  "email.delivered": "delivered",
};

function mapBounceKind(kind: string | undefined): "hard" | "soft" | undefined {
  const lower = kind?.toLowerCase();
  if (lower === "hard") return "hard";
  if (lower === "soft") return "soft";
  return undefined;
}

function normalizeRecipients(to: string[] | string | undefined): string[] {
  if (!to) return [];
  if (Array.isArray(to)) return to.filter((v): v is string => typeof v === "string" && v.length > 0);
  return typeof to === "string" && to.length > 0 ? [to] : [];
}

/** Verify the Unsent U4 HMAC-SHA256 signature and parse the webhook body into DeliveryEvents. */
export async function parseUnsentWebhook(conn: Connection, request: Request): Promise<DeliveryEvent[]> {
  const secret = conn.secrets.webhook_secret?.trim();
  if (!secret) {
    throw new WebhookSignatureError("Missing Unsent webhook signing secret.");
  }

  const webhookId = request.headers.get("unsent-webhook-id");
  const timestamp = request.headers.get("unsent-webhook-timestamp");
  const signature = request.headers.get("unsent-signature");
  if (!webhookId || !timestamp || !signature) {
    throw new WebhookSignatureError("Missing Unsent webhook signature headers.");
  }

  const rawBody = await request.text();
  await verifyUnsentWebhookSignature(secret, webhookId, timestamp, signature, rawBody);

  let payload: UnsentWebhookPayload;
  try {
    payload = JSON.parse(rawBody) as UnsentWebhookPayload;
  } catch {
    return [];
  }

  if (!payload.type || payload.type === "webhook.test") {
    return [];
  }

  const mappedType =
    payload.type && Object.hasOwn(EVENT_TYPE_MAP, payload.type) ? EVENT_TYPE_MAP[payload.type] : undefined;
  if (!mappedType) {
    return [];
  }

  const data = payload.data ?? {};
  const ev = data.event ?? undefined;
  const at = epochMsToIso(ev?.occurred_at) ?? epochMsToIso(payload.created_at) ?? new Date().toISOString();
  const remoteId = data.email_id !== undefined && data.email_id !== null ? String(data.email_id) : undefined;
  const eventId = payload.id?.trim() || webhookId;

  let detail: string | undefined;
  if (mappedType === "failed") {
    detail = data.error?.trim() || undefined;
  } else if (ev) {
    detail = ev.reason?.trim() || ev.provider_event?.trim() || undefined;
  }

  const bounceKind = mappedType === "bounced" ? mapBounceKind(ev?.kind) : undefined;

  const base: Omit<DeliveryEvent, "email"> = {
    type: mappedType,
    at,
    event_id: eventId,
    ...(remoteId ? { remote_id: remoteId } : {}),
    ...(bounceKind ? { bounce_kind: bounceKind } : {}),
    ...(detail ? { detail } : {}),
    ...(mappedType === "failed" && data.delivery_uncertain === true ? { delivery_uncertain: true } : {}),
  };

  if (typeof ev?.recipient === "string" && ev.recipient.trim()) {
    return [{ ...base, email: ev.recipient.trim() }];
  }

  const recipients = normalizeRecipients(data.to);
  if (recipients.length === 0) {
    return [base];
  }

  return recipients.map((email) => ({ ...base, email }));
}
