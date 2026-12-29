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
  StatusUpdate,
} from "../types";
import {
  extractSenderDomain,
  mapResendEmail,
  mapResendError,
  mapResendLastEvent,
  type ResendErrorBody,
} from "./map";
import { parseResendWebhook } from "./webhook";

const RESEND_API_BASE = "https://api.resend.com";
const RESEND_BATCH_SIZE = 100;
const RESEND_MAX_MESSAGE_BYTES = 40 * 1024 * 1024;
const USER_AGENT = "bydel";

const capabilities: Capabilities = {
  replyTo: true,
  customHeaders: true,
  idempotency: true,
  statusLookup: true,
  webhooks: true,
  bounces: true,
  priority: false,
  queueDepth: false,
  batchSize: RESEND_BATCH_SIZE,
  maxMessageBytes: RESEND_MAX_MESSAGE_BYTES,
};

const settingsSchema: FieldSpec[] = [
  {
    key: "api_key",
    label: "API key",
    type: "password",
    secret: true,
    required: true,
    placeholder: "re_...",
    help: "Resend API key with sending access (Settings → API Keys).",
  },
  {
    key: "webhook_secret",
    label: "Webhook signing secret",
    type: "password",
    secret: true,
    required: false,
    placeholder: "whsec_...",
    help: "Svix signing secret from your Resend webhook endpoint (starts with whsec_).",
  },
];

function resendHeaders(apiKey: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    "User-Agent": USER_AGENT,
    ...extra,
  };
}

async function readJson<T>(res: Response): Promise<T | null> {
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** The key of a batch request that brings none of its own. Do not change: newsletters under way may rely on it. */
export async function batchKeyFromMessageKeys(keys: string[]): Promise<string> {
  if (keys.length === 1 && keys[0]!.length <= 256) return keys[0]!;
  const joined = keys.join(",");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(joined));
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `batch:${hex}`;
}

interface ResendDomain {
  id: string;
  name: string;
  status: string;
}

interface ResendDomainsResponse {
  data?: ResendDomain[];
  has_more?: boolean;
}

interface ResendEmailGetResponse {
  id?: string;
  last_event?: string;
  created_at?: string;
}

function validate(_settings: ConnectionSettings, secrets: ConnectionSecrets): Problem[] {
  const problems: Problem[] = [];
  const apiKey = secrets.api_key?.trim();
  if (!apiKey) {
    problems.push({
      field: "api_key",
      code: "required",
      message: "API key is required.",
    });
  } else if (/\s/.test(apiKey)) {
    problems.push({
      field: "api_key",
      code: "invalid",
      message: "API key must not contain whitespace.",
    });
  }

  const webhookSecret = secrets.webhook_secret?.trim();
  if (webhookSecret) {
    const raw = webhookSecret.startsWith("whsec_") ? webhookSecret.slice("whsec_".length) : webhookSecret;
    let validBase64 = raw.length > 0 && !/\s/.test(raw);
    if (validBase64) {
      try {
        atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
      } catch {
        validBase64 = false;
      }
    }
    if (!validBase64) {
      problems.push({
        field: "webhook_secret",
        code: "invalid",
        message: "Webhook signing secret must be a valid base64 whsec_ secret.",
      });
    }
  }
  return problems;
}

async function testConnection(conn: Connection): Promise<CheckResult> {
  const apiKey = conn.secrets.api_key?.trim();
  if (!apiKey) {
    return { ok: false, code: "bad_credentials", message: "Missing Resend API key." };
  }

  const doFetch = fetchFor(conn);
  let res: Response;
  try {
    res = await doFetch(`${RESEND_API_BASE}/domains?limit=1`, {
      method: "GET",
      headers: resendHeaders(apiKey),
      redirect: "manual",
    });
  } catch {
    return { ok: false, code: "unreachable", message: "Could not reach Resend API." };
  }

  if (res.ok) {
    return { ok: true, code: "ok", message: "Connected to Resend." };
  }

  const body = await readJson<ResendErrorBody>(res);
  const message = body?.message?.trim().slice(0, 200) || `Resend returned HTTP ${res.status}.`;
  if (res.status === 401 || res.status === 403) {
    return { ok: false, code: "bad_credentials", message };
  }
  return {
    ok: false,
    code: isRetryableStatus(res.status) ? "unreachable" : "error",
    message,
  };
}

