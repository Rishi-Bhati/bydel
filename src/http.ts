export type Json = Record<string, unknown>;

/** Strict CSP for admin SPA and /setup (no inline scripts or styles; never framed). */
export const ADMIN_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

/** Sandboxed CSP for /admin/preview-frame.html: scripts blocked, inline email styles allowed, same-origin framing only. */
export const EMAIL_PREVIEW_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'self' https: data:; font-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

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

/** Attach strict admin security headers (CSP, nosniff, referrer-policy, frame denial) to an asset response. */
export function withAdminSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("content-security-policy", ADMIN_CSP);
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  headers.set("x-frame-options", "DENY");
  headers.set("x-robots-tag", "noindex, nofollow");
  headers.set("cache-control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Attach sandboxed email preview headers (no scripts, inline styles allowed, same-origin framing only). */
export function withEmailPreviewHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("content-security-policy", EMAIL_PREVIEW_CSP);
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-frame-options", "SAMEORIGIN");
  headers.set("x-robots-tag", "noindex, nofollow");
  headers.set("cache-control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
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

export async function readJson(request: Request): Promise<Json | null> {
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/json")) {
      const value = await request.json();
      return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
    }
    // HTML forms post urlencoded bodies to the confirm/unsubscribe pages.
    const form = await request.formData();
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
