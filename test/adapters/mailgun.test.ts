import { describe, it, expect, vi } from "vitest";
import { mailgunAdapter } from "../../src/adapters/mailgun/index";
import { WebhookSignatureError } from "../../src/adapters/types";
import type { Connection, OutgoingMessage } from "../../src/adapters/types";

const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function base64(value: string): string {
  return btoa(value);
}

interface Recorded {
  url: string;
  init: RequestInit;
}

function makeConnection(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
  settings: Record<string, unknown> = { domain: "mg.example.com" },
  secrets: Record<string, string> = { api_key: "key-test-secret", webhook_signing_key: "whsec-test" },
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
      kind: "mailgun",
      settings,
      secrets,
      fetch: fetch as unknown as typeof fetch,
    },
    calls,
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function formEntries(body: FormData): Record<string, string[]> {
  const entries: Record<string, string[]> = {};
  for (const [key, value] of body.entries()) {
    if (typeof value !== "string") continue;
    (entries[key] ??= []).push(value);
  }
  return entries;
}

const message: OutgoingMessage = {
  to: "Jane <jane@example.com>",
  from: "Bydel <news@mg.example.com>",
  reply_to: "Support <support@example.com>",
  subject: "A subject",
  html: "<p>Hello</p>",
  text: "Hello",
  headers: { "List-Unsubscribe": "<https://example.com/unsubscribe>" },
  idempotency_key: "bydel:inst:proj:updates:msg-1",
  priority: "bulk",
  route: "ignored",
  tags: { project: "proj", category: "updates", campaign: "launch" },
};

const domainPayload = {
  domain: { name: "mg.example.com", state: "active", type: "custom" },
  sending_dns_records: [
    { record_type: "TXT", valid: "valid" },
    { record_type: "CNAME", valid: "valid" },
  ],
};

async function hmacHex(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value))));
}

async function webhookRequest(
  eventData: Record<string, unknown>,
  opts: { secret?: string; timestamp?: string; token?: string; signature?: string } = {},
): Promise<Request> {
  const timestamp = opts.timestamp ?? String(Math.floor(Date.now() / 1000));
  const token = opts.token ?? "token-123";
  const signature = opts.signature ?? (await hmacHex(opts.secret ?? "whsec-test", timestamp + token));
  return new Request("https://example.com/api/webhooks/mailgun", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      signature: { timestamp, token, signature },
      "event-data": eventData,
    }),
  });
}

