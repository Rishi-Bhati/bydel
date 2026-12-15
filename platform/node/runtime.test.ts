import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unsentAdapter } from "../../src/adapters/unsent";
import { SmtpTimeoutError } from "../../src/adapters/smtp/transport";
import { createAssetsFetcher } from "./assets";
import { applyMigrations, openSqliteDatabase } from "./d1";
import { buildNodeEnv } from "./env";
import { resolveNodeClientIp, resolveNodeForwardedProto, type RunningNodeServer, startNodeServer } from "./http";
import { createNodeSmtpTransport } from "./smtp-transport";

const MIGRATIONS_DIR = path.resolve("migrations");
const PUBLIC_DIR = path.resolve("public");

describe("Dockerfile build inputs", () => {
  it("copies every esbuild input into the builder before build:node", () => {
    const dockerfile = readFileSync(path.resolve("Dockerfile"), "utf8");
    const buildStep = dockerfile.indexOf("RUN npm run build:node");
    expect(buildStep).toBeGreaterThan(-1);
    // src/routes/public.ts imports ../../embed/v1-bundle, so embed/ must be
    // copied into the builder stage or the bundle step fails to resolve it.
    for (const copyLine of [
      "COPY src ./src",
      "COPY platform/node ./platform/node",
      "COPY embed ./embed",
    ]) {
      const at = dockerfile.indexOf(copyLine);
      expect(at, `${copyLine} must appear before RUN npm run build:node`).toBeGreaterThan(-1);
      expect(at).toBeLessThan(buildStep);
    }
  });
});

function extractCookies(res: Response): string {
  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : res.headers.get("set-cookie")
        ? [res.headers.get("set-cookie")!]
        : [];
  return setCookies.map((c) => c.split(";")[0]!).join("; ");
}

describe("NodeD1Database", () => {
  it("supports prepare/bind/first/all/run/raw/exec and boolean coercion", async () => {
    const db = openSqliteDatabase(":memory:");
    try {
      await db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, active INT);");
      const ins = await db
        .prepare("INSERT INTO items (name, active) VALUES (?, ?)")
        .bind("alpha", true)
        .run();
      expect(ins.success).toBe(true);
      expect(ins.meta.changes).toBe(1);
      expect(ins.meta.last_row_id).toBe(1);

      await db.prepare("INSERT INTO items (name, active) VALUES (?, ?)").bind("beta", false).run();

      const firstRow = await db.prepare("SELECT id, name, active FROM items WHERE name = ?").bind("alpha").first<{
        id: number;
        name: string;
        active: number;
      }>();
      expect(firstRow).toEqual({ id: 1, name: "alpha", active: 1 });

      const firstCol = await db
        .prepare("SELECT name FROM items WHERE id = ?")
        .bind(2)
        .first<string>("name");
      expect(firstCol).toBe("beta");

      const all = await db.prepare("SELECT name, active FROM items ORDER BY id ASC").all<{
        name: string;
        active: number;
      }>();
      expect(all.results).toEqual([
        { name: "alpha", active: 1 },
        { name: "beta", active: 0 },
      ]);

      const rawWithCols = await db
        .prepare("SELECT name, active FROM items ORDER BY id ASC")
        .raw({ columnNames: true });
      expect(rawWithCols).toEqual([
        ["name", "active"],
        ["alpha", 1],
        ["beta", 0],
      ]);

      expect(() => db.prepare("SELECT ?").bind(undefined)).toThrow(TypeError);
    } finally {
      db.close();
    }
  });

  it("executes batch() atomically inside a transaction and rolls back on failure", async () => {
    const db = openSqliteDatabase(":memory:");
    try {
      await db.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);");
      const stmt = db.prepare("INSERT INTO kv (k, v) VALUES (?, ?)");

      const okRes = await db.batch([stmt.bind("a", "1"), stmt.bind("b", "2")]);
      expect(okRes).toHaveLength(2);
      expect(okRes[0]!.meta.changes).toBe(1);

      // Second statement violates PRIMARY KEY -> entire batch must roll back.
      await expect(db.batch([stmt.bind("c", "3"), stmt.bind("a", "dup")])).rejects.toThrow();

      const rows = await db.prepare("SELECT k FROM kv ORDER BY k ASC").all<{ k: string }>();
      expect(rows.results).toEqual([{ k: "a" }, { k: "b" }]);
    } finally {
      db.close();
    }
  });

  it("applies all migrations idempotently", async () => {
    const db = openSqliteDatabase(":memory:");
    try {
      const first = applyMigrations(db, MIGRATIONS_DIR);
      expect(first.applied.length).toBeGreaterThanOrEqual(12);
      expect(first.skipped).toHaveLength(0);

      const second = applyMigrations(db, MIGRATIONS_DIR);
      expect(second.applied).toHaveLength(0);
      expect(second.skipped).toEqual(first.applied);

      const inst = await db.prepare("SELECT schema_version FROM instance").first<{ schema_version: number }>();
      expect(inst?.schema_version).toBe(21);
    } finally {
      db.close();
    }
  });
});

