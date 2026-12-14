/**
 * B2 regression tests:
 * - New projects created via preset / POST /api/admin/projects do not leave a dangling defaults.sender_id = "default".
 * - Adding a sender to a project with no valid default automatically makes it the project default.
 * - Config import reconciles dangling defaults.sender_id to an existing sender or "".
 * - Project overview and detail surface "No sender: confirmation emails cannot be sent" warning when no sender exists.
 * - Failed confirmation delivery (e.g. no sender) does NOT consume the 24h resend throttle and logs visible errors
 *   in both public_request_log and config_history.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env, SELF } from "cloudflare:test";
import { listConfigHistoryPaged, scope } from "../src/data";
import { createClashContext, jsonPost } from "./clash-helpers";
import { setupTestDb } from "./helpers";

describe("B2 default sender resolution and confirmation throttle preservation", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  it("sets empty default sender on new project, warns on overview/detail, auto-assigns first sender, and preserves throttle on failed confirmation", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    // 1. Create a new project with a preset via POST /api/admin/projects.
    const createRes = await ctx.adminFetch(
      "/api/admin/projects",
      jsonPost({ id: "b2-proj", name: "B2 Project", preset: "newsletter" }),
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      ok: boolean;
      project: { id: string; config: { defaults: { sender_id: string } } };
    };
    expect(created.ok).toBe(true);
    expect(created.project.config.defaults.sender_id).toBe("");

    // 2. Both project detail and project overview warn about missing sender.
    const detailRes = await ctx.adminFetch("/api/admin/projects/b2-proj");
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as {
      project: { warnings: { code: string; message: string }[] };
    };
    expect(detailBody.project.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "no_sender",
          message: "No sender: confirmation emails cannot be sent",
        }),
      ]),
    );

    const overviewRes = await ctx.adminFetch("/api/admin/projects/b2-proj/overview");
    expect(overviewRes.status).toBe(200);
    const overviewBody = (await overviewRes.json()) as {
      warnings: { code: string; message: string }[];
    };
    expect(overviewBody.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "no_sender",
          message: "No sender: confirmation emails cannot be sent",
        }),
      ]),
    );

    // 3. Public subscribe while no sender exists: returns 200 check_email, drops mail,
    //    records visible errors in public_request_log & config_history, and does NOT consume throttle.
    const sub1 = await SELF.fetch("https://example.com/p/b2-proj/v1/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "reader@example.com",
        platform: "website",
        source: "website",
        started_at: Date.now() - 10_000,
      }),
    });
    expect(sub1.status).toBe(200);
    const sub1Body = (await sub1.json()) as { ok: boolean; next: string };
    expect(sub1Body.ok).toBe(true);
    expect(sub1Body.next).toBe("check_email");

    const outboxBefore = await scope(env, "b2-proj").listOutbox(10);
    expect(outboxBefore.length).toBe(0);

    // Visible error in public_request_log.
    const reqLog = await env.DB.prepare(
      "SELECT result FROM public_request_log WHERE project_id = ? AND result LIKE 'confirm_mail_failed:%'",
    )
      .bind("b2-proj")
      .first<{ result: string }>();
    expect(reqLog).toBeTruthy();

    // Visible error in config_history.
    const history = await listConfigHistoryPaged(env, { projectId: "b2-proj", limit: 20 });
    expect(history.rows.some((r) => r.entity === "confirmation_delivery")).toBe(true);

    // 4. Add a sender with a non-"default" id — should automatically become defaults.sender_id.
    const addSenderRes = await ctx.adminFetch(
      "/api/admin/projects/b2-proj/senders",
      jsonPost({
        id: "editorial",
        label: "Editorial",
        from_address: "news@example.com",
        from_name: "B2 News",
      }),
    );
    expect(addSenderRes.status).toBe(201);

    // Check the sender so real confirmation sends are allowed.
    const checkSenderRes = await ctx.adminFetch(
      "/api/admin/projects/b2-proj/senders/editorial/check",
      jsonPost({}),
    );
    expect(checkSenderRes.status).toBe(200);

    const detailAfter = (await (await ctx.adminFetch("/api/admin/projects/b2-proj")).json()) as {
      project: { config: { defaults: { sender_id: string } }; warnings: { code: string }[] };
    };
    expect(detailAfter.project.config.defaults.sender_id).toBe("editorial");
    expect(detailAfter.project.warnings.some((w) => w.code === "no_sender")).toBe(false);

    // 5. Re-subscribing the same address now sends the confirmation email immediately
    //    (proving the 24h throttle was NOT consumed by the failed attempt).
    const sub2 = await SELF.fetch("https://example.com/p/b2-proj/v1/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "reader@example.com",
        platform: "website",
        source: "website",
        started_at: Date.now() - 10_000,
      }),
    });
    expect(sub2.status).toBe(200);
    const outboxAfter = await scope(env, "b2-proj").listOutbox(10);
    expect(outboxAfter.length).toBe(1);
    expect(outboxAfter[0]!.to_address).toBe("reader@example.com");
  });

  it("reconciles dangling defaults.sender_id on config import", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    const importRes = await ctx.adminFetch(
      "/api/admin/config/import",
      jsonPost({
        format: "bydel-config-v1",
        projects: [
          {
            id: "b2-imp",
            name: "Imported Project",
            status: "active",
            config: {
              brand: { wordmark: "Imp", accent: "#000000" },
              defaults: { sender_id: "default", layout_id: "default" },
            },
            senders: [
              {
                id: "custom-sender",
                label: "Custom",
                from_address: "imp@example.com",
                from_name: "Imp",
              },
            ],
          },
          {
            id: "b2-imp-empty",
            name: "Imported Without Senders",
            status: "active",
            config: {
              brand: { wordmark: "Imp2", accent: "#000000" },
              defaults: { sender_id: "default", layout_id: "default" },
            },
            senders: [],
          },
        ],
      }),
    );
    expect(importRes.status).toBe(200);

    const p1 = (await (await ctx.adminFetch("/api/admin/projects/b2-imp")).json()) as {
      project: { config: { defaults: { sender_id: string } } };
    };
    expect(p1.project.config.defaults.sender_id).toBe("custom-sender");

    const p2 = (await (await ctx.adminFetch("/api/admin/projects/b2-imp-empty")).json()) as {
      project: { config: { defaults: { sender_id: string } } };
    };
    expect(p2.project.config.defaults.sender_id).toBe("");
  });
});
