// Node runtime regression tests for security verification round 7 (R7-M1).
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveNodeClientIp, startNodeServer, type RunningNodeServer } from "./http";
import { ADMIN_HEADER } from "../../src/http";

describe("Node runtime security verify 7 fixes (R7-M1)", () => {
  const servers: RunningNodeServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length) {
      await servers.pop()!.close();
    }
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("normalizes IPv4-mapped IPv6 forms in resolveNodeClientIp across peer, XFF, and CF-Connecting-IP", () => {
    expect(resolveNodeClientIp("::FFFF:203.0.113.7", new Headers(), false)).toBe("203.0.113.7");
    expect(resolveNodeClientIp("::ffff:cb00:7107", new Headers(), false)).toBe("203.0.113.7");
    expect(
      resolveNodeClientIp("10.0.0.1", new Headers({ "x-forwarded-for": "198.51.100.1, ::ffff:203.0.113.9" }), true),
    ).toBe("203.0.113.9");
    expect(
      resolveNodeClientIp("10.0.0.1", new Headers({ "cf-connecting-ip": "0:0:0:0:0:ffff:192.0.2.55" }), true),
    ).toBe("192.0.2.55");
  });

  it("enforces IPv6 /64 grouping and atomic lockout on Node SQLite under a parallel burst", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bydel-node-r7-"));
    tempDirs.push(dir);
    const srv = await startNodeServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: path.join(dir, "bydel.sqlite"),
      cronIntervalMs: 0,
      trustProxy: true,
      processEnv: {
        SESSION_SECRET: "node-r7-test-session-secret-0123456789abcdef",
        MANAGE_SECRET: "node-r7-test-manage-secret-0123456789abcdef",
        SECRETS_KEY: "node-r7-test-secrets-key-0123456789abcdef01",
      },
    });
    servers.push(srv);

    // Replace default password
    const first = await fetch(`${srv.origin}/api/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" },
      body: JSON.stringify({ password: srv.setupCode }),
    });
    expect(first.status).toBe(200);
    const cookie = (first.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const changed = await fetch(`${srv.origin}/api/admin/password`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        [ADMIN_HEADER]: "1",
        "x-forwarded-for": "198.51.100.10",
      },
      body: JSON.stringify({ current_password: srv.setupCode, new_password: "node-r7-strong-password-2026!" }),
    });
    expect(changed.status).toBe(200);

    // Parallel burst from distinct addresses in one IPv6 /64
    const results = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        fetch(`${srv.origin}/api/admin/login`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": `2001:db8:9:a::${(i + 1).toString(16)}`,
          },
          body: JSON.stringify({ password: `wrong-node-${i}-xxxxxxxx` }),
        }).then(async (r) => ({ status: r.status, body: (await r.json()) as { error: string } })),
      ),
    );

    const invalidPw = results.filter((r) => r.status === 401);
    expect(invalidPw.length).toBeLessThanOrEqual(5);

    const after = await fetch(`${srv.origin}/api/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "2001:db8:9:a::ffff" },
      body: JSON.stringify({ password: "node-r7-strong-password-2026!" }),
    });
    expect(after.status).toBe(429);
    expect(((await after.json()) as { error: string }).error).toBe("account_locked");
  });
});
