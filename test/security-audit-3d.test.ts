/**
 * Round-3 security audit (Muse Ember) regression tests (Findings #1-#12; #13 is tested in each client SDK).
 * Every test fails before its corresponding fix and passes after.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env, SELF } from "cloudflare:test";
import {
  addSuppression,
  createConnection,
  getInstance,
  getProject,
  normalizeEmail,
  recordConfigHistory,
  scope,
  setInstanceDefault,
  updateProject,
} from "../src/data";
import { parseProjectConfig } from "../src/config";
import { encryptSecrets, encryptString, handleConnectionWebhook, sendCampaignBatch, sendImmediateMessage } from "../src/delivery";
import { importConfig, revertConfigHistoryEntry } from "../src/admin-config-io";
import { resolveProjectEmailBase } from "../src/email-links";
import { linkToken, newConfirmToken, nonceHash, randomNonce } from "../src/tokens";
import { hashApiKey } from "../src/send-api";
import { resetTurnstileTransport, setTurnstileTransport, updateProjectTurnstileSettings } from "../src/turnstile";
import { mapMessage as mapMailgunMessage } from "../src/adapters/mailgun/map";
import { mapPostmarkEmail } from "../src/adapters/postmark/map";
import { mapResendEmail } from "../src/adapters/resend/map";
import { mapMessage as mapSendgridMessage } from "../src/adapters/sendgrid/map";
import { mapSesMessage } from "../src/adapters/ses/map";
import { mapSmtpMessage } from "../src/adapters/smtp/map";
import { mapUnsentEmail } from "../src/adapters/unsent/map";
import { outboxAdapter } from "../src/adapters/outbox";
import type { OutgoingMessage } from "../src/adapters/types";
import { createClashContext, jsonPatch, jsonPost } from "./clash-helpers";
import { setupTestDb } from "./helpers";

async function mintToken(
  ctx: Awaited<ReturnType<typeof createClashContext>>,
  scopeName: "read" | "draft" | "admin",
  projectId: string | null,
): Promise<string> {
  const res = await ctx.adminFetch(
    "/api/admin/tokens",
    jsonPost({ label: `test-${scopeName}-${projectId ?? "all"}`, scope: scopeName, project_id: projectId }),
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as { token: string };
  return body.token;
}

describe("Security audit 3d (Muse Ember findings #1-#12)", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM connections WHERE id != 'outbox-default'"),
      env.DB.prepare("UPDATE connections SET is_default = 1 WHERE id = 'outbox-default'"),
      env.DB.prepare("UPDATE instance SET public_url = 'https://example.com'"),
      env.DB.prepare(
        "INSERT OR REPLACE INTO instance_defaults (key, value) VALUES ('default_connection_id', 'outbox-default')",
      ),
      env.DB.prepare("INSERT OR REPLACE INTO instance_defaults (key, value) VALUES ('confirmation', 'on')"),
    ]);
  });

  afterEach(() => {
    resetTurnstileTransport();
  });

  // -------------------------------------------------------------------------
  // #1 (High): Comma/malformed local-part multi-recipient bypass
  // -------------------------------------------------------------------------
  it("#1: normalizeEmail, sendCampaignBatch, sendImmediateMessage, and every adapter map reject comma/malformed recipients", async () => {
    // 1. normalizeEmail enforces RFC 5322 dot-atom local part
    expect(normalizeEmail("alice+tag@example.com")).toBe("alice+tag@example.com");
    expect(normalizeEmail("a.b_c-1@example.com")).toBe("a.b_c-1@example.com");
    for (const bad of [
      "junk,victim@victim.example",
      "a;b@example.com",
      "a<b>@example.com",
      "\"quoted\"@example.com",
      "a(b)@example.com",
      "a[b]@example.com",
      "a\\b@example.com",
      "a:b@example.com",
      ".leading@example.com",
      "trailing.@example.com",
      "double..dot@example.com",
      "space here@example.com",
    ]) {
      expect(normalizeEmail(bad), `normalizeEmail should reject ${bad}`).toBeNull();
    }

    // 2. Public subscribe rejects comma local-part
    const ctx = await createClashContext({ withAdmin: true });
    await setInstanceDefault(env, "confirmation", "off");
    const subRes = await SELF.fetch(`https://example.com/p/${ctx.fixture.projectA}/v1/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.11" },
      body: JSON.stringify({ email: "junk,victim@victim.example", source: "website" }),
    });
    expect(subRes.status).toBe(400);
    expect(((await subRes.json()) as { error: string }).error).toBe("invalid_email");

    // 3. Pre-existing malformed row in DB cannot reach Mailgun via sendCampaignBatch even if victim is suppressed
    await addSuppression(env, "victim@victim.example", "manual", null);
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO subscribers (project_id, id, email, name, status, channel, signup_build_channel, source, consent_method, consent_source, created_at, updated_at)
       VALUES (?, ?, ?, NULL, 'subscribed', 'stable', 'stable', 'website', 'double_opt_in', 'website', ?, ?)`,
    )
      .bind(ctx.fixture.projectA, "sub-malformed-1", "junk,victim@victim.example", nowIso, nowIso)
      .run();

    const secretsEnc = await encryptSecrets(env, { api_key: "mg-test-key" });
    await createConnection(env, {
      id: "conn-mg-1",
      adapter: "mailgun",
      label: "Mailgun Test",
      settings: JSON.stringify({ domain: "mg.example.com", region: "us" }),
      secretsEnc,
      maxPerMinute: 60,
      dailyCap: null,
      queueHighWater: null,
      webhookSecretEnc: null,
      isDefault: true,
    });
    await env.DB.prepare("UPDATE senders SET check_status = 'ok' WHERE project_id = ?")
      .bind(ctx.fixture.projectA)
      .run();

    const dbA = scope(env, ctx.fixture.projectA);
    await dbA.setCampaignStatus(ctx.fixture.sharedCampaignId, "queued", new Date().toISOString());
    await env.DB.prepare(
      `INSERT OR IGNORE INTO campaign_recipients (project_id, campaign_id, subscriber_id, status)
       VALUES (?, ?, ?, 'queued')`,
    )
      .bind(ctx.fixture.projectA, ctx.fixture.sharedCampaignId, "sub-malformed-1")
      .run();

    const capturedTo: string[] = [];
    const fakeFetch: typeof fetch = async (_input, init) => {
      if (init?.body instanceof FormData) {
        const toVal = init.body.get("to");
        if (typeof toVal === "string") capturedTo.push(toVal);
      }
      return new Response(JSON.stringify({ id: "<mg-id@mg.example.com>", message: "Queued." }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const batch = await sendCampaignBatch(env, ctx.fixture.projectA, ctx.fixture.sharedCampaignId, {
      fetch: fakeFetch,
    });
    expect(capturedTo.some((t) => t.includes("victim@victim.example"))).toBe(false);
    expect(batch.skipped).toBeGreaterThanOrEqual(1);

    // 4. sendImmediateMessage refuses malformed recipients
    const imm = await sendImmediateMessage(env, {
      projectId: ctx.fixture.projectA,
      categoryId: "test",
      to: "junk,victim@victim.example",
      subject: "Test",
      html: "<p>hi</p>",
      text: "hi",
    });
    expect(imm.ok).toBe(false);
    expect(imm.code).toBe("transactional_single_recipient_only");

    // 5. Every adapter map refuses multi-recipient or malformed `to`
    const badMsg: OutgoingMessage = {
      to: "junk,victim@victim.example",
      from: "News <news@example.com>",
      subject: "Hi",
      html: "<p>Hi</p>",
      text: "Hi",
      idempotency_key: "bydel:test:alpha:updates:m1",
    };
    expect(() => mapMailgunMessage(badMsg)).toThrow();
    expect(() => mapPostmarkEmail(badMsg, "outbound")).toThrow();
    expect(() => mapResendEmail(badMsg)).toThrow();
    expect(() => mapSendgridMessage(badMsg)).toThrow();
    expect(() => mapSesMessage(badMsg)).toThrow();
    expect(() => mapSmtpMessage(badMsg)).toThrow();
    expect(() => mapUnsentEmail(badMsg)).toThrow();
    await expect(
      outboxAdapter.send({ id: "outbox", kind: "outbox", settings: {}, secrets: {} }, badMsg),
    ).rejects.toThrow();
  });

  // -------------------------------------------------------------------------
  // #2 (Medium): Read/draft tokens must not extract live bearer tokens from outbox bodies
  // -------------------------------------------------------------------------
  it("#2: redacts bearer tokens in outbox detail, dashboard message detail, and people export for read/draft tokens while keeping full bodies for sessions and admin tokens", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const projA = ctx.fixture.projectA;
    const subA = await ctx.scopeA.subscriberByEmail(ctx.fixture.sharedEmail);
    expect(subA).not.toBeNull();

    const liveManage = await linkToken(env, subA!.id, "manage", projA);
    const liveUnsub = await linkToken(env, subA!.id, "unsubscribe", projA);
    const mailId = "outbox-token-leak-1";
    const msgId = "msg-token-leak-1";
    const createdAt = new Date().toISOString();
    const rawHtml = `<p><a href="https://example.com/p/${projA}/subscribe/manage?t=${liveManage}">Manage</a> <a href="https://example.com/p/${projA}/subscribe/unsubscribe?foo=1&amp;t=${liveUnsub}">Unsub</a></p>`;
    const rawText = `Manage: https://example.com/p/${projA}/subscribe/manage?t=${liveManage}\nList-Unsubscribe: <https://example.com/p/${projA}/subscribe/unsubscribe?t=${liveUnsub}>`;

    const rawHeaders = JSON.stringify({
      "List-Unsubscribe": `<https://example.com/p/${projA}/subscribe/unsubscribe?t=${liveUnsub}>`,
    });
    await env.DB.prepare(
      `INSERT INTO mail_outbox (project_id, id, from_address, to_address, subject, headers, html, text, category_id, created_at)
       VALUES (?, ?, 'news@example.com', ?, 'Welcome', ?, ?, ?, 'updates', ?)`,
    )
      .bind(projA, mailId, ctx.fixture.sharedEmail, rawHeaders, rawHtml, rawText, createdAt)
      .run();
    await env.DB.prepare(
      `INSERT INTO messages (id, project_id, category_id, subscriber_id, sender_id, connection_id, idempotency_key, remote_id, status, created_at, updated_at)
       VALUES (?, ?, 'updates', ?, 'default', 'outbox', ?, ?, 'sent', ?, ?)`,
    )
      .bind(msgId, projA, subA!.id, `idem-${msgId}`, mailId, createdAt, createdAt)
      .run();

    const readProjToken = await mintToken(ctx, "read", projA);
    const draftProjToken = await mintToken(ctx, "draft", projA);
    const readInstToken = await mintToken(ctx, "read", null);
    const adminInstToken = await mintToken(ctx, "admin", null);

    // 1. Project outbox detail: read & draft tokens get REDACTED; session & admin token get full token
    for (const tok of [readProjToken, draftProjToken]) {
      const res = await SELF.fetch(`https://example.com/api/admin/projects/${projA}/outbox/${mailId}`, {
        headers: { authorization: `Bearer ${tok}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { html: string; text: string };
      expect(body.html).not.toContain(liveManage);
      expect(body.html).not.toContain(liveUnsub);
      expect(body.text).not.toContain(liveManage);
      expect(body.text).not.toContain(liveUnsub);
      expect(body.html).toContain("t=REDACTED");
      expect(body.text).toContain("t=REDACTED");
    }

    const sessOutbox = await ctx.adminFetch(`/api/admin/projects/${projA}/outbox/${mailId}`);
    expect(sessOutbox.status).toBe(200);
    expect(((await sessOutbox.json()) as { html: string }).html).toContain(liveManage);

    const adminOutbox = await SELF.fetch(`https://example.com/api/admin/projects/${projA}/outbox/${mailId}`, {
      headers: { authorization: `Bearer ${adminInstToken}` },
    });
    expect(adminOutbox.status).toBe(200);
    expect(((await adminOutbox.json()) as { html: string }).html).toContain(liveManage);

    // 2. Dashboard message detail (project & instance mounts)
    for (const url of [
      `https://example.com/api/admin/projects/${projA}/email/messages/${msgId}`,
      `https://example.com/api/admin/email/messages/${msgId}`,
    ]) {
      const res = await SELF.fetch(url, { headers: { authorization: `Bearer ${readProjToken}` } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { body: { html: string; text: string } };
      expect(body.body.html).not.toContain(liveManage);
      expect(body.body.text).not.toContain(liveUnsub);
      expect(body.body.html).toContain("t=REDACTED");
    }

    // 3. People export
    const exportRead = await SELF.fetch(
      `https://example.com/api/admin/people/export?email=${encodeURIComponent(ctx.fixture.sharedEmail)}`,
      { headers: { authorization: `Bearer ${readInstToken}` } },
    );
    expect(exportRead.status).toBe(200);
    const expText = await exportRead.text();
    expect(expText).not.toContain(liveManage);
    expect(expText).not.toContain(liveUnsub);
    expect(expText).toContain("t=REDACTED");

    const exportSess = await ctx.adminFetch(
      `/api/admin/people/export?email=${encodeURIComponent(ctx.fixture.sharedEmail)}`,
    );
    expect(exportSess.status).toBe(200);
    expect(await exportSess.text()).toContain(liveManage);
  });

  // -------------------------------------------------------------------------
  // #3 (Medium): Draft token cannot self-confirm topic -> important retype
  // -------------------------------------------------------------------------
  it("#3: rejects draft-scoped topic->important category retype even with confirm_type_change:true, while admin succeeds", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const projA = ctx.fixture.projectA;

    const createCat = await ctx.adminFetch(
      `/api/admin/projects/${projA}/categories`,
      jsonPost({ id: "promo3", type: "topic", label: "Promo 3" }),
    );
    expect(createCat.status).toBe(201);

    const draftToken = await mintToken(ctx, "draft", projA);
    const blocked = await SELF.fetch(`https://example.com/api/admin/projects/${projA}/categories/promo3`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${draftToken}`, "content-type": "application/json" },
      body: JSON.stringify({ type: "important", confirm_type_change: true }),
    });
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: string }).error).toBe("insufficient_scope");
    expect((await ctx.scopeA.getCategory("promo3"))?.type).toBe("topic");

    // Admin session with confirm_type_change: true succeeds
    const allowed = await ctx.adminFetch(
      `/api/admin/projects/${projA}/categories/promo3`,
      jsonPatch({ type: "important", confirm_type_change: true }),
    );
    expect(allowed.status).toBe(200);
    expect((await ctx.scopeA.getCategory("promo3"))?.type).toBe("important");
  });

  // -------------------------------------------------------------------------
  // #4 (Low — confirm 3a fix): Draft token cannot toggle public_signup
  // -------------------------------------------------------------------------
  it("#4: draft token cannot toggle config.public_signup on PATCH /projects/:id", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const projA = ctx.fixture.projectA;
    const draftToken = await mintToken(ctx, "draft", projA);

    const res = await SELF.fetch(`https://example.com/api/admin/projects/${projA}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${draftToken}`, "content-type": "application/json" },
      body: JSON.stringify({ config: { public_signup: false } }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("insufficient_scope");
    const proj = await getProject(env, projA);
    expect(parseProjectConfig(proj!.config).public_signup).toBe(true);
  });

  // -------------------------------------------------------------------------
  // #5 (Low): Project-restricted tokens cannot read GET /api/admin/instance
  // -------------------------------------------------------------------------
  it("#5: project-restricted tokens receive 403 on GET /api/admin/instance and cannot read alert_email", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    await ctx.adminFetch("/api/admin/instance", jsonPatch({ defaults: { alert_email: "ops-secret@example.com" } }));

    const readProjToken = await mintToken(ctx, "read", ctx.fixture.projectA);
    const adminProjToken = await mintToken(ctx, "admin", ctx.fixture.projectA);
    for (const tok of [readProjToken, adminProjToken]) {
      const res = await SELF.fetch("https://example.com/api/admin/instance", {
        headers: { authorization: `Bearer ${tok}` },
      });
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).not.toContain("ops-secret@example.com");
    }

    // Unscoped read token and browser session still succeed
    const readInstToken = await mintToken(ctx, "read", null);
    const okRes = await SELF.fetch("https://example.com/api/admin/instance", {
      headers: { authorization: `Bearer ${readInstToken}` },
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toContain("ops-secret@example.com");
  });

  // -------------------------------------------------------------------------
  // #6 (Low): Unauthenticated source:"app"/"api" cannot downgrade website:"on"
  // -------------------------------------------------------------------------
  it("#6: unauthenticated source:'app'/'api' cannot downgrade website:'on' to single opt-in, while valid project API key can", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const projA = ctx.fixture.projectA;
    const proj = (await getProject(env, projA))!;
    const cfg = parseProjectConfig(proj.config);
    cfg.confirmation = {
      default: "on",
      website: "on",
      hosted_page: "on",
      app: "off",
      api: "off",
      attack_fallback: true,
    };
    await updateProject(env, projA, { config: JSON.stringify(cfg) });

    // Unauthenticated curl claiming source:"app" or "api" -> double opt-in ("check_email")
    for (const src of ["app", "api"] as const) {
      const email = `spoof-${src}@example.com`;
      const res = await SELF.fetch(`https://example.com/p/${projA}/v1/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.61" },
        body: JSON.stringify({ email, source: src }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, next: "check_email" });
      expect((await ctx.scopeA.subscriberByEmail(email))?.status).toBe("pending");
    }

    // Authenticated caller with a valid project API key gets single opt-in ("done")
    const rawKey = "bydel_sk_test_finding6_authenticated_single_opt_in";
    await ctx.scopeA.createApiKey({
      id: "k-f6",
      label: "F6 Key",
      keyPrefix: rawKey.slice(0, 16),
      keyHash: await hashApiKey(rawKey),
      categories: [],
      permissions: ["subscribers"],
    });
    // A key that may only send does not get to skip confirmation (least privilege, I1).
    const sendOnlyKey = "bydel_sk_test_finding6_send_only_key_cannot_skip";
    await ctx.scopeA.createApiKey({
      id: "k-f6-send",
      label: "F6 send-only key",
      keyPrefix: sendOnlyKey.slice(0, 16),
      keyHash: await hashApiKey(sendOnlyKey),
      categories: [],
    });
    const sendOnly = await SELF.fetch(`https://example.com/p/${projA}/v1/subscribe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.63",
        authorization: `Bearer ${sendOnlyKey}`,
      },
      body: JSON.stringify({ email: "send-only@example.com", source: "api" }),
    });
    expect(await sendOnly.json()).toEqual({ ok: true, next: "check_email" });
    const authed = await SELF.fetch(`https://example.com/p/${projA}/v1/subscribe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.62",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({ email: "trusted-api@example.com", source: "api" }),
    });
    expect(authed.status).toBe(200);
    expect(await authed.json()).toEqual({ ok: true, next: "done" });
    expect((await ctx.scopeA.subscriberByEmail("trusted-api@example.com"))?.status).toBe("subscribed");
  });

  // -------------------------------------------------------------------------
  // #7 (Low): Superseded confirmation token cannot trigger resends
  // -------------------------------------------------------------------------
  it("#7: superseded confirmation token is rejected for resend while current expired token still resends", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const projA = ctx.fixture.projectA;
    await env.DB.prepare("UPDATE senders SET check_status = 'ok' WHERE project_id = ?").bind(projA).run();
    const subId = "22222222-2222-4222-8222-222222222222";
    const nonceA = randomNonce();
    const tokenA = await newConfirmToken(env, projA, subId, nonceA);
    const nonceB = randomNonce();
    const tokenB = await newConfirmToken(env, projA, subId, nonceB);
    const hashB = await nonceHash(nonceB);
    const expiredAt = new Date(Date.now() - 60_000).toISOString();

    const createdNow = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO subscribers (project_id, id, email, name, status, channel, signup_build_channel, source, consent_method, consent_source, confirm_hash, confirm_expires_at, created_at, updated_at)
       VALUES (?, ?, 'resend-victim@example.com', NULL, 'pending', 'stable', 'stable', 'website', 'double_opt_in', 'website', ?, ?, ?, ?)`,
    )
      .bind(projA, subId, hashB, expiredAt, createdNow, createdNow)
      .run();

    const outboxBefore = (await ctx.scopeA.listOutbox(50)).length;

    // Superseded token A -> 400 invalid, no mail sent
    const badResend = await SELF.fetch(`https://example.com/p/${projA}/subscribe/confirm`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.71" },
      body: new URLSearchParams({ t: tokenA, resend: "1" }),
    });
    expect(badResend.status).toBe(400);
    expect((await ctx.scopeA.listOutbox(50)).length).toBe(outboxBefore);

    // Current (expired) token B -> 200 sent, fresh confirmation mail issued
    const okResend = await SELF.fetch(`https://example.com/p/${projA}/subscribe/confirm`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.72" },
      body: new URLSearchParams({ t: tokenB, resend: "1" }),
    });
    expect(okResend.status).toBe(200);
    expect((await ctx.scopeA.listOutbox(50)).length).toBe(outboxBefore + 1);
  });

  // -------------------------------------------------------------------------
  // #8 (Low): Validation failures on /v1/subscribe are rate-limited before D1 log writes
  // -------------------------------------------------------------------------
  it("#8: invalid subscribe flood is rate-limited before writing to public_request_hourly", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const projA = ctx.fixture.projectA;
    const statuses: number[] = [];

    for (let i = 0; i < 15; i += 1) {
      const res = await SELF.fetch(`https://example.com/p/${projA}/v1/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.88" },
        body: JSON.stringify({ email: "not-an-email" }),
      });
      statuses.push(res.status);
    }

    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(400));
    expect(statuses.slice(10)).toEqual(Array(5).fill(429));

    const row = await env.DB.prepare(
      "SELECT COALESCE(SUM(count), 0) AS total FROM public_request_hourly WHERE project_id = ? AND result = 'invalid_email'",
    )
      .bind(projA)
      .first<{ total: number }>();
    expect(row?.total).toBe(10);
  });

  // -------------------------------------------------------------------------
  // #9 (Low — confirm 3b fix): instance.public_url userinfo rejected across import/revert/setup/email-links
  // -------------------------------------------------------------------------
  it("#9: config import, revert, setup, and resolveProjectEmailBase reject userinfo public_url", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const evilUrl = "https://good.example@evil.example";

    // Import rejects userinfo
    const imp = await importConfig(env, {
      format: "bydel-config-v1",
      instance: { name: "X", public_url: evilUrl },
      projects: [],
    });
    expect(imp.ok).toBe(false);

    // Revert rejects userinfo
    const inst = (await getInstance(env))!;
    await recordConfigHistory(env, {
      projectId: null,
      entity: "instance",
      entityId: inst.id,
      before: { instance: { name: "Old", public_url: evilUrl }, defaults: {} },
      after: { instance: { name: "New", public_url: "https://good.example" }, defaults: {} },
    });
    const histRow = await env.DB.prepare("SELECT id FROM config_history ORDER BY id DESC LIMIT 1").first<{ id: number }>();
    const rev = await revertConfigHistoryEntry(env, histRow!.id, "test");
    expect(rev.ok).toBe(false);

    // Even if DB were poisoned directly, resolveProjectEmailBase refuses userinfo
    await env.DB.prepare("UPDATE instance SET public_url = ?").bind(evilUrl).run();
    const base = await resolveProjectEmailBase(env, ctx.fixture.projectA);
    expect(base).not.toContain("evil.example");
  });

  // -------------------------------------------------------------------------
  // #10 (Low): Every webhook adapter enforces the 1 MB body cap with 413
  // -------------------------------------------------------------------------
  it("#10: rejects >1 MB webhook payloads with 413 payload_too_large for all adapters", async () => {
    await createConnection(env, {
      id: "conn-mg-cap",
      adapter: "mailgun",
      label: "MG Cap",
      settings: JSON.stringify({ domain: "mg.example.com", region: "us" }),
      secretsEnc: await encryptSecrets(env, { api_key: "mg-key", webhook_signing_key: "wh-key" }),
      maxPerMinute: 60,
      dailyCap: null,
      queueHighWater: null,
      webhookSecretEnc: await encryptString(env, "wh-key"),
      isDefault: false,
    });
    await createConnection(env, {
      id: "conn-pm-cap",
      adapter: "postmark",
      label: "PM Cap",
      settings: JSON.stringify({ message_stream: "outbound" }),
      secretsEnc: await encryptSecrets(env, { server_token: "pm-tok", webhook_user: "u", webhook_pass: "p" }),
      maxPerMinute: 60,
      dailyCap: null,
      queueHighWater: null,
      webhookSecretEnc: null,
      isDefault: false,
    });
    await createConnection(env, {
      id: "conn-rs-cap",
      adapter: "resend",
      label: "Resend Cap",
      settings: JSON.stringify({}),
      secretsEnc: await encryptSecrets(env, { api_key: "re-key", webhook_secret: "whsec_dGVzdA==" }),
      maxPerMinute: 60,
      dailyCap: null,
      queueHighWater: null,
      webhookSecretEnc: await encryptString(env, "whsec_dGVzdA=="),
      isDefault: false,
    });
    await createConnection(env, {
      id: "conn-un-cap",
      adapter: "unsent",
      label: "Unsent Cap",
      settings: JSON.stringify({ base_url: "https://api.unsent.dev" }),
      secretsEnc: await encryptSecrets(env, { api_key: "un-key", webhook_secret: "whsec_dGVzdA==" }),
      maxPerMinute: 60,
      dailyCap: null,
      queueHighWater: null,
      webhookSecretEnc: await encryptString(env, "whsec_dGVzdA=="),
      isDefault: false,
    });
    await createConnection(env, {
      id: "conn-sg-cap",
      adapter: "sendgrid",
      label: "SendGrid Cap",
      settings: JSON.stringify({}),
      secretsEnc: await encryptSecrets(env, { api_key: "sg-key", webhook_public_key: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE" }),
      maxPerMinute: 60,
      dailyCap: null,
      queueHighWater: null,
      webhookSecretEnc: null,
      isDefault: false,
    });
    await createConnection(env, {
      id: "conn-ses-cap",
      adapter: "ses",
      label: "SES Cap",
      settings: JSON.stringify({ region: "us-east-1", sns_topic_arn: "arn:aws:sns:us-east-1:123456789012:bydel" }),
      secretsEnc: await encryptSecrets(env, { access_key_id: "AKIAIOSFODNN7EXAMPLE", secret_access_key: "ses-secret-key" }),
      maxPerMinute: 60,
      dailyCap: null,
      queueHighWater: null,
      webhookSecretEnc: null,
      isDefault: false,
    });

    const oversized = "x".repeat(1_000_001);
    for (const connId of ["conn-mg-cap", "conn-pm-cap", "conn-rs-cap", "conn-un-cap", "conn-sg-cap", "conn-ses-cap"]) {
      // With explicit content-length
      const res = await SELF.fetch(`https://example.com/api/webhooks/${connId}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: oversized,
      });
      expect(res.status, `expected 413 for ${connId}`).toBe(413);
      expect(((await res.json()) as { error: string }).error).toBe("payload_too_large");

      // Streamed without content-length header
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("a".repeat(600_000)));
          controller.enqueue(new TextEncoder().encode("b".repeat(500_000)));
          controller.close();
        },
      });
      const direct = await handleConnectionWebhook(
        env,
        connId,
        new Request(`https://example.com/api/webhooks/${connId}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: stream,
        }),
      );
      expect(direct.ok).toBe(false);
      expect(direct.status).toBe(413);
      expect(direct.error).toBe("payload_too_large");
    }
  });

  // -------------------------------------------------------------------------
  // #11 (Low): Turnstile token is NOT burned when project-overall tier rejects
  // -------------------------------------------------------------------------
  it("#11: does not burn a valid Turnstile token when subscribe_per_project rejects with 429", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const projA = ctx.fixture.projectA;

    const proj = (await getProject(env, projA))!;
    const cfg = parseProjectConfig(proj.config);
    cfg.rate_limits = {
      ...cfg.rate_limits,
      subscribe_per_project: 1,
    };
    await updateProject(env, projA, { config: JSON.stringify(cfg) });
    await updateProjectTurnstileSettings(env, (await getProject(env, projA))!, {
      mode: "always",
      site_key: "1x00000000000000000000AA",
      secret_key: "1x0000000000000000000000000000000AA",
      allowed_hostnames: ["example.com"],
    });

    const verifiedTokens: string[] = [];
    setTurnstileTransport(async (req) => {
      verifiedTokens.push(req.response);
      return { success: true, hostname: "example.com" };
    });

    // 1. First subscribe with token-one succeeds
    const r1 = await SELF.fetch(`https://example.com/p/${projA}/v1/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.111" },
      body: JSON.stringify({ email: "one@example.com", source: "website", turnstile_token: "token-one-valid" }),
    });
    expect(r1.status).toBe(200);
    expect(verifiedTokens).toEqual(["token-one-valid"]);

    // 2. Second subscribe with token-two hits project_overall 429 BEFORE siteverify
    const r2 = await SELF.fetch(`https://example.com/p/${projA}/v1/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.111" },
      body: JSON.stringify({ email: "two@example.com", source: "website", turnstile_token: "token-two-valid" }),
    });
    expect(r2.status).toBe(429);
    // siteverify was NOT called for token-two-valid
    expect(verifiedTokens).toEqual(["token-one-valid"]);

    // 3. Raise subscribe_per_project to 300 and retry with token-two-valid -> succeeds!
    const cfg2 = parseProjectConfig((await getProject(env, projA))!.config);
    cfg2.rate_limits = { ...cfg2.rate_limits, subscribe_per_project: 300 };
    await updateProject(env, projA, { config: JSON.stringify(cfg2) });

    const r3 = await SELF.fetch(`https://example.com/p/${projA}/v1/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.111" },
      body: JSON.stringify({ email: "two@example.com", source: "website", turnstile_token: "token-two-valid" }),
    });
    expect(r3.status).toBe(200);
    expect(verifiedTokens).toEqual(["token-one-valid", "token-two-valid"]);
  });

  // -------------------------------------------------------------------------
  // #12 (Info): POST /{p}/v1/send throttles API-key authentication failures
  // -------------------------------------------------------------------------
  it("#12: throttles repeated invalid API keys on POST /{p}/v1/send with 429 and Retry-After", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const projA = ctx.fixture.projectA;

    const statuses: number[] = [];
    let lastRetryAfter: string | null = null;
    for (let i = 0; i < 32; i += 1) {
      const res = await SELF.fetch(`https://example.com/p/${projA}/v1/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.120",
          authorization: `Bearer bydel_sk_wrong_attempt_${String(i).padStart(4, "0")}`,
        },
        body: JSON.stringify({ category: "receipt", to: "user@example.com" }),
      });
      statuses.push(res.status);
      if (res.status === 429) {
        lastRetryAfter = res.headers.get("retry-after");
      }
    }

    expect(statuses.slice(0, 30)).toEqual(Array(30).fill(401));
    expect(statuses[30]).toBe(429);
    expect(statuses[31]).toBe(429);
    expect(Number(lastRetryAfter)).toBeGreaterThan(0);

    // Different IP is unaffected
    const otherIp = await SELF.fetch(`https://example.com/p/${projA}/v1/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.121",
        authorization: "Bearer bydel_sk_wrong_other_ip_0001",
      },
      body: JSON.stringify({ category: "receipt", to: "user@example.com" }),
    });
    expect(otherIp.status).toBe(401);
  });
});
