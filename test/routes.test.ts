import { describe, expect, it, beforeEach } from "vitest";
import { SELF, env } from "cloudflare:test";
import { DEFAULT_PROJECT_CONFIG } from "../src/config";
import { createProject, scope } from "../src/data";
import { setupTestDb } from "./helpers";

describe("router integration", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  it("reports version and schema_version on /health", async () => {
    const res = await SELF.fetch("https://example.com/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; version: string; schema_version: number };
    expect(body.ok).toBe(true);
    expect(body.version).toBe("0.0.0");
    expect(body.schema_version).toBe(21);
  });

  it("handles /p/default/v1/subscribe and legacy /api/newsletter/subscribe", async () => {
    const r1 = await SELF.fetch("https://example.com/p/default/v1/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "prefixed@example.com", name: "Prefixed" }),
    });
    expect(r1.status).toBe(200);

    const r2 = await SELF.fetch("https://example.com/api/newsletter/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "legacy@example.com", name: "Legacy" }),
    });
    expect(r2.status).toBe(200);

    const def = scope(env, "default");
    expect((await def.subscriberByEmail("prefixed@example.com"))?.status).toBe("pending");
    expect((await def.subscriberByEmail("legacy@example.com"))?.status).toBe("pending");
  });

  it("returns 404 unknown_project and 503 project_paused on /p/<slug>/...", async () => {
    const unknown = await SELF.fetch("https://example.com/p/missing/v1/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.com" }),
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ ok: false, error: "unknown_project" });

    await createProject(env, {
      id: "paused-one",
      name: "Paused One",
      status: "paused",
      config: JSON.stringify(DEFAULT_PROJECT_CONFIG),
    });

    const paused = await SELF.fetch("https://example.com/p/paused-one/v1/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.com" }),
    });
    expect(paused.status).toBe(503);
    expect(await paused.json()).toEqual({ ok: false, error: "project_paused" });
  });

  it("redirects /p/<id> and default root / to their subscribe pages (BUG-4)", async () => {
    await createProject(env, {
      id: "alpha",
      name: "Alpha",
      status: "active",
      config: JSON.stringify(DEFAULT_PROJECT_CONFIG),
    });

    const rProject = await SELF.fetch("https://example.com/p/alpha", { redirect: "manual" });
    expect(rProject.status).toBe(302);
    expect(rProject.headers.get("location")).toBe("/p/alpha/subscribe");

    const rProjectSlash = await SELF.fetch("https://example.com/p/alpha/?email=hi%40example.com", {
      redirect: "manual",
    });
    expect(rProjectSlash.status).toBe(302);
    expect(rProjectSlash.headers.get("location")).toBe("/p/alpha/subscribe?email=hi%40example.com");

    const rRoot = await SELF.fetch("https://example.com/", { redirect: "manual" });
    expect(rRoot.status).toBe(200);
    const rootHtml = await rRoot.text();
    expect(rootHtml).toContain('href="/subscribe"');
    expect(rootHtml).toContain('href="/manage"');
    expect(rootHtml).toContain('href="/docs"');
    expect(rootHtml).toContain('href="https://github.com/Rishi-Bhati/bydel"');
    expect(rootHtml).toContain("Built with Bydel");
  });
});
