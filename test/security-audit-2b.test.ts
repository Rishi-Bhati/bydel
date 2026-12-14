import { describe, expect, it, vi } from "vitest";
import { SELF, env } from "cloudflare:test";
import { createClashContext } from "./clash-helpers";
import {
  addSuppression,
  getConnection,
  hashPersonEmail,
  isSuppressed,
  listConfigHistory,
  recordConfigHistory,
  removeProjectHost,
  scope,
} from "../src/data";
import {
  createValidatedConnection,
  handleConnectionWebhook,
  sendCampaignBatch,
  sendImmediateMessage,
} from "../src/delivery";
import { importConfig, revertConfigHistoryEntry } from "../src/admin-config-io";
import { sesAdapter } from "../src/adapters/ses";
import { resendAdapter } from "../src/adapters/resend";
import { postmarkAdapter } from "../src/adapters/postmark";
import { sendgridAdapter } from "../src/adapters/sendgrid";
import { mailgunAdapter } from "../src/adapters/mailgun";
import { EMAIL_PREVIEW_CSP } from "../src/http";

function extractHttpListUnsubscribe(header: string | undefined): string | null {
  if (!header) return null;
  const match = /<(https?:\/\/[^>]+)>/i.exec(header);
  return match ? match[1]! : null;
}

