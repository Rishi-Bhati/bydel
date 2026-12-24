// HTTP server + 1-minute cron scheduler wiring Bydel's Worker entrypoint (`src/index.ts`)
// onto Node's built-in `node:http`, `node:sqlite`, and `node:net`/`node:tls`.

import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import worker from "../../src/index";
import { normalizePublicOrigin, type Env } from "../../src/env";
import { canonicalizePathname, nonCanonicalPathResponse } from "../../src/http";
import { getInstance, getProjectByHost } from "../../src/data";
import { isNonCanonicalIpv4, parseIpv6Hextets } from "../../src/adapters/net";
import { setDefaultSmtpTransportFactory } from "../../src/adapters/smtp/transport";
import { createAssetsFetcher } from "./assets";
import { applyMigrations, type MigrationResult, type NodeD1Database, openSqliteDatabase } from "./d1";
import { buildNodeEnv } from "./env";
import { resolveNodeSecrets, type ResolvedNodeSecrets } from "./secrets";
import { adminPasswordState } from "../../src/auth";
import { deriveSetupCode } from "../../src/setup-code";
import { installNodeOutboundHooks } from "./outbound";
import { createNodeSmtpTransport } from "./smtp-transport";

const DEFAULT_CRON_INTERVAL_MS = 60_000;
const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB safety ceiling

export interface StartNodeServerOptions {
  host?: string;
  port?: number;
  dbPath?: string;
  migrationsDir?: string;
  publicDir?: string;
  /** Cron interval in milliseconds (default 60_000 = 1 minute; set to 0 to disable). */
  cronIntervalMs?: number;
  /** Trust incoming `X-Forwarded-Proto` / `X-Forwarded-For` headers from a reverse proxy. */
  trustProxy?: boolean;
  processEnv?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  onCronError?: (err: unknown) => void;
}

export interface RunningNodeServer {
  server: http.Server;
  host: string;
  port: number;
  origin: string;
  db: NodeD1Database;
  env: Env;
  migrations: MigrationResult;
  /** Where the instance secrets came from (values are never included). */
  secrets: Omit<ResolvedNodeSecrets, "env">;
  /**
   * The first-run setup code while no admin password is set, else null. Only for the start-up log of this
   * process (server.ts); no HTTP endpoint ever returns it.
   */
  setupCode: string | null;
  /** Trigger one cron tick immediately (useful for tests or manual runs). */
  triggerCron: () => Promise<void>;
  /** Stop the cron timer, wait for in-flight background work, close HTTP and SQLite. */
  close: () => Promise<void>;
}

function normalizeRemoteAddress(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes(":")) {
    const hextets = parseIpv6Hextets(trimmed);
    if (
      hextets &&
      hextets[0] === 0 &&
      hextets[1] === 0 &&
      hextets[2] === 0 &&
      hextets[3] === 0 &&
      hextets[4] === 0 &&
      hextets[5] === 0xffff
    ) {
      const hi = hextets[6]!;
      const lo = hextets[7]!;
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return trimmed;
}

/**
 * Resolve the client IP for an incoming Node HTTP request.
 * - When `trustProxy` is false, always use the socket remote address and ignore forwarded headers.
 * - When `trustProxy` is true, use the right-most hop of `X-Forwarded-For` (added by the trusted reverse proxy),
 *   falling back to `CF-Connecting-IP` (e.g. Cloudflare Tunnel) and then the socket remote address.
 */
export function resolveNodeClientIp(
  remoteAddress: string | undefined,
  headers: Headers,
  trustProxy: boolean,
): string | null {
  const peerIp = normalizeRemoteAddress(remoteAddress);
  if (!trustProxy) return peerIp;

  const xff = headers.get("x-forwarded-for");
  if (xff) {
    const hops = xff
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    const rightMost = hops[hops.length - 1];
    if (rightMost) return normalizeRemoteAddress(rightMost);
  }

  const cfIp = headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return normalizeRemoteAddress(cfIp);

  return peerIp;
}

async function readIncomingBody(req: http.IncomingMessage): Promise<Buffer | undefined> {
  const method = (req.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return undefined;

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_REQUEST_BODY_BYTES) {
      throw new Error("REQUEST_BODY_TOO_LARGE");
    }
    chunks.push(buf);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

const VALID_HOST_HEADER_RE =
  /^(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)|(?:\[[0-9a-fA-F:]+\]))(?::(\d{1,5}))?$/i;

export function isValidHostHeader(value: string): boolean {
  if (!value || value.length > 255) return false;
  const match = VALID_HOST_HEADER_RE.exec(value);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  if (value.startsWith("[")) {
    if (isNonCanonicalIpv4(hostHeaderHostname(value))) return false;
    try {
      const parsed = new URL(`http://${value}`);
      return parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]");
    } catch {
      return false;
    }
  }
  if (isNonCanonicalIpv4(hostHeaderHostname(value))) return false;
  return true;
}

