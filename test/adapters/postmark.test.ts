import { describe, expect, it } from "vitest";
import { postmarkAdapter } from "../../src/adapters/postmark";
import { WebhookSignatureError } from "../../src/adapters/types";
import type { Connection, OutgoingMessage } from "../../src/adapters/types";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function makeFakeFetch(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
): { fetch: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const body = typeof init?.body === "string" ? init.body : "";
    const recorded: RecordedRequest = { url, method, headers, body };
    requests.push(recorded);
    return handler(recorded);
  };
  return { fetch: fakeFetch, requests };
}

function makeConn(
  fakeFetch?: typeof fetch,
  overrides?: { settings?: Connection["settings"]; secrets?: Connection["secrets"] },
): Connection {
  return {
    id: "conn_postmark_1",
    kind: "postmark",
    settings: overrides?.settings ?? { message_stream: "outbound" },
    secrets: overrides?.secrets ?? {
      server_token: "pm_server_token_example",
      account_token: "pm_account_token_example",
      webhook_username: "pm_user",
      webhook_password: "pm_password:with:colon",
    },
    fetch: fakeFetch,
  };
}

describe("postmarkAdapter", () => {
  it("exposes expected metadata and capabilities", () => {
    expect(postmarkAdapter.kind).toBe("postmark");
    expect(postmarkAdapter.capabilities).toEqual({
      replyTo: true,
      customHeaders: true,
      idempotency: false,
      statusLookup: true,
      webhooks: true,
      bounces: true,
      priority: false,
      queueDepth: false,
      batchSize: 500,
      maxMessageBytes: 10 * 1024 * 1024,
    });
  });

  describe("validate", () => {
    it("accepts valid server_token, stream and basic auth secrets", () => {
      expect(
        postmarkAdapter.validate(
          { message_stream: "broadcast" },
          { server_token: "pm_srv", webhook_username: "u", webhook_password: "p" },
        ),
      ).toEqual([]);
    });

    it("rejects missing server_token, invalid stream, and half-configured webhook auth", () => {
      expect(postmarkAdapter.validate({}, {}).map((p) => p.field)).toEqual(["server_token"]);
      expect(
        postmarkAdapter.validate({ message_stream: "bad stream!" }, { server_token: "pm_srv" }).map((p) => p.field),
      ).toEqual(["message_stream"]);
      expect(
        postmarkAdapter.validate({}, { server_token: "pm_srv", webhook_username: "only_user" }).map((p) => p.field),
      ).toEqual(["webhook_password"]);
    });
  });

  describe("testConnection", () => {
    it("returns ok when GET /server succeeds", async () => {
      const { fetch, requests } = makeFakeFetch(
        () => new Response(JSON.stringify({ ID: 123, Name: "Bydel Server" }), { status: 200 }),
      );
      const res = await postmarkAdapter.testConnection(makeConn(fetch));
      expect(res).toEqual({
        ok: true,
        code: "ok",
        message: "Connected to Postmark.",
        details: { server_id: 123, name: "Bydel Server" },
      });
      expect(requests[0]?.url).toBe("https://api.postmarkapp.com/server");
      expect(requests[0]?.headers["x-postmark-server-token"]).toBe("pm_server_token_example");
    });

    it("returns bad_credentials on 401", async () => {
      const { fetch } = makeFakeFetch(
        () => new Response(JSON.stringify({ ErrorCode: 10, Message: "Invalid token" }), { status: 401 }),
      );
      const res = await postmarkAdapter.testConnection(makeConn(fetch));
      expect(res.ok).toBe(false);
      expect(res.code).toBe("bad_credentials");
    });

    it("returns unreachable on network error", async () => {
      const { fetch } = makeFakeFetch(() => Promise.reject(new Error("dns failure")));
      const res = await postmarkAdapter.testConnection(makeConn(fetch));
      expect(res.ok).toBe(false);
      expect(res.code).toBe("unreachable");
    });
  });

  describe("checkSender", () => {
    it("succeeds when domain is DKIMVerified", async () => {
      const { fetch, requests } = makeFakeFetch((req) => {
        if (req.url.startsWith("https://api.postmarkapp.com/domains")) {
          return new Response(
            JSON.stringify({
              TotalCount: 1,
              Domains: [{ ID: 1, Name: "example.com", DKIMVerified: true }],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ TotalCount: 0, SenderSignatures: [] }), { status: 200 });
      });

      const res = await postmarkAdapter.checkSender(makeConn(fetch), "News <news@example.com>");
      expect(res.ok).toBe(true);
      expect(res.code).toBe("ok");
      expect(requests[0]?.headers["x-postmark-account-token"]).toBe("pm_account_token_example");
    });

    it("falls back to SenderSignatures when domain is not DKIM-verified", async () => {
      const { fetch } = makeFakeFetch((req) => {
        if (req.url.startsWith("https://api.postmarkapp.com/domains")) {
          return new Response(
            JSON.stringify({
              TotalCount: 1,
              Domains: [{ ID: 1, Name: "example.com", DKIMVerified: false }],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            TotalCount: 1,
            SenderSignatures: [{ ID: 2, EmailAddress: "news@example.com", Confirmed: true }],
          }),
          { status: 200 },
        );
      });

      const res = await postmarkAdapter.checkSender(makeConn(fetch), "news@example.com");
      expect(res.ok).toBe(true);
      expect(res.code).toBe("ok");
    });

    it("returns sender_not_verified when neither domain nor signature is verified", async () => {
      const { fetch } = makeFakeFetch((req) => {
        if (req.url.startsWith("https://api.postmarkapp.com/domains")) {
          return new Response(JSON.stringify({ TotalCount: 0, Domains: [] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            TotalCount: 1,
            SenderSignatures: [{ ID: 2, EmailAddress: "news@example.com", Confirmed: false }],
          }),
          { status: 200 },
        );
      });

      const res = await postmarkAdapter.checkSender(makeConn(fetch), "news@example.com");
      expect(res.ok).toBe(false);
      expect(res.code).toBe("sender_not_verified");
    });
  });

  describe("send and sendBatch", () => {
    const sampleMsg: OutgoingMessage = {
      to: "alice@example.com",
      from: "Bydel <news@example.com>",
      reply_to: "reply@example.com",
      subject: "Issue 42",
      html: "<p>Hello</p>",
      text: "Hello",
      headers: {
        "List-Unsubscribe": "<https://example.com/unsub>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
      idempotency_key: "bydel:inst:proj:updates:msg_1",
      tags: { project: "proj_1", category: "marketing", campaign: "camp_42" },
    };

    it("maps fields, uses configured stream, and allows route to override stream", async () => {
      const { fetch, requests } = makeFakeFetch(
        () => new Response(JSON.stringify({ ErrorCode: 0, Message: "OK", MessageID: "pm_msg_1" }), { status: 200 }),
      );

      const conn = makeConn(fetch, { settings: { message_stream: "broadcast" } });
      const res1 = await postmarkAdapter.send(conn, sampleMsg);
      expect(res1).toEqual({ ok: true, remote_id: "pm_msg_1" });
      expect(JSON.parse(requests[0]!.body)).toEqual({
        From: "Bydel <news@example.com>",
        To: "alice@example.com",
        Subject: "Issue 42",
        HtmlBody: "<p>Hello</p>",
        TextBody: "Hello",
        ReplyTo: "reply@example.com",
        Headers: [
          { Name: "List-Unsubscribe", Value: "<https://example.com/unsub>" },
          { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
        ],
        Tag: "marketing",
        Metadata: {
          project: "proj_1",
          category: "marketing",
          campaign: "camp_42",
        },
        MessageStream: "broadcast",
      });

      await postmarkAdapter.send(conn, { ...sampleMsg, route: "transactional-alerts" });
      expect(JSON.parse(requests[1]!.body).MessageStream).toBe("transactional-alerts");
    });

    it("maps retryable failures and inactive/invalid recipient failures", async () => {
      const net = makeFakeFetch(() => Promise.reject(new Error("reset")));
      expect(await postmarkAdapter.send(makeConn(net.fetch), sampleMsg)).toMatchObject({
        ok: false,
        code: "unreachable",
        retryable: true,
      });

      const rate = makeFakeFetch(
        () => new Response(JSON.stringify({ Message: "Rate limit" }), { status: 429 }),
      );
      expect(await postmarkAdapter.send(makeConn(rate.fetch), sampleMsg)).toMatchObject({
        ok: false,
        code: "rate_limited",
        retryable: true,
      });

      const inactive = makeFakeFetch(
        () =>
          new Response(
            JSON.stringify({ ErrorCode: 406, Message: "You tried to send to a recipient that has been marked as inactive." }),
            { status: 422 },
          ),
      );
      expect(await postmarkAdapter.send(makeConn(inactive.fetch), sampleMsg)).toMatchObject({
        ok: false,
        code: "inactive_recipient",
        retryable: false,
        permanent_recipient_failure: true,
      });
    });

    it("batches up to 500 emails per call and handles per-item batch errors", async () => {
      const msgs: OutgoingMessage[] = Array.from({ length: 502 }, (_, i) => ({
        ...sampleMsg,
        to: `user${i}@example.com`,
        idempotency_key: `bydel:inst:proj:updates:msg_${i}`,
      }));

      let seq = 0;
      const { fetch, requests } = makeFakeFetch((req) => {
        const items = JSON.parse(req.body) as Array<{ To: string }>;
        const out = items.map((item) => {
          const idx = seq++;
          if (idx === 1) {
            return { ErrorCode: 406, Message: "Inactive recipient", To: item.To };
          }
          return { ErrorCode: 0, Message: "OK", MessageID: `pm_b_${idx}`, To: item.To };
        });
        return new Response(JSON.stringify(out), { status: 200 });
      });

      const results = await postmarkAdapter.sendBatch!(makeConn(fetch), msgs);
      expect(results).toHaveLength(502);
      expect(requests).toHaveLength(2);
      expect(requests[0]!.url).toBe("https://api.postmarkapp.com/email/batch");
      expect(JSON.parse(requests[0]!.body)).toHaveLength(500);
      expect(JSON.parse(requests[1]!.body)).toHaveLength(2);
      expect(results[0]).toEqual({ ok: true, remote_id: "pm_b_0" });
      expect(results[1]).toMatchObject({
        ok: false,
        code: "inactive_recipient",
        permanent_recipient_failure: true,
      });
      expect(results[501]).toEqual({ ok: true, remote_id: "pm_b_501" });
    });
  });

  describe("status", () => {
    it("polls outbound message details and skips 404s", async () => {
      const { fetch } = makeFakeFetch((req) => {
        if (req.url.includes("/pm_1/details")) {
          return new Response(
            JSON.stringify({
              MessageID: "pm_1",
              Status: "Sent",
              MessageEvents: [
                {
                  Type: "Delivered",
                  ReceivedAt: "2026-12-14T01:00:00Z",
                  Details: { DeliveryMessage: "250 2.0.0 OK" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (req.url.includes("/pm_2/details")) {
          return new Response(
            JSON.stringify({
              MessageID: "pm_2",
              Status: "Queued",
              ReceivedAt: "2026-12-14T01:01:00Z",
              MessageEvents: [],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ErrorCode: 701, Message: "Not found" }), { status: 404 });
      });

      const updates = await postmarkAdapter.status!(makeConn(fetch), ["pm_1", "pm_missing", "pm_2"]);
      expect(updates).toEqual([
        { remote_id: "pm_1", state: "delivered", at: "2026-12-14T01:00:00Z", detail: "250 2.0.0 OK" },
        { remote_id: "pm_2", state: "handed", at: "2026-12-14T01:01:00Z", detail: "Queued" },
      ]);
    });
  });

  describe("parseWebhook", () => {
    it("verifies Basic Auth and maps Delivery, Bounce (hard/soft), SpamComplaint, and SubscriptionChange", async () => {
      const conn = makeConn();
      const auth = `Basic ${btoa(`${conn.secrets.webhook_username}:${conn.secrets.webhook_password}`)}`;

      const makeReq = (payload: unknown) =>
        new Request("https://bydel.example.com/api/webhooks/conn_postmark_1", {
          method: "POST",
          headers: { Authorization: auth, "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });

      const delivery = await postmarkAdapter.parseWebhook!(
        conn,
        makeReq({
          RecordType: "Delivery",
          MessageID: "pm_1",
          Recipient: "alice@example.com",
          DeliveredAt: "2026-12-14T01:00:00Z",
          Details: "250 OK",
        }),
      );
      expect(delivery).toEqual([
        {
          type: "delivered",
          remote_id: "pm_1",
          email: "alice@example.com",
          at: "2026-12-14T01:00:00Z",
          detail: "250 OK",
          event_id: expect.stringMatching(/^pm-sha256:[0-9a-f]{64}$/),
        },
      ]);

      const hardBounce = await postmarkAdapter.parseWebhook!(
        conn,
        makeReq({
          RecordType: "Bounce",
          ID: 42,
          Type: "HardBounce",
          MessageID: "pm_2",
          Email: "bob@example.com",
          BouncedAt: "2026-12-14T01:01:00Z",
          Description: "Mailbox not found",
          Inactive: true,
        }),
      );
      expect(hardBounce).toEqual([
        {
          type: "bounced",
          bounce_kind: "hard",
          remote_id: "pm_2",
          email: "bob@example.com",
          at: "2026-12-14T01:01:00Z",
          detail: "Mailbox not found",
          event_id: "42",
        },
      ]);

      const softBounce = await postmarkAdapter.parseWebhook!(
        conn,
        makeReq({
          RecordType: "Bounce",
          ID: 43,
          Type: "Transient",
          MessageID: "pm_3",
          Email: "carol@example.com",
          BouncedAt: "2026-12-14T01:02:00Z",
          Description: "Mailbox full",
          Inactive: false,
        }),
      );
      expect(softBounce[0]?.type).toBe("bounced");
      expect(softBounce[0]?.bounce_kind).toBe("soft");

      const complaint = await postmarkAdapter.parseWebhook!(
        conn,
        makeReq({
          RecordType: "SpamComplaint",
          ID: 44,
          MessageID: "pm_4",
          Email: "dave@example.com",
          BouncedAt: "2026-12-14T01:03:00Z",
          Description: "Spam complaint",
        }),
      );
      expect(complaint).toEqual([
        {
          type: "complained",
          remote_id: "pm_4",
          email: "dave@example.com",
          at: "2026-12-14T01:03:00Z",
          detail: "Spam complaint",
          event_id: "44",
        },
      ]);

      const subBounce = await postmarkAdapter.parseWebhook!(
        conn,
        makeReq({
          RecordType: "SubscriptionChange",
          MessageID: "pm_5",
          Recipient: "eve@example.com",
          ChangedAt: "2026-12-14T01:04:00Z",
          SuppressSending: true,
          SuppressionReason: "HardBounce",
          Origin: "Recipient",
        }),
      );
      expect(subBounce).toEqual([
        {
          type: "bounced",
          bounce_kind: "hard",
          remote_id: "pm_5",
          email: "eve@example.com",
          at: "2026-12-14T01:04:00Z",
          detail: "HardBounce / Recipient",
          event_id: expect.stringMatching(/^pm-sha256:[0-9a-f]{64}$/),
        },
      ]);

      const subManual = await postmarkAdapter.parseWebhook!(
        conn,
        makeReq({
          RecordType: "SubscriptionChange",
          MessageID: "pm_6",
          Recipient: "frank@example.com",
          ChangedAt: "2026-12-14T01:05:00Z",
          SuppressSending: true,
          SuppressionReason: "ManualSuppression",
          Origin: "Recipient",
        }),
      );
      expect(subManual[0]?.type).toBe("complained");

      const reactivate = await postmarkAdapter.parseWebhook!(
        conn,
        makeReq({
          RecordType: "SubscriptionChange",
          Recipient: "frank@example.com",
          ChangedAt: "2026-12-14T01:06:00Z",
          SuppressSending: false,
          SuppressionReason: null,
        }),
      );
      expect(reactivate).toEqual([]);
    });

    it("throws WebhookSignatureError on missing, malformed, or wrong Basic Auth credentials", async () => {
      const conn = makeConn();
      const body = JSON.stringify({ RecordType: "Delivery" });

      // Missing Authorization header
      await expect(
        postmarkAdapter.parseWebhook!(
          conn,
          new Request("https://bydel.example.com/wh", { method: "POST", body }),
        ),
      ).rejects.toBeInstanceOf(WebhookSignatureError);

      // Wrong password
      await expect(
        postmarkAdapter.parseWebhook!(
          conn,
          new Request("https://bydel.example.com/wh", {
            method: "POST",
            headers: { Authorization: `Basic ${btoa("pm_user:wrong")}` },
            body,
          }),
        ),
      ).rejects.toBeInstanceOf(WebhookSignatureError);

      // Non-Basic scheme
      await expect(
        postmarkAdapter.parseWebhook!(
          conn,
          new Request("https://bydel.example.com/wh", {
            method: "POST",
            headers: { Authorization: "Bearer token" },
            body,
          }),
        ),
      ).rejects.toBeInstanceOf(WebhookSignatureError);
    });
  });

  const liveEnv = typeof process !== "undefined" ? process.env : undefined;
  describe.skipIf(!liveEnv?.BYDEL_LIVE_POSTMARK)("live Postmark", () => {
    it("connects with live credentials", async () => {
      const conn = makeConn(undefined, {
        secrets: {
          server_token: liveEnv?.POSTMARK_SERVER_TOKEN,
          account_token: liveEnv?.POSTMARK_ACCOUNT_TOKEN,
        },
      });
      const res = await postmarkAdapter.testConnection(conn);
      expect(res.ok).toBe(true);
    });
  });
});