async function checkSender(conn: Connection, sender: string): Promise<CheckResult> {
  const domain = extractSenderDomain(sender);
  if (!domain) {
    return { ok: false, code: "invalid_sender", message: "Sender address must include a valid domain." };
  }

  const apiKey = conn.secrets.api_key?.trim();
  if (!apiKey) {
    return { ok: false, code: "bad_credentials", message: "Missing Resend API key." };
  }

  const doFetch = fetchFor(conn);
  let after: string | undefined;
  let matched: ResendDomain | undefined;

  for (let page = 0; page < 20; page++) {
    const url = after
      ? `${RESEND_API_BASE}/domains?limit=100&after=${encodeURIComponent(after)}`
      : `${RESEND_API_BASE}/domains?limit=100`;

    let res: Response;
    try {
      res = await doFetch(url, {
        method: "GET",
        headers: resendHeaders(apiKey),
        redirect: "manual",
      });
    } catch {
      return { ok: false, code: "unreachable", message: "Could not reach Resend API." };
    }

    if (!res.ok) {
      const body = await readJson<ResendErrorBody>(res);
      const message = body?.message?.trim().slice(0, 200) || `Resend returned HTTP ${res.status}.`;
      if (res.status === 401 || res.status === 403) {
        return { ok: false, code: "bad_credentials", message };
      }
      return {
        ok: false,
        code: isRetryableStatus(res.status) ? "unreachable" : "error",
        message,
      };
    }

    const data = await readJson<ResendDomainsResponse>(res);
    const list = data?.data ?? [];
    matched = list.find((d) => d.name.toLowerCase() === domain);
    if (matched) break;
    if (!data?.has_more || list.length === 0) break;
    after = list[list.length - 1]!.id;
  }

  if (!matched) {
    return {
      ok: false,
      code: "sender_not_verified",
      message: `Domain ${domain} was not found in Resend.`,
    };
  }

  if (matched.status !== "verified") {
    return {
      ok: false,
      code: "sender_not_verified",
      message: `Domain ${domain} is not verified (status: ${matched.status}).`,
      details: { domain: matched.name, status: matched.status },
    };
  }

  return {
    ok: true,
    code: "ok",
    message: `Domain ${domain} is verified in Resend.`,
    details: { domain: matched.name, status: matched.status },
  };
}

async function send(conn: Connection, msg: OutgoingMessage): Promise<SendResult> {
  const apiKey = conn.secrets.api_key?.trim();
  if (!apiKey) {
    return { ok: false, code: "bad_credentials", message: "Missing Resend API key.", retryable: false };
  }

  const doFetch = fetchFor(conn);
  const headers = resendHeaders(apiKey, {
    "Content-Type": "application/json",
    ...(msg.idempotency_key ? { "Idempotency-Key": msg.idempotency_key.slice(0, 256) } : {}),
  });

  let res: Response;
  try {
    res = await doFetch(`${RESEND_API_BASE}/emails`, {
      method: "POST",
      headers,
      body: JSON.stringify(mapResendEmail(msg)),
      redirect: "manual",
    });
  } catch (err) {
    return { ok: false, code: isNotConnectedError(err) ? NOT_CONNECTED : "unreachable", message: "Network error reaching Resend.", retryable: true };
  }

  if (!res.ok) {
    const errBody = await readJson<ResendErrorBody>(res);
    return mapResendError(res.status, errBody);
  }

  const okBody = await readJson<{ id?: string }>(res);
  if (!okBody?.id) {
    return {
      ok: false,
      code: "invalid_response",
      message: "Resend response missing email id.",
      retryable: true,
    };
  }

  return { ok: true, remote_id: okBody.id };
}