describe("Security audit 2b regressions", () => {
  it("Finding 9: path-routed /p/beta List-Unsubscribe works and unsubscribes only beta (never alpha)", async () => {
    const ctx = await createClashContext();
    const projectA = ctx.fixture.projectA;
    const projectB = ctx.fixture.projectB;
    const subId = ctx.fixture.sharedSubscriberId;
    const email = ctx.fixture.sharedEmail;

    // Make projectB path-only (no custom host) so links must use /p/<projectB>/...
    await removeProjectHost(env, projectB, "beta.example.com");

    // Create a fake HTTP connection so we can inspect the exact List-Unsubscribe header emitted by sendImmediateMessage
    const conn = await createValidatedConnection(env, {
      id: "conn-f9-resend",
      label: "Fake Resend for Finding 9",
      adapter: "resend",
      settings: { base_url: "https://api.resend.example.com" },
      secrets: { api_key: "re_test_1234567890abcdef" },
      dailyCap: 100,
    });
    expect(conn.ok).toBe(true);
    if (!conn.ok) throw new Error(conn.error);

    let capturedListUnsub: string | undefined;
    const fakeFetch: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        headers?: Record<string, string>;
      };
      capturedListUnsub = payload.headers?.["List-Unsubscribe"];
      return new Response(JSON.stringify({ id: "re_msg_1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const resB = await sendImmediateMessage(
      env,
      {
        projectId: projectB,
        categoryId: ctx.fixture.sharedCategoryId,
        connectionId: conn.connection.id,
        to: email,
        subject: "Beta update",
        html: "<p>Hello beta</p>",
        text: "Hello beta",
        subscriberId: subId,
      },
      { fetch: fakeFetch },
    );
    expect(resB.ok).toBe(true);

    const headerUnsubUrl = extractHttpListUnsubscribe(capturedListUnsub);
    expect(headerUnsubUrl).not.toBeNull();
    expect(headerUnsubUrl).toContain(`/p/${projectB}/subscribe/unsubscribe?t=`);

    // Also test sendCampaignBatch for projectB (campaign mail writes the unsubscribe link into body)
    const dbB = scope(env, projectB);
    await dbB.queueCampaignRecipients(ctx.fixture.sharedCampaignId, "all", null, "2026-12-10T10:05:00.000Z");
    const batchRes = await sendCampaignBatch(env, projectB, ctx.fixture.sharedCampaignId, 10);
    expect(batchRes.sent).toBe(1);

    const outboxB = await dbB.listOutbox(10);
    expect(outboxB.length).toBeGreaterThanOrEqual(1);
    const campaignMail = (await dbB.getOutboxItem(outboxB[0]!.id))!;
    const unsubMatch = /https?:\/\/[^\s"<]+subscribe\/unsubscribe\?t=[^\s"<]+/.exec(campaignMail.text);
    expect(unsubMatch).not.toBeNull();
    expect(unsubMatch![0]).toContain(`/p/${projectB}/subscribe/unsubscribe?t=`);

    // Follow the List-Unsubscribe header URL with one-click POST
    const postRes = await SELF.fetch(headerUnsubUrl!, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    expect(postRes.status).toBe(200);

    // Must unsubscribe ONLY in beta, never in alpha
    const subB = await dbB.subscriberById(subId);
    const subA = await ctx.scopeA.subscriberById(subId);
    expect(subB?.status).toBe("unsubscribed");
    expect(subA?.status).toBe("subscribed");

    // Verify custom-host projectA emits https://alpha.example.com/subscribe/unsubscribe?t=...
    // (no /p/alpha prefix) and following it unsubscribes alpha.
    await ctx.scopeA.queueCampaignRecipients(ctx.fixture.sharedCampaignId, "all", null, "2026-12-10T10:06:00.000Z");
    const batchA = await sendCampaignBatch(env, projectA, ctx.fixture.sharedCampaignId, 10);
    expect(batchA.sent).toBe(1);
    const outboxA = await ctx.scopeA.listOutbox(10);
    const mailA = (await ctx.scopeA.getOutboxItem(outboxA[0]!.id))!;
    const unsubMatchA = /https?:\/\/[^\s"<]+subscribe\/unsubscribe\?t=[^\s"<]+/.exec(mailA.text);
    expect(unsubMatchA).not.toBeNull();
    const unsubUrlA = unsubMatchA![0]!;
    expect(unsubUrlA).toMatch(/^https:\/\/alpha\.example\.com\/subscribe\/unsubscribe\?t=/);

    const postResA = await SELF.fetch(unsubUrlA, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    expect(postResA.status).toBe(200);
    expect((await ctx.scopeA.subscriberById(subId))?.status).toBe("unsubscribed");
  });

  it("Finding 9: fetchCampaignBatchCandidates filters both suppressions and suppression_hashes", async () => {
    const ctx = await createClashContext();
    const projectA = ctx.fixture.projectA;
    const dbA = ctx.scopeA;
    const at = "2026-12-10T11:00:00.000Z";

    // Create three subscribers: one plain-suppressed, one hash-suppressed (erased), one clean
    const plainEmail = "plain-suppressed@example.com";
    const hashEmail = "erased-suppressed@example.com";
    const cleanEmail = "clean-recipient@example.com";

    const plainId = "91000000-0000-4000-8000-000000000001";
    const hashId = "91000000-0000-4000-8000-000000000002";
    const cleanId = "91000000-0000-4000-8000-000000000003";

    for (const [id, email, name] of [
      [plainId, plainEmail, "Plain Suppressed"],
      [hashId, hashEmail, "Hash Suppressed"],
      [cleanId, cleanEmail, "Clean Recipient"],
    ] as const) {
      await dbA.createSubscriber({
        id,
        email,
        name,
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        confirmedAt: at,
        consentAt: at,
        at,
      });
    }

    await addSuppression(env, plainEmail, "bounce", projectA);
    const emailHash = await hashPersonEmail(env, hashEmail);
    await env.DB.prepare(
      "INSERT OR REPLACE INTO suppression_hashes (email_hash, reason, created_at) VALUES (?, 'manual', ?)",
    )
      .bind(emailHash, at)
      .run();

    await dbA.queueCampaignRecipients(ctx.fixture.sharedCampaignId, "all", null, at);
    const batch = await sendCampaignBatch(env, projectA, ctx.fixture.sharedCampaignId, 10);
    // sharedEmail (from clash fixture) + cleanEmail = 2 sent; plainEmail + hashEmail = 2 skipped
    expect(batch.sent).toBe(2);
    expect(batch.skipped).toBe(2);

    const outbox = await dbA.listOutbox(20);
    const sentTo = outbox.map((m) => m.to_address);
    expect(sentTo).toContain(cleanEmail);
    expect(sentTo).not.toContain(plainEmail);
    expect(sentTo).not.toContain(hashEmail);
  });

  it("Finding 7: Mailgun rejects non-integer and >60s future timestamps and blocks split-replay attacks", async () => {
    await createClashContext();
    const signingKey = "mg-signing-key-test-1234567890";
    const conn = await createValidatedConnection(env, {
      id: "conn-f7-mailgun",
      label: "Mailgun Finding 7",
      adapter: "mailgun",
      settings: { domain: "mg.example.com", region: "us" },
      secrets: { api_key: "key-test-1234567890", webhook_signing_key: signingKey },
      dailyCap: 100,
    });
    expect(conn.ok).toBe(true);
    if (!conn.ok) throw new Error(conn.error);

    async function signMailgun(timestamp: string, token: string): Promise<string> {
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(signingKey),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const mac = new Uint8Array(
        await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(timestamp + token)),
      );
      return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
    }

    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Fractional timestamp ("<now>.5") must be rejected
    const fracTs = `${nowSec}.5`;
    const fracToken = "abc123token";
    const fracSig = await signMailgun(fracTs, fracToken);
    const fracRes = await handleConnectionWebhook(
      env,
      conn.connection.id,
      new Request("https://example.com/api/webhooks/conn-f7-mailgun", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          signature: { timestamp: fracTs, token: fracToken, signature: fracSig },
          "event-data": { event: "delivered", recipient: "user@example.com", timestamp: nowSec },
        }),
      }),
    );
    expect(fracRes.status).toBe(401);

    // 2. Future timestamp beyond 60s skew (+120s) must be rejected
    const futureTs = String(nowSec + 120);
    const futureToken = "future-token-1";
    const futureSig = await signMailgun(futureTs, futureToken);
    const futureRes = await handleConnectionWebhook(
      env,
      conn.connection.id,
      new Request("https://example.com/api/webhooks/conn-f7-mailgun", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          signature: { timestamp: futureTs, token: futureToken, signature: futureSig },
          "event-data": { event: "delivered", recipient: "user@example.com", timestamp: nowSec },
        }),
      }),
    );
    expect(futureRes.status).toBe(401);

    // 3. Valid integer timestamp succeeds once; replaying the same signature (even with altered event-data)
    //    or splitting timestamp+token is rejected with 401 and never suppresses the victim.
    const goodTs = String(nowSec);
    const goodToken = "legit-token-12345";
    const goodSig = await signMailgun(goodTs, goodToken);
    const firstRes = await handleConnectionWebhook(
      env,
      conn.connection.id,
      new Request("https://example.com/api/webhooks/conn-f7-mailgun", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          signature: { timestamp: goodTs, token: goodToken, signature: goodSig },
          "event-data": { event: "delivered", recipient: "victim-mg-split@example.com", timestamp: nowSec },
        }),
      }),
    );
    expect(firstRes.status).toBe(200);

    // Direct replay with forged complained event-data -> 401
    const replayRes = await handleConnectionWebhook(
      env,
      conn.connection.id,
      new Request("https://example.com/api/webhooks/conn-f7-mailgun", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          signature: { timestamp: goodTs, token: goodToken, signature: goodSig },
          "event-data": { event: "complained", recipient: "victim-mg-split@example.com", timestamp: nowSec },
        }),
      }),
    );
    expect(replayRes.status).toBe(401);

    // Split-replay attempt: shift leading digit from token into timestamp (or vice versa) with same signature -> 401
    const splitRes = await handleConnectionWebhook(
      env,
      conn.connection.id,
      new Request("https://example.com/api/webhooks/conn-f7-mailgun", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          signature: { timestamp: goodTs.slice(0, -1), token: goodTs.slice(-1) + goodToken, signature: goodSig },
          "event-data": { event: "complained", recipient: "victim-mg-split@example.com", timestamp: nowSec },
        }),
      }),
    );
    expect(splitRes.status).toBe(401);
    expect(await isSuppressed(env, "victim-mg-split@example.com")).toBe(false);
  });

  it("Finding 10: legacy POST /api/admin/campaigns/:id/test rejects multi-recipient input and sendImmediateMessage enforces single recipient", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    // Create a campaign on the default project (used by legacy /api/admin/campaigns/:id/test)
    const defaultDb = scope(env, "default");
    const campId = "91000000-0000-4000-8000-000000000010";
    await defaultDb.createCampaign({
      id: campId,
      categoryId: "updates",
      subject: "Legacy Test",
      preview: "Preview",
      bodyMd: "Hello",
      audience: "all",
      platform: null,
      at: "2026-12-10T12:00:00.000Z",
    });

    const res = await ctx.adminFetch(`/api/admin/campaigns/${campId}/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: "a@example.com, b@example.com" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("invalid_email");

    // Also verify sendImmediateMessage itself rejects comma-separated recipients on non-transactional ("test") sends
    const immRes = await sendImmediateMessage(env, {
      projectId: ctx.fixture.projectA,
      categoryId: "test",
      to: "a@example.com, b@example.com",
      subject: "Test",
      html: "<p>Hi</p>",
      text: "Hi",
    });
    expect(immRes.ok).toBe(false);
  });

  it("Finding 12: SendGrid and Postmark events without event_id get deterministic fallback IDs and SendGrid rejects >60s future timestamps", async () => {
    await createClashContext();

    // 1. Postmark Delivery without ID: second identical webhook must be deduped (duplicates: 1)
    const pmConn = await createValidatedConnection(env, {
      id: "conn-f12-postmark",
      label: "Postmark Finding 12",
      adapter: "postmark",
      settings: { message_stream: "outbound" },
      secrets: {
        server_token: "pm-server-token-1234",
        webhook_username: "pmuser",
        webhook_password: "pmpassword1234",
      },
      dailyCap: 100,
    });
    expect(pmConn.ok).toBe(true);
    if (!pmConn.ok) throw new Error(pmConn.error);

    const pmAuth = `Basic ${btoa("pmuser:pmpassword1234")}`;
    const pmBody = JSON.stringify({
      RecordType: "Delivery",
      MessageID: "pm-msg-f12",
      Recipient: "pm-user@example.com",
      DeliveredAt: "2026-12-14T12:00:00Z",
      Details: "250 OK",
    });

    const pmFirst = await handleConnectionWebhook(
      env,
      pmConn.connection.id,
      new Request("https://example.com/api/webhooks/conn-f12-postmark", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: pmAuth },
        body: pmBody,
      }),
    );
    expect(pmFirst.ok).toBe(true);
    expect(pmFirst.processed).toBe(1);
    expect(pmFirst.duplicates).toBe(0);

    const pmReplay = await handleConnectionWebhook(
      env,
      pmConn.connection.id,
      new Request("https://example.com/api/webhooks/conn-f12-postmark", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: pmAuth },
        body: pmBody,
      }),
    );
    expect(pmReplay.ok).toBe(true);
    expect(pmReplay.processed).toBe(0);
    expect(pmReplay.duplicates).toBe(1);

    // 2. SendGrid ECDSA P-256 webhook: dedupe event missing sg_event_id and reject >60s future timestamp
    const keyPair = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keyPair.publicKey));
    let spkiBin = "";
    for (const b of spki) spkiBin += String.fromCharCode(b);
    const publicKeyB64 = btoa(spkiBin);

    function rawToDer(raw: Uint8Array): Uint8Array {
      const encodeInt = (bytes: Uint8Array): Uint8Array => {
        let i = 0;
        while (i < bytes.length - 1 && bytes[i] === 0) i += 1;
        const trimmed = bytes.slice(i);
        const needsPad = (trimmed[0]! & 0x80) !== 0;
        const out = new Uint8Array(2 + trimmed.length + (needsPad ? 1 : 0));
        out[0] = 0x02;
        out[1] = trimmed.length + (needsPad ? 1 : 0);
        if (needsPad) {
          out[2] = 0x00;
          out.set(trimmed, 3);
        } else {
          out.set(trimmed, 2);
        }
        return out;
      };
      const r = encodeInt(raw.slice(0, 32));
      const s = encodeInt(raw.slice(32, 64));
      const seq = new Uint8Array(2 + r.length + s.length);
      seq[0] = 0x30;
      seq[1] = r.length + s.length;
      seq.set(r, 2);
      seq.set(s, 2 + r.length);
      return seq;
    }

    async function signSendGrid(timestamp: string, rawBody: string): Promise<string> {
      const rawSig = new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          keyPair.privateKey,
          new TextEncoder().encode(timestamp + rawBody),
        ),
      );
      const der = rawToDer(rawSig);
      let bin = "";
      for (const b of der) bin += String.fromCharCode(b);
      return btoa(bin);
    }

    const sgConn = await createValidatedConnection(env, {
      id: "conn-f12-sendgrid",
      label: "SendGrid Finding 12",
      adapter: "sendgrid",
      settings: { event_webhook_public_key: publicKeyB64 },
      secrets: { api_key: "SG.test-key-1234567890" },
      dailyCap: 100,
    });
    expect(sgConn.ok).toBe(true);
    if (!sgConn.ok) throw new Error(sgConn.error);

    const nowSec = Math.floor(Date.now() / 1000);
    const sgBody = JSON.stringify([
      {
        event: "delivered",
        email: "sg-user@example.com",
        timestamp: nowSec,
        sg_message_id: "sgmsg1.filter-0",
      },
    ]);

    // Future timestamp (+120s > 60s skew) must be rejected with 401
    const futureTs = String(nowSec + 120);
    const futureSig = await signSendGrid(futureTs, sgBody);
    const sgFuture = await handleConnectionWebhook(
      env,
      sgConn.connection.id,
      new Request("https://example.com/api/webhooks/conn-f12-sendgrid", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-twilio-email-event-webhook-timestamp": futureTs,
          "x-twilio-email-event-webhook-signature": futureSig,
        },
        body: sgBody,
      }),
    );
    expect(sgFuture.status).toBe(401);

    // Valid timestamp without sg_event_id succeeds once, then dedupes on replay
    const validTs = String(nowSec);
    const validSig = await signSendGrid(validTs, sgBody);
    const sgFirst = await handleConnectionWebhook(
      env,
      sgConn.connection.id,
      new Request("https://example.com/api/webhooks/conn-f12-sendgrid", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-twilio-email-event-webhook-timestamp": validTs,
          "x-twilio-email-event-webhook-signature": validSig,
        },
        body: sgBody,
      }),
    );
    expect(sgFirst.ok).toBe(true);
    expect(sgFirst.processed).toBe(1);
    expect(sgFirst.duplicates).toBe(0);

    const sgReplay = await handleConnectionWebhook(
      env,
      sgConn.connection.id,
      new Request("https://example.com/api/webhooks/conn-f12-sendgrid", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-twilio-email-event-webhook-timestamp": validTs,
          "x-twilio-email-event-webhook-signature": validSig,
        },
        body: sgBody,
      }),
    );
    expect(sgReplay.ok).toBe(true);
    expect(sgReplay.processed).toBe(0);
    expect(sgReplay.duplicates).toBe(1);
  });

  it("Finding 13: importConfig strips secret keys and validates instance_defaults; revert validates snapshots", async () => {
    const ctx = await createClashContext();
    const projectId = ctx.fixture.projectA;

    // 1) importConfig rejects invalid instance_defaults
    const badDefaults = await importConfig(
      env,
      {
        version: 1,
        instance_defaults: { daily_cap: -10, alert_email: "not-an-email" },
      },
      { mode: "merge", actor: "test" },
    );
    expect(badDefaults.ok).toBe(false);
    if (!badDefaults.ok) {
      expect(badDefaults.problems.some((p) => p.path.includes("daily_cap"))).toBe(true);
      expect(badDefaults.problems.some((p) => p.path.includes("alert_email"))).toBe(true);
    }

    // 2) importConfig strips secret-schema keys from connection settings
    const imp = await importConfig(
      env,
      {
        version: 1,
        connections: [
          {
            id: "conn-f13-import",
            label: "Imported Resend",
            adapter: "resend",
            settings: {
              base_url: "https://api.resend.example.com",
              api_key: "re_leaked_in_settings_should_be_stripped",
            },
            daily_cap: 50,
            enabled: true,
          },
        ],
      },
      { mode: "merge", actor: "test" },
    );
    expect(imp.ok).toBe(true);
    const savedConn = await getConnection(env, "conn-f13-import");
    expect(savedConn).not.toBeNull();
    const parsedSettings = JSON.parse(savedConn!.settings) as Record<string, unknown>;
    expect(parsedSettings.api_key).toBeUndefined();
    expect(parsedSettings.base_url).toBe("https://api.resend.example.com");

    // 3) revertConfigHistoryEntry runs validators and rejects invalid snapshots
    await recordConfigHistory(env, {
      projectId,
      entity: "sender",
      entityId: "snd-f13-bad",
      before: {
        id: "snd-f13-bad",
        project_id: projectId,
        label: "Bad Sender",
        from_email: "not-an-email",
        from_name: "Bad",
        reply_to: null,
        connection_id: "conn-f13-import",
        daily_cap: null,
        enabled: 1,
      },
      after: null,
    });
    const senderHist = await listConfigHistory(env, { projectId, entity: "sender", limit: 5 });
    const badSenderEntry = senderHist.find((h) => h.entity_id === "snd-f13-bad");
    expect(badSenderEntry).toBeDefined();
    const revSender = await revertConfigHistoryEntry(env, badSenderEntry!.id);
    expect(revSender.ok).toBe(false);

    await recordConfigHistory(env, {
      projectId: null,
      entity: "instance",
      entityId: "instance",
      before: { defaults: { daily_cap: -5 } },
      after: { defaults: { daily_cap: 100 } },
    });
    const instHist = await listConfigHistory(env, { entity: "instance", limit: 5 });
    const badInstanceEntry = instHist.find((h) => h.entity_id === "instance");
    expect(badInstanceEntry).toBeDefined();
    const revInstance = await revertConfigHistoryEntry(env, badInstanceEntry!.id);
    expect(revInstance.ok).toBe(false);
  });

  it("Finding 13: public subscribe runs cheap checks before verifyTurnstileToken", async () => {
    const ctx = await createClashContext();
    const projectA = ctx.fixture.projectA;
    const origFetch = globalThis.fetch;
    const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("challenges.cloudflare.com/turnstile")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return origFetch(input, init);
    });
    globalThis.fetch = fetchSpy;
    try {
      // Invalid email with a Turnstile token must fail cheaply without calling siteverify
      const invalidRes = await SELF.fetch(`https://example.com/p/${projectA}/v1/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.41" },
        body: JSON.stringify({
          email: "not-a-valid-email",
          turnstile_token: "tok-invalid-email-check",
        }),
      });
      expect(invalidRes.status).toBe(400);

      // Honeypot submission with a Turnstile token must return fake 200 without calling siteverify
      const hpRes = await SELF.fetch(`https://example.com/p/${projectA}/v1/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.42" },
        body: JSON.stringify({
          email: "bot@example.com",
          hp: "filled-by-bot",
          turnstile_token: "tok-honeypot-check",
        }),
      });
      expect(hpRes.status).toBe(200);

      const turnstileCalls = fetchSpy.mock.calls.filter(([input]) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return u.includes("challenges.cloudflare.com/turnstile");
      });
      expect(turnstileCalls.length).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("Finding 13: outbound adapter fetches set redirect: manual and treat 3xx as error", async () => {
    const sampleMsg = {
      from: "News <news@example.com>",
      to: "reader@example.com",
      subject: "Redirect test",
      html: "<p>Hi</p>",
      text: "Hi",
    };

    const make302Fetch = () => {
      const redirects: Array<RequestRedirect | undefined> = [];
      const fn: typeof fetch = async (_input, init) => {
        redirects.push(init?.redirect);
        return new Response("", {
          status: 302,
          headers: { location: "https://internal.example.com/leak" },
        });
      };
      return { fn, redirects };
    };

    // SES
    {
      const { fn, redirects } = make302Fetch();
      const res = await sesAdapter.send(
        {
          settings: { region: "us-east-1", access_key_id: "AKIAIOSFODNN7EXAMPLE" },
          secrets: { secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
          fetch: fn,
        },
        sampleMsg,
      );
      expect(res.ok).toBe(false);
      expect(redirects).toEqual(["manual"]);
    }

    // Resend
    {
      const { fn, redirects } = make302Fetch();
      const res = await resendAdapter.send(
        {
          settings: { base_url: "https://api.resend.example.com" },
          secrets: { api_key: "re_test_1234567890" },
          fetch: fn,
        },
        sampleMsg,
      );
      expect(res.ok).toBe(false);
      expect(redirects).toEqual(["manual"]);
    }

    // Postmark
    {
      const { fn, redirects } = make302Fetch();
      const res = await postmarkAdapter.send(
        {
          settings: { base_url: "https://api.postmarkapp.example.com" },
          secrets: { server_token: "pm_test_1234567890" },
          fetch: fn,
        },
        sampleMsg,
      );
      expect(res.ok).toBe(false);
      expect(redirects).toEqual(["manual"]);
    }

    // SendGrid
    {
      const { fn, redirects } = make302Fetch();
      const res = await sendgridAdapter.send(
        {
          settings: { base_url: "https://api.sendgrid.example.com" },
          secrets: { api_key: "SG.test_1234567890" },
          fetch: fn,
        },
        sampleMsg,
      );
      expect(res.ok).toBe(false);
      expect(redirects).toEqual(["manual"]);
    }

    // Mailgun
    {
      const { fn, redirects } = make302Fetch();
      const res = await mailgunAdapter.send(
        {
          settings: { domain: "mg.example.com", region: "us" },
          secrets: { api_key: "key-test-1234567890" },
          fetch: fn,
        },
        sampleMsg,
      );
      expect(res.ok).toBe(false);
      expect(redirects).toEqual(["manual"]);
    }
  });

  it("Finding 15: EMAIL_PREVIEW_CSP includes base-uri 'none' and form-action 'none'", () => {
    expect(EMAIL_PREVIEW_CSP).toContain("base-uri 'none'");
    expect(EMAIL_PREVIEW_CSP).toContain("form-action 'none'");
  });
});
