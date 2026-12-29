// SendGrid adapter (design 7.1, 7.2). Sends through the v3 Mail Send API; delivery
// events arrive on the signed Event Webhook. No status lookup and no idempotency.
// Docs: https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send
//        https://www.twilio.com/docs/sendgrid/api-reference/api-key-permissions/retrieve-a-list-of-scopes-for-which-this-user-has-access
//        https://www.twilio.com/docs/sendgrid/api-reference/sender-verification/get-all-verified-senders
//        https://www.twilio.com/docs/sendgrid/api-reference/domain-authentication/list-all-authenticated-domains

import { fetchFor, isNotConnectedError, isRetryableStatus } from "../net";
import {
  NOT_CONNECTED,
  type Adapter,
  Capabilities,
  CheckResult,
  Connection,
  ConnectionSecrets,
  ConnectionSettings,
  FieldSpec,
  OutgoingMessage,
  Problem,
  SendResult,
} from "../types";
import { mapMessage, parseMailbox } from "./map";
import { decodeBase64, parseWebhookRequest } from "./webhook";

const API = "https://api.sendgrid.com";
const MAX_MESSAGE_BYTES = 30 * 1024 * 1024;

const capabilities: Capabilities = {
  replyTo: true,
  customHeaders: true,
  idempotency: false,
  // The Email Activity Feed API needs a purchased add-on and the email_activity.read
  // scope, so it is not a usable status lookup on a normal plan.
  statusLookup: false,
  webhooks: true,
  bounces: true,
  priority: false,
  queueDepth: false,
  batchSize: 1,
  maxMessageBytes: MAX_MESSAGE_BYTES,
};

const settingsSchema: FieldSpec[] = [
  {
    key: "api_key",
    label: "API key",
    type: "password",
    secret: true,
    required: true,
    placeholder: "SG....",
    help: "A SendGrid API key with at least Mail Send. Sender checks also need sender verification and domain authentication read access.",
  },
  {
    key: "event_webhook_public_key",
    label: "Event Webhook verification key",
    type: "text",
    help: "From Settings > Mail Settings > Event Webhooks: turn on Signed Event Webhook and paste the base64 public key. Required only for delivery events.",
  },
];

