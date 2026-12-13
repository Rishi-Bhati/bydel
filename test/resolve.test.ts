import { describe, expect, it, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { DEFAULT_PROJECT_CONFIG } from "../src/config";
import { addProjectHost, createProject } from "../src/data";
import { extractPathProject, resolveProject } from "../src/resolve";
import { setupTestDb } from "./helpers";

describe("project resolution", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  it("extracts slug and subpath from /p/<slug>/...", () => {
    expect(extractPathProject("/p/default/v1/subscribe")).toEqual({
      slug: "default",
      subpath: "/v1/subscribe",
    });
    expect(extractPathProject("/p/alpha/")).toEqual({ slug: "alpha", subpath: "/" });
    expect(extractPathProject("/p/alpha")).toEqual({ slug: "alpha", subpath: "/" });
    expect(extractPathProject("/api/newsletter/subscribe")).toBeNull();
  });

  it("resolves a project by host via project_hosts", async () => {
    await createProject(env, {
      id: "acme",
      name: "Acme",
      config: JSON.stringify(DEFAULT_PROJECT_CONFIG),
    });
    await addProjectHost(env, "news.example.com", "acme", true);

    const res = await resolveProject(env, new URL("https://NEWS.EXAMPLE.COM/v1/subscribe"));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.project.id).toBe("acme");
    expect(res.via).toBe("host");
    expect(res.subpath).toBe("/v1/subscribe");
    expect(res.basePath).toBe("");
  });

  it("resolves a project by /p/<slug>/... path", async () => {
    const res = await resolveProject(env, new URL("https://app.example.com/p/default/v1/status"));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.project.id).toBe("default");
    expect(res.via).toBe("path");
    expect(res.subpath).toBe("/v1/status");
    expect(res.basePath).toBe("/p/default");
  });

  it("returns unknown_project for missing, invalid-slug, or archived projects", async () => {
    await createProject(env, {
      id: "old-proj",
      name: "Old",
      status: "archived",
      config: JSON.stringify(DEFAULT_PROJECT_CONFIG),
    });

    const missing = await resolveProject(env, new URL("https://app.example.com/p/nope/v1/subscribe"));
    expect(missing).toEqual({ ok: false, error: "unknown_project", status: 404, slug: "nope" });

    const invalid = await resolveProject(env, new URL("https://app.example.com/p/BAD_SLUG/v1/subscribe"));
    expect(invalid).toEqual({ ok: false, error: "unknown_project", status: 404, slug: "BAD_SLUG" });

    const archived = await resolveProject(env, new URL("https://app.example.com/p/old-proj/v1/subscribe"));
    expect(archived).toEqual({ ok: false, error: "unknown_project", status: 404, slug: "old-proj" });
  });

  it("returns project_paused (503) for paused projects via both host and path", async () => {
    await createProject(env, {
      id: "paused-proj",
      name: "Paused",
      status: "paused",
      config: JSON.stringify(DEFAULT_PROJECT_CONFIG),
    });
    await addProjectHost(env, "paused.example.com", "paused-proj", true);

    const byPath = await resolveProject(env, new URL("https://app.example.com/p/paused-proj/v1/subscribe"));
    expect(byPath).toEqual({ ok: false, error: "project_paused", status: 503, slug: "paused-proj" });

    const byHost = await resolveProject(env, new URL("https://paused.example.com/v1/subscribe"));
    expect(byHost).toEqual({ ok: false, error: "project_paused", status: 503, slug: "paused-proj" });
  });

  it("supports fallbackToDefault for legacy unprefixed routes", async () => {
    const res = await resolveProject(env, new URL("https://127.0.0.1:8787/api/newsletter/subscribe"), {
      fallbackToDefault: true,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.project.id).toBe("default");
    expect(res.via).toBe("default");
    expect(res.subpath).toBe("/api/newsletter/subscribe");
  });
});
