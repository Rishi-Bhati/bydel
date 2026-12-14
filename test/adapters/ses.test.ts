import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sesAdapter, sesEndpoint } from "../../src/adapters/ses/index";
import { buildSendBody, formatAddress, mapTags, sanitizeTag } from "../../src/adapters/ses/map";
import { amzDateParts, deriveSigningKey, sha256Hex, signRequest, toHex, uriEncode } from "../../src/adapters/ses/sigv4";
import {
  checkSigningCertUrl,
  checkSnsUrl,
  clearCertCache,
  confirmSnsSubscription,
  parseCertificate,
  snsConfirmationUrl,
  snsStringToSign,
} from "../../src/adapters/ses/webhook";
import { WebhookSignatureError } from "../../src/adapters/types";
import type { Connection, OutgoingMessage } from "../../src/adapters/types";
import { generateTestCert, signSns } from "./support/x509";
import type { TestCert } from "./support/x509";

// ---------------------------------------------------------------------------------------------
// Helpers

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

type Handler = (req: Recorded) => Response | Promise<Response>;

function fakeFetch(handler: Handler): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const rec: Recorded = {
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(rec);
    return handler(rec);
  }) as typeof fetch;
  return { fetch: f, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const awsError = (status: number, type: string, message: string) =>
  json(status, { message }, { "x-amzn-errortype": `${type}:http://internal.amazon.com/coral/com.amazonaws.sesv2/` });

const SECRET = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";

function conn(f: typeof fetch, settings: Record<string, string> = {}): Connection {
  return {
    id: "c1",
    kind: "ses",
    settings: { region: "eu-west-1", access_key_id: "AKIDEXAMPLE0000000", ...settings },
    secrets: { secret_access_key: SECRET },
    fetch: f,
  };
}

const message: OutgoingMessage = {
  to: "reader@example.com",
  from: "Bydel Test <news@example.com>",
  reply_to: "Support <help@example.com>",
  subject: "Hello",
  html: "<p>Hi</p>",
  text: "Hi",
  headers: {
    "List-Unsubscribe": "<https://example.com/u/abc>",
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    "List-Id": "<news.example.com>",
  },
  idempotency_key: "bydel:i1:p1:updates:m1",
  priority: "bulk",
  route: "stream-a",
  tags: { project: "demo", category: "updates", campaign: "launch 1" },
};

// ---------------------------------------------------------------------------------------------
// SigV4: AWS's published test-suite vectors (aws-sig-v4-test-suite) and a request signed independently

const VECTOR_CREDS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: SECRET };
const VECTOR_DATE = new Date("2015-08-30T12:36:00Z");
const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

