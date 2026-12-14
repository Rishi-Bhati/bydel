/**
 * B8 regression tests: explicit admin-set instance public_url takes precedence over SITE_ORIGIN
 * for emailed confirmation links, previews, and connection webhook URLs.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env, SELF } from "cloudflare:test";
import { scope, updateInstance } from "../src/data";
import { createClashContext, jsonPost } from "./clash-helpers";
import { setupTestDb } from "./helpers";

describe("B8 instance public_url precedence over SITE_ORIGIN", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  it("uses explicit instance public_url for confirmation emails, previews, and webhook URLs even when SITE_ORIGIN differs", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const proj = ctx.fixture.projectA;
    await updateInstance(env, { public_url: "https://mail.custom.example" });

    try {
      // 1. Confirmation email uses public_url, not SITE_ORIGIN or spoofed Host header.
      const subRes = await SELF.fetch(`https://spoofed.evil.example/p/${proj}/v1/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "b8-user@example.com",
          platform: "website",
          source: "website",
          started_at: Date.now() - 10_000,
        }),
      });
      expect(subRes.status).toBe(200);
      const outbox = await scope(env, proj).listOutbox(10);
      const confirmSummary = outbox.find((m) => m.to_address === "b8-user@example.com");
      expect(confirmSummary).toBeTruthy();
      const confirmMail = await env.DB.prepare("SELECT html FROM mail_outbox WHERE id = ?")
        .bind(confirmSummary!.id)
        .first<{ html: string }>();
      expect(confirmMail).toBeTruthy();
      expect(confirmMail!.html).toContain(`https://mail.custom.example/p/${proj}/subscribe/confirm?t=`);
      expect(confirmMail!.html).not.toContain("spoofed.evil.example");

      // 2. Connection webhook_url uses public_url.
      const connRes = await ctx.adminFetch("/api/admin/connections");
      expect(connRes.status).toBe(200);
      const connBody = (await connRes.json()) as { rows: { id: string; webhook_url: string }[] };
      expect(connBody.rows.length).toBeGreaterThan(0);
      expect(connBody.rows[0]!.webhook_url).toBe(
        `https://mail.custom.example/api/webhooks/${connBody.rows[0]!.id}`,
      );

      // 3. Template preview uses public_url.
      const prevRes = await ctx.adminFetch(
        `/api/admin/projects/${proj}/templates/${ctx.fixture.sharedCategoryId}/preview`,
        jsonPost({ subject: "Preview", body_md: "[Manage]({{manage_url}})" }),
      );
      expect(prevRes.status).toBe(200);
      const prevBody = (await prevRes.json()) as { html: string };
      expect(prevBody.html).toContain(`https://mail.custom.example/p/${proj}/manage?t=preview`);
    } finally {
      await updateInstance(env, { public_url: "https://example.com" });
    }
  });
});
