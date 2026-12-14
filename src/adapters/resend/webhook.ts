import { WebhookSignatureError } from "../types";
import type { Connection, DeliveryEvent, DeliveryEventType } from "../types";

const TIMESTAMP_TOLERANCE_SECONDS = 300;
const encoder = new TextEncoder();

function decodeBase64(b64: string): Uint8Array | null {
  try {
    const normalized = b64.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(normalized);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

async function verifySvixSignature(
  secret: string,
  svixId: string,
  svixTimestamp: string,
  svixSignature: string,
  rawBody: string,
): Promise<void> {
  if (!/^\d+$/.test(svixTimestamp)) {
    throw new WebhookSignatureError("Invalid Svix webhook timestamp.");
  }
  const ts = Number.parseInt(svixTimestamp, 10);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > TIMESTAMP_TOLERANCE_SECONDS) {
    throw new WebhookSignatureError("Svix webhook timestamp outside 5-minute tolerance.");
  }

  const rawSecret = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
  const keyBytes = decodeBase64(rawSecret);
  if (!keyBytes || keyBytes.length === 0) {
    throw new WebhookSignatureError("Invalid Resend webhook signing secret.");
  }

  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signedPayload = `${svixId}.${svixTimestamp}.${rawBody}`;
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(signedPayload)));

  const parts = svixSignature.trim().split(/\s+/);
  let matched = false;
  for (const part of parts) {
    const comma = part.indexOf(",");
    if (comma <= 0) continue;
    const version = part.slice(0, comma);
    const sigB64 = part.slice(comma + 1);
    if (version !== "v1" || !sigB64) continue;
    const sigBytes = decodeBase64(sigB64);
    if (!sigBytes) continue;
    if (timingSafeEqual(sigBytes, expected)) {
      matched = true;
    }
  }

  if (!matched) {
    throw new WebhookSignatureError("Invalid Svix webhook signature.");
  }
}

interface ResendWebhookPayload {
  type?: string;
  created_at?: string;
  data?: {
    email_id?: string;
    created_at?: string;
    to?: string[] | string;
    bounce?: {
      type?: string;
      subType?: string;
      message?: string;
    };
    failed?: {
      reason?: string;
    };
  };
}

const EVENT_TYPE_MAP: Record<string, DeliveryEventType> = {
  "email.sent": "sent",
  "email.delivered": "delivered",
  "email.bounced": "bounced",
  "email.complained": "complained",
  "email.delivery_delayed": "deferred",
  "email.failed": "failed",
  "email.opened": "opened",
  "email.clicked": "clicked",
};

function mapBounceKind(bounceType: string | undefined): "hard" | "soft" {
  if (bounceType && bounceType.toLowerCase() === "transient") {
    return "soft";
  }
  return "hard";
}

function normalizeRecipients(to: string[] | string | undefined): string[] {
  if (!to) return [];
  if (Array.isArray(to)) return to.filter((v): v is string => typeof v === "string" && v.length > 0);
  return typeof to === "string" && to.length > 0 ? [to] : [];
}

/** Verify Svix HMAC-SHA256 signature and parse a Resend webhook into DeliveryEvents. */
export async function parseResendWebhook(conn: Connection, request: Request): Promise<DeliveryEvent[]> {
  const secret = conn.secrets.webhook_secret?.trim();
  if (!secret) {
    throw new WebhookSignatureError("Missing Resend webhook signing secret.");
  }

  const svixId = request.headers.get("svix-id");
  const svixTimestamp = request.headers.get("svix-timestamp");
  const svixSignature = request.headers.get("svix-signature");
  if (!svixId || !svixTimestamp || !svixSignature) {
    throw new WebhookSignatureError("Missing Svix signature headers.");
  }

  const rawBody = await request.text();
  await verifySvixSignature(secret, svixId, svixTimestamp, svixSignature, rawBody);

  let payload: ResendWebhookPayload;
  try {
    payload = JSON.parse(rawBody) as ResendWebhookPayload;
  } catch {
    return [];
  }

  const mappedType =
    payload.type && Object.hasOwn(EVENT_TYPE_MAP, payload.type) ? EVENT_TYPE_MAP[payload.type] : undefined;
  if (!mappedType) return [];

  const data = payload.data ?? {};
  const at = payload.created_at ?? data.created_at ?? new Date().toISOString();
  const recipients = normalizeRecipients(data.to);

  let detail: string | undefined;
  if (mappedType === "bounced" && data.bounce) {
    detail = data.bounce.message || [data.bounce.type, data.bounce.subType].filter(Boolean).join(": ") || undefined;
  } else if (mappedType === "failed" && data.failed?.reason) {
    detail = data.failed.reason;
  }

  const base: Omit<DeliveryEvent, "email"> = {
    type: mappedType,
    at,
    event_id: svixId,
    ...(data.email_id ? { remote_id: data.email_id } : {}),
    ...(mappedType === "bounced" ? { bounce_kind: mapBounceKind(data.bounce?.type) } : {}),
    ...(detail ? { detail } : {}),
  };

  if (recipients.length === 0) {
    return [base];
  }
  return recipients.map((email) => ({ ...base, email }));
}
