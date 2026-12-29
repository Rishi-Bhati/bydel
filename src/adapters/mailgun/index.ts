// Mailgun adapter (design 7.1, 7.2). Sends through the v3 messages API; status
// comes from the events API and delivery events from signed webhooks.
// Docs: https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/messages/post-v3--domain-name--messages
//        https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/events/get-v3-domain_name-events
//        https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/domains/get-v4-domains--name-
//        https://documentation.mailgun.com/docs/mailgun/user-manual/webhooks/securing-webhooks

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
  MessageState,
  OutgoingMessage,
  Problem,
  SendResult,
  StatusUpdate,
} from "../types";
import { mapMessage } from "./map";
import { parseWebhookRequest } from "./webhook";

const REGIONS: Record<string, string> = {
  us: "https://api.mailgun.net",
  eu: "https://api.eu.mailgun.net",
};
const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;
const DOMAIN_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

const capabilities: Capabilities = {
  replyTo: true,
  customHeaders: true,
  idempotency: false,
  statusLookup: true,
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
    help: "A Mailgun private API key. The adapter sends as the user name `api`.",
  },
  {
    key: "domain",
    label: "Sending domain",
    type: "text",
    required: true,
    placeholder: "mg.example.com",
    help: "The domain or sandbox domain the mail is sent from. The domain must be on the same region as the API key.",
  },
  {
    key: "region",
    label: "Region",
    type: "select",
    options: [
      { value: "us", label: "US (api.mailgun.net)" },
      { value: "eu", label: "EU (api.eu.mailgun.net)" },
    ],
    default: "us",
    help: "Mailgun stores messages in the region the sending domain was created in.",
  },
  {
    key: "webhook_signing_key",
    label: "Webhook signing key",
    type: "password",
    secret: true,
    required: false,
    help: "The HTTP webhook signing key from Settings > API Security, not the API key. Required only for delivery events.",
  },
];

