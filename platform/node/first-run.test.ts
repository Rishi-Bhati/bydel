// Node runtime first run (design 14.6, 17.6): secrets generated into the data volume when unset, reused
// after a restart, never logged or served; and the one-time setup code claim on Node.
import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startNodeServer, type RunningNodeServer } from "./http";
import { INSTANCE_SECRET_NAMES, SECRETS_FILE_NAME, resolveNodeSecrets, secretsFilePath } from "./secrets";
import { deriveSetupCode } from "../../src/setup-code";
import { ADMIN_HEADER } from "../../src/http";

const MIGRATIONS_DIR = path.resolve("migrations");
const PUBLIC_DIR = path.resolve("public");

const dirs: string[] = [];
const servers: RunningNodeServer[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Whether this filesystem keeps POSIX modes (some mounted volumes report 0777 for everything). */
function keepsModes(dir: string): boolean {
  const probe = path.join(dir, "mode-probe");
  writeFileSync(probe, "x", { mode: 0o600 });
  chmodSync(probe, 0o600);
  const ok = (statSync(probe).mode & 0o777) === 0o600;
  rmSync(probe, { force: true });
  return ok;
}

async function start(dbPath: string, processEnv: Record<string, string | undefined> = {}): Promise<RunningNodeServer> {
  const srv = await startNodeServer({
    host: "127.0.0.1",
    port: 0,
    dbPath,
    migrationsDir: MIGRATIONS_DIR,
    publicDir: PUBLIC_DIR,
    cronIntervalMs: 0,
    processEnv: { MAIL_MODE: "outbox", ...processEnv },
  });
  servers.push(srv);
  return srv;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (servers.length) await servers.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("resolveNodeSecrets", () => {
  it("generates missing secrets once into a 0600 file next to the database and reuses them", () => {
    const dir = tempDir("bydel-secrets-");
    const dbPath = path.join(dir, "data", "bydel.sqlite");
    const log = vi.spyOn(console, "log");
    const warn = vi.spyOn(console, "warn");
    const first = resolveNodeSecrets({}, dbPath);
    expect(first.file).toBe(path.join(dir, "data", SECRETS_FILE_NAME));
    expect(first.generated).toEqual([...INSTANCE_SECRET_NAMES]);
    for (const name of INSTANCE_SECRET_NAMES) expect(first.env[name]).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(INSTANCE_SECRET_NAMES.map((n) => first.env[n])).size).toBe(3);
    if (keepsModes(dir)) expect(statSync(first.file!).mode & 0o777).toBe(0o600);
    // Nothing is logged by the resolver, least of all a value.
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();

    const second = resolveNodeSecrets({}, dbPath);
    expect(second.generated).toEqual([]);
    expect(second.fromFile).toEqual([...INSTANCE_SECRET_NAMES]);
    for (const name of INSTANCE_SECRET_NAMES) expect(second.env[name]).toBe(first.env[name]);
  });

  it("lets the environment win and writes nothing when every secret is set", () => {
    const dir = tempDir("bydel-secrets-env-");
    const dbPath = path.join(dir, "bydel.sqlite");
    const env = {
      SESSION_SECRET: "env-session-secret-0123456789abcdef",
      MANAGE_SECRET: "env-manage-secret-0123456789abcdef",
      SECRETS_KEY: "env-secrets-key-0123456789abcdef0123",
    };
    const res = resolveNodeSecrets(env, dbPath);
    expect(res.file).toBeNull();
    expect(res.generated).toEqual([]);
    expect(existsSync(path.join(dir, SECRETS_FILE_NAME))).toBe(false);
    expect(res.env.SESSION_SECRET).toBe(env.SESSION_SECRET);
  });

  it("fills only the missing names and never replaces a configured (even weak) value", () => {
    const dir = tempDir("bydel-secrets-partial-");
    const dbPath = path.join(dir, "bydel.sqlite");
    const res = resolveNodeSecrets({ SESSION_SECRET: "short", SECRETS_KEY: "" }, dbPath);
    expect(res.env.SESSION_SECRET).toBe("short"); // left alone: the runtime then refuses to start
    expect(res.generated.sort()).toEqual(["MANAGE_SECRET", "SECRETS_KEY"]);
    const stored = JSON.parse(readFileSync(res.file!, "utf8")) as Record<string, string>;
    expect(stored.SESSION_SECRET).toBeUndefined();
    expect(stored.MANAGE_SECRET).toBe(res.env.MANAGE_SECRET);
  });

  it("refuses a corrupt secrets file without echoing its content", () => {
    const dir = tempDir("bydel-secrets-bad-");
    const dbPath = path.join(dir, "bydel.sqlite");
    writeFileSync(path.join(dir, SECRETS_FILE_NAME), "{not json SECRET-VALUE-XYZ", { mode: 0o600 });
    let message = "";
    try {
      resolveNodeSecrets({}, dbPath);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("not valid JSON");
    expect(message).not.toContain("SECRET-VALUE-XYZ");
  });

  it("keeps in-memory databases in memory and honours BYDEL_SECRETS_FILE", () => {
    expect(secretsFilePath(":memory:", {})).toBeNull();
    const dir = tempDir("bydel-secrets-explicit-");
    const file = path.join(dir, "elsewhere.json");
    expect(secretsFilePath(":memory:", { BYDEL_SECRETS_FILE: file })).toBe(file);
    expect(resolveNodeSecrets({}, ":memory:").generated).toEqual([]);
  });
});

describe("Node first run with no configuration", () => {
  it("boots without secrets, has a setup code that survives a restart, and claims once", async () => {
    const dir = tempDir("bydel-node-firstrun-");
    const dbPath = path.join(dir, "bydel.sqlite");
    const srv = await start(dbPath);
    expect(srv.secrets.generated).toEqual([...INSTANCE_SECRET_NAMES]);
    const stored = JSON.parse(readFileSync(path.join(dir, SECRETS_FILE_NAME), "utf8")) as Record<string, string>;
    expect(srv.setupCode).toBe(await deriveSetupCode(stored.SESSION_SECRET, 0));
    const code = srv.setupCode!;

    // No endpoint returns the code or a secret.
    for (const p of ["/health", "/setup", "/setup/setup.js", "/api/admin/session", "/admin"]) {
      const text = await (await fetch(`${srv.origin}${p}`)).text();
      expect(text).not.toContain(code);
      for (const name of INSTANCE_SECRET_NAMES) expect(text).not.toContain(stored[name]);
    }

    expect((await fetch(`${srv.origin}/api/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "bydel" }),
    })).status).toBe(401);

    // Restart: same secrets, same code.
    await servers.pop()!.close();
    const again = await start(dbPath);
    expect(again.secrets.generated).toEqual([]);
    expect(again.secrets.fromFile).toEqual([...INSTANCE_SECRET_NAMES]);
    expect(again.setupCode).toBe(code);

    const login = await fetch(`${again.origin}/api/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: code.toUpperCase() }),
    });
    expect(login.status).toBe(200);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const claim = await fetch(`${again.origin}/api/admin/password`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ current_password: code, new_password: "node-first-run-password-2026" }),
    });
    expect(claim.status).toBe(200);

    // After the claim there is no setup code, also after another restart.
    await servers.pop()!.close();
    const third = await start(dbPath);
    expect(third.setupCode).toBeNull();
    const reuse = await fetch(`${third.origin}/api/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: code }),
    });
    expect(reuse.status).toBe(401);
  });

  it("uses secrets from the environment when set and writes no secrets file", async () => {
    const dir = tempDir("bydel-node-envsecrets-");
    const srv = await start(path.join(dir, "bydel.sqlite"), {
      SESSION_SECRET: "node-env-session-secret-0123456789abcdef",
      MANAGE_SECRET: "node-env-manage-secret-0123456789abcdef",
      SECRETS_KEY: "node-env-secrets-key-0123456789abcdef01",
    });
    expect(srv.secrets.file).toBeNull();
    expect(existsSync(path.join(dir, SECRETS_FILE_NAME))).toBe(false);
    expect(srv.setupCode).toBe(await deriveSetupCode("node-env-session-secret-0123456789abcdef", 0));
  });

  it("refuses to start when a configured secret is too weak (fail closed)", async () => {
    const dir = tempDir("bydel-node-weak-");
    await expect(start(path.join(dir, "bydel.sqlite"), { SESSION_SECRET: "short" })).rejects.toThrow();
  });
});
