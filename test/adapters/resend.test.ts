import { describe, expect, it } from "vitest";
import { resendAdapter } from "../../src/adapters/resend";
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
    id: "conn_resend_1",
    kind: "resend",
    settings: overrides?.settings ?? {},
    secrets: overrides?.secrets ?? {
      api_key: "re_test_key_example",
      webhook_secret: `whsec_${btoa("test-signing-secret-32-bytes-ok!")}`,
    },
    fetch: fakeFetch,
  };
}

async function signSvix(
  secret: string,
  id: string,
  timestamp: string,
  body: string,
): Promise<string> {
  const rawSecret = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
  const bin = atob(rawSecret);
  const keyBytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) keyBytes[i] = bin.charCodeAt(i);
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)));
  return `v1,${b64}`;
}

describe("resendAdapter", () => {
  it("exposes expected metadata and capabilities", () => {
    expect(resendAdapter.kind).toBe("resend");
    expect(resendAdapter.capabilities).toEqual({
      replyTo: true,
      customHeaders: true,
      idempotency: true,
      statusLookup: true,
      webhooks: true,
      bounces: true,
      priority: false,
      queueDepth: false,
      batchSize: 100,
      maxMessageBytes: 40 * 1024 * 1024,
    });
  });

  describe("validate", () => {
    it("accepts a valid api_key and optional whsec_ secret", () => {
      expect(
        resendAdapter.validate({}, { api_key: "re_test_123", webhook_secret: `whsec_${btoa("secret")}` }),
      ).toEqual([]);
    });

    it("rejects missing or whitespace api_key and invalid webhook_secret", () => {
      expect(resendAdapter.validate({}, {}).map((p) => p.field)).toEqual(["api_key"]);
      expect(resendAdapter.validate({}, { api_key: "re_bad key" }).map((p) => p.field)).toEqual(["api_key"]);
      expect(
        resendAdapter.validate({}, { api_key: "re_ok", webhook_secret: "whsec_not_base64!!!" }).map((p) => p.field),
      ).toEqual(["webhook_secret"]);
    });
  });

  describe("testConnection", () => {
    it("returns ok when GET /domains succeeds", async () => {
      const { fetch, requests } = makeFakeFetch(
        () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
      );
      const res = await resendAdapter.testConnection(makeConn(fetch));
      expect(res).toEqual({ ok: true, code: "ok", message: "Connected to Resend." });
      expect(requests[0]?.method).toBe("GET");
      expect(requests[0]?.url).toBe("https://api.resend.com/domains?limit=1");
      expect(requests[0]?.headers.authorization).toBe("Bearer re_test_key_example");
      expect(requests[0]?.headers["user-agent"]).toBe("bydel");
    });

    it("returns bad_credentials on 401/403", async () => {
      const { fetch } = makeFakeFetch(
        () => new Response(JSON.stringify({ message: "API key is invalid" }), { status: 401 }),
      );
      const res = await resendAdapter.testConnection(makeConn(fetch));
      expect(res.ok).toBe(false);
      expect(res.code).toBe("bad_credentials");
    });

    it("returns unreachable on network failure", async () => {
      const { fetch } = makeFakeFetch(() => Promise.reject(new Error("network down")));
      const res = await resendAdapter.testConnection(makeConn(fetch));
      expect(res.ok).toBe(false);
      expect(res.code).toBe("unreachable");
    });
  });

  describe("checkSender", () => {
    it("succeeds when sender domain is verified (including pagination)", async () => {
      let call = 0;
      const { fetch, requests } = makeFakeFetch(() => {
        call++;
        if (call === 1) {
          return new Response(
            JSON.stringify({
              has_more: true,
              data: [{ id: "dom_1", name: "other.example.com", status: "verified" }],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            has_more: false,
            data: [{ id: "dom_2", name: "example.com", status: "verified" }],
          }),
          { status: 200 },
        );
      });

      const res = await resendAdapter.checkSender(makeConn(fetch), "News <news@example.com>");
      expect(res.ok).toBe(true);
      expect(res.code).toBe("ok");
      expect(requests[1]?.url).toContain("after=dom_1");
    });

    it("fails with sender_not_verified when domain is pending or missing", async () => {
      const { fetch } = makeFakeFetch(
        () =>
          new Response(
            JSON.stringify({
              has_more: false,
              data: [{ id: "dom_1", name: "example.com", status: "pending" }],
            }),
            { status: 200 },
          ),
      );
      const pending = await resendAdapter.checkSender(makeConn(fetch), "news@example.com");
      expect(pending.ok).toBe(false);
      expect(pending.code).toBe("sender_not_verified");

      const missing = await resendAdapter.checkSender(makeConn(fetch), "news@missing.example.com");
      expect(missing.ok).toBe(false);
      expect(missing.code).toBe("sender_not_verified");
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
      priority: "high",
      route: "ignored-route",
      tags: { project: "proj_1", category: "updates", campaign: "camp_42" },
    };

    it("maps all supported fields and sends Idempotency-Key header", async () => {
      const { fetch, requests } = makeFakeFetch(
        () => new Response(JSON.stringify({ id: "re_msg_123" }), { status: 200 }),
      );
      const res = await resendAdapter.send(makeConn(fetch), sampleMsg);
      expect(res).toEqual({ ok: true, remote_id: "re_msg_123" });

      const req = requests[0]!;
      expect(req.method).toBe("POST");
      expect(req.url).toBe("https://api.resend.com/emails");
      expect(req.headers["idempotency-key"]).toBe("bydel:inst:proj:updates:msg_1");
      const body = JSON.parse(req.body);
      expect(body).toEqual({
        from: "Bydel <news@example.com>",
        to: ["alice@example.com"],
        subject: "Issue 42",
        html: "<p>Hello</p>",
        text: "Hello",
        reply_to: "reply@example.com",
        headers: {
          "List-Unsubscribe": "<https://example.com/unsub>",
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
        tags: [
          { name: "project", value: "proj_1" },
          { name: "category", value: "updates" },
          { name: "campaign", value: "camp_42" },
        ],
      });
    });

    it("maps retryable errors (network, 429, 5xx) and permanent recipient failures", async () => {
      const net = makeFakeFetch(() => Promise.reject(new Error("timeout")));
      expect(await resendAdapter.send(makeConn(net.fetch), sampleMsg)).toMatchObject({
        ok: false,
        code: "unreachable",
        retryable: true,
      });

      const rate = makeFakeFetch(
        () => new Response(JSON.stringify({ message: "Too many requests" }), { status: 429 }),
      );
      expect(await resendAdapter.send(makeConn(rate.fetch), sampleMsg)).toMatchObject({
        ok: false,
        code: "rate_limited",
        retryable: true,
      });

      const srv = makeFakeFetch(
        () => new Response(JSON.stringify({ message: "Internal error" }), { status: 503 }),
      );
      expect(await resendAdapter.send(makeConn(srv.fetch), sampleMsg)).toMatchObject({
        ok: false,
        code: "server_error",
        retryable: true,
      });

      const badTo = makeFakeFetch(
        () =>
          new Response(
            JSON.stringify({
              statusCode: 422,
              name: "validation_error",
              message: "Invalid `to` field. The email address is invalid.",
            }),
            { status: 422 },
          ),
      );
      expect(await resendAdapter.send(makeConn(badTo.fetch), sampleMsg)).toMatchObject({
        ok: false,
        retryable: false,
        permanent_recipient_failure: true,
      });

      const badFrom = makeFakeFetch(
        () =>
          new Response(
            JSON.stringify({
              statusCode: 422,
              name: "validation_error",
              message: "Invalid `from` field.",
            }),
            { status: 422 },
          ),
      );
      const fromRes = await resendAdapter.send(makeConn(badFrom.fetch), sampleMsg);
      expect(fromRes.ok).toBe(false);
      expect(fromRes.permanent_recipient_failure).toBeUndefined();
    });

    it("batches up to 100 emails per call with deterministic Idempotency-Key and preserves order", async () => {
      const msgs: OutgoingMessage[] = Array.from({ length: 105 }, (_, i) => ({
        ...sampleMsg,
        to: `user${i}@example.com`,
        idempotency_key: `bydel:inst:proj:updates:msg_${i}`,
      }));

      let seq = 0;
      const { fetch, requests } = makeFakeFetch((req) => {
        const items = JSON.parse(req.body) as unknown[];
        const data = items.map(() => ({ id: `re_batch_${seq++}` }));
        return new Response(JSON.stringify({ data }), { status: 200 });
      });

      const results = await resendAdapter.sendBatch!(makeConn(fetch), msgs);
      expect(results).toHaveLength(105);
      expect(requests).toHaveLength(2);
      expect(JSON.parse(requests[0]!.body)).toHaveLength(100);
      expect(JSON.parse(requests[1]!.body)).toHaveLength(5);
      expect(requests[0]!.headers["idempotency-key"]).toMatch(/^batch:[0-9a-f]{64}$/);
      expect(results[0]).toEqual({ ok: true, remote_id: "re_batch_0" });
      expect(results[104]).toEqual({ ok: true, remote_id: "re_batch_104" });
    });
  });

  describe("status", () => {
    it("polls GET /emails/{id}, maps last_event, and skips 404s", async () => {
      const { fetch } = makeFakeFetch((req) => {
        if (req.url.endsWith("/id_delivered")) {
          return new Response(
            JSON.stringify({ id: "id_delivered", last_event: "delivered", created_at: "2026-01-01T00:00:00Z" }),
            { status: 200 },
          );
        }
        if (req.url.endsWith("/id_delayed")) {
          return new Response(
            JSON.stringify({ id: "id_delayed", last_event: "delivery_delayed" }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ message: "Not found" }), { status: 404 });
      });

      const updates = await resendAdapter.status!(makeConn(fetch), ["id_delivered", "id_missing", "id_delayed"]);
      expect(updates).toEqual([
        { remote_id: "id_delivered", state: "delivered", at: "2026-01-01T00:00:00Z", detail: "delivered" },
        { remote_id: "id_delayed", state: "deferred", detail: "delivery_delayed" },
      ]);
    });
  });

  describe("parseWebhook", () => {
    it("verifies Svix signature and maps all Resend event types", async () => {
      const conn = makeConn();
      const secret = conn.secrets.webhook_secret!;
      const ts = String(Math.floor(Date.now() / 1000));

      const payloads = [
        {
          type: "email.sent",
          created_at: "2026-12-14T00:00:00Z",
          data: { email_id: "em_1", to: ["alice@example.com"] },
          expectedType: "sent",
        },
        {
          type: "email.delivered",
          created_at: "2026-12-14T00:01:00Z",
          data: { email_id: "em_1", to: ["alice@example.com"] },
          expectedType: "delivered",
        },
        {
          type: "email.bounced",
          created_at: "2026-12-14T00:02:00Z",
          data: {
            email_id: "em_2",
            to: ["bob@example.com"],
            bounce: { type: "Permanent", subType: "General", message: "550 User unknown" },
          },
          expectedType: "bounced",
        },
        {
          type: "email.complained",
          created_at: "2026-12-14T00:03:00Z",
          data: { email_id: "em_3", to: ["carol@example.com"] },
          expectedType: "complained",
        },
        {
          type: "email.delivery_delayed",
          created_at: "2026-12-14T00:04:00Z",
          data: { email_id: "em_4", to: ["dave@example.com"] },
          expectedType: "deferred",
        },
        {
          type: "email.failed",
          created_at: "2026-12-14T00:05:00Z",
          data: { email_id: "em_5", to: ["eve@example.com"], failed: { reason: "Domain rejected" } },
          expectedType: "failed",
        },
      ];

      for (let i = 0; i < payloads.length; i++) {
        const p = payloads[i]!;
        const body = JSON.stringify({ type: p.type, created_at: p.created_at, data: p.data });
        const svixId = `msg_${i}`;
        const sig = await signSvix(secret, svixId, ts, body);
        const req = new Request("https://bydel.example.com/api/webhooks/conn_resend_1", {
          method: "POST",
          headers: {
            "svix-id": svixId,
            "svix-timestamp": ts,
            "svix-signature": `v1,invalid_first ${sig}`,
          },
          body,
        });
        const events = await resendAdapter.parseWebhook!(conn, req);
        expect(events).toHaveLength(1);
        expect(events[0]?.type).toBe(p.expectedType);
        expect(events[0]?.event_id).toBe(svixId);
        expect(events[0]?.remote_id).toBe(p.data.email_id);
        expect(events[0]?.email).toBe(p.data.to[0]);
        if (p.expectedType === "bounced") {
          expect(events[0]?.bounce_kind).toBe("hard");
          expect(events[0]?.detail).toBe("550 User unknown");
        }
      }
    });

    it("throws WebhookSignatureError on missing, bad, or stale Svix signatures", async () => {
      const conn = makeConn();
      const secret = conn.secrets.webhook_secret!;
      const body = JSON.stringify({ type: "email.delivered", data: { email_id: "em_1" } });
      const nowTs = String(Math.floor(Date.now() / 1000));

      // Missing headers
      await expect(
        resendAdapter.parseWebhook!(conn, new Request("https://bydel.example.com/wh", { method: "POST", body })),
      ).rejects.toBeInstanceOf(WebhookSignatureError);

      // Bad signature
      await expect(
        resendAdapter.parseWebhook!(
          conn,
          new Request("https://bydel.example.com/wh", {
            method: "POST",
            headers: {
              "svix-id": "msg_bad",
              "svix-timestamp": nowTs,
              "svix-signature": `v1,${btoa("wrong-signature-value-here-00000")}`,
            },
            body,
          }),
        ),
      ).rejects.toBeInstanceOf(WebhookSignatureError);

      // Stale timestamp (> 5 minutes)
      const staleTs = String(Math.floor(Date.now() / 1000) - 301);
      const staleSig = await signSvix(secret, "msg_stale", staleTs, body);
      await expect(
        resendAdapter.parseWebhook!(
          conn,
          new Request("https://bydel.example.com/wh", {
            method: "POST",
            headers: {
              "svix-id": "msg_stale",
              "svix-timestamp": staleTs,
              "svix-signature": staleSig,
            },
            body,
          }),
        ),
      ).rejects.toBeInstanceOf(WebhookSignatureError);
    });
  });

  const liveEnv = typeof process !== "undefined" ? process.env : undefined;
  describe.skipIf(!liveEnv?.BYDEL_LIVE_RESEND)("live Resend", () => {
    it("connects with live credentials", async () => {
      const conn = makeConn(undefined, {
        secrets: {
          api_key: liveEnv?.RESEND_API_KEY,
          webhook_secret: liveEnv?.RESEND_WEBHOOK_SECRET,
        },
      });
      const res = await resendAdapter.testConnection(conn);
      expect(res.ok).toBe(true);
    });
  });
});
