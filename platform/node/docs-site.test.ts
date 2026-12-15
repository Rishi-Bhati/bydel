// /docs on the Node runtime and in Docker (design 14.8): the Worker serves public/docs/ through the Node
// assets fetcher with the docs security headers, using the fixture guide so content pages and images exist.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DOCS_SECURITY_HEADERS } from "../../src/security-headers";
import { type RunningNodeServer, startNodeServer } from "./http";

const ROOT = path.resolve(".");

function expectDocsHeaders(res: Response, what: string) {
  for (const [name, value] of Object.entries(DOCS_SECURITY_HEADERS)) {
    expect(res.headers.get(name), `${what}: ${name}`).toBe(value);
  }
}

describe("Node runtime serves /docs", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bydel-node-docs-"));
  const publicDir = path.join(tmpDir, "public");
  let running: RunningNodeServer;

  beforeAll(async () => {
    // public/ as shipped, with the docs rebuilt from the fixture guide (several pages and an image).
    cpSync(path.join(ROOT, "public"), publicDir, { recursive: true });
    const built = spawnSync(
      process.execPath,
      [
        path.join(ROOT, "scripts", "build-docs.mjs"),
        "--guide",
        path.join(ROOT, "test", "fixtures", "guide"),
        "--out",
        path.join(publicDir, "docs"),
      ],
      { cwd: ROOT, encoding: "utf8" },
    );
    expect(built.status, built.stderr).toBe(0);
    running = await startNodeServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: path.join(tmpDir, "bydel.sqlite"),
      migrationsDir: path.join(ROOT, "migrations"),
      publicDir,
      cronIntervalMs: 0,
      processEnv: {
        ENVIRONMENT: "test",
        SESSION_SECRET: "test-session-secret-0123456789abcdef",
        MANAGE_SECRET: "test-manage-secret-0123456789abcdef",
        SECRETS_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        SITE_ORIGIN: "http://127.0.0.1:8787",
        MAIL_MODE: "outbox",
      },
    });
  });

  afterAll(async () => {
    if (running) await running.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("serves the landing page and content pages with the docs headers", async () => {
    for (const [p, title] of [
      ["/docs/", "Fixture guide · Bydel docs"],
      ["/docs/getting-started/", "Getting started · Bydel docs"],
      ["/docs/reference/", "Reference · Bydel docs"],
    ]) {
      const res = await fetch(`${running.origin}${p}`);
      expect(res.status, p).toBe(200);
      expect(res.headers.get("content-type"), p).toContain("text/html");
      expectDocsHeaders(res, p!);
      expect(await res.text(), p).toContain(`<title>${title}</title>`);
    }
  });

  it("redirects directory URLs without a trailing slash", async () => {
    for (const [p, to] of [
      ["/docs", "/docs/"],
      ["/docs/reference", "/docs/reference/"],
    ]) {
      const res = await fetch(`${running.origin}${p}`, { redirect: "manual" });
      expect(res.status, p).toBe(307);
      expect(res.headers.get("location"), p).toBe(to);
      expectDocsHeaders(res, p!);
    }
  });

  it("serves images and assets with the docs headers", async () => {
    for (const [p, type] of [
      ["/docs/images/flow.png", "image/png"],
      ["/docs/assets/docs.css", "text/css"],
      ["/docs/assets/docs.js", "javascript"],
    ]) {
      const res = await fetch(`${running.origin}${p}`);
      expect(res.status, p).toBe(200);
      expect(res.headers.get("content-type"), p).toContain(type);
      expectDocsHeaders(res, p!);
      await res.arrayBuffer();
    }
  });

  it("answers unknown pages with the docs 404 page", async () => {
    for (const p of ["/docs/no-such-page/", "/docs/no-such-page", "/docs/images/nope.png"]) {
      const res = await fetch(`${running.origin}${p}`);
      expect(res.status, p).toBe(404);
      expectDocsHeaders(res, p);
      expect(await res.text(), p).toContain("<title>Page not found · Bydel docs</title>");
    }
  });

  it("the Docker image ships public/, so it serves /docs too", () => {
    const dockerfile = readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("COPY --chown=node:node public ./public");
    expect(dockerfile).toContain("BYDEL_PUBLIC_DIR=/app/public");
  });
});
