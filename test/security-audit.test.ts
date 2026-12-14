import { describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { createClashContext, jsonPatch, jsonPost } from "./clash-helpers";
import { addSuppression, getProject, isSuppressed, updateProject } from "../src/data";
import { parseProjectConfig } from "../src/config";
import { createValidatedConnection, handleConnectionWebhook } from "../src/delivery";

describe("Security audit regressions", () => {
  it("Finding 1: blocks two-step Rule 11.4.7 bypass on unsubscribed addresses and browser source spoofing", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const db = ctx.scopeA;
    const baseUrl = `https://example.com/p/${ctx.fixture.projectA}/v1/subscribe`;

    // Configure website=on, app=off, CORS allowing https://web.example.com
    const proj = await getProject(env, ctx.fixture.projectA);
    const cfg = parseProjectConfig(proj!.config);
    await updateProject(env, ctx.fixture.projectA, {
      config: JSON.stringify({
        ...cfg,
        cors_origins: ["https://web.example.com"],
        confirmation: {
          default: "on",
          website: "on",
          hosted_page: "on",
          app: "off",
          api: "inherit",
          attack_fallback: true,
        },
        turnstile: { mode: "off", site_key: null, allowed_hostnames: [] },
      }),
    });

    // Seed an unsubscribed subscriber
    const earlier = "2026-12-01T10:00:00.000Z";
    await db.createSubscriber({
      id: "41000000-0000-4000-8000-000000000001",
      email: "victim-unsub@example.com",
      name: "Victim",
      status: "unsubscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      consentMethod: "double_opt_in",
      consentSource: "website",
      consentAt: earlier,
      at: earlier,
    });

    // Request 1 with source=app -> transitions to pending, returns check_email
    const r1 = await SELF.fetch(baseUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.11" },
      body: JSON.stringify({ email: "victim-unsub@example.com", source: "app", install_id: "attk-install-0001" }),
    });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ ok: true, next: "check_email" });

    // Request 2 with source=app -> MUST stay pending (never auto-promote)
    const r2 = await SELF.fetch(baseUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.12" },
      body: JSON.stringify({ email: "victim-unsub@example.com", source: "app", install_id: "attk-install-0001" }),
    });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ ok: true, next: "check_email" });

    const sub = await db.subscriberByEmail("victim-unsub@example.com");
    expect(sub?.status).toBe("pending");
    expect(await db.findInstallSubscriber("attk-install-0001")).toBeNull();

    // Browser request with Origin header claiming source: "app" must be treated as website (confirmation ON)
    const r3 = await SELF.fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://web.example.com",
        "cf-connecting-ip": "198.51.100.13",
      },
      body: JSON.stringify({ email: "browser-spoof@example.com", source: "app" }),
    });
    expect(r3.status).toBe(200);
    expect(await r3.json()).toEqual({ ok: true, next: "check_email" });
    const spoofSub = await db.subscriberByEmail("browser-spoof@example.com");
    expect(spoofSub?.status).toBe("pending");
    expect(spoofSub?.consent_source).toBe("website");
  });

  it("Finding 2: turning instance confirmation off enables automatic Turnstile + welcome protections on inheriting projects", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    // Ensure project A inherits confirmation and has turnstile off + welcome disabled
    const projBefore = await getProject(env, ctx.fixture.projectA);
    const cfgBefore = parseProjectConfig(projBefore!.config);
    await updateProject(env, ctx.fixture.projectA, {
      config: JSON.stringify({
        ...cfgBefore,
        confirmation: {
          default: "inherit",
          website: "inherit",
          hosted_page: "inherit",
          app: "inherit",
          api: "inherit",
          attack_fallback: true,
        },
        turnstile: { mode: "off", site_key: null, allowed_hostnames: [] },
      }),
    });
    await ctx.scopeA.updateCategory("welcome", { enabled: 0, at: new Date().toISOString() });

    const res = await ctx.adminFetch("/api/admin/instance", jsonPatch({ defaults: { confirmation: "off" } }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      warning?: string;
      auto_protections?: {
        turnstile_enabled_projects: string[];
        welcome_enabled_projects: string[];
      };
    };
    expect(body.ok).toBe(true);
    expect(body.warning).toBeTruthy();
    expect(body.auto_protections?.turnstile_enabled_projects).toContain(ctx.fixture.projectA);
    expect(body.auto_protections?.welcome_enabled_projects).toContain(ctx.fixture.projectA);

    const projAfter = await getProject(env, ctx.fixture.projectA);
    expect(parseProjectConfig(projAfter!.config).turnstile.mode).toBe("always");
    const welcomeCat = await ctx.scopeA.getCategory("welcome");
    expect(welcomeCat?.enabled).toBe(1);
  });

  it("Finding 8: re-confirm flow refuses to reactivate bounced, complained, or globally suppressed subscribers", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const db = ctx.scopeA;
    const earlier = "2026-12-01T10:00:00.000Z";

    // Create two single_opt_in subscribers
    await db.createSubscriber({
      id: "48000000-0000-4000-8000-000000000001",
      email: "reconfirm-bounced@example.com",
      name: "Bounced",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: earlier,
      consentMethod: "single_opt_in",
      consentSource: "website",
      consentAt: earlier,
      at: earlier,
    });
    await db.createSubscriber({
      id: "48000000-0000-4000-8000-000000000002",
      email: "reconfirm-suppressed@example.com",
      name: "Suppressed",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: earlier,
      consentMethod: "single_opt_in",
      consentSource: "website",
      consentAt: earlier,
      at: earlier,
    });

    // Launch re-confirm campaign
    const launchRes = await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}/reconfirm`,
      jsonPost({ deadline_days: 14 }),
    );
    expect(launchRes.status).toBe(201);

    // Extract tokens from outbox
    const outbox = await db.listOutbox(20);
    const tokenFor = async (email: string) => {
      const summary = outbox.find((m) => m.to_address === email);
      if (!summary) return "";
      const item = await db.getOutboxItem(summary.id);
      const match = item?.text.match(/\/subscribe\/reconfirm\?t=([^\s&]+)/);
      return match?.[1] ?? "";
    };
    const bouncedToken = await tokenFor("reconfirm-bounced@example.com");
    const suppressedToken = await tokenFor("reconfirm-suppressed@example.com");
    expect(bouncedToken).toBeTruthy();
    expect(suppressedToken).toBeTruthy();

    // Now mark first as bounced, and globally suppress the second
    await env.DB.prepare("UPDATE subscribers SET status = 'bounced' WHERE project_id = ? AND id = ?")
      .bind(ctx.fixture.projectA, "48000000-0000-4000-8000-000000000001")
      .run();
    await addSuppression(env, "reconfirm-suppressed@example.com", "manual", ctx.fixture.projectB);

    // Attempt to confirm bounced subscriber -> rejected (400), stays bounced
    const rBounced = await SELF.fetch(
      `https://example.com/p/${ctx.fixture.projectA}/subscribe/reconfirm?t=${encodeURIComponent(bouncedToken)}`,
      { method: "POST" },
    );
    expect(rBounced.status).toBe(400);
    const bouncedRow = await db.subscriberByEmail("reconfirm-bounced@example.com");
    expect(bouncedRow?.status).toBe("bounced");

    // Attempt to confirm globally suppressed subscriber -> rejected (400), not upgraded to double_opt_in
    const rSuppressed = await SELF.fetch(
      `https://example.com/p/${ctx.fixture.projectA}/subscribe/reconfirm?t=${encodeURIComponent(suppressedToken)}`,
      { method: "POST" },
    );
    expect(rSuppressed.status).toBe(400);
    const suppRow = await db.subscriberByEmail("reconfirm-suppressed@example.com");
    expect(suppRow?.consent_method).toBe("single_opt_in");
  });

  it("Finding 4: rejects replayed Mailgun webhook (timestamp, token) with forged event-data", async () => {
    await createClashContext({ withAdmin: false });
    const signingKey = "mg-webhook-signing-key-test-1234";
    const created = await createValidatedConnection(env, {
      id: "mg-replay-test",
      adapter: "mailgun",
      label: "Mailgun Replay Test",
      settings: { domain: "mg.example.com", region: "us" },
      secrets: { api_key: "key-1234567890abcdef", webhook_signing_key: signingKey },
    });
    expect(created.ok).toBe(true);

    const ts = String(Math.floor(Date.now() / 1000));
    const token = "unique-mg-token-001";
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(signingKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(ts + token));
    const signature = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");

    // First legitimate webhook (delivered) succeeds
    const req1 = new Request("https://example.com/api/webhooks/mg-replay-test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        signature: { timestamp: ts, token, signature },
        "event-data": { id: "ev-legit-1", event: "delivered", recipient: "ok@example.com", timestamp: Number(ts) },
      }),
    });
    const res1 = await handleConnectionWebhook(env, "mg-replay-test", req1);
    expect(res1.ok).toBe(true);

    // Replay with the same (timestamp, token, signature) and forged complained event-data -> 401
    const req2 = new Request("https://example.com/api/webhooks/mg-replay-test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        signature: { timestamp: ts, token, signature },
        "event-data": {
          id: "ev-forged-2",
          event: "complained",
          recipient: "victim-mg@example.com",
          timestamp: Number(ts),
        },
      }),
    });
    const res2 = await handleConnectionWebhook(env, "mg-replay-test", req2);
    expect(res2.ok).toBe(false);
    expect(res2.status).toBe(401);
    expect(await isSuppressed(env, "victim-mg@example.com")).toBe(false);
  });
});
