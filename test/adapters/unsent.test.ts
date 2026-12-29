import { describe, expect, it } from "vitest";
import {
  detectUnsentFeatures,
  unsentAdapter,
  unsentMessageUrl,
} from "../../src/adapters/unsent";
import { WebhookSignatureError } from "../../src/adapters/types";
import type { Connection, OutgoingMessage } from "../../src/adapters/types";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  redirect?: RequestRedirect;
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
    const recorded: RecordedRequest = { url, method, headers, body, redirect: init?.redirect };
    requests.push(recorded);
    return handler(recorded);
  };
  return { fetch: fakeFetch, requests };
}

const TEST_API_KEY = "unk_0123456789abcdef0123456789abcdef01234567";
const TEST_API_SECRET = "uns_abcdef0123456789abcdef0123456789abcdef0123456789abcdef01234567";
const TEST_WEBHOOK_SECRET = "whsec_test_signing_secret_for_unsent_unit_tests";

function makeConn(
  fakeFetch?: typeof fetch,
  overrides?: {
    settings?: Connection["settings"];
    secrets?: Connection["secrets"];
    binding?: Connection["binding"];
  },
): Connection {
  return {
    id: "conn_unsent_1",
    kind: "unsent",
    settings: overrides?.settings ?? { base_url: "https://mail.example.com", queue_high_water: 500 },
    secrets: overrides?.secrets ?? {
      api_key: TEST_API_KEY,
      api_secret: TEST_API_SECRET,
      webhook_secret: TEST_WEBHOOK_SECRET,
    },
    fetch: fakeFetch,
    binding: overrides?.binding,
  };
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return bytesToHex(new Uint8Array(sig));
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(digest));
}

async function signWebhook(secret: string, id: string, timestamp: string, body: string): Promise<string> {
  const hex = await hmacSha256Hex(secret, `${id}.${timestamp}.${body}`);
  return `v1=${hex}`;
}

function makeMessage(overrides?: Partial<OutgoingMessage>): OutgoingMessage {
  return {
    to: "reader@example.org",
    from: "Example News <news@example.com>",
    reply_to: "Support <support@example.com>",
    subject: "Welcome to Example",
    html: "<p>Hello!</p>",
    text: "Hello!",
    headers: {
      "list-unsubscribe": "<https://example.com/u/abc>, <mailto:unsub@example.com>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      "list-id": "Example News <news.example.com>",
      "X-Disallowed-Header": "should-be-dropped",
    },
    idempotency_key: "bydel:inst1:acme:confirm:msg_42",
    priority: "high",
    route: "prov_abc123",
    tags: { project: "acme", category: "confirm", campaign: "launch_1" },
    ...overrides,
  };
}

