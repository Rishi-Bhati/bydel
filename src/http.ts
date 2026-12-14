import {
  ADMIN_CSP,
  EMAIL_PREVIEW_CSP,
  withAdminSecurityHeaders,
  withEmailPreviewHeaders,
} from "./security-headers";

export type Json = Record<string, unknown>;

// Admin, setup, and email-preview headers live in ./security-headers.ts so that the same
// constants can generate public/_headers (see scripts/build-headers.mjs). Re-exported here
// because most call sites import them from "../http".
export { ADMIN_CSP, EMAIL_PREVIEW_CSP, withAdminSecurityHeaders, withEmailPreviewHeaders };

/** Strict CSP for hosted public pages (/subscribe, /manage, /unsubscribe); allows Turnstile widget. */
export const PUBLIC_PAGE_CSP =
  "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' https: data:; frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

/** Minimal CSP for JSON API responses. */
export const API_CSP = "default-src 'none'; frame-ancestors 'none'";

const BASE_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  "content-security-policy": API_CSP,
};

/** Security headers for CSV export downloads (never cached, never sniffed, never framed). */
export const CSV_SECURITY_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  "content-security-policy": API_CSP,
};

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...BASE_HEADERS, ...headers } });
}

export function ok(body: Json = {}, status = 200): Response {
  return json({ ok: true, ...body }, status);
}

export function fail(code: string, status = 400, extra: Json = {}): Response {
  return json({ ok: false, error: code, ...extra }, status);
}

/**
 * Format a CSV cell safely: neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`)
 * with a leading single quote and quotes cells containing commas, quotes, CR, or LF.
 */
export function csvCell(value: unknown): string {
  const raw = value === null || value === undefined ? "" : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function html(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "x-frame-options": "DENY",
      "content-security-policy": PUBLIC_PAGE_CSP,
      ...headers,
    },
  });
}

export function redirect(location: string, status = 303): Response {
  return new Response(null, {
    status,
    headers: {
      location,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
    },
  });
}

/** Default cap for admin, setup and API JSON/form bodies (256 KiB). */
export const JSON_BODY_MAX_BYTES = 256 * 1024;
/** Cap for credential-bearing bodies: login, password, TOTP, CLI auth and setup tokens. */
export const JSON_BODY_SMALL_MAX_BYTES = 64 * 1024;
/**
 * Cap for single-document content writes: campaigns, templates, layouts, previews, re-confirm
 * campaigns, campaign drafts and the send API (bodies are <= 100,000 characters, LIMITS.body,
 * which can be ~400 KB as UTF-8 plus JSON escaping).
 */
export const JSON_BODY_CONTENT_MAX_BYTES = 1024 * 1024;
/**
 * Cap for bulk writes only: configuration import bundles (every project's templates and layouts)
 * and sequences (up to 50 steps of LIMITS.body each). Kept below the Node transport ceiling.
 */
export const JSON_BODY_LARGE_MAX_BYTES = 8 * 1024 * 1024;

export class PayloadTooLargeError extends Error {
  constructor() {
    super("payload_too_large");
    this.name = "PayloadTooLargeError";
  }
}

export function isPayloadTooLargeError(error: unknown): boolean {
  return (
    error instanceof PayloadTooLargeError ||
    (error instanceof Error && error.name === "PayloadTooLargeError")
  );
}

/** 413 used by every bounded body reader (public API, webhooks, admin JSON). */
export function payloadTooLarge(): Response {
  return fail("payload_too_large", 413);
}

async function readBoundedRequestBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const lenHeader = request.headers.get("content-length");
  if (lenHeader !== null) {
    const parsedLen = Number.parseInt(lenHeader.trim(), 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) throw new PayloadTooLargeError();
  }
  const stream = request.body;
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new PayloadTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Read a JSON or form body with a byte cap before parsing (F3, security audit 4).
 * Throws `PayloadTooLargeError` so every caller's router can answer 413 before any
 * expensive validation or parsing runs. Defaults to 256 KiB; credential and config
 * import routes pass their own constants.
 */
