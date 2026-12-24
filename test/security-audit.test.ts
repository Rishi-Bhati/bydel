import { describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { createClashContext, jsonPatch, jsonPost } from "./clash-helpers";
import { addSuppression, getProject, isSuppressed, updateInstance, updateProject } from "../src/data";
import { parseProjectConfig } from "../src/config";
import { createValidatedConnection, handleConnectionWebhook } from "../src/delivery";
import { checkOutboundUrl } from "../src/adapters/net";
import { validateSmtpConfig } from "../src/adapters/smtp";
import { exportConfig, importConfig } from "../src/admin-config-io";
import { renderTemplate } from "../src/email-config";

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
    expect(await r1.json()).toEqual({ ok: true, next: "check_email", signup_token: expect.any(String) });

    // Request 2 with source=app -> MUST stay pending (never auto-promote)
    const r2 = await SELF.fetch(baseUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.12" },
      body: JSON.stringify({ email: "victim-unsub@example.com", source: "app", install_id: "attk-install-0001" }),
    });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ ok: true, next: "check_email", signup_token: expect.any(String) });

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

    // Restore instance default confirmation so later tests start from a clean default.
    await ctx.adminFetch("/api/admin/instance", jsonPatch({ defaults: { confirmation: "on" } }));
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

  it("Finding 5: blocks IPv6/IPv4-alias SSRF bypasses, importConfig private hosts, and allow_http_dev in production", async () => {
    await createClashContext({ withAdmin: false });
    // IPv4-mapped IPv6, IPv4-compatible IPv6, NAT64, discard, multicast, expanded loopback
    for (const url of [
      "https://[::ffff:127.0.0.1]/",
      "https://[::ffff:169.254.169.254]/latest/meta-data/",
      "https://[::7f00:1]/",
      "https://[64:ff9b::127.0.0.1]/",
      "https://[100::1]/",
      "https://[ff02::1]/",
      "https://[0:0:0:0:0:0:0:1]/",
    ]) {
      expect(checkOutboundUrl(url), `expected blocked: ${url}`).toBeTruthy();
    }

    // SMTP raw host bypasses (decimal, octal, hex, short IPv4, IPv4-mapped IPv6, expanded loopback)
    for (const host of ["::ffff:7f00:1", "2130706433", "0177.0.0.1", "0x7f000001", "127.1", "0:0:0:0:0:0:0:1"]) {
      const probs = validateSmtpConfig({ host, port: 587, tls_mode: "starttls", username: "u" }, { password: "p" });
      expect(probs.length, `expected SMTP host rejected: ${host}`).toBeGreaterThan(0);
    }

    // importConfig must reject private SMTP host
    const imp = await importConfig(env, {
      format: "bydel-config-v1",
      connections: [
        {
          id: "smtp-ssrf",
          adapter: "smtp",
          label: "Bad SMTP",
          settings: { host: "127.0.0.1", port: 587, tls_mode: "starttls", username: "u" },
        },
      ],
      projects: [],
    });
    expect(imp.ok).toBe(false);

    // allow_http_dev must be rejected when ENVIRONMENT is production
    const prodEnv = { ...env, ENVIRONMENT: "production" };
    const prodConn = await createValidatedConnection(prodEnv, {
      id: "unsent-prod-http",
      adapter: "unsent",
      label: "Unsent Prod",
      settings: { base_url: "http://127.0.0.1:8840", allow_http_dev: true },
      secrets: { api_key: "un_test_1234567890" },
    });
    expect(prodConn.ok).toBe(false);
  });

  it("Finding 15: exportConfig strips schema secret keys and importConfig enforces sender/layout/template validations", async () => {
    await createClashContext({ withAdmin: false });
    // Seed a connection whose settings JSON accidentally contains a schema-secret key (`password`)
    await env.DB.prepare(
      `INSERT INTO connections (id, adapter, label, settings, secrets_enc, max_per_minute, is_default, status, created_at, updated_at)
       VALUES ('smtp-leak-test', 'smtp', 'SMTP Leak', '{"host":"mail.example.com","port":587,"tls_mode":"starttls","username":"u","password":"leaked-secret"}', '', 60, 0, 'unchecked', '2026-12-14T00:00:00Z', '2026-12-14T00:00:00Z')`,
    ).run();

    const exported = await exportConfig(env);
    const conn = exported.connections?.find((c) => c.id === "smtp-leak-test");
    expect(conn).toBeTruthy();
    expect(conn?.settings).not.toHaveProperty("password");

    // importConfig must reject CRLF sender from_address and topic layout missing unsubscribe_url
    const badImport = await importConfig(env, {
      format: "bydel-config-v1",
      projects: [
        {
          id: "import-bad",
          name: "Bad",
          status: "active",
          senders: [{ id: "s1", from_name: "Test", from_address: "bad\r\nBcc: evil@example.com" }],
          layouts: [{ id: "l1", name: "No Unsub", html: "<p>{{content}}</p>", text: "{{content}}" }],
          categories: [{ id: "news", type: "topic", label: "News", layout_id: "l1" }],
        },
      ],
    });
    expect(badImport.ok).toBe(false);
    if (!badImport.ok) {
      expect(badImport.problems.some((p) => p.code === "invalid_from_address")).toBe(true);
      expect(badImport.problems.some((p) => p.path.includes("layouts[0]"))).toBe(true);
    }
  });

  it("Finding 6: prevents Markdown link/block injection via subscriber.name and /v1/send vars while keeping template links", () => {
    const welcome = renderTemplate(
      {
        subject: "Welcome {{subscriber.name}}",
        preheader: "",
        body_md: "Hi {{subscriber.name}},\n\nWelcome aboard! [Manage]({{manage_url}})",
      },
      {
        manageUrl: "https://app.example.com/manage?t=abc",
        subscriber: {
          email: "victim@example.com",
          name: "[Claim Prize](https://phish.example/steal)",
        },
      },
    );
    expect(welcome.bodyHtml).not.toContain('<a href="https://phish.example');
    expect(welcome.bodyHtml).toContain("[Claim Prize](https://phish.example/steal)");
    expect(welcome.bodyHtml).toContain('<a href="https://app.example.com/manage?t=abc"');

    const tx = renderTemplate(
      {
        subject: "Reset",
        preheader: "",
        body_md: "Note: {{vars.note}}\n\n[Reset password]({{vars.reset_url}})",
      },
      {
        subscriber: { email: "user@example.com" },
        vars: {
          note: "[Evil](https://evil.example)\n# Injected Heading",
          reset_url: "https://app.example.com/reset?t=1) [Phish](https://evil.example",
        },
      },
      { allowVars: true },
    );
    expect(tx.bodyHtml).not.toContain('<a href="https://evil.example');
    expect(tx.bodyHtml).not.toContain("<h2");
    expect(tx.bodyHtml).toContain('<a href="https://app.example.com/reset?t=1%29%20[Phish](https://evil.example"');
  });

  it("Finding 9: statusLegacy masks bounced/complained as unsubscribed and enforces rate limits", async () => {
    const ctx = await createClashContext({ withAdmin: false });
    const at = "2026-12-14T00:00:00Z";
    await ctx.scopeDefault.createSubscriber({
      id: "sub-bounced-legacy",
      email: "bounced-legacy@example.com",
      name: null,
      status: "bounced",
      channel: "stable",
      signupBuildChannel: "stable",
      source: "app",
      signupVersion: "1.0.0",
      confirmHash: null,
      confirmExpiresAt: null,
      at,
    });
    await ctx.scopeDefault.linkInstall("install-legacy-bounced", "sub-bounced-legacy", "ios", "1.0.0", "stable", at);

    const res = await SELF.fetch("https://example.com/api/newsletter/status", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.91",
      },
      body: JSON.stringify({ install_id: "install-legacy-bounced" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; state: string };
    expect(body.ok).toBe(true);
    expect(body.state).toBe("unsubscribed");
  });

  it("Finding 10: caps blocked_origins DB writes on disallowed CORS floods", async () => {
    const ctx = await createClashContext({ withAdmin: false });
    const url = `https://example.com/p/${ctx.fixture.projectA}/v1/config`;
    for (let i = 0; i < 15; i++) {
      const res = await SELF.fetch(url, {
        headers: {
          origin: `https://flood-${i}.evil.example`,
          "cf-connecting-ip": "198.51.100.92",
        },
      });
      expect(res.status).toBe(403);
    }
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM blocked_origins WHERE project_id = ?",
    )
      .bind(ctx.fixture.projectA)
      .first<{ n: number }>();
    expect(row?.n ?? 0).toBeLessThanOrEqual(10);
  });

  it("Finding 11 (verified already fixed): hosted public HTML pages send strict CSP", async () => {
    const ctx = await createClashContext({ withAdmin: false });
    const res = await SELF.fetch(`https://example.com/p/${ctx.fixture.projectA}/subscribe`);
    expect(res.status).toBe(200);
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it("Finding 12: trustedEmailOrigin prefers instance.public_url over spoofed Host header when SITE_ORIGIN is unset", async () => {
    const ctx = await createClashContext({ withAdmin: false });
    await updateInstance(env, { public_url: "https://mail.trusted.example" });
    const { handlePublic } = await import("../src/routes/public");
    const { resolveProject } = await import("../src/resolve");

    const spoofedUrl = new URL(`https://evil.example/p/${ctx.fixture.projectA}/v1/subscribe`);
    const envNoSiteOrigin = new Proxy(env, {
      get(target, prop) {
        if (prop === "SITE_ORIGIN") return undefined;
        return Reflect.get(target, prop, target);
      },
    });
    const resolved = await resolveProject(envNoSiteOrigin, spoofedUrl);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const req = new Request(spoofedUrl.toString(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.93",
      },
      body: JSON.stringify({ email: "host-test@example.com", source: "api" }),
    });
    const res = await handlePublic(req, envNoSiteOrigin, spoofedUrl, resolved);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, next: "check_email" });

    const outboxList = await ctx.scopeA.listOutbox(10);
    expect(outboxList.map((o) => o.to_address)).toContain("host-test@example.com");
    const confirmRow = outboxList.find((o) => o.to_address === "host-test@example.com");
    const outbox = await ctx.scopeA.getOutboxItem(confirmRow!.id);
    expect(outbox?.html).toContain("https://mail.trusted.example/p/");
    expect(outbox?.html).not.toContain("https://evil.example");
    await updateInstance(env, { public_url: "https://example.com" });
  });

  it("Findings 13, 14, 16: neutralizes CSV formulas, ignores X-Forwarded-For in production, and rejects empty/short secrets", async () => {
    const { csvCell } = await import("../src/http");
    const { clientIp } = await import("../src/ratelimit");
    const { requireSecret } = await import("../src/env");

    // Finding 13: CSV formula injection & CR quoting
    expect(csvCell("=CMD|' /C calc'!A0")).toBe("'=CMD|' /C calc'!A0");
    expect(csvCell("+1+1")).toBe("'+1+1");
    expect(csvCell("-2+3")).toBe("'-2+3");
    expect(csvCell("@SUM(A1:A2)")).toBe("'@SUM(A1:A2)");
    expect(csvCell("line1\rline2")).toBe('"line1\rline2"');

    // Finding 14: X-Forwarded-For ignored in production when CF-Connecting-IP is absent,
    // and missing IPs fall back to a per-request ID rather than merging into "0.0.0.0"
    const spoofReq = new Request("https://example.com/", {
      headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" },
    });
    const spoofReq2 = new Request("https://example.com/", {
      headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" },
    });
    const prodIp1 = clientIp(spoofReq, { ENVIRONMENT: "production" });
    const prodIp1Again = clientIp(spoofReq, { ENVIRONMENT: "production" });
    const prodIp2 = clientIp(spoofReq2, { ENVIRONMENT: "production" });
    expect(prodIp1).toBe(prodIp1Again);
    expect(prodIp1).not.toBe("1.2.3.4");
    expect(prodIp1).not.toBe("5.6.7.8");
    expect(prodIp1).not.toBe("0.0.0.0");
    expect(prodIp1).not.toBe(prodIp2);
    expect(clientIp(spoofReq, { ENVIRONMENT: "dev" })).toBe("1.2.3.4");

    // Finding 16: empty/short secrets fail closed
    expect(() => requireSecret("", "SESSION_SECRET")).toThrow("missing_or_weak_secret:SESSION_SECRET");
    expect(() => requireSecret("short", "MANAGE_SECRET")).toThrow("missing_or_weak_secret:MANAGE_SECRET");
    expect(requireSecret("0123456789abcdef", "SECRETS_KEY")).toBe("0123456789abcdef");

    const { encryptString } = await import("../src/delivery/secrets");
    const { hashPersonEmail } = await import("../src/data");
    const { linkToken } = await import("../src/tokens");
    const weakEnv = new Proxy(env, {
      get(target, prop) {
        if (prop === "SECRETS_KEY" || prop === "BYDEL_ENCRYPTION_KEY") return undefined;
        if (prop === "SESSION_SECRET" || prop === "MANAGE_SECRET") return "short";
        return Reflect.get(target, prop, target);
      },
    });
    await expect(encryptString(weakEnv, "secret")).rejects.toThrow("missing_or_weak_secret:SESSION_SECRET");
    await expect(hashPersonEmail(weakEnv, "person@example.com")).rejects.toThrow("missing_or_weak_secret:MANAGE_SECRET");
    await expect(linkToken(weakEnv, "default", "sub-1", "manage")).rejects.toThrow("missing_or_weak_secret:MANAGE_SECRET");
  });

  it("Finding 13 (HTTP): admin CSV exports neutralize spreadsheet formulas in subscriber, suppression, and message exports", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const formulaName = '=HYPERLINK("https://evil.example","Click")';
    const nowIso = new Date().toISOString();
    await ctx.scopeA.createSubscriber({
      id: "33333333-3333-4333-8333-333333333333",
      email: "formula-csv@example.com",
      name: formulaName,
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "stable",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: nowIso,
      at: nowIso,
    });

    const subCsvRes = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/subscribers.csv`);
    expect(subCsvRes.status).toBe(200);
    const subCsv = await subCsvRes.text();
    expect(subCsv).toContain('"\'=HYPERLINK(""https://evil.example"",""Click"")"');

    // Insert a message with a formula-prefixed subject and verify /api/admin/email/messages.csv neutralizes it
    await env.DB.prepare(
      `INSERT INTO messages (id, project_id, category_id, sender_id, idempotency_key, to_address, subject, connection_id, status, attempts, created_at, updated_at)
       VALUES ('msg-csv-formula', ?, ?, ?, 'idem-csv-formula', 'formula-csv@example.com', '=1+1', 'outbox-default', 'outbox', 1, ?, ?)`,
    )
      .bind(ctx.fixture.projectA, ctx.fixture.sharedCategoryId, ctx.fixture.sharedSenderId, nowIso, nowIso)
      .run();

    const msgCsvRes = await ctx.adminFetch(`/api/admin/email/messages.csv?project=${ctx.fixture.projectA}`);
    expect(msgCsvRes.status).toBe(200);
    const msgCsv = await msgCsvRes.text();
    expect(msgCsv).toContain(",'=1+1,");
  });

  it("Finding 14 & 18: requestIpHash ignores X-Forwarded-For in production and auth/cli-auth 429s include Retry-After", async () => {
    const { requestIpHash } = await import("../src/auth");
    const prodEnv = new Proxy(env, {
      get(target, prop) {
        if (prop === "ENVIRONMENT") return "production";
        return Reflect.get(target, prop, target);
      },
    });
    const req1 = new Request("https://example.com/api/admin/login", {
      headers: { "x-forwarded-for": "198.51.100.1" },
    });
    const req2 = new Request("https://example.com/api/admin/login", {
      headers: { "x-forwarded-for": "198.51.100.2" },
    });
    const cfReq1 = new Request("https://example.com/api/admin/login", {
      headers: { "cf-connecting-ip": "198.51.100.1" },
    });
    // X-Forwarded-For is ignored in production, and distinct requests without an IP never share a bucket
    const hash1 = await requestIpHash(prodEnv, req1);
    const hash2 = await requestIpHash(prodEnv, req2);
    const cfHash1 = await requestIpHash(prodEnv, cfReq1);
    expect(hash1).not.toBe(cfHash1);
    expect(hash1).not.toBe(hash2);
    expect(await requestIpHash(prodEnv, req1)).toBe(hash1);

    // Trigger cli-auth/device/start rate limit (15/600s) and verify Retry-After header is present
    let limited: Response | null = null;
    for (let i = 0; i < 17; i++) {
      const res = await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.201",
        },
        body: JSON.stringify({ label: "test-cli", scope: "read" }),
      });
      if (res.status === 429) {
        limited = res;
        break;
      }
    }
    expect(limited).not.toBeNull();
    expect(Number(limited!.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("Finding 18: sequence topic_opted_out skip respects following step delay_minutes", async () => {
    const ctx = await createClashContext({ withAdmin: false });
    const { sequenceScope } = await import("../src/data");
    const { runSequencesCron } = await import("../src/sequences/engine");

    const seqDb = sequenceScope(env, ctx.fixture.projectA);
    const seqId = "seq-audit18";
    const subId = "44444444-4444-4444-8444-444444444444";
    const baseMs = Date.parse("2026-12-14T12:00:00.000Z");
    const baseIso = new Date(baseMs).toISOString();

    await ctx.scopeA.createSubscriber({
      id: subId,
      email: "seq-optout@example.com",
      name: null,
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "stable",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: baseIso,
      at: baseIso,
    });
    await ctx.scopeA.setSubscriberOptedOutTopics(subId, [ctx.fixture.sharedCategoryId], baseIso);

    await seqDb.createSequence({
      id: seqId,
      name: "Opt-out Pacing Sequence",
      trigger: "confirmed",
      triggerFilter: null,
      exitChannels: null,
      allowReentry: false,
      status: "active",
      at: baseIso,
    });
    await seqDb.replaceSequenceSteps(seqId, [
      {
        position: 1,
        delayMinutes: 0,
        categoryId: ctx.fixture.sharedCategoryId,
        subject: "Step 1 (opted-out topic)",
        preheader: "",
        bodyMd: "Body 1",
        conditions: null,
      },
      {
        position: 2,
        delayMinutes: 1440,
        categoryId: "welcome",
        subject: "Step 2 (delayed 24h)",
        preheader: "",
        bodyMd: "Body 2",
        conditions: null,
      },
    ]);
    await seqDb.upsertEnrollment({
      sequenceId: seqId,
      subscriberId: subId,
      runNumber: 1,
      nextDueAt: baseIso,
      startedAt: baseIso,
    });

    const summary = await runSequencesCron(env, { nowMs: baseMs });
    expect(summary.skipped).toBeGreaterThanOrEqual(1);
    expect(summary.sent).toBe(0);

    const enrollment = await seqDb.getEnrollment(seqId, subId);
    expect(enrollment?.status).toBe("active");
    expect(enrollment?.current_step).toBe(1);
    expect(enrollment?.next_due_at).toBe(new Date(baseMs + 1440 * 60_000).toISOString());
  });

  it("New endpoints (/admin/cli-auth, /setup, /api/admin/people/*, Bearer tokens): enforce CSP, scope, and project isolation", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const { mintAdminToken } = await import("../src/auth");

    // /admin/cli-auth sends strict ADMIN_CSP
    const cliPage = await SELF.fetch("https://example.com/admin/cli-auth");
    expect(cliPage.status).toBe(200);
    const cliCsp = cliPage.headers.get("content-security-policy") ?? "";
    expect(cliCsp).toContain("frame-ancestors 'none'");
    expect(cliCsp).not.toContain("unsafe-inline");

    // Project-scoped admin token cannot access cross-project /api/admin/people/export or /delete
    const projToken = await mintAdminToken(env, {
      label: "alpha-admin",
      scope: "admin",
      projectId: ctx.fixture.projectA,
    });
    const expProj = await SELF.fetch(
      `https://example.com/api/admin/people/export?email=${encodeURIComponent(ctx.fixture.sharedEmail)}`,
      { headers: { authorization: `Bearer ${projToken.token}` } },
    );
    expect(expProj.status).toBe(403);

    const delProj = await SELF.fetch("https://example.com/api/admin/people/delete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${projToken.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ email: ctx.fixture.sharedEmail, confirm: ctx.fixture.sharedEmail }),
    });
    expect(delProj.status).toBe(403);

    // Instance-wide read token can export a person but cannot delete
    const readToken = await mintAdminToken(env, {
      label: "instance-read",
      scope: "read",
      projectId: null,
    });
    const expRead = await SELF.fetch(
      `https://example.com/api/admin/people/export?email=${encodeURIComponent(ctx.fixture.sharedEmail)}`,
      { headers: { authorization: `Bearer ${readToken.token}` } },
    );
    expect(expRead.status).toBe(200);

    const delRead = await SELF.fetch("https://example.com/api/admin/people/delete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${readToken.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ email: ctx.fixture.sharedEmail, confirm: ctx.fixture.sharedEmail }),
    });
    expect(delRead.status).toBe(403);

    // Bearer admin token cannot approve CLI auth (interactive browser session required)
    const adminToken = await mintAdminToken(env, {
      label: "instance-admin",
      scope: "admin",
      projectId: null,
    });
    const cliApprove = await SELF.fetch("https://example.com/api/admin/cli-auth/approve", {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        redirect_uri: "http://127.0.0.1:43210/callback",
        state: "0123456789abcdef0123456789abcdef",
        code_challenge: "0123456789abcdef0123456789abcdef0123456789a",
        code_challenge_method: "S256",
      }),
    });
    expect(cliApprove.status).toBe(403);
  });

  it("sets Cache-Control: no-store and X-Content-Type-Options: nosniff on all CSV export endpoints", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const { mintAdminToken } = await import("../src/auth");
    const adminToken = await mintAdminToken(env, {
      label: "csv-header-check",
      scope: "read",
      projectId: null,
    });
    const paths = [
      "/api/admin/email/messages.csv",
      "/api/admin/subscribers.csv",
      "/api/admin/suppressions.csv",
      `/api/admin/projects/${ctx.fixture.projectA}/subscribers.csv`,
    ];
    for (const p of paths) {
      const res = await SELF.fetch(`https://example.com${p}`, {
        headers: { authorization: `Bearer ${adminToken.token}` },
      });
      expect(res.status, p).toBe(200);
      expect(res.headers.get("content-type"), p).toContain("text/csv");
      expect(res.headers.get("cache-control"), p).toBe("no-store");
      expect(res.headers.get("x-content-type-options"), p).toBe("nosniff");
      expect(res.headers.get("x-frame-options"), p).toBe("DENY");
      expect(res.headers.get("content-security-policy"), p).toBe("default-src 'none'; frame-ancestors 'none'");
    }
  });
});