function readString(value: string | number | boolean | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function apiKey(conn: Connection): string {
  return readString(conn.secrets.api_key);
}

function domain(conn: Connection): string {
  return readString(conn.settings.domain).toLowerCase();
}

function region(conn: Connection): string {
  const value = readString(conn.settings.region).toLowerCase();
  return Object.hasOwn(REGIONS, value) ? value : "us";
}

function baseUrl(conn: Connection): string {
  return REGIONS[region(conn)]!;
}

function validate(settings: ConnectionSettings, secrets: ConnectionSecrets): Problem[] {
  const problems: Problem[] = [];
  if (!readString(secrets.api_key)) {
    problems.push({ field: "api_key", code: "required", message: "A Mailgun API key is required." });
  }
  if (!readString(settings.domain)) {
    problems.push({ field: "domain", code: "required", message: "A sending domain is required." });
  } else if (!DOMAIN_PATTERN.test(readString(settings.domain))) {
    problems.push({
      field: "domain",
      code: "invalid_domain",
      message: "Enter a domain only, like mg.example.com (no scheme or path).",
    });
  }
  const regionValue = readString(settings.region);
  if (regionValue && !Object.hasOwn(REGIONS, regionValue.toLowerCase())) {
    problems.push({ field: "region", code: "invalid_region", message: "Choose the US or EU region." });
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
  headers.set("authorization", `Basic ${btoa(`api:${apiKey(conn)}`)}`);
  headers.set("accept", "application/json");
  try {
    const response = await fetchFor(conn)(`${baseUrl(conn)}${path}`, { ...init, headers, redirect: "manual" });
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
  if (result.network) return { ok: false, code: "unreachable", message: "Could not reach Mailgun." };
  if (result.status === 401) return { ok: false, code: "bad_credentials", message: "Mailgun rejected the API key." };
  if (result.status === 403) {
    return { ok: false, code: "missing_scope", message: "This API key may not read the sending domain." };
  }
  if (result.status === 404) return { ok: false, code: "domain_not_found", message: "Mailgun does not know this domain." };
  if (isRetryableStatus(result.status)) {
    return { ok: false, code: "service_error", message: `Mailgun is unavailable (HTTP ${result.status}).` };
  }
  return { ok: false, code: "http_error", message: `${fallback} (HTTP ${result.status}).` };
}

interface DomainResponse {
  domain?: { name?: string; state?: string; type?: string };
  sending_dns_records?: { valid?: string }[] | null;
}

async function loadDomain(conn: Connection): Promise<ApiResult> {
  return request(conn, `/v4/domains/${encodeURIComponent(domain(conn))}`);
}

function domainProblem(result: ApiResult): CheckResult {
  const payload = result.data as DomainResponse | undefined;
  const state = payload?.domain?.state;
  if (state && state !== "active") {
    return {
      ok: false,
      code: "domain_not_active",
      message: `The Mailgun domain is ${state}, not active.`,
      details: { state },
    };
  }
  return { ok: true, code: "ok", message: "Mailgun accepted the API key and domain." };
}

async function testConnection(conn: Connection): Promise<CheckResult> {
  if (!apiKey(conn) || !domain(conn)) {
    return { ok: false, code: "bad_credentials", message: "Missing Mailgun API key or sending domain." };
  }
  const result = await loadDomain(conn);
  if (!result.ok) return apiError(result, "Mailgun refused the domain request");
  return domainProblem(result);
}

async function checkSender(conn: Connection, sender: string): Promise<CheckResult> {
  if (!apiKey(conn) || !domain(conn)) {
    return { ok: false, code: "bad_credentials", message: "Missing Mailgun API key or sending domain." };
  }
  const email = sender.trim().toLowerCase();
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) {
    return { ok: false, code: "invalid_sender", message: "The from address is not a valid email address." };
  }
  const senderDomain = email.slice(at + 1).replace(/^<|>$/g, "");
  if (senderDomain !== domain(conn)) {
    return {
      ok: false,
      code: "sender_not_verified",
      message: "The from address is not on the configured Mailgun sending domain.",
      details: { email, domain: domain(conn) },
    };
  }

  const result = await loadDomain(conn);
  if (!result.ok) return apiError(result, "Mailgun refused the domain request");
  const payload = result.data as DomainResponse | undefined;
  const state = payload?.domain?.state;
  if (state && state !== "active") {
    return {
      ok: false,
      code: "domain_not_active",
      message: `The Mailgun domain is ${state}, not active.`,
      details: { state },
    };
  }
  // A sandbox domain has no sending DNS records to verify; Mailgun only sends to
  // authorised recipients there, and the account check above already passed.
  const sandbox = payload?.domain?.type === "sandbox";
  const records = payload?.sending_dns_records ?? [];
  const verified = sandbox || (records.length > 0 && records.every((record) => record.valid === "valid"));
  if (!verified) {
    return {
      ok: false,
      code: "domain_not_verified",
      message: "The Mailgun domain is active but its sending DNS records are not all verified.",
      details: { domain: domain(conn) },
    };
  }
  return {
    ok: true,
    code: "ok",
    message: "The from address is on a verified Mailgun sending domain.",
    details: { email, domain: domain(conn) },
  };
}

function normalizeMessageId(id: string): string {
  return id.trim().replace(/^<|>$/g, "");
}

function addressProblem(text: string): boolean {
  // Only the recipient parameter may suppress an address; `'from' parameter is
  // not a valid address` is a sender problem.
  if (/["'](from|reply-to|h:reply-to)["']/i.test(text)) return false;
  return (
    /["']?(to|recipient)["']?\b[^.]{0,40}not a valid address/i.test(text) ||
    /not a valid address[^.]{0,40}\b(to|recipient)\b/i.test(text)
  );
}

async function send(conn: Connection, msg: OutgoingMessage): Promise<SendResult> {
  if (!apiKey(conn) || !domain(conn)) {
    return { ok: false, code: "bad_credentials", message: "Missing Mailgun API key or sending domain." };
  }

  let response: Response;
  try {
    response = await fetchFor(conn)(`${baseUrl(conn)}/v3/${encodeURIComponent(domain(conn))}/messages`, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`api:${apiKey(conn)}`)}` },
      body: mapMessage(msg),
      redirect: "manual",
    });
  } catch (err) {
    return { ok: false, code: isNotConnectedError(err) ? NOT_CONNECTED : "unreachable", message: "Could not reach Mailgun.", retryable: true };
  }

  const text = await response.text().catch(() => "");
  if (response.ok) {
    let id: string | undefined;
    try {
      const parsed = JSON.parse(text) as { id?: unknown };
      if (typeof parsed.id === "string") id = normalizeMessageId(parsed.id);
    } catch {
      id = undefined;
    }
    if (!id) {
      return {
        ok: false,
        code: "invalid_response",
        message: "Mailgun accepted the request without a message id.",
        retryable: true,
      };
    }
    return { ok: true, remote_id: id };
  }

  let message = `HTTP ${response.status}`;
  try {
    const parsed = JSON.parse(text) as { message?: unknown };
    if (typeof parsed.message === "string") message = parsed.message;
  } catch {
    // Keep the status fallback.
  }
  message = message.slice(0, 300);

  if (response.status === 401) return { ok: false, code: "bad_credentials", message: "Mailgun rejected the API key." };
  if (response.status === 403) return { ok: false, code: "forbidden", message: "This API key may not send mail." };
  if (response.status === 404) {
    return { ok: false, code: "domain_not_found", message: "Mailgun does not know this sending domain." };
  }
  if (response.status === 413) {
    return { ok: false, code: "too_large", message: "The message is larger than Mailgun's 25 MB limit." };
  }
  if (response.status === 429) {
    return { ok: false, code: "rate_limited", message: "Mailgun rate-limited the send.", retryable: true };
  }
  if (response.status >= 500) {
    return { ok: false, code: "server_error", message: `Mailgun failed the send (HTTP ${response.status}).`, retryable: true };
  }
  if (response.status === 400 && addressProblem(`${message} ${text}`)) {
    return {
      ok: false,
      code: "rejected",
      message,
      retryable: false,
      permanent_recipient_failure: true,
    };
  }
  return { ok: false, code: "rejected", message, retryable: isRetryableStatus(response.status) };
}

interface MailgunEventItem {
  event?: string;
  id?: string;
  timestamp?: number;
  severity?: string;
  reason?: string;
  "delivery-status"?: { message?: string };
}

function isoTime(value: unknown): string {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number <= 0) return new Date(0).toISOString();
  const seconds = number > 1e14 ? number / 1e9 : number > 1e11 ? number / 1e3 : number;
  return new Date(seconds * 1000).toISOString();
}

function stateFor(event: MailgunEventItem): MessageState | undefined {
  switch (event.event) {
    case "accepted":
      return "sent";
    case "delivered":
      return "delivered";
    case "failed":
      return event.severity === "temporary" ? "deferred" : "bounced";
    case "complained":
    case "unsubscribed":
      return "complained";
    case "rejected":
      return "failed";
    default:
      return undefined;
  }
}

async function status(conn: Connection, remoteIds: string[]): Promise<StatusUpdate[]> {
  if (!apiKey(conn) || !domain(conn)) return [];
  const ids = [...new Set(remoteIds.map(normalizeMessageId).filter(Boolean))];
  const updates = await Promise.all(
    ids.map(async (id): Promise<StatusUpdate | null> => {
      const query = new URLSearchParams({
        "message-id": id,
        limit: "300",
        ascending: "yes",
        begin: String(Math.floor(Date.now() / 1000) - 3 * 24 * 60 * 60),
      });
      const result = await request(conn, `/v3/${encodeURIComponent(domain(conn))}/events?${query.toString()}`);
      if (!result.ok) return null;
      const items = (result.data as { items?: unknown } | undefined)?.items;
      if (!Array.isArray(items)) return null;

      let latest: StatusUpdate | undefined;
      for (const raw of items as MailgunEventItem[]) {
        const state = stateFor(raw);
        if (!state) continue;
        const at = isoTime(raw.timestamp);
        if (!latest || at >= (latest.at ?? "")) {
          latest = {
            remote_id: id,
            state,
            at,
            detail: (raw["delivery-status"]?.message ?? raw.reason ?? raw.event ?? "").slice(0, 300) || undefined,
          };
        }
      }
      return latest ?? null;
    }),
  );
  return updates.filter((update): update is StatusUpdate => update !== null);
}

export const mailgunAdapter: Adapter = {
  kind: "mailgun",
  label: "Mailgun",
  capabilities,
  settingsSchema,
  validate,
  testConnection,
  checkSender,
  send,
  status,
  parseWebhook: parseWebhookRequest,
};

export default mailgunAdapter;
