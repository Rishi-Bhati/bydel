// HTTP server + 1-minute cron scheduler wiring Bydel's Worker entrypoint (`src/index.ts`)
// onto Node's built-in `node:http`, `node:sqlite`, and `node:net`/`node:tls`.

import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import worker from "../../src/index";
import type { Env } from "../../src/env";
import { setDefaultSmtpTransportFactory } from "../../src/adapters/smtp/transport";
import { createAssetsFetcher } from "./assets";
import { applyMigrations, type MigrationResult, type NodeD1Database, openSqliteDatabase } from "./d1";
import { buildNodeEnv } from "./env";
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
  /** Trigger one cron tick immediately (useful for tests or manual runs). */
  triggerCron: () => Promise<void>;
  /** Stop the cron timer, wait for in-flight background work, close HTTP and SQLite. */
  close: () => Promise<void>;
}

function normalizeRemoteAddress(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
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
    if (rightMost) return rightMost;
  }

  const cfIp = headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;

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

function toWebRequest(
  req: http.IncomingMessage,
  body: Buffer | undefined,
  trustProxy: boolean,
  fallbackHost: string,
): Request {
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

  const protoHeader = trustProxy ? headers.get("x-forwarded-proto")?.split(",")[0]?.trim() : undefined;
  const proto = protoHeader === "https" || protoHeader === "http" ? protoHeader : "http";
  const host = headers.get("host") || fallbackHost;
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
  const host = opts.host ?? srcEnv.HOST ?? "0.0.0.0";
  const port = opts.port ?? Number.parseInt(srcEnv.PORT ?? "8787", 10);
  const dbPath = opts.dbPath ?? srcEnv.BYDEL_DB_PATH ?? "/data/bydel.sqlite";
  const migrationsDir = opts.migrationsDir ?? path.resolve(srcEnv.BYDEL_MIGRATIONS_DIR ?? "migrations");
  const publicDir = opts.publicDir ?? path.resolve(srcEnv.BYDEL_PUBLIC_DIR ?? "public");
  const cronIntervalMs = opts.cronIntervalMs ?? DEFAULT_CRON_INTERVAL_MS;
  const trustProxy =
    opts.trustProxy ?? (srcEnv.TRUST_PROXY === "true" || srcEnv.TRUST_PROXY === "1");

  // Plug in Node's net/tls SMTP transport behind src/adapters/smtp/transport.ts.
  setDefaultSmtpTransportFactory(createNodeSmtpTransport);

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
  try {
    env = buildNodeEnv({
      db,
      assets,
      processEnv: srcEnv,
      fetchImpl: opts.fetchImpl,
    });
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
      const body = await readIncomingBody(req);
      const fallbackHost = `${host === "0.0.0.0" ? "127.0.0.1" : host}:${boundPort}`;
      const webReq = toWebRequest(req, body, trustProxy, fallbackHost);
      const webRes = await worker.fetch(webReq, env, makeCtx());
      await writeWebResponse(res, webRes);
    } catch (err) {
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
  const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;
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
    if (pendingWaitUntils.size > 0) {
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
    triggerCron,
    close,
  };
}
