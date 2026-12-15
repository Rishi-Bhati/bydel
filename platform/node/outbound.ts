// Node/Docker runtime outbound vetting (design 17.6, security audit 3 #3).
//
// The Worker runtime relies on Cloudflare's network sandbox to block loopback, private,
// link-local and metadata addresses. A self-hosted Node/Docker instance has no such
// sandbox, so this module resolves every operator-entered outbound host once, rejects
// non-public results (including single-label Docker/Kubernetes service names), and then
// connects to the vetted IP address. Passing the IP to `net`/`tls`/`http` means DNS is
// never consulted a second time, so rebinding between the check and the connection is
// impossible. SNI and the `Host` header keep the original name.
//
// Self-hosters whose SMTP relay or Unsent instance lives on a private network can opt in
// with BYDEL_ALLOW_PRIVATE_HOSTS (comma-separated hostnames). Even then the host is still
// resolved and pinned; only the private-address rejection is turned off.

import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import {
  isNonCanonicalIpv4,
  isPrivateAddress,
  type OutboundHostGuard,
  parseCanonicalIpv4,
  setOutboundFetchHook,
  setOutboundHostGuard,
} from "../../src/adapters/net";

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const DEFAULT_OUTBOUND_TIMEOUT_MS = 30_000; // 30 s

export class OutboundBlockedError extends Error {
  readonly code: "blocked_host" | "invalid_host";
  constructor(message: string, code: "blocked_host" | "invalid_host" = "blocked_host") {
    super(message);
    this.name = "OutboundBlockedError";
    this.code = code;
  }
}

export type DnsLookup = (host: string) => Promise<Array<{ address: string; family: number }>>;

export interface OutboundPolicy {
  /** Hostnames explicitly allowed to resolve to private/loopback addresses (operator opt-in). */
  allowPrivateHosts?: ReadonlySet<string>;
  /** Injectable resolver, used by tests. Defaults to `dns.promises.lookup`. */
  lookup?: DnsLookup;
  /** Maximum buffered response body bytes before aborting. Defaults to 10 MiB. */
  maxResponseBytes?: number;
  /** Default socket idle timeout in ms when no AbortSignal is supplied. Defaults to 30 s. */
  timeoutMs?: number;
}

export interface VettedAddress {
  address: string;
  family: number;
}

function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

/** True for a strictly canonical IPv4 dotted quad or a valid colon-containing IPv6 literal. */
export function isIpLiteral(host: string): boolean {
  const clean = normalizeHost(host);
  return parseCanonicalIpv4(clean) !== null || (clean.includes(":") && !isNonCanonicalIpv4(clean));
}

export function parseAllowPrivateHosts(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const host = normalizeHost(part);
    if (host) out.add(host);
  }
  return out;
}

export function isPrivateHostAllowed(host: string, policy: OutboundPolicy): boolean {
  return policy.allowPrivateHosts?.has(normalizeHost(host)) ?? false;
}

const defaultLookup: DnsLookup = (host) => dnsLookup(host, { all: true, verbatim: true });

/**
 * Resolve a host and reject anything that is not public, returning the pinned address.
 * Returns `null` only when no lookup is needed (there is no such case today, but the
 * nullable shape keeps callers explicit).
 */
export async function resolveVettedAddress(
  hostRaw: string,
  policy: OutboundPolicy = {},
): Promise<VettedAddress | null> {
  const host = normalizeHost(hostRaw);
  if (!host) throw new OutboundBlockedError("Outbound host is empty.", "invalid_host");
  if (isNonCanonicalIpv4(host)) {
    throw new OutboundBlockedError(
      "Outbound host must be a valid hostname or canonical IP address.",
      "invalid_host",
    );
  }
  const allowPrivate = isPrivateHostAllowed(host, policy);

  if (!allowPrivate) {
    if (isPrivateAddress(host)) {
      throw new OutboundBlockedError("Outbound host points to a private, loopback or metadata address.");
    }
    if (!host.includes(".") && !isIpLiteral(host)) {
      throw new OutboundBlockedError("Outbound host must be a public fully qualified hostname.");
    }
    if (isIpLiteral(host)) {
      return { address: host, family: host.includes(":") ? 6 : 4 };
    }
  }

  if (isIpLiteral(host)) {
    return { address: host, family: host.includes(":") ? 6 : 4 };
  }

  let rows: Array<{ address: string; family: number }>;
  try {
    rows = await (policy.lookup ?? defaultLookup)(host);
  } catch {
    throw new OutboundBlockedError("Outbound host could not be resolved.");
  }
  if (!rows || rows.length === 0) {
    throw new OutboundBlockedError("Outbound host did not resolve to any address.");
  }
  if (!allowPrivate) {
    for (const row of rows) {
      if (isPrivateAddress(row.address)) {
        throw new OutboundBlockedError("Outbound host resolves to a private, loopback or metadata address.");
      }
    }
  }
  const first = rows[0]!;
  return { address: normalizeHost(first.address), family: first.family };
}

