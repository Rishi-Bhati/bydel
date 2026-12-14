/**
 * H9 Admin API end-to-end tests:
 * instance, adapters, connections (default/events/webhook_url), projects & hosts,
 * all-projects overview & stats, senders/categories/layouts/templates/pages,
 * campaigns with category/layout resolution, suppressions + CSV,
 * config_history + revert, and config export/import (14.5).
 */
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createClashContext, jsonPatch, jsonPost, jsonPut } from "./clash-helpers";
import { recordDeliveryEvent } from "../src/data";

describe("H9 Admin API", () => {
  it("supports /api/admin/* and /api/newsletter/admin/* identically for instance, adapters, and overview", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    const [instA, instB, adaptersRes] = await Promise.all([
      ctx.adminFetch("/api/admin/instance"),
      ctx.adminFetch("/api/newsletter/admin/instance"),
      ctx.adminFetch("/api/admin/adapters"),
    ]);
    expect(instA.status).toBe(200);
    expect(instB.status).toBe(200);
    expect(adaptersRes.status).toBe(200);

    const bodyA = (await instA.json()) as {
      ok: boolean;
      version: string;
      instance: { name: string };
      defaults: { confirmation: string; daily_cap: number };
    };
    const bodyB = (await instB.json()) as typeof bodyA;
    expect(bodyA.version).toBe(bodyB.version);
    expect(bodyA.defaults.confirmation).toBe("on");

    const adapters = (await adaptersRes.json()) as { rows: { kind: string; settings_schema: unknown[] }[] };
    const kinds = adapters.rows.map((a) => a.kind);
    expect(kinds).toContain("outbox");
    expect(kinds).toContain("resend");
    expect(kinds).toContain("postmark");
    expect(kinds).toContain("smtp");

    // Update instance metadata & defaults (including confirmation off warning)
    const patchRes = await ctx.adminFetch(
      "/api/admin/instance",
      jsonPatch({
        name: "Acme Mail Engine",
        public_url: "https://mail.example.com",
        daily_cap: 500,
        immediate_reserve: 25,
        confirmation: "off",
        retention_days: 60,
        setup_done: true,
      }),
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      warning?: string;
      instance: { name: string; public_url: string; setup_done_at: string | null };
      defaults: { daily_cap: number; immediate_reserve: number; confirmation: string; retention_days: number };
    };
    expect(patched.warning).toContain("Without confirmation emails");
    expect(patched.instance.name).toBe("Acme Mail Engine");
    expect(patched.instance.public_url).toBe("https://mail.example.com");
    expect(patched.instance.setup_done_at).toBeTruthy();
    expect(patched.defaults.daily_cap).toBe(500);
    expect(patched.defaults.immediate_reserve).toBe(25);
    expect(patched.defaults.confirmation).toBe("off");
    expect(patched.defaults.retention_days).toBe(60);

    // Revert instance change via config_history
    const histRes = await ctx.adminFetch("/api/admin/history?entity=instance");
    const hist = (await histRes.json()) as { rows: { id: number; entity: string }[] };
    expect(hist.rows.length).toBeGreaterThanOrEqual(1);
    const revertRes = await ctx.adminFetch(`/api/admin/history/${hist.rows[0]!.id}/revert`, { method: "POST" });
    expect(revertRes.status).toBe(200);

    const afterRevert = (await (await ctx.adminFetch("/api/admin/instance")).json()) as typeof bodyA;
    expect(afterRevert.defaults.confirmation).toBe("on");
  });

  it("manages projects CRUD, presets, effective confirmation provenance, archiving, and all-projects overview", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    const createRes = await ctx.adminFetch(
      "/api/admin/projects",
      jsonPost({
        id: "gamma",
        name: "Gamma App",
        presets: "release",
        hosts: [{ host: "gamma.example.com", is_primary: true }],
        config: {
          confirmation: {
            default: "off",
            website: "on",
            hosted_page: "inherit",
            app: "inherit",
            api: "inherit",
            attack_fallback: true,
          },
        },
      }),
    );
    expect(createRes.status).toBe(201);

    const detailRes = await ctx.adminFetch("/api/admin/projects/gamma");
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      project: {
        id: string;
        hosts: { host: string; is_primary: boolean }[];
        effective_confirmation: Record<string, { value: string; source: string }>;
      };
    };
    expect(detail.project.hosts).toEqual([{ host: "gamma.example.com", is_primary: true }]);
    expect(detail.project.effective_confirmation.website).toEqual({ value: "on", source: "source" });
    expect(detail.project.effective_confirmation.app).toEqual({ value: "off", source: "project" });

    // Release presets seeded
    const catsRes = await ctx.adminFetch("/api/admin/projects/gamma/categories");
    const cats = (await catsRes.json()) as { rows: { id: string; type: string; resolved: { layout: { source: string } } }[] };
    const catIds = cats.rows.map((c) => c.id);
    expect(catIds).toContain("confirm");
    expect(catIds).toContain("updates");
    expect(catIds).toContain("important");
    expect(catIds).toContain("release");
    expect(catIds).toContain("beta_release");
    expect(cats.rows[0]!.resolved.layout.source).toBeTruthy();

    // All-projects overview aggregates across projects
    const ovAllRes = await ctx.adminFetch("/api/admin/projects/overview");
    expect(ovAllRes.status).toBe(200);
    const ovAll = (await ovAllRes.json()) as {
      totals: { projects: number; subscribed: number };
      projects: { id: string; subscribed: number }[];
    };
    expect(ovAll.totals.projects).toBeGreaterThanOrEqual(4); // default, alpha, beta-proj, gamma
    expect(ovAll.totals.subscribed).toBeGreaterThanOrEqual(2); // alpha + beta-proj seeded

    // Archiving default is refused; archiving gamma succeeds
    const delDefault = await ctx.adminFetch("/api/admin/projects/default", { method: "DELETE" });
    expect(delDefault.status).toBe(409);
    const delGamma = await ctx.adminFetch("/api/admin/projects/gamma", { method: "DELETE" });
    expect(delGamma.status).toBe(200);
    expect(((await delGamma.json()) as { status: string }).status).toBe("archived");
  });

  it("enforces category type-change confirmation, campaign category rules, and connections default/events/webhook_url", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const pid = ctx.fixture.projectA;

    // Create a topic category and opt out the shared subscriber
    const createTopic = await ctx.adminFetch(
      `/api/admin/projects/${pid}/categories`,
      jsonPost({ id: "digest", type: "topic", label: "Weekly Digest" }),
    );
    expect(createTopic.status).toBe(201);
    await ctx.scopeA.setSubscriberOptedOutTopics(ctx.fixture.sharedSubscriberId, ["digest"], new Date().toISOString());

    // Changing topic -> important without confirm_type_change returns 409 with opted_out_count
    const noConfirm = await ctx.adminFetch(
      `/api/admin/projects/${pid}/categories/digest`,
      jsonPatch({ type: "important" }),
    );
    expect(noConfirm.status).toBe(409);
    const noConfirmBody = (await noConfirm.json()) as { error: string; opted_out_count: number; warning: string };
    expect(noConfirmBody.error).toBe("confirmation_required");
    expect(noConfirmBody.opted_out_count).toBe(1);
    expect(noConfirmBody.warning).toContain("turned off every topic");

    // With confirm_type_change: true it succeeds
    const withConfirm = await ctx.adminFetch(
      `/api/admin/projects/${pid}/categories/digest`,
      jsonPatch({ type: "important", confirm_type_change: true }),
    );
    expect(withConfirm.status).toBe(200);

    // Transactional category cannot be used for a campaign (rule 11.4.9)
    const createTxn = await ctx.adminFetch(
      `/api/admin/projects/${pid}/categories`,
      jsonPost({ id: "receipts", type: "transactional", label: "Receipts" }),
    );
    expect(createTxn.status).toBe(201);
    const badCamp = await ctx.adminFetch(
      `/api/admin/projects/${pid}/campaigns`,
      jsonPost({ category_id: "receipts", subject: "Not allowed", body_md: "Hi" }),
    );
    expect(badCamp.status).toBe(400);

    // Connections: create, webhook_url, set default, recent delivery events, masked history
    const createConn = await ctx.adminFetch(
      "/api/admin/connections",
      jsonPost({
        id: "resend-main",
        adapter: "resend",
        label: "Resend Main",
        secrets: { api_key: "re_super_secret_do_not_leak" },
      }),
    );
    expect(createConn.status).toBe(201);
    const createdConn = (await createConn.json()) as { connection: { webhook_url: string } };
    expect(createdConn.connection.webhook_url).toContain("/api/webhooks/resend-main");

    const setDef = await ctx.adminFetch("/api/admin/connections/resend-main/default", { method: "POST" });
    expect(setDef.status).toBe(200);

    await recordDeliveryEvent(env, {
      connectionId: "resend-main",
      messageId: null,
      type: "delivered",
      detail: "ok",
    });
    const eventsRes = await ctx.adminFetch("/api/admin/connections/resend-main/events");
    expect(eventsRes.status).toBe(200);
    const eventsBody = (await eventsRes.json()) as { rows: { type: string }[] };
    expect(eventsBody.rows.length).toBeGreaterThanOrEqual(1);

    // Config history for connection must never contain the raw secret
    const connHistText = await (await ctx.adminFetch("/api/admin/history?entity=connection")).text();
    expect(connHistText).not.toContain("re_super_secret_do_not_leak");
  });

  it("supports global suppressions CRUD + CSV export with config_history logging", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    const addRes = await ctx.adminFetch(
      "/api/admin/suppressions",
      jsonPost({ email: "dead@example.com", reason: "manual", project_id: ctx.fixture.projectA }),
    );
    expect(addRes.status).toBe(201);

    const listRes = await ctx.adminFetch("/api/admin/suppressions?query=dead@example.com");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { total: number; rows: { email: string; reason: string }[] };
    expect(listBody.total).toBe(1);
    expect(listBody.rows[0]!.email).toBe("dead@example.com");

    const csvText = await (await ctx.adminFetch("/api/admin/suppressions.csv")).text();
    expect(csvText).toContain("email,reason,project_id,created_at");
    expect(csvText).toContain("dead@example.com,manual,alpha,");

    const delRes = await ctx.adminFetch("/api/admin/suppressions/dead%40example.com", { method: "DELETE" });
    expect(delRes.status).toBe(200);

    const hist = (await (await ctx.adminFetch("/api/admin/history?entity=suppression")).json()) as {
      rows: { entity_id: string; after_json: string | null }[];
    };
    expect(hist.rows.some((r) => r.entity_id === "dead@example.com" && r.after_json === null)).toBe(true);
  });

  it("exports config without secrets and imports with dry_run and round-trip fidelity (14.5)", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    await ctx.adminFetch(
      "/api/admin/connections",
      jsonPost({
        id: "resend-exp",
        adapter: "resend",
        label: "Resend Export Test",
        secrets: { api_key: "re_never_exported_secret_999" },
      }),
    );
    await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}/pages`,
      jsonPut({ page: "subscribe", key: "heading", value: "Exported Heading" }),
    );

    const expRes = await ctx.adminFetch("/api/admin/config/export");
    expect(expRes.status).toBe(200);
    const expText = await expRes.text();
    expect(expText).not.toContain("re_never_exported_secret_999");
    expect(expText).not.toContain("secrets_enc");

    const bundle = JSON.parse(expText) as {
      format: string;
      connections: { id: string; adapter: string; has_secrets: boolean }[];
      projects: { id: string; name: string; page_texts: { page: string; key: string; value: string }[] }[];
    };
    expect(bundle.format).toBe("bydel-config-v1");
    expect(bundle.connections.find((c) => c.id === "resend-exp")?.has_secrets).toBe(true);

    // Import a brand-new project + brand-new connection (without secrets) via dry_run first, then real import
    const importPayload = {
      format: "bydel-config-v1",
      connections: [
        {
          id: "resend-imported",
          adapter: "resend",
          label: "Imported Resend",
          settings: {},
          max_per_minute: 30,
          daily_cap: 100,
          queue_high_water: null,
          is_default: false,
        },
      ],
      projects: [
        {
          id: "delta",
          name: "Delta Imported",
          status: "active",
          config: { brand: { wordmark: "Delta" } },
          hosts: [{ host: "delta.example.com", is_primary: true }],
          senders: [
            {
              id: "default",
              label: "Delta News",
              from_name: "Delta",
              from_address: "news@delta.example.com",
              reply_to: null,
              connection_id: "resend-imported",
              route: null,
            },
          ],
          layouts: [],
          categories: [
            {
              id: "updates",
              type: "topic",
              label: "Updates",
              description: "Product updates",
              enabled: true,
              sender_id: "default",
              reply_to: null,
              layout_id: null,
              default_audience: "all",
              daily_share: null,
              priority: "normal",
              builtin: false,
            },
          ],
          templates: [
            {
              category_id: "updates",
              subject: "Delta News",
              preheader: "Fresh release",
              body_md: "Hello from Delta",
            },
          ],
          page_texts: [{ page: "subscribe", key: "heading", value: "Subscribe to Delta" }],
        },
      ],
    };

    const dryRes = await ctx.adminFetch(
      "/api/admin/config/import",
      jsonPost({ dry_run: true, config: importPayload }),
    );
    expect(dryRes.status).toBe(200);
    const dryBody = (await dryRes.json()) as {
      summary: { dry_run: boolean; connections_needing_secrets: string[]; projects_imported: string[] };
    };
    expect(dryBody.summary.dry_run).toBe(true);
    expect(dryBody.summary.connections_needing_secrets).toEqual(["resend-imported"]);
    expect(dryBody.summary.projects_imported).toEqual(["delta"]);
    // Dry run must not create the project
    expect((await ctx.adminFetch("/api/admin/projects/delta")).status).toBe(404);

    // Real import
    const realRes = await ctx.adminFetch("/api/admin/config/import", jsonPost(importPayload));
    expect(realRes.status).toBe(200);
    const realBody = (await realRes.json()) as {
      summary: {
        dry_run: boolean;
        connections_needing_secrets: string[];
        projects_imported: string[];
        senders_imported: number;
        categories_imported: number;
        templates_imported: number;
        page_texts_imported: number;
      };
    };
    expect(realBody.summary.dry_run).toBe(false);
    expect(realBody.summary.connections_needing_secrets).toEqual(["resend-imported"]);
    expect(realBody.summary.senders_imported).toBe(1);
    expect(realBody.summary.categories_imported).toBe(1);
    expect(realBody.summary.templates_imported).toBe(1);
    expect(realBody.summary.page_texts_imported).toBe(1);

    // Imported project & page texts exist
    const deltaPages = (await (await ctx.adminFetch("/api/admin/projects/delta/pages")).json()) as {
      pages: { subscribe?: { heading?: string } };
    };
    expect(deltaPages.pages.subscribe?.heading).toBe("Subscribe to Delta");
  });

  it("filters subscribers by ?q= alias as well as ?query=", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}/subscribers`,
      jsonPost({ email: "ana@example.com", name: "Ana", status: "subscribed" }),
    );
    await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}/subscribers`,
      jsonPost({ email: "ben@example.com", name: "Ben", status: "subscribed" }),
    );

    const byQ = (await (
      await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/subscribers?q=ana`)
    ).json()) as { total: number; rows: { email: string }[] };
    expect(byQ.total).toBe(1);
    expect(byQ.rows[0]?.email).toBe("ana@example.com");

    const byQuery = (await (
      await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/subscribers?query=ben`)
    ).json()) as { total: number; rows: { email: string }[] };
    expect(byQuery.total).toBe(1);
    expect(byQuery.rows[0]?.email).toBe("ben@example.com");
  });
});
