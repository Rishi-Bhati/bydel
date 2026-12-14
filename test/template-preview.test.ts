/**
 * B4 regression tests: transactional template preview with {{vars.*}},
 * clean 400 on unknown placeholders, and no stack-trace leaks on admin errors.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { handleAdmin } from "../src/routes/admin";
import { createClashContext, jsonPost } from "./clash-helpers";
import { setupTestDb } from "./helpers";

describe("B4 template preview and admin error handling", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  it("renders transactional template preview with {{vars.*}} (empty or sample values)", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const proj = ctx.fixture.projectA;

    const catRes = await ctx.adminFetch(
      `/api/admin/projects/${proj}/categories`,
      jsonPost({ id: "receipts", label: "Receipts", type: "transactional" }),
    );
    expect(catRes.status).toBe(201);

    const tplRes = await ctx.adminFetch(`/api/admin/projects/${proj}/templates/receipts`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subject: "Receipt {{vars.receipt}}",
        preheader: "Order {{vars.order_id}}",
        body_md: "Thanks! Receipt **{{vars.receipt}}** is attached.",
      }),
    });
    expect(tplRes.status).toBe(200);

    // Preview with empty body: missing vars render empty, 200 OK.
    const emptyPrev = await ctx.adminFetch(
      `/api/admin/projects/${proj}/templates/receipts/preview`,
      jsonPost({}),
    );
    expect(emptyPrev.status).toBe(200);
    const emptyJson = (await emptyPrev.json()) as { ok: boolean; subject: string; html: string; text: string };
    expect(emptyJson.ok).toBe(true);
    expect(emptyJson.subject).toBe("Receipt");
    expect(emptyJson.text).not.toContain("{{vars.receipt}}");

    // Preview with sample vars: substitutes values cleanly.
    const samplePrev = await ctx.adminFetch(
      `/api/admin/projects/${proj}/templates/receipts/preview`,
      jsonPost({ vars: { receipt: "R-123", order_id: "ORD-9" } }),
    );
    expect(samplePrev.status).toBe(200);
    const sampleJson = (await samplePrev.json()) as { ok: boolean; subject: string; preheader: string; html: string };
    expect(sampleJson.ok).toBe(true);
    expect(sampleJson.subject).toBe("Receipt R-123");
    expect(sampleJson.preheader).toBe("Order ORD-9");
    expect(sampleJson.html).toContain("R-123");
  });

  it("returns clean 400 without stack trace on unknown placeholders", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const proj = ctx.fixture.projectA;

    // Non-transactional category rejects {{vars.*}} and unknown placeholders with 400, no stack trace.
    const res = await ctx.adminFetch(
      `/api/admin/projects/${proj}/templates/${ctx.fixture.sharedCategoryId}/preview`,
      jsonPost({ subject: "Hi {{vars.receipt}}", body_md: "Hello {{bogus_field}}" }),
    );
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain("at renderTemplate");
    expect(text).not.toContain(".ts:");
    const body = JSON.parse(text) as { ok: boolean; error: string; detail?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("unknown_placeholder");
  });

  it("never leaks stack traces on unexpected admin errors", async () => {
    const brokenEnv = { ...env, DB: null as unknown as D1Database };
    const req = new Request("http://example.com/api/admin/session", { method: "GET" });
    const res = await handleAdmin(req, brokenEnv, new URL(req.url));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("at ");
    expect(text).not.toContain(".ts:");
    const body = JSON.parse(text) as { ok: boolean; error: string };
    expect(body).toEqual({ ok: false, error: "internal_error" });
  });
});
