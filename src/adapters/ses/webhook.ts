// SES delivery events arrive through Amazon SNS (an HTTPS subscription). This file verifies the SNS message
// signature and maps the SES event JSON to DeliveryEvents.
//   Signature scheme: https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html
//   SES event JSON:   https://docs.aws.amazon.com/ses/latest/dg/event-publishing-retrieving-sns-contents.html
// Web APIs only: the certificate is read with a small ASN.1 walk and the signature is checked with crypto.subtle.
import { fetchFor } from "../net";
import { WebhookSignatureError } from "../types";
import type { Connection, DeliveryEvent, DeliveryEventType } from "../types";

export interface SnsMessage {
  Type: string;
  MessageId: string;
  TopicArn: string;
  Message: string;
  Timestamp: string;
  Subject?: string;
  SignatureVersion: string;
  Signature: string;
  SigningCertURL: string;
  /** SubscriptionConfirmation and UnsubscribeConfirmation only. */
  SubscribeURL?: string;
  Token?: string;
}

/** Fetches the PEM text of a signing certificate. Injected in tests. */
export type CertFetcher = (url: string) => Promise<string>;

const MAX_BODY_BYTES = 1_000_000;
const MAX_CERT_BYTES = 64_000;
const CERT_CACHE_MS = 6 * 60 * 60 * 1000;
const CERT_CACHE_MAX = 16;

// ---------------------------------------------------------------------------------------------
// Host checks (SSRF): only SNS's own host names, over https, on the default port, without credentials.

const SNS_HOST = /^sns\.[a-z]{2}(-[a-z]+)+-\d{1,2}\.amazonaws\.com(\.cn)?$/;

/** Returns an error message, or null when `raw` is an `https://sns.<region>.amazonaws.com/` URL. */
export function checkSnsUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "Not a valid URL.";
  }
  if (url.protocol !== "https:") return "The URL must be https.";
  if (url.username || url.password) return "The URL must not contain credentials.";
  if (url.port) return "The URL must not set a port.";
  if (!SNS_HOST.test(url.hostname)) return "The URL host is not an Amazon SNS host.";
  return null;
}

/** The certificate URL must also point at a `.pem` file. */
export function checkSigningCertUrl(raw: string): string | null {
  const bad = checkSnsUrl(raw);
  if (bad) return bad;
  if (!new URL(raw).pathname.toLowerCase().endsWith(".pem")) return "The certificate URL must end in .pem.";
  return null;
}

// ---------------------------------------------------------------------------------------------
// X.509: just enough ASN.1 to read the validity period and the SubjectPublicKeyInfo.

interface Tlv {
  tag: number;
  /** Offset of the first byte of the header. */
  start: number;
  /** Offset of the first byte of the value. */
  valueStart: number;
  /** Offset just past the value. */
  end: number;
}

function readTlv(buf: Uint8Array, offset: number): Tlv {
  if (offset + 2 > buf.length) throw new Error("ASN.1: truncated");
  const tag = buf[offset]!;
  let len = buf[offset + 1]!;
  let pos = offset + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 4 || pos + n > buf.length) throw new Error("ASN.1: bad length");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[pos + i]!;
    pos += n;
  }
  if (pos + len > buf.length) throw new Error("ASN.1: length past end");
  return { tag, start: offset, valueStart: pos, end: pos + len };
}

/** The children of a constructed element, in order. */
function children(buf: Uint8Array, parent: Tlv): Tlv[] {
  const out: Tlv[] = [];
  let pos = parent.valueStart;
  while (pos < parent.end) {
    const t = readTlv(buf, pos);
    out.push(t);
    pos = t.end;
  }
  return out;
}

function parseAsn1Time(buf: Uint8Array, t: Tlv): Date {
  const s = new TextDecoder().decode(buf.subarray(t.valueStart, t.end));
  let m: RegExpExecArray | null;
  let year: number;
  if (t.tag === 0x17) {
    m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s);
    if (!m) throw new Error("ASN.1: bad UTCTime");
    const yy = Number(m[1]);
    year = yy < 50 ? 2000 + yy : 1900 + yy;
  } else if (t.tag === 0x18) {
    m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s);
    if (!m) throw new Error("ASN.1: bad GeneralizedTime");
    year = Number(m[1]);
  } else {
    throw new Error("ASN.1: not a time");
  }
  return new Date(Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])));
}