/**
 * Synchronous hostname guard installed for adapter validation (`checkOutboundUrl`,
 * `validateSmtpConfig`) in the Node runtime. DNS results are checked when connecting.
 */
export function createNodeOutboundHostGuard(policy: OutboundPolicy = {}): OutboundHostGuard {
  const guard: OutboundHostGuard = (hostname, opts = {}) => {
    const host = normalizeHost(hostname);
    if (!host) return "Host is empty.";
    if (isNonCanonicalIpv4(host)) {
      return "Host must be a valid hostname or canonical IP address.";
    }
    if (opts.allowPrivate || isPrivateHostAllowed(host, policy)) return null;
    if (isPrivateAddress(host)) {
      return "The host points to a private, loopback or metadata address.";
    }
    if (!host.includes(".") && !isIpLiteral(host)) {
      return "Host must be a public fully qualified hostname (single-label internal names are blocked in this runtime).";
    }
    return null;
  };
  // Lets config validation accept a host the operator listed in BYDEL_ALLOW_PRIVATE_HOSTS
  // (round-4 R4-M3); every host not listed keeps the private-address rule.
  guard.isAllowListed = (hostname) => {
    const host = normalizeHost(hostname);
    return host !== "" && isPrivateHostAllowed(host, policy);
  };
  return guard;
}

function toRequestHeaders(res: http.IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

interface SerializedBody {
  bytes: Buffer;
  /** The content type native fetch would add for this body (multipart boundary, form encoding, Blob type). */
  contentType: string | null;
}

/**
 * Serialize any `BodyInit` exactly the way native `fetch` would (round-4 R4-M1): FormData
 * becomes multipart with a fresh boundary, URLSearchParams form-encoded, strings UTF-8, and
 * Blob, ArrayBuffer, typed arrays, DataView and ReadableStream their bytes. The body is read
 * once, so a 307/308 redirect can replay it.
 */
export async function serializeRequestBody(body: BodyInit | null | undefined): Promise<SerializedBody | null> {
  if (body === undefined || body === null) return null;
  const carrier = new Request("http://body.invalid/", {
    method: "POST",
    body,
    // Required by undici when the body is a stream; ignored otherwise.
    duplex: "half",
  } as RequestInit);
  return {
    bytes: Buffer.from(await carrier.arrayBuffer()),
    contentType: carrier.headers.get("content-type"),
  };
}

interface OnceOptions {
  method: string;
  headers: Headers;
  body: Buffer | null;
  signal?: AbortSignal | null;
  policy: OutboundPolicy;
}

async function fetchOnce(url: URL, opts: OnceOptions): Promise<Response> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new OutboundBlockedError("Only http: and https: outbound URLs are allowed.");
  }
  if (opts.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");

  const vetted = await resolveVettedAddress(url.hostname, opts.policy);
  const hostname = normalizeHost(url.hostname);
  const isHttps = url.protocol === "https:";
  const headers = new Headers(opts.headers);
  if (!headers.has("host")) headers.set("host", url.host);
  const payload = opts.body;
  if (payload) headers.set("content-length", String(payload.byteLength));
  else headers.delete("content-length");

  const requestOptions: https.RequestOptions = {
    method: opts.method,
    host: vetted?.address ?? hostname,
    port: url.port ? Number(url.port) : isHttps ? 443 : 80,
    path: `${url.pathname}${url.search}`,
    headers: Object.fromEntries(headers.entries()),
    // Keep SNI tied to the operator-entered name, never the pinned IP.
    servername: isHttps && !isIpLiteral(hostname) ? hostname : undefined,
    agent: false,
  };

  const maxResponseBytes = opts.policy.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const timeoutMs = opts.policy.timeoutMs ?? DEFAULT_OUTBOUND_TIMEOUT_MS;

  return await new Promise<Response>((resolve, reject) => {
    const transport = isHttps ? https : http;
    let settled = false;
    let onAbort: (() => void) | null = null;
    const cleanup = () => {
      if (opts.signal && onAbort) {
        opts.signal.removeEventListener("abort", onAbort);
        onAbort = null;
      }
    };
    const finishResolve = (response: Response) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(response);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const req = transport.request(requestOptions, (res) => {
      const contentLengthHeader = res.headers["content-length"];
      const declaredLength =
        typeof contentLengthHeader === "string" ? Number.parseInt(contentLengthHeader, 10) : Number.NaN;
      if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
        const err = new Error(`Outbound response body exceeded limit of ${maxResponseBytes} bytes.`);
        req.destroy(err);
        finishReject(err);
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      res.on("data", (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.byteLength;
        if (totalBytes > maxResponseBytes) {
          const err = new Error(`Outbound response body exceeded limit of ${maxResponseBytes} bytes.`);
          req.destroy(err);
          finishReject(err);
          return;
        }
        chunks.push(buf);
      });
      res.on("error", finishReject);
      res.on("end", () => {
        const status = res.statusCode ?? 0;
        const bodyAllowed = status !== 204 && status !== 205 && status !== 304;
        finishResolve(
          new Response(bodyAllowed ? Buffer.concat(chunks) : null, {
            status,
            statusText: res.statusMessage,
            headers: toRequestHeaders(res),
          }),
        );
      });
    });
    req.on("error", finishReject);
    if (opts.signal) {
      onAbort = () => {
        const err = new DOMException("The operation was aborted.", "AbortError");
        req.destroy(err);
        finishReject(err);
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });
    } else if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        const err = new Error(`Outbound request timed out after ${timeoutMs} ms.`);
        req.destroy(err);
        finishReject(err);
      });
    }
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * Headers safe to carry to another origin on a followed redirect. Everything else is dropped:
 * `Authorization`, `Cookie` and `Proxy-Authorization` (round-4 R4-I1), but also provider
 * credential headers such as `X-Postmark-Server-Token`, and any caller-supplied `Host`.
 */
