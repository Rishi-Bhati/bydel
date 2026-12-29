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
  extractEmailAddress,
  extractSenderDomain,
  mapPostmarkEmail,
  mapPostmarkMessageDetails,
  mapPostmarkSendResponse,
  type PostmarkOutboundDetails,
  type PostmarkSendResponse,
} from "./map";
import { parsePostmarkWebhook } from "./webhook";

const POSTMARK_API_BASE = "https://api.postmarkapp.com";
const POSTMARK_BATCH_SIZE = 500;
const POSTMARK_MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
const PAGE_SIZE = 500;

const capabilities: Capabilities = {
  replyTo: true,
  customHeaders: true,
  idempotency: false,
  statusLookup: true,
  webhooks: true,
  bounces: true,
  priority: false,
  queueDepth: false,
  batchSize: POSTMARK_BATCH_SIZE,
  maxMessageBytes: POSTMARK_MAX_MESSAGE_BYTES,
};

const settingsSchema: FieldSpec[] = [
  {
    key: "server_token",
    label: "Server API token",
    type: "password",
    secret: true,
    required: true,
    help: "Postmark Server API token (Server → API Tokens).",
  },
  {
    key: "message_stream",
    label: "Default message stream",
    type: "text",
    required: false,
    default: "outbound",
    placeholder: "outbound",
    help: "Default Postmark Message Stream ID (e.g. 'outbound' for transactional or a broadcast stream for marketing). Overridden by sender route.",
  },
  {
    key: "account_token",
    label: "Account API token",
    type: "password",
    secret: true,
    required: false,
    help: "Postmark Account API token (Account → API Tokens), used by sender checks to query Sender Signatures and Domains.",
  },
  {
    key: "webhook_username",
    label: "Webhook basic auth username",
    type: "text",
    secret: true,
    required: false,
    help: "Basic Auth username embedded in your Postmark webhook URL.",
  },
  {
    key: "webhook_password",
    label: "Webhook basic auth password",
    type: "password",
    secret: true,
    required: false,
    help: "Basic Auth password embedded in your Postmark webhook URL.",
  },
];