export interface CertInfo {
  /** The whole SubjectPublicKeyInfo element, ready for `crypto.subtle.importKey("spki", ...)`. */
  spki: Uint8Array;
  notBefore: Date;
  notAfter: Date;
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** DER bytes of the first certificate in a PEM text. */
export function pemToDer(pem: string): Uint8Array {
  const m = /-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/.exec(pem);
  if (!m) throw new Error("No certificate in the PEM text.");
  return base64ToBytes(m[1]!.replace(/\s+/g, ""));
}

/** Read the public key and validity period from a PEM X.509 certificate. Throws on anything unexpected. */
export function parseCertificate(pem: string): CertInfo {
  const der = pemToDer(pem);
  const cert = readTlv(der, 0);
  if (cert.tag !== 0x30) throw new Error("Certificate is not a SEQUENCE.");
  const tbs = children(der, cert)[0];
  if (!tbs || tbs.tag !== 0x30) throw new Error("Certificate has no TBSCertificate.");
  const f = children(der, tbs);
  // [0] version is optional; then serial, signature algorithm, issuer, validity, subject, public key info.
  const i = f[0]?.tag === 0xa0 ? 1 : 0;
  const validity = f[i + 3];
  const spki = f[i + 5];
  if (!validity || validity.tag !== 0x30 || !spki || spki.tag !== 0x30) throw new Error("Unexpected certificate layout.");
  const times = children(der, validity);
  if (times.length !== 2) throw new Error("Unexpected validity layout.");
  return {
    spki: der.slice(spki.start, spki.end),
    notBefore: parseAsn1Time(der, times[0]!),
    notAfter: parseAsn1Time(der, times[1]!),
  };
}

// ---------------------------------------------------------------------------------------------
// Certificate cache (per isolate, in memory).

const certCache = new Map<string, { info: CertInfo; at: number }>();

export function clearCertCache(): void {
  certCache.clear();
}

async function certFor(url: string, fetchCert: CertFetcher, now: number): Promise<CertInfo> {
  const hit = certCache.get(url);
  if (hit && now - hit.at < CERT_CACHE_MS) return hit.info;
  const pem = await fetchCert(url);
  let info: CertInfo;
  try {
    info = parseCertificate(pem);
  } catch {
    throw new WebhookSignatureError("The signing certificate could not be read.");
  }
  if (certCache.size >= CERT_CACHE_MAX) {
    const oldest = certCache.keys().next().value;
    if (oldest !== undefined) certCache.delete(oldest);
  }
  certCache.set(url, { info, at: now });
  return info;
}

/** The default certificate fetcher: HTTPS GET through the connection's fetch, no redirects, size capped. */
export function certFetcherFor(conn: { fetch?: typeof fetch }): CertFetcher {
  const doFetch = fetchFor(conn);
  return async (url) => {
    let res: Response;
    try {
      res = await doFetch(url, { method: "GET", redirect: "manual" });
    } catch {
      throw new Error("Could not fetch the SNS signing certificate.");
    }
    if (res.status >= 400 && res.status < 500) throw new WebhookSignatureError("The signing certificate was not found.");
    if (res.status !== 200) throw new Error(`SNS signing certificate fetch failed (HTTP ${res.status}).`);
    const text = await res.text();
    if (text.length > MAX_CERT_BYTES) throw new WebhookSignatureError("The signing certificate is too large.");
    return text;
  };
}

// ---------------------------------------------------------------------------------------------
// Signature

const NOTIFICATION_KEYS = ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"] as const;
const SUBSCRIPTION_KEYS = ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"] as const;

/** The exact bytes SNS signed: `Key\nValue\n` for each field in byte-sort order; `Subject` only when present. */
export function snsStringToSign(msg: SnsMessage): string {
  const keys = msg.Type === "Notification" ? NOTIFICATION_KEYS : SUBSCRIPTION_KEYS;
  let out = "";
  for (const key of keys) {
    const value = (msg as unknown as Record<string, unknown>)[key];
    if (key === "Subject" && typeof value !== "string") continue;
    if (typeof value !== "string") throw new WebhookSignatureError(`The SNS message has no ${key}.`);
    out += `${key}\n${value}\n`;
  }
  return out;
}

const KNOWN_TYPES = new Set(["Notification", "SubscriptionConfirmation", "UnsubscribeConfirmation"]);

export function parseSnsMessage(body: string): SnsMessage {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new WebhookSignatureError("The body is not JSON.");
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new WebhookSignatureError("The body is not an SNS message.");
  const msg = json as SnsMessage;
  if (!KNOWN_TYPES.has(msg.Type)) throw new WebhookSignatureError("Unknown SNS message type.");
  for (const k of ["MessageId", "TopicArn", "Message", "Timestamp", "Signature", "SigningCertURL", "SignatureVersion"] as const) {
    if (typeof msg[k] !== "string") throw new WebhookSignatureError(`The SNS message has no ${k}.`);
  }
  return msg;
}

export interface VerifyOptions {
  fetchCert: CertFetcher;
  /** Reject messages from any other topic. */
  topicArn?: string;
  /** Epoch ms; for tests. */
  now?: number;
}

/** Maximum age of an SNS notification before it is rejected as stale (1 hour). */
const MAX_SNS_AGE_MS = 60 * 60 * 1000;
/** Maximum future clock skew allowed on an SNS Timestamp (5 minutes). */
const MAX_SNS_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Verify the signature of an SNS message. Throws WebhookSignatureError (or a plain Error when SNS is unreachable). */
export async function verifySnsMessage(msg: SnsMessage, opts: VerifyOptions): Promise<void> {
  const now = opts.now ?? Date.now();
  let hash: "SHA-256";
  if (msg.SignatureVersion === "2") hash = "SHA-256";
  else if (msg.SignatureVersion === "1") {
    throw new WebhookSignatureError(
      "Legacy SNS SignatureVersion 1 (SHA-1) is rejected; configure your SNS topic for SignatureVersion 2.",
    );
  } else {
    throw new WebhookSignatureError("Unsupported SNS signature version.");
  }

  const tsMs = Date.parse(msg.Timestamp);
  if (!Number.isFinite(tsMs) || now - tsMs > MAX_SNS_AGE_MS || tsMs - now > MAX_SNS_FUTURE_SKEW_MS) {
    throw new WebhookSignatureError("The SNS message timestamp is stale or invalid.");
  }

  const urlProblem = checkSigningCertUrl(msg.SigningCertURL);
  if (urlProblem) throw new WebhookSignatureError(`Refusing the signing certificate URL: ${urlProblem}`);
  if (opts.topicArn && msg.TopicArn !== opts.topicArn) throw new WebhookSignatureError("The message is from a different SNS topic.");

  const toSign = snsStringToSign(msg);
  const cert = await certFor(msg.SigningCertURL, opts.fetchCert, now);
  if (now < cert.notBefore.getTime() || now > cert.notAfter.getTime()) {
    certCache.delete(msg.SigningCertURL);
    throw new WebhookSignatureError("The signing certificate is outside its validity period.");
  }

  let ok = false;
  try {
    const key = await crypto.subtle.importKey("spki", cert.spki, { name: "RSASSA-PKCS1-v1_5", hash }, false, ["verify"]);
    ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, base64ToBytes(msg.Signature), new TextEncoder().encode(toSign));
  } catch {
    ok = false;
  }
  if (!ok) throw new WebhookSignatureError("The SNS signature does not match.");
}