async function sendBatch(
  conn: Connection,
  msgs: OutgoingMessage[],
  opts: { idempotencyKey?: string } = {},
): Promise<SendResult[]> {
  if (msgs.length === 0) return [];

  const apiKey = conn.secrets.api_key?.trim();
  if (!apiKey) {
    return msgs.map(() => ({
      ok: false,
      code: "bad_credentials",
      message: "Missing Resend API key.",
      retryable: false,
    }));
  }

  const doFetch = fetchFor(conn);
  const results: SendResult[] = [];

  for (let i = 0; i < msgs.length; i += RESEND_BATCH_SIZE) {
    const chunk = msgs.slice(i, i + RESEND_BATCH_SIZE);
    const given = opts.idempotencyKey;
    const idempotencyKey = given
      ? (msgs.length <= RESEND_BATCH_SIZE ? given : `${given}:${i}`).slice(-256)
      : chunk.length
        ? await batchKeyFromMessageKeys(chunk.map((m) => m.idempotency_key))
        : undefined;
    const headers = resendHeaders(apiKey, {
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    });

    let res: Response;
    try {
      res = await doFetch(`${RESEND_API_BASE}/emails/batch`, {
        method: "POST",
        headers,
        body: JSON.stringify(chunk.map(mapResendEmail)),
        redirect: "manual",
      });
    } catch (err) {
      const failure: SendResult = {
        ok: false,
        code: isNotConnectedError(err) ? NOT_CONNECTED : "unreachable",
        message: "Network error reaching Resend.",
        retryable: true,
      };
      for (let j = 0; j < chunk.length; j++) results.push({ ...failure });
      continue;
    }

    if (!res.ok) {
      const errBody = await readJson<ResendErrorBody>(res);
      const failure: SendResult = { ...mapResendError(res.status, errBody), whole_request: true };
      for (let j = 0; j < chunk.length; j++) results.push({ ...failure });
      continue;
    }

    const okBody = await readJson<{ data?: Array<{ id?: string }> }>(res);
    const items = okBody?.data ?? [];
    for (let j = 0; j < chunk.length; j++) {
      const id = items[j]?.id;
      if (id) {
        results.push({ ok: true, remote_id: id });
      } else {
        results.push({
          ok: false,
          code: "invalid_response",
          message: "Resend batch response missing email id.",
          retryable: true,
        });
      }
    }
  }

  return results;
}

async function status(conn: Connection, remoteIds: string[]): Promise<StatusUpdate[]> {
  if (remoteIds.length === 0) return [];

  const apiKey = conn.secrets.api_key?.trim();
  if (!apiKey) {
    throw new Error("Missing Resend API key.");
  }

  const doFetch = fetchFor(conn);
  const updates: StatusUpdate[] = [];

  for (const id of remoteIds) {
    let res: Response;
    try {
      res = await doFetch(`${RESEND_API_BASE}/emails/${encodeURIComponent(id)}`, {
        method: "GET",
        headers: resendHeaders(apiKey),
        redirect: "manual",
      });
    } catch {
      throw new Error("Network error reaching Resend.");
    }

    if (res.status === 404) continue;
    if (!res.ok) {
      const err = await readJson<ResendErrorBody>(res);
      throw new Error(err?.message?.trim().slice(0, 200) || `Resend returned HTTP ${res.status}.`);
    }

    const data = await readJson<ResendEmailGetResponse>(res);
    const state = mapResendLastEvent(data?.last_event);
    if (state) {
      updates.push({
        remote_id: id,
        state,
        ...(data?.created_at ? { at: data.created_at } : {}),
        ...(data?.last_event ? { detail: data.last_event } : {}),
      });
    }
  }

  return updates;
}

export const resendAdapter: Adapter = {
  kind: "resend",
  label: "Resend",
  capabilities,
  settingsSchema,
  validate,
  testConnection,
  checkSender,
  send,
  sendBatch,
  status,
  parseWebhook: parseResendWebhook,
};

export default resendAdapter;
