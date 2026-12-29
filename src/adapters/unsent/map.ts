import { assertSingleRecipientAddress, isRetryableStatus } from "../net";
import type { MessageState, OutgoingMessage, Priority, SendResult } from "../types";

export interface UnsentFrom {
  email: string;
  name?: string;
}

export interface UnsentSendPayload {
  to: string[];
  from: UnsentFrom;
  subject: string;
  html: string;
  text?: string;
  reply_to?: string;
  headers?: Record<string, string>;
  priority?: Priority;
  metadata?: Record<string, string>;
  provider_id?: string;
  idempotency_key?: string;
}

export interface UnsentErrorBody {
  error?: string;
  code?: string;
  reason?: string;
  field?: string;
  id?: number | string | null;
}

export interface UnsentEmailEvent {
  type?: string;
  recipient?: string;
  reason?: string;
  provider_event?: string;
  occurred_at?: number;
  received_at?: number;
}

export interface UnsentEmailRecord {
  id?: number | string;
  status?: string;
  error?: string | null;
  error_message?: string | null;
  delivery_uncertain?: boolean;
  updated_at?: number;
  created_at?: number;
  events?: UnsentEmailEvent[];
}

/** Canonical header names allowed by Unsent U1 (matched case-insensitively). */
const ALLOWED_HEADERS: Record<string, string> = {
  "list-unsubscribe": "List-Unsubscribe",
  "list-unsubscribe-post": "List-Unsubscribe-Post",
  "list-id": "List-Id",
};

const VALID_PRIORITIES = new Set<Priority>(["high", "normal", "bulk"]);
const METADATA_KEY_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const MAX_METADATA_KEYS = 20;
const MAX_METADATA_VALUE_CHARS = 256;
const MAX_METADATA_BYTES = 4096;

const encoder = new TextEncoder();