export async function readJson(
  request: Request,
  maxBytes = JSON_BODY_MAX_BYTES,
): Promise<Json | null> {
  const type = request.headers.get("content-type") ?? "";
  const lowerType = type.toLowerCase();
  let raw: Uint8Array;
  try {
    raw = await readBoundedRequestBytes(request, maxBytes);
  } catch (error) {
    if (isPayloadTooLargeError(error)) throw error;
    return null;
  }
  try {
    if (lowerType.includes("application/json")) {
      const text = new TextDecoder().decode(raw);
      const value = JSON.parse(text);
      return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
    }
    // HTML forms post urlencoded (or multipart) bodies to the confirm/unsubscribe pages. Any other
    // content type (text/plain included) fails to parse and yields null, exactly as before the cap:
    // a JSON body is only ever read from an explicit application/json request.
    const form = await new Response(raw, { headers: { "content-type": type } }).formData();
    const out: Json = {};
    for (const [k, v] of form.entries()) if (typeof v === "string") out[k] = v;
    return out;
  } catch {
    return null;
  }
}

export function str(value: unknown, max = 500): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export function int(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
}

export function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Browsers cannot set this on cross-origin forms, so it blocks CSRF without CORS. */
export const ADMIN_HEADER = "x-bydel-admin";

export function methodNotAllowed(allow: string[]): Response {
  return json(
    { ok: false, error: "method_not_allowed" },
    405,
    { allow: allow.join(", ") },
  );
}

/**
 * Validate and normalize a bare DNS hostname for custom project hosts.
 * Rejects schemes, ports, paths, queries, fragments, userinfo, brackets,
 * whitespace, trailing dots, single-label hosts, and numeric/IP literals.
 */