function hostHeaderHostname(hostValue: string): string {
  if (hostValue.startsWith("[")) {
    const end = hostValue.indexOf("]");
    return (end > 0 ? hostValue.slice(1, end) : hostValue).toLowerCase();
  }
  const colon = hostValue.indexOf(":");
  return (colon >= 0 ? hostValue.slice(0, colon) : hostValue).toLowerCase();
}

function hostHeaderPort(hostValue: string): string | null {
  if (hostValue.startsWith("[")) {
    const end = hostValue.indexOf("]");
    if (end > 0 && hostValue[end + 1] === ":") {
      return hostValue.slice(end + 2) || null;
    }
    return null;
  }
  const colon = hostValue.indexOf(":");
  return colon >= 0 ? hostValue.slice(colon + 1) || null : null;
}

function formatBareHost(hostname: string): string {
  const clean = hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
  return clean.includes(":") ? `[${clean}]` : clean;
}

function isUnspecifiedIpv6(cleanHost: string): boolean {
  if (!cleanHost.includes(":")) return false;
  try {
    return new URL(`http://[${cleanHost}]/`).hostname === "[::]";
  } catch {
    return false;
  }
}

/** Format a bound Node host for URL origins and fallback Host headers (bracketing IPv6 and mapping wildcards to loopback). */
export function formatDisplayHost(host: string): string {
  const clean = host.trim().replace(/^\[|\]$/g, "");
  if (!clean || clean === "0.0.0.0") return "127.0.0.1";
  if (isUnspecifiedIpv6(clean)) return "[::1]";
  return formatBareHost(clean);
}

/**
 * Resolve the client-facing scheme from `X-Forwarded-Proto`.
 * - When `trustProxy` is false, always ignore forwarded headers.
 * - When `trustProxy` is true, use the right-most non-empty value appended by the trusted proxy.
 */
export function resolveNodeForwardedProto(
  headers: Headers,
  trustProxy: boolean,
): "http" | "https" | undefined {
  if (!trustProxy) return undefined;
  const raw = headers.get("x-forwarded-proto");
  if (!raw) return undefined;
  const parts = raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
  const rightMost = parts[parts.length - 1];
  return rightMost === "https" || rightMost === "http" ? rightMost : undefined;
}

let warnedMissingPublicOrigin = false;

function warnMissingPublicOrigin(): void {
  if (warnedMissingPublicOrigin) return;
  warnedMissingPublicOrigin = true;
  console.warn(
    "bydel: SITE_ORIGIN (or instance public_url) is not configured; generated links will use the local origin. " +
      "Set SITE_ORIGIN to your public URL.",
  );
}