describe("unsentAdapter", () => {
  it("exposes expected metadata and full contract capabilities", () => {
    expect(unsentAdapter.kind).toBe("unsent");
    expect(unsentAdapter.label).toBe("Unsent (recommended)");
    expect(unsentAdapter.capabilities).toEqual({
      replyTo: true,
      customHeaders: true,
      idempotency: true,
      statusLookup: true,
      webhooks: true,
      bounces: true,
      priority: true,
      queueDepth: true,
      batchSize: 1,
      maxMessageBytes: 3 * 1024 * 1024,
    });
    expect(unsentAdapter.sendBatch).toBeUndefined();
  });

  describe("validate", () => {
    it("accepts a valid base_url or binding_name with secrets", () => {
      expect(
        unsentAdapter.validate(
          { base_url: "https://mail.example.com", queue_high_water: 250 },
          { api_key: TEST_API_KEY, api_secret: TEST_API_SECRET, webhook_secret: TEST_WEBHOOK_SECRET },
        ),
      ).toEqual([]);

      expect(
        unsentAdapter.validate(
          { binding_name: "UNSENT_WORKER" },
          { api_key: TEST_API_KEY },
        ),
      ).toEqual([]);
    });

    it("requires either binding_name or base_url and rejects invalid values", () => {
      expect(unsentAdapter.validate({}, { api_key: TEST_API_KEY }).map((p) => p.field)).toEqual(["base_url"]);
      expect(
        unsentAdapter.validate({ binding_name: "bad name!" }, { api_key: TEST_API_KEY }).map((p) => p.field),
      ).toEqual(["binding_name"]);
      expect(
        unsentAdapter.validate({ base_url: "https://mail.example.com", queue_high_water: -1 }, { api_key: TEST_API_KEY }).map((p) => p.field),
      ).toEqual(["queue_high_water"]);
    });

    it("enforces HTTPS and SSRF rules, allowing http + loopback only when allow_http_dev is true", () => {
      expect(
        unsentAdapter.validate({ base_url: "http://127.0.0.1:8840" }, { api_key: TEST_API_KEY }).map((p) => p.field),
      ).toEqual(["base_url"]);

      expect(
        unsentAdapter.validate(
          { base_url: "http://127.0.0.1:8840", allow_http_dev: true },
          { api_key: TEST_API_KEY },
        ),
      ).toEqual([]);

      expect(
        unsentAdapter.validate(
          { base_url: "http://localhost:8845", allow_http_dev: true },
          { api_key: TEST_API_KEY },
        ),
      ).toEqual([]);

      // Metadata and non-loopback private IPs stay blocked even with allow_http_dev
      expect(
        unsentAdapter.validate(
          { base_url: "http://169.254.169.254", allow_http_dev: true },
          { api_key: TEST_API_KEY },
        ).map((p) => p.field),
      ).toEqual(["base_url"]);
    });

    it("rejects missing/whitespace api_key and control chars in secrets", () => {
      expect(
        unsentAdapter.validate({ base_url: "https://mail.example.com" }, {}).map((p) => p.field),
      ).toEqual(["api_key"]);
      expect(
        unsentAdapter.validate({ base_url: "https://mail.example.com" }, { api_key: "bad key" }).map((p) => p.field),
      ).toEqual(["api_key"]);
      expect(
        unsentAdapter.validate(
          { base_url: "https://mail.example.com" },
          { api_key: TEST_API_KEY, api_secret: "bad\nsecret", webhook_secret: "bad secret" },
        ).map((p) => p.field),
      ).toEqual(["api_secret", "webhook_secret"]);
    });
  });

  describe("testConnection and detectUnsentFeatures", () => {
    it("connects to a full U1–U6 Unsent server and reports all capabilities", async () => {
      const { fetch, requests } = makeFakeFetch((req) => {
        if (req.url.endsWith("/api/health")) {
          return new Response(JSON.stringify({ status: "ok", runtime: "cf_worker", d1: "bound", timestamp: Date.now() }), { status: 200 });
        }
        if (req.url.endsWith("/api/senders")) {
          return new Response(
            JSON.stringify({
              senders: [{ email: "news@example.com", name: "News", requires_provider_id: false, providers: [] }],
              default_sender: "news@example.com",
              api_key: { id: "key_12345678", label: "Bydel", restricted: true },
            }),
            { status: 200 },
          );
        }
        if (req.url.endsWith("/api/status")) {
          return new Response(
            JSON.stringify({
              queued: 12,
              sending: 1,
              sent: 500,
              failed: 0,
              queued_by_priority: { high: 0, normal: 2, bulk: 10 },
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      });

      const conn = makeConn(fetch);
      const res = await unsentAdapter.testConnection(conn);
      expect(res.ok).toBe(true);
      expect(res.code).toBe("ok");
      expect(res.details).toMatchObject({
        features: { u1: true, u2: true, u3: true, u4: true, u5: true, u6: true },
        capabilities: {
          replyTo: true,
          customHeaders: true,
          idempotency: true,
          statusLookup: true,
          webhooks: true,
          bounces: true,
          priority: true,
          queueDepth: true,
          batchSize: 1,
        },
      });
      expect(requests.map((r) => r.url)).toEqual([
        "https://mail.example.com/api/health",
        "https://mail.example.com/api/senders",
        "https://mail.example.com/api/status",
      ]);
      expect(requests[0]?.headers["x-api-key"]).toBeUndefined();
      expect(requests[1]?.headers["x-api-key"]).toBe(TEST_API_KEY);
      expect(requests[1]?.redirect).toBe("manual");

      const detected = await detectUnsentFeatures(conn);
      expect(detected.features).toEqual({ u1: true, u2: true, u3: true, u4: true, u5: true, u6: true });
      expect(detected.capabilities.customHeaders).toBe(true);
    });

    it("detects an older Unsent server (no U1–U6) and sets customHeaders and replyTo to false", async () => {
      const { fetch } = makeFakeFetch((req) => {
        if (req.url.endsWith("/api/health")) {
          return new Response(JSON.stringify({ status: "ok", runtime: "cf_worker", d1: "bound" }), { status: 200 });
        }
        if (req.url.endsWith("/api/senders")) {
          return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
        }
        if (req.url.endsWith("/api/status")) {
          // Legacy status response has no queued_by_priority
          return new Response(JSON.stringify({ queued: 5, sending: 0, sent: 100, failed: 1 }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      });

      const conn = makeConn(fetch);
      const testRes = await unsentAdapter.testConnection(conn);
      expect(testRes.ok).toBe(true);
      expect(testRes.code).toBe("ok");
      expect(testRes.message).toMatch(/older Unsent server/i);
      expect(testRes.details).toMatchObject({
        features: { u1: false, u2: false, u3: false, u4: false, u5: false, u6: false },
        capabilities: {
          replyTo: false,
          customHeaders: false,
          idempotency: true,
          statusLookup: true,
          webhooks: false,
          bounces: false,
          priority: false,
          queueDepth: true,
          batchSize: 1,
        },
      });

      const detected = await detectUnsentFeatures(conn);
      expect(detected.features).toEqual({ u1: false, u2: false, u3: false, u4: false, u5: false, u6: false });
      expect(detected.capabilities.customHeaders).toBe(false);
      expect(detected.capabilities.replyTo).toBe(false);
      expect(detected.capabilities.priority).toBe(false);
    });

    it("honors explicit features and version from /api/health when present", async () => {
      const { fetch } = makeFakeFetch((req) => {
        if (req.url.endsWith("/api/health")) {
          return new Response(
            JSON.stringify({
              status: "ok",
              version: "2.1.0",
              features: { u1: true, u2: false, u3: false, u4: false, u5: true, u6: false },
            }),
            { status: 200 },
          );
        }
        if (req.url.endsWith("/api/senders")) return new Response("not found", { status: 404 });
        if (req.url.endsWith("/api/status")) return new Response(JSON.stringify({ queued: 0 }), { status: 200 });
        return new Response("not found", { status: 404 });
      });

      const detected = await detectUnsentFeatures(makeConn(fetch));
      expect(detected.version).toBe("2.1.0");
      expect(detected.features).toEqual({ u1: true, u2: false, u3: false, u4: false, u5: true, u6: false });
      expect(detected.capabilities.customHeaders).toBe(true);
      expect(detected.capabilities.replyTo).toBe(true);
      expect(detected.capabilities.priority).toBe(false);
    });

    it("returns bad_credentials on 401 and unreachable on network failure", async () => {
      const badKeyFetch = makeFakeFetch((req) => {
        if (req.url.endsWith("/api/health")) return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
        return new Response(JSON.stringify({ error: "Invalid API key", code: "invalid_api_key" }), { status: 401 });
      });
      const badRes = await unsentAdapter.testConnection(makeConn(badKeyFetch.fetch));
      expect(badRes.ok).toBe(false);
      expect(badRes.code).toBe("bad_credentials");

      const downFetch = makeFakeFetch(() => Promise.reject(new Error("connect ECONNREFUSED")));
      const downRes = await unsentAdapter.testConnection(makeConn(downFetch.fetch));
      expect(downRes.ok).toBe(false);
      expect(downRes.code).toBe("unreachable");
    });

    it("works through a Workers service binding without base_url", async () => {
      const { fetch: bindingFetch, requests } = makeFakeFetch((req) => {
        if (req.url.endsWith("/api/health")) return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
        if (req.url.endsWith("/api/senders")) {
          return new Response(JSON.stringify({ senders: [], default_sender: null, api_key: { id: "root" } }), { status: 200 });
        }
        if (req.url.endsWith("/api/status")) {
          return new Response(
            JSON.stringify({ queued: 0, sending: 0, sent: 1, failed: 0, queued_by_priority: { high: 0, normal: 0, bulk: 0 } }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      });

      const conn = makeConn(undefined, {
        settings: { binding_name: "UNSENT" },
        binding: { fetch: bindingFetch },
      });
      const res = await unsentAdapter.testConnection(conn);
      expect(res.ok).toBe(true);
      expect(requests[0]?.url).toBe("https://unsent.internal/api/health");
      expect(requests[1]?.url).toBe("https://unsent.internal/api/senders");
    });
  });

  describe("checkSender", () => {
    it("checks GET /api/senders (U2) case-insensitively and reports direct_only requirement", async () => {
      const { fetch } = makeFakeFetch(() =>
        new Response(
          JSON.stringify({
            senders: [
              { email: "news@example.com", name: "News", requires_provider_id: false, providers: [{ id: "prov_1", name: "Resend", type: "resend" }] },
              { email: "alerts@example.com", name: "Alerts", requires_provider_id: true, providers: [{ id: "prov_2", name: "SES", type: "ses" }] },
            ],
            default_sender: "news@example.com",
          }),
          { status: 200 },
        ),
      );

      const okRes = await unsentAdapter.checkSender(makeConn(fetch), "Example News <NEWS@example.com>");
      expect(okRes.ok).toBe(true);
      expect(okRes.code).toBe("ok");
      expect(okRes.details).toMatchObject({ email: "news@example.com", requires_provider_id: false });

      const directOnlyRes = await unsentAdapter.checkSender(makeConn(fetch), "alerts@example.com");
      expect(directOnlyRes.ok).toBe(false);
      expect(directOnlyRes.code).toBe("sender_requires_route");
      expect(directOnlyRes.message).toMatch(/provider_id/i);
      expect(directOnlyRes.details).toMatchObject({ requires_provider_id: true });

      const directWithRoute = await unsentAdapter.checkSender(makeConn(fetch), "alerts@example.com", { route: "prov_2" });
      expect(directWithRoute.ok).toBe(true);
      expect(directWithRoute.code).toBe("ok");

      const missingRes = await unsentAdapter.checkSender(makeConn(fetch), "other@example.com");
      expect(missingRes.ok).toBe(false);
      expect(missingRes.code).toBe("sender_not_verified");
    });

    it("parses delivery_uncertain on email.failed webhook and leaves older payloads unchanged", async () => {
      const ts = String(Math.floor(Date.now() / 1000));
      const uncertainBody = JSON.stringify({
        id: "wh_u1",
        type: "email.failed",
        created_at: Date.now(),
        data: { email_id: 501, to: ["a@example.com"], error: "lost reply", delivery_uncertain: true },
      });
      const req1 = new Request("https://bydel.example.com/api/webhooks/u", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "unsent-webhook-id": "wh_u1",
          "unsent-webhook-timestamp": ts,
          "unsent-signature": await signWebhook(TEST_WEBHOOK_SECRET, "wh_u1", ts, uncertainBody),
        },
        body: uncertainBody,
      });
      const ev1 = await unsentAdapter.parseWebhook!(makeConn(), req1);
      expect(ev1[0]?.type).toBe("failed");
      expect(ev1[0]?.delivery_uncertain).toBe(true);

      const oldBody = JSON.stringify({
        id: "wh_u2",
        type: "email.failed",
        created_at: Date.now(),
        data: { email_id: 502, to: ["a@example.com"], error: "rejected" },
      });
      const req2 = new Request("https://bydel.example.com/api/webhooks/u", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "unsent-webhook-id": "wh_u2",
          "unsent-webhook-timestamp": ts,
          "unsent-signature": await signWebhook(TEST_WEBHOOK_SECRET, "wh_u2", ts, oldBody),
        },
        body: oldBody,
      });
      const ev2 = await unsentAdapter.parseWebhook!(makeConn(), req2);
      expect(ev2[0]?.type).toBe("failed");
      expect(ev2[0]?.delivery_uncertain).toBeUndefined();
    });

    it("falls back to explaining a test send is needed when the server lacks U2 (404)", async () => {
      const { fetch } = makeFakeFetch(() => new Response(JSON.stringify({ error: "Not found" }), { status: 404 }));
      const res = await unsentAdapter.checkSender(makeConn(fetch), "news@example.com");
      expect(res.ok).toBe(false);
      expect(res.code).toBe("sender_check_unsupported");
      expect(res.message).toMatch(/test email/i);
      expect(res.details).toEqual({ requiresTestSend: true });
    });
  });

  describe("send", () => {
    it("maps all U1/U3/U5 fields and signs the exact request body with HMAC-SHA256", async () => {
      const { fetch, requests } = makeFakeFetch(() =>
        new Response(
          JSON.stringify({
            success: true,
            id: 123,
            status: "queued",
            idempotency_key: "bydel:inst1:acme:confirm:msg_42",
            idempotent_replay: false,
          }),
          { status: 202 },
        ),
      );

      const res = await unsentAdapter.send(makeConn(fetch), makeMessage());
      expect(res).toEqual({ ok: true, remote_id: "123" });

      const req = requests[0]!;
      expect(req.method).toBe("POST");
      expect(req.url).toBe("https://mail.example.com/api/send");
      expect(req.redirect).toBe("manual");
      expect(req.headers["x-api-key"]).toBe(TEST_API_KEY);
      expect(req.headers["content-type"]).toBe("application/json");
      // Must never send provider/sender/idempotency headers (sdk/SPEC.md §2)
      expect(req.headers["idempotency-key"]).toBeUndefined();
      expect(req.headers["x-provider-id"]).toBeUndefined();
      expect(req.headers["x-sender-email"]).toBeUndefined();

      // Verify HMAC-SHA256 signature independently
      const ts = req.headers["x-timestamp"]!;
      const nonce = req.headers["x-nonce"]!;
      const sig = req.headers["x-signature"]!;
      expect(ts).toMatch(/^\d+$/);
      expect(nonce).toMatch(/^[0-9a-f]{32}$/);
      const bodyHash = await sha256Hex(req.body);
      const expectedSig = `sha256=${await hmacSha256Hex(TEST_API_SECRET, `${ts}\n${nonce}\n${bodyHash}`)}`;
      expect(sig).toBe(expectedSig);

      const parsed = JSON.parse(req.body);
      expect(parsed).toEqual({
        to: ["reader@example.org"],
        from: { email: "news@example.com", name: "Example News" },
        subject: "Welcome to Example",
        html: "<p>Hello!</p>",
        text: "Hello!",
        reply_to: "support@example.com",
        headers: {
          "List-Unsubscribe": "<https://example.com/u/abc>, <mailto:unsub@example.com>",
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          "List-Id": "Example News <news.example.com>",
        },
        priority: "high",
        metadata: {
          instance: "inst1",
          project: "acme",
          category: "confirm",
          message_id: "msg_42",
          campaign: "launch_1",
        },
        provider_id: "prov_abc123",
        idempotency_key: "bydel:inst1:acme:confirm:msg_42",
      });
    });

    it("derives escaped HTML for text-only messages and omits signature headers when api_secret is unset", async () => {
      const { fetch, requests } = makeFakeFetch(() =>
        new Response(JSON.stringify({ success: true, id: 456, status: "queued", idempotent_replay: true }), { status: 200 }),
      );

      const conn = makeConn(fetch, { secrets: { api_key: TEST_API_KEY } });
      const res = await unsentAdapter.send(
        conn,
        makeMessage({ html: undefined, text: "Hi <team> & \"friends\"!", headers: undefined, reply_to: undefined, route: undefined }),
      );
      expect(res).toEqual({ ok: true, remote_id: "456" });

      const req = requests[0]!;
      expect(req.headers["x-signature"]).toBeUndefined();
      expect(req.headers["x-nonce"]).toBeUndefined();
      const body = JSON.parse(req.body);
      expect(body.html).toBe('<div style="white-space:pre-wrap">Hi &lt;team&gt; &amp; &quot;friends&quot;!</div>');
      expect(body.text).toBe("Hi <team> & \"friends\"!");
    });

    it("sends over a Workers service binding when conn.binding is present", async () => {
      const { fetch: bindingFetch, requests } = makeFakeFetch(() =>
        new Response(JSON.stringify({ success: true, id: 789, status: "queued" }), { status: 202 }),
      );

      const conn = makeConn(undefined, {
        settings: { binding_name: "UNSENT" },
        binding: { fetch: bindingFetch },
      });
      const res = await unsentAdapter.send(conn, makeMessage());
      expect(res).toEqual({ ok: true, remote_id: "789" });
      expect(requests[0]?.url).toBe("https://unsent.internal/api/send");
    });

    it("maps HTTP, redirect, SSRF, and network errors cleanly", async () => {
      // 401 bad credentials
      const f401 = makeFakeFetch(() => new Response(JSON.stringify({ error: "Bad key", code: "invalid_api_key" }), { status: 401 }));
      expect(await unsentAdapter.send(makeConn(f401.fetch), makeMessage())).toMatchObject({
        ok: false,
        code: "bad_credentials",
        retryable: false,
      });

      // 403 sender_not_allowed (U6)
      const f403 = makeFakeFetch(() =>
        new Response(JSON.stringify({ error: "Sender not allowed", code: "sender_not_allowed", reason: "news@example.com" }), { status: 403 }),
      );
      expect(await unsentAdapter.send(makeConn(f403.fetch), makeMessage())).toMatchObject({
        ok: false,
        code: "sender_not_allowed",
        retryable: false,
      });

      // 409 idempotency conflict
      const f409 = makeFakeFetch(() =>
        new Response(JSON.stringify({ error: "Conflict", code: "idempotency_key_conflict", id: 12 }), { status: 409 }),
      );
      expect(await unsentAdapter.send(makeConn(f409.fetch), makeMessage())).toMatchObject({
        ok: false,
        code: "idempotency_key_conflict",
        retryable: false,
      });

      // 429 rate limited -> retryable
      const f429 = makeFakeFetch(() => new Response(JSON.stringify({ error: "Too many requests" }), { status: 429 }));
      expect(await unsentAdapter.send(makeConn(f429.fetch), makeMessage())).toMatchObject({
        ok: false,
        code: "rate_limited",
        retryable: true,
      });

      // 500 transient -> retryable, 500 server_misconfigured -> not retryable
      const f500 = makeFakeFetch(() => new Response(JSON.stringify({ error: "Oops" }), { status: 500 }));
      expect(await unsentAdapter.send(makeConn(f500.fetch), makeMessage())).toMatchObject({
        ok: false,
        retryable: true,
      });
      const f500mis = makeFakeFetch(() =>
        new Response(JSON.stringify({ error: "No key", code: "server_misconfigured" }), { status: 500 }),
      );
      expect(await unsentAdapter.send(makeConn(f500mis.fetch), makeMessage())).toMatchObject({
        ok: false,
        code: "server_misconfigured",
        retryable: false,
      });

      // 400 permanent recipient failure vs unauthorized_sender
      const fBadTo = makeFakeFetch(() =>
        new Response(JSON.stringify({ error: "Invalid recipient address", code: "validation_error", field: "to" }), { status: 400 }),
      );
      expect(await unsentAdapter.send(makeConn(fBadTo.fetch), makeMessage())).toMatchObject({
        ok: false,
        retryable: false,
        permanent_recipient_failure: true,
      });
      const fBadFrom = makeFakeFetch(() =>
        new Response(JSON.stringify({ error: "Unauthorized sender", code: "unauthorized_sender" }), { status: 400 }),
      );
      const badFromRes = await unsentAdapter.send(makeConn(fBadFrom.fetch), makeMessage());
      expect(badFromRes.permanent_recipient_failure).toBeUndefined();
      expect(badFromRes.code).toBe("unauthorized_sender");

      // 302 redirect refused
      const f302 = makeFakeFetch(() => new Response(null, { status: 302, headers: { Location: "https://evil.example.org" } }));
      expect(await unsentAdapter.send(makeConn(f302.fetch), makeMessage())).toMatchObject({
        ok: false,
        code: "unexpected_redirect",
        retryable: false,
      });

      // Network error -> retryable
      const fNet = makeFakeFetch(() => Promise.reject(new Error("timeout")));
      expect(await unsentAdapter.send(makeConn(fNet.fetch), makeMessage())).toMatchObject({
        ok: false,
        code: "unreachable",
        retryable: true,
      });

      // 404 from in front of Unsent (Cloudflare 1042, wrong base URL) -> nobody took the mail, retryable
      for (const body of ["error code: 1042", JSON.stringify({ error: "Not found" })]) {
        const f404 = makeFakeFetch(() => new Response(body, { status: 404 }));
        const res = await unsentAdapter.send(makeConn(f404.fetch), makeMessage());
        expect(res).toMatchObject({ ok: false, code: "unreachable", retryable: true });
        expect(res.message).toContain("404");
        expect(res.permanent_recipient_failure).toBeUndefined();
      }

      // SSRF blocked before fetch is called
      const fUnused = makeFakeFetch(() => new Response("should not run", { status: 200 }));
      const ssrfConn = makeConn(fUnused.fetch, { settings: { base_url: "http://169.254.169.254" } });
      expect(await unsentAdapter.send(ssrfConn, makeMessage())).toMatchObject({
        ok: false,
        code: "invalid_url",
        retryable: false,
      });
      expect(fUnused.requests).toHaveLength(0);
    });
  });

  describe("queueDepth and status", () => {
    it("reads queueDepth from GET /api/status", async () => {
      const { fetch } = makeFakeFetch(() =>
        new Response(
          JSON.stringify({ queued: 42, sending: 2, sent: 1000, failed: 3, queued_by_priority: { high: 1, normal: 11, bulk: 30 } }),
          { status: 200 },
        ),
      );
      expect(await unsentAdapter.queueDepth!(makeConn(fetch))).toBe(42);
    });

    it("polls GET /api/emails/{id}, maps status and provider events, and skips 404s", async () => {
      const { fetch } = makeFakeFetch((req) => {
        if (req.url.endsWith("/api/emails/1")) {
          return new Response(JSON.stringify({ email: { id: 1, status: "queued", updated_at: 1765700000000 } }), { status: 200 });
        }
        if (req.url.endsWith("/api/emails/2")) {
          return new Response(
            JSON.stringify({
              email: {
                id: 2,
                status: "sent",
                updated_at: 1765700005000,
                events: [{ type: "bounced", reason: "550 mailbox unavailable", occurred_at: 1765700010000 }],
              },
            }),
            { status: 200 },
          );
        }
        if (req.url.endsWith("/api/emails/3")) {
          return new Response(
            JSON.stringify({ email: { id: 3, status: "failed", error_message: "All providers failed", updated_at: 1765700020000 } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
      });

      const updates = await unsentAdapter.status!(makeConn(fetch), ["1", "2", "3", "404"]);
      expect(updates).toEqual([
        { remote_id: "1", state: "handed", at: new Date(1765700000000).toISOString() },
        { remote_id: "2", state: "bounced", at: new Date(1765700010000).toISOString(), detail: "550 mailbox unavailable" },
        { remote_id: "3", state: "failed", at: new Date(1765700020000).toISOString(), detail: "All providers failed" },
      ]);
    });
  });

  describe("parseWebhook (U4)", () => {
    async function makeWebhookReq(
      bodyObj: unknown,
      opts?: { id?: string; timestamp?: string; signature?: string; secret?: string },
    ): Promise<Request> {
      const body = typeof bodyObj === "string" ? bodyObj : JSON.stringify(bodyObj);
      const id = opts?.id ?? "evt_0123456789abcdef0123456789abcdef";
      const timestamp = opts?.timestamp ?? String(Math.floor(Date.now() / 1000));
      const signature = opts?.signature ?? (await signWebhook(opts?.secret ?? TEST_WEBHOOK_SECRET, id, timestamp, body));
      return new Request("https://bydel.example.com/api/webhooks/conn_unsent_1", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Unsent-Webhook-Id": id,
          "Unsent-Webhook-Timestamp": timestamp,
          "Unsent-Signature": signature,
        },
        body,
      });
    }

    it("verifies U4 HMAC-SHA256 signatures (including secret rotation) and parses every event type", async () => {
      const conn = makeConn();
      const ts = String(Math.floor(Date.now() / 1000));

      // email.sent with rotated signature (new unknown sig + current valid sig)
      const sentBody = JSON.stringify({
        id: "evt_sent_1",
        type: "email.sent",
        created_at: 1765700000000,
        data: { email_id: 123, status: "sent", to: ["reader@example.org"], event: null },
      });
      const validSig = await signWebhook(TEST_WEBHOOK_SECRET, "evt_sent_1", ts, sentBody);
      const rotatedSig = `v1=${"0".repeat(64)} ${validSig}`;
      const sentEvents = await unsentAdapter.parseWebhook!(
        conn,
        await makeWebhookReq(sentBody, { id: "evt_sent_1", timestamp: ts, signature: rotatedSig }),
      );
      expect(sentEvents).toEqual([
        {
          type: "sent",
          remote_id: "123",
          email: "reader@example.org",
          at: new Date(1765700000000).toISOString(),
          event_id: "evt_sent_1",
        },
      ]);

      // email.failed
      const failedEvents = await unsentAdapter.parseWebhook!(
        conn,
        await makeWebhookReq({
          id: "evt_fail_1",
          type: "email.failed",
          created_at: 1765700001000,
          data: { email_id: 124, status: "failed", to: ["a@example.org"], error: "All providers rejected", event: null },
        }),
      );
      expect(failedEvents).toEqual([
        {
          type: "failed",
          remote_id: "124",
          email: "a@example.org",
          at: new Date(1765700001000).toISOString(),
          detail: "All providers rejected",
          event_id: "evt_fail_1",
        },
      ]);

      // email.bounced (hard, soft, unknown)
      const hardBounce = await unsentAdapter.parseWebhook!(
        conn,
        await makeWebhookReq({
          id: "evt_b_hard",
          type: "email.bounced",
          created_at: 1765700002000,
          data: {
            email_id: 125,
            status: "sent",
            to: ["gone@example.org"],
            event: { kind: "hard", recipient: "gone@example.org", reason: "User unknown", provider_event: "bounce", occurred_at: 1765700002500 },
          },
        }),
      );
      expect(hardBounce).toEqual([
        {
          type: "bounced",
          remote_id: "125",
          email: "gone@example.org",
          at: new Date(1765700002500).toISOString(),
          bounce_kind: "hard",
          detail: "User unknown",
          event_id: "evt_b_hard",
        },
      ]);

      const softBounce = await unsentAdapter.parseWebhook!(
        conn,
        await makeWebhookReq({
          id: "evt_b_soft",
          type: "email.bounced",
          created_at: 1765700003000,
          data: {
            email_id: 126,
            status: "sent",
            event: { kind: "soft", recipient: "full@example.org", reason: "Mailbox full", occurred_at: 1765700003000 },
          },
        }),
      );
      expect(softBounce[0]?.bounce_kind).toBe("soft");

      const unknownBounce = await unsentAdapter.parseWebhook!(
        conn,
        await makeWebhookReq({
          id: "evt_b_unk",
          type: "email.bounced",
          created_at: 1765700004000,
          data: {
            email_id: 127,
            status: "sent",
            event: { kind: "unknown", recipient: "u@example.org", provider_event: "email.bounced", occurred_at: 1765700004000 },
          },
        }),
      );
      expect(unknownBounce[0]?.bounce_kind).toBeUndefined();
      expect(unknownBounce[0]?.detail).toBe("email.bounced");

      // email.complained
      const complaint = await unsentAdapter.parseWebhook!(
        conn,
        await makeWebhookReq({
          id: "evt_comp",
          type: "email.complained",
          created_at: 1765700005000,
          data: {
            email_id: 128,
            status: "sent",
            event: { recipient: "angry@example.org", reason: "Marked as spam", occurred_at: 1765700005000 },
          },
        }),
      );
      expect(complaint).toEqual([
        {
          type: "complained",
          remote_id: "128",
          email: "angry@example.org",
          at: new Date(1765700005000).toISOString(),
          detail: "Marked as spam",
          event_id: "evt_comp",
        },
      ]);

      // email.delivered
      const delivered = await unsentAdapter.parseWebhook!(
        conn,
        await makeWebhookReq({
          id: "evt_deliv",
          type: "email.delivered",
          created_at: 1765700006000,
          data: {
            email_id: 129,
            status: "sent",
            event: { recipient: "ok@example.org", provider_event: "delivered", occurred_at: 1765700006000 },
          },
        }),
      );
      expect(delivered[0]?.type).toBe("delivered");

      // webhook.test -> empty array after signature check
      const testEvt = await unsentAdapter.parseWebhook!(
        conn,
        await makeWebhookReq({ id: "evt_test", type: "webhook.test", created_at: 1765700007000, data: { message: "test" } }),
      );
      expect(testEvt).toEqual([]);
    });

    it("rejects bad, missing, and stale signatures with WebhookSignatureError", async () => {
      const conn = makeConn();
      const body = JSON.stringify({ id: "evt_1", type: "email.sent", created_at: Date.now(), data: { email_id: 1 } });

      // Bad signature
      await expect(
        unsentAdapter.parseWebhook!(conn, await makeWebhookReq(body, { signature: `v1=${"a".repeat(64)}` })),
      ).rejects.toBeInstanceOf(WebhookSignatureError);

      // Missing headers
      await expect(
        unsentAdapter.parseWebhook!(
          conn,
          new Request("https://bydel.example.com/wh", { method: "POST", body }),
        ),
      ).rejects.toBeInstanceOf(WebhookSignatureError);

      // Missing secret
      const noSecretConn = makeConn(undefined, { secrets: { api_key: TEST_API_KEY } });
      await expect(unsentAdapter.parseWebhook!(noSecretConn, await makeWebhookReq(body))).rejects.toBeInstanceOf(
        WebhookSignatureError,
      );

      // Stale timestamp (> 5 min)
      const staleTs = String(Math.floor(Date.now() / 1000) - 301);
      await expect(
        unsentAdapter.parseWebhook!(conn, await makeWebhookReq(body, { timestamp: staleTs })),
      ).rejects.toBeInstanceOf(WebhookSignatureError);
    });
  });

  describe("unsentMessageUrl", () => {
    it("builds a dashboard link when base_url is configured and returns null otherwise", () => {
      expect(unsentMessageUrl(makeConn(), "123")).toBe("https://mail.example.com/#logs");
      expect(
        unsentMessageUrl(makeConn(undefined, { settings: { binding_name: "UNSENT" } }), "123"),
      ).toBeNull();
      expect(unsentMessageUrl(makeConn(), "")).toBeNull();
    });
  });
});
