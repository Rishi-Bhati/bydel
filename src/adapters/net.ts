// Shared helpers for adapters: outbound URL safety (7.1), small fetch helpers.

/**
 * Hostnames that must never be reached from operator-entered settings. Suffixes cover the
 * IANA special-use names for local networks (RFC 6761 `localhost`, RFC 6762 `.local`,
 * RFC 8375 `home.arpa`) and the private-use `.internal` TLD.
 */
const BLOCKED_HOSTNAMES = new Set(["localhost", "metadata.google.internal", "metadata", "instance-data", "home.arpa"]);
const BLOCKED_HOST_SUFFIXES = [".localhost", ".internal", ".local", ".home.arpa"];

/** Strictly canonical dotted-quad IPv4 (no leading zeros, 0-255 per octet). */
export function parseCanonicalIpv4(host: string): [number, number, number, number] | null {
  const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p >= 0 && p <= 255) ? (parts as [number, number, number, number]) : null;
}

/**
 * True for every IPv4 block in the IANA IPv4 Special-Purpose Address Registry that is not
 * globally reachable (plus multicast, 224.0.0.0/4). The few special-purpose blocks the
 * registry marks globally reachable (192.31.196.0/24 AS112, 192.52.193.0/24 AMT,
 * 192.175.48.0/24 direct delegation AS112) stay allowed.
 */
function isPrivateIpv4(a: number, b: number, c: number): boolean {
  return (
    a === 0 || // 0.0.0.0/8 this network
    a === 10 || // 10.0.0.0/8 private use
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 shared address space (CGNAT)
    a === 127 || // 127.0.0.0/8 loopback
    (a === 169 && b === 254) || // 169.254.0.0/16 link local (cloud metadata)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 private use
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 IETF protocol assignments (DS-Lite, NAT64 discovery)
    (a === 192 && b === 0 && c === 2) || // 192.0.2.0/24 documentation (TEST-NET-1)
    (a === 192 && b === 88 && c === 99) || // 192.88.99.0/24 deprecated 6to4 relay anycast
    (a === 192 && b === 168) || // 192.168.0.0/16 private use
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmarking
    (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 documentation (TEST-NET-2)
    (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 documentation (TEST-NET-3)
    a >= 224 // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved, 255.255.255.255/32 limited broadcast
  );
}

/** Judge an IPv4 address carried in two IPv6 hextets (mapped, NAT64, 6to4). */
function isPrivateEmbeddedIpv4(hi: number, lo: number): boolean {
  return isPrivateIpv4((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff);
}

/** Parse an IPv6 literal (with optional `::` compression and embedded IPv4) into 8 16-bit hextets. */
export function parseIpv6Hextets(raw: string): number[] | null {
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
        const v4 = parseCanonicalIpv4(tok);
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

/**
 * IPv6 rules, checked against the IANA IPv6 Special-Purpose Address Registry (design 17.6).
 * Fail closed: only global unicast (2000::/3) is reachable, apart from the two prefixes that
 * carry an IPv4 address (IPv4-mapped ::ffff:0:0/96 and NAT64 64:ff9b::/96), which are judged
 * by that IPv4 address. Everything else outside 2000::/3 is blocked, which covers ::/128,
 * ::1/128, IPv4-compatible ::/96, SIIT ::ffff:0:0:0/96, NAT64 local-use 64:ff9b:1::/48,
 * discard-only 100::/64, dummy 100:0:0:1::/64, SRv6 5f00::/16, unique local fc00::/7,
 * link-local fe80::/10, site-local fec0::/10 and multicast ff00::/8.
 */
function isPrivateIpv6(h: number[]): boolean {
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number];
  // ::ffff:0:0/96 IPv4-mapped IPv6: judge the embedded IPv4 address.
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return isPrivateEmbeddedIpv4(h6, h7);
  }
  // 64:ff9b::/96 NAT64 well-known prefix (DNS64 answers): judge the embedded IPv4 address.
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return isPrivateEmbeddedIpv4(h6, h7);
  }
  // Outside 2000::/3 global unicast: reserved or special-purpose, never a public mail or webhook host.
  if ((h0 & 0xe000) !== 0x2000) return true;
  // 2001::/23 IETF protocol assignments: Teredo 2001::/32 (RFC 4380, tunnels to arbitrary IPv4),
  // benchmarking 2001:2::/48, ORCHID, AMT and anycast service addresses.
  if (h0 === 0x2001 && h1 < 0x0200) return true;
  // 2001:db8::/32 documentation.
  if (h0 === 0x2001 && h1 === 0x0db8) return true;
  // 2002::/16 6to4 (RFC 3056): judge the IPv4 address in hextets 1-2.
  if (h0 === 0x2002) return isPrivateEmbeddedIpv4(h1, h2);
  // 3fff::/20 documentation (RFC 9637).
  if (h0 === 0x3fff && h1 < 0x1000) return true;
  // 3ffe::/16 former 6bone test network, returned to IANA.
  if (h0 === 0x3ffe) return true;
  return false;
}

/**
 * True for non-canonical IPv4 literals: octal octets (`012.0.0.1`, `172.037.0.1`, `08.0.0.1`),
 * hexadecimal forms (`0x7f.1`, `0x7f000001`), short dotted forms (`127.1`, `192.168.1`),
 * single-integer decimal forms (`2130706433`), and IPv6 literals carrying a non-canonical
 * IPv4 tail (`::ffff:012.0.0.1`, `::ffff:127.1`).
 */
export function isNonCanonicalIpv4(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) return false;
  if (host.includes(":")) {
    return host.includes(".") && parseIpv6Hextets(host) === null;
  }
  if (parseCanonicalIpv4(host) !== null) return false;
  const parts = host.split(".");
  if (parts.length >= 1 && parts.length <= 4 && parts.every((p) => /^(?:0x[0-9a-f]+|\d+)$/i.test(p))) {
    return true;
  }
  try {
    const canonical = new URL(`http://${host}/`).hostname.toLowerCase();
    if (canonical !== host && parseCanonicalIpv4(canonical) !== null) return true;
  } catch {
    // Non-URL hostname handled by caller.
  }
  return false;
}

