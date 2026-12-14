import type { MessageState, OutgoingMessage, SendResult, StatusUpdate } from "../types";
import { assertSingleRecipientAddress, isRetryableStatus } from "../net";

export interface PostmarkHeader {
  Name: string;
  Value: string;
}

export interface PostmarkEmailPayload {
  From: string;
  To: string;
  Subject: string;
  HtmlBody?: string;
  TextBody?: string;
  ReplyTo?: string;
  Headers?: PostmarkHeader[];
  Tag?: string;
  Metadata?: Record<string, string>;
  MessageStream: string;
}

export interface PostmarkSendResponse {
  ErrorCode?: number;
  Message?: string;
  MessageID?: string;
  SubmittedAt?: string;
  To?: string;
}

export interface PostmarkOutboundEvent {
  Recipient?: string;
  Type?: string;
  ReceivedAt?: string;
  Details?: {
    DeliveryMessage?: string;
    Summary?: string;
  };
}

export interface PostmarkOutboundDetails {
  MessageID?: string;
  Status?: string;
  ReceivedAt?: string;
  MessageEvents?: PostmarkOutboundEvent[];
}

/** Extract the bare email address from `"Name <user@example.com>"` or `"user@example.com"`. */
export function extractEmailAddress(sender: string): string {
  const trimmed = sender.trim();
  const angleMatch = /<([^<>]+)>/.exec(trimmed);
  return (angleMatch ? angleMatch[1]! : trimmed).trim().toLowerCase();
}

/** Extract the lowercased domain part from a sender address, or null if invalid. */
export function extractSenderDomain(sender: string): string | null {
  const addr = extractEmailAddress(sender);
  const at = addr.lastIndexOf("@");
  if (at <= 0 || at === addr.length - 1) return null;
  const domain = addr.slice(at + 1).trim();
  if (!domain || /\s/.test(domain) || !domain.includes(".")) return null;
  return domain;
}

/** Map a Bydel OutgoingMessage to a Postmark POST /email payload, dropping unsupported fields. */
export function mapPostmarkEmail(msg: OutgoingMessage, defaultStream: string): PostmarkEmailPayload {
  const to = assertSingleRecipientAddress(msg.to);
  const stream = msg.route?.trim() || defaultStream.trim() || "outbound";
  const payload: PostmarkEmailPayload = {
    From: msg.from,
    To: to,
    Subject: msg.subject,
    MessageStream: stream,
  };

  if (msg.html !== undefined) payload.HtmlBody = msg.html;
  if (msg.text !== undefined) payload.TextBody = msg.text;
  if (msg.reply_to) payload.ReplyTo = msg.reply_to;

  if (msg.headers && Object.keys(msg.headers).length > 0) {
    payload.Headers = Object.entries(msg.headers).map(([Name, Value]) => ({ Name, Value }));
  }

  if (msg.tags) {
    const tag = msg.tags.category?.trim() || msg.tags.campaign?.trim() || msg.tags.project?.trim();
    if (tag) payload.Tag = tag.slice(0, 1000);

    const metadata: Record<string, string> = {};
    let count = 0;
    for (const [k, v] of Object.entries(msg.tags)) {
      if (v !== undefined && v !== "" && count < 10) {
        const key = k.slice(0, 20);
        if (key) {
          metadata[key] = v.slice(0, 80);
          count++;
        }
      }
    }
    if (count > 0) payload.Metadata = metadata;
  }

  return payload;
}

const INVALID_RECIPIENT_RE =
  /invalid\s+'?to'?|invalid\s+email\s+address|recipient\s+(?:is\s+)?invalid/i;

/** Map a Postmark send response (HTTP error or per-item batch ErrorCode) to SendResult. */
export function mapPostmarkSendResponse(status: number, body: PostmarkSendResponse | null): SendResult {
  const errorCode = body?.ErrorCode ?? 0;
  const rawMessage = body?.Message?.trim() || `Postmark returned HTTP ${status}.`;
  const message = rawMessage.slice(0, 300);

  if (status >= 200 && status < 300 && errorCode === 0) {
    if (body?.MessageID) {
      return { ok: true, remote_id: body.MessageID };
    }
    return {
      ok: false,
      code: "invalid_response",
      message: "Postmark response missing MessageID.",
      retryable: false,
    };
  }

  if (status === 401 || errorCode === 10) {
    return {
      ok: false,
      code: "bad_credentials",
      message,
      retryable: false,
    };
  }

  if (isRetryableStatus(status)) {
    return {
      ok: false,
      code: status === 429 ? "rate_limited" : "server_error",
      message,
      retryable: true,
    };
  }

  // ErrorCode 406: Inactive recipient (previously hard-bounced, complained, or suppressed in Postmark).
  if (errorCode === 406) {
    return {
      ok: false,
      code: "inactive_recipient",
      message,
      retryable: false,
      permanent_recipient_failure: true,
    };
  }

  // ErrorCode 300: Invalid email request; treat as recipient failure only when it names the recipient, not From.
  const isRecipientError =
    errorCode === 300 &&
    INVALID_RECIPIENT_RE.test(rawMessage) &&
    !/\bfrom\b/i.test(rawMessage);

  return {
    ok: false,
    code: isRecipientError ? "invalid_recipient" : errorCode ? `postmark_${errorCode}` : "rejected",
    message,
    retryable: false,
    ...(isRecipientError ? { permanent_recipient_failure: true } : {}),
  };
}

const EVENT_STATE_MAP: Record<string, MessageState> = {
  bounced: "bounced",
  delivered: "delivered",
  transient: "deferred",
  opened: "delivered",
  linkclicked: "delivered",
};

const STATUS_STATE_MAP: Record<string, MessageState> = {
  queued: "handed",
  sent: "sent",
  processed: "sent",
  delivered: "delivered",
  bounced: "bounced",
};

/** Map Postmark outbound message details (`MessageEvents` / `Status`) to StatusUpdate. */
export function mapPostmarkMessageDetails(
  remoteId: string,
  details: PostmarkOutboundDetails | null,
): StatusUpdate | null {
  if (!details) return null;

  const events = details.MessageEvents ?? [];
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    const evKey = ev.Type ? ev.Type.toLowerCase() : "";
    const mapped = evKey && Object.hasOwn(EVENT_STATE_MAP, evKey) ? EVENT_STATE_MAP[evKey] : undefined;
    if (mapped) {
      const detail = ev.Details?.DeliveryMessage || ev.Details?.Summary || ev.Type;
      return {
        remote_id: remoteId,
        state: mapped,
        ...(ev.ReceivedAt || details.ReceivedAt ? { at: ev.ReceivedAt || details.ReceivedAt } : {}),
        ...(detail ? { detail } : {}),
      };
    }
  }

  const statusKey = details.Status?.toLowerCase();
  const state = statusKey && Object.hasOwn(STATUS_STATE_MAP, statusKey) ? STATUS_STATE_MAP[statusKey] : undefined;
  if (!state) return null;

  return {
    remote_id: remoteId,
    state,
    ...(details.ReceivedAt ? { at: details.ReceivedAt } : {}),
    ...(details.Status ? { detail: details.Status } : {}),
  };
}
