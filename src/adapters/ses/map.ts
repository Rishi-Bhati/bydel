// Maps an OutgoingMessage to the SES v2 `SendEmail` request, and SES failures to SendResult.
// API: https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html
import type { OutgoingMessage, SendResult } from "../types";
import { assertSingleRecipientAddress } from "../net";

export interface SesSendBody {
  FromEmailAddress: string;
  Destination: { ToAddresses: string[] };
  ReplyToAddresses?: string[];
  Content: {
    Simple: {
      Subject: { Data: string; Charset: "UTF-8" };
      Body: { Html?: { Data: string; Charset: "UTF-8" }; Text?: { Data: string; Charset: "UTF-8" } };
      Headers?: { Name: string; Value: string }[];
    };
  };
  EmailTags?: { Name: string; Value: string }[];
  ConfigurationSetName?: string;
}

/** SES v2 accepts at most 15 custom headers in Simple content; name 1-126 chars, value 1-995, together under 996. */
const MAX_HEADERS = 15;
const HEADER_NAME = /^[!-9;-@A-~]{1,126}$/;
const HEADER_VALUE = /^[ -~]{1,995}$/;
/** SES message tags: letters, digits, underscore and dash, at most 256 characters. */
const MAX_TAG_LENGTH = 256;
const MAX_TAGS = 50;

export class MappingError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Turn any text into a legal SES tag name or value. Returns "" when nothing is left. */
export function sanitizeTag(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, MAX_TAG_LENGTH);
}