export function normalizeBareHostname(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const host = raw.trim().toLowerCase();
  if (!host || host.length > 253) return null;
  if (/[\s/:?#@\\[\]]/.test(host)) return null;
  if (host.startsWith(".") || host.endsWith(".")) return null;
  const labels = host.split(".");
  if (labels.length < 2) return null;
  const labelRe = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  for (const label of labels) {
    if (!labelRe.test(label)) return null;
  }
  // Reject IPv4 literals and all-numeric TLDs (RFC 1123 / RFC 3696)
  if (/^\d+$/.test(labels[labels.length - 1]!)) return null;
  return host;
}

/**
 * Shared http(s) URL validator for operator-supplied URLs (`brand.site_url`,
 * `brand.logo_url`, `brand.privacy_url`, campaign draft `source_url`, etc.).
 * Rejects non-http(s) schemes (`javascript:`, `data:`, `ftp:`, etc.), missing
 * hostnames, embedded credentials, and ASCII control characters.
 */
export function isHttpUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const value = raw.trim();
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (!parsed.hostname) return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

const UNRESERVED_BYTE_RE = /^[A-Za-z0-9\-._~]$/;

export type CanonicalPathResult =
  | { ok: true; canonical: string; isCanonical: boolean }
  | { ok: false; status: 400 };

/**
 * Canonicalize an HTTP request pathname once before any routing or static-asset lookup:
 * - rejects malformed percent-encoding, null bytes, backslashes, and encoded slashes (`%2f`/`%5c`)
 * - decodes RFC 3986 unreserved percent-escapes (`A-Z a-z 0-9 - . _ ~`)
 * - collapses repeated slashes (`//`)
 * - resolves dot segments (`.` and `..`)
 *
 * `isCanonical` is true only when `rawPathname` was already in canonical form (no unreserved
 * percent-escapes, no repeated slashes, and no dot segments).
 */
export function canonicalizePathname(rawPathname: string): CanonicalPathResult {
  if (!rawPathname || !rawPathname.startsWith("/")) {
    return { ok: false, status: 400 };
  }
  if (rawPathname.includes("\0") || rawPathname.includes("\\")) {
    return { ok: false, status: 400 };
  }

  let decodedUnreserved = "";
  let hadUnreservedEscape = false;
  for (let i = 0; i < rawPathname.length; i++) {
    const ch = rawPathname[i]!;
    if (ch === "%") {
      if (i + 2 >= rawPathname.length) return { ok: false, status: 400 };
      const hex = rawPathname.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return { ok: false, status: 400 };
      const byte = Number.parseInt(hex, 16);
      // Reject encoded null, slash, or backslash in pathnames.
      if (byte === 0x00 || byte === 0x2f || byte === 0x5c) {
        return { ok: false, status: 400 };
      }
      const char = String.fromCharCode(byte);
      if (UNRESERVED_BYTE_RE.test(char)) {
        decodedUnreserved += char;
        hadUnreservedEscape = true;
      } else {
        decodedUnreserved += `%${hex}`;
      }
      i += 2;
    } else {
      decodedUnreserved += ch;
    }
  }

  // Ensure any remaining percent-escapes form valid UTF-8.
  try {
    const fullDecoded = decodeURIComponent(decodedUnreserved);
    if (fullDecoded.includes("\0") || fullDecoded.includes("\\")) {
      return { ok: false, status: 400 };
    }
  } catch {
    return { ok: false, status: 400 };
  }

  const hadRepeatedSlash = decodedUnreserved.includes("//");
  const collapsed = decodedUnreserved.replace(/\/+/g, "/");

  const rawSegments = collapsed.split("/");
  const resolved: string[] = [];
  let hadDotSegment = false;
  for (let i = 1; i < rawSegments.length; i++) {
    const seg = rawSegments[i]!;
    if (seg === ".") {
      hadDotSegment = true;
      continue;
    }
    if (seg === "..") {
      hadDotSegment = true;
      if (resolved.length > 0) {
        // Pop the trailing empty segment if present before popping the real segment.
        if (resolved[resolved.length - 1] === "") resolved.pop();
        if (resolved.length > 0) resolved.pop();
      }
      continue;
    }
    resolved.push(seg);
  }

  const hadTrailingSlash =
    collapsed.endsWith("/") || collapsed.endsWith("/.") || collapsed.endsWith("/..");
  const nonEmpty = resolved.filter((s) => s.length > 0);
  const canonical =
    nonEmpty.length === 0
      ? "/"
      : `/${nonEmpty.join("/")}${hadTrailingSlash ? "/" : ""}`;

  const isCanonical = !hadUnreservedEscape && !hadRepeatedSlash && !hadDotSegment;
  return { ok: true, canonical, isCanonical };
}

/**
 * Build a 400/404 response for malformed or non-canonical paths while preserving
 * the strictest security headers matching either the canonical or raw path prefix.
 */
export function nonCanonicalPathResponse(
  rawPathname: string,
  canon: CanonicalPathResult,
): Response {
  const status = canon.ok ? 404 : canon.status;
  const body = status === 400 ? "Bad Request" : "Not Found";
  const base = new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex, nofollow",
    },
  });

  const candidates: string[] = [];
  if (canon.ok) {
    candidates.push(canon.canonical.replace(/\/+$/, "") || "/");
  }
  const rawCollapsed = rawPathname.replace(/\/+/g, "/").replace(/\/+$/, "") || "/";
  candidates.push(rawCollapsed);

  for (const p of candidates) {
    if (p === "/admin/preview-frame" || p === "/admin/preview-frame.html") {
      return withEmailPreviewHeaders(base);
    }
  }
  for (const p of candidates) {
    if (p === "/admin" || p.startsWith("/admin/") || p === "/setup" || p.startsWith("/setup/")) {
      return withAdminSecurityHeaders(base);
    }
  }
  return base;
}
