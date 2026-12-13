// Shared helpers for adapters: outbound URL safety (7.1), small fetch helpers.

/** Hostnames that must never be reached from operator-entered settings. */
const BLOCKED_HOSTNAMES = new Set(["localhost", "metadata.google.internal", "metadata", "instance-data"]);

function ipv4Parts(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p >= 0 && p <= 255) ? parts : null;
}

/** True for loopback, private, link-local, CGNAT, unspecified and metadata addresses. */
export function isPrivateAddress(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    return true;
  }
  const v4 = ipv4Parts(host);
  if (v4) {
    const [a, b] = v4 as [number, number, number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (host.includes(":")) {
    if (host === "::" || host === "::1") return true;
    if (host.startsWith("fc") || host.startsWith("fd")) return true; // fc00::/7
    if (/^fe[89ab]/.test(host)) return true; // fe80::/10
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
    if (mapped) return isPrivateAddress(mapped[1]!);
  }
  return false;
}

/**
 * Check an operator-entered URL before any request is made with it.
 * Returns an error message, or null when the URL is acceptable.
 * `allowHttp` is for local development only (the instance's own ENVIRONMENT decides).
 */
export function checkOutboundUrl(raw: string, opts: { allowHttp?: boolean; allowPrivate?: boolean } = {}): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "Not a valid URL.";
  }
  if (url.protocol !== "https:" && !(opts.allowHttp && url.protocol === "http:")) {
    return "The URL must start with https://.";
  }
  if (url.username || url.password) return "The URL must not contain a user name or password.";
  if (!opts.allowPrivate && isPrivateAddress(url.hostname)) {
    return "The URL points to a private, loopback or metadata address.";
  }
  return null;
}

/** The fetch to use for a connection: the injected one (tests) or the global one. */
export function fetchFor(conn: { fetch?: typeof fetch }): typeof fetch {
  return conn.fetch ?? ((input, init) => fetch(input, init));
}

/** Classify an HTTP status for SendResult.retryable. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}
