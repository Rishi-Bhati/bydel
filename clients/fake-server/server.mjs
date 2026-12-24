#!/usr/bin/env node
// Dependency-free fake Bydel v1 server for client library conformance tests.
// Usage: node clients/fake-server/server.mjs --port 8795
import { randomUUID } from "node:crypto";
import http from "node:http";
import { pathToFileURL } from "node:url";

const INSTALL_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;
const VALID_EVENTS = new Set([
  "prompt_shown",
  "prompt_deferred",
  "prompt_never",
  "settings_opened",
  "subscribed",
  // Legacy v0 aliases accepted per SPEC §2.3
  "deferred",
  "never",
]);

function defaultConfig(baseUrl, slug = "example") {
  return {
    ok: true,
    api_version: 1,
    project: {
      id: slug,
      name: "Example",
      public_signup: true,
      brand: {
        wordmark: "Example",
        accent: "#3a5aff",
        logo_url: "https://example.com/icon.png",
        site_url: "https://example.com",
        privacy_url: "https://example.com/privacy",
      },
    },
    channels: [
      { id: "stable", label: "Stable releases", includes: [], default: true, beta: false },
      { id: "beta", label: "Beta and stable", includes: ["stable"], default: false, beta: true },
    ],
    topics: [
      { id: "updates", label: "Updates", description: "Product updates and release notes.", default_audience: "all" },
    ],
    platforms: ["linux", "windows", "android"],
    prompt_policy: { first_ask_after_days: 0, reask_after_days: 30, max_asks: 2 },
    confirmation: { app: true, website: true, hosted_page: true },
    turnstile: { mode: "off", site_key: null },
    texts: {
      prompt_heading: "Stay up to date",
      prompt_body: "Get release notes and occasional news.",
      subscribe_button: "Subscribe",
      check_email_heading: "Check your inbox",
      check_email_body: "Click the confirmation link we just sent you.",
      done_heading: "You're subscribed",
      done_body: "Thanks for signing up.",
    },
    hosted_subscribe_url: `${baseUrl}/subscribe`,
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(JSON.stringify(payload));
}

function normalizeEmail(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (!v || v.length > 254) return null;
  const parts = v.split("@");
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  if (!local || !domain || local.length > 64 || !domain.includes(".")) return null;
  if (!/^[^@\s]+$/.test(local) || !/^[a-z0-9.-]+$/.test(domain)) return null;
  return v;
}

function parseV1Route(pathname) {
  const clean = pathname.replace(/\/+$/, "") || "/";
  const pathMatch = clean.match(/^\/p\/([a-z0-9-]{2,32})\/v1\/(config|subscribe|events|status|unsubscribe)$/);
  if (pathMatch) return { slug: pathMatch[1], endpoint: pathMatch[2], prefix: `/p/${pathMatch[1]}` };
  const rootMatch = clean.match(/^\/v1\/(config|subscribe|events|status|unsubscribe)$/);
  if (rootMatch) return { slug: "example", endpoint: rootMatch[1], prefix: "" };
  return null;
}

export function createFakeServer() {
  let scriptedMode = false;
  let scriptQueue = [];
  let recordedRequests = [];
  const installs = new Map();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const pathname = url.pathname;
    const method = (req.method ?? "GET").toUpperCase();
    const rawBody = await readBody(req);
    let parsedBody = null;
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = null;
      }
    }

    // Control API for test harnesses
    if (pathname === "/__control/health" && method === "GET") {
      return sendJson(res, 200, { ok: true, scriptedMode, pendingScripted: scriptQueue.length });
    }
    if (pathname === "/__control/reset" && method === "POST") {
      scriptedMode = false;
      scriptQueue = [];
      recordedRequests = [];
      installs.clear();
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === "/__control/script" && method === "POST") {
      if (!parsedBody || !Array.isArray(parsedBody.responses)) {
        return sendJson(res, 400, { ok: false, error: "invalid_script" });
      }
      scriptedMode = true;
      scriptQueue = parsedBody.responses.map((r) => ({ ...r }));
      recordedRequests = [];
      return sendJson(res, 200, { ok: true, count: scriptQueue.length });
    }
    if (pathname === "/__control/requests" && method === "GET") {
      return sendJson(res, 200, { ok: true, requests: recordedRequests });
    }

    // Record every non-control request
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers[k.toLowerCase()] = v;
      else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
    }
    recordedRequests.push({
      method,
      path: pathname + url.search,
      headers,
      body: parsedBody,
      rawBody,
      receivedAt: new Date().toISOString(),
    });

    // Scripted fixture mode
    if (scriptedMode) {
      if (scriptQueue.length === 0) {
        return sendJson(res, 500, {
          ok: false,
          error: "unexpected_request",
          detail: `No scripted response left for ${method} ${pathname}`,
        });
      }
      const next = scriptQueue.shift();
      if (next.method !== method || next.path !== pathname) {
        return sendJson(res, 500, {
          ok: false,
          error: "script_mismatch",
          expected: { method: next.method, path: next.path },
          actual: { method, path: pathname },
        });
      }
      if (next.networkError) {
        req.socket.destroy();
        return;
      }
      const status = next.status ?? 200;
      const respHeaders = {
        "x-content-type-options": "nosniff",
        "referrer-policy": "strict-origin-when-cross-origin",
        ...(next.headers ?? {}),
      };
      if (status === 204 || status === 304 || next.body === undefined) {
        res.writeHead(status, respHeaders);
        res.end();
        return;
      }
      return sendJson(res, status, next.body, respHeaders);
    }

    // Default stateful v1 server mode
    if (method === "OPTIONS") {
      const origin = headers.origin ?? "*";
      res.writeHead(204, {
        "access-control-allow-origin": origin,
        vary: "Origin",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "Content-Type, If-None-Match",
        "access-control-max-age": "86400",
      });
      res.end();
      return;
    }

    const route = parseV1Route(pathname);
    if (!route) return sendJson(res, 404, { ok: false, error: "not_found" });

    const cors = headers.origin
      ? { "access-control-allow-origin": headers.origin, vary: "Origin" }
      : {};

    if (route.endpoint === "config") {
      if (method !== "GET") {
        return sendJson(res, 405, { ok: false, error: "method_not_allowed" }, { allow: "GET", ...cors });
      }
      const baseUrl = `http://${req.headers.host ?? "127.0.0.1"}${route.prefix}`;
      return sendJson(res, 200, defaultConfig(baseUrl, route.slug), {
        "cache-control": "public, max-age=300",
        etag: `"fake-${route.slug}-v1"`,
        ...cors,
      });
    }

    if (method !== "POST") {
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" }, { allow: "POST", ...cors });
    }
    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      return sendJson(res, 400, { ok: false, error: "invalid_body" }, cors);
    }

    if (route.endpoint === "subscribe") {
      const email = normalizeEmail(parsedBody.email);
      if (!email) return sendJson(res, 400, { ok: false, error: "invalid_email" }, cors);
      const installId = parsedBody.install_id;
      if (installId !== undefined && installId !== null) {
        if (typeof installId !== "string" || !INSTALL_ID_RE.test(installId)) {
          return sendJson(res, 400, { ok: false, error: "invalid_install_id" }, cors);
        }
        const token = `v1.${route.slug}.${randomUUID()}.signup.fake`;
        installs.set(installId, {
          state: "pending",
          channel: typeof parsedBody.channel === "string" ? parsedBody.channel : "stable",
          token,
        });
        return sendJson(res, 200, { ok: true, next: "check_email", signup_token: token }, cors);
      }
      return sendJson(res, 200, { ok: true, next: "check_email" }, cors);
    }

    if (route.endpoint === "unsubscribe") {
      const token = parsedBody.signup_token;
      const [version, slug, , purpose, signature] = typeof token === "string" ? token.split(".") : [];
      if (version !== "v1" || slug !== route.slug || purpose !== "signup" || signature !== "fake") {
        return sendJson(res, 400, { ok: false, error: "invalid_token" }, cors);
      }
      // Same reply whether or not the sign-up is still known (SPEC §2.6).
      for (const rec of installs.values()) if (rec.token === token) rec.state = "unsubscribed";
      return sendJson(res, 200, { ok: true }, cors);
    }

    if (route.endpoint === "events") {
      if (typeof parsedBody.install_id !== "string" || !INSTALL_ID_RE.test(parsedBody.install_id)) {
        return sendJson(res, 400, { ok: false, error: "invalid_install_id" }, cors);
      }
      if (typeof parsedBody.event !== "string" || !VALID_EVENTS.has(parsedBody.event)) {
        return sendJson(res, 400, { ok: false, error: "invalid_event" }, cors);
      }
      return sendJson(res, 200, { ok: true }, cors);
    }

    if (route.endpoint === "status") {
      if (typeof parsedBody.install_id !== "string" || !INSTALL_ID_RE.test(parsedBody.install_id)) {
        return sendJson(res, 400, { ok: false, error: "invalid_install_id" }, cors);
      }
      const rec = installs.get(parsedBody.install_id);
      const cfg = defaultConfig(`http://${req.headers.host ?? "127.0.0.1"}${route.prefix}`, route.slug);
      return sendJson(
        res,
        200,
        {
          ok: true,
          state: rec ? rec.state : "not_asked",
          channel: rec ? rec.channel : null,
          prompt_policy: cfg.prompt_policy,
          channels: cfg.channels,
          topics: cfg.topics,
        },
        cors,
      );
    }
  });

  return server;
}

function parsePortArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--port" && argv[i + 1] !== undefined) {
      const p = Number.parseInt(argv[i + 1], 10);
      if (Number.isInteger(p) && p >= 0 && p <= 65535) return p;
    }
  }
  return 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = parsePortArg(process.argv.slice(2));
  const server = createFakeServer();
  server.listen(port, "127.0.0.1", () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    process.stdout.write(`READY http://127.0.0.1:${actualPort}\n`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