/** Parse `"Display Name <addr@example.com>"` or `"addr@example.com"` into `{ email, name? }`. */
export function parseAddress(raw: string): UnsentFrom {
  const trimmed = raw.trim();
  const angleMatch = /^(.*)<([^<>]+)>$/.exec(trimmed);
  if (angleMatch) {
    const rawName = angleMatch[1]!.trim().replace(/^["']|["']$/g, "").trim();
    const email = angleMatch[2]!.trim();
    return rawName ? { email, name: rawName } : { email };
  }
  return { email: trimmed };
}

/** Extract the lowercased bare email address from `"Name <a@b>"` or `"a@b"`. */
export function extractEmailAddress(raw: string): string {
  return parseAddress(raw).email.toLowerCase();
}

/** Unsent v2.0.0 mailbox, display-name, List-Id, and header control-char rules. */
const UNSENT_MAILBOX_RE =
  /^[^\s@<>,;"()[\]\\\x00-\x1f\x7f\u0085\u2028\u2029]+@[^\s@<>,;"()[\]\\\x00-\x1f\x7f\u0085\u2028\u2029]+$/;
const UNSENT_BAD_DISPLAY_NAME_RE = /["\\<>\x00-\x1f\x7f\u0085\u2028\u2029]/;
const UNSENT_HEADER_CONTROL_RE = /[\x00-\x08\x0a-\x1f\x7f\u0085\u2028\u2029]/;
const UNSENT_LIST_ID_RE =
  /^[^<>]*<([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+)>$/;
const UNSENT_MAX_LIST_ID_LEN = 255;

/** Shared mailbox check matching Unsent v2.0.0 (`checkSender` and `send` judge addresses identically). */
export function isValidUnsentMailbox(addr: string, maxLength = 254): boolean {
  return Boolean(addr) && addr.length <= maxLength && UNSENT_MAILBOX_RE.test(addr);
}

/** Validate that a string looks like a bare email address accepted by Unsent v2.0.0. */
export function isValidBareEmail(addr: string): boolean {
  return isValidUnsentMailbox(addr, 254);
}

/** Validate OutgoingMessage fields against Unsent v2.0.0 rules before sending (returns a clear error string or null). */
export function validateUnsentOutgoing(msg: OutgoingMessage): string | null {
  const toRaw = String(msg.to ?? "").trim();
  if (!toRaw || /[\x00-\x1f\x7f,;]/.test(toRaw)) {
    return `Recipient address "${msg.to}" is rejected by Unsent 2.0.0 (must be a single bare email address).`;
  }
  const toBare = parseAddress(toRaw).email;
  if (!isValidUnsentMailbox(toBare, 320)) {
    return `Recipient address "${msg.to}" is rejected by Unsent 2.0.0 (must be a single bare email address).`;
  }

  const from = parseAddress(msg.from);
  if (!isValidUnsentMailbox(from.email, 254)) {
    return `From address "${from.email}" is rejected by Unsent 2.0.0 (must be one bare email address without special characters).`;
  }
  if (from.name) {
    // Unsent 2.0.0 truncates sender names to 200 characters before checking for disallowed characters.
    const trimmedName = from.name.trim().slice(0, 200);
    if (trimmedName && UNSENT_BAD_DISPLAY_NAME_RE.test(trimmedName)) {
      return `From name "${trimmedName}" contains characters rejected by Unsent 2.0.0 (quotes, backslashes, angle brackets, or control characters).`;
    }
  }

  if (msg.reply_to) {
    const replyBare = parseAddress(msg.reply_to).email;
    if (!isValidUnsentMailbox(replyBare, 254)) {
      return `Reply-To address "${msg.reply_to}" is rejected by Unsent 2.0.0 (must be one bare email address).`;
    }
  }

  if (msg.headers) {
    for (const [rawName, rawValue] of Object.entries(msg.headers)) {
      const canonical = Object.hasOwn(ALLOWED_HEADERS, rawName.trim().toLowerCase())
        ? ALLOWED_HEADERS[rawName.trim().toLowerCase()]
        : undefined;
      if (!canonical) continue;
      if (UNSENT_HEADER_CONTROL_RE.test(rawName)) {
        return `Header name "${rawName}" contains control characters rejected by Unsent 2.0.0.`;
      }
      if (typeof rawValue !== "string" || !rawValue.trim() || rawValue.length > 998 || UNSENT_HEADER_CONTROL_RE.test(rawValue)) {
        return `Header "${canonical}" has a value rejected by Unsent 2.0.0 (empty, over 998 characters, or contains control/line-separator characters).`;
      }
      if (canonical === "List-Id") {
        const listId = rawValue.trim();
        if (listId.length > UNSENT_MAX_LIST_ID_LEN || !UNSENT_LIST_ID_RE.test(listId)) {
          return `Header "List-Id" value "${listId}" is rejected by Unsent 2.0.0 (must end with <list.domain> and be at most ${UNSENT_MAX_LIST_ID_LEN} characters).`;
        }
      }
    }
  }

  return null;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripControlChars(value: string, allowTab = false): string {
  return allowTab
    ? value.replace(/[\x00-\x08\x0a-\x1f\x7f]/g, "")
    : value.replace(/[\x00-\x1f\x7f]/g, "");
}

/**
 * Extract structured tags from a Bydel idempotency key (`bydel:{instance}:{project}:{category}:{message_id}`)
 * so U5 metadata always includes `instance` and `message_id` even when `msg.tags` omits them.
 */
function parseBydelIdempotencyKey(key: string): Record<string, string> {
  const parts = key.split(":");
  if (parts.length < 5 || parts[0] !== "bydel") return {};
  const [, instance, project, category, ...rest] = parts;
  const messageId = rest.join(":");
  const out: Record<string, string> = {};
  if (instance) out.instance = instance;
  if (project) out.project = project;
  if (category) out.category = category;
  if (messageId) out.message_id = messageId;
  return out;
}

/** Build U5-compliant metadata from `OutgoingMessage.tags` and `idempotency_key`. */
export function buildUnsentMetadata(msg: OutgoingMessage): Record<string, string> | undefined {
  const merged: Record<string, string | undefined> = {
    ...parseBydelIdempotencyKey(msg.idempotency_key || ""),
    ...(msg.tags ?? {}),
  };

  const result: Record<string, string> = {};
  let count = 0;

  for (const [rawKey, rawVal] of Object.entries(merged)) {
    if (count >= MAX_METADATA_KEYS) break;
    if (typeof rawVal !== "string") continue;
    const key = rawKey.trim();
    if (!METADATA_KEY_RE.test(key)) continue;
    const value = stripControlChars(rawVal).trim().slice(0, MAX_METADATA_VALUE_CHARS);
    if (!value) continue;

    const candidate = { ...result, [key]: value };
    if (encoder.encode(JSON.stringify(candidate)).byteLength > MAX_METADATA_BYTES) {
      continue;
    }
    result[key] = value;
    count++;
  }

  return count > 0 ? result : undefined;
}

/** Filter and canonicalize headers to the Unsent U1 allowlist. */
export function mapUnsentHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const headerKey = rawName.trim().toLowerCase();
    const canonical = Object.hasOwn(ALLOWED_HEADERS, headerKey) ? ALLOWED_HEADERS[headerKey] : undefined;
    if (!canonical || typeof rawValue !== "string") continue;
    const value = stripControlChars(rawValue, true).trim();
    if (!value || value.length > 998) continue;
    out[canonical] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Map a Bydel OutgoingMessage to an Unsent `POST /api/send` JSON payload (U1, U3, U5). */
export function mapUnsentEmail(msg: OutgoingMessage): UnsentSendPayload {
  const from = parseAddress(msg.from);
  const toBare = parseAddress(String(msg.to ?? "").trim()).email;
  const to = isValidUnsentMailbox(toBare, 320) ? [toBare] : [parseAddress(assertSingleRecipientAddress(msg.to)).email];

  // Per sdk/SPEC.md §3, Unsent requires `html`; derive it when only `text` is provided.
  const html =
    msg.html !== undefined && msg.html.length > 0
      ? msg.html
      : `<div style="white-space:pre-wrap">${escapeHtml(msg.text ?? "")}</div>`;

  const payload: UnsentSendPayload = {
    to,
    from,
    subject: msg.subject,
    html,
  };

  if (msg.text !== undefined && msg.text.length > 0) {
    payload.text = msg.text;
  }

  if (msg.reply_to) {
    const replyAddr = parseAddress(msg.reply_to).email;
    if (replyAddr) {
      payload.reply_to = replyAddr;
    }
  }

  const headers = mapUnsentHeaders(msg.headers);
  if (headers) {
    payload.headers = headers;
  }

  if (msg.priority && VALID_PRIORITIES.has(msg.priority)) {
    payload.priority = msg.priority;
  }

  const metadata = buildUnsentMetadata(msg);
  if (metadata) {
    payload.metadata = metadata;
  }

  if (msg.route?.trim()) {
    payload.provider_id = msg.route.trim();
  }

  if (msg.idempotency_key?.trim()) {
    payload.idempotency_key = msg.idempotency_key.trim();
  }

  return payload;
}

const PERMANENT_RECIPIENT_RE =
  /invalid\s+[`'"]?to[`'"]?|invalid\s+recipient|recipient\s+(?:is\s+)?(?:invalid|suppressed|bounced)|invalid\s+email\s+address/i;

const AUTH_ERROR_CODES = new Set([
  "invalid_api_key",
  "unauthorized",
  "invalid_signature",
  "missing_signature",
]);

export const UNSENT_NOT_FOUND =
  "No Unsent at this address (HTTP 404). Check the base URL. If both run on workers.dev in one Cloudflare account, " +
  "Bydel needs the compatibility flag global_fetch_strictly_public or a service binding.";

/** Map a non-2xx Unsent `POST /api/send` response to a Bydel `SendResult`. */
export function mapUnsentError(status: number, body: UnsentErrorBody | null): SendResult {
  const code = body?.code?.trim();
  const baseMsg = body?.error?.trim() || `Unsent returned HTTP ${status}.`;
  const reason = body?.reason?.trim();
  const rawMessage = reason && !baseMsg.includes(reason) ? `${baseMsg}: ${reason}` : baseMsg;
  const message = rawMessage.slice(0, 300);

  if (status >= 300 && status < 400) {
    return {
      ok: false,
      code: "unexpected_redirect",
      message: "Unsent returned an unexpected redirect.",
      retryable: false,
    };
  }

  if (status === 401) {
    return {
      ok: false,
      code: !code || AUTH_ERROR_CODES.has(code) ? "bad_credentials" : code,
      message,
      retryable: false,
    };
  }

  if (status === 403) {
    return {
      ok: false,
      code: code === "sender_not_allowed" ? "sender_not_allowed" : "bad_credentials",
      message,
      retryable: false,
    };
  }

  // Unsent has this route, so something else answered: a wrong base URL, or Cloudflare between two Workers of one account.
  if (status === 404) {
    return { ok: false, code: "unreachable", message: UNSENT_NOT_FOUND, retryable: true };
  }

  if (status === 409) {
    return {
      ok: false,
      code: code || "idempotency_key_conflict",
      message,
      retryable: false,
      ...(!code || code === "idempotency_key_conflict" ? { already_accepted: true } : {}),
    };
  }

  if (status === 413) {
    return {
      ok: false,
      code: code || "payload_too_large",
      message,
      retryable: false,
    };
  }

  if (status === 501 || status === 505 || code === "server_misconfigured") {
    return {
      ok: false,
      code: code || "server_error",
      message,
      retryable: false,
    };
  }

  if (isRetryableStatus(status)) {
    return {
      ok: false,
      code: status === 429 ? "rate_limited" : code || "server_error",
      message,
      retryable: true,
    };
  }

  const isRecipientFailure =
    (status === 400 || status === 422) &&
    code !== "unauthorized_sender" &&
    code !== "invalid_reply_to" &&
    code !== "invalid_headers" &&
    code !== "header_not_allowed" &&
    code !== "invalid_header_value" &&
    code !== "invalid_priority" &&
    code !== "invalid_metadata" &&
    (body?.field === "to" || (PERMANENT_RECIPIENT_RE.test(rawMessage) && !/\bfrom\b/i.test(rawMessage)));

  return {
    ok: false,
    code: code || "rejected",
    message,
    retryable: false,
    ...(isRecipientFailure ? { permanent_recipient_failure: true } : {}),
  };
}

/** Convert an epoch-millisecond timestamp to an ISO-8601 string, if valid. */
export function epochMsToIso(ms: unknown): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Map an Unsent email detail record (including U4 `events[]` when present) to a Bydel `MessageState`. */
export function mapUnsentEmailStatus(email: UnsentEmailRecord): {
  state: MessageState;
  at?: string;
  detail?: string;
  delivery_uncertain?: boolean;
} | null {
  const events = Array.isArray(email.events) ? email.events : [];
  if (events.length > 0) {
    // Prefer the most recent terminal/delivery provider event if recorded.
    let latest = events[events.length - 1]!;
    for (const ev of events) {
      const evTime = ev.occurred_at ?? ev.received_at ?? 0;
      const latestTime = latest.occurred_at ?? latest.received_at ?? 0;
      if (evTime >= latestTime) {
        latest = ev;
      }
    }
    const evType = latest.type?.toLowerCase();
    let eventState: MessageState | null = null;
    if (evType === "complained" || evType === "email.complained") eventState = "complained";
    else if (evType === "bounced" || evType === "email.bounced") eventState = "bounced";
    else if (evType === "delivered" || evType === "email.delivered") eventState = "delivered";

    if (eventState) {
      const at = epochMsToIso(latest.occurred_at ?? latest.received_at ?? email.updated_at);
      const detail = latest.reason || latest.provider_event || undefined;
      return {
        state: eventState,
        ...(at ? { at } : {}),
        ...(detail ? { detail } : {}),
      };
    }
  }

  const rawStatus = email.status?.toLowerCase();
  let state: MessageState | null = null;
  if (rawStatus === "queued" || rawStatus === "sending") state = "handed";
  else if (rawStatus === "sent") state = "sent";
  else if (rawStatus === "failed") state = "failed";

  if (!state) return null;

  const at = epochMsToIso(email.updated_at ?? email.created_at);
  const detail = (email.error_message || email.error || undefined) ?? undefined;
  return {
    state,
    ...(at ? { at } : {}),
    ...(detail ? { detail } : {}),
    ...(state === "failed" && email.delivery_uncertain === true ? { delivery_uncertain: true } : {}),
  };
}