const CROSS_ORIGIN_SAFE_HEADERS = new Set([
  "accept",
  "accept-language",
  "content-language",
  "content-type",
  "content-length",
  "user-agent",
]);

function stripCrossOriginHeaders(headers: Headers): void {
  for (const name of [...headers.keys()]) {
    if (!CROSS_ORIGIN_SAFE_HEADERS.has(name.toLowerCase())) headers.delete(name);
  }
}

/**
 * A `fetch` for the Node runtime that resolves and pins every request (including every
 * redirect hop) to a vetted public IP address. Each hop is vetted again before connecting,
 * and credentials never follow a redirect to another origin.
 */
export function createPinnedFetch(policy: OutboundPolicy = {}): typeof fetch {
  const pinnedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = typeof Request !== "undefined" && input instanceof Request ? input : null;
    let url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.toString() : request!.url,
    );
    let method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers ?? request?.headers);
    let body: Buffer | null = null;
    if (init?.body !== undefined && init.body !== null && (method === "GET" || method === "HEAD")) {
      throw new TypeError("Request with GET/HEAD method cannot have body.");
    }
    if (init?.body !== undefined && init.body !== null) {
      const serialized = await serializeRequestBody(init.body);
      if (serialized) {
        body = serialized.bytes;
        // Like native fetch: the body's own type applies unless the caller set one.
        if (serialized.contentType && !headers.has("content-type")) {
          headers.set("content-type", serialized.contentType);
        }
      }
    } else if (request && request.body !== null && method !== "GET" && method !== "HEAD") {
      // A Request already carries its content type (including any multipart boundary) in its headers.
      body = Buffer.from(await request.arrayBuffer());
    }
    const redirectMode = init?.redirect ?? request?.redirect ?? "follow";
    const signal = init?.signal ?? request?.signal ?? undefined;

    for (let hop = 0; ; hop++) {
      const response = await fetchOnce(url, { method, headers, body, signal, policy });
      if (!REDIRECT_STATUSES.has(response.status)) return response;
      const location = response.headers.get("location");
      if (!location) return response;
      if (redirectMode === "manual") return response;
      if (redirectMode === "error") {
        throw new OutboundBlockedError("Outbound request redirected while redirects are disabled.");
      }
      if (hop >= MAX_REDIRECTS) {
        throw new OutboundBlockedError("Outbound request exceeded the redirect limit.");
      }
      const next = new URL(location, url);
      if (next.origin !== url.origin) stripCrossOriginHeaders(headers);
      if (
        (response.status === 303 && method !== "GET" && method !== "HEAD") ||
        ((response.status === 301 || response.status === 302) && method === "POST")
      ) {
        method = "GET";
        body = null;
        headers.delete("content-length");
        headers.delete("content-type");
      }
      url = next;
    }
  };
  return pinnedFetch as typeof fetch;
}

/** Install the Node runtime hooks. `BYDEL_ALLOW_PRIVATE_HOSTS` is parsed once at startup. */
export function installNodeOutboundHooks(processEnv: Record<string, string | undefined>): OutboundPolicy {
  const policy: OutboundPolicy = {
    allowPrivateHosts: parseAllowPrivateHosts(processEnv.BYDEL_ALLOW_PRIVATE_HOSTS),
  };
  setOutboundHostGuard(createNodeOutboundHostGuard(policy));
  setOutboundFetchHook(createPinnedFetch(policy));
  return policy;
}