describe("mailgun adapter", () => {
  describe("validate", () => {
    it("requires an API key and a domain", () => {
      const problems = mailgunAdapter.validate({}, {});
      expect(problems.map((problem) => problem.field)).toEqual(expect.arrayContaining(["api_key", "domain"]));
    });

    it("rejects a domain with a scheme or path", () => {
      const problems = mailgunAdapter.validate(
        { domain: "https://mg.example.com/v3" },
        { api_key: "key" },
      );
      expect(problems.map((problem) => problem.field)).toContain("domain");
    });

    it("rejects an unknown region and accepts the two real ones", () => {
      expect(
        mailgunAdapter.validate({ domain: "mg.example.com", region: "au" }, { api_key: "key" }),
      ).toEqual([{ field: "region", code: "invalid_region", message: "Choose the US or EU region." }]);
      expect(
        mailgunAdapter.validate({ domain: "mg.example.com", region: "eu" }, { api_key: "key" }),
      ).toEqual([]);
    });
  });

  describe("testConnection", () => {
    it("checks the API key and domain", async () => {
      const { conn, calls } = makeConnection(() => json(domainPayload));
      const result = await mailgunAdapter.testConnection(conn);
      expect(result).toMatchObject({ ok: true, code: "ok" });
      expect(calls[0]!.url).toBe("https://api.mailgun.net/v4/domains/mg.example.com");
      expect((calls[0]!.init.headers as Headers).get("authorization")).toBe(
        `Basic ${base64("api:key-test-secret")}`,
      );
    });

    it("uses the EU base URL", async () => {
      const { conn, calls } = makeConnection(() => json(domainPayload), {
        domain: "mg.example.com",
        region: "eu",
      });
      await mailgunAdapter.testConnection(conn);
      expect(calls[0]!.url).toBe("https://api.eu.mailgun.net/v4/domains/mg.example.com");
    });

    it("reports an inactive domain", async () => {
      const { conn } = makeConnection(() =>
        json({ domain: { name: "mg.example.com", state: "unverified" }, sending_dns_records: [] }),
      );
      expect(await mailgunAdapter.testConnection(conn)).toMatchObject({
        ok: false,
        code: "domain_not_active",
      });
    });

    it("reports bad credentials and an unreachable service", async () => {
      const { conn: unauthorized } = makeConnection(() => json({ message: "Invalid private key" }, 401));
      expect(await mailgunAdapter.testConnection(unauthorized)).toMatchObject({
        ok: false,
        code: "bad_credentials",
      });

      const { conn: offline } = makeConnection(() => {
        throw new Error("offline");
      });
      expect(await mailgunAdapter.testConnection(offline)).toMatchObject({ ok: false, code: "unreachable" });
    });
  });

  describe("checkSender", () => {
    it("accepts an address on a verified active domain", async () => {
      const { conn } = makeConnection(() => json(domainPayload));
      expect(await mailgunAdapter.checkSender(conn, "News <news@mg.example.com>")).toMatchObject({
        ok: true,
        code: "ok",
      });
    });

    it("accepts a sandbox domain without sending DNS records", async () => {
      const { conn } = makeConnection(() =>
        json({
          domain: { name: "mg.example.com", state: "active", type: "sandbox" },
          sending_dns_records: [],
        }),
      );
      expect(await mailgunAdapter.checkSender(conn, "news@mg.example.com")).toMatchObject({
        ok: true,
        code: "ok",
      });
    });

    it("refuses an address on another domain", async () => {
      const { conn, calls } = makeConnection(() => json(domainPayload));
      expect(await mailgunAdapter.checkSender(conn, "news@example.com")).toMatchObject({
        ok: false,
        code: "sender_not_verified",
      });
      expect(calls).toHaveLength(0);
    });

    it("refuses a domain whose sending records are not all verified", async () => {
      const { conn } = makeConnection(() =>
        json({
          domain: { name: "mg.example.com", state: "active", type: "custom" },
          sending_dns_records: [{ valid: "valid" }, { valid: "invalid" }],
        }),
      );
      expect(await mailgunAdapter.checkSender(conn, "news@mg.example.com")).toMatchObject({
        ok: false,
        code: "domain_not_verified",
      });
    });
  });

  describe("send", () => {
    it("maps every supported field as multipart form data", async () => {
      const { conn, calls } = makeConnection(() => json({ id: "<20260101.abc@mg.example.com>", message: "Queued" }));
      const result = await mailgunAdapter.send(conn, message);

      expect(result).toEqual({ ok: true, remote_id: "20260101.abc@mg.example.com" });
      expect(calls[0]!.url).toBe("https://api.mailgun.net/v3/mg.example.com/messages");
      expect(calls[0]!.init.method).toBe("POST");
      expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(
        `Basic ${base64("api:key-test-secret")}`,
      );

      const form = formEntries(calls[0]!.init.body as FormData);
      expect(form.from).toEqual(["Bydel <news@mg.example.com>"]);
      expect(form.to).toEqual(["Jane <jane@example.com>"]);
      expect(form.subject).toEqual(["A subject"]);
      expect(form.text).toEqual(["Hello"]);
      expect(form.html).toEqual(["<p>Hello</p>"]);
      expect(form["h:Reply-To"]).toEqual(["Support <support@example.com>"]);
      expect(form["h:List-Unsubscribe"]).toEqual(["<https://example.com/unsubscribe>"]);
      expect(form["v:project"]).toEqual(["proj"]);
      expect(form["v:category"]).toEqual(["updates"]);
      expect(form["v:campaign"]).toEqual(["launch"]);
      expect(form["o:tag"]).toEqual(["proj", "updates", "launch"]);
      expect(form.idempotency_key).toBeUndefined();
      expect(form.route).toBeUndefined();
    });

    it("drops reply-to and headers when absent", async () => {
      const { conn, calls } = makeConnection(() => json({ id: "<id@example.com>" }));
      await mailgunAdapter.send(conn, {
        to: "jane@example.com",
        from: "news@mg.example.com",
        subject: "Plain",
        text: "Hello",
        idempotency_key: "key",
        priority: "normal",
      });
      const form = formEntries(calls[0]!.init.body as FormData);
      expect(form["h:Reply-To"]).toBeUndefined();
      expect(form["o:tag"]).toBeUndefined();
      expect(form.html).toBeUndefined();
    });

    it("marks an invalid recipient address as a permanent recipient failure", async () => {
      const { conn } = makeConnection(() =>
        json({ message: "'to' parameter is not a valid address. please check documentation" }, 400),
      );
      expect(await mailgunAdapter.send(conn, message)).toMatchObject({
        ok: false,
        code: "rejected",
        retryable: false,
        permanent_recipient_failure: true,
      });
    });

    it("maps rate limits, server errors, credentials and network failures", async () => {
      const { conn: limited } = makeConnection(() => json({ message: "rate limited" }, 429));
      expect(await mailgunAdapter.send(limited, message)).toMatchObject({
        ok: false,
        code: "rate_limited",
        retryable: true,
      });

      const { conn: failing } = makeConnection(() => json({ message: "oops" }, 502));
      expect(await mailgunAdapter.send(failing, message)).toMatchObject({
        ok: false,
        code: "server_error",
        retryable: true,
      });

      const { conn: unauthorized } = makeConnection(() => json({ message: "Invalid private key" }, 401));
      expect(await mailgunAdapter.send(unauthorized, message)).toMatchObject({
        ok: false,
        code: "bad_credentials",
      });

      const { conn: offline } = makeConnection(() => {
        throw new Error("offline");
      });
      expect(await mailgunAdapter.send(offline, message)).toMatchObject({
        ok: false,
        code: "unreachable",
        retryable: true,
      });
    });

    it("does not mark a general 400 as a recipient failure", async () => {
      const { conn } = makeConnection(() => json({ message: "subject is too long" }, 400));
      const result = await mailgunAdapter.send(conn, message);
      expect(result).toMatchObject({ ok: false, code: "rejected" });
      expect(result.permanent_recipient_failure).not.toBe(true);
    });

    it("does not suppress the recipient when the from address is refused", async () => {
      const { conn } = makeConnection(() =>
        json({ message: "'from' parameter is not a valid address" }, 400),
      );
      const result = await mailgunAdapter.send(conn, message);
      expect(result).toMatchObject({ ok: false, code: "rejected" });
      expect(result.permanent_recipient_failure).not.toBe(true);
    });
  });

  describe("status", () => {
    it("queries events per message and keeps the newest delivery state", async () => {
      const { conn, calls } = makeConnection((url) => {
        const id = new URL(url).searchParams.get("message-id");
        if (id === "accepted-only") {
          return json({ items: [{ event: "accepted", timestamp: 1700000000.1 }] });
        }
        if (id === "bounced") {
          return json({
            items: [
              { event: "accepted", timestamp: 1700000000.1 },
              {
                event: "failed",
                severity: "permanent",
                timestamp: 1700000002.5,
                reason: "bounce",
                "delivery-status": { message: "550 mailbox unavailable" },
              },
              { event: "opened", timestamp: 1700000003.5 },
            ],
          });
        }
        if (id === "deferred") {
          return json({ items: [{ event: "failed", severity: "temporary", timestamp: 1700000004.5 }] });
        }
        if (id === "complained") {
          return json({ items: [{ event: "complained", timestamp: 1700000005.5 }] });
        }
        return json({ items: [] });
      });

      const updates = await mailgunAdapter.status!(conn, [
        "accepted-only",
        "bounced",
        "deferred",
        "complained",
        "missing",
        "bounced",
      ]);

      expect(updates).toHaveLength(4);
      expect(updates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ remote_id: "accepted-only", state: "sent" }),
          expect.objectContaining({
            remote_id: "bounced",
            state: "bounced",
            detail: "550 mailbox unavailable",
          }),
          expect.objectContaining({ remote_id: "deferred", state: "deferred" }),
          expect.objectContaining({ remote_id: "complained", state: "complained" }),
        ]),
      );
      const bounced = updates.find((update) => update.remote_id === "bounced");
      expect(bounced!.at).toBe("2023-11-14T22:13:22.500Z");
      expect(calls).toHaveLength(5);
      expect(calls[0]!.url).toContain("message-id=accepted-only");
      expect(calls[0]!.url).toContain("ascending=yes");
    });
  });

  describe("webhook", () => {
    it("verifies a signed delivered event", async () => {
      const { conn } = makeConnection(() => json({}));
      const request = await webhookRequest({
        event: "delivered",
        id: "evt-1",
        timestamp: 1700000000.5,
        recipient: "Jane@example.com",
        message: { headers: { "message-id": "20260101.abc@mg.example.com" } },
      });
      const events = await mailgunAdapter.parseWebhook!(conn, request);
      expect(events).toEqual([
        {
          type: "delivered",
          remote_id: "20260101.abc@mg.example.com",
          email: "jane@example.com",
          at: "2023-11-14T22:13:20.500Z",
          event_id: "evt-1",
        },
      ]);
    });

    it("maps permanent failures to hard bounces and temporary ones to soft deferrals", async () => {
      const { conn } = makeConnection(() => json({}));
      const permanent = await mailgunAdapter.parseWebhook!(
        conn,
        await webhookRequest({
          event: "failed",
          id: "evt-hard",
          timestamp: 1700000001,
          recipient: "jane@example.com",
          severity: "permanent",
          reason: "bounce",
          "delivery-status": { message: "550 no such user" },
          message: { headers: { "message-id": "abc@mg.example.com" } },
        }),
      );
      expect(permanent[0]).toMatchObject({
        type: "bounced",
        bounce_kind: "hard",
        detail: "550 no such user",
        remote_id: "abc@mg.example.com",
      });

      const temporary = await mailgunAdapter.parseWebhook!(
        conn,
        await webhookRequest({
          event: "failed",
          id: "evt-soft",
          timestamp: 1700000002,
          recipient: "jane@example.com",
          severity: "temporary",
          "delivery-status": { message: "421 try later" },
        }),
      );
      expect(temporary[0]).toMatchObject({
        type: "deferred",
        bounce_kind: "soft",
        detail: "421 try later",
      });
    });

    it("maps complaints, unsubscribes, opens and clicks", async () => {
      const { conn } = makeConnection(() => json({}));
      const cases: [Record<string, unknown>, string, string?][] = [
        [{ event: "complained", timestamp: 1700000001, recipient: "jane@example.com" }, "complained", undefined],
        [{ event: "unsubscribed", timestamp: 1700000002, recipient: "jane@example.com" }, "complained", "unsubscribed"],
        [{ event: "opened", timestamp: 1700000003, recipient: "jane@example.com" }, "opened", undefined],
        [{ event: "clicked", timestamp: 1700000004, recipient: "jane@example.com" }, "clicked", undefined],
      ];
      for (const [event, type, detail] of cases) {
        const events = await mailgunAdapter.parseWebhook!(conn, await webhookRequest(event));
        expect(events[0]!.type).toBe(type);
        expect(events[0]!.detail).toBe(detail);
      }
    });

    it("rejects a bad signature", async () => {
      const { conn } = makeConnection(() => json({}));
      const request = await webhookRequest(
        { event: "delivered", timestamp: 1700000000 },
        { signature: "0".repeat(64) },
      );
      await expect(mailgunAdapter.parseWebhook!(conn, request)).rejects.toBeInstanceOf(WebhookSignatureError);
    });

    it("rejects a missing signature", async () => {
      const { conn } = makeConnection(() => json({}));
      const request = new Request("https://example.com/hook", { method: "POST", body: "{}" });
      await expect(mailgunAdapter.parseWebhook!(conn, request)).rejects.toBeInstanceOf(WebhookSignatureError);
    });

    it("rejects a stale timestamp", async () => {
      const { conn } = makeConnection(() => json({}));
      const request = await webhookRequest(
        { event: "delivered", timestamp: 1700000000 },
        { timestamp: "1000000000" },
      );
      await expect(mailgunAdapter.parseWebhook!(conn, request)).rejects.toBeInstanceOf(WebhookSignatureError);
    });

    it("rejects a signature made with another key", async () => {
      const { conn } = makeConnection(() => json({}));
      const request = await webhookRequest(
        { event: "delivered", timestamp: 1700000000 },
        { secret: "another-key" },
      );
      await expect(mailgunAdapter.parseWebhook!(conn, request)).rejects.toBeInstanceOf(WebhookSignatureError);
    });
  });

  describe.skipIf(!process.env.BYDEL_LIVE_MAILGUN)("live", () => {
    it("connects with the real API", async () => {
      const conn: Connection = {
        id: "live",
        kind: "mailgun",
        settings: {
          domain: process.env.BYDEL_LIVE_MAILGUN_DOMAIN,
          region: process.env.BYDEL_LIVE_MAILGUN_REGION,
        },
        secrets: { api_key: process.env.BYDEL_LIVE_MAILGUN_API_KEY },
      };
      const result = await mailgunAdapter.testConnection(conn);
      expect(result.ok).toBe(true);
    });
  });
});
