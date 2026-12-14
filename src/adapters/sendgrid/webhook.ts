// SendGrid Event Webhook: ECDSA P-256 / SHA-256 signature, then event mapping (design 7.7).
// Docs: https://www.twilio.com/docs/sendgrid/for-developers/tracking-events/getting-started-event-webhook-security-features
//        https://www.twilio.com/docs/sendgrid/for-developers/tracking-events/event

import type { Connection, DeliveryEvent } from "../types";
import { WebhookSignatureError } from "../types";

const SIGNATURE_HEADER = "x-twilio-email-event-webhook-signature";
const TIMESTAMP_HEADER = "x-twilio-email-event-webhook-timestamp";

/** SendGrid retries with the original timestamp, but a captured request must not work forever. */
const TIMESTAMP_TOLERANCE_SECONDS = 300;
/** Allow at most 60 seconds of future clock skew. */
const MAX_FUTURE_SKEW_SECONDS = 60;

async function fallbackEventId(raw: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw)));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return `sg-sha256:${hex}`;
}

/** Decode standard base64, tolerating PEM armour and whitespace around the key. */
export function decodeBase64(value: string): Uint8Array {
  const body = value
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function readLength(bytes: Uint8Array, offset: number): { length: number; next: number } {
  const first = bytes[offset];
  if (first === undefined) throw new Error("truncated DER");
  if (first < 0x80) return { length: first, next: offset + 1 };
  const count = first & 0x7f;
  if (count === 0 || count > 2) throw new Error("unsupported DER length");
  let length = 0;
  for (let i = 0; i < count; i += 1) {
    const byte = bytes[offset + 1 + i];
    if (byte === undefined) throw new Error("truncated DER length");
    length = (length << 8) | byte;
  }
  return { length, next: offset + 1 + count };
}

/**
 * Web Crypto expects a raw r||s signature (64 bytes for P-256); SendGrid sends
 * the ASN.1 DER `ECDSA-Sig-Value` sequence.
 */
export function derToRawSignature(der: Uint8Array): Uint8Array {
  if (der[0] !== 0x30) throw new Error("not a DER sequence");
  const sequence = readLength(der, 1);
  if (sequence.next + sequence.length > der.length) throw new Error("truncated DER sequence");

  let offset = sequence.next;
  if (der[offset] !== 0x02) throw new Error("missing DER integer");
  offset += 1;
  const rLength = readLength(der, offset);
  offset = rLength.next;
  let r = der.slice(offset, offset + rLength.length);
  offset += rLength.length;

  if (der[offset] !== 0x02) throw new Error("missing DER integer");
  offset += 1;
  const sLength = readLength(der, offset);
  offset = sLength.next;
  let s = der.slice(offset, offset + sLength.length);

  while (r.length > 1 && r[0] === 0) r = r.slice(1);
  while (s.length > 1 && s[0] === 0) s = s.slice(1);
  if (r.length > 32 || s.length > 32) throw new Error("signature value too large");

  const raw = new Uint8Array(64);
  raw.set(r, 32 - r.length);
  raw.set(s, 64 - s.length);
  return raw;
}

function publicKey(conn: Connection): string {
  const value = conn.settings.event_webhook_public_key;
  return typeof value === "string" ? value.trim() : "";
}

async function verifySignature(conn: Connection, request: Request, rawBody: string): Promise<void> {
  const signature = request.headers.get(SIGNATURE_HEADER);
  const timestamp = request.headers.get(TIMESTAMP_HEADER);
  const key = publicKey(conn);
  if (!signature || !timestamp || !key) throw new WebhookSignatureError("Missing SendGrid webhook signature.");

  const seconds = Number(timestamp);
  const nowSeconds = Date.now() / 1000;
  if (
    !Number.isFinite(seconds) ||
    nowSeconds - seconds > TIMESTAMP_TOLERANCE_SECONDS ||
    seconds - nowSeconds > MAX_FUTURE_SKEW_SECONDS
  ) {
    throw new WebhookSignatureError("The SendGrid webhook timestamp is stale or invalid.");
  }

  let signatureBytes: Uint8Array;
  let keyBytes: Uint8Array;
  try {
    signatureBytes = decodeBase64(signature);
    keyBytes = decodeBase64(key);
  } catch {
    throw new WebhookSignatureError("The SendGrid webhook signature or key is not valid base64.");
  }

  let cryptoKey: CryptoKey;
  let rawSignature: Uint8Array;
  try {
    cryptoKey = await crypto.subtle.importKey(
      "spki",
      keyBytes,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    rawSignature = derToRawSignature(signatureBytes);
  } catch {
    throw new WebhookSignatureError("The SendGrid webhook key or signature is not a valid P-256 value.");
  }

  const signed = new TextEncoder().encode(timestamp + rawBody);
  const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, cryptoKey, rawSignature, signed);
  if (!valid) throw new WebhookSignatureError("The SendGrid webhook signature does not verify.");
}

interface SendGridEvent {
  event?: string;
  email?: string;
  timestamp?: number;
  sg_event_id?: string;
  sg_message_id?: string;
  type?: string;
  status?: string;
  reason?: string;
  bounce_classification?: string;
  response?: string;
}

function isoTime(value: unknown): string {
  const seconds = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return new Date(0).toISOString();
  return new Date(seconds * 1000).toISOString();
}

/** SendGrid's sg_message_id adds a processing suffix to the X-Message-Id returned by send. */
function messageId(event: SendGridEvent): string | undefined {
  if (!event.sg_message_id) return undefined;
  return event.sg_message_id.split(".")[0];
}

function bounceKind(event: SendGridEvent): "hard" | "soft" {
  if (event.type === "bounce") return "hard";
  if (event.type === "blocked") return "soft";
  return event.status?.startsWith("4") ? "soft" : "hard";
}

async function mapEvent(event: SendGridEvent): Promise<DeliveryEvent | null> {
  if (!event.event) return null;
  const eventId =
    typeof event.sg_event_id === "string" && event.sg_event_id.trim()
      ? event.sg_event_id.trim()
      : await fallbackEventId(JSON.stringify(event));
  const common = {
    remote_id: messageId(event),
    email: event.email?.toLowerCase(),
    at: isoTime(event.timestamp),
    event_id: eventId,
  };
  const detail = event.reason ?? event.response ?? event.bounce_classification;

  switch (event.event) {
    case "processed":
      return { ...common, type: "sent" };
    case "delivered":
      return { ...common, type: "delivered" };
    case "bounce":
      return { ...common, type: "bounced", bounce_kind: bounceKind(event), detail };
    case "dropped":
      return { ...common, type: "failed", detail: event.reason ?? "dropped by SendGrid" };
    case "deferred":
      return { ...common, type: "deferred", bounce_kind: "soft", detail };
    case "spamreport":
      return { ...common, type: "complained" };
    case "open":
      return { ...common, type: "opened" };
    case "click":
      return { ...common, type: "clicked" };
    // DeliveryEventType has no "unsubscribed"; a provider-side unsubscribe is a
    // do-not-mail signal, so Bydel treats it like a complaint and suppresses.
    case "unsubscribe":
    case "group_unsubscribe":
      return { ...common, type: "complained", detail: "unsubscribed" };
    default:
      return null;
  }
}

export async function parseWebhookRequest(conn: Connection, request: Request): Promise<DeliveryEvent[]> {
  const rawBody = await request.text();
  await verifySignature(conn, request, rawBody);

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return [];
  }
  const events = Array.isArray(parsed) ? parsed : [parsed];
  const mapped = await Promise.all(events.map((event) => mapEvent(event as SendGridEvent)));
  return mapped.filter((event): event is DeliveryEvent => event !== null);
}