describe("SigV4 signer", () => {
  it("signs the get-vanilla vector", async () => {
    const out = await signRequest({
      method: "GET",
      url: "https://example.amazonaws.com/",
      region: "us-east-1",
      service: "service",
      credentials: VECTOR_CREDS,
      date: VECTOR_DATE,
    });
    expect(out.canonicalRequest).toBe(
      ["GET", "/", "", "host:example.amazonaws.com", "x-amz-date:20150830T123600Z", "", "host;x-amz-date", EMPTY_SHA].join("\n"),
    );
    expect(out.stringToSign).toBe(
      [
        "AWS4-HMAC-SHA256",
        "20150830T123600Z",
        "20150830/us-east-1/service/aws4_request",
        "bb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63",
      ].join("\n"),
    );
    expect(out.signature).toBe("5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
    expect(out.headers["authorization"]).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
    expect(out.headers["x-amz-date"]).toBe("20150830T123600Z");
    expect(out.headers["host"]).toBeUndefined();
  });

  it("signs the post-vanilla vector", async () => {
    const out = await signRequest({
      method: "POST",
      url: "https://example.amazonaws.com/",
      region: "us-east-1",
      service: "service",
      credentials: VECTOR_CREDS,
      date: VECTOR_DATE,
    });
    expect(out.signature).toBe("5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b");
  });

  it("sorts the query string in the get-vanilla-query-order-key-case vector", async () => {
    const out = await signRequest({
      method: "GET",
      url: "https://example.amazonaws.com/?Param2=value2&Param1=value1",
      region: "us-east-1",
      service: "service",
      credentials: VECTOR_CREDS,
      date: VECTOR_DATE,
    });
    expect(out.canonicalRequest.split("\n")[2]).toBe("Param1=value1&Param2=value2");
    expect(out.signature).toBe("b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500");
  });

  it("signs a body and a content-type header (post-x-www-form-urlencoded vector)", async () => {
    const out = await signRequest({
      method: "POST",
      url: "https://example.amazonaws.com/",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "Param1=value1",
      region: "us-east-1",
      service: "service",
      credentials: VECTOR_CREDS,
      date: VECTOR_DATE,
    });
    expect(out.signedHeaders).toBe("content-type;host;x-amz-date");
    expect(out.signature).toBe("ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a");
  });

  it("matches the IAM ListUsers example from the AWS documentation", async () => {
    const out = await signRequest({
      method: "GET",
      url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
      region: "us-east-1",
      service: "iam",
      credentials: VECTOR_CREDS,
      date: VECTOR_DATE,
    });
    expect(out.signature).toBe("5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7");
  });

  it("derives the documented signing key", async () => {
    const key = await deriveSigningKey(SECRET, "20120215", "us-east-1", "iam");
    expect(toHex(key)).toBe("f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d");
  });

  it("hashes the empty payload", async () => {
    expect(await sha256Hex("")).toBe(EMPTY_SHA);
  });

  it("signs an SES send request (reference value computed with an independent HMAC implementation)", async () => {
    const out = await signRequest({
      method: "POST",
      url: "https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails",
      headers: { "content-type": "application/json" },
      body: '{"Content":{"Simple":{"Subject":{"Data":"Hi"}}}}',
      region: "eu-west-1",
      service: "ses",
      credentials: VECTOR_CREDS,
      date: new Date("2026-12-14T10:00:00Z"),
    });
    expect(out.signature).toBe("40261e7b90fdd9572fc85240aa0f697ef4a38e471b1687b0d6c6395819d90220");
    expect(out.headers["content-type"]).toBe("application/json");
  });

  it("encodes the path twice, as every service except S3 requires (identity names hold an @)", async () => {
    const out = await signRequest({
      method: "GET",
      url: "https://email.eu-west-1.amazonaws.com/v2/email/identities/user%40example.com",
      region: "eu-west-1",
      service: "ses",
      credentials: VECTOR_CREDS,
      date: new Date("2026-12-14T10:00:00Z"),
    });
    expect(out.canonicalRequest.split("\n")[1]).toBe("/v2/email/identities/user%2540example.com");
    expect(out.signature).toBe("17a4772759f8b859b90646c8bdef1fefb47f293502398f005c518219040f8921");
  });

  it("signs and sends a session token", async () => {
    const out = await signRequest({
      method: "GET",
      url: "https://example.amazonaws.com/",
      region: "us-east-1",
      service: "service",
      credentials: { ...VECTOR_CREDS, sessionToken: "tok" },
      date: VECTOR_DATE,
    });
    expect(out.headers["x-amz-security-token"]).toBe("tok");
    expect(out.signedHeaders).toBe("host;x-amz-date;x-amz-security-token");
  });

  it("encodes URI components", () => {
    expect(uriEncode("a b/c~d_e-f.g")).toBe("a%20b%2Fc~d_e-f.g");
    expect(uriEncode("é")).toBe("%C3%A9");
    expect(amzDateParts(new Date("2015-08-30T12:36:00.123Z"))).toEqual({ amzDate: "20150830T123600Z", dateStamp: "20150830" });
  });
});

// ---------------------------------------------------------------------------------------------
// Settings

describe("validate", () => {
  const good = { region: "eu-west-1", access_key_id: "AKIDEXAMPLE0000000" };
  const secrets = { secret_access_key: SECRET };

  it("accepts good settings, with and without the optional ones", () => {
    expect(sesAdapter.validate(good, secrets)).toEqual([]);
    expect(
      sesAdapter.validate(
        { ...good, configuration_set: "bydel-events", sns_topic_arn: "arn:aws:sns:eu-west-1:123456789012:bydel-ses-events" },
        secrets,
      ),
    ).toEqual([]);
  });

  it("flags every bad field", () => {
    const fields = (s: Record<string, string>, sec: Record<string, string> = secrets) => sesAdapter.validate(s, sec).map((p) => p.field);
    expect(fields({}, {})).toEqual(["region", "access_key_id", "secret_access_key"]);
    expect(fields({ ...good, region: "Europe" })).toEqual(["region"]);
    expect(fields({ ...good, region: "eu-west-1.evil.com/x" })).toEqual(["region"]);
    expect(fields({ ...good, access_key_id: "lower case" })).toEqual(["access_key_id"]);
    expect(fields(good, { secret_access_key: "short" })).toEqual(["secret_access_key"]);
    expect(fields({ ...good, configuration_set: "has space" })).toEqual(["configuration_set"]);
    expect(fields({ ...good, sns_topic_arn: "not an arn" })).toEqual(["sns_topic_arn"]);
  });

  it("describes the form and declares honest capabilities", () => {
    expect(sesAdapter.kind).toBe("ses");
    expect(sesAdapter.settingsSchema.find((f) => f.key === "secret_access_key")?.secret).toBe(true);
    expect(sesAdapter.capabilities).toMatchObject({
      replyTo: true,
      customHeaders: true,
      idempotency: false,
      statusLookup: false,
      webhooks: true,
      bounces: true,
      batchSize: 1,
    });
    expect(sesAdapter.status).toBeUndefined();
    expect(sesAdapter.sendBatch).toBeUndefined();
  });

  it("builds the regional endpoint", () => {
    expect(sesEndpoint("eu-west-1")).toBe("https://email.eu-west-1.amazonaws.com");
    expect(sesEndpoint("cn-north-1")).toBe("https://email.cn-north-1.amazonaws.com.cn");
  });
});

// ---------------------------------------------------------------------------------------------
// testConnection

describe("testConnection", () => {
  it("reports an enabled account and its quota", async () => {
    const { fetch, calls } = fakeFetch(() =>
      json(200, {
        SendingEnabled: true,
        ProductionAccessEnabled: true,
        EnforcementStatus: "HEALTHY",
        SendQuota: { Max24HourSend: 50000, MaxSendRate: 14, SentLast24Hours: 120 },
      }),
    );
    const res = await sesAdapter.testConnection(conn(fetch));
    expect(res).toMatchObject({
      ok: true,
      code: "ok",
      details: { sendingEnabled: true, productionAccess: true, max24HourSend: 50000, maxSendRate: 14, sentLast24Hours: 120 },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url).toBe("https://email.eu-west-1.amazonaws.com/v2/email/account");
    expect(calls[0]!.headers["authorization"]).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE0000000\/\d{8}\/eu-west-1\/ses\/aws4_request, SignedHeaders=host;x-amz-date, Signature=[0-9a-f]{64}$/);
  });

  it("is ok but says so when the account is in the sandbox", async () => {
    const { fetch } = fakeFetch(() => json(200, { SendingEnabled: true, ProductionAccessEnabled: false, SendQuota: { Max24HourSend: 200 } }));
    const res = await sesAdapter.testConnection(conn(fetch));
    expect(res.ok).toBe(true);
    expect(res.message).toMatch(/sandbox/);
    expect(res.details).toMatchObject({ productionAccess: false });
  });

  it("fails when sending is disabled", async () => {
    const { fetch } = fakeFetch(() => json(200, { SendingEnabled: false, ProductionAccessEnabled: true }));
    const res = await sesAdapter.testConnection(conn(fetch));
    expect(res).toMatchObject({ ok: false, code: "sending_disabled" });
  });

  it("maps bad credentials", async () => {
    for (const type of ["UnrecognizedClientException", "InvalidSignatureException"]) {
      const { fetch } = fakeFetch(() => awsError(403, type, "The security token included in the request is invalid."));
      const res = await sesAdapter.testConnection(conn(fetch));
      expect(res).toMatchObject({ ok: false, code: "bad_credentials" });
    }
  });

  it("says when the key may not read the account", async () => {
    const { fetch } = fakeFetch(() => awsError(403, "AccessDeniedException", "User is not authorized to perform: ses:GetAccount"));
    const res = await sesAdapter.testConnection(conn(fetch));
    expect(res).toMatchObject({ ok: false, code: "access_denied" });
  });

  it("maps an unreachable service and bad settings", async () => {
    const { fetch } = fakeFetch(() => {
      throw new TypeError("fetch failed");
    });
    expect(await sesAdapter.testConnection(conn(fetch))).toMatchObject({ ok: false, code: "unreachable" });
    const { fetch: f2, calls } = fakeFetch(() => json(200, {}));
    const bad = conn(f2, { region: "evil.com/#" });
    expect(await sesAdapter.testConnection(bad)).toMatchObject({ ok: false, code: "bad_settings" });
    expect(calls).toHaveLength(0);
  });

  it("never puts the secret in a result", async () => {
    const { fetch } = fakeFetch(() => awsError(403, "InvalidSignatureException", "bad"));
    const res = await sesAdapter.testConnection(conn(fetch));
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });
});

// ---------------------------------------------------------------------------------------------
// checkSender

describe("checkSender", () => {
  const identity = (verified: boolean, extra: Record<string, unknown> = {}) =>
    json(200, { VerifiedForSendingStatus: verified, IdentityType: "EMAIL_ADDRESS", VerificationStatus: verified ? "SUCCESS" : "PENDING", ...extra });

  it("accepts a verified address (and parses `Name <address>`)", async () => {
    const { fetch, calls } = fakeFetch(() => identity(true));
    const res = await sesAdapter.checkSender(conn(fetch), "Bydel <News@Example.com>");
    expect(res).toMatchObject({ ok: true, code: "ok", details: { identity: "News@example.com" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://email.eu-west-1.amazonaws.com/v2/email/identities/News%40example.com");
  });

  it("falls back to the domain identity", async () => {
    const { fetch, calls } = fakeFetch((req) =>
      req.url.endsWith("/identities/news%40example.com") ? awsError(404, "NotFoundException", "not found") : identity(true, { IdentityType: "DOMAIN" }),
    );
    const res = await sesAdapter.checkSender(conn(fetch), "news@example.com");
    expect(res).toMatchObject({ ok: true, details: { identity: "example.com", identityType: "DOMAIN" } });
    expect(calls.map((c) => c.url.split("/identities/")[1])).toEqual(["news%40example.com", "example.com"]);
  });

  it("uses the domain when the address identity exists but is not verified", async () => {
    const { fetch } = fakeFetch((req) => (req.url.endsWith("example.com") && !req.url.includes("%40") ? identity(true) : identity(false)));
    expect(await sesAdapter.checkSender(conn(fetch), "news@example.com")).toMatchObject({ ok: true, details: { identity: "example.com" } });
  });

  it("refuses an unknown sender", async () => {
    const { fetch } = fakeFetch(() => awsError(404, "NotFoundException", "not found"));
    const res = await sesAdapter.checkSender(conn(fetch), "news@example.com");
    expect(res).toMatchObject({ ok: false, code: "sender_not_verified" });
  });

  it("reports a pending verification", async () => {
    const { fetch } = fakeFetch((req) => (req.url.includes("%40") ? identity(false) : awsError(404, "NotFoundException", "no")));
    const res = await sesAdapter.checkSender(conn(fetch), "news@example.com");
    expect(res).toMatchObject({ ok: false, code: "sender_not_verified" });
    expect(res.message).toContain("PENDING");
  });

  it("passes through credential and network failures, and rejects a non-address", async () => {
    const { fetch } = fakeFetch(() => awsError(403, "UnrecognizedClientException", "bad key"));
    expect(await sesAdapter.checkSender(conn(fetch), "news@example.com")).toMatchObject({ ok: false, code: "bad_credentials" });
    const { fetch: down } = fakeFetch(() => {
      throw new Error("down");
    });
    expect(await sesAdapter.checkSender(conn(down), "news@example.com")).toMatchObject({ ok: false, code: "unreachable" });
    const { fetch: none, calls } = fakeFetch(() => json(200, {}));
    expect(await sesAdapter.checkSender(conn(none), "nonsense")).toMatchObject({ ok: false, code: "invalid_sender" });
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// send

/** Check an Authorization header the way AWS would: rebuild the canonical request from what was sent. */
async function verifyAws(req: Recorded, secret: string): Promise<boolean> {
  const enc = new TextEncoder();
  const hmac = async (key: Uint8Array | string, data: string) => {
    const k = await crypto.subtle.importKey("raw", typeof key === "string" ? enc.encode(key) : key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
  };
  const auth = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
    req.headers["authorization"] ?? "",
  );
  if (!auth) return false;
  const [, , date, region, service, signedHeaders, signature] = auth;
  const url = new URL(req.url);
  const headers: Record<string, string> = { ...req.headers, host: url.host };
  const canonicalHeaders = signedHeaders!.split(";").map((n) => `${n}:${headers[n]}\n`).join("");
  const path = url.pathname.split("/").map((s) => encodeURIComponent(s)).join("/");
  const payload = toHex(await crypto.subtle.digest("SHA-256", enc.encode(req.body ?? "")));
  const canonical = [req.method, path, url.search.slice(1), canonicalHeaders, signedHeaders, payload].join("\n");
  const scope = `${date}/${region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", headers["x-amz-date"], scope, toHex(await crypto.subtle.digest("SHA-256", enc.encode(canonical)))].join("\n");
  const key = await hmac(await hmac(await hmac(await hmac("AWS4" + secret, date!), region!), service!), "aws4_request");
  return toHex(await hmac(key, toSign)) === signature;
}

describe("send", () => {
  it("maps every supported field to the SES v2 request", async () => {
    const { fetch, calls } = fakeFetch(() => json(200, { MessageId: "0000-abc" }));
    const res = await sesAdapter.send(conn(fetch, { configuration_set: "bydel-events" }), message);
    expect(res).toEqual({ ok: true, remote_id: "0000-abc" });
    expect(calls).toHaveLength(1);
    const req = calls[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails");
    expect(req.headers["content-type"]).toBe("application/json");
    expect(await verifyAws(req, SECRET)).toBe(true);
    expect(JSON.parse(req.body!)).toEqual({
      FromEmailAddress: "Bydel Test <news@example.com>",
      Destination: { ToAddresses: ["reader@example.com"] },
      ReplyToAddresses: ["Support <help@example.com>"],
      Content: {
        Simple: {
          Subject: { Data: "Hello", Charset: "UTF-8" },
          Body: { Html: { Data: "<p>Hi</p>", Charset: "UTF-8" }, Text: { Data: "Hi", Charset: "UTF-8" } },
          Headers: [
            { Name: "List-Unsubscribe", Value: "<https://example.com/u/abc>" },
            { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
            { Name: "List-Id", Value: "<news.example.com>" },
          ],
        },
      },
      EmailTags: [
        { Name: "project", Value: "demo" },
        { Name: "category", Value: "updates" },
        { Name: "campaign", Value: "launch_1" },
      ],
      ConfigurationSetName: "bydel-events",
    });
  });

  it("drops what SES cannot take (idempotency key, priority, route) and leaves out empty parts", async () => {
    const { fetch, calls } = fakeFetch(() => json(200, { MessageId: "m" }));
    await sesAdapter.send(conn(fetch), { to: "a@example.com", from: "news@example.com", subject: "S", text: "t", idempotency_key: "k" });
    const body = JSON.parse(calls[0]!.body!);
    expect(body).toEqual({
      FromEmailAddress: "news@example.com",
      Destination: { ToAddresses: ["a@example.com"] },
      Content: { Simple: { Subject: { Data: "S", Charset: "UTF-8" }, Body: { Text: { Data: "t", Charset: "UTF-8" } } } },
    });
    expect(calls[0]!.body).not.toContain("idempotency");
    expect(calls[0]!.body).not.toContain("stream-a");
  });

  it("refuses a message with no body, and headers SES would not accept, without calling SES", async () => {
    const { fetch, calls } = fakeFetch(() => json(200, { MessageId: "m" }));
    const base = { to: "a@example.com", from: "news@example.com", subject: "S", idempotency_key: "k" };
    expect(await sesAdapter.send(conn(fetch), base)).toMatchObject({ ok: false, code: "empty_body", retryable: false });
    expect(await sesAdapter.send(conn(fetch), { ...base, text: "t", headers: { "List-Id": "<é.example.com>" } })).toMatchObject({
      ok: false,
      code: "invalid_header",
      retryable: false,
    });
    expect(await sesAdapter.send(conn(fetch), { ...base, text: "t", headers: { "Bad Name": "x" } })).toMatchObject({ code: "invalid_header" });
    expect(calls).toHaveLength(0);
  });

  it("returns ok without an id when SES answers 200 with no MessageId", async () => {
    const { fetch } = fakeFetch(() => json(200, {}));
    expect(await sesAdapter.send(conn(fetch), message)).toEqual({ ok: true });
  });

  it("sanitises tags to SES's allowed characters", () => {
    expect(sanitizeTag("a b/c:d.é")).toBe("a_b_c_d__");
    expect(sanitizeTag("x".repeat(300))).toHaveLength(256);
    expect(
      mapTags({ project: "My Project!", category: "", campaign: undefined, "weird key": "v/1", "a b": "first", a_b: "second" }),
    ).toEqual([
      { Name: "project", Value: "My_Project_" },
      { Name: "weird_key", Value: "v_1" },
      { Name: "a_b", Value: "first" },
    ]);
    expect(mapTags(undefined)).toEqual([]);
  });

  it("formats from and reply-to addresses for the header", () => {
    expect(formatAddress("news@example.com")).toBe("news@example.com");
    expect(formatAddress("Plain Name <news@example.com>")).toBe("Plain Name <news@example.com>");
    expect(formatAddress('"Acme, Inc." <news@example.com>')).toBe('"Acme, Inc." <news@example.com>');
    expect(formatAddress("Acme, Inc. <news@example.com>")).toBe('"Acme, Inc." <news@example.com>');
    expect(formatAddress("Zoë <news@example.com>")).toBe("=?UTF-8?B?Wm/Dqw==?= <news@example.com>");
    const body = buildSendBody({ ...message, from: "Zoë <news@example.com>" }, {});
    expect(body.FromEmailAddress).toBe("=?UTF-8?B?Wm/Dqw==?= <news@example.com>");
    expect(body.ConfigurationSetName).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
// send: error mapping

describe("send error mapping", () => {
  const cases: {
    name: string;
    status: number;
    type: string;
    message: string;
    expected: Record<string, unknown>;
  }[] = [
    { name: "429 throttling", status: 429, type: "TooManyRequestsException", message: "Maximum sending rate exceeded.", expected: { code: "rate_limited", retryable: true } },
    { name: "400 throttling", status: 400, type: "ThrottlingException", message: "Rate exceeded", expected: { code: "rate_limited", retryable: true } },
    { name: "daily quota", status: 400, type: "LimitExceededException", message: "Daily message quota exceeded", expected: { code: "quota_exceeded", retryable: true } },
    { name: "500", status: 500, type: "InternalFailure", message: "oops", expected: { code: "service_error", retryable: true } },
    { name: "503", status: 503, type: "ServiceUnavailable", message: "later", expected: { code: "service_error", retryable: true } },
    {
      name: "sender not verified",
      status: 400,
      type: "MessageRejected",
      message: "Email address is not verified. The following identities failed the check in region EU-WEST-1: news@example.com",
      expected: { code: "sender_not_verified", retryable: false },
    },
    { name: "mail-from domain", status: 400, type: "MailFromDomainNotVerifiedException", message: "x", expected: { code: "sender_not_verified", retryable: false } },
    { name: "content rejected", status: 400, type: "MessageRejected", message: "Content rejected", expected: { code: "rejected", retryable: false } },
    { name: "illegal recipient (MessageRejected)", status: 400, type: "MessageRejected", message: "Illegal address", expected: { code: "rejected", retryable: false, permanent_recipient_failure: true } },
    { name: "illegal recipient (BadRequest)", status: 400, type: "BadRequestException", message: "Missing final '@domain'", expected: { code: "rejected", retryable: false, permanent_recipient_failure: true } },
    { name: "other bad request", status: 400, type: "BadRequestException", message: "Invalid configuration set", expected: { code: "bad_request", retryable: false } },
    { name: "suspended", status: 400, type: "AccountSuspendedException", message: "Account suspended", expected: { code: "account_suspended", retryable: false } },
    { name: "paused", status: 400, type: "SendingPausedException", message: "Sending paused", expected: { code: "sending_paused", retryable: false } },
    { name: "missing configuration set", status: 404, type: "NotFoundException", message: "Configuration set does not exist", expected: { code: "not_found", retryable: false } },
    { name: "bad key", status: 403, type: "UnrecognizedClientException", message: "invalid", expected: { code: "bad_credentials", retryable: false } },
    { name: "bad signature", status: 403, type: "InvalidSignatureException", message: "mismatch", expected: { code: "bad_credentials", retryable: false } },
    { name: "no permission", status: 403, type: "AccessDeniedException", message: "not authorized", expected: { code: "access_denied", retryable: false } },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const { fetch } = fakeFetch(() => awsError(c.status, c.type, c.message));
      const res = await sesAdapter.send(conn(fetch), message);
      expect(res.ok).toBe(false);
      expect(res).toMatchObject(c.expected);
      if (!("permanent_recipient_failure" in c.expected)) expect(res.permanent_recipient_failure).toBeUndefined();
      expect(res.message).toContain(c.type);
    });
  }

  it("reads the error type from the body when the header is missing", async () => {
    const { fetch } = fakeFetch(() => json(400, { __type: "com.amazonaws.sesv2#TooManyRequestsException", message: "slow down" }));
    expect(await sesAdapter.send(conn(fetch), message)).toMatchObject({ ok: false, code: "rate_limited", retryable: true });
  });

  it("treats a network failure as retryable and a non-JSON 502 as a service error", async () => {
    const down = fakeFetch(() => {
      throw new TypeError("fetch failed");
    });
    expect(await sesAdapter.send(conn(down.fetch), message)).toMatchObject({ ok: false, code: "unreachable", retryable: true });
    const bad = fakeFetch(() => new Response("<html>Bad gateway</html>", { status: 502 }));
    expect(await sesAdapter.send(conn(bad.fetch), message)).toMatchObject({ ok: false, code: "service_error", retryable: true });
  });

  it("never returns the secret or the message body", async () => {
    const { fetch } = fakeFetch(() => awsError(400, "MessageRejected", "Content rejected"));
    const res = await sesAdapter.send(conn(fetch), message);
    const text = JSON.stringify(res);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("<p>Hi</p>");
  });
});

// ---------------------------------------------------------------------------------------------
// SNS

const CERT_URL = "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-test.pem";
const TOPIC = "arn:aws:sns:eu-west-1:123456789012:bydel-ses-events";

describe("SNS signing certificate host checks", () => {
  const ok = [
    "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-abc.pem",
    "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-abc.pem",
    "https://sns.us-gov-west-1.amazonaws.com/SimpleNotificationService-abc.pem",
    "https://sns.cn-north-1.amazonaws.com.cn/SimpleNotificationService-abc.pem",
  ];
  const bad = [
    "http://sns.eu-west-1.amazonaws.com/SimpleNotificationService-abc.pem",
    "https://sns.eu-west-1.amazonaws.com.evil.com/SimpleNotificationService-abc.pem",
    "https://evil.com/sns.eu-west-1.amazonaws.com/SimpleNotificationService-abc.pem",
    "https://sns.eu-west-1.amazonaws.com@evil.com/x.pem",
    "https://user:pass@sns.eu-west-1.amazonaws.com/x.pem",
    "https://sns.eu-west-1.amazonaws.com:8443/x.pem",
    "https://eviLsns.eu-west-1.amazonaws.com/x.pem",
    "https://xsns.eu-west-1.amazonaws.com/x.pem",
    "https://s3.eu-west-1.amazonaws.com/x.pem",
    "https://amazonaws.com/x.pem",
    "https://sns.amazonaws.com/x.pem",
    "https://sns.eu-west-1.amazonaws.com.cn.evil.com/x.pem",
    "https://127.0.0.1/x.pem",
    "https://169.254.169.254/latest/meta-data",
    "https://localhost/x.pem",
    "ftp://sns.eu-west-1.amazonaws.com/x.pem",
    "not a url",
    "",
  ];
  for (const url of ok) it(`accepts ${url}`, () => expect(checkSigningCertUrl(url)).toBeNull());
  for (const url of bad) it(`rejects ${JSON.stringify(url)}`, () => expect(checkSigningCertUrl(url)).not.toBeNull());

  it("requires a .pem path for the certificate but not for the subscribe URL", () => {
    expect(checkSigningCertUrl("https://sns.eu-west-1.amazonaws.com/cert.txt")).not.toBeNull();
    expect(checkSnsUrl("https://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc")).toBeNull();
  });
});

describe("SNS webhooks", () => {
  let cert: TestCert;
  let otherCert: TestCert;
  let expiredCert: TestCert;

  beforeAll(async () => {
    cert = await generateTestCert();
    otherCert = await generateTestCert();
    expiredCert = await generateTestCert({
      notBefore: new Date(Date.now() - 400 * 24 * 3600 * 1000),
      notAfter: new Date(Date.now() - 24 * 3600 * 1000),
    });
  });
  beforeEach(() => clearCertCache());

  /** Build and sign an SNS message with a hand-written string-to-sign (field order from the AWS documentation). */
  async function sns(
    over: Record<string, unknown> = {},
    opts: { signWith?: TestCert; version?: "1" | "2"; certUrl?: string } = {},
  ): Promise<string> {
    const version = opts.version ?? "2";
    const fields: Record<string, string> = {
      Type: "Notification",
      MessageId: "11111111-2222-3333-4444-555555555555",
      TopicArn: TOPIC,
      Message: "{}",
      Timestamp: new Date().toISOString(),
      ...(over as Record<string, string>),
    };
    let toSign: string;
    if (fields["Type"] === "Notification") {
      const keys = ["Message", "MessageId", ...(fields["Subject"] === undefined ? [] : ["Subject"]), "Timestamp", "TopicArn", "Type"];
      toSign = keys.map((k) => `${k}\n${fields[k]}\n`).join("");
    } else {
      const keys = ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];
      toSign = keys.map((k) => `${k}\n${fields[k]}\n`).join("");
    }
    const signature = await signSns((opts.signWith ?? cert).pkcs8, version, toSign);
    return JSON.stringify({ ...fields, SignatureVersion: version, Signature: signature, SigningCertURL: opts.certUrl ?? CERT_URL });
  }

  function certServer(c: TestCert = cert) {
    return fakeFetch((req) => (req.url.endsWith(".pem") ? new Response(c.pem, { status: 200 }) : new Response("no", { status: 404 })));
  }

  const hook = (body: string) => new Request("https://bydel.example.com/api/webhooks/c1", { method: "POST", body });
  const connWith = (f: typeof fetch, settings: Record<string, string> = {}) =>
    conn(f, { sns_topic_arn: TOPIC, ...settings });

  async function events(sesEvent: unknown, settings: Record<string, string> = {}) {
    const { fetch } = certServer();
    return sesAdapter.parseWebhook!(connWith(fetch, settings), hook(await sns({ Message: JSON.stringify(sesEvent) })));
  }

  const mail = {
    timestamp: "2026-12-14T10:00:00.000Z",
    messageId: "0000-msg-1",
    source: "news@example.com",
    destination: ["reader@example.com"],
    tags: { project: ["demo"], "ses:configuration-set": ["bydel-events"] },
  };

  describe("signature", () => {
    it("reads the certificate the test builds", () => {
      const info = parseCertificate(cert.pem);
      expect(info.spki[0]).toBe(0x30);
      expect(info.notAfter.getTime()).toBeGreaterThan(Date.now());
      expect(info.notBefore.getTime()).toBeLessThan(Date.now());
    });

    it("builds the string to sign in the documented order, with Subject only when present", async () => {
      const m = JSON.parse(await sns({ Subject: "Hi", Timestamp: "2026-12-14T10:00:05.000Z" }));
      expect(snsStringToSign(m)).toBe(
        `Message\n{}\nMessageId\n11111111-2222-3333-4444-555555555555\nSubject\nHi\nTimestamp\n2026-12-14T10:00:05.000Z\nTopicArn\n${TOPIC}\nType\nNotification\n`,
      );
      const noSubject = JSON.parse(await sns());
      expect(snsStringToSign(noSubject)).not.toContain("Subject");
    });

    it("accepts a good SignatureVersion 2 (SHA256withRSA) message", async () => {
      const { fetch, calls } = certServer();
      const out = await sesAdapter.parseWebhook!(connWith(fetch), hook(await sns({ Message: JSON.stringify({ eventType: "Send", mail, send: {} }) })));
      expect(out).toHaveLength(1);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(CERT_URL);
    });

    it("rejects legacy SignatureVersion 1 (SHA1withRSA) messages (audit #17)", async () => {
      const { fetch } = certServer();
      const body = await sns({ Subject: "Amazon SES Email Event Notification", Message: JSON.stringify({ eventType: "Send", mail, send: {} }) }, { version: "1" });
      await expect(sesAdapter.parseWebhook!(connWith(fetch), hook(body))).rejects.toBeInstanceOf(WebhookSignatureError);
    });

    it("rejects SES webhooks when sns_topic_arn is not configured (audit #3)", async () => {
      const { fetch } = certServer();
      const body = await sns({ Message: JSON.stringify({ eventType: "Send", mail, send: {} }) });
      await expect(sesAdapter.parseWebhook!(conn(fetch, {}), hook(body))).rejects.toBeInstanceOf(WebhookSignatureError);
    });

    it("rejects stale SNS messages older than 1 hour (audit #3)", async () => {
      const { fetch } = certServer();
      const staleTs = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
      const body = await sns({ Timestamp: staleTs, Message: JSON.stringify({ eventType: "Send", mail, send: {} }) });
      await expect(sesAdapter.parseWebhook!(connWith(fetch), hook(body))).rejects.toBeInstanceOf(WebhookSignatureError);
    });

    it("rejects a SHA256 signature sent as version 1, and the reverse", async () => {
      const { fetch } = certServer();
      const good = JSON.parse(await sns());
      const body = JSON.stringify({ ...good, SignatureVersion: "1" });
      await expect(sesAdapter.parseWebhook!(connWith(fetch), hook(body))).rejects.toBeInstanceOf(WebhookSignatureError);
    });

    it("rejects a message changed after signing", async () => {
      const { fetch } = certServer();
      const good = JSON.parse(await sns({ Message: JSON.stringify({ eventType: "Send", mail, send: {} }) }));
      for (const change of [{ Message: "{}" }, { MessageId: "other" }, { Timestamp: "2026-12-14T11:00:00.000Z" }, { TopicArn: "arn:aws:sns:eu-west-1:123456789012:other" }]) {
        const body = JSON.stringify({ ...good, ...change });
        await expect(sesAdapter.parseWebhook!(connWith(fetch), hook(body))).rejects.toBeInstanceOf(WebhookSignatureError);
      }
    });

    it("rejects a signature made with a different key", async () => {
      const { fetch } = certServer();
      const body = await sns({}, { signWith: otherCert });
      await expect(sesAdapter.parseWebhook!(connWith(fetch), hook(body))).rejects.toBeInstanceOf(WebhookSignatureError);
    });

    it("rejects garbage in the Signature field", async () => {
      const { fetch } = certServer();
      const good = JSON.parse(await sns());
      for (const sig of ["", "!!!not base64!!!", btoa("short")]) {
        const body = JSON.stringify({ ...good, Signature: sig });
        await expect(sesAdapter.parseWebhook!(connWith(fetch), hook(body))).rejects.toBeInstanceOf(WebhookSignatureError);
      }
    });

    it("rejects unsupported versions, unknown types, missing fields and non-JSON, before any fetch", async () => {
      const { fetch, calls } = certServer();
      const good = JSON.parse(await sns());
      const bodies = [
        JSON.stringify({ ...good, SignatureVersion: "3" }),
        JSON.stringify({ ...good, Type: "Other" }),
        JSON.stringify({ ...good, Signature: undefined }),
        JSON.stringify({ ...good, MessageId: undefined }),
        JSON.stringify([good]),
        "null",
        "not json",
        "",
      ];
      for (const body of bodies) {
        await expect(sesAdapter.parseWebhook!(connWith(fetch), hook(body))).rejects.toBeInstanceOf(WebhookSignatureError);
      }
      expect(calls).toHaveLength(0);
    });

    it("never fetches a certificate from a bad host", async () => {
      const { fetch, calls } = certServer();
      for (const certUrl of [
        "https://evil.example.com/SimpleNotificationService-test.pem",
        "https://sns.eu-west-1.amazonaws.com.evil.example.com/x.pem",
        "http://sns.eu-west-1.amazonaws.com/x.pem",
        "https://169.254.169.254/latest/meta-data/",
        "https://sns.eu-west-1.amazonaws.com/not-a-cert.txt",
      ]) {
        const body = await sns({}, { certUrl });
        await expect(sesAdapter.parseWebhook!(connWith(fetch), hook(body))).rejects.toBeInstanceOf(WebhookSignatureError);
      }
      expect(calls).toHaveLength(0);
    });

    it("rejects an expired certificate", async () => {
      const { fetch } = certServer(expiredCert);
      const body = await sns({}, { signWith: expiredCert });
      await expect(sesAdapter.parseWebhook!(connWith(fetch), hook(body))).rejects.toThrow(/validity/);
    });

    it("rejects a certificate that is not a certificate", async () => {
      const { fetch } = fakeFetch(() => new Response("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----", { status: 200 }));
      await expect(sesAdapter.parseWebhook!(connWith(fetch), hook(await sns()))).rejects.toBeInstanceOf(WebhookSignatureError);
      const { fetch: f2 } = fakeFetch(() => new Response("hello", { status: 200 }));
      await expect(sesAdapter.parseWebhook!(connWith(f2), hook(await sns()))).rejects.toBeInstanceOf(WebhookSignatureError);
    });

    it("tells a missing certificate (bad message) from SNS being down (try again)", async () => {
      const { fetch: gone } = fakeFetch(() => new Response("no", { status: 404 }));
      await expect(sesAdapter.parseWebhook!(connWith(gone), hook(await sns()))).rejects.toBeInstanceOf(WebhookSignatureError);
      const { fetch: down } = fakeFetch(() => new Response("oops", { status: 503 }));
      const err = await sesAdapter.parseWebhook!(connWith(down), hook(await sns())).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(WebhookSignatureError);
      const { fetch: net } = fakeFetch(() => {
        throw new TypeError("fetch failed");
      });
      const err2 = await sesAdapter.parseWebhook!(connWith(net), hook(await sns())).catch((e: unknown) => e);
      expect(err2).not.toBeInstanceOf(WebhookSignatureError);
    });

    it("does not follow redirects when fetching the certificate", async () => {
      let seen: string | undefined;
      const f = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        seen = init?.redirect;
        return new Response(null, { status: 302, headers: { location: "https://evil.example.com/x.pem" } });
      }) as typeof fetch;
      await expect(sesAdapter.parseWebhook!(connWith(f), hook(await sns()))).rejects.toThrow();
      expect(seen).toBe("manual");
    });

    it("caches the certificate in memory", async () => {
      const { fetch, calls } = certServer();
      for (let i = 0; i < 3; i++) await sesAdapter.parseWebhook!(connWith(fetch), hook(await sns({ MessageId: `m${i}` })));
      expect(calls).toHaveLength(1);
      clearCertCache();
      await sesAdapter.parseWebhook!(connWith(fetch), hook(await sns()));
      expect(calls).toHaveLength(2);
    });

    it("rejects messages from another topic when sns_topic_arn is set, and accepts the right one", async () => {
      const { fetch } = certServer();
      const c = connWith(fetch, { sns_topic_arn: TOPIC });
      await expect(sesAdapter.parseWebhook!(c, hook(await sns({ TopicArn: "arn:aws:sns:eu-west-1:999999999999:attacker" })))).rejects.toBeInstanceOf(WebhookSignatureError);
      expect(await sesAdapter.parseWebhook!(c, hook(await sns({ Message: JSON.stringify({ eventType: "Send", mail, send: {} }) })))).toHaveLength(1);
    });
  });

  describe("subscription", () => {
    const subscribeUrl = "https://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=" + encodeURIComponent(TOPIC) + "&Token=abc123";
    const confirm = (over: Record<string, unknown> = {}) =>
      sns({ Type: "SubscriptionConfirmation", Message: "You have chosen to subscribe", SubscribeURL: subscribeUrl, Token: "abc123", ...over });

    it("returns an event that carries the SubscribeURL for the caller to confirm", async () => {
      const { fetch } = certServer();
      const body = JSON.parse(await confirm());
      const out = await sesAdapter.parseWebhook!(connWith(fetch), hook(JSON.stringify({ ...body, SubscribeURL: subscribeUrl })));
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ type: "deferred", at: body.Timestamp, event_id: "sns-subscription:11111111-2222-3333-4444-555555555555" });
      expect(out[0]!.remote_id).toBeUndefined();
      expect(out[0]!.detail).toBe(`sns_subscription_confirmation ${subscribeUrl}`);
      expect(snsConfirmationUrl(out[0]!)).toBe(subscribeUrl);
    });

    it("signs SubscribeURL and Token into the confirmation (a changed URL is rejected)", async () => {
      const { fetch } = certServer();
      const body = JSON.parse(await confirm());
      const tampered = JSON.stringify({ ...body, SubscribeURL: "https://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription&Token=other" });
      await expect(sesAdapter.parseWebhook!(connWith(fetch), hook(tampered))).rejects.toBeInstanceOf(WebhookSignatureError);
    });

    it("refuses a correctly signed confirmation whose SubscribeURL is not an SNS host", async () => {
      for (const url of ["https://evil.example.com/?Action=ConfirmSubscription", "http://sns.eu-west-1.amazonaws.com/?x=1", "https://169.254.169.254/"]) {
        const { fetch } = certServer();
        await expect(sesAdapter.parseWebhook!(connWith(fetch), hook(await confirm({ SubscribeURL: url })))).rejects.toBeInstanceOf(WebhookSignatureError);
      }
    });

    it("returns nothing for an UnsubscribeConfirmation", async () => {
      const { fetch } = certServer();
      const out = await sesAdapter.parseWebhook!(connWith(fetch), hook(await confirm({ Type: "UnsubscribeConfirmation" })));
      expect(out).toEqual([]);
    });

    it("confirms a subscription only for an SNS host", async () => {
      const { fetch, calls } = fakeFetch(() => new Response("<ConfirmSubscriptionResponse/>", { status: 200 }));
      expect(await confirmSnsSubscription({ fetch }, subscribeUrl)).toEqual({ ok: true, message: "Subscription confirmed." });
      expect(calls[0]!.url).toBe(subscribeUrl);
      expect((await confirmSnsSubscription({ fetch }, "https://evil.example.com/")).ok).toBe(false);
      expect(calls).toHaveLength(1);
      const { fetch: down } = fakeFetch(() => new Response("no", { status: 403 }));
      expect((await confirmSnsSubscription({ fetch: down }, subscribeUrl)).ok).toBe(false);
      expect(snsConfirmationUrl({ type: "deferred", at: "x", detail: "something else" })).toBeNull();
      expect(snsConfirmationUrl({ type: "deferred", at: "x", detail: "sns_subscription_confirmation https://evil.example.com/" })).toBeNull();
    });
  });

  describe("events", () => {
    it("Send", async () => {
      const out = await events({ eventType: "Send", mail, send: {} });
      expect(out).toEqual([
        {
          type: "sent",
          remote_id: "0000-msg-1",
          email: "reader@example.com",
          at: "2026-12-14T10:00:00.000Z",
          event_id: "11111111-2222-3333-4444-555555555555:reader@example.com",
        },
      ]);
    });

    it("Delivery", async () => {
      const out = await events({
        eventType: "Delivery",
        mail,
        delivery: { timestamp: "2026-12-14T10:00:03.500Z", recipients: ["reader@example.com"], smtpResponse: "250 2.6.0 Message received", processingTimeMillis: 3500 },
      });
      expect(out).toEqual([
        {
          type: "delivered",
          remote_id: "0000-msg-1",
          email: "reader@example.com",
          at: "2026-12-14T10:00:03.500Z",
          detail: "250 2.6.0 Message received",
          event_id: "11111111-2222-3333-4444-555555555555:reader@example.com",
        },
      ]);
    });

    it("Bounce: Permanent is a hard bounce", async () => {
      const out = await events({
        eventType: "Bounce",
        mail,
        bounce: {
          bounceType: "Permanent",
          bounceSubType: "General",
          timestamp: "2026-12-14T10:00:04.000Z",
          bouncedRecipients: [{ emailAddress: "gone@example.com", action: "failed", status: "5.1.1", diagnosticCode: "smtp; 550 5.1.1 user unknown" }],
        },
      });
      expect(out).toEqual([
        {
          type: "bounced",
          remote_id: "0000-msg-1",
          email: "gone@example.com",
          at: "2026-12-14T10:00:04.000Z",
          bounce_kind: "hard",
          detail: "Permanent/General: smtp; 550 5.1.1 user unknown",
          event_id: "11111111-2222-3333-4444-555555555555:gone@example.com",
        },
      ]);
    });

    it("Bounce: Transient is a soft bounce, and Undetermined is soft too", async () => {
      const soft = await events({
        eventType: "Bounce",
        mail,
        bounce: { bounceType: "Transient", bounceSubType: "MailboxFull", timestamp: "2026-12-14T10:00:04.000Z", bouncedRecipients: [{ emailAddress: "full@example.com" }] },
      });
      expect(soft[0]).toMatchObject({ type: "bounced", bounce_kind: "soft", email: "full@example.com", detail: "Transient/MailboxFull" });
      const unknown = await events({
        eventType: "Bounce",
        mail,
        bounce: { bounceType: "Undetermined", bounceSubType: "Undetermined", bouncedRecipients: [{ emailAddress: "x@example.com" }] },
      });
      expect(unknown[0]).toMatchObject({ type: "bounced", bounce_kind: "soft" });
    });

    it("Bounce: an address on the SES suppression list is a hard bounce", async () => {
      const out = await events({
        eventType: "Bounce",
        mail,
        bounce: { bounceType: "Permanent", bounceSubType: "Suppressed", bouncedRecipients: [{ emailAddress: "listed@example.com", diagnosticCode: "Amazon SES did not send the message to this address because it is on the suppression list" }] },
      });
      expect(out[0]).toMatchObject({ type: "bounced", bounce_kind: "hard", email: "listed@example.com" });
      expect(out[0]!.detail).toContain("Permanent/Suppressed");
    });

    it("Bounce: one event per bounced recipient, each with its own event id", async () => {
      const out = await events({
        eventType: "Bounce",
        mail: { ...mail, destination: ["a@example.com", "b@example.com"] },
        bounce: { bounceType: "Permanent", bounceSubType: "General", bouncedRecipients: [{ emailAddress: "a@example.com" }, { emailAddress: "b@example.com" }] },
      });
      expect(out.map((e) => e.email)).toEqual(["a@example.com", "b@example.com"]);
      expect(new Set(out.map((e) => e.event_id)).size).toBe(2);
    });

    it("Complaint", async () => {
      const out = await events({
        eventType: "Complaint",
        mail,
        complaint: { complainedRecipients: [{ emailAddress: "reader@example.com" }], timestamp: "2026-12-14T10:05:00.000Z", complaintFeedbackType: "abuse" },
      });
      expect(out).toEqual([
        {
          type: "complained",
          remote_id: "0000-msg-1",
          email: "reader@example.com",
          at: "2026-12-14T10:05:00.000Z",
          detail: "abuse",
          event_id: "11111111-2222-3333-4444-555555555555:reader@example.com",
        },
      ]);
    });

    it("Reject", async () => {
      const out = await events({ eventType: "Reject", mail, reject: { reason: "Bad content" } });
      expect(out).toEqual([
        {
          type: "failed",
          remote_id: "0000-msg-1",
          email: "reader@example.com",
          at: "2026-12-14T10:00:00.000Z",
          detail: "Rejected by SES: Bad content",
          event_id: "11111111-2222-3333-4444-555555555555:reader@example.com",
        },
      ]);
    });

    it("DeliveryDelay", async () => {
      const out = await events({
        eventType: "DeliveryDelay",
        mail,
        deliveryDelay: {
          timestamp: "2026-12-14T10:02:00.000Z",
          delayType: "TransientCommunicationFailure",
          expirationTime: "2026-12-14T10:30:00.000Z",
          delayedRecipients: [{ emailAddress: "reader@example.com", status: "4.4.1", diagnosticCode: "smtp; 421 4.4.1 Unable to connect" }],
        },
      });
      expect(out).toEqual([
        {
          type: "deferred",
          remote_id: "0000-msg-1",
          email: "reader@example.com",
          at: "2026-12-14T10:02:00.000Z",
          detail: "TransientCommunicationFailure: smtp; 421 4.4.1 Unable to connect",
          event_id: "11111111-2222-3333-4444-555555555555:reader@example.com",
        },
      ]);
    });

    it("Open, Click and Rendering Failure", async () => {
      expect((await events({ eventType: "Open", mail, open: { timestamp: "2026-12-14T11:00:00.000Z" } }))[0]).toMatchObject({ type: "opened", at: "2026-12-14T11:00:00.000Z" });
      expect((await events({ eventType: "Click", mail, click: { link: "https://example.com" } }))[0]).toMatchObject({ type: "clicked" });
      expect((await events({ eventType: "Rendering Failure", mail, failure: { errorMessage: "bad template" } }))[0]).toMatchObject({ type: "failed", detail: "Rendering failure: bad template" });
    });

    it("understands the older `notificationType` form (notifications set on the identity)", async () => {
      const out = await events({
        notificationType: "Bounce",
        mail,
        bounce: { bounceType: "Permanent", bounceSubType: "General", bouncedRecipients: [{ emailAddress: "gone@example.com" }] },
      });
      expect(out[0]).toMatchObject({ type: "bounced", bounce_kind: "hard", email: "gone@example.com" });
    });

    it("falls back to the SNS time when the event has none", async () => {
      const { fetch } = certServer();
      const ts = new Date().toISOString();
      const out = await sesAdapter.parseWebhook!(
        connWith(fetch),
        hook(await sns({ Timestamp: ts, Message: JSON.stringify({ eventType: "Send", mail: { messageId: "m", destination: ["a@example.com"] }, send: {} }) })),
      );
      expect(out[0]!.at).toBe(ts);
    });

    it("ignores events it does not know and messages that are not SES events", async () => {
      expect(await events({ eventType: "Subscription", mail, subscription: {} })).toEqual([]);
      expect(await events({ eventType: "Something New", mail })).toEqual([]);
      const { fetch } = certServer();
      expect(await sesAdapter.parseWebhook!(connWith(fetch), hook(await sns({ Message: "Successfully validated SNS topic for Amazon SES event publishing." })))).toEqual([]);
      expect(await sesAdapter.parseWebhook!(connWith(fetch), hook(await sns({ Message: "[1,2]" })))).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Live test: opt-in, reads credentials from the environment, only reads the account (never sends).

const liveEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};

describe.skipIf(!liveEnv["BYDEL_LIVE_SES"])("live SES", () => {
  it("reads the account", async () => {
    const live: Connection = {
      id: "live",
      kind: "ses",
      settings: { region: liveEnv["BYDEL_LIVE_SES_REGION"] ?? "us-east-1", access_key_id: liveEnv["BYDEL_LIVE_SES_ACCESS_KEY_ID"] ?? "" },
      secrets: { secret_access_key: liveEnv["BYDEL_LIVE_SES_SECRET_ACCESS_KEY"] },
    };
    const res = await sesAdapter.testConnection(live);
    expect(res.code).toBe("ok");
  });
});

