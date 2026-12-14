import { describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { createClashContext } from "./clash-helpers";
import {
  addSuppression,
  hashPersonEmail,
  isSuppressed,
  removeProjectHost,
  scope,
} from "../src/data";
import {
  createValidatedConnection,
  handleConnectionWebhook,
  sendCampaignBatch,
  sendImmediateMessage,
} from "../src/delivery";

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
});
