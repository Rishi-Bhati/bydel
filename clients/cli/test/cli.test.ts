import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { runCli } from "../src/cli.js";
import { loadCredentials, saveCredentials } from "../src/credentials.js";

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Browser-PKCE tests must not depend on the ambient shell. Inside an SSH session the CLI
 * defaults `login` to the device-code flow, so strip the SSH variables and pass `--browser`
 * (Finding 10, security audit 3).
 */
function loginEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const env = { ...process.env, ...extra };
  delete env.SSH_CONNECTION;
  delete env.SSH_TTY;
  delete env.SSH_CLIENT;
  return env;
}

describe("22.3 bydel CLI", () => {
  let server: Server;
  let baseUrl: string;
  let tempDir: string;
  let credFile: string;
  const issuedToken = "bydel_at_fake_token_0123456789abcdef0123456789";
  let lastAuthChallenge = "";
  let lastAuthState = "";
  let lastRedirectUri = "";
  let devicePolls = 0;
  let lastDraftRequest: Record<string, unknown> = {};
  let lastSequenceRequest: Record<string, unknown> = {};
  const seenDraftKeys = new Set<string>();

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "bydel-cli-test-"));
    credFile = join(tempDir, "credentials.json");

    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      const send = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };

      // PKCE exchange
      if (url.pathname === "/api/admin/cli-auth/exchange" && req.method === "POST") {
        const expected = b64url(createHash("sha256").update(String(body.code_verifier)).digest());
        if (
          body.code === "one-time-code" &&
          body.state === lastAuthState &&
          body.redirect_uri === lastRedirectUri &&
          expected === lastAuthChallenge
        ) {
          return send(200, {
            ok: true,
            token: issuedToken,
            record: { label: "CLI Test", scope: "draft", project_id: null },
          });
        }
        return send(400, { ok: false, error: "invalid_code_verifier" });
      }

      // Device flow
      if (url.pathname === "/api/admin/cli-auth/device/start" && req.method === "POST") {
        devicePolls = 0;
        return send(200, {
          ok: true,
          device_code: "dev-code-123",
          user_code: "ABCD-EFGH",
          verification_uri: `${baseUrl}/admin/cli-auth`,
          verification_uri_complete: `${baseUrl}/admin/cli-auth?user_code=ABCD-EFGH`,
          expires_in: 600,
          interval: 1,
        });
      }
      if (url.pathname === "/api/admin/cli-auth/device/poll" && req.method === "POST") {
        devicePolls += 1;
        if (devicePolls === 1) {
          return send(202, { ok: false, error: "authorization_pending", interval: 1 });
        }
        return send(200, {
          ok: true,
          token: issuedToken,
          record: { label: "Device CLI", scope: "read", project_id: "alpha" },
        });
      }

      // Require Bearer auth for all other admin endpoints
      const authHeader = req.headers.authorization ?? "";
      const readToken = "bydel_at_fake_read_token_0123456789abcdef0123";
      const isReadToken = authHeader === `Bearer ${readToken}`;
      if (authHeader !== `Bearer ${issuedToken}` && !isReadToken) {
        return send(401, { ok: false, error: "unauthorized" });
      }

      if (url.pathname === "/api/admin/whoami") {
        return send(200, {
          ok: true,
          auth: "token",
          scope: "draft",
          project_id: null,
          label: "CLI Test",
          prefix: issuedToken.slice(0, 16),
          instance: { id: "inst-1", name: "Test Bydel", schema_version: 16 },
        });
      }
      if (url.pathname === "/api/admin/logout") return send(200, { ok: true, revoked: true });
      if (url.pathname === "/api/admin/projects" && req.method === "GET") {
        return send(200, {
          ok: true,
          rows: [{ id: "alpha", name: "Alpha", status: "active", counts: { subscribed: 12 } }],
        });
      }
      if (url.pathname === "/api/admin/projects/alpha" && req.method === "GET") {
        return send(200, {
          ok: true,
          project: {
            id: "alpha",
            name: "Alpha",
            status: "active",
            effective_confirmation_summary: {
              website: "Website signups: confirmation email, default",
              hosted_page: "Hosted page signups: confirmation email, default",
              app: "App signups: confirmation email, default",
              api: "API signups: confirmation email, default",
            },
          },
        });
      }
      if (url.pathname === "/api/admin/connections" && req.method === "GET") {
        return send(200, {
          ok: true,
          rows: [{ id: "outbox-1", adapter: "outbox", label: "Outbox", is_default: true, status: "active" }],
        });
      }
      if (url.pathname === "/api/admin/projects/alpha/senders") {
        return send(200, {
          ok: true,
          rows: [{ id: "news", label: "News", from_name: "Alpha", from_address: "news@example.com", check_status: "ok" }],
        });
      }
      if (url.pathname === "/api/admin/projects/alpha/categories") {
        return send(200, { ok: true, rows: [{ id: "updates", type: "topic", label: "Updates" }] });
      }
      if (url.pathname === "/api/admin/projects/alpha/subscribers" && req.method === "GET") {
        const all = [
          {
            id: "sub-1",
            email: "alice@example.com",
            name: "Alice",
            status: "subscribed",
            created_at: "2026-12-14T00:00:00Z",
          },
          {
            id: "sub-2",
            email: "bob@example.com",
            name: "Bob",
            status: "unsubscribed",
            created_at: "2026-12-14T01:00:00Z",
          },
        ];
        const status = url.searchParams.get("status");
        const q = (url.searchParams.get("query") ?? "").toLowerCase();
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "25", 10);
        const filtered = all
          .filter((r) => (!status || r.status === status))
          .filter((r) => (!q || r.email.toLowerCase().includes(q) || r.name.toLowerCase().includes(q)))
          .slice(0, limit);
        return send(200, { ok: true, page: 1, limit, total: filtered.length, rows: filtered });
      }
      if (url.pathname === "/api/admin/projects/alpha/subscribers" && req.method === "POST") {
        if (isReadToken) {
          return send(403, { ok: false, error: "insufficient_scope", required_scope: "admin" });
        }
        return send(201, { ok: true, id: "sub-new-1", email: body.email, name: body.name ?? null });
      }
      if (url.pathname.startsWith("/api/admin/projects/alpha/subscribers/") && req.method === "DELETE") {
        if (isReadToken) {
          return send(403, { ok: false, error: "insufficient_scope", required_scope: "admin" });
        }
        const id = decodeURIComponent(url.pathname.split("/").pop() ?? "");
        if (id === "sub-missing") {
          return send(404, { ok: false, error: "not_found" });
        }
        return send(200, { ok: true, id, deleted: true });
      }
      if (url.pathname === "/api/admin/projects/alpha/campaigns" && req.method === "POST") {
        return send(201, { ok: true, campaign: { id: "camp-1", subject: body.subject, status: "draft" } });
      }
      if (url.pathname === "/api/admin/campaign-drafts" && req.method === "POST") {
        lastDraftRequest = body;
        const key = typeof body.idempotency_key === "string" ? body.idempotency_key : "";
        const replay = key !== "" && seenDraftKeys.has(key);
        if (key) seenDraftKeys.add(key);
        return send(replay ? 200 : 201, {
          ok: true,
          created: !replay,
          id: "camp-1",
          campaign: { id: "camp-1", subject: body.subject, status: "draft" },
        });
      }
      if (url.pathname === "/api/admin/projects/alpha/campaigns/camp-1/preview") {
        return send(200, { ok: true, html: "<p>Preview</p>", text: "Preview" });
      }
      if (url.pathname === "/api/admin/projects/alpha/campaigns/camp-1/test") {
        return send(200, { ok: true, sent: true, to: body.to });
      }
      if (url.pathname === "/api/admin/projects/alpha/campaigns/camp-1/queue") {
        return send(200, { ok: true, queued: true, total: 12, allow_empty: body?.allow_empty === true });
      }
      if (url.pathname === "/api/admin/projects/alpha/campaigns/camp-1/cancel") {
        return send(200, { ok: true, cancelled: true });
      }
      if (url.pathname === "/api/admin/projects/alpha/sequences" && req.method === "POST") {
        lastSequenceRequest = body;
        return send(201, {
          ok: true,
          sequence: { id: "seq-1", name: body.name, trigger: body.trigger, status: body.status ?? "draft" },
          steps: body.steps ?? [],
        });
      }
      if (url.pathname === "/api/admin/projects/alpha/sequences") {
        return send(200, { ok: true, rows: [{ id: "seq-1", name: "Welcome", trigger: "signup", status: "draft" }] });
      }
      if (url.pathname === "/api/admin/email/overview") {
        return send(200, { ok: true, current: { sent: 10, delivered: 9, bounced: 1, complained: 0, failed: 0 } });
      }
      if (url.pathname === "/api/admin/email/problems") {
        return send(200, { ok: true, count: 0, problems: {} });
      }
      if (url.pathname === "/api/admin/email/messages") {
        return send(200, {
          ok: true,
          rows: [{ id: "msg-1", project_id: "alpha", status: "delivered", to_address: "a@example.com", subject: "Hi" }],
        });
      }
      if (url.pathname === "/api/admin/config/export") {
        return send(200, { ok: true, version: 1, projects: [{ id: "alpha" }] });
      }
      if (url.pathname === "/api/admin/config/import") {
        return send(200, { ok: true, dry_run: body.dry_run === true });
      }
      return send(404, { ok: false, error: "not_found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("logs in via browser PKCE callback and saves credentials with mode 0600", async () => {
    const out: string[] = [];
    const code = await runCli(["login", baseUrl, "--browser", "--json"], {
      stdout: (s) => out.push(s),
      stderr: () => {},
      env: loginEnv({ BYDEL_CREDENTIALS_PATH: credFile }),
      openBrowser: async (authUrl) => {
        const u = new URL(authUrl);
        lastRedirectUri = u.searchParams.get("redirect_uri")!;
        lastAuthState = u.searchParams.get("state")!;
        lastAuthChallenge = u.searchParams.get("code_challenge")!;
        const cb = `${lastRedirectUri}?code=one-time-code&state=${encodeURIComponent(lastAuthState)}`;
        const res = await fetch(cb);
        assert.equal(res.status, 200);
      },
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(out.join("\n")) as { ok: boolean; scope: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.scope, "draft");

    const mode = statSync(credFile).mode & 0o777;
    // On POSIX filesystems (ext4/tmpfs/APFS), credentials.json must be mode 0600.
    // Non-POSIX mounts (e.g. NTFS/exFAT returning 0777) do not store UNIX permission bits.
    if (mode !== 0o777) {
      assert.equal(mode, 0o600);
    }
    const saved = loadCredentials(credFile);
    assert.equal(saved?.token, issuedToken);
  });

  it("Finding 10: --browser forces the browser PKCE flow even inside an SSH session", async () => {
    const sshCredFile = join(tempDir, "ssh-credentials.json");
    let opened = false;
    const code = await runCli(["login", baseUrl, "--browser", "--json"], {
      stdout: () => {},
      stderr: () => {},
      env: {
        ...process.env,
        BYDEL_CREDENTIALS_PATH: sshCredFile,
        SSH_CONNECTION: "203.0.113.5 40000 198.51.100.9 22",
        SSH_TTY: "/dev/pts/9",
        SSH_CLIENT: "203.0.113.5 40000 22",
      },
      openBrowser: async (authUrl) => {
        opened = true;
        const u = new URL(authUrl);
        lastRedirectUri = u.searchParams.get("redirect_uri")!;
        lastAuthState = u.searchParams.get("state")!;
        lastAuthChallenge = u.searchParams.get("code_challenge")!;
        const res = await fetch(
          `${lastRedirectUri}?code=one-time-code&state=${encodeURIComponent(lastAuthState)}`,
        );
        assert.equal(res.status, 200);
      },
    });
    assert.equal(opened, true);
    assert.equal(code, 0);
    assert.equal(loadCredentials(sshCredFile)?.token, issuedToken);
  });

  it("logs in via --no-browser device-code flow", async () => {
    const out: string[] = [];
    const code = await runCli(["login", baseUrl, "--no-browser", "--json"], {
      stdout: (s) => out.push(s),
      stderr: () => {},
      env: { ...process.env, SSH_CONNECTION: "", SSH_TTY: "", BYDEL_CREDENTIALS_PATH: credFile },
      sleep: async () => {},
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(out.join("\n")) as { ok: boolean; scope: string; project_id: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.scope, "read");
    assert.equal(parsed.project_id, "alpha");
    assert.equal(devicePolls, 2);
  });

  it("runs all CLI subcommands with --json and BYDEL_URL/BYDEL_TOKEN env overrides", async () => {
    const env = {
      ...process.env,
      BYDEL_CREDENTIALS_PATH: join(tempDir, "nonexistent.json"),
      BYDEL_URL: baseUrl,
      BYDEL_TOKEN: issuedToken,
    };

    const run = async (argv: string[]) => {
      const out: string[] = [];
      const exit = await runCli([...argv, "--json"], { stdout: (s) => out.push(s), stderr: () => {}, env });
      assert.equal(exit, 0, `Command failed: ${argv.join(" ")} -> ${out.join("\n")}`);
      return JSON.parse(out.join("\n")) as Record<string, unknown>;
    };

    assert.equal((await run(["whoami"])).scope, "draft");
    assert.equal(((await run(["projects"])).rows as unknown[]).length, 1);
    assert.equal(((await run(["connections"])).rows as unknown[]).length, 1);
    assert.equal(((await run(["senders", "-p", "alpha"])).rows as unknown[]).length, 1);
    assert.equal(((await run(["categories", "-p", "alpha"])).rows as unknown[]).length, 1);
    assert.equal(
      ((await run(["campaigns", "draft", "-p", "alpha", "--subject", "v1.0", "--body", "Hello"])).campaign as Record<string, unknown>).id,
      "camp-1",
    );
    assert.equal(lastDraftRequest.project, "alpha");
    assert.equal(lastDraftRequest.markdown, "Hello");
    assert.equal((await run(["campaigns", "preview", "camp-1", "-p", "alpha"])).text, "Preview");
    assert.equal((await run(["campaigns", "test", "camp-1", "-p", "alpha", "--to", "ops@example.com"])).sent, true);
    assert.equal((await run(["campaigns", "queue", "camp-1", "-p", "alpha"])).queued, true);
    assert.equal((await run(["campaigns", "queue", "camp-1", "-p", "alpha"])).allow_empty, false);
    assert.equal((await run(["campaigns", "queue", "camp-1", "--allow-empty", "-p", "alpha"])).allow_empty, true);
    assert.equal((await run(["campaigns", "cancel", "camp-1", "-p", "alpha"])).cancelled, true);
    assert.equal(((await run(["sequences", "-p", "alpha"])).rows as unknown[]).length, 1);
    assert.equal(((await run(["email", "overview"])).current as Record<string, unknown>).sent, 10);
    assert.equal((await run(["email", "problems"])).count, 0);
    assert.equal(((await run(["email", "logs"])).rows as unknown[]).length, 1);

    const exportFile = join(tempDir, "export.json");
    assert.equal((await run(["config", "export", "--out", exportFile])).ok, true);
    assert.equal((await run(["config", "import", exportFile])).dry_run, true);
    assert.equal((await run(["config", "import", exportFile, "--apply"])).dry_run, false);

    // Logout removes local credentials
    writeFileSync(credFile, JSON.stringify({ url: baseUrl, token: issuedToken }), { mode: 0o600 });
    const logoutOut: string[] = [];
    const logoutExit = await runCli(["logout", "--json"], {
      stdout: (s) => logoutOut.push(s),
      stderr: () => {},
      env: { ...process.env, SSH_CONNECTION: "", SSH_TTY: "", BYDEL_CREDENTIALS_PATH: credFile },
    });
    assert.equal(logoutExit, 0);
    assert.equal(loadCredentials(credFile), null);
  });

  it("drafts from a Markdown or HTML file with source URL and idempotency key", async () => {
    const env = {
      ...process.env,
      BYDEL_CREDENTIALS_PATH: join(tempDir, "nonexistent.json"),
      BYDEL_URL: baseUrl,
      BYDEL_TOKEN: issuedToken,
    };
    const run = async (argv: string[]) => {
      const out: string[] = [];
      const exit = await runCli([...argv, "--json"], { stdout: (s) => out.push(s), stderr: () => {}, env });
      assert.equal(exit, 0, `Command failed: ${argv.join(" ")} -> ${out.join("\n")}`);
      return JSON.parse(out.join("\n")) as Record<string, unknown>;
    };

    const mdPath = join(tempDir, "post.md");
    writeFileSync(mdPath, "## What's new\n\nShip notes.\n");
    const first = await run([
      "campaigns",
      "draft",
      "-p",
      "alpha",
      "--from-file",
      mdPath,
      "--subject",
      "What's new in 1.2",
      "--category",
      "updates",
      "--source-url",
      "https://example.com/blog/release-1.2",
      "--idempotency-key",
      "v1.2.0",
    ]);
    assert.equal(first.created, true);
    assert.equal(lastDraftRequest.markdown, "## What's new\n\nShip notes.\n");
    assert.equal(lastDraftRequest.source_url, "https://example.com/blog/release-1.2");
    assert.equal(lastDraftRequest.idempotency_key, "v1.2.0");
    assert.equal(lastDraftRequest.category, "updates");

    const replay = await run([
      "campaigns",
      "draft",
      "-p",
      "alpha",
      "--from-file",
      mdPath,
      "--subject",
      "What's new in 1.2",
      "--idempotency-key",
      "v1.2.0",
    ]);
    assert.equal(replay.created, false);

    const htmlPath = join(tempDir, "post.html");
    writeFileSync(htmlPath, "<h2>Fixes</h2><p>A <strong>faster</strong> sync.</p>");
    await run(["campaigns", "draft", "-p", "alpha", "--from-file", htmlPath, "--subject", "Fixes"]);
    assert.equal(lastDraftRequest.html, "<h2>Fixes</h2><p>A <strong>faster</strong> sync.</p>");
    assert.equal(lastDraftRequest.markdown, undefined);

    await run([
      "campaigns",
      "draft",
      "-p",
      "alpha",
      "--from-file",
      mdPath,
      "--format",
      "html",
      "--subject",
      "Forced HTML",
    ]);
    assert.equal(lastDraftRequest.html, "## What's new\n\nShip notes.\n");
  });

  it("launches Windows browsers via rundll32 without cmd.exe and rejects non-http(s) URLs", async () => {
    const { browserLaunchCommand } = await import("../src/login.js");
    const authUrl = "https://mail.example.com/admin/cli-auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A43210%2Fcallback&state=abc&label=a%26calc";
    const win = browserLaunchCommand(authUrl, "win32");
    assert.equal(win.command, "rundll32.exe");
    assert.deepEqual(win.args, ["url.dll,FileProtocolHandler", authUrl]);
    assert.notEqual(win.command, "cmd");

    const mac = browserLaunchCommand(authUrl, "darwin");
    assert.equal(mac.command, "open");
    assert.deepEqual(mac.args, [authUrl]);

    const linux = browserLaunchCommand(authUrl, "linux");
    assert.equal(linux.command, "xdg-open");
    assert.deepEqual(linux.args, [authUrl]);

    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "not a url", "ms-msdt:/id"]) {
      assert.throws(() => browserLaunchCommand(bad, "win32"), /Refusing to open/);
    }
  });

  it("refuses plaintext http:// to non-loopback hosts unless --insecure is passed and never follows redirects", async () => {
    const { BydelAdminClient, BydelApiError } = await import("../src/client.js");

    // Plaintext http:// to remote host rejected without --insecure
    assert.throws(
      () => new BydelAdminClient({ url: "http://mail.example.com", token: issuedToken }),
      /plaintext http:\/\//,
    );

    const errLines: string[] = [];
    const exitRefused = await runCli(
      ["whoami", "--url", "http://mail.example.com", "--token", issuedToken],
      {
        stdout: () => {},
        stderr: (s) => errLines.push(s),
        env: { ...process.env, BYDEL_CREDENTIALS_PATH: join(tempDir, "nonexistent.json") },
      },
    );
    assert.equal(exitRefused, 1);
    assert.match(errLines.join("\n"), /plaintext http:\/\//);

    // Loopback http:// allowed without --insecure
    const loopbackClient = new BydelAdminClient({ url: "http://localhost:8787", token: issuedToken });
    assert.equal(loopbackClient.baseUrl, "http://localhost:8787");
    const ipv6Loopback = new BydelAdminClient({ url: "http://[::1]:8787", token: issuedToken });
    assert.equal(ipv6Loopback.baseUrl, "http://[::1]:8787");

    // Remote http:// allowed with --insecure, and redirect: "manual" blocks 3xx redirects
    let seenRedirectMode: string | undefined;
    const redirectClient = new BydelAdminClient({
      url: "http://mail.example.com",
      token: issuedToken,
      insecure: true,
      fetch: async (_input, init) => {
        seenRedirectMode = init?.redirect;
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.com/steal" },
        });
      },
    });
    await assert.rejects(
      () => redirectClient.whoami(),
      (err: unknown) => {
        assert.ok(err instanceof BydelApiError);
        assert.equal(err.status, 302);
        assert.equal(err.code, "unexpected_redirect");
        return true;
      },
    );
    assert.equal(seenRedirectMode, "manual");
  });

  it("says in the server's words what to do about a refused change", async () => {
    const { BydelAdminClient } = await import("../src/client.js");
    const answer = (body: unknown) =>
      new BydelAdminClient({
        url: "http://localhost:8787",
        token: issuedToken,
        fetch: async () =>
          new Response(JSON.stringify(body), { status: 400, headers: { "content-type": "application/json" } }),
      }).importConfig({ version: 1 }, false);
    const message = 'Base URL now points to another host. Enter "API key" again, so the saved one is not sent there.';
    await assert.rejects(
      answer({ ok: false, error: "invalid_import", problems: [{ path: "connections[0].settings", code: "secret_required_again", message }] }),
      (err: Error) => {
        assert.ok(err.message.includes(`connections[0].settings: ${message}`), err.message);
        return true;
      },
    );
    await assert.rejects(answer({ ok: false, error: "invalid_import" }), {
      message: "Bydel API error (400): invalid_import",
    });
  });

  it("Finding 14: stray /callback?state=wrong probe does not abort an in-flight browser login", async () => {
    const strayCredFile = join(tempDir, "stray-credentials.json");
    let strayStatus = 0;
    const code = await runCli(["login", baseUrl, "--browser", "--json"], {
      stdout: () => {},
      stderr: () => {},
      env: loginEnv({ BYDEL_CREDENTIALS_PATH: strayCredFile }),
      openBrowser: async (authUrl) => {
        const u = new URL(authUrl);
        lastAuthChallenge = u.searchParams.get("code_challenge") ?? "";
        lastAuthState = u.searchParams.get("state") ?? "";
        lastRedirectUri = u.searchParams.get("redirect_uri") ?? "";
        // First send a stray callback with a wrong state — must get 400 and NOT abort login
        const badRes = await fetch(
          `${lastRedirectUri}?code=bogus&state=definitely-wrong-state`,
        );
        strayStatus = badRes.status;
        // Now complete the real login with the matching state
        const okRes = await fetch(
          `${lastRedirectUri}?code=one-time-code&state=${encodeURIComponent(lastAuthState)}`,
        );
        assert.equal(okRes.status, 200);
      },
    });
    assert.equal(strayStatus, 400);
    assert.equal(code, 0);
    const saved = loadCredentials(strayCredFile);
    assert.equal(saved?.token, issuedToken);
  });

  it("Finding 14: saveCredentials writes atomically with 0o600 permissions and no leftover temp files", () => {
    const atomicDir = mkdtempSync(join(tmpdir(), "bydel-atomic-cred-"));
    try {
      const target = join(atomicDir, "credentials.json");
      saveCredentials({ url: "https://example.com", token: "tok_atomic_1" }, target);
      saveCredentials({ url: "https://example.com", token: "tok_atomic_2" }, target);
      assert.equal(loadCredentials(target)?.token, "tok_atomic_2");
      const mode = statSync(target).mode & 0o777;
      if (process.platform !== "win32" && mode !== 0o777) {
        assert.equal(mode, 0o600);
      }
      assert.deepEqual(readdirSync(atomicDir), ["credentials.json"]);
    } finally {
      rmSync(atomicDir, { recursive: true, force: true });
    }
  });

  it("Finding 14: admin email drawer uses emailPreviewFrame instead of raw srcdoc iframe", () => {
    const src = readFileSync(
      join(import.meta.dirname, "../../../../public/admin/screens-email.js"),
      "utf8",
    );
    assert.match(src, /emailPreviewFrame\(/);
    assert.doesNotMatch(src, /srcdoc\s*:/);
  });

  it("Finding 15: CLI help marks --token as discouraged", async () => {
    const out: string[] = [];
    const code = await runCli(["--help"], {
      stdout: (line) => out.push(line),
      stderr: () => {},
    });
    assert.equal(code, 0);
    const help = out.join("\n");
    assert.match(help, /--token.*discouraged/i);
  });

  it("formats nested objects in projects get human output and --json (B6)", async () => {
    const env = {
      ...process.env,
      BYDEL_CREDENTIALS_PATH: join(tempDir, "nonexistent.json"),
      BYDEL_URL: baseUrl,
      BYDEL_TOKEN: issuedToken,
    };

    const humanOut: string[] = [];
    const humanExit = await runCli(["projects", "get", "alpha"], {
      stdout: (s) => humanOut.push(s),
      stderr: () => {},
      env,
    });
    assert.equal(humanExit, 0);
    const rendered = humanOut.join("\n");
    assert.ok(!rendered.includes("[object Object]"), `Unexpected [object Object] in:\n${rendered}`);
    assert.ok(rendered.includes("website: Website signups: confirmation email, default"));
    assert.ok(rendered.includes("api: API signups: confirmation email, default"));

    const jsonOut: string[] = [];
    const jsonExit = await runCli(["projects", "get", "alpha", "--json"], {
      stdout: (s) => jsonOut.push(s),
      stderr: () => {},
      env,
    });
    assert.equal(jsonExit, 0);
    const parsed = JSON.parse(jsonOut.join("\n")) as {
      ok: boolean;
      project: { id: string; effective_confirmation_summary: Record<string, string> };
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.project.id, "alpha");
    assert.equal(
      parsed.project.effective_confirmation_summary.website,
      "Website signups: confirmation email, default",
    );
  });

  it("sequences create defaults trigger to confirmed, validates triggers, and requires at least one step (B7)", async () => {
    const env = {
      ...process.env,
      BYDEL_CREDENTIALS_PATH: join(tempDir, "nonexistent.json"),
      BYDEL_URL: baseUrl,
      BYDEL_TOKEN: issuedToken,
    };

    // Missing steps -> exits 1 with guidance
    const errNoSteps: string[] = [];
    const exitNoSteps = await runCli(["sequences", "create", "--name", "Welcome", "-p", "alpha"], {
      stdout: () => {},
      stderr: (s) => errNoSteps.push(s),
      env,
    });
    assert.equal(exitNoSteps, 1);
    assert.ok(errNoSteps.join("\n").includes("At least one step is required"));

    // Invalid trigger "signup" -> exits 1 with valid triggers list
    const errBadTrig: string[] = [];
    const exitBadTrig = await runCli(
      ["sequences", "create", "--name", "Welcome", "--trigger", "signup", "--subject", "Hi", "--body", "Hello", "-p", "alpha"],
      { stdout: () => {}, stderr: (s) => errBadTrig.push(s), env },
    );
    assert.equal(exitBadTrig, 1);
    assert.ok(errBadTrig.join("\n").includes("confirmed"));

    // Default trigger ("confirmed") + inline single step
    const outInline: string[] = [];
    const exitInline = await runCli(
      ["sequences", "create", "--name", "Welcome", "--subject", "Welcome!", "--body", "Glad you joined.", "--delay", "60", "-p", "alpha", "--json"],
      { stdout: (s) => outInline.push(s), stderr: () => {}, env },
    );
    assert.equal(exitInline, 0);
    assert.equal(lastSequenceRequest.trigger, "confirmed");
    assert.deepEqual(lastSequenceRequest.steps, [
      { delay_minutes: 60, category_id: "updates", subject: "Welcome!", body_md: "Glad you joined." },
    ]);

    // Multi-step via --steps-file
    const stepsPath = join(tempDir, "steps.json");
    writeFileSync(
      stepsPath,
      JSON.stringify([
        { delay_minutes: 0, category_id: "updates", subject: "Day 0", body_md: "Step 1" },
        { delay_minutes: 1440, category_id: "updates", subject: "Day 1", body_md: "Step 2" },
      ]),
    );
    const outFile: string[] = [];
    const exitFile = await runCli(
      ["sequences", "create", "--name", "Onboarding", "--trigger", "manual", "--steps-file", stepsPath, "-p", "alpha"],
      { stdout: (s) => outFile.push(s), stderr: () => {}, env },
    );
    assert.equal(exitFile, 0);
    assert.equal(lastSequenceRequest.trigger, "manual");
    assert.equal((lastSequenceRequest.steps as unknown[]).length, 2);
    assert.ok(outFile.join("\n").includes("2 steps"));
  });

  it("F10: saveCredentials tightens pre-existing permissive directory mode to 0o700 and refuses symlinked parent dirs", () => {
    const baseDir = mkdtempSync(join(tmpdir(), "bydel-f10-cred-"));
    try {
      // 1. Pre-existing 0o755 directory is tightened to 0o700
      const looseDir = join(baseDir, "loose");
      mkdirSync(looseDir, { mode: 0o755 });
      if (process.platform !== "win32") {
        chmodSync(looseDir, 0o755);
      }
      const target = join(looseDir, "credentials.json");
      saveCredentials({ url: "https://example.com", token: "tok_f10" }, target);
      assert.equal(loadCredentials(target)?.token, "tok_f10");
      if (process.platform !== "win32") {
        const dirMode = statSync(looseDir).mode & 0o777;
        const fileMode = statSync(target).mode & 0o777;
        if (dirMode !== 0o777) assert.equal(dirMode, 0o700);
        if (fileMode !== 0o777) assert.equal(fileMode, 0o600);
      }

      // 2. Symlinked parent directory is refused (fail closed)
      if (process.platform !== "win32") {
        const realTarget = join(baseDir, "real-target");
        mkdirSync(realTarget, { mode: 0o700 });
        const linkDir = join(baseDir, "link-dir");
        symlinkSync(realTarget, linkDir);
        assert.throws(
          () => saveCredentials({ url: "https://example.com", token: "tok_f10_sym" }, join(linkDir, "credentials.json")),
          /symlinked directory/i,
        );
      }
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("F4-2: subscribers list/add/remove support filters, consent check, and token scopes", async () => {
    const adminEnv = { BYDEL_URL: baseUrl, BYDEL_TOKEN: issuedToken };
    const readEnv = { BYDEL_URL: baseUrl, BYDEL_TOKEN: "bydel_at_fake_read_token_0123456789abcdef0123" };

    // Read token can list with filters (--status, --search, --limit, --json)
    const outList: string[] = [];
    const listCode = await runCli(
      ["subscribers", "list", "-p", "alpha", "--status", "subscribed", "--search", "alice", "--limit", "10", "--json"],
      { stdout: (s) => outList.push(s), stderr: () => {}, env: readEnv },
    );
    assert.equal(listCode, 0);
    const listed = JSON.parse(outList.join("\n")) as { ok: boolean; rows: { id: string; email: string }[] };
    assert.equal(listed.ok, true);
    assert.equal(listed.rows.length, 1);
    assert.equal(listed.rows[0]!.email, "alice@example.com");

    // Human table output works too
    const outTable: string[] = [];
    const tableCode = await runCli(["subscribers", "list", "-p", "alpha"], {
      stdout: (s) => outTable.push(s),
      stderr: () => {},
      env: readEnv,
    });
    assert.equal(tableCode, 0);
    assert.ok(outTable.join("\n").includes("alice@example.com"));
    assert.ok(outTable.join("\n").includes("bob@example.com"));

    // Adding without --consented is rejected locally before calling the API
    const errNoConsent: string[] = [];
    const noConsentCode = await runCli(["subscribers", "add", "carol@example.com", "--name", "Carol", "-p", "alpha"], {
      stdout: () => {},
      stderr: (s) => errNoConsent.push(s),
      env: adminEnv,
    });
    assert.equal(noConsentCode, 1);
    assert.ok(errNoConsent.join("\n").includes("--consented"));

    // Read token cannot add or remove (403 insufficient_scope)
    const errReadAdd: string[] = [];
    const readAddCode = await runCli(
      ["subscribers", "add", "carol@example.com", "--consented", "--name", "Carol", "-p", "alpha"],
      { stdout: () => {}, stderr: (s) => errReadAdd.push(s), env: readEnv },
    );
    assert.equal(readAddCode, 1);
    assert.ok(errReadAdd.join("\n").includes("insufficient_scope"));

    const errReadRm: string[] = [];
    const readRmCode = await runCli(["subscribers", "remove", "sub-1", "-p", "alpha"], {
      stdout: () => {},
      stderr: (s) => errReadRm.push(s),
      env: readEnv,
    });
    assert.equal(readRmCode, 1);
    assert.ok(errReadRm.join("\n").includes("insufficient_scope"));

    // Admin token can add and remove
    const outAdd: string[] = [];
    const addCode = await runCli(
      ["subscribers", "add", "carol@example.com", "--consented", "--name", "Carol", "-p", "alpha", "--json"],
      { stdout: (s) => outAdd.push(s), stderr: () => {}, env: adminEnv },
    );
    assert.equal(addCode, 0);
    const added = JSON.parse(outAdd.join("\n")) as { ok: boolean; id: string; email: string; name: string };
    assert.equal(added.ok, true);
    assert.equal(added.id, "sub-new-1");
    assert.equal(added.name, "Carol");

    const outRm: string[] = [];
    const rmCode = await runCli(["subscribers", "remove", "sub-1", "-p", "alpha"], {
      stdout: (s) => outRm.push(s),
      stderr: () => {},
      env: adminEnv,
    });
    assert.equal(rmCode, 0);
    assert.ok(outRm.join("\n").includes("Removed subscriber sub-1"));

    // Removing a missing id surfaces 404 not_found
    const errMissing: string[] = [];
    const missingCode = await runCli(["subscribers", "remove", "sub-missing", "-p", "alpha"], {
      stdout: () => {},
      stderr: (s) => errMissing.push(s),
      env: adminEnv,
    });
    assert.equal(missingCode, 1);
    assert.ok(errMissing.join("\n").includes("not_found"));
  });
});
