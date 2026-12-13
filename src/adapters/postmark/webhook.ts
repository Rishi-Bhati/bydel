import { WebhookSignatureError } from "../types";
import type { Connection, DeliveryEvent } from "../types";

const encoder = new TextEncoder();

function timingSafeEqualStrings(a: string, b: string): boolean {
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

function verifyBasicAuth(conn: Connection, request: Request): void {
  const expectedUser = conn.secrets.webhook_username;
  const expectedPass = conn.secrets.webhook_password;
  if (!expectedUser || !expectedPass) {
    throw new WebhookSignatureError("Missing Postmark webhook basic auth credentials.");
  }

  const auth = request.headers.get("authorization");
  if (!auth) {
    throw new WebhookSignatureError("Missing Authorization header.");
  }

  const match = /^Basic\s+(.+)$/i.exec(auth.trim());
  if (!match) {
    throw new WebhookSignatureError("Invalid Authorization scheme.");
  }

  let decoded: string;
  try {
    decoded = atob(match[1]!);
  } catch {
    throw new WebhookSignatureError("Invalid Basic auth encoding.");
  }

  const colon = decoded.indexOf(":");
  if (colon < 0) {
    throw new WebhookSignatureError("Malformed Basic auth credentials.");
  }

  const user = decoded.slice(0, colon);
  const pass = decoded.slice(colon + 1);

  const userOk = timingSafeEqualStrings(user, expectedUser);
  const passOk = timingSafeEqualStrings(pass, expectedPass);
  if ((Number(userOk) & Number(passOk)) !== 1) {
    throw new WebhookSignatureError("Invalid Postmark webhook credentials.");
  }
}

interface PostmarkWebhookPayload {
  RecordType?: string;
  ID?: number | string;
  MessageID?: string;
  Recipient?: string;
  Email?: string;
  DeliveredAt?: string;
  BouncedAt?: string;
  ChangedAt?: string;
  ReceivedAt?: string;
  Type?: string;
  TypeCode?: number;
  Name?: string;
  Description?: string;
  Details?: string;
  Inactive?: boolean;
  SuppressSending?: boolean;
  SuppressionReason?: string | null;
  Reason?: string | null;
  Origin?: string;
}

const HARD_BOUNCE_TYPES = new Set(["HardBounce", "BadEmailAddress"]);
const SOFT_BOUNCE_TYPES = new Set([
  "SoftBounce",
  "Transient",
  "DnsError",
  "AutoResponder",
  "ChallengeVerification",
  "SMTPApiError",
  "AddressChange",
]);

function classifyBounceKind(bounceType: string | undefined, inactive: boolean | undefined): "hard" | "soft" {
  if (bounceType && HARD_BOUNCE_TYPES.has(bounceType)) return "hard";
  if (bounceType && SOFT_BOUNCE_TYPES.has(bounceType)) return "soft";
  return inactive === true ? "hard" : "soft";
}

/** Verify HTTP Basic Auth in constant time and parse a Postmark webhook into DeliveryEvents. */
export async function parsePostmarkWebhook(conn: Connection, request: Request): Promise<DeliveryEvent[]> {
  verifyBasicAuth(conn, request);

  let body: PostmarkWebhookPayload;
  try {
    body = (await request.json()) as PostmarkWebhookPayload;
  } catch {
    return [];
  }

  const recordType = body.RecordType;
  const nowIso = new Date().toISOString();
  const eventId = body.ID !== undefined ? String(body.ID) : undefined;

  switch (recordType) {
    case "Delivery":
      return [
        {
          type: "delivered",
          at: body.DeliveredAt || nowIso,
          ...(body.MessageID ? { remote_id: body.MessageID } : {}),
          ...(body.Recipient ? { email: body.Recipient } : {}),
          ...(body.Details ? { detail: body.Details } : {}),
        },
      ];

    case "Bounce": {
      if (body.Type === "SpamComplaint") {
        return [
          {
            type: "complained",
            at: body.BouncedAt || nowIso,
            ...(body.MessageID ? { remote_id: body.MessageID } : {}),
            ...(body.Email ? { email: body.Email } : {}),
            ...(body.Description || body.Details ? { detail: body.Description || body.Details } : {}),
            ...(eventId ? { event_id: eventId } : {}),
          },
        ];
      }
      const detail = body.Description || body.Details || body.Name || body.Type;
      return [
        {
          type: "bounced",
          at: body.BouncedAt || nowIso,
          bounce_kind: classifyBounceKind(body.Type, body.Inactive),
          ...(body.MessageID ? { remote_id: body.MessageID } : {}),
          ...(body.Email ? { email: body.Email } : {}),
          ...(detail ? { detail } : {}),
          ...(eventId ? { event_id: eventId } : {}),
        },
      ];
    }

    case "SpamComplaint":
      return [
        {
          type: "complained",
          at: body.BouncedAt || nowIso,
          ...(body.MessageID ? { remote_id: body.MessageID } : {}),
          ...(body.Email ? { email: body.Email } : {}),
          ...(body.Description || body.Details ? { detail: body.Description || body.Details } : {}),
          ...(eventId ? { event_id: eventId } : {}),
        },
      ];

    case "SubscriptionChange": {
      if (!body.SuppressSending) {
        return [];
      }
      const reason = body.SuppressionReason ?? body.Reason ?? undefined;
      const detail = [reason, body.Origin].filter(Boolean).join(" / ") || undefined;
      if (reason === "HardBounce") {
        return [
          {
            type: "bounced",
            at: body.ChangedAt || nowIso,
            bounce_kind: "hard",
            ...(body.MessageID ? { remote_id: body.MessageID } : {}),
            ...(body.Recipient ? { email: body.Recipient } : {}),
            ...(detail ? { detail } : {}),
          },
        ];
      }
      return [
        {
          type: "complained",
          at: body.ChangedAt || nowIso,
          ...(body.MessageID ? { remote_id: body.MessageID } : {}),
          ...(body.Recipient ? { email: body.Recipient } : {}),
          ...(detail ? { detail } : {}),
        },
      ];
    }

    case "Open":
      return [
        {
          type: "opened",
          at: body.ReceivedAt || nowIso,
          ...(body.MessageID ? { remote_id: body.MessageID } : {}),
          ...(body.Recipient ? { email: body.Recipient } : {}),
        },
      ];

    case "Click":
      return [
        {
          type: "clicked",
          at: body.ReceivedAt || nowIso,
          ...(body.MessageID ? { remote_id: body.MessageID } : {}),
          ...(body.Recipient ? { email: body.Recipient } : {}),
        },
      ];

    default:
      return [];
  }
}