describe("Node static assets fetcher", () => {
  const assets = createAssetsFetcher(PUBLIC_DIR);

  it("serves admin HTML, CSS, fonts with ETag/304 and blocks path traversal", async () => {
    const htmlRes = await assets.fetch(new Request("http://127.0.0.1:8794/admin/"));
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    const etag = htmlRes.headers.get("etag");
    expect(etag).toBeTruthy();

    const notModified = await assets.fetch(
      new Request("http://127.0.0.1:8794/admin/", { headers: { "if-none-match": etag! } }),
    );
    expect(notModified.status).toBe(304);

    const fontRes = await assets.fetch(new Request("http://127.0.0.1:8794/fonts/funnel-display.woff2"));
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get("cache-control")).toContain("immutable");

    const traversal = await assets.fetch(new Request("http://127.0.0.1:8794/%2e%2e/package.json"));
    expect(traversal.status).toBe(404);

    const postAsset = await assets.fetch(new Request("http://127.0.0.1:8794/admin/", { method: "POST" }));
    expect(postAsset.status).toBe(404);
  });
});

describe("Node SMTP transport (node:net)", () => {
  it("connects, reads CRLF lines, writes commands, and enforces timeouts", async () => {
    const server = net.createServer((socket) => {
      socket.write("220 smtp.example.com ESMTP ready\r\n");
      socket.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        if (text.startsWith("EHLO")) {
          socket.write("250-smtp.example.com\r\n250 OK\r\n");
        } else if (text.startsWith("QUIT")) {
          socket.write("221 Bye\r\n");
          socket.end();
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    try {
      const transport = await createNodeSmtpTransport(
        {
          host: "127.0.0.1",
          port,
          tlsMode: "starttls",
          timeoutMs: 2000,
        },
        // Loopback is refused by default in the Node runtime; tests opt in explicitly.
        { allowPrivateHosts: new Set(["127.0.0.1"]) },
      );
      try {
        expect(await transport.readLine()).toBe("220 smtp.example.com ESMTP ready");
        await transport.write("EHLO bydel.example.com\r\n");
        expect(await transport.readLine()).toBe("250-smtp.example.com");
        expect(await transport.readLine()).toBe("250 OK");

        // Trigger read timeout when server is silent.
        await expect(transport.readLine(50)).rejects.toBeInstanceOf(SmtpTimeoutError);

        await transport.write("QUIT\r\n");
        expect(await transport.readLine()).toBe("221 Bye");
      } finally {
        await transport.close();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("Trusted UNSENT_URL binding vs admin-entered SSRF checks", () => {
  it("routes env.UNSENT binding to trusted UNSENT_URL while blocking private admin-entered URLs", async () => {
    const mockUnsent = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/health") {
        res.end(JSON.stringify({ status: "ok", version: "1.0.0" }));
      } else if (req.url === "/api/senders") {
        res.end(JSON.stringify({ senders: [{ email: "news@example.com" }], api_key: { id: "k1" } }));
      } else if (req.url === "/api/status") {
        res.end(JSON.stringify({ queued: 0, queued_by_priority: { high: 0, normal: 0, bulk: 0 } }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not_found" }));
      }
    });

    await new Promise<void>((resolve) => mockUnsent.listen(0, "127.0.0.1", () => resolve()));
    const { port } = mockUnsent.address() as AddressInfo;

    const db = openSqliteDatabase(":memory:");
    try {
      const env = buildNodeEnv({
        db,
        assets: createAssetsFetcher(PUBLIC_DIR),
        processEnv: {
          SESSION_SECRET: "test-session-secret-0123456789abcdef",
          MANAGE_SECRET: "test-manage-secret-0123456789abcdef",
          UNSENT_URL: `http://127.0.0.1:${port}`,
        },
      });

      const binding = (env as unknown as Record<string, { fetch: typeof fetch }>).UNSENT;
      expect(binding).toBeDefined();

      // 1. Trusted env-configured binding succeeds (mirrors Cloudflare Service Bindings).
      const viaBinding = await unsentAdapter.testConnection({
        id: "unsent-1",
        kind: "unsent",
        settings: { binding_name: "UNSENT" },
        secrets: { api_key: "unk_test_key" },
        binding,
      });
      expect(viaBinding.ok).toBe(true);

      // 2. Admin-entered private/internal URL is still blocked by SSRF checks.
      const problems = unsentAdapter.validate(
        { base_url: `http://127.0.0.1:${port}` },
        { api_key: "unk_test_key" },
      );
      expect(problems.some((p) => p.field === "base_url")).toBe(true);

      const viaAdminUrl = await unsentAdapter.testConnection({
        id: "unsent-2",
        kind: "unsent",
        settings: { base_url: "https://127.0.0.1:8787" },
        secrets: { api_key: "unk_test_key" },
      });
      expect(viaAdminUrl.ok).toBe(false);
      expect(viaAdminUrl.code).toBe("invalid_url");
    } finally {
      db.close();
      await new Promise<void>((resolve) => mockUnsent.close(() => resolve()));
    }
  });
});

describe("Full Node runtime HTTP integration (port 8794)", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bydel-node-test-"));
  const dbPath = path.join(tmpDir, "bydel.sqlite");
  let running: RunningNodeServer;

  beforeAll(async () => {
    running = await startNodeServer({
      host: "127.0.0.1",
      port: 8794,
      dbPath,
      migrationsDir: MIGRATIONS_DIR,
      publicDir: PUBLIC_DIR,
      cronIntervalMs: 0,
      processEnv: {
        ENVIRONMENT: "test",
        SESSION_SECRET: "test-session-secret-0123456789abcdef",
        MANAGE_SECRET: "test-manage-secret-0123456789abcdef",
        SECRETS_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        SITE_ORIGIN: "http://127.0.0.1:8794",
        MAIL_MODE: "outbox",
        MAIL_FROM: "Bydel <news@example.com>",
        PUBLIC_SIGNUP: "on",
      },
    });
  });

  afterAll(async () => {
    if (running) await running.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("serves /health, /admin, /setup, and static assets", async () => {
    const healthRes = await fetch(`${running.origin}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      ok: true,
      env: "test",
      version: "0.0.0",
      schema_version: 21,
    });

    const adminRes = await fetch(`${running.origin}/admin`);
    expect(adminRes.status).toBe(200);
    expect(adminRes.headers.get("content-security-policy")).toContain("default-src");
    expect(await adminRes.text()).toContain("Bydel");

    const cssRes = await fetch(`${running.origin}/admin/admin.css`);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toContain("text/css");

    const setupRes = await fetch(`${running.origin}/setup`);
    expect(setupRes.status).toBe(200);
  });

  it("handles subscribe -> outbox confirmation email -> confirm -> admin login -> password change -> outbox view -> cron", async () => {
    // 1. Subscribe via /p/default/v1/subscribe
    const subRes = await fetch(`${running.origin}/p/default/v1/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "node-user@example.com", name: "Node User" }),
    });
    expect(subRes.status).toBe(200);

    // 2. Verify confirmation email landed in mail_outbox and extract confirm URL
    const outboxRow = await running.db
      .prepare("SELECT to_address, subject, text FROM mail_outbox WHERE to_address = ? ORDER BY created_at DESC LIMIT 1")
      .bind("node-user@example.com")
      .first<{ to_address: string; subject: string; text: string }>();
    expect(outboxRow).toBeTruthy();
    const confirmMatch = /http:\/\/127\.0\.0\.1:8794\/[^\s)]+/.exec(outboxRow!.text);
    expect(confirmMatch).toBeTruthy();

    // 3. Confirm subscription (GET renders confirm page, POST completes double opt-in)
    const confirmUrl = new URL(confirmMatch![0]!);
    const confirmGetRes = await fetch(confirmUrl.toString());
    expect(confirmGetRes.status).toBe(200);

    const token = confirmUrl.searchParams.get("t");
    expect(token).toBeTruthy();
    const confirmPostRes = await fetch(`${confirmUrl.origin}${confirmUrl.pathname}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: token! }).toString(),
    });
    expect(confirmPostRes.status).toBe(200);

    const subRow = await running.db
      .prepare("SELECT status FROM subscribers WHERE project_id = 'default' AND email = ?")
      .bind("node-user@example.com")
      .first<{ status: string }>();
    expect(subRow?.status).toBe("subscribed");

    // 4. Admin login with default password `bydel`
    const loginRes = await fetch(`${running.origin}/api/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: running.setupCode }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { ok: boolean; must_change_password: boolean };
    expect(loginBody.ok).toBe(true);
    expect(loginBody.must_change_password).toBe(true);
    let cookie = extractCookies(loginRes);
    expect(cookie).toContain("bydel_admin=");

    // 5. Change default password to unlock admin endpoints
    const pwRes = await fetch(`${running.origin}/api/admin/password`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        "x-bydel-admin": "1",
      },
      body: JSON.stringify({
        current_password: running.setupCode,
        new_password: "a-strong-test-password-1234",
      }),
    });
    expect(pwRes.status).toBe(200);
    const nextCookie = extractCookies(pwRes);
    if (nextCookie) cookie = nextCookie;

    // 6. Inspect outbox through authenticated admin API
    const outboxApiRes = await fetch(`${running.origin}/api/admin/projects/default/outbox`, {
      headers: { cookie },
    });
    expect(outboxApiRes.status).toBe(200);
    const outboxApiBody = (await outboxApiRes.json()) as {
      ok: boolean;
      rows: Array<{ to_address: string }>;
    };
    expect(outboxApiBody.ok).toBe(true);
    expect(outboxApiBody.rows.some((m) => m.to_address === "node-user@example.com")).toBe(true);

    // 7. Create a campaign, enqueue it, and run the scheduled cron entrypoint
    const createCampRes = await fetch(`${running.origin}/api/admin/projects/default/campaigns`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        "x-bydel-admin": "1",
      },
      body: JSON.stringify({
        subject: "Node Runtime Hello",
        body_md: "Hello from native Node + SQLite!",
      }),
    });
    expect(createCampRes.status).toBe(201);
    const createdCamp = (await createCampRes.json()) as { ok: boolean; id: string };
    const campId = createdCamp.id;

    const sendCampRes = await fetch(
      `${running.origin}/api/admin/projects/default/campaigns/${campId}/queue`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          "x-bydel-admin": "1",
        },
        body: JSON.stringify({}),
      },
    );
    expect(sendCampRes.status).toBe(200);

    await running.triggerCron();

    const campaignMail = await running.db
      .prepare("SELECT subject FROM mail_outbox WHERE to_address = ? AND subject = ?")
      .bind("node-user@example.com", "Node Runtime Hello")
      .first<{ subject: string }>();
    expect(campaignMail?.subject).toBe("Node Runtime Hello");
  });

  it("Finding 11: rejects non-canonical //admin path (never protocol-relative redirect) and validates Host header (preferring SITE_ORIGIN)", async () => {
    // 1. Protocol-relative //admin must be rejected as non-canonical (404 + admin security headers, never redirecting to //admin/)
    const rawRes = await new Promise<{ status: number; location?: string; csp?: string; xfo?: string }>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: running.port, path: "//admin", method: "GET" },
        (res) => {
          res.resume();
          resolve({
            status: res.statusCode ?? 0,
            location: res.headers.location,
            csp: typeof res.headers["content-security-policy"] === "string" ? res.headers["content-security-policy"] : undefined,
            xfo: typeof res.headers["x-frame-options"] === "string" ? res.headers["x-frame-options"] : undefined,
          });
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(rawRes.status).toBe(404);
    expect(rawRes.location).toBeUndefined();
    expect(rawRes.csp).toContain("frame-ancestors 'none'");
    expect(rawRes.xfo).toBe("DENY");

    // 2. Malformed Host header -> 400 invalid_host
    const badHostRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: running.port,
          path: "/health",
          method: "GET",
          headers: { host: "evil.example.com/inject" },
        },
        (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (data += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(badHostRes.status).toBe(400);
    expect(JSON.parse(badHostRes.body)).toEqual({ ok: false, error: "invalid_host" });

    // 3. Spoofed Host header falls back to configured SITE_ORIGIN when not a registered project host
    const spoofedRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const payload = JSON.stringify({ client_name: "test-cli" });
      const req = http.request(
        {
          host: "127.0.0.1",
          port: running.port,
          path: "/api/admin/cli-auth/device/start",
          method: "POST",
          headers: {
            host: "spoofed.example.com",
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(payload)),
          },
        },
        (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (data += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
        },
      );
      req.on("error", reject);
      req.write(payload);
      req.end();
    });
    expect(spoofedRes.status).toBe(200);
    const parsed = JSON.parse(spoofedRes.body) as { verification_uri?: string };
    expect(parsed.verification_uri).toContain("http://127.0.0.1:8794/");
    expect(parsed.verification_uri).not.toContain("spoofed.example.com");
  });

  it("Finding 15: openSqliteDatabase creates parent dir (0o700) and db files (0o600)", () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "bydel-f15-sqlite-"));
    try {
      const nestedDir = path.join(base, "private-db");
      const dbFile = path.join(nestedDir, "bydel.sqlite");
      const db = openSqliteDatabase(dbFile);
      db.sqlite.exec("CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);");
      db.sqlite.close();
      if (process.platform !== "win32") {
        const dirMode = statSync(nestedDir).mode & 0o777;
        if (dirMode !== 0o777) {
          expect(dirMode).toBe(0o700);
        }
        const fileMode = statSync(dbFile).mode & 0o777;
        if (fileMode !== 0o777) {
          expect(fileMode).toBe(0o600);
        }
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("Node client IP resolution and production rate-limit/lockout isolation", () => {
  it("resolves socket remote address when trustProxy=false and right-most X-Forwarded-For hop when trustProxy=true", () => {
    const h = new Headers({
      "x-forwarded-for": "198.51.100.1, 203.0.113.50",
      "cf-connecting-ip": "192.0.2.99",
    });

    // trustProxy=false ignores both forwarded headers and normalizes IPv4-mapped IPv6 remoteAddress
    expect(resolveNodeClientIp("::ffff:127.0.0.1", h, false)).toBe("127.0.0.1");
    expect(resolveNodeClientIp(undefined, h, false)).toBeNull();

    // trustProxy=true uses right-most X-Forwarded-For hop (ignoring spoofed left-most XFF and CF-Connecting-IP)
    expect(resolveNodeClientIp("10.0.0.1", h, true)).toBe("203.0.113.50");

    // trustProxy=true falls back to CF-Connecting-IP when X-Forwarded-For is absent
    const cfOnly = new Headers({ "cf-connecting-ip": "192.0.2.99" });
    expect(resolveNodeClientIp("10.0.0.1", cfOnly, true)).toBe("192.0.2.99");

    // trustProxy=true falls back to socket peer when neither header is present
    expect(resolveNodeClientIp("::ffff:198.51.100.7", new Headers(), true)).toBe("198.51.100.7");

    // resolveNodeForwardedProto: ignored when trustProxy=false; right-most value when trustProxy=true
    const protoHeaders = new Headers({ "x-forwarded-proto": "http, https" });
    expect(resolveNodeForwardedProto(protoHeaders, false)).toBeUndefined();
    expect(resolveNodeForwardedProto(protoHeaders, true)).toBe("https");
    expect(resolveNodeForwardedProto(new Headers({ "x-forwarded-proto": "https, http" }), true)).toBe("http");
    expect(resolveNodeForwardedProto(new Headers({ "x-forwarded-proto": "ftp" }), true)).toBeUndefined();
  });

  it("isolates per-IP admin login lockout in ENVIRONMENT=production with TRUST_PROXY=true and blocks CF-Connecting-IP spoofing", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bydel-node-ip-test-"));
    const running = await startNodeServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: path.join(tmpDir, "bydel.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
      publicDir: PUBLIC_DIR,
      cronIntervalMs: 0,
      trustProxy: true,
      processEnv: {
        ENVIRONMENT: "production",
        SESSION_SECRET: "0123456789abcdef0123456789abcdef",
        MANAGE_SECRET: "abcdef0123456789abcdef0123456789",
        SECRETS_KEY: "fedcba9876543210fedcba9876543210",
        MAIL_MODE: "outbox",
        SITE_ORIGIN: "https://mail.example.com",
      },
    });
    try {
      // Client A sends 5 failed logins while trying to spoof CF-Connecting-IP and left-most X-Forwarded-For
      let lockedRes: Response | null = null;
      for (let i = 0; i < 6; i++) {
        const res = await fetch(`${running.origin}/api/admin/login`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": `192.0.2.${i + 1}`,
            "x-forwarded-for": `198.51.100.${i + 10}, 203.0.113.10`,
          },
          body: JSON.stringify({ password: "wrong-password" }),
        });
        if (res.status === 429) {
          lockedRes = res;
          break;
        }
      }
      expect(lockedRes?.status).toBe(429);

      // Client B (distinct right-most X-Forwarded-For) is NOT locked out and can sign in cleanly
      const clientBRes = await fetch(`${running.origin}/api/admin/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.20",
        },
        body: JSON.stringify({ password: running.setupCode }),
      });
      expect(clientBRes.status).toBe(200);
    } finally {
      await running.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("refuses symlinks in publicDir that resolve outside the assets root", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bydel-assets-symlink-"));
    try {
      const publicDir = path.join(tmpDir, "public");
      const outsideDir = path.join(tmpDir, "outside");
      mkdirSync(publicDir);
      mkdirSync(outsideDir);
      writeFileSync(path.join(publicDir, "hello.txt"), "safe content", "utf8");
      writeFileSync(path.join(outsideDir, "secret.txt"), "top secret", "utf8");
      writeFileSync(path.join(outsideDir, "index.html"), "<h1>secret index</h1>", "utf8");

      // Symlink pointing outside the assets root (both direct file and directory)
      symlinkSync(path.join(outsideDir, "secret.txt"), path.join(publicDir, "leak.txt"));
      symlinkSync(outsideDir, path.join(publicDir, "leak-dir"));
      // Symlink staying inside the assets root should still work
      symlinkSync(path.join(publicDir, "hello.txt"), path.join(publicDir, "alias.txt"));

      const assets = createAssetsFetcher(publicDir);

      const safeRes = await assets.fetch("http://127.0.0.1/hello.txt");
      expect(safeRes.status).toBe(200);
      expect(await safeRes.text()).toBe("safe content");

      const insideAlias = await assets.fetch("http://127.0.0.1/alias.txt");
      expect(insideAlias.status).toBe(200);
      expect(await insideAlias.text()).toBe("safe content");

      const leakFile = await assets.fetch("http://127.0.0.1/leak.txt");
      expect(leakFile.status).toBe(404);

      const leakDir = await assets.fetch("http://127.0.0.1/leak-dir");
      expect(leakDir.status).toBe(404);

      const leakDirIndex = await assets.fetch("http://127.0.0.1/leak-dir/index.html");
      expect(leakDirIndex.status).toBe(404);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("F2 (Node): /setup/* assets carry security headers before setup and return 410 after setup", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bydel-node-setup-lock-"));
    const running = await startNodeServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: path.join(tmpDir, "bydel.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
      publicDir: PUBLIC_DIR,
      cronIntervalMs: 0,
      processEnv: {
        ENVIRONMENT: "development",
        SESSION_SECRET: "0123456789abcdef0123456789abcdef",
        MANAGE_SECRET: "abcdef0123456789abcdef0123456789",
        SECRETS_KEY: "fedcba9876543210fedcba9876543210",
        MAIL_MODE: "outbox",
      },
    });
    try {
      const preIndex = await fetch(`${running.origin}/setup/index.html`);
      expect(preIndex.status).toBe(200);
      expect(preIndex.headers.get("x-frame-options")).toBe("DENY");
      expect(preIndex.headers.get("cache-control")).toBe("no-store");
      expect(preIndex.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(preIndex.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");

      const preJs = await fetch(`${running.origin}/setup/setup.js`);
      expect(preJs.status).toBe(200);
      expect(preJs.headers.get("x-frame-options")).toBe("DENY");
      expect(preJs.headers.get("cache-control")).toBe("no-store");

      const badTok = await fetch(`${running.origin}/setup/index.html?token=invalid`);
      expect(badTok.status).toBe(403);
      expect(badTok.headers.get("x-frame-options")).toBe("DENY");

      // Mark setup complete directly in SQLite
      await running.db
        .prepare("UPDATE instance SET setup_done_at = ? WHERE id = (SELECT id FROM instance LIMIT 1)")
        .bind("2026-12-14T00:00:00.000Z")
        .run();

      for (const p of ["/setup", "/setup/", "/setup/index.html", "/setup/setup.js"]) {
        const res = await fetch(`${running.origin}${p}`);
        expect(res.status).toBe(410);
        expect(res.headers.get("x-frame-options")).toBe("DENY");
        expect(res.headers.get("cache-control")).toBe("no-store");
      }
    } finally {
      await running.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("3g (Node): setup page and script come from the Worker (public/ has no setup files) and control files are never served", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bydel-node-setup-worker-"));
    const running = await startNodeServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: path.join(tmpDir, "bydel.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
      publicDir: PUBLIC_DIR,
      cronIntervalMs: 0,
      processEnv: {
        ENVIRONMENT: "development",
        SESSION_SECRET: "0123456789abcdef0123456789abcdef",
        MANAGE_SECRET: "abcdef0123456789abcdef0123456789",
        SECRETS_KEY: "fedcba9876543210fedcba9876543210",
        MAIL_MODE: "outbox",
      },
    });
    try {
      // The static assets directory no longer contains the setup page, so only the Worker can answer it.
      const assets = createAssetsFetcher(PUBLIC_DIR);
      for (const p of ["/setup/", "/setup/index.html", "/setup/setup.js", "/_headers"]) {
        expect((await assets.fetch(`http://127.0.0.1${p}`)).status, `assets ${p}`).toBe(404);
      }

      for (const p of ["/setup", "/setup/", "/setup/index.html"]) {
        const res = await fetch(`${running.origin}${p}`);
        expect(res.status, p).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/html");
        expect(res.headers.get("x-frame-options")).toBe("DENY");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(await res.text()).toContain("/setup/setup.js");
      }

      const script = await fetch(`${running.origin}/setup/setup.js`);
      expect(script.status).toBe(200);
      expect(script.headers.get("content-type")).toContain("application/javascript");
      expect(await script.text()).toContain('const API = "/api/admin"');

      expect((await fetch(`${running.origin}/_headers`)).status).toBe(404);

      await running.db
        .prepare("UPDATE instance SET setup_done_at = ? WHERE id = (SELECT id FROM instance LIMIT 1)")
        .bind("2026-12-15T00:00:00.000Z")
        .run();
      for (const p of ["/setup", "/setup/", "/setup/index.html", "/setup/setup.js"]) {
        const res = await fetch(`${running.origin}${p}`);
        expect(res.status, `after setup ${p}`).toBe(410);
        expect(res.headers.get("x-frame-options")).toBe("DENY");
      }
    } finally {
      await running.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("F4 (Node): honours right-most X-Forwarded-Proto only when trustProxy=true and drops odd client ports in Host", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bydel-node-f4-"));
    const running = await startNodeServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: path.join(tmpDir, "bydel.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
      publicDir: PUBLIC_DIR,
      cronIntervalMs: 0,
      trustProxy: true,
      processEnv: {
        ENVIRONMENT: "production",
        SESSION_SECRET: "0123456789abcdef0123456789abcdef",
        MANAGE_SECRET: "abcdef0123456789abcdef0123456789",
        SECRETS_KEY: "fedcba9876543210fedcba9876543210",
        MAIL_MODE: "outbox",
        SITE_ORIGIN: "https://mail.example.com",
      },
    });
    try {
      // Register a custom project host
      await running.db
        .prepare("INSERT INTO project_hosts (host, project_id, is_primary) VALUES (?, ?, 1)")
        .bind("custom.example.com", "default")
        .run();

      // 1. Right-most X-Forwarded-Proto wins (client sent "http", trusted proxy appended "https")
      const protoRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: running.port,
            path: "/embed/v1.js",
            method: "GET",
            headers: {
              host: "mail.example.com",
              "x-forwarded-proto": "http, https",
            },
          },
          (res) => {
            let data = "";
            res.setEncoding("utf8");
            res.on("data", (c) => (data += c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(protoRes.status).toBe(200);
      expect(protoRes.body).toContain("https://mail.example.com");
      expect(protoRes.body).not.toContain("http://mail.example.com");

      // 2. Odd client port on configured host is dropped
      const configuredPortRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: running.port,
            path: "/embed/v1.js",
            method: "GET",
            headers: {
              host: "mail.example.com:9999",
              "x-forwarded-proto": "https",
            },
          },
          (res) => {
            let data = "";
            res.setEncoding("utf8");
            res.on("data", (c) => (data += c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(configuredPortRes.status).toBe(200);
      expect(configuredPortRes.body).toContain("https://mail.example.com");
      expect(configuredPortRes.body).not.toContain(":9999");

      // 3. Odd client port on registered custom project host is dropped
      const customPortRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: running.port,
            path: "/embed/v1.js",
            method: "GET",
            headers: {
              host: "custom.example.com:9999",
              "x-forwarded-proto": "https",
            },
          },
          (res) => {
            let data = "";
            res.setEncoding("utf8");
            res.on("data", (c) => (data += c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(customPortRes.status).toBe(200);
      expect(customPortRes.body).toContain("https://custom.example.com");
      expect(customPortRes.body).not.toContain(":9999");
    } finally {
      await running.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("F6 (Node): production without SITE_ORIGIN falls back to the loopback origin instead of trusting Host", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bydel-node-f6-"));
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    let running: RunningNodeServer;
    try {
      running = await startNodeServer({
        host: "127.0.0.1",
        port: 0,
        dbPath: path.join(tmpDir, "bydel.sqlite"),
        migrationsDir: MIGRATIONS_DIR,
        publicDir: PUBLIC_DIR,
        cronIntervalMs: 0,
        processEnv: {
          ENVIRONMENT: "production",
          SESSION_SECRET: "0123456789abcdef0123456789abcdef",
          MANAGE_SECRET: "abcdef0123456789abcdef0123456789",
          SECRETS_KEY: "fedcba9876543210fedcba9876543210",
          MAIL_MODE: "outbox",
        },
      });
    } catch (err) {
      console.warn = originalWarn;
      throw err;
    }
    try {
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: running.port,
            path: "/embed/v1.js",
            method: "GET",
            headers: { host: "evil.attacker.example" },
          },
          (response) => {
            let data = "";
            response.setEncoding("utf8");
            response.on("data", (chunk) => (data += chunk));
            response.on("end", () => resolve({ status: response.statusCode ?? 0, body: data }));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(res.status).toBe(200);
      expect(res.body).toContain(running.origin);
      expect(res.body).not.toContain("evil.attacker.example");
      expect(warnings.some((line) => line.includes("SITE_ORIGIN"))).toBe(true);
    } finally {
      console.warn = originalWarn;
      await running.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("F5: ignores SITE_ORIGIN with userinfo, path, query, or fragment in Node request origin resolution", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bydel-node-f5-"));
    const running = await startNodeServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: path.join(tmpDir, "bydel.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
      publicDir: PUBLIC_DIR,
      cronIntervalMs: 0,
      processEnv: {
        ENVIRONMENT: "development",
        SESSION_SECRET: "0123456789abcdef0123456789abcdef",
        MANAGE_SECRET: "abcdef0123456789abcdef0123456789",
        SECRETS_KEY: "fedcba9876543210fedcba9876543210",
        MAIL_MODE: "outbox",
        SITE_ORIGIN: "https://bydel.example.com@attacker.example/base?x=1#frag",
      },
    });
    try {
      const res = await fetch(`${running.origin}/api/admin/cli-auth/device/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Node F5", scope: "read" }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { verification_uri: string };
      expect(body.verification_uri).not.toContain("attacker.example");
      expect(body.verification_uri.startsWith(running.origin)).toBe(true);
    } finally {
      await running.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("N1: rejects non-canonical /admin/*, preview-frame, and /setup/* paths with security headers on Node runtime", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bydel-node-n1-"));
    const running = await startNodeServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: path.join(tmpDir, "bydel.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
      publicDir: PUBLIC_DIR,
      cronIntervalMs: 0,
      processEnv: {
        ENVIRONMENT: "development",
        SESSION_SECRET: "0123456789abcdef0123456789abcdef",
        MANAGE_SECRET: "abcdef0123456789abcdef0123456789",
        SECRETS_KEY: "fedcba9876543210fedcba9876543210",
        MAIL_MODE: "outbox",
      },
    });
    const rawGet = (reqPath: string) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: running.port, path: reqPath, method: "GET" },
          (res) => {
            let data = "";
            res.setEncoding("utf8");
            res.on("data", (c) => (data += c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
          },
        );
        req.on("error", reject);
        req.end();
      });

    try {
      // Canonical admin + preview-frame + setup still work with full headers
      const adminOk = await rawGet("/admin/");
      expect(adminOk.status).toBe(200);
      expect(adminOk.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(adminOk.headers["x-frame-options"]).toBe("DENY");

      const previewOk = await rawGet("/admin/preview-frame.html");
      expect(previewOk.status).toBe(200);
      expect(previewOk.headers["content-security-policy"]).toContain("script-src 'none'");
      expect(previewOk.headers["x-frame-options"]).toBe("SAMEORIGIN");

      const setupOk = await rawGet("/setup/index.html");
      expect(setupOk.status).toBe(200);
      expect(setupOk.headers["content-security-policy"]).toContain("frame-ancestors 'none'");

      // Non-canonical admin paths must all be rejected (404) with admin security headers
      const nonCanonicalAdmin = [
        "//admin/",
        "//admin/index.html",
        "/%61dmin/",
        "/%61dmin/index.html",
        "/admin//x",
        "/./admin/",
        "/./admin/index.html",
        "/admin/%2e%2e/",
        "/admin/%2e%2e/admin/index.html",
      ];
      for (const p of nonCanonicalAdmin) {
        const res = await rawGet(p);
        expect(res.status, `path=${p}`).toBe(404);
        expect(res.headers["content-security-policy"], `csp for ${p}`).toContain("frame-ancestors 'none'");
        expect(res.headers["x-frame-options"], `xfo for ${p}`).toBe("DENY");
        expect(res.headers["x-content-type-options"], `nosniff for ${p}`).toBe("nosniff");
        expect(res.headers["cache-control"], `cache-control for ${p}`).toBe("no-store");
      }

      // Non-canonical preview-frame variants must be rejected (404) with EMAIL_PREVIEW_CSP
      for (const p of [
        "/%61dmin/preview-frame.html",
        "//admin/preview-frame.html",
        "/./admin/preview-frame.html",
        "/admin//preview-frame.html",
      ]) {
        const res = await rawGet(p);
        expect(res.status, `path=${p}`).toBe(404);
        expect(res.headers["content-security-policy"], `csp for ${p}`).toContain("script-src 'none'");
      }

      // Non-canonical /setup variants before AND after setup_done_at
      const nonCanonicalSetup = [
        "//setup/",
        "//setup/index.html",
        "/%73etup/index.html",
        "/setup//setup.js",
        "/./setup/index.html",
        "/setup/%2e%2e/setup/setup.js",
      ];
      for (const p of nonCanonicalSetup) {
        const res = await rawGet(p);
        expect(res.status, `pre-setup path=${p}`).toBe(404);
        expect(res.headers["content-security-policy"], `pre-setup csp for ${p}`).toContain("frame-ancestors 'none'");
      }

      await running.db
        .prepare("UPDATE instance SET setup_done_at = ? WHERE id = (SELECT id FROM instance LIMIT 1)")
        .bind("2026-12-15T00:00:00.000Z")
        .run();

      const setupLocked = await rawGet("/setup/index.html");
      expect(setupLocked.status).toBe(410);
      expect(setupLocked.headers["content-security-policy"]).toContain("frame-ancestors 'none'");

      for (const p of nonCanonicalSetup) {
        const res = await rawGet(p);
        expect(res.status, `post-setup path=${p}`).toBe(404);
        expect(res.headers["content-security-policy"], `post-setup csp for ${p}`).toContain("frame-ancestors 'none'");
      }

      // Direct createAssetsFetcher defense in depth: rejects non-canonical paths
      const assets = createAssetsFetcher(PUBLIC_DIR);
      for (const p of ["//admin/index.html", "/%61dmin/index.html", "/admin//index.html"]) {
        const assetRes = await assets.fetch(`http://127.0.0.1${p}`);
        expect(assetRes.status, `assets path=${p}`).toBe(404);
      }
    } finally {
      await running.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("migration 0021 moves recovery codes from the old settings JSON into admin_recovery_codes", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE instance (schema_version INTEGER); INSERT INTO instance VALUES (20);");
      db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run("admin_totp_recovery_hashes", JSON.stringify(["hash-a", "hash-b", ""]));
      db.exec(readFileSync(path.join(MIGRATIONS_DIR, "0021_atomic_totp_recovery.sql"), "utf8"));
      const rows = db.prepare("SELECT hash FROM admin_recovery_codes ORDER BY hash").all() as { hash: string }[];
      expect(rows.map((r) => r.hash)).toEqual(["hash-a", "hash-b"]);
      expect(db.prepare("SELECT count(*) AS c FROM settings WHERE key = 'admin_totp_recovery_hashes'").get()).toEqual({ c: 0 });
    } finally {
      db.close();
    }
  });
});