function serverHeaders(token: string, json = false): Record<string, string> {
  return {
    Accept: "application/json",
    "X-Postmark-Server-Token": token,
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

function accountHeaders(token: string): Record<string, string> {
  return {
    Accept: "application/json",
    "X-Postmark-Account-Token": token,
  };
}

async function readJson<T>(res: Response): Promise<T | null> {
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function defaultStream(settings: ConnectionSettings): string {
  const s = settings.message_stream;
  return typeof s === "string" && s.trim() ? s.trim() : "outbound";
}

interface PostmarkServerInfo {
  ID?: number;
  Name?: string;
}

interface PostmarkErrorBody {
  ErrorCode?: number;
  Message?: string;
}

interface PostmarkDomain {
  ID: number;
  Name: string;
  DKIMVerified?: boolean;
  SPFVerified?: boolean;
  ReturnPathDomainVerified?: boolean;
}

interface PostmarkDomainsResponse {
  TotalCount?: number;
  Domains?: PostmarkDomain[];
}

interface PostmarkSenderSignature {
  ID: number;
  Domain?: string;
  EmailAddress?: string;
  Confirmed?: boolean;
}

interface PostmarkSendersResponse {
  TotalCount?: number;
  SenderSignatures?: PostmarkSenderSignature[];
}

function validate(settings: ConnectionSettings, secrets: ConnectionSecrets): Problem[] {
  const problems: Problem[] = [];
  const serverToken = secrets.server_token?.trim();
  if (!serverToken) {
    problems.push({
      field: "server_token",
      code: "required",
      message: "Server API token is required.",
    });
  } else if (/\s/.test(serverToken)) {
    problems.push({
      field: "server_token",
      code: "invalid",
      message: "Server API token must not contain whitespace.",
    });
  }

  const stream = settings.message_stream;
  if (typeof stream === "string" && stream.trim() && !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(stream.trim())) {
    problems.push({
      field: "message_stream",
      code: "invalid",
      message: "Message stream ID may only contain letters, numbers, hyphens and underscores.",
    });
  }

  const accountToken = secrets.account_token?.trim();
  if (accountToken && /\s/.test(accountToken)) {
    problems.push({
      field: "account_token",
      code: "invalid",
      message: "Account API token must not contain whitespace.",
    });
  }

  const webhookUser = secrets.webhook_username?.trim();
  const webhookPass = secrets.webhook_password?.trim();
  if (webhookUser && !webhookPass) {
    problems.push({
      field: "webhook_password",
      code: "required",
      message: "Webhook password is required when webhook username is set.",
    });
  }
  if (webhookPass && !webhookUser) {
    problems.push({
      field: "webhook_username",
      code: "required",
      message: "Webhook username is required when webhook password is set.",
    });
  }

  return problems;
}

async function testConnection(conn: Connection): Promise<CheckResult> {
  const token = conn.secrets.server_token?.trim();
  if (!token) {
    return { ok: false, code: "bad_credentials", message: "Missing Postmark server token." };
  }

  const doFetch = fetchFor(conn);
  let res: Response;
  try {
    res = await doFetch(`${POSTMARK_API_BASE}/server`, {
      method: "GET",
      headers: serverHeaders(token),
      redirect: "manual",
    });
  } catch {
    return { ok: false, code: "unreachable", message: "Could not reach Postmark API." };
  }

  if (res.ok) {
    const info = await readJson<PostmarkServerInfo>(res);
    return {
      ok: true,
      code: "ok",
      message: "Connected to Postmark.",
      ...(info?.ID !== undefined ? { details: { server_id: info.ID, name: info.Name } } : {}),
    };
  }

  const body = await readJson<PostmarkErrorBody>(res);
  const message = body?.Message?.trim().slice(0, 200) || `Postmark returned HTTP ${res.status}.`;
  if (res.status === 401 || body?.ErrorCode === 10) {
    return { ok: false, code: "bad_credentials", message };
  }
  return {
    ok: false,
    code: isRetryableStatus(res.status) ? "unreachable" : "error",
    message,
  };
}

async function checkSender(conn: Connection, sender: string): Promise<CheckResult> {
  const email = extractEmailAddress(sender);
  const domain = extractSenderDomain(sender);
  if (!domain) {
    return { ok: false, code: "invalid_sender", message: "Sender address must include a valid domain." };
  }

  const accountToken = conn.secrets.account_token?.trim();
  if (!accountToken) {
    return {
      ok: false,
      code: "missing_account_token",
      message: "Account API token is required to verify Postmark sender signatures and domains.",
    };
  }

  const doFetch = fetchFor(conn);
  let matchedDomain: PostmarkDomain | undefined;

  for (let page = 0; page < 20; page++) {
    const offset = page * PAGE_SIZE;
    let res: Response;
    try {
      res = await doFetch(`${POSTMARK_API_BASE}/domains?count=${PAGE_SIZE}&offset=${offset}`, {
        method: "GET",
        headers: accountHeaders(accountToken),
        redirect: "manual",
      });
    } catch {
      return { ok: false, code: "unreachable", message: "Could not reach Postmark API." };
    }

    if (!res.ok) {
      const err = await readJson<PostmarkErrorBody>(res);
      const message = err?.Message?.trim().slice(0, 200) || `Postmark returned HTTP ${res.status}.`;
      if (res.status === 401 || err?.ErrorCode === 10) {
        return { ok: false, code: "bad_credentials", message };
      }
      return {
        ok: false,
        code: isRetryableStatus(res.status) ? "unreachable" : "error",
        message,
      };
    }

    const data = await readJson<PostmarkDomainsResponse>(res);
    const list = data?.Domains ?? [];
    matchedDomain = list.find((d) => d.Name.toLowerCase() === domain);
    if (matchedDomain) break;
    if (list.length < PAGE_SIZE || (data?.TotalCount !== undefined && offset + list.length >= data.TotalCount)) {
      break;
    }
  }

  if (matchedDomain?.DKIMVerified) {
    return {
      ok: true,
      code: "ok",
      message: `Domain ${domain} is DKIM-verified in Postmark.`,
      details: { domain: matchedDomain.Name, dkimVerified: true },
    };
  }

  let matchedSender: PostmarkSenderSignature | undefined;
  for (let page = 0; page < 20; page++) {
    const offset = page * PAGE_SIZE;
    let res: Response;
    try {
      res = await doFetch(`${POSTMARK_API_BASE}/senders?count=${PAGE_SIZE}&offset=${offset}`, {
        method: "GET",
        headers: accountHeaders(accountToken),
        redirect: "manual",
      });
    } catch {
      return { ok: false, code: "unreachable", message: "Could not reach Postmark API." };
    }

    if (!res.ok) {
      const err = await readJson<PostmarkErrorBody>(res);
      const message = err?.Message?.trim().slice(0, 200) || `Postmark returned HTTP ${res.status}.`;
      if (res.status === 401 || err?.ErrorCode === 10) {
        return { ok: false, code: "bad_credentials", message };
      }
      return {
        ok: false,
        code: isRetryableStatus(res.status) ? "unreachable" : "error",
        message,
      };
    }

    const data = await readJson<PostmarkSendersResponse>(res);
    const list = data?.SenderSignatures ?? [];
    matchedSender = list.find((s) => s.EmailAddress?.toLowerCase() === email);
    if (matchedSender) break;
    if (list.length < PAGE_SIZE || (data?.TotalCount !== undefined && offset + list.length >= data.TotalCount)) {
      break;
    }
  }

  if (matchedSender?.Confirmed) {
    return {
      ok: true,
      code: "ok",
      message: `Sender signature ${email} is confirmed in Postmark.`,
      details: { email: matchedSender.EmailAddress, confirmed: true },
    };
  }

  return {
    ok: false,
    code: "sender_not_verified",
    message: matchedDomain
      ? `Domain ${domain} is not DKIM-verified and sender ${email} is not confirmed in Postmark.`
      : matchedSender
        ? `Sender signature ${email} is not confirmed in Postmark.`
        : `Neither domain ${domain} nor sender signature ${email} is verified in Postmark.`,
  };
}

async function send(conn: Connection, msg: OutgoingMessage): Promise<SendResult> {
  const token = conn.secrets.server_token?.trim();
  if (!token) {
    return { ok: false, code: "bad_credentials", message: "Missing Postmark server token.", retryable: false };
  }

  const doFetch = fetchFor(conn);
  let res: Response;
  try {
    res = await doFetch(`${POSTMARK_API_BASE}/email`, {
      method: "POST",
      headers: serverHeaders(token, true),
      body: JSON.stringify(mapPostmarkEmail(msg, defaultStream(conn.settings))),
      redirect: "manual",
    });
  } catch (err) {
    return { ok: false, code: isNotConnectedError(err) ? NOT_CONNECTED : "unreachable", message: "Network error reaching Postmark.", retryable: true };
  }

  const body = await readJson<PostmarkSendResponse>(res);
  return mapPostmarkSendResponse(res.status, body);
}

async function sendBatch(conn: Connection, msgs: OutgoingMessage[]): Promise<SendResult[]> {
  if (msgs.length === 0) return [];

  const token = conn.secrets.server_token?.trim();
  if (!token) {
    return msgs.map(() => ({
      ok: false,
      code: "bad_credentials",
      message: "Missing Postmark server token.",
      retryable: false,
    }));
  }

  const doFetch = fetchFor(conn);
  const stream = defaultStream(conn.settings);
  const results: SendResult[] = [];

  for (let i = 0; i < msgs.length; i += POSTMARK_BATCH_SIZE) {
    const chunk = msgs.slice(i, i + POSTMARK_BATCH_SIZE);
    let res: Response;
    try {
      res = await doFetch(`${POSTMARK_API_BASE}/email/batch`, {
        method: "POST",
        headers: serverHeaders(token, true),
        body: JSON.stringify(chunk.map((m) => mapPostmarkEmail(m, stream))),
        redirect: "manual",
      });
    } catch (err) {
      const failure: SendResult = {
        ok: false,
        code: isNotConnectedError(err) ? NOT_CONNECTED : "unreachable",
        message: "Network error reaching Postmark.",
        retryable: true,
      };
      for (let j = 0; j < chunk.length; j++) results.push({ ...failure });
      continue;
    }

    if (!res.ok) {
      const errBody = await readJson<PostmarkSendResponse>(res);
      const failure: SendResult = { ...mapPostmarkSendResponse(res.status, errBody), whole_request: true };
      for (let j = 0; j < chunk.length; j++) results.push({ ...failure });
      continue;
    }

    const items = await readJson<PostmarkSendResponse[]>(res);
    if (!Array.isArray(items)) {
      for (let j = 0; j < chunk.length; j++) {
        results.push({
          ok: false,
          code: "invalid_response",
          message: "Postmark batch response was not an array.",
          retryable: true,
        });
      }
      continue;
    }

    for (let j = 0; j < chunk.length; j++) {
      results.push(mapPostmarkSendResponse(res.status, items[j] ?? null));
    }
  }

  return results;
}

async function status(conn: Connection, remoteIds: string[]): Promise<StatusUpdate[]> {
  if (remoteIds.length === 0) return [];

  const token = conn.secrets.server_token?.trim();
  if (!token) {
    throw new Error("Missing Postmark server token.");
  }

  const doFetch = fetchFor(conn);
  const updates: StatusUpdate[] = [];

  for (const id of remoteIds) {
    let res: Response;
    try {
      res = await doFetch(`${POSTMARK_API_BASE}/messages/outbound/${encodeURIComponent(id)}/details`, {
        method: "GET",
        headers: serverHeaders(token),
        redirect: "manual",
      });
    } catch {
      throw new Error("Network error reaching Postmark.");
    }

    if (res.status === 404) continue;
    if (!res.ok) {
      const err = await readJson<PostmarkErrorBody>(res);
      throw new Error(err?.Message?.trim().slice(0, 200) || `Postmark returned HTTP ${res.status}.`);
    }

    const details = await readJson<PostmarkOutboundDetails>(res);
    const update = mapPostmarkMessageDetails(id, details);
    if (update) updates.push(update);
  }

  return updates;
}

export const postmarkAdapter: Adapter = {
  kind: "postmark",
  label: "Postmark",
  capabilities,
  settingsSchema,
  validate,
  testConnection,
  checkSender,
  send,
  sendBatch,
  status,
  parseWebhook: parsePostmarkWebhook,
};

export default postmarkAdapter;