// ---------------------------------------------------------------------------------------------
// Events

/** `detail` of the event returned for a SubscriptionConfirmation starts with this, then the SubscribeURL. */
export const SNS_CONFIRM_PREFIX = "sns_subscription_confirmation ";

/** The SubscribeURL carried by a confirmation event, or null for any other event. */
export function snsConfirmationUrl(event: DeliveryEvent): string | null {
  if (!event.detail?.startsWith(SNS_CONFIRM_PREFIX)) return null;
  const url = event.detail.slice(SNS_CONFIRM_PREFIX.length);
  return checkSnsUrl(url) ? null : url;
}

/** Confirm an SNS subscription by visiting its (validated) SubscribeURL. */
export async function confirmSnsSubscription(conn: { fetch?: typeof fetch }, url: string): Promise<{ ok: boolean; message: string }> {
  const bad = checkSnsUrl(url);
  if (bad) return { ok: false, message: bad };
  try {
    const res = await fetchFor(conn)(url, { method: "GET", redirect: "manual" });
    return res.status === 200 ? { ok: true, message: "Subscription confirmed." } : { ok: false, message: `SNS answered HTTP ${res.status}.` };
  } catch {
    return { ok: false, message: "Could not reach SNS." };
  }
}

interface Recipient {
  emailAddress?: string;
  status?: string;
  diagnosticCode?: string;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

function recipients(list: unknown): Recipient[] {
  return Array.isArray(list) ? list.filter((r): r is Recipient => !!r && typeof r === "object") : [];
}

function short(text: string | undefined): string | undefined {
  return text ? text.slice(0, 300) : undefined;
}

/** Map one SES event (the JSON inside an SNS Notification) to DeliveryEvents. Unknown events give an empty list. */
export function parseSesEvent(sns: SnsMessage): DeliveryEvent[] {
  let ev: Record<string, unknown>;
  try {
    const parsed = JSON.parse(sns.Message) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    ev = parsed as Record<string, unknown>;
  } catch {
    return [];
  }
  const kind = String(ev["eventType"] ?? ev["notificationType"] ?? "");
  const mail = (ev["mail"] ?? {}) as { messageId?: string; timestamp?: string; destination?: string[] };
  const remote_id = typeof mail.messageId === "string" ? mail.messageId : undefined;
  const fallbackAt = isoOrNull(sns.Timestamp) ?? new Date().toISOString();
  const mailAt = isoOrNull(mail.timestamp) ?? fallbackAt;
  const destination = Array.isArray(mail.destination) ? mail.destination.filter((d) => typeof d === "string") : [];

  const make = (type: DeliveryEventType, at: string, email: string | undefined, extra: Partial<DeliveryEvent> = {}): DeliveryEvent => {
    const e: DeliveryEvent = { type, at, event_id: email ? `${sns.MessageId}:${email}` : sns.MessageId, ...extra };
    if (remote_id) e.remote_id = remote_id;
    if (email) e.email = email;
    return e;
  };

  switch (kind) {
    case "Send":
      return destination.length
        ? destination.map((d) => make("sent", mailAt, d))
        : [make("sent", mailAt, undefined)];
    case "Delivery": {
      const d = (ev["delivery"] ?? {}) as { timestamp?: string; recipients?: string[]; smtpResponse?: string };
      const at = isoOrNull(d.timestamp) ?? mailAt;
      const list = (Array.isArray(d.recipients) ? d.recipients : destination).filter((r) => typeof r === "string");
      return list.length ? list.map((r) => make("delivered", at, r, { detail: short(d.smtpResponse) })) : [make("delivered", at, undefined, { detail: short(d.smtpResponse) })];
    }
    case "Bounce": {
      const b = (ev["bounce"] ?? {}) as { bounceType?: string; bounceSubType?: string; timestamp?: string; bouncedRecipients?: unknown };
      const at = isoOrNull(b.timestamp) ?? mailAt;
      // Permanent is a hard bounce (this includes Permanent/Suppressed, the account suppression list). Transient and
      // Undetermined are soft: an address is only suppressed when SES is sure it is gone.
      const bounce_kind = b.bounceType === "Permanent" ? "hard" : "soft";
      const label = `${b.bounceType ?? "Undetermined"}/${b.bounceSubType ?? "General"}`;
      const list = recipients(b.bouncedRecipients);
      if (!list.length) return [make("bounced", at, undefined, { bounce_kind, detail: label })];
      return list.map((r) => make("bounced", at, r.emailAddress, { bounce_kind, detail: short(r.diagnosticCode ? `${label}: ${r.diagnosticCode}` : label) }));
    }
    case "Complaint": {
      const c = (ev["complaint"] ?? {}) as { timestamp?: string; complaintFeedbackType?: string; complaintSubType?: string; complainedRecipients?: unknown };
      const at = isoOrNull(c.timestamp) ?? mailAt;
      const detail = short(c.complaintFeedbackType ?? c.complaintSubType ?? "complaint");
      const list = recipients(c.complainedRecipients);
      if (!list.length) return [make("complained", at, undefined, { detail })];
      return list.map((r) => make("complained", at, r.emailAddress, { detail }));
    }
    case "Reject": {
      const r = (ev["reject"] ?? {}) as { reason?: string };
      const detail = short(`Rejected by SES: ${r.reason ?? "unknown reason"}`);
      return destination.length ? destination.map((d) => make("failed", mailAt, d, { detail })) : [make("failed", mailAt, undefined, { detail })];
    }
    case "Rendering Failure": {
      const f = (ev["failure"] ?? {}) as { errorMessage?: string };
      return [make("failed", mailAt, destination[0], { detail: short(`Rendering failure: ${f.errorMessage ?? "unknown"}`) })];
    }
    case "DeliveryDelay": {
      const d = (ev["deliveryDelay"] ?? {}) as { timestamp?: string; delayType?: string; delayedRecipients?: unknown };
      const at = isoOrNull(d.timestamp) ?? mailAt;
      const type = d.delayType ?? "Undetermined";
      const list = recipients(d.delayedRecipients);
      if (!list.length) return [make("deferred", at, undefined, { detail: type })];
      return list.map((r) => make("deferred", at, r.emailAddress, { detail: short(r.diagnosticCode ? `${type}: ${r.diagnosticCode}` : type) }));
    }
    case "Open": {
      const o = (ev["open"] ?? {}) as { timestamp?: string };
      return [make("opened", isoOrNull(o.timestamp) ?? mailAt, destination[0])];
    }
    case "Click": {
      const c = (ev["click"] ?? {}) as { timestamp?: string };
      return [make("clicked", isoOrNull(c.timestamp) ?? mailAt, destination[0])];
    }
    default:
      return [];
  }
}

/** Verify an SNS request, then map it. `SubscriptionConfirmation` returns one event whose detail carries the SubscribeURL. */
export async function parseSnsRequest(request: Request, opts: VerifyOptions): Promise<DeliveryEvent[]> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) throw new WebhookSignatureError("The body is too large.");
  const body = await request.text();
  if (body.length > MAX_BODY_BYTES) throw new WebhookSignatureError("The body is too large.");
  const msg = parseSnsMessage(body);
  await verifySnsMessage(msg, opts);

  if (msg.Type === "SubscriptionConfirmation") {
    const url = msg.SubscribeURL;
    if (typeof url !== "string" || checkSnsUrl(url)) throw new WebhookSignatureError("The SubscribeURL is not an Amazon SNS URL.");
    return [
      {
        type: "deferred",
        at: isoOrNull(msg.Timestamp) ?? new Date().toISOString(),
        event_id: `sns-subscription:${msg.MessageId}`,
        detail: SNS_CONFIRM_PREFIX + url,
      },
    ];
  }
  if (msg.Type === "UnsubscribeConfirmation") return [];
  return parseSesEvent(msg);
}

export function parseWebhookFor(conn: Connection, request: Request, fetchCert?: CertFetcher): Promise<DeliveryEvent[]> {
  const topic = conn.settings["sns_topic_arn"];
  const topicArn = typeof topic === "string" ? topic.trim() : "";
  if (!topicArn) {
    return Promise.reject(
      new WebhookSignatureError("SES webhook verification requires sns_topic_arn to be configured on this connection."),
    );
  }
  return parseSnsRequest(request, {
    fetchCert: fetchCert ?? certFetcherFor(conn),
    topicArn,
  });
}