function parseConfiguredOrigin(raw: string | undefined): URL | null {
  const normalized = normalizePublicOrigin(raw);
  if (!normalized) return null;
  try {
    const parsed = new URL(normalized);
    if (!isValidHostHeader(parsed.host)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function resolveTrustedRequestOrigin(
  env: Env,
  rawHostHeader: string | null,
  trustProxy: boolean,
  protoHeader: "http" | "https" | undefined,
  fallbackHost: string,
): Promise<{ proto: string; host: string }> {
  const rawHost = rawHostHeader?.trim() ?? "";
  if (rawHost && !isValidHostHeader(rawHost)) {
    throw new Error("INVALID_HOST_HEADER");
  }

  let configured = parseConfiguredOrigin(env.SITE_ORIGIN);
  if (!configured) {
    try {
      const inst = await getInstance(env);
      const pub = inst?.public_url?.trim();
      if (pub && pub !== "https://example.com") {
        configured = parseConfiguredOrigin(pub);
      }
    } catch {
      // Ignore DB lookup errors before migrations / during teardown.
    }
  }

  const forwardedProto =
    trustProxy && (protoHeader === "https" || protoHeader === "http") ? protoHeader : undefined;

  if (configured) {    const configuredHostname = hostHeaderHostname(configured.hostname);
    if (rawHost) {
      const incomingHostname = hostHeaderHostname(rawHost);
      if (incomingHostname === configuredHostname) {
        return {
          proto: forwardedProto ?? configured.protocol.slice(0, -1),
          host: configured.host,
        };
      }
      // Allow registered custom project hosts to keep their hostname (dropping any odd client port).
      try {
        const matchedProject = await getProjectByHost(env, incomingHostname);
        if (matchedProject) {
          return {
            proto: forwardedProto ?? configured.protocol.slice(0, -1),
            host: formatBareHost(incomingHostname),
          };
        }
      } catch {
        // Fall through to configured origin.
      }
    }
    return {
      proto: forwardedProto ?? configured.protocol.slice(0, -1),
      host: configured.host,
    };
  }

  const proto = forwardedProto ?? "http";
  if (env.ENVIRONMENT === "production") {
    // Never build security-sensitive links from an arbitrary Host header when no public
    // origin is configured. Fall back to the loopback origin and warn once.
    warnMissingPublicOrigin();
    return { proto, host: fallbackHost };
  }
  if (!rawHost) {
    return { proto, host: fallbackHost };
  }
  const incomingPort = hostHeaderPort(rawHost);
  if (!incomingPort) {
    return { proto, host: formatBareHost(hostHeaderHostname(rawHost)) };
  }
  const fallbackPort = hostHeaderPort(fallbackHost);
  const standardPort = proto === "https" ? "443" : "80";
  if (incomingPort === fallbackPort || incomingPort === standardPort) {
    return { proto, host: `${formatBareHost(hostHeaderHostname(rawHost))}:${incomingPort}` };
  }
  return { proto, host: formatBareHost(hostHeaderHostname(rawHost)) };
}

async function toWebRequest(
  req: http.IncomingMessage,
  body: Buffer | undefined,
  trustProxy: boolean,
  fallbackHost: string,
  env: Env,
): Promise<Request> {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.set(key, value);
    }
  }

  const resolvedIp = resolveNodeClientIp(req.socket.remoteAddress, headers, trustProxy);
  headers.delete("cf-connecting-ip");
  headers.delete("x-forwarded-for");
  if (resolvedIp) {
    headers.set("cf-connecting-ip", resolvedIp);
    headers.set("x-forwarded-for", resolvedIp);
  }

  const protoHeader = resolveNodeForwardedProto(headers, trustProxy);
  headers.delete("x-forwarded-proto");
  if (trustProxy && protoHeader) {
    headers.set("x-forwarded-proto", protoHeader);
  }
  const { proto, host } = await resolveTrustedRequestOrigin(
    env,
    headers.get("host"),
    trustProxy,
    protoHeader,
    fallbackHost,
  );
  headers.set("host", host);
  const url = `${proto}://${host}${req.url || "/"}`;

  const method = (req.method ?? "GET").toUpperCase();
  const init: RequestInit = {
    method,
    headers,
  };
  if (body !== undefined && method !== "GET" && method !== "HEAD") {
    init.body = new Uint8Array(body);
  }
  return new Request(url, init);
}

async function writeWebResponse(res: http.ServerResponse, webRes: Response): Promise<void> {
  res.statusCode = webRes.status;

  // Preserve multiple Set-Cookie headers cleanly.
  const setCookies =
    typeof webRes.headers.getSetCookie === "function" ? webRes.headers.getSetCookie() : [];
  for (const [key, value] of webRes.headers.entries()) {
    if (key.toLowerCase() === "set-cookie") continue;
    res.setHeader(key, value);
  }
  if (setCookies.length > 0) {
    res.setHeader("set-cookie", setCookies);
  }

  if (!webRes.body) {
    res.end();
    return;
  }

  const reader = webRes.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        if (!res.write(Buffer.from(value))) {
          await new Promise<void>((resolve) => res.once("drain", resolve));
        }
      }
    }
  } finally {
    reader.releaseLock();
    res.end();
  }
}