function readString(value: string | number | boolean | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function apiKey(conn: Connection): string {
  return readString(conn.secrets.api_key);
}

function validate(settings: ConnectionSettings, secrets: ConnectionSecrets): Problem[] {
  const problems: Problem[] = [];
  if (!readString(secrets.api_key)) {
    problems.push({ field: "api_key", code: "required", message: "A SendGrid API key is required." });
  }
  const key = readString(settings.event_webhook_public_key);
  if (key) {
    try {
      if (decodeBase64(key).length === 0) throw new Error("empty");
    } catch {
      problems.push({
        field: "event_webhook_public_key",
        code: "invalid_key",
        message: "The verification key must be the base64 public key SendGrid shows, without extra text.",
      });
    }
  }
  return problems;
}

interface ApiResult {
  ok: boolean;
  status: number;
  data?: unknown;
  text: string;
  network: boolean;
}

async function request(conn: Connection, path: string, init: RequestInit = {}): Promise<ApiResult> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${apiKey(conn)}`);
  headers.set("accept", "application/json");
  try {
    const response = await fetchFor(conn)(`${API}${path}`, { ...init, headers, redirect: "manual" });
    const text = await response.text().catch(() => "");
    let data: unknown = undefined;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
    }
    return { ok: response.ok, status: response.status, data, text, network: false };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      text: error instanceof Error ? error.message : "network error",
      network: true,
    };
  }
}

function apiError(result: ApiResult, fallback: string): CheckResult {
  if (result.network) return { ok: false, code: "unreachable", message: "Could not reach SendGrid." };
  if (result.status === 401) return { ok: false, code: "bad_credentials", message: "SendGrid rejected the API key." };
  if (result.status === 403) {
    return { ok: false, code: "missing_scope", message: "The API key is missing a permission this check needs." };
  }
  if (result.status === 404) return { ok: false, code: "not_found", message: "SendGrid did not find that resource." };
  if (isRetryableStatus(result.status)) {
    return { ok: false, code: "service_error", message: `SendGrid is unavailable (HTTP ${result.status}).` };
  }
  return { ok: false, code: "http_error", message: `${fallback} (HTTP ${result.status}).` };
}

async function testConnection(conn: Connection): Promise<CheckResult> {
  if (!apiKey(conn)) return { ok: false, code: "bad_credentials", message: "Missing SendGrid API key." };
  const result = await request(conn, "/v3/scopes");
  if (!result.ok) return apiError(result, "SendGrid refused the scopes request");
  const scopes = (result.data as { scopes?: unknown } | undefined)?.scopes;
  const count = Array.isArray(scopes) ? scopes.length : 0;
  return {
    ok: true,
    code: "ok",
    message: "SendGrid accepted the API key.",
    details: { scopes: count },
  };
}

function verifiedSender(result: ApiResult): { verified?: boolean; from_email?: string }[] {
  const results = (result.data as { results?: unknown } | undefined)?.results;
  return Array.isArray(results) ? (results as { verified?: boolean; from_email?: string }[]) : [];
}

function authenticatedDomains(result: ApiResult): { domain?: string; subdomain?: string; valid?: boolean }[] {
  return Array.isArray(result.data) ? (result.data as { domain?: string; subdomain?: string; valid?: boolean }[]) : [];
}

function domainMatches(
  entry: { domain?: string; subdomain?: string },
  senderDomain: string,
): boolean {
  if (!entry.domain) return false;
  const domain = entry.domain.toLowerCase();
  if (senderDomain === domain) return true;
  if (entry.subdomain && senderDomain === `${entry.subdomain.toLowerCase()}.${domain}`) return true;
  return false;
}

async function checkSender(conn: Connection, sender: string): Promise<CheckResult> {
  if (!apiKey(conn)) return { ok: false, code: "bad_credentials", message: "Missing SendGrid API key." };
  const email = parseMailbox(sender).email.toLowerCase();
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) {
    return { ok: false, code: "invalid_sender", message: "The from address is not a valid email address." };
  }
  const senderDomain = email.slice(at + 1);

  const senders = await request(conn, "/v3/verified_senders?limit=1000");
  if (!senders.ok && senders.status !== 404) return apiError(senders, "SendGrid refused the verified senders request");
  if (verifiedSender(senders).some((entry) => entry.verified === true && entry.from_email?.toLowerCase() === email)) {
    return { ok: true, code: "ok", message: "SendGrid has this from address as a verified sender.", details: { email } };
  }

  const domains = await request(conn, "/v3/whitelabel/domains?limit=200");
  if (!domains.ok) return apiError(domains, "SendGrid refused the authenticated domains request");
  if (authenticatedDomains(domains).some((entry) => entry.valid === true && domainMatches(entry, senderDomain))) {
    return {
      ok: true,
      code: "ok",
      message: "The from address is on an authenticated SendGrid domain.",
      details: { email, domain: senderDomain },
    };
  }
  return {
    ok: false,
    code: "sender_not_verified",
    message: "SendGrid has no verified sender or authenticated domain for this from address.",
    details: { email },
  };
}

async function readError(response: Response): Promise<{ message: string; field: string; addressProblem: boolean }> {
  const text = await response.text().catch(() => "");
  let message = `HTTP ${response.status}`;
  let field = "";
  try {
    const parsed = JSON.parse(text) as { errors?: { message?: string; field?: string }[] };
    const first = parsed.errors?.[0];
    if (first?.message) message = first.message;
    if (first?.field) field = first.field;
  } catch {
    // Keep the short fallback.
  }
  // Only a refusal of the recipient address may suppress it. A bad from address,
  // subject or header is the operator's problem, not the recipient's.
  const addressProblem = /(^|\.)to\b/i.test(field) && /email|address/i.test(field);
  return { message: message.slice(0, 300), field, addressProblem };
}

async function send(conn: Connection, msg: OutgoingMessage): Promise<SendResult> {
  if (!apiKey(conn)) return { ok: false, code: "bad_credentials", message: "Missing SendGrid API key." };

  let response: Response;
  try {
    response = await fetchFor(conn)(`${API}/v3/mail/send`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey(conn)}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(mapMessage(msg)),
      redirect: "manual",
    });
  } catch (err) {
    return { ok: false, code: isNotConnectedError(err) ? NOT_CONNECTED : "unreachable", message: "Could not reach SendGrid.", retryable: true };
  }

  if (response.ok) {
    const id = response.headers.get("x-message-id");
    return { ok: true, remote_id: id ?? undefined };
  }

  const error = await readError(response);
  if (response.status === 401) {
    return { ok: false, code: "bad_credentials", message: "SendGrid rejected the API key." };
  }
  if (response.status === 403) {
    return { ok: false, code: "forbidden", message: "The API key may not send mail.", retryable: false };
  }
  if (response.status === 413) {
    return { ok: false, code: "too_large", message: "The message is larger than SendGrid's 30 MB limit." };
  }
  if (response.status === 429) {
    return { ok: false, code: "rate_limited", message: "SendGrid rate-limited the send.", retryable: true };
  }
  if (response.status >= 500) {
    return { ok: false, code: "server_error", message: `SendGrid failed the send (HTTP ${response.status}).`, retryable: true };
  }
  if (response.status === 400 && error.addressProblem) {
    return {
      ok: false,
      code: "rejected",
      message: error.message,
      retryable: false,
      permanent_recipient_failure: true,
    };
  }
  return {
    ok: false,
    code: "rejected",
    message: error.message,
    retryable: isRetryableStatus(response.status),
  };
}

export const sendgridAdapter: Adapter = {
  kind: "sendgrid",
  label: "SendGrid",
  capabilities,
  settingsSchema,
  validate,
  testConnection,
  checkSender,
  send,
  parseWebhook: parseWebhookRequest,
};

export default sendgridAdapter;
