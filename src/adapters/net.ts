// Shared helpers for adapters: outbound URL safety (7.1), small fetch helpers.

/** Hostnames that must never be reached from operator-entered settings. */
const BLOCKED_HOSTNAMES = new Set(["localhost", "metadata.google.internal", "metadata", "instance-data"]);

function ipv4Parts(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p >= 0 && p <= 255) ? (parts as [number, number, number, number]) : null;
}

function isPrivateIpv4(a: number, b: number): boolean {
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

/** Parse an IPv6 literal (with optional `::` compression and embedded IPv4) into 8 16-bit hextets. */
function parseIpv6Hextets(raw: string): number[] | null {
  const host = raw.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host.includes(":")) return null;
  // Strip optional zone id (e.g. %eth0)
  const clean = host.split("%")[0] ?? "";
  const doubleColonParts = clean.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (allowIpv4Tail && i === tokens.length - 1 && tok.includes(".")) {
        const v4 = ipv4Parts(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const parts = parseSide(doubleColonParts[0]!, true);
    return parts && parts.length === 8 ? parts : null;
  }

  const left = parseSide(doubleColonParts[0]!, false);
  const right = parseSide(doubleColonParts[1]!, true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/** True for loopback, private, link-local, CGNAT, unspecified and metadata addresses. */
export function isPrivateAddress(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    return true;
  }
  const v4 = ipv4Parts(host);
  if (v4) {
    return isPrivateIpv4(v4[0], v4[1]);
  }
  if (host.includes(":") && !host.includes("://") && !host.includes("/")) {
    const h = parseIpv6Hextets(host);
    if (!h) {
      // Unparseable colon literal: fail closed for safety.
      return true;
    }
    const allZeroPrefix5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
    // ::/128 (unspecified) and ::1/128 (loopback)
    if (allZeroPrefix5 && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;
    // ::ffff:0:0/96 (IPv4-mapped IPv6) and ::/96 (IPv4-compatible IPv6)
    if (allZeroPrefix5 && (h[5] === 0xffff || h[5] === 0)) {
      const a = (h[6]! >> 8) & 0xff;
      const b = h[6]! & 0xff;
      return isPrivateIpv4(a, b);
    }
    // 64:ff9b::/96 (NAT64 well-known prefix)
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      const a = (h[6]! >> 8) & 0xff;
      const b = h[6]! & 0xff;
      return isPrivateIpv4(a, b);
    }
    // 100::/64 (discard-only)
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
    // fc00::/7 (unique local)
    if ((h[0]! & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local)
    if ((h[0]! & 0xffc0) === 0xfe80) return true;
    // ff00::/8 (multicast)
    if ((h[0]! & 0xff00) === 0xff00) return true;
    return false;
  }
  // Canonicalize non-standard IPv4 forms (decimal 2130706433, octal 0177.0.0.1, hex 0x7f000001, short 127.1)
  try {
    const canonical = new URL(`http://${host}/`).hostname.toLowerCase();
    const canonV4 = ipv4Parts(canonical);
    if (canonV4) return isPrivateIpv4(canonV4[0], canonV4[1]);
  } catch {
    // Non-URL hostname handled by caller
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
  const hostErr = checkOutboundHost(url.hostname, { allowPrivate: opts.allowPrivate });
  if (hostErr) return hostErr;
  return null;
}

/**
 * Narrow runtime hook used by the Node/Docker runtime to add DNS-resolution and
 * single-label hostname rules. The Worker runtime leaves the hook unset so its
 * behaviour is unchanged.
 */
export type OutboundHostPolicy = { allowPrivate?: boolean };
type OutboundHostGuard = (hostname: string, policy: OutboundHostPolicy) => string | null;

let outboundHostGuard: OutboundHostGuard | null = null;

export function setOutboundHostGuard(guard: OutboundHostGuard | null): void {
  outboundHostGuard = guard;
}

export function checkOutboundHost(hostname: string, policy: OutboundHostPolicy = {}): string | null {
  return outboundHostGuard ? outboundHostGuard(hostname, policy) : null;
}

type OutboundFetchHook = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

let outboundFetchHook: OutboundFetchHook | null = null;

/** Narrow runtime hook for the Node/Docker runtime's DNS-pinning fetch. Unset on Workers. */
export function setOutboundFetchHook(hook: OutboundFetchHook | null): void {
  outboundFetchHook = hook;
}

/** The fetch to use for a connection: the injected one (tests), the runtime hook, or the global one. */
export function fetchFor(conn: { fetch?: typeof fetch }): typeof fetch {
  return conn.fetch ?? outboundFetchHook ?? ((input, init) => fetch(input, init));
}

/** Classify an HTTP status for SendResult.retryable. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

const SINGLE_RECIPIENT_LOCAL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i;
const SINGLE_RECIPIENT_DOMAIN_RE = /^[a-z0-9.-]+$/i;

function isValidSingleBareEmail(addr: string): boolean {
  // eslint-disable-next-line no-control-regex
  if (!addr || addr.length > 254 || /[\u0000-\u001f\u007f,;\s<>()[\]\\:"]/.test(addr)) {
    return false;
  }
  const parts = addr.split("@");
  if (parts.length !== 2) return false;
  const [local, domain] = parts as [string, string];
  if (
    !local ||
    !domain ||
    local.length > 64 ||
    !SINGLE_RECIPIENT_LOCAL_RE.test(local) ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..")
  ) {
    return false;
  }
  if (
    !domain.includes(".") ||
    !SINGLE_RECIPIENT_DOMAIN_RE.test(domain) ||
    domain.startsWith(".") ||
    domain.endsWith(".") ||
    domain.includes("..")
  ) {
    return false;
  }
  const tld = domain.split(".").pop() ?? "";
  return tld.length >= 2;
}

/**
 * Defense-in-depth guard for every adapter map: enforce a single recipient address
 * (bare RFC 5322 dot-atom email or single `Name <addr>`) and refuse comma/semicolon lists.
 */
export function assertSingleRecipientAddress(raw: string): string {
  const value = String(raw ?? "").trim();
  // eslint-disable-next-line no-control-regex
  if (!value || /[\u0000-\u001f\u007f,;]/.test(value)) {
    throw new Error("Recipient must be a single valid email address.");
  }
  const angleMatch = /^[^<>,;\r\n"]*<([^<>,;\r\n\s]+)>$/.exec(value);
  const bare = angleMatch ? angleMatch[1]! : value;
  if (!isValidSingleBareEmail(bare)) {
    throw new Error("Recipient must be a single valid email address.");
  }
  return value;
}
