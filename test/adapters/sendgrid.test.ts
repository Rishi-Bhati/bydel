import { describe, it, expect, vi } from "vitest";
import { sendgridAdapter } from "../../src/adapters/sendgrid/index";
import { WebhookSignatureError } from "../../src/adapters/types";
import type { Connection, OutgoingMessage } from "../../src/adapters/types";

const encoder = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function integer(bytes: Uint8Array): Uint8Array {
  let value = bytes;
  while (value.length > 1 && value[0] === 0) value = value.slice(1);
  if ((value[0]! & 0x80) !== 0) value = concat(new Uint8Array([0]), value);
  return concat(new Uint8Array([0x02, value.length]), value);
}

/** Web Crypto signs raw r||s; SendGrid sends and expects an ASN.1 DER sequence. */
function rawToDer(raw: Uint8Array): Uint8Array {
  const body = concat(integer(raw.slice(0, 32)), integer(raw.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

interface Recorded {
  url: string;
  init: RequestInit;
}

function makeConnection(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
  settings: Record<string, unknown> = {},
  secrets: Record<string, string> = { api_key: "SG.test-key" },
): { conn: Connection; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetch = vi.fn(async (input: unknown, init: RequestInit = {}) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    calls.push({ url, init });
    return handler(url, init);
  });
  return {
    conn: {
      id: "conn-1",
      kind: "sendgrid",
      settings,
      secrets,
      fetch: fetch as unknown as typeof fetch,
    },
    calls,
  };
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

const message: OutgoingMessage = {
  to: "Jane Doe <jane@example.com>",
  from: "Bydel <news@example.com>",
  reply_to: "Support <support@example.com>",
  subject: "A subject",
  html: "<p>Hello</p>",
  text: "Hello",
  headers: {
    "List-Unsubscribe": "<https://example.com/unsubscribe>",
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  },
  idempotency_key: "bydel:inst:proj:updates:msg-1",
  priority: "normal",
  route: "ignored",
  tags: { project: "proj", category: "updates", campaign: "launch" },
};

async function signedRequest(
  body: string,
  keyPair: CryptoKeyPair,
  timestamp = String(Math.floor(Date.now() / 1000)),
): Promise<Request> {
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    keyPair.privateKey,
    encoder.encode(timestamp + body),
  );
  const der = rawToDer(new Uint8Array(signature));
  return new Request("https://example.com/api/webhooks/sendgrid", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-twilio-email-event-webhook-signature": toBase64(der),
      "x-twilio-email-event-webhook-timestamp": timestamp,
    },
    body,
  });
}

async function newKeyPair(): Promise<{ pair: CryptoKeyPair; publicKey: string }> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const spki = await crypto.subtle.exportKey("spki", pair.publicKey);
  return { pair, publicKey: toBase64(new Uint8Array(spki)) };
}