function extractRawUrlHost(raw: string): string | null {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(raw.trim());
  if (!m) return null;
  let authority = m[1] ?? "";
  const at = authority.lastIndexOf("@");
  if (at >= 0) authority = authority.slice(at + 1);
  if (!authority) return null;
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    return end > 0 ? authority.slice(1, end) : null;
  }
  const colon = authority.indexOf(":");
  return colon >= 0 ? authority.slice(0, colon) : authority;
}

/**
 * True for loopback, private, link-local, CGNAT, unspecified, metadata, documentation and
 * other special-purpose addresses that are not globally reachable (IANA registries), as well
 * as any non-canonical IPv4 literal (fail closed).
 */
export function isPrivateAddress(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return true;
  }
  const v4 = parseCanonicalIpv4(host);
  if (v4) {
    return isPrivateIpv4(v4[0], v4[1], v4[2]);
  }
  if (host.includes(":") && !host.includes("://") && !host.includes("/")) {
    const h = parseIpv6Hextets(host);
    if (!h) {
      // Unparseable colon literal (including non-canonical IPv4 tails like ::ffff:012.0.0.1): fail closed.
      return true;
    }
    return isPrivateIpv6(h);
  }
  if (isNonCanonicalIpv4(host)) {
    return true;
  }
  return false;
}

/**
 * Check an operator-entered URL before any request is made with it.
 * Returns an error message, or null when the URL is acceptable.
 * `allowHttp` is for local development only (the instance's own ENVIRONMENT decides).
 */
