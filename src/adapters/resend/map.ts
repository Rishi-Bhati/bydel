import type { MessageState, OutgoingMessage, SendResult } from "../types";
import { assertSingleRecipientAddress, isRetryableStatus } from "../net";

export interface ResendTag {
  name: string;
  value: string;
}

export interface ResendEmailPayload {
  from: string;
  to: string[];
  subject: string;
  html?: string;
  text?: string;
  reply_to?: string;
  headers?: Record<string, string>;
  tags?: ResendTag[];
}

export interface ResendErrorBody {
  statusCode?: number;
  name?: string;
  message?: string;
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

/** Map a Bydel OutgoingMessage to a Resend POST /emails payload, dropping unsupported fields. */
export function mapResendEmail(msg: OutgoingMessage): ResendEmailPayload {
  const to = assertSingleRecipientAddress(msg.to);
  const payload: ResendEmailPayload = {
    from: msg.from,
    to: [to],
    subject: msg.subject,
  };
  if (msg.html !== undefined) payload.html = msg.html;
  if (msg.text !== undefined) payload.text = msg.text;
  if (msg.reply_to) payload.reply_to = msg.reply_to;
  if (msg.headers && Object.keys(msg.headers).length > 0) {
    payload.headers = { ...msg.headers };
  }
  if (msg.tags) {
    const tags: ResendTag[] = [];
    for (const [name, value] of Object.entries(msg.tags)) {
      if (value !== undefined && value !== "") {
        tags.push({ name, value });
      }
    }
    if (tags.length > 0) payload.tags = tags;
  }
  return payload;
}

const PERMANENT_RECIPIENT_RE =
  /invalid\s+[`'"]?to[`'"]?|invalid\s+recipient|recipient\s+(?:is\s+)?(?:invalid|suppressed|bounced)|address\s+(?:is\s+)?suppressed/i;

/** Map a non-2xx Resend response to a SendResult failure without leaking credentials. */
export function mapResendError(status: number, body: ResendErrorBody | null): SendResult {
  const rawMessage = body?.message?.trim() || `Resend returned HTTP ${status}.`;
  const message = rawMessage.slice(0, 300);

  if (status === 401 || status === 403) {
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

  // The first request with this key is still running, or it went through with other content.
  if (status === 409 && body?.name === "concurrent_idempotent_requests") {
    return { ok: false, code: body.name, message, retryable: true };
  }
  if (status === 409 && body?.name === "invalid_idempotent_request") {
    return { ok: false, code: body.name, message, retryable: false, already_accepted: true };
  }

  const isRecipientFailure =
    (status === 400 || status === 422) &&
    PERMANENT_RECIPIENT_RE.test(rawMessage) &&
    !/\bfrom\b/i.test(rawMessage);

  return {
    ok: false,
    code: body?.name || "rejected",
    message,
    retryable: false,
    ...(isRecipientFailure ? { permanent_recipient_failure: true } : {}),
  };
}

const LAST_EVENT_MAP: Record<string, MessageState> = {
  queued: "handed",
  scheduled: "handed",
  sent: "sent",
  delivered: "delivered",
  opened: "delivered",
  clicked: "delivered",
  bounced: "bounced",
  complained: "complained",
  delivery_delayed: "deferred",
  failed: "failed",
  canceled: "failed",
};

/** Map Resend's `last_event` string to Bydel's MessageState. */
export function mapResendLastEvent(lastEvent: string | undefined): MessageState | null {
  if (!lastEvent) return null;
  const key = lastEvent.toLowerCase();
  return Object.hasOwn(LAST_EVENT_MAP, key) ? LAST_EVENT_MAP[key]! : null;
}
