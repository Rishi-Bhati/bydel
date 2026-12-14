import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ADMIN_CSP, EMAIL_PREVIEW_CSP } from "../src/http";
import { setupTestDb } from "./helpers";

function expectAdminHeaders(res: Response) {
  expect(res.headers.get("content-security-policy")).toBe(ADMIN_CSP);
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
}

async function lockSetup(): Promise<void> {
  await env.DB.prepare("UPDATE instance SET setup_done_at = ? WHERE id = (SELECT id FROM instance LIMIT 1)")
    .bind("2026-12-15T00:00:00.000Z")
    .run();
}

describe("Security Audit Round 3g: setup page and admin headers no longer depend on assets.run_worker_first", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM settings WHERE key LIKE 'admin_%'"),
      env.DB.prepare("DELETE FROM admin_sessions"),
      env.DB.prepare("DELETE FROM admin_login_attempts"),
      env.DB.prepare("DELETE FROM rate_limits"),
      env.DB.prepare("UPDATE instance SET setup_done_at = NULL"),
    ]);
  });

  it("the static assets layer can no longer serve the setup page or its script", async () => {
    for (const path of ["/setup", "/setup/", "/setup/index.html", "/setup/setup.js"]) {
      const res = await env.ASSETS.fetch(`https://example.com${path}`);
      expect(res.status, `assets must not serve ${path}`).toBe(404);
    }
  });

  it("serves /setup, /setup/ and /setup/setup.js from the Worker with full admin headers before setup and 410 after setup", async () => {
    for (const path of ["/setup", "/setup/", "/setup/index.html"]) {
      const res = await SELF.fetch(`https://example.com${path}`);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expectAdminHeaders(res);
      const body = await res.text();
      expect(body).toContain("/setup/setup.js");
      expect(body).toContain("/admin/admin.css");
      expect(body).toContain("first-run setup");
    }

    const script = await SELF.fetch("https://example.com/setup/setup.js");
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toContain("application/javascript");
    expectAdminHeaders(script);
    expect(await script.text()).toContain('const API = "/api/admin"');

    // Unknown /setup/* paths are Worker 404s with admin headers, never assets responses.
    const missing = await SELF.fetch("https://example.com/setup/nope.js");
    expect(missing.status).toBe(404);
    expectAdminHeaders(missing);

    // HEAD returns the headers without a body.
    const head = await SELF.fetch("https://example.com/setup/", { method: "HEAD" });
    expect(head.status).toBe(200);
    expectAdminHeaders(head);
    expect(await head.text()).toBe("");

    await lockSetup();

    for (const path of ["/setup", "/setup/", "/setup/index.html", "/setup/setup.js", "/setup/nope.js"]) {
      const res = await SELF.fetch(`https://example.com${path}`);
      expect(res.status, `after setup: ${path}`).toBe(410);
      expectAdminHeaders(res);
      const body = await res.text();
      expect(body).not.toContain("setup-app");
      expect(body).not.toContain('const API = "/api/admin"');
    }
  });

  it("enforces the setup token on the Worker-served page and keeps the preview-frame headers untouched", async () => {
    for (const path of ["/setup?token=bogus", "/setup/?token=bogus", "/setup/index.html?token=bogus"]) {
      const res = await SELF.fetch(`https://example.com${path}`);
      expect(res.status, path).toBe(403);
      expectAdminHeaders(res);
      const body = await res.text();
      expect(body).not.toContain("setup-app");
    }

    const preview = await SELF.fetch("https://example.com/admin/preview-frame.html");
    expect(preview.status).toBe(200);
    expect(preview.headers.get("content-security-policy")).toBe(EMAIL_PREVIEW_CSP);
    expect(preview.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(preview.headers.get("referrer-policy")).toBe("no-referrer");
  });
});