export async function startNodeServer(opts: StartNodeServerOptions = {}): Promise<RunningNodeServer> {
  const srcEnv = opts.processEnv ?? process.env;
  const rawHost = opts.host ?? srcEnv.HOST ?? "0.0.0.0";
  const host = rawHost.trim().replace(/^\[|\]$/g, "") || "0.0.0.0";
  const displayHost = formatDisplayHost(host);
  const port = opts.port ?? Number.parseInt(srcEnv.PORT ?? "8787", 10);
  const dbPath = opts.dbPath ?? srcEnv.BYDEL_DB_PATH ?? "/data/bydel.sqlite";
  const migrationsDir = opts.migrationsDir ?? path.resolve(srcEnv.BYDEL_MIGRATIONS_DIR ?? "migrations");
  const publicDir = opts.publicDir ?? path.resolve(srcEnv.BYDEL_PUBLIC_DIR ?? "public");
  const cronIntervalMs = opts.cronIntervalMs ?? DEFAULT_CRON_INTERVAL_MS;
  const trustProxy =
    opts.trustProxy ?? (srcEnv.TRUST_PROXY === "true" || srcEnv.TRUST_PROXY === "1");

  // Plug in Node's net/tls SMTP transport behind src/adapters/smtp/transport.ts,
  // plus the Node-only outbound SSRF/resolution guards (design 17.6).
  const outboundPolicy = installNodeOutboundHooks(srcEnv);
  setDefaultSmtpTransportFactory((connectOpts) =>
    createNodeSmtpTransport(connectOpts, {
      allowPrivateHosts: outboundPolicy.allowPrivateHosts,
    }),
  );

  const db = openSqliteDatabase(dbPath);
  let migrations: MigrationResult;
  try {
    migrations = applyMigrations(db, migrationsDir);
  } catch (err) {
    db.close();
    throw err;
  }

  const assets = createAssetsFetcher(publicDir);
  let env: Env;
  let secrets: ResolvedNodeSecrets;
  let setupCode: string | null = null;
  try {
    // Missing SESSION_SECRET / MANAGE_SECRET / SECRETS_KEY are generated once into the data volume.
    secrets = resolveNodeSecrets(srcEnv, dbPath);
    env = buildNodeEnv({
      db,
      assets,
      processEnv: secrets.env,
      fetchImpl: opts.fetchImpl,
    });
    const pwState = await adminPasswordState(env);
    if (pwState.isDefault) setupCode = await deriveSetupCode(env.SESSION_SECRET, pwState.generation);
  } catch (err) {
    db.close();
    throw err;
  }

  const pendingWaitUntils = new Set<Promise<unknown>>();
  const makeCtx = (): ExecutionContext =>
    ({
      waitUntil(promise: Promise<unknown>) {
        const tracked = Promise.resolve(promise)
          .catch((err) => {
            console.error("bydel: waitUntil task failed:", err);
          })
          .finally(() => {
            pendingWaitUntils.delete(tracked);
          });
        pendingWaitUntils.add(tracked);
      },
      passThroughOnException() {
        // no-op on Node
      },
      props: {},
    }) as ExecutionContext;

  let cronRunning = false;
  const triggerCron = async (): Promise<void> => {
    if (cronRunning) return;
    cronRunning = true;
    try {
      const controller = {
        cron: "* * * * *",
        scheduledTime: Date.now(),
        noRetry() {
          // no-op
        },
      } as ScheduledController;
      const tasks: Promise<unknown>[] = [];
      const cronCtx = {
        waitUntil(promise: Promise<unknown>) {
          tasks.push(Promise.resolve(promise));
        },
        passThroughOnException() {},
        props: {},
      } as ExecutionContext;
      await worker.scheduled(controller, env, cronCtx);
      await Promise.all(tasks);
    } catch (err) {
      if (opts.onCronError) opts.onCronError(err);
      else console.error("bydel: cron tick failed:", err);
    } finally {
      cronRunning = false;
    }
  };

  let boundPort = port;
  const server = http.createServer(async (req, res) => {
    try {
      const rawUrl = req.url || "/";
      const qIdx = rawUrl.indexOf("?");
      const rawPathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
      const canon = canonicalizePathname(rawPathname);
      if (!canon.ok || !canon.isCanonical) {
        await writeWebResponse(res, nonCanonicalPathResponse(rawPathname, canon));
        return;
      }
      const body = await readIncomingBody(req);
      const fallbackHost = `${displayHost}:${boundPort}`;
      const webReq = await toWebRequest(req, body, trustProxy, fallbackHost, env);
      const webRes = await worker.fetch(webReq, env, makeCtx());
      await writeWebResponse(res, webRes);
    } catch (err) {
      if (err instanceof Error && err.message === "INVALID_HOST_HEADER") {
        res.statusCode = 400;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, error: "invalid_host" }));
        return;
      }
      if (err instanceof Error && err.message === "REQUEST_BODY_TOO_LARGE") {
        res.statusCode = 413;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, error: "payload_too_large" }));
        return;
      }
      console.error("bydel: unhandled request error:", err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, error: "internal_error" }));
      } else {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo | null;
  boundPort = addr?.port ?? port;
  const origin = `http://${displayHost}:${boundPort}`;

  let cronTimer: ReturnType<typeof setInterval> | null = null;
  if (cronIntervalMs > 0) {
    cronTimer = setInterval(() => {
      void triggerCron();
    }, cronIntervalMs);
    cronTimer.unref();
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (cronTimer) {
      clearInterval(cronTimer);
      cronTimer = null;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    // Including work still waiting for its moment after a reply; finishing one may start another.
    while (pendingWaitUntils.size > 0) {
      await Promise.allSettled([...pendingWaitUntils]);
    }
    db.close();
  };

  return {
    server,
    host,
    port: boundPort,
    origin,
    db,
    env,
    migrations,
    secrets: { file: secrets.file, generated: secrets.generated, fromFile: secrets.fromFile },
    setupCode,
    triggerCron,
    close,
  };
}
