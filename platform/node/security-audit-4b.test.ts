// Regression tests for security verification round 4 (Node runtime):
// R4-M1 (every request body type through createPinnedFetch, Mailgun multipart),
// R4-M3 (BYDEL_ALLOW_PRIVATE_HOSTS honoured by Unsent and SMTP config validation),
// R4-M4 (IPv6 HOST values bracketed in origins and fallback hosts),
// R4-I1 (credentials stripped on cross-origin redirects, every hop re-vetted).
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fetchFor, setOutboundFetchHook, setOutboundHostGuard } from "../../src/adapters/net";
import { mailgunAdapter } from "../../src/adapters/mailgun";
import { smtpAdapter } from "../../src/adapters/smtp";
import { unsentAdapter } from "../../src/adapters/unsent";
import { formatDisplayHost, type RunningNodeServer, startNodeServer } from "./http";
import { createPinnedFetch, installNodeOutboundHooks, OutboundBlockedError } from "./outbound";

const MIGRATIONS_DIR = path.resolve("migrations");
const PUBLIC_DIR = path.resolve("public");
const TEST_SECRETS = {
  SESSION_SECRET: "0123456789abcdef0123456789abcdef",
  MANAGE_SECRET: "abcdef0123456789abcdef0123456789",
  SECRETS_KEY: "fedcba9876543210fedcba9876543210",
  MAIL_MODE: "outbox",
};

afterEach(() => {
  setOutboundHostGuard(null);
  setOutboundFetchHook(null);
});

