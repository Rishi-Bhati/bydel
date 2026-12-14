// Maps Bydel's OutgoingMessage to an SMTP envelope and RFC 5322 / MIME message.
// Blind-copy invariant: every message has only the single `msg.to` in To and never emits Bcc.

import type { OutgoingMessage } from "../types";
import { assertSingleRecipientAddress } from "../net";

const encoder = new TextEncoder();

/** Only these custom headers may pass through from OutgoingMessage.headers. */
const ALLOWLISTED_HEADERS = new Map<string, string>([
  ["list-unsubscribe", "List-Unsubscribe"],
  ["list-unsubscribe-post", "List-Unsubscribe-Post"],
  ["list-id", "List-Id"],
]);

export interface ParsedAddress {
  email: string;
  domain: string;
  name?: string;
}

export interface MappedSmtpMessage {
  envelopeFrom: string;
  envelopeTo: string;
  messageId: string;
  /** Complete RFC 5322 / MIME message with CRLF line endings (before SMTP dot-stuffing). */
  raw: string;
  byteLength: number;
}

/** Strip CR, LF and NUL to prevent header injection. */
function sanitizeHeaderText(value: string): string {
  return value.replace(/[\r\n\0]+/g, " ").trim();
}

/** Parse `Name <user@example.com>` or `user@example.com` into its components. */
export function parseAddress(input: string): ParsedAddress | null {
  const clean = sanitizeHeaderText(input);
  if (!clean) return null;

  let name: string | undefined;
  let email: string;

  const angleMatch = /^(.*?)<([^<>]+)>$/.exec(clean);
  if (angleMatch) {
    const rawName = angleMatch[1]!.trim();
    email = angleMatch[2]!.trim();
    if (rawName) {
      // Unwrap matching surrounding double quotes if present.
      if (rawName.startsWith('"') && rawName.endsWith('"') && rawName.length >= 2) {
        name = rawName.slice(1, -1).replace(/\\(["\\])/g, "$1").trim();
      } else {
        name = rawName;
      }
    }
  } else {
    email = clean;
  }

  // Basic RFC 5321 address sanity check: single @, non-empty local and domain, no spaces/controls.
  if (/[\s<>()[\]\\,;:"\x00-\x1f\x7f]/.test(email)) return null;
  const at = email.indexOf("@");
  if (at <= 0 || at !== email.lastIndexOf("@") || at === email.length - 1) return null;
  const domain = email.slice(at + 1);
  if (!domain.includes(".") || domain.startsWith(".") || domain.endsWith(".")) return null;

  return name ? { email, domain, name } : { email, domain };
}

/** Base64-encode arbitrary bytes using Web APIs only. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/** Base64-encode a UTF-8 string using Web APIs only. */
export function utf8ToBase64(value: string): string {
  return bytesToBase64(encoder.encode(value));
}

function hasNonAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return true;
  }
  return false;
}

/**
 * RFC 2047 Base64 encoded-word encoding for UTF-8 header values.
 * Splits along Unicode code-point boundaries so no encoded-word exceeds 75 characters.
 */
export function encodeRfc2047(value: string): string {
  const clean = sanitizeHeaderText(value);
  if (!clean) return "";
  if (!hasNonAscii(clean)) return clean;

  // `=?UTF-8?B?` (10 chars) + `?=` (2 chars) = 12 chars overhead.
  // Remaining 63 chars -> at most 60 base64 chars -> 45 UTF-8 bytes per chunk.
  const maxBytesPerWord = 45;
  const words: string[] = [];
  let chunkBytes: number[] = [];

  for (const ch of clean) {
    const chBytes = encoder.encode(ch);
    if (chunkBytes.length + chBytes.length > maxBytesPerWord && chunkBytes.length > 0) {
      words.push(`=?UTF-8?B?${bytesToBase64(new Uint8Array(chunkBytes))}?=`);
      chunkBytes = [];
    }
    for (const b of chBytes) chunkBytes.push(b);
  }
  if (chunkBytes.length > 0) {
    words.push(`=?UTF-8?B?${bytesToBase64(new Uint8Array(chunkBytes))}?=`);
  }
  return words.join("\r\n ");
}

/** Format a parsed address for From / To / Reply-To headers. */
export function formatAddress(addr: ParsedAddress): string {
  if (!addr.name) return addr.email;
  if (hasNonAscii(addr.name)) {
    return `${encodeRfc2047(addr.name)} <${addr.email}>`;
  }
  // Quote display name if it contains RFC 5322 specials.
  if (/[()<>@,;:\\".[\]]/.test(addr.name)) {
    const escaped = addr.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}" <${addr.email}>`;
  }
  return `${addr.name} <${addr.email}>`;
}

/**
 * Fold an ASCII header line so no physical line exceeds 998 chars (soft target 78).
 * Already-folded lines (e.g. from RFC 2047) are left intact unless a segment exceeds 998.
 */
function foldHeaderLine(name: string, value: string): string {
  const full = `${name}: ${value}`;
  if (!full.includes("\r\n") && full.length <= 78) return full;
  if (full.includes("\r\n")) {
    // Verify each folded line is <= 998.
    const lines = full.split("\r\n");
    if (lines.every((l) => l.length <= 998)) return full;
  }

  const maxLine = 78;
  const out: string[] = [];
  let current = `${name}:`;
  const tokens = value.split(/(\s+)/);
  for (const token of tokens) {
    if (!token) continue;
    if (/^\s+$/.test(token)) continue;
    const sep = current.endsWith(":") ? " " : " ";
    if (current.length + sep.length + token.length <= maxLine) {
      current += sep + token;
    } else if (current === `${name}:`) {
      // Single token longer than 78 chars: emit on this line if <= 998, otherwise hard-wrap if needed.
      if (current.length + 1 + token.length <= 998) {
        current += " " + token;
      } else {
        out.push(current);
        current = ` ${token}`;
      }
    } else {
      out.push(current);
      current = ` ${token}`;
    }
  }
  if (current) out.push(current);
  return out.join("\r\n");
}

/**
 * RFC 2045 Section 6.7 Quoted-Printable encoder for UTF-8 bodies.
 * Guarantees every output line is <= 76 characters (well within SMTP's 998-char limit)
 * and uses CRLF line endings throughout.
 */
export function encodeQuotedPrintable(input: string): string {
  const normalized = input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rawLines = normalized.split("\n");
  const outLines: string[] = [];

  for (const rawLine of rawLines) {
    const bytes = encoder.encode(rawLine);
    let current = "";

    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      const isLast = i === bytes.length - 1;
      let token: string;

      if ((b >= 33 && b <= 60) || (b >= 62 && b <= 126)) {
        token = String.fromCharCode(b);
      } else if ((b === 0x20 || b === 0x09) && !isLast) {
        token = String.fromCharCode(b);
      } else {
        token = `=${b.toString(16).toUpperCase().padStart(2, "0")}`;
      }

      // Reserve 1 char for soft line break '=' so no line ever exceeds 76 chars.
      if (current.length + token.length > 75) {
        outLines.push(`${current}=`);
        current = token;
      } else {
        current += token;
      }
    }
    outLines.push(current);
  }

  return outLines.join("\r\n");
}

/** Format a Date as an RFC 5322 UTC timestamp (e.g. `Mon, 14 Dec 2026 03:45:00 +0000`). */
export function formatRfc5322Date(date: Date = new Date()): string {
  return date.toUTCString().replace(/GMT$/, "+0000");
}

function generateBoundary(): string {
  return `bydel_${crypto.randomUUID().replace(/-/g, "")}`;
}

function generateMessageId(domain: string): string {
  return `<${crypto.randomUUID()}@${domain}>`;
}

/**
 * Map an OutgoingMessage to an SMTP envelope and RFC 5322 / MIME payload.
 * Throws an Error with a concise message if `from`, `to`, or `reply_to` is invalid.
 */
export function mapOutgoingMessage(
  msg: OutgoingMessage,
  opts: { now?: Date } = {},
): MappedSmtpMessage {
  const from = parseAddress(msg.from);
  if (!from) throw new Error("Invalid From address.");

  const safeTo = assertSingleRecipientAddress(msg.to);
  const to = parseAddress(safeTo);
  if (!to) throw new Error("Invalid To address.");

  let replyTo: ParsedAddress | undefined;
  if (msg.reply_to) {
    const parsed = parseAddress(msg.reply_to);
    if (!parsed) throw new Error("Invalid Reply-To address.");
    replyTo = parsed;
  }

  const messageId = generateMessageId(from.domain);
  const headers: string[] = [
    `Date: ${formatRfc5322Date(opts.now)}`,
    `Message-ID: ${messageId}`,
    foldHeaderLine("From", formatAddress(from)),
    // Blind-copy fix: strictly one recipient in To, never a Bcc header.
    foldHeaderLine("To", formatAddress(to)),
    foldHeaderLine("Subject", encodeRfc2047(msg.subject)),
  ];

  if (replyTo) {
    headers.push(foldHeaderLine("Reply-To", formatAddress(replyTo)));
  }

  headers.push("MIME-Version: 1.0");

  if (msg.headers) {
    for (const [rawKey, rawVal] of Object.entries(msg.headers)) {
      const canonical = ALLOWLISTED_HEADERS.get(rawKey.toLowerCase());
      if (!canonical || rawVal === undefined) continue;
      const cleanVal = sanitizeHeaderText(rawVal);
      if (!cleanVal) continue;
      headers.push(foldHeaderLine(canonical, hasNonAscii(cleanVal) ? encodeRfc2047(cleanVal) : cleanVal));
    }
  }

  const hasText = typeof msg.text === "string" && msg.text.length > 0;
  const hasHtml = typeof msg.html === "string" && msg.html.length > 0;

  let body: string;
  if (hasText && hasHtml) {
    const boundary = generateBoundary();
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    const parts = [
      `--${boundary}`,
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      encodeQuotedPrintable(msg.text!),
      `--${boundary}`,
      "Content-Type: text/html; charset=UTF-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      encodeQuotedPrintable(msg.html!),
      `--${boundary}--`,
    ];
    body = parts.join("\r\n");
  } else if (hasHtml) {
    headers.push("Content-Type: text/html; charset=UTF-8");
    headers.push("Content-Transfer-Encoding: quoted-printable");
    body = encodeQuotedPrintable(msg.html!);
  } else {
    headers.push("Content-Type: text/plain; charset=UTF-8");
    headers.push("Content-Transfer-Encoding: quoted-printable");
    body = encodeQuotedPrintable(msg.text ?? "");
  }

  const raw = `${headers.join("\r\n")}\r\n\r\n${body}\r\n`;
  return {
    envelopeFrom: from.email,
    envelopeTo: to.email,
    messageId,
    raw,
    byteLength: encoder.encode(raw).length,
  };
}