export function mapTags(tags: OutgoingMessage["tags"]): { Name: string; Value: string }[] {
  const out: { Name: string; Value: string }[] = [];
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(tags ?? {})) {
    if (value === undefined || value === "") continue;
    const n = sanitizeTag(name);
    const v = sanitizeTag(value);
    if (!n || !v || seen.has(n)) continue;
    seen.add(n);
    out.push({ Name: n, Value: v });
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

const ATOM_SPECIALS = /[()<>[\]:;@\\,."]/;

function base64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Split `Name <a@example.com>` into its parts. A bare address has no name. */
export function parseAddress(raw: string): { name?: string; address: string } {
  const m = /^\s*(.*?)\s*<([^<>]+)>\s*$/.exec(raw);
  if (!m) return { address: raw.trim() };
  let name = m[1]!.trim();
  if (name.startsWith('"') && name.endsWith('"') && name.length >= 2) {
    name = name.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return { name: name || undefined, address: m[2]!.trim() };
}

/** Header-safe form of an address: quoted display names, RFC 2047 words for non-ASCII names. */
export function formatAddress(raw: string): string {
  const { name, address } = parseAddress(raw);
  if (!name) return address;
  if (/[^\x20-\x7e]/.test(name)) return `=?UTF-8?B?${base64Utf8(name)}?= <${address}>`;
  if (ATOM_SPECIALS.test(name)) return `"${name.replace(/["\\]/g, "\\$&")}" <${address}>`;
  return `${name} <${address}>`;
}

/** Throws MappingError for headers SES would refuse, so a List-Unsubscribe is never silently dropped. */
export function mapHeaders(headers: OutgoingMessage["headers"]): { Name: string; Value: string }[] {
  const out: { Name: string; Value: string }[] = [];
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value === undefined) continue;
    if (!HEADER_NAME.test(name)) throw new MappingError("invalid_header", `Header name "${name.slice(0, 40)}" is not allowed by SES.`);
    if (!HEADER_VALUE.test(value) || name.length + value.length >= 996) {
      throw new MappingError("invalid_header", `Header "${name}" has a value SES does not accept (ASCII only, under 996 characters).`);
    }
    out.push({ Name: name, Value: value });
  }
  if (out.length > MAX_HEADERS) throw new MappingError("invalid_header", `SES accepts at most ${MAX_HEADERS} custom headers.`);
  return out;
}

export function buildSendBody(msg: OutgoingMessage, opts: { configurationSet?: string }): SesSendBody {
  if (!msg.html && !msg.text) throw new MappingError("empty_body", "The message has neither html nor text.");
  const body: SesSendBody["Content"]["Simple"]["Body"] = {};
  if (msg.html) body.Html = { Data: msg.html, Charset: "UTF-8" };
  if (msg.text) body.Text = { Data: msg.text, Charset: "UTF-8" };

  const simple: SesSendBody["Content"]["Simple"] = {
    Subject: { Data: msg.subject, Charset: "UTF-8" },
    Body: body,
  };
  const headers = mapHeaders(msg.headers);
  if (headers.length) simple.Headers = headers;

  const to = assertSingleRecipientAddress(msg.to);
  const out: SesSendBody = {
    FromEmailAddress: formatAddress(msg.from),
    Destination: { ToAddresses: [to] },
    Content: { Simple: simple },
  };
  if (msg.reply_to) out.ReplyToAddresses = [formatAddress(msg.reply_to)];
  const tags = mapTags(msg.tags);
  if (tags.length) out.EmailTags = tags;
  if (opts.configurationSet) out.ConfigurationSetName = opts.configurationSet;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Errors

export interface SesError {
  /** AWS error type, for example `MessageRejected`. */
  type: string;
  message: string;
}

/** Read the error type from `x-amzn-errortype` (`Name:http://...`) or the JSON body, and the message. */
export function parseSesError(headers: Headers, bodyText: string): SesError {
  let type = (headers.get("x-amzn-errortype") ?? "").split(":")[0]!.trim();
  let message = "";
  try {
    const json = JSON.parse(bodyText) as Record<string, unknown>;
    const t = json["__type"] ?? json["code"] ?? json["Code"];
    if (!type && typeof t === "string") type = t.split("#").pop()!.split(":")[0]!;
    const m = json["message"] ?? json["Message"];
    if (typeof m === "string") message = m;
  } catch {
    // not JSON; fall through
  }
  return { type, message: message.slice(0, 300) };
}

const ILLEGAL_RECIPIENT = /illegal address|invalid .*address|missing final '@domain'|local address contains|domain contains illegal|address .* is not valid/i;

const CREDENTIAL_ERRORS = new Set([
  "UnrecognizedClientException",
  "InvalidClientTokenId",
  "InvalidSignatureException",
  "SignatureDoesNotMatch",
  "IncompleteSignature",
  "MissingAuthenticationToken",
  "ExpiredToken",
  "ExpiredTokenException",
  "InvalidAccessKeyId",
]);

/** The result code and flags for an SES failure, shared by send, testConnection and checkSender. */
export function classifyFailure(status: number, err: SesError): { code: string; retryable: boolean; recipient: boolean } {
  const t = err.type;
  if (t === "TooManyRequestsException" || t === "ThrottlingException" || t === "Throttling" || status === 429) {
    return { code: "rate_limited", retryable: true, recipient: false };
  }
  if (t === "LimitExceededException") return { code: "quota_exceeded", retryable: true, recipient: false };
  if (t === "RequestExpired") return { code: "request_expired", retryable: true, recipient: false };
  if (t === "RequestTimeout") return { code: "timeout", retryable: true, recipient: false };
  if (CREDENTIAL_ERRORS.has(t)) return { code: "bad_credentials", retryable: false, recipient: false };
  if (t === "AccessDeniedException" || t === "AccessDenied") return { code: "access_denied", retryable: false, recipient: false };
  if (t === "AccountSuspendedException") return { code: "account_suspended", retryable: false, recipient: false };
  if (t === "SendingPausedException") return { code: "sending_paused", retryable: false, recipient: false };
  if (t === "MailFromDomainNotVerifiedException") return { code: "sender_not_verified", retryable: false, recipient: false };
  if (t === "NotFoundException") return { code: "not_found", retryable: false, recipient: false };
  if (t === "MessageRejected") {
    if (/not verified/i.test(err.message)) return { code: "sender_not_verified", retryable: false, recipient: false };
    if (ILLEGAL_RECIPIENT.test(err.message)) return { code: "rejected", retryable: false, recipient: true };
    return { code: "rejected", retryable: false, recipient: false };
  }
  if (t === "BadRequestException") {
    if (ILLEGAL_RECIPIENT.test(err.message)) return { code: "rejected", retryable: false, recipient: true };
    return { code: "bad_request", retryable: false, recipient: false };
  }
  if (status === 401 || status === 403) return { code: "bad_credentials", retryable: false, recipient: false };
  if (status >= 500 || status === 408 || status === 425) return { code: "service_error", retryable: true, recipient: false };
  return { code: "rejected", retryable: false, recipient: false };
}

export function failureToSendResult(status: number, err: SesError): SendResult {
  const c = classifyFailure(status, err);
  const result: SendResult = {
    ok: false,
    code: c.code,
    message: err.message ? `${err.type || "HTTP " + status}: ${err.message}` : err.type || `HTTP ${status}`,
    retryable: c.retryable,
  };
  if (c.recipient) result.permanent_recipient_failure = true;
  return result;
}
