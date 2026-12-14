/**
 * B5 regression tests: enforce 16 KB body limit (413 payload_too_large) on public JSON/form endpoints.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env, SELF } from "cloudflare:test";
import { scope } from "../src/data";
import { seedClashProjects, setupTestDb } from "./helpers";

describe("B5 public request body size limit", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  it("rejects oversized JSON subscribe bodies (20 KB and 1.5 MB) with 413 and creates no subscriber", async () => {
    const fx = await seedClashProjects();

    for (const size of [20_000, 1_500_000]) {
      const email = `big-${size}@example.com`;
      const payload = JSON.stringify({
        email,
        name: "x".repeat(size),
        platform: "website",
        source: "website",
        started_at: Date.now() - 10_000,
      });
      const res = await SELF.fetch(`https://example.com/p/${fx.projectA}/v1/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      });
      expect(res.status).toBe(413);
      const body = (await res.json()) as { ok: boolean; error: string };
      expect(body).toEqual({ ok: false, error: "payload_too_large" });

      const sub = await scope(env, fx.projectA).subscriberByEmail(email);
      expect(sub).toBeNull();
    }
  });

  it("rejects oversized form-encoded subscribe, events, and status bodies with 413", async () => {
    const fx = await seedClashProjects();

    const bigForm = `email=formbig%40example.com&name=${"a".repeat(20_000)}`;
    const formRes = await SELF.fetch(`https://example.com/p/${fx.projectA}/v1/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: bigForm,
    });
    expect(formRes.status).toBe(413);

    const bigEvents = JSON.stringify({ install_id: "12345678", event: "prompt_shown", extra: "y".repeat(20_000) });
    const evRes = await SELF.fetch(`https://example.com/p/${fx.projectA}/v1/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: bigEvents,
    });
    expect(evRes.status).toBe(413);

    const bigStatus = JSON.stringify({ install_id: "12345678", extra: "z".repeat(20_000) });
    const stRes = await SELF.fetch(`https://example.com/p/${fx.projectA}/v1/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: bigStatus,
    });
    expect(stRes.status).toBe(413);
  });

  it("still accepts normal small subscribe bodies", async () => {
    const fx = await seedClashProjects();
    const res = await SELF.fetch(`https://example.com/p/${fx.projectA}/v1/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "small@example.com",
        name: "Small",
        platform: "website",
        source: "website",
        started_at: Date.now() - 10_000,
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; next: string };
    expect(body.ok).toBe(true);
  });
});
