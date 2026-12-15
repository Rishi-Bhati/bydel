// Security header constants and appliers for the admin SPA, the first-run setup page,
// the sandboxed email preview frame and the static /docs site.
//
// This module is the single source of truth for those headers: `scripts/build-headers.mjs`
// imports it to generate `public/_headers`, which protects static /admin/* assets when the
// Worker is not routed first (design/14-self-hosting.md 14.3, 17.6). Keep it dependency-free
// so the generator can bundle and evaluate it without Worker globals.

/** Strict CSP for admin SPA and /setup (no inline scripts or styles; never framed). */
export const ADMIN_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

/** Sandboxed CSP for /admin/preview-frame.html: scripts blocked, inline email styles allowed, same-origin framing only. */
export const EMAIL_PREVIEW_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'self' https: data:; font-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

/**
 * CSP for the instance home page (`/`, design/14-self-hosting.md 14.8): a static page with one
 * same-origin stylesheet. Stricter than ADMIN_CSP: no scripts, no fetches, no forms at all.
 */
export const HOME_CSP =
  "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Headers attached to every admin SPA response and to the first-run setup page and script. */
export const ADMIN_SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": ADMIN_CSP,
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex, nofollow",
  "cache-control": "no-store",
};

/** Headers attached to the instance home page: the admin headers with the stricter HOME_CSP. */
export const HOME_SECURITY_HEADERS: Record<string, string> = {
  ...ADMIN_SECURITY_HEADERS,
  "content-security-policy": HOME_CSP,
};

/**
 * Headers attached to `/admin/preview-frame` (the sandboxed email preview).
 *
 * Deliberately stricter than the admin headers where it matters (no scripts, no default-src,
 * same-origin framing only) and never weaker: same-origin framing is required for the preview
 * iframe, and `no-referrer` is stricter than the admin referrer policy.
 */
export const EMAIL_PREVIEW_SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": EMAIL_PREVIEW_CSP,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "SAMEORIGIN",
  "x-robots-tag": "noindex, nofollow",
  "cache-control": "no-store",
};

/**
 * Strict CSP for the static /docs site (design 14.8): its own scripts, styles, fonts and images only,
 * no connections, no forms, never framed. The pages are generated from guide/ by scripts/build-docs.mjs
 * and contain no inline scripts or styles.
 */
export const DOCS_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * Headers for every /docs response, from the static assets layer (public/_headers) or the Worker.
 *
 * The docs are public and identical on every deployment, so they may be cached (revalidated on each
 * load so an upgrade shows at once). `no-referrer` keeps the instance's address out of requests to
 * GitHub when a reader follows a link, and `noindex` keeps search engines from indexing thousands of
 * copies of the same guide (the canonical copy is the repository).
 */
export const DOCS_SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": DOCS_CSP,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex, nofollow",
  "cache-control": "public, max-age=0, must-revalidate",
};

function withSecurityHeaders(response: Response, headers: Record<string, string>): Response {
  const merged = new Headers(response.headers);
  for (const [name, value] of Object.entries(headers)) merged.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: merged,
  });
}

/** Attach strict admin security headers (CSP, nosniff, referrer-policy, frame denial) to a response. */
export function withAdminSecurityHeaders(response: Response): Response {
  return withSecurityHeaders(response, ADMIN_SECURITY_HEADERS);
}

/** Attach sandboxed email preview headers (no scripts, inline styles allowed, same-origin framing only). */
export function withEmailPreviewHeaders(response: Response): Response {
  return withSecurityHeaders(response, EMAIL_PREVIEW_SECURITY_HEADERS);
}

/** Attach the /docs headers (strict CSP, no referrer, never framed, revalidated caching). */
export function withDocsSecurityHeaders(response: Response): Response {
  return withSecurityHeaders(response, DOCS_SECURITY_HEADERS);
}