interface Received {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

async function startRecorder(
  respond: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "<20261215.1@mg.example.com>", message: "Queued. Thank you." }));
  },
): Promise<{ port: number; received: Received[]; close: () => Promise<void> }> {
  const received: Received[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    received.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
    respond(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { port, received, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function parseMultipart(r: Received): Promise<FormData> {
  return new Response(r.body, { headers: { "content-type": String(r.headers["content-type"]) } }).formData();
}

describe("R4-M1: createPinnedFetch sends every body type the adapters use", () => {
  it("delivers a real Mailgun send (FormData multipart) through the pinned fetch to a local server", async () => {
    const srv = await startRecorder();
    try {
      // The test-only opt-in: 127.0.0.1 is allowed to be private for this pinned fetch.
      const pinned = createPinnedFetch({ allowPrivateHosts: new Set(["127.0.0.1"]) });
      // Mailgun's base URL is fixed (api.mailgun.net), so point the adapter's request at the local
      // server while keeping the adapter's own method, headers and FormData body untouched.
      const conn = {
        id: "mg-node",
        kind: "mailgun",
        settings: { domain: "mg.example.com", region: "us" },
        secrets: { api_key: "key-test-secret" },
        fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
          const original = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
          return pinned(`http://127.0.0.1:${srv.port}${original.pathname}`, init);
        }) as typeof fetch,
      };
      const result = await mailgunAdapter.send(conn, {
        from: "Bydel News <news@example.com>",
        to: "subscriber@example.com",
        subject: "Monthly update",
        text: "Hello plain world",
        html: "<p>Hello <b>HTML</b> world</p>",
        reply_to: "replies@example.com",
        headers: { "List-Unsubscribe": "<https://example.com/u/abc>" },
        tags: { campaign: "camp-42", category: "newsletter" },
        idempotency_key: "bydel:inst:proj:newsletter:msg-1",
      });
      expect(result).toEqual({ ok: true, remote_id: "20261215.1@mg.example.com" });

      expect(srv.received).toHaveLength(1);
      const req = srv.received[0]!;
      expect(req.method).toBe("POST");
      expect(req.url).toBe("/v3/mg.example.com/messages");
      expect(req.headers.authorization).toBe(`Basic ${btoa("api:key-test-secret")}`);
      expect(String(req.headers["content-type"])).toMatch(/^multipart\/form-data; boundary=\S+$/);
      const boundary = String(req.headers["content-type"]).split("boundary=")[1]!;
      expect(req.body.toString("utf8")).toContain(`--${boundary}--`);
      expect(Number(req.headers["content-length"])).toBe(req.body.byteLength);

      const form = await parseMultipart(req);
      expect(form.get("from")).toBe("Bydel News <news@example.com>");
      expect(form.get("to")).toBe("subscriber@example.com");
      expect(form.get("subject")).toBe("Monthly update");
      expect(form.get("text")).toBe("Hello plain world");
      expect(form.get("html")).toBe("<p>Hello <b>HTML</b> world</p>");
      expect(form.get("h:Reply-To")).toBe("replies@example.com");
      expect(form.get("h:List-Unsubscribe")).toBe("<https://example.com/u/abc>");
      expect(form.get("v:campaign")).toBe("camp-42");
      expect(form.getAll("o:tag")).toEqual(["camp-42", "newsletter"]);
    } finally {
      await srv.close();
    }
  });

  it("serializes FormData through the installed runtime hook (fetchFor) too", async () => {
    const srv = await startRecorder();
    try {
      installNodeOutboundHooks({ BYDEL_ALLOW_PRIVATE_HOSTS: "127.0.0.1" });
      const form = new FormData();
      form.append("to", "subscriber@example.com");
      form.append("attachment", new Blob(["a,b\n1,2\n"], { type: "text/csv" }), "data.csv");
      const res = await fetchFor({})(`http://127.0.0.1:${srv.port}/v3/mg.example.com/messages`, {
        method: "POST",
        body: form,
        redirect: "manual",
      });
      expect(res.status).toBe(200);
      const parsed = await parseMultipart(srv.received[0]!);
      expect(parsed.get("to")).toBe("subscriber@example.com");
      const file = parsed.get("attachment") as File;
      expect(file.name).toBe("data.csv");
      expect(await file.text()).toBe("a,b\n1,2\n");
    } finally {
      await srv.close();
    }
  });

  it("sends URLSearchParams, Blob, ArrayBuffer, typed arrays, DataView, string, ReadableStream and Request bodies", async () => {
    const srv = await startRecorder((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    try {
      const pinned = createPinnedFetch({ allowPrivateHosts: new Set(["127.0.0.1"]) });
      const base = `http://127.0.0.1:${srv.port}`;
      const enc = new TextEncoder();
      await pinned(`${base}/usp`, { method: "POST", body: new URLSearchParams({ token: "abc 123", ok: "1" }) });
      await pinned(`${base}/blob`, { method: "POST", body: new Blob(["col1,col2\n"], { type: "text/csv" }) });
      await pinned(`${base}/ab`, { method: "POST", body: enc.encode("raw-array-buffer").buffer });
      const full = enc.encode("xxSLICEyy");
      await pinned(`${base}/u8`, { method: "POST", body: full.subarray(2, 7) });
      await pinned(`${base}/dv`, { method: "POST", body: new DataView(full.buffer, 2, 5) });
      await pinned(`${base}/str`, { method: "POST", body: "plain-string" });
      await pinned(`${base}/json`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ a: 1 }),
      });
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(enc.encode("chunk-1:"));
          ctrl.enqueue(enc.encode("chunk-2"));
          ctrl.close();
        },
      });
      await pinned(`${base}/stream`, { method: "POST", body: stream, duplex: "half" } as RequestInit);
      const fd = new FormData();
      fd.append("field", "from-request");
      await pinned(new Request(`${base}/req-fd`, { method: "POST", body: fd }));

      const byUrl = Object.fromEntries(srv.received.map((r) => [r.url, r]));
      const text = (u: string) => byUrl[u]!.body.toString("utf8");
      const type = (u: string) => String(byUrl[u]!.headers["content-type"] ?? "");
      expect(text("/usp")).toBe("token=abc+123&ok=1");
      expect(type("/usp")).toBe("application/x-www-form-urlencoded;charset=UTF-8");
      expect(text("/blob")).toBe("col1,col2\n");
      expect(type("/blob")).toBe("text/csv");
      expect(text("/ab")).toBe("raw-array-buffer");
      expect(text("/u8")).toBe("SLICE");
      expect(text("/dv")).toBe("SLICE");
      expect(text("/str")).toBe("plain-string");
      expect(type("/str")).toBe("text/plain;charset=UTF-8");
      expect(type("/json")).toBe("application/json");
      expect(text("/stream")).toBe("chunk-1:chunk-2");
      expect(type("/req-fd")).toMatch(/^multipart\/form-data; boundary=/);
      expect((await parseMultipart(byUrl["/req-fd"]!)).get("field")).toBe("from-request");
      for (const r of srv.received) expect(Number(r.headers["content-length"])).toBe(r.body.byteLength);
    } finally {
      await srv.close();
    }
  });

  it("replays a FormData body with a matching boundary on a 307 redirect", async () => {
    const srv = await startRecorder((req, res) => {
      if (req.url === "/first") {
        res.writeHead(307, { location: "/second" });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });
    try {
      const pinned = createPinnedFetch({ allowPrivateHosts: new Set(["127.0.0.1"]) });
      const fd = new FormData();
      fd.append("subject", "kept across the redirect");
      const res = await pinned(`http://127.0.0.1:${srv.port}/first`, { method: "POST", body: fd });
      expect(res.status).toBe(200);
      expect(srv.received.map((r) => r.url)).toEqual(["/first", "/second"]);
      expect((await parseMultipart(srv.received[1]!)).get("subject")).toBe("kept across the redirect");
    } finally {
      await srv.close();
    }
  });
});

