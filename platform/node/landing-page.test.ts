import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BYDEL_SOURCE_URL } from "../../src/pages";
import { HOME_CSP, HOME_SECURITY_HEADERS } from "../../src/security-headers";
import { type RunningNodeServer, startNodeServer } from "./http";

const MIGRATIONS_DIR = path.resolve("migrations");
const PUBLIC_DIR = path.resolve("public");

describe("Public landing page (Node runtime)", () => {
  let tmpDir: string;
  let server: RunningNodeServer;

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "bydel-node-landing-"));
    server = await startNodeServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: path.join(tmpDir, "bydel.sqlite"),
      migrationsDir: MIGRATIONS_DIR,
      publicDir: PUBLIC_DIR,
      cronIntervalMs: 0,
      processEnv: {
        SESSION_SECRET: "a".repeat(64),
        MANAGE_SECRET: "b".repeat(64),
        SECRETS_KEY: "c".repeat(64),
        MAIL_MODE: "outbox",
        SITE_ORIGIN: "http://127.0.0.1",
      },
    });
  });

  afterAll(async () => {
    await server.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("serves / with strict security headers, /home.css, and permanent Built with Bydel footer", async () => {
    const res = await fetch(`${server.origin}/`, { redirect: "manual" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toBe(HOME_CSP);
    for (const [k, v] of Object.entries(HOME_SECURITY_HEADERS)) {
      expect(res.headers.get(k), `header ${k}`).toBe(v);
    }

    const html = await res.text();
    expect(html).toContain('href="/subscribe"');
    expect(html).toContain('href="/manage"');
    expect(html).toContain('href="/docs"');
    expect(html).toContain(`<a href="${BYDEL_SOURCE_URL}">Built with Bydel</a>`);
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<style\b/i);

    const css = await fetch(`${server.origin}/home.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(css.headers.get("x-content-type-options")).toBe("nosniff");

    // Hosted /subscribe and /manage pages also carry the permanent footer
    for (const p of ["/subscribe", "/manage"]) {
      const pageRes = await fetch(`${server.origin}${p}`);
      expect(pageRes.status).toBe(200);
      expect(await pageRes.text()).toContain(`<a href="${BYDEL_SOURCE_URL}">Built with Bydel</a>`);
    }
  });
});