describe("sendgrid adapter", () => {
  describe("validate", () => {
    it("requires an API key", () => {
      const problems = sendgridAdapter.validate({}, {});
      expect(problems.map((problem) => problem.field)).toContain("api_key");
    });

    it("accepts a key and an empty optional public key", () => {
      expect(sendgridAdapter.validate({}, { api_key: "SG.test" })).toEqual([]);
    });

    it("rejects a public key that is not base64", () => {
      const problems = sendgridAdapter.validate(
        { event_webhook_public_key: "not base64 !!" },
        { api_key: "SG.test" },
      );
      expect(problems.map((problem) => problem.field)).toContain("event_webhook_public_key");
    });
  });

  describe("testConnection", () => {
    it("checks the key with the scopes endpoint", async () => {
      const { conn, calls } = makeConnection(() => json({ scopes: ["mail.send", "alerts.read"] }));
      const result = await sendgridAdapter.testConnection(conn);
      expect(result.ok).toBe(true);
      expect(result.code).toBe("ok");
      expect(result.details).toEqual({ scopes: 2 });
      expect(calls[0]!.url).toBe("https://api.sendgrid.com/v3/scopes");
      expect((calls[0]!.init.headers as Headers).get("authorization")).toBe("Bearer SG.test-key");
    });

    it("reports bad credentials", async () => {
      const { conn } = makeConnection(() => json({ errors: [{ message: "authorization required" }] }, 401));
      const result = await sendgridAdapter.testConnection(conn);
      expect(result).toMatchObject({ ok: false, code: "bad_credentials" });
    });

    it("reports an unreachable service", async () => {
      const { conn } = makeConnection(() => {
        throw new Error("network down");
      });
      const result = await sendgridAdapter.testConnection(conn);
      expect(result).toMatchObject({ ok: false, code: "unreachable" });
    });

    it("reports missing settings without a request", async () => {
      const { conn, calls } = makeConnection(() => json({}), {}, {});
      const result = await sendgridAdapter.testConnection(conn);
      expect(result).toMatchObject({ ok: false, code: "bad_credentials" });
      expect(calls).toHaveLength(0);
    });
  });

  describe("checkSender", () => {
    it("accepts a verified sender identity", async () => {
      const { conn, calls } = makeConnection((url) => {
        expect(url).toContain("/v3/verified_senders");
        return json({ results: [{ from_email: "news@example.com", verified: true }] });
      });
      const result = await sendgridAdapter.checkSender(conn, "Bydel <news@example.com>");
      expect(result).toMatchObject({ ok: true, code: "ok" });
      expect(calls).toHaveLength(1);
    });

    it("accepts a sender on an authenticated domain", async () => {
      const { conn } = makeConnection((url) => {
        if (url.includes("verified_senders")) return json({ results: [] });
        return json([{ domain: "example.com", subdomain: "mail", valid: true }]);
      });
      const result = await sendgridAdapter.checkSender(conn, "news@mail.example.com");
      expect(result).toMatchObject({ ok: true, code: "ok" });
    });

    it("refuses an unverified sender", async () => {
      const { conn } = makeConnection((url) => {
        if (url.includes("verified_senders")) return json({ results: [{ from_email: "other@example.com", verified: true }] });
        return json([{ domain: "other.com", valid: true }]);
      });
      const result = await sendgridAdapter.checkSender(conn, "news@example.com");
      expect(result).toMatchObject({ ok: false, code: "sender_not_verified" });
    });

    it("surfaces a refused verified senders request", async () => {
      const { conn } = makeConnection(() => json({ errors: [{ message: "access forbidden" }] }, 403));
      const result = await sendgridAdapter.checkSender(conn, "news@example.com");
      expect(result).toMatchObject({ ok: false, code: "missing_scope" });
    });
  });

  describe("send", () => {
    it("maps every supported field", async () => {
      const { conn, calls } = makeConnection(
        () => new Response(null, { status: 202, headers: { "x-message-id": "abc123" } }),
      );
      const result = await sendgridAdapter.send(conn, message);

      expect(result).toEqual({ ok: true, remote_id: "abc123" });
      expect(calls[0]!.url).toBe("https://api.sendgrid.com/v3/mail/send");
      expect(calls[0]!.init.method).toBe("POST");
      const headers = calls[0]!.init.headers as Record<string, string>;
      expect(headers.authorization).toBe("Bearer SG.test-key");
      expect(headers["content-type"]).toBe("application/json");

      const body = JSON.parse(calls[0]!.init.body as string);
      expect(body.from).toEqual({ email: "news@example.com", name: "Bydel" });
      expect(body.reply_to).toEqual({ email: "support@example.com", name: "Support" });
      expect(body.subject).toBe("A subject");
      expect(body.personalizations[0].to).toEqual([{ email: "jane@example.com", name: "Jane Doe" }]);
      expect(body.personalizations[0].custom_args).toEqual({
        project: "proj",
        category: "updates",
        campaign: "launch",
      });
      expect(body.headers).toEqual(message.headers);
      expect(body.categories).toEqual(["proj", "updates", "launch"]);
      expect(body.content).toEqual([
        { type: "text/plain", value: "Hello" },
        { type: "text/html", value: "<p>Hello</p>" },
      ]);
      expect(body.idempotency_key).toBeUndefined();
      expect(body.route).toBeUndefined();
    });

    it("drops fields SendGrid cannot take and keeps an empty text body valid", async () => {
      const { conn, calls } = makeConnection(() => new Response(null, { status: 202 }));
      const result = await sendgridAdapter.send(conn, {
        to: "jane@example.com",
        from: "news@example.com",
        subject: "No body",
        idempotency_key: "key",
        priority: "bulk",
      });
      expect(result).toEqual({ ok: true, remote_id: undefined });
      const body = JSON.parse(calls[0]!.init.body as string);
      expect(body.reply_to).toBeUndefined();
      expect(body.headers).toBeUndefined();
      expect(body.categories).toBeUndefined();
      expect(body.content).toEqual([{ type: "text/plain", value: "" }]);
    });

    it("maps 429 and 5xx to retryable failures", async () => {
      const { conn: limited } = makeConnection(() => json({ errors: [{ message: "too many" }] }, 429));
      expect(await sendgridAdapter.send(limited, message)).toMatchObject({
        ok: false,
        code: "rate_limited",
        retryable: true,
      });

      const { conn: failing } = makeConnection(() => json({ errors: [{ message: "oops" }] }, 503));
      expect(await sendgridAdapter.send(failing, message)).toMatchObject({
        ok: false,
        code: "server_error",
        retryable: true,
      });
    });

    it("marks a refused recipient address as permanent", async () => {
      const { conn } = makeConnection(() =>
        json(
          { errors: [{ message: "Does not contain a valid address.", field: "personalizations.0.to.0.email" }] },
          400,
        ),
      );
      expect(await sendgridAdapter.send(conn, message)).toMatchObject({
        ok: false,
        code: "rejected",
        retryable: false,
        permanent_recipient_failure: true,
      });
    });

    it("does not mark a general 400 as a permanent recipient failure", async () => {
      const { conn } = makeConnection(() =>
        json({ errors: [{ message: "The subject is too long.", field: "subject" }] }, 400),
      );
      const result = await sendgridAdapter.send(conn, message);
      expect(result).toMatchObject({ ok: false, code: "rejected" });
      expect(result.permanent_recipient_failure).not.toBe(true);
    });

    it("does not suppress the recipient when the from address is refused", async () => {
      const { conn } = makeConnection(() =>
        json(
          { errors: [{ message: "Does not contain a valid address.", field: "from.email" }] },
          400,
        ),
      );
      const result = await sendgridAdapter.send(conn, message);
      expect(result).toMatchObject({ ok: false, code: "rejected" });
      expect(result.permanent_recipient_failure).not.toBe(true);
    });

    it("maps bad credentials and network errors", async () => {
      const { conn: unauthorized } = makeConnection(() => json({ errors: [{ message: "denied" }] }, 401));
      expect(await sendgridAdapter.send(unauthorized, message)).toMatchObject({
        ok: false,
        code: "bad_credentials",
      });

      const { conn: offline } = makeConnection(() => {
        throw new Error("offline");
      });
      expect(await sendgridAdapter.send(offline, message)).toMatchObject({
        ok: false,
        code: "unreachable",
        retryable: true,
      });
    });
  });

  describe("webhook", () => {
    it("verifies a signed payload and maps every event", async () => {
      const { pair, publicKey } = await newKeyPair();
      const { conn } = makeConnection(() => json({}), { event_webhook_public_key: publicKey });
      const body = JSON.stringify([
        { event: "processed", email: "jane@example.com", timestamp: 1700000000, sg_event_id: "e1", sg_message_id: "abc.filter-1.0" },
        { event: "delivered", email: "jane@example.com", timestamp: 1700000001, sg_event_id: "e2", sg_message_id: "abc.filter-1.0" },
        { event: "bounce", type: "bounce", email: "jane@example.com", timestamp: 1700000002, sg_event_id: "e3", sg_message_id: "abc.filter-1.0", reason: "550 unknown" },
        { event: "bounce", type: "blocked", email: "jane@example.com", timestamp: 1700000003, sg_event_id: "e4", sg_message_id: "abc.filter-1.0", status: "450" },
        { event: "dropped", email: "jane@example.com", timestamp: 1700000004, sg_event_id: "e5", sg_message_id: "abc.filter-1.0", reason: "Bounced Address" },
        { event: "deferred", email: "jane@example.com", timestamp: 1700000005, sg_event_id: "e6", sg_message_id: "abc.filter-1.0", response: "400 try later" },
        { event: "spamreport", email: "jane@example.com", timestamp: 1700000006, sg_event_id: "e7", sg_message_id: "abc.filter-1.0" },
        { event: "open", email: "jane@example.com", timestamp: 1700000007, sg_event_id: "e8", sg_message_id: "abc.filter-1.0" },
        { event: "click", email: "jane@example.com", timestamp: 1700000008, sg_event_id: "e9", sg_message_id: "abc.filter-1.0" },
        { event: "unsubscribe", email: "jane@example.com", timestamp: 1700000009, sg_event_id: "e10", sg_message_id: "abc.filter-1.0" },
        { event: "account_status_change", timestamp: 1700000010, sg_event_id: "e11" },
      ]);
      const events = await sendgridAdapter.parseWebhook!(conn, await signedRequest(body, pair));

      expect(events).toHaveLength(10);
      expect(events[0]).toMatchObject({ type: "sent", remote_id: "abc", event_id: "e1" });
      expect(events[1]).toMatchObject({ type: "delivered", remote_id: "abc" });
      expect(events[2]).toMatchObject({ type: "bounced", bounce_kind: "hard", detail: "550 unknown" });
      expect(events[3]).toMatchObject({ type: "bounced", bounce_kind: "soft" });
      expect(events[4]).toMatchObject({ type: "failed", detail: "Bounced Address" });
      expect(events[5]).toMatchObject({ type: "deferred", bounce_kind: "soft" });
      expect(events[6]).toMatchObject({ type: "complained" });
      expect(events[7]).toMatchObject({ type: "opened" });
      expect(events[8]).toMatchObject({ type: "clicked" });
      expect(events[9]).toMatchObject({ type: "complained", detail: "unsubscribed" });
      expect(events[1]!.at).toBe("2023-11-14T22:13:21.000Z");
    });

    it("rejects a bad signature", async () => {
      const { pair, publicKey } = await newKeyPair();
      const body = JSON.stringify([{ event: "delivered", timestamp: 1700000000 }]);
      const request = await signedRequest(body, pair);
      request.headers.set("x-twilio-email-event-webhook-signature", toBase64(new Uint8Array(64)));
      const { conn } = makeConnection(() => json({}), { event_webhook_public_key: publicKey });
      await expect(sendgridAdapter.parseWebhook!(conn, request)).rejects.toBeInstanceOf(WebhookSignatureError);
    });

    it("rejects a missing signature", async () => {
      const { publicKey } = await newKeyPair();
      const { conn } = makeConnection(() => json({}), { event_webhook_public_key: publicKey });
      const request = new Request("https://example.com/hook", { method: "POST", body: "[]" });
      await expect(sendgridAdapter.parseWebhook!(conn, request)).rejects.toBeInstanceOf(WebhookSignatureError);
    });

    it("rejects a stale timestamp", async () => {
      const { pair, publicKey } = await newKeyPair();
      const body = JSON.stringify([{ event: "delivered", timestamp: 1700000000 }]);
      const request = await signedRequest(body, pair, "1000000000");
      const { conn } = makeConnection(() => json({}), { event_webhook_public_key: publicKey });
      await expect(sendgridAdapter.parseWebhook!(conn, request)).rejects.toBeInstanceOf(WebhookSignatureError);
    });

    it("rejects when no verification key is configured", async () => {
      const { pair } = await newKeyPair();
      const body = JSON.stringify([{ event: "delivered", timestamp: 1700000000 }]);
      const { conn } = makeConnection(() => json({}), {});
      await expect(
        sendgridAdapter.parseWebhook!(conn, await signedRequest(body, pair)),
      ).rejects.toBeInstanceOf(WebhookSignatureError);
    });
  });

  describe.skipIf(!process.env.BYDEL_LIVE_SENDGRID)("live", () => {
    it("connects with the real API", async () => {
      const conn: Connection = {
        id: "live",
        kind: "sendgrid",
        settings: {},
        secrets: { api_key: process.env.BYDEL_LIVE_SENDGRID_API_KEY },
      };
      const result = await sendgridAdapter.testConnection(conn);
      expect(result.ok).toBe(true);
    });
  });
});