describe("R4-I1: createPinnedFetch redirects drop credentials across origins and re-vet every hop", () => {
  it("keeps credentials on a same-origin hop, strips them on a cross-origin hop, blocks private hops", async () => {
    let port = 0;
    const srv = await startRecorder((req, res) => {
      const target: Record<string, string> = {
        "/same": `http://alpha.example:${port}/landed-same`,
        "/cross": `http://beta.example:${port}/landed-cross`,
        "/to-unlisted": `http://unlisted.example:${port}/landed`,
        "/to-metadata": "http://169.254.169.254/latest/meta-data/",
        "/to-loopback": `http://127.0.0.1:${port}/landed`,
      };
      const location = target[req.url ?? ""];
      if (location) {
        res.writeHead(302, { location });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    port = srv.port;
    try {
      // alpha.example and beta.example are allowed to be private (they resolve to the local test server).
      const pinned = createPinnedFetch({
        allowPrivateHosts: new Set(["alpha.example", "beta.example"]),
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
      });
      const sensitive = {
        authorization: "Bearer secret-token",
        cookie: "session=secret-cookie",
        "proxy-authorization": "Basic cHJveHk=",
        "x-postmark-server-token": "pm-secret",
        accept: "application/json",
      };

      expect((await pinned(`http://alpha.example:${port}/same`, { headers: sensitive })).status).toBe(200);
      const same = srv.received.find((r) => r.url === "/landed-same")!;
      expect(same.headers.host).toBe(`alpha.example:${port}`);
      expect(same.headers.authorization).toBe("Bearer secret-token");
      expect(same.headers.cookie).toBe("session=secret-cookie");
      expect(same.headers["proxy-authorization"]).toBe("Basic cHJveHk=");
      expect(same.headers["x-postmark-server-token"]).toBe("pm-secret");

      expect((await pinned(`http://alpha.example:${port}/cross`, { headers: sensitive })).status).toBe(200);
      const cross = srv.received.find((r) => r.url === "/landed-cross")!;
      expect(cross.headers.host).toBe(`beta.example:${port}`);
      expect(cross.headers.authorization).toBeUndefined();
      expect(cross.headers.cookie).toBeUndefined();
      expect(cross.headers["proxy-authorization"]).toBeUndefined();
      expect(cross.headers["x-postmark-server-token"]).toBeUndefined();
      expect(cross.headers.accept).toBe("application/json");

      const before = srv.received.length;
      for (const hop of ["/to-unlisted", "/to-metadata", "/to-loopback"]) {
        await expect(pinned(`http://alpha.example:${port}${hop}`, { headers: sensitive })).rejects.toBeInstanceOf(
          OutboundBlockedError,
        );
      }
      // Only the three redirecting requests reached the server; no blocked hop connected.
      expect(srv.received.length).toBe(before + 3);
      expect(srv.received.slice(before).map((r) => r.url)).toEqual(["/to-unlisted", "/to-metadata", "/to-loopback"]);
    } finally {
      await srv.close();
    }
  });
});

describe("R4-M3: BYDEL_ALLOW_PRIVATE_HOSTS reaches Unsent and SMTP config validation on Node", () => {
  const smtpSettings = (host: string) => ({ host, port: 587, username: "u", tls_mode: "starttls" });

  it("accepts every listed host (.local, .internal, localhost, private IPs) and keeps everything else blocked", () => {
    installNodeOutboundHooks({
      BYDEL_ALLOW_PRIVATE_HOSTS: "unsent.local, smtp.internal,LOCALHOST,10.0.0.5,[::1],relay.home.arpa,unsent",
    });

    for (const baseUrl of [
      "https://unsent.local:8080",
      "https://smtp.internal",
      "https://localhost:8443",
      "https://10.0.0.5:8080",
      "https://[::1]:8080",
      "https://relay.home.arpa",
      "https://unsent:8080",
    ]) {
      expect(unsentAdapter.validate({ base_url: baseUrl }, { api_key: "unk_test_1234567890" }), baseUrl).toEqual([]);
    }
    for (const baseUrl of [
      "https://other.local:8080",
      "https://other.internal",
      "https://127.0.0.1:8080",
      "https://10.0.0.6",
      "https://192.168.1.10",
      "https://169.254.169.254/latest/meta-data",
      "https://[fd00::1]",
      "https://redis:8080",
      "http://unsent.local:8080",
    ]) {
      const problems = unsentAdapter.validate({ base_url: baseUrl }, { api_key: "unk_test_1234567890" });
      expect(problems.some((p) => p.field === "base_url"), baseUrl).toBe(true);
    }

    for (const host of ["smtp.internal", "unsent.local", "localhost", "10.0.0.5", "::1", "[::1]", "relay.home.arpa"]) {
      expect(smtpAdapter.validate(smtpSettings(host), { password: "p" }), host).toEqual([]);
    }
    for (const host of ["other.internal", "mail.local", "127.0.0.1", "10.0.0.6", "192.168.1.10", "fd00::1", "internal-relay"]) {
      const problems = smtpAdapter.validate(smtpSettings(host), { password: "p" });
      expect(problems.some((p) => p.field === "host" && p.code === "private_host"), host).toBe(true);
    }
    // Malformed values never ride on an allow-listed name.
    for (const host of ["smtp://smtp.internal", "smtp.internal:587", "smtp.internal/x"]) {
      const problems = smtpAdapter.validate(smtpSettings(host), { password: "p" });
      expect(problems.some((p) => p.field === "host"), host).toBe(true);
    }
  });

  it("keeps blocking every private host when no runtime guard is installed (Worker runtime)", () => {
    setOutboundHostGuard(null);
    for (const host of ["smtp.internal", "unsent.local", "localhost", "10.0.0.5", "::1"]) {
      const smtpProblems = smtpAdapter.validate(smtpSettings(host), { password: "p" });
      expect(smtpProblems.some((p) => p.field === "host" && p.code === "private_host"), host).toBe(true);
      const unsentProblems = unsentAdapter.validate(
        { base_url: `https://${host.includes(":") ? `[${host}]` : host}:8080` },
        { api_key: "unk_test_1234567890" },
      );
      expect(unsentProblems.some((p) => p.field === "base_url"), host).toBe(true);
    }
  });
});

describe("R4-M4: IPv6 HOST values in the Node HTTP server", () => {
  it("formats wildcard and IPv6 hosts as valid URL hosts", () => {
    expect(formatDisplayHost("0.0.0.0")).toBe("127.0.0.1");
    expect(formatDisplayHost("127.0.0.1")).toBe("127.0.0.1");
    expect(formatDisplayHost("bydel.example.com")).toBe("bydel.example.com");
    expect(formatDisplayHost("::")).toBe("[::1]");
    expect(formatDisplayHost("[::]")).toBe("[::1]");
    expect(formatDisplayHost("0:0:0:0:0:0:0:0")).toBe("[::1]");
    expect(formatDisplayHost("::1")).toBe("[::1]");
    expect(formatDisplayHost("[::1]")).toBe("[::1]");
    expect(formatDisplayHost("2001:db8::1")).toBe("[2001:db8::1]");
    expect(formatDisplayHost("2001:0db8:85a3:0000:0000:8a2e:0370:7334")).toBe("[2001:0db8:85a3:0000:0000:8a2e:0370:7334]");
    for (const h of ["::", "::1", "2001:db8::1", "fe80::1"]) {
      expect(() => new URL(`http://${formatDisplayHost(h)}:8787/`), h).not.toThrow();
    }
  });

  async function withServer(
    host: string,
    environment: string,
    fn: (running: RunningNodeServer) => Promise<void>,
  ): Promise<void> {
    const tmpDir = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "bydel-node-ipv6-"));
    const originalWarn = console.warn;
    console.warn = () => {};
    let running: RunningNodeServer | null = null;
    try {
      running = await startNodeServer({
        host,
        port: 0,
        dbPath: path.join(tmpDir, "bydel.sqlite"),
        migrationsDir: MIGRATIONS_DIR,
        publicDir: PUBLIC_DIR,
        cronIntervalMs: 0,
        processEnv: { ENVIRONMENT: environment, ...TEST_SECRETS },
      });
      await fn(running);
    } finally {
      console.warn = originalWarn;
      if (running) await running.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it("serves requests with HOST='::' in production without SITE_ORIGIN (fallback host is bracketed)", async () => {
    await withServer("::", "production", async (running) => {
      expect(running.origin).toBe(`http://[::1]:${running.port}`);
      const health = await fetch(`${running.origin}/health`);
      expect(health.status).toBe(200);
      const embed = await fetch(`${running.origin}/embed/v1.js`, { headers: { host: "evil.attacker.example" } });
      expect(embed.status).toBe(200);
      const js = await embed.text();
      expect(js).toContain(`[::1]:${running.port}`);
      expect(js).not.toContain("evil.attacker.example");
    });
  });

  it("serves requests with HOST='::1' and a bracketed IPv6 Host header in development", async () => {
    await withServer("::1", "development", async (running) => {
      expect(running.origin).toBe(`http://[::1]:${running.port}`);
      expect((await fetch(`${running.origin}/health`)).status).toBe(200);
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: "::1",
            port: running.port,
            path: "/embed/v1.js",
            headers: { host: `[0:0:0:0:0:0:0:1]:${running.port}` },
          },
          (r) => {
            let body = "";
            r.setEncoding("utf8");
            r.on("data", (c) => (body += c));
            r.on("end", () => resolve({ status: r.statusCode ?? 0, body }));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatch(/\[(?:0:0:0:0:0:0:0:1|::1)\]:\d+/);
    });
  });

  it("rejects a bracketed Host header that is not a valid IPv6 literal with 400, not 500", async () => {
    await withServer("127.0.0.1", "development", async (running) => {
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: running.port, path: "/health", headers: { host: "[:::::]:80" } },
          (r) => {
            let body = "";
            r.setEncoding("utf8");
            r.on("data", (c) => (body += c));
            r.on("end", () => resolve({ status: r.statusCode ?? 0, body }));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toEqual({ ok: false, error: "invalid_host" });
    });
  });
});
