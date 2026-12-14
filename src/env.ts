export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ENVIRONMENT?: string;

  /** All secrets are Worker secrets. See README.md for how they are generated. */
  SESSION_SECRET: string;
  MANAGE_SECRET: string;
  /** Optional 32-byte secret used to encrypt delivery connection secrets at rest (AES-256-GCM). */
  SECRETS_KEY?: string;
  /** Alias for SECRETS_KEY (design/14-self-hosting.md 14.3). */
  BYDEL_ENCRYPTION_KEY?: string;

  /** Resend is used when MAIL_MODE is "resend" and a key is present. */
  MAIL_MODE?: "resend" | "outbox";
  RESEND_API_KEY?: string;
  RESEND_WEBHOOK_SECRET?: string;

  MAIL_FROM?: string;
  MAIL_REPLY_TO?: string;
  MAIL_FOOTER_ADDRESS?: string;
  DAILY_SEND_LIMIT?: string;
  PUBLIC_SIGNUP?: string;
  /** Public origin used in links inside emails and pages. */
  SITE_ORIGIN?: string;
}

export const now = (): string => new Date().toISOString();

export const uuid = (): string => crypto.randomUUID();

/**
 * Parse and normalise a configured public origin (`public_url` or `SITE_ORIGIN`).
 * Accepts only bare `http:` / `https:` origins with no credentials (userinfo),
 * no path (empty or `/`), no query string, and no fragment. Returns `url.origin`
 * or `null` on invalid input (security audit F5).
 */
export function normalizePublicOrigin(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  return url.origin;
}

export const siteOrigin = (env: Env): string =>
  normalizePublicOrigin(env.SITE_ORIGIN) ?? "https://example.com";

/**
 * Trusted public base URL for emailed links and webhooks:
 * an explicit admin-set instance `public_url` (anything valid other than the
 * initial `https://example.com` placeholder) wins over `SITE_ORIGIN`.
 */
export function effectivePublicOrigin(env: Env, publicUrl?: string | null): string {
  const pub = normalizePublicOrigin(publicUrl);
  if (pub && pub !== "https://example.com") {
    return pub;
  }
  return siteOrigin(env);
}

/** Fail closed when a required cryptographic secret is missing, empty, or too short. */
export function requireSecret(value: string | undefined, name: string, minLength = 16): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.length < minLength) {
    throw new Error(`missing_or_weak_secret:${name}`);
  }
  return trimmed;
}