export function checkOutboundUrl(raw: string, opts: { allowHttp?: boolean; allowPrivate?: boolean } = {}): string | null {
  const rawHost = extractRawUrlHost(raw);
  if (rawHost && isNonCanonicalIpv4(rawHost)) {
    return "The URL host must be a valid hostname or canonical IP address.";
  }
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
  if (isNonCanonicalIpv4(url.hostname)) {
    return "The URL host must be a valid hostname or canonical IP address.";
  }
  if (!opts.allowPrivate && !isOutboundHostAllowListed(url.hostname) && isPrivateAddress(url.hostname)) {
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
export interface OutboundHostGuard {
  (hostname: string, policy?: OutboundHostPolicy): string | null;
  /**
   * True when the operator explicitly allowed this host to be private (Node runtime,
   * BYDEL_ALLOW_PRIVATE_HOSTS). Config validation then skips the private-address rule
   * for that one host. The Worker runtime installs no guard, so nothing is ever allowed.
   */
  isAllowListed?: (hostname: string) => boolean;
}

let outboundHostGuard: OutboundHostGuard | null = null;

export function setOutboundHostGuard(guard: OutboundHostGuard | null): void {
  outboundHostGuard = guard;
}

export function checkOutboundHost(hostname: string, policy: OutboundHostPolicy = {}): string | null {
  return outboundHostGuard ? outboundHostGuard(hostname, policy) : null;
}

/** Whether the runtime's operator opt-in allows this exact host to be private. Always false on Workers. */
export function isOutboundHostAllowListed(hostname: string): boolean {
  return outboundHostGuard?.isAllowListed?.(hostname) ?? false;
}

type OutboundFetchHook = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

let outboundFetchHook: OutboundFetchHook | null = null;

/** Narrow runtime hook for the Node/Docker runtime's DNS-pinning fetch. Unset on Workers. */
export function setOutboundFetchHook(hook: OutboundFetchHook | null): void {
  outboundFetchHook = hook;
}

/** How long a provider may take for one request, up to the end of its answer. */
export const PROVIDER_TIMEOUT_MS = 30_000;

/**
 * A fetch that gives up. A provider that takes the connection and never answers would otherwise hold up everything
 * behind this request. The body is read within the time as well, so nothing is left that can still hang. To the caller
 * a timeout is a lost reply: the provider may have taken the request.
 */
export function withTimeout(doFetch: typeof fetch, ms = PROVIDER_TIMEOUT_MS): typeof fetch {
  return async (input, init) => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`No answer within ${ms / 1000} seconds.`));
        abort.abort();
      }, ms);
    });
    const answer = (async () => {
      const res = await doFetch(input, { ...init, signal: abort.signal });
      const body = await res.arrayBuffer();
      return new Response(body.byteLength ? body : null, res);
    })();
    try {
      return await Promise.race([answer, timeout]);
    } finally {
      clearTimeout(timer!);
    }
  };
}

/** True when the runtime refused to start an outside call because the invocation limit was reached. */
export function isCallLimit(err: unknown): boolean {
  // Cloudflare throws this text before the call leaves; match loosely because it comes from a public issue, not docs.
  return /too many subrequests/i.test(err instanceof Error ? err.message : String(err));
}

/** True only when the error explicitly proves no connection was opened (refused or DNS lookup failed). */
export function isNotConnectedError(err: unknown): boolean {
  const known = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);
  const code = (err as { code?: unknown } | null)?.code;
  const causeCode = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (typeof code === "string" && known.has(code)) return true;
  if (typeof causeCode === "string" && known.has(causeCode)) return true;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b|connection refused|no such host|failed to lookup/i.test(msg);
}

/** Wrap a fetch so hitting the per-invocation outside-call limit notifies the pipeline before rethrowing. */
export function reportCallLimit(conn: { onCallLimit?: () => void }, doFetch: typeof fetch): typeof fetch {
  return async (input, init) => {
    try {
      return await doFetch(input, init);
    } catch (err) {
      if (isCallLimit(err)) conn.onCallLimit?.();
      throw err;
    }
  };
}

/** The fetch to use for a connection: the injected one (tests), the runtime hook, or the global one. */
export function fetchFor(conn: { fetch?: typeof fetch; onCallLimit?: () => void }): typeof fetch {
  return withTimeout(reportCallLimit(conn, conn.fetch ?? outboundFetchHook ?? ((input, init) => fetch(input, init))));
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
