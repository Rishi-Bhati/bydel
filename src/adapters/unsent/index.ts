import { checkOutboundUrl, fetchFor, isNotConnectedError, isRetryableStatus, withTimeout } from "../net";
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
  isValidUnsentMailbox,
  mapUnsentEmail,
  mapUnsentEmailStatus,
  mapUnsentError,
  UNSENT_NOT_FOUND,
  validateUnsentOutgoing,
  type UnsentEmailRecord,
  type UnsentErrorBody,
} from "./map";
import { parseUnsentWebhook } from "./webhook";

const UNSENT_MAX_MESSAGE_BYTES = 3 * 1024 * 1024; // 3 MiB per sdk/SPEC.md §3
const BINDING_BASE_URL = "https://unsent.internal";
const USER_AGENT = "bydel";
const BINDING_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PRINTABLE_ASCII_NO_SPACE_RE = /^[\x21-\x7e]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const encoder = new TextEncoder();

export interface UnsentFeatures {
  /** U1: reply_to and allowlisted headers (List-Unsubscribe, List-Unsubscribe-Post, List-Id). */
  u1: boolean;
  /** U2: GET /api/senders. */
  u2: boolean;
  /** U3: priority (high/normal/bulk) and queued_by_priority on /api/status. */
  u3: boolean;
  /** U4: signed status webhooks and forwarded provider bounce/complaint events. */
  u4: boolean;
  /** U5: metadata map on emails. */
  u5: boolean;
  /** U6: managed API keys with allowed_from restrictions. */
  u6: boolean;
}

export interface UnsentFeatureReport {
  capabilities: Capabilities;
  features: UnsentFeatures;
  version?: string;
}

const fullCapabilities: Capabilities = {
  replyTo: true,
  customHeaders: true,
  idempotency: true,
  statusLookup: true,
  webhooks: true,
  bounces: true,
  priority: true,
  queueDepth: true,
  batchSize: 1,
  maxMessageBytes: UNSENT_MAX_MESSAGE_BYTES,
};

const settingsSchema: FieldSpec[] = [
  {
    key: "binding_name",
    label: "Service binding name",
    type: "text",
    required: false,
    placeholder: "UNSENT",
    help: "Cloudflare Workers service binding name when Unsent runs on the same account. Leave blank to connect over HTTPS with Base URL.",
  },
  {
    key: "base_url",
    label: "Base URL",
    type: "url",
    required: false,
    placeholder: "https://mail.example.com",
    help: "HTTPS base URL of your Unsent Worker. Required unless using a service binding; also used for 'Open in Unsent' links.",
  },
  {
    key: "allow_http_dev",
    label: "Allow HTTP (local dev only)",
    type: "boolean",
    required: false,
    default: false,
    help: "Allow http:// and loopback addresses for local development. Keep off in production.",
  },
  {
    key: "queue_high_water",
    label: "Queue high-water mark",
    type: "number",
    required: false,
    default: 500,
    placeholder: "500",
    help: "Pause campaign batches while Unsent has more than this many queued emails.",
  },
  {
    key: "api_key",
    label: "API key",
    type: "password",
    secret: true,
    required: true,
    placeholder: "unk_...",
    help: "Unsent API key (managed key unk_... recommended, or root API_KEY).",
  },
  {
    key: "api_secret",
    label: "API secret",
    type: "password",
    secret: true,
    required: false,
    placeholder: "uns_...",
    help: "Unsent API secret for HMAC-SHA256 request signing (required unless Unsent runs in api-key-only mode).",
  },
  {
    key: "webhook_secret",
    label: "Webhook signing secret",
    type: "password",
    secret: true,
    required: false,
    placeholder: "whsec_...",
    help: "Signing secret from your Unsent webhook endpoint (starts with whsec_). Required to verify U4 delivery webhooks.",
  },
];

function isLoopbackUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

function checkUnsentUrl(raw: string, allowHttpDev: boolean): string | null {
  return checkOutboundUrl(raw, {
    allowHttp: allowHttpDev,
    allowPrivate: allowHttpDev && isLoopbackUrl(raw),
  });
}

function normalizeBaseUrl(raw: string): string {
  const url = new URL(raw.trim());
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

function getStringSetting(settings: ConnectionSettings, key: string): string {
  const val = settings[key];
  return typeof val === "string" ? val.trim() : "";
}

function isAllowHttpDev(settings: ConnectionSettings): boolean {
  return settings.allow_http_dev === true;
}

interface ResolvedTransport {
  baseUrl: string;
  doFetch: typeof fetch;
}

function resolveTransport(conn: Connection): { ok: true; transport: ResolvedTransport } | { ok: false; code: string; message: string } {
  if (conn.binding) {
    return {
      ok: true,
      transport: {
        baseUrl: BINDING_BASE_URL,
        doFetch: withTimeout((input, init) => conn.binding!.fetch(input, init)),
      },
    };
  }

  const baseUrlRaw = getStringSetting(conn.settings, "base_url");
  const bindingName = getStringSetting(conn.settings, "binding_name");

  if (!baseUrlRaw) {
    if (bindingName) {
      return {
        ok: false,
        code: "missing_binding",
        message: `Service binding "${bindingName}" is not attached to this Worker.`,
      };
    }
    return {
      ok: false,
      code: "invalid_settings",
      message: "Missing Unsent base URL or service binding.",
    };
  }

  const urlErr = checkUnsentUrl(baseUrlRaw, isAllowHttpDev(conn.settings));
  if (urlErr) {
    return {
      ok: false,
      code: "invalid_url",
      message: urlErr,
    };
  }

  return {
    ok: true,
    transport: {
      baseUrl: normalizeBaseUrl(baseUrlRaw),
      doFetch: fetchFor(conn),
    },
  };
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function randomNonceHex(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/** Sign a `POST /api/send` body according to Unsent sdk/SPEC.md §2. */
async function signSendRequest(apiSecret: string, bodyText: string): Promise<Record<string, string>> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomNonceHex();
  const hashBuf = await crypto.subtle.digest("SHA-256", encoder.encode(bodyText));
  const bodyHash = bytesToHex(new Uint8Array(hashBuf));
  const signingInput = `${timestamp}\n${nonce}\n${bodyHash}`;

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(apiSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
  const signature = bytesToHex(new Uint8Array(sigBuf));

  return {
    "X-Timestamp": timestamp,
    "X-Nonce": nonce,
    "X-Signature": `sha256=${signature}`,
  };
}

function baseHeaders(apiKey?: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Accept: "application/json",
    "User-Agent": USER_AGENT,
    ...(apiKey ? { "X-API-Key": apiKey } : {}),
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

interface UnsentHealthResponse {
  status?: string;
  version?: string;
  features?: Partial<UnsentFeatures>;
  capabilities?: Partial<Capabilities>;
}

interface UnsentSenderProvider {
  id: string | null;
  name: string;
  type: string;
  routing_policy?: string;
  is_default?: boolean;
  priority?: number | null;
  daily_limit?: number;
  daily_sent_today?: number | null;
}

interface UnsentSenderEntry {
  email: string;
  name?: string | null;
  requires_provider_id?: boolean;
  providers?: UnsentSenderProvider[];
}

interface UnsentSendersResponse {
  senders?: UnsentSenderEntry[];
  default_sender?: string | null;
  api_key?: { id?: string; label?: string; restricted?: boolean } | null;
}

interface UnsentStatusResponse {
  queued?: number;
  sending?: number;
  sent?: number;
  failed?: number;
  queued_by_priority?: { high?: number; normal?: number; bulk?: number };
}

interface UnsentSendResponse {
  success?: boolean;
  id?: number | string;
  status?: string;
  idempotency_key?: string;
  idempotent_replay?: boolean;
}

function capabilitiesFromFeatures(features: UnsentFeatures): Capabilities {
  return {
    replyTo: features.u1,
    customHeaders: features.u1,
    idempotency: true,
    statusLookup: true,
    webhooks: features.u4,
    bounces: features.u4,
    priority: features.u3,
    queueDepth: true,
    batchSize: 1,
    maxMessageBytes: UNSENT_MAX_MESSAGE_BYTES,
  };
}

/**
 * Probe an Unsent server for U1–U6 feature support and return its effective Capabilities.
 *
 * Uses `GET /api/health`, `GET /api/senders` (U2/U6), and `GET /api/status` (U3).
 * Servers lacking U1 get `replyTo: false` and `customHeaders: false`, so the delivery core (H3)
 * can refuse `topic` and `important` categories per rule 11.4.2.
 */
export async function detectUnsentFeatures(conn: Connection): Promise<UnsentFeatureReport> {
  const resolved = resolveTransport(conn);
  if (!resolved.ok) {
    throw new Error(resolved.message);
  }
  const apiKey = conn.secrets.api_key?.trim();
  if (!apiKey) {
    throw new Error("Missing Unsent API key.");
  }

  const { baseUrl, doFetch } = resolved.transport;

  let healthBody: UnsentHealthResponse | null = null;
  let healthRes: Response;
  try {
    healthRes = await doFetch(`${baseUrl}/api/health`, {
      method: "GET",
      headers: baseHeaders(),
      redirect: "manual",
    });
  } catch {
    throw new Error("Could not reach Unsent API.");
  }
  if (healthRes.status >= 300 && healthRes.status < 400) {
    throw new Error("Unsent returned an unexpected redirect.");
  }
  if (!healthRes.ok) {
    throw new Error(`Unsent health check failed with HTTP ${healthRes.status}.`);
  }
  healthBody = await readJson<UnsentHealthResponse>(healthRes);

  // Probe U2/U6 via GET /api/senders
  let sendersRes: Response;
  try {
    sendersRes = await doFetch(`${baseUrl}/api/senders`, {
      method: "GET",
      headers: baseHeaders(apiKey),
      redirect: "manual",
    });
  } catch {
    throw new Error("Could not reach Unsent API.");
  }
  if (sendersRes.status >= 300 && sendersRes.status < 400) {
    throw new Error("Unsent returned an unexpected redirect.");
  }
  if (sendersRes.status === 401 || sendersRes.status === 403) {
    const err = await readJson<UnsentErrorBody>(sendersRes);
    throw new Error(err?.error?.trim() || "Unsent rejected the API key.");
  }

  let hasU2 = false;
  let hasU6 = false;
  if (sendersRes.ok) {
    const sendersBody = await readJson<UnsentSendersResponse>(sendersRes);
    hasU2 = Array.isArray(sendersBody?.senders);
    hasU6 = Boolean(sendersBody?.api_key && typeof sendersBody.api_key === "object");
  } else if (sendersRes.status !== 404) {
    const err = await readJson<UnsentErrorBody>(sendersRes);
    throw new Error(err?.error?.trim() || `Unsent returned HTTP ${sendersRes.status} from /api/senders.`);
  }

  // Probe U3 (and verify API key on older servers where /api/senders is 404) via GET /api/status
  let statusRes: Response;
  try {
    statusRes = await doFetch(`${baseUrl}/api/status`, {
      method: "GET",
      headers: baseHeaders(apiKey),
      redirect: "manual",
    });
  } catch {
    throw new Error("Could not reach Unsent API.");
  }
  if (statusRes.status >= 300 && statusRes.status < 400) {
    throw new Error("Unsent returned an unexpected redirect.");
  }
  if (statusRes.status === 401 || statusRes.status === 403) {
    const err = await readJson<UnsentErrorBody>(statusRes);
    throw new Error(err?.error?.trim() || "Unsent rejected the API key.");
  }
  if (!statusRes.ok) {
    const err = await readJson<UnsentErrorBody>(statusRes);
    throw new Error(err?.error?.trim() || `Unsent returned HTTP ${statusRes.status} from /api/status.`);
  }

  const statusBody = await readJson<UnsentStatusResponse>(statusRes);
  const hasU3 = Boolean(
    statusBody?.queued_by_priority && typeof statusBody.queued_by_priority === "object",
  );

  // If the server explicitly advertises features on /api/health (future Unsent versions), honor them.
  const declared = healthBody?.features;
  const hasU1 = typeof declared?.u1 === "boolean" ? declared.u1 : hasU3;
  const hasU5 = typeof declared?.u5 === "boolean" ? declared.u5 : hasU3;
  const hasU4 =
    typeof declared?.u4 === "boolean"
      ? declared.u4
      : (hasU2 || hasU3) && Boolean(conn.secrets.webhook_secret?.trim());

  const features: UnsentFeatures = {
    u1: hasU1,
    u2: typeof declared?.u2 === "boolean" ? declared.u2 : hasU2,
    u3: typeof declared?.u3 === "boolean" ? declared.u3 : hasU3,
    u4: hasU4,
    u5: hasU5,
    u6: typeof declared?.u6 === "boolean" ? declared.u6 : hasU6,
  };

  const capabilities = capabilitiesFromFeatures(features);
  if (healthBody?.capabilities) {
    Object.assign(capabilities, healthBody.capabilities);
  }

  return {
    capabilities,
    features,
    ...(typeof healthBody?.version === "string" && healthBody.version ? { version: healthBody.version } : {}),
  };
}

/**
 * Return the dashboard URL to open an Unsent email from Bydel's Email dashboard ("Open in Unsent", 21.4).
 *
 * Note: Unsent CONTRACT.md v1.1 does not define a per-email deep-link route yet; Unsent's dashboard
 * opens the Logs view at `/#logs`. Returns `null` when no valid `base_url` is configured (e.g. a
 * binding-only connection).
 */
export function unsentMessageUrl(conn: Connection, remoteId: string): string | null {
  const id = remoteId.trim();
  if (!id) return null;
  const baseUrlRaw = getStringSetting(conn.settings, "base_url");
  if (!baseUrlRaw) return null;
  if (checkUnsentUrl(baseUrlRaw, isAllowHttpDev(conn.settings))) return null;
  return `${normalizeBaseUrl(baseUrlRaw)}/#logs`;
}

function validate(settings: ConnectionSettings, secrets: ConnectionSecrets): Problem[] {
  const problems: Problem[] = [];

  const bindingName = getStringSetting(settings, "binding_name");
  const baseUrl = getStringSetting(settings, "base_url");
  const allowHttpDev = isAllowHttpDev(settings);

  if (!bindingName && !baseUrl) {
    problems.push({
      field: "base_url",
      code: "required",
      message: "Provide either a service binding name or a base URL.",
    });
  }

  if (bindingName && !BINDING_NAME_RE.test(bindingName)) {
    problems.push({
      field: "binding_name",
      code: "invalid",
      message: "Service binding name must contain only letters, digits, and underscores, and not start with a digit.",
    });
  }

  if (baseUrl) {
    const urlErr = checkUnsentUrl(baseUrl, allowHttpDev);
    if (urlErr) {
      problems.push({
        field: "base_url",
        code: "invalid",
        message: urlErr,
      });
    }
  }

  const queueHighWater = settings.queue_high_water;
  if (queueHighWater !== undefined && queueHighWater !== "") {
    const num = typeof queueHighWater === "number" ? queueHighWater : Number(queueHighWater);
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0) {
      problems.push({
        field: "queue_high_water",
        code: "invalid",
        message: "Queue high-water mark must be a non-negative integer.",
      });
    }
  }

  const apiKey = secrets.api_key?.trim();
  if (!apiKey) {
    problems.push({
      field: "api_key",
      code: "required",
      message: "API key is required.",
    });
  } else if (!PRINTABLE_ASCII_NO_SPACE_RE.test(apiKey)) {
    problems.push({
      field: "api_key",
      code: "invalid",
      message: "API key must be printable ASCII with no whitespace.",
    });
  }

  const apiSecret = secrets.api_secret?.trim();
  if (apiSecret && CONTROL_CHAR_RE.test(apiSecret)) {
    problems.push({
      field: "api_secret",
      code: "invalid",
      message: "API secret must not contain control characters.",
    });
  }

  const webhookSecret = secrets.webhook_secret?.trim();
  if (webhookSecret && (/\s/.test(webhookSecret) || CONTROL_CHAR_RE.test(webhookSecret))) {
    problems.push({
      field: "webhook_secret",
      code: "invalid",
      message: "Webhook signing secret must not contain whitespace or control characters.",
    });
  }

  return problems;
}

async function testConnection(conn: Connection): Promise<CheckResult> {
  const resolved = resolveTransport(conn);
  if (!resolved.ok) {
    return { ok: false, code: resolved.code, message: resolved.message };
  }

  const apiKey = conn.secrets.api_key?.trim();
  if (!apiKey) {
    return { ok: false, code: "bad_credentials", message: "Missing Unsent API key." };
  }

  const { baseUrl, doFetch } = resolved.transport;

  let healthRes: Response;
  try {
    healthRes = await doFetch(`${baseUrl}/api/health`, {
      method: "GET",
      headers: baseHeaders(),
      redirect: "manual",
    });
  } catch {
    return { ok: false, code: "unreachable", message: "Could not reach Unsent API." };
  }

  if (healthRes.status >= 300 && healthRes.status < 400) {
    return { ok: false, code: "unexpected_redirect", message: "Unsent returned an unexpected redirect." };
  }

  if (!healthRes.ok) {
    return {
      ok: false,
      code: isRetryableStatus(healthRes.status) ? "unreachable" : "error",
      message: healthRes.status === 404 ? UNSENT_NOT_FOUND : `Unsent health check returned HTTP ${healthRes.status}.`,
    };
  }

  const healthBody = await readJson<UnsentHealthResponse>(healthRes);

  // Check API key and U2/U6 via GET /api/senders
  let sendersRes: Response;
  try {
    sendersRes = await doFetch(`${baseUrl}/api/senders`, {
      method: "GET",
      headers: baseHeaders(apiKey),
      redirect: "manual",
    });
  } catch {
    return { ok: false, code: "unreachable", message: "Could not reach Unsent API." };
  }

  if (sendersRes.status >= 300 && sendersRes.status < 400) {
    return { ok: false, code: "unexpected_redirect", message: "Unsent returned an unexpected redirect." };
  }

  if (sendersRes.status === 401 || sendersRes.status === 403) {
    const err = await readJson<UnsentErrorBody>(sendersRes);
    return {
      ok: false,
      code: "bad_credentials",
      message: err?.error?.trim().slice(0, 200) || "Unsent rejected the API key.",
    };
  }

  let hasU2 = false;
  let hasU6 = false;
  if (sendersRes.ok) {
    const sendersBody = await readJson<UnsentSendersResponse>(sendersRes);
    hasU2 = Array.isArray(sendersBody?.senders);
    hasU6 = Boolean(sendersBody?.api_key && typeof sendersBody.api_key === "object");
  } else if (sendersRes.status !== 404) {
    const err = await readJson<UnsentErrorBody>(sendersRes);
    return {
      ok: false,
      code: isRetryableStatus(sendersRes.status) ? "unreachable" : "error",
      message: err?.error?.trim().slice(0, 200) || `Unsent returned HTTP ${sendersRes.status}.`,
    };
  }

  // Check API key (important on older servers where /api/senders is 404) and U3 via GET /api/status
  let statusRes: Response;
  try {
    statusRes = await doFetch(`${baseUrl}/api/status`, {
      method: "GET",
      headers: baseHeaders(apiKey),
      redirect: "manual",
    });
  } catch {
    return { ok: false, code: "unreachable", message: "Could not reach Unsent API." };
  }

  if (statusRes.status >= 300 && statusRes.status < 400) {
    return { ok: false, code: "unexpected_redirect", message: "Unsent returned an unexpected redirect." };
  }

  if (statusRes.status === 401 || statusRes.status === 403) {
    const err = await readJson<UnsentErrorBody>(statusRes);
    return {
      ok: false,
      code: "bad_credentials",
      message: err?.error?.trim().slice(0, 200) || "Unsent rejected the API key.",
    };
  }

  if (!statusRes.ok) {
    const err = await readJson<UnsentErrorBody>(statusRes);
    return {
      ok: false,
      code: isRetryableStatus(statusRes.status) ? "unreachable" : "error",
      message: err?.error?.trim().slice(0, 200) || `Unsent returned HTTP ${statusRes.status}.`,
    };
  }

  const statusBody = await readJson<UnsentStatusResponse>(statusRes);
  const hasU3 = Boolean(
    statusBody?.queued_by_priority && typeof statusBody.queued_by_priority === "object",
  );

  const declared = healthBody?.features;
  const features: UnsentFeatures = {
    u1: typeof declared?.u1 === "boolean" ? declared.u1 : hasU3,
    u2: typeof declared?.u2 === "boolean" ? declared.u2 : hasU2,
    u3: typeof declared?.u3 === "boolean" ? declared.u3 : hasU3,
    u4:
      typeof declared?.u4 === "boolean"
        ? declared.u4
        : (hasU2 || hasU3) && Boolean(conn.secrets.webhook_secret?.trim()),
    u5: typeof declared?.u5 === "boolean" ? declared.u5 : hasU3,
    u6: typeof declared?.u6 === "boolean" ? declared.u6 : hasU6,
  };
  const effectiveCapabilities = capabilitiesFromFeatures(features);
  if (healthBody?.capabilities) {
    Object.assign(effectiveCapabilities, healthBody.capabilities);
  }

  const missing: string[] = [];
  if (!features.u1) missing.push("U1");
  if (!features.u2) missing.push("U2");
  if (!features.u3) missing.push("U3");
  if (!features.u5) missing.push("U5");

  const message =
    missing.length === 0
      ? "Connected to Unsent."
      : `Connected to an older Unsent server (missing ${missing.join(", ")}). Upgrade Unsent for custom headers, reply-to, priority, and sender checks.`;

  return {
    ok: true,
    code: "ok",
    message,
    details: {
      features,
      capabilities: effectiveCapabilities,
      ...(typeof healthBody?.version === "string" && healthBody.version ? { version: healthBody.version } : {}),
    },
  };
}

async function checkSender(conn: Connection, sender: string, opts?: { route?: string | null }): Promise<CheckResult> {
  const addr = extractEmailAddress(sender);
  if (!isValidUnsentMailbox(addr)) {
    return {
      ok: false,
      code: "invalid_sender",
      message: "Sender address must be a valid email address.",
    };
  }

  const resolved = resolveTransport(conn);
  if (!resolved.ok) {
    return { ok: false, code: resolved.code, message: resolved.message };
  }

  const apiKey = conn.secrets.api_key?.trim();
  if (!apiKey) {
    return { ok: false, code: "bad_credentials", message: "Missing Unsent API key." };
  }

  const { baseUrl, doFetch } = resolved.transport;
  let res: Response;
  try {
    res = await doFetch(`${baseUrl}/api/senders`, {
      method: "GET",
      headers: baseHeaders(apiKey),
      redirect: "manual",
    });
  } catch {
    return { ok: false, code: "unreachable", message: "Could not reach Unsent API." };
  }

  if (res.status >= 300 && res.status < 400) {
    return { ok: false, code: "unexpected_redirect", message: "Unsent returned an unexpected redirect." };
  }

  if (res.status === 404) {
    return {
      ok: false,
      code: "sender_check_unsupported",
      message:
        "This Unsent server does not support GET /api/senders (U2). Send a test email to verify this sender address.",
      details: { requiresTestSend: true },
    };
  }

  if (res.status === 401 || res.status === 403) {
    const err = await readJson<UnsentErrorBody>(res);
    return {
      ok: false,
      code: "bad_credentials",
      message: err?.error?.trim().slice(0, 200) || "Unsent rejected the API key.",
    };
  }

  if (!res.ok) {
    const err = await readJson<UnsentErrorBody>(res);
    return {
      ok: false,
      code: isRetryableStatus(res.status) ? "unreachable" : "error",
      message: err?.error?.trim().slice(0, 200) || `Unsent returned HTTP ${res.status}.`,
    };
  }

  const data = await readJson<UnsentSendersResponse>(res);
  const senders = Array.isArray(data?.senders) ? data.senders : [];
  const matched = senders.find((entry) => entry.email?.toLowerCase() === addr);

  if (!matched) {
    return {
      ok: false,
      code: "sender_not_verified",
      message: `Sender ${addr} is not configured or allowed on this Unsent API key.`,
    };
  }

  const requiresProviderId = Boolean(matched.requires_provider_id);
  const route = opts?.route?.trim() || "";
  if (requiresProviderId && !route) {
    return {
      ok: false,
      code: "sender_requires_route",
      message: `Sender ${addr} cannot send without a route (provider_id): all of its providers in Unsent are direct_only.`,
      details: {
        email: matched.email,
        requires_provider_id: true,
        providers: matched.providers ?? [],
      },
    };
  }
  if (requiresProviderId && route && Array.isArray(matched.providers) && matched.providers.length > 0) {
    const matchedProv = matched.providers.find((p) => p.id === route);
    if (!matchedProv) {
      return {
        ok: false,
        code: "sender_route_not_found",
        message: `Sender ${addr} has no active provider with route (provider_id) "${route}" in Unsent.`,
        details: {
          email: matched.email,
          requires_provider_id: true,
          providers: matched.providers,
        },
      };
    }
  }
  return {
    ok: true,
    code: "ok",
    message: requiresProviderId
      ? `Sender ${addr} is active in Unsent via route "${route}".`
      : `Sender ${addr} is active in Unsent.`,
    details: {
      email: matched.email,
      requires_provider_id: requiresProviderId,
      providers: matched.providers ?? [],
    },
  };
}

async function send(conn: Connection, msg: OutgoingMessage): Promise<SendResult> {
  const resolved = resolveTransport(conn);
  if (!resolved.ok) {
    return { ok: false, code: resolved.code, message: resolved.message, retryable: false };
  }

  const apiKey = conn.secrets.api_key?.trim();
  if (!apiKey) {
    return { ok: false, code: "bad_credentials", message: "Missing Unsent API key.", retryable: false };
  }

  const validationErr = validateUnsentOutgoing(msg);
  if (validationErr) {
    return { ok: false, code: "validation_error", message: validationErr, retryable: false };
  }

  const payload = mapUnsentEmail(msg);
  const bodyText = JSON.stringify(payload);

  if (encoder.encode(bodyText).byteLength > UNSENT_MAX_MESSAGE_BYTES) {
    return {
      ok: false,
      code: "payload_too_large",
      message: "Message exceeds Unsent's 3 MiB request size limit.",
      retryable: false,
    };
  }

  const apiSecret = conn.secrets.api_secret?.trim();
  const sigHeaders = apiSecret ? await signSendRequest(apiSecret, bodyText) : {};
  const headers = baseHeaders(apiKey, {
    "Content-Type": "application/json",
    ...sigHeaders,
  });

  const { baseUrl, doFetch } = resolved.transport;
  let res: Response;
  try {
    res = await doFetch(`${baseUrl}/api/send`, {
      method: "POST",
      headers,
      body: bodyText,
      redirect: "manual",
    });
  } catch (err) {
    return {
      ok: false,
      code: isNotConnectedError(err) ? NOT_CONNECTED : "unreachable",
      message: "Network error reaching Unsent.",
      retryable: true,
    };
  }

  if (!res.ok) {
    const errBody = await readJson<UnsentErrorBody>(res);
    return mapUnsentError(res.status, errBody);
  }

  const okBody = await readJson<UnsentSendResponse>(res);
  if (okBody?.id === undefined || okBody?.id === null || okBody.id === "") {
    return {
      ok: false,
      code: "invalid_response",
      message: "Unsent response missing email id.",
      retryable: true,
    };
  }

  return { ok: true, remote_id: String(okBody.id) };
}

async function status(conn: Connection, remoteIds: string[]): Promise<StatusUpdate[]> {
  if (remoteIds.length === 0) return [];

  const resolved = resolveTransport(conn);
  if (!resolved.ok) {
    throw new Error(resolved.message);
  }

  const apiKey = conn.secrets.api_key?.trim();
  if (!apiKey) {
    throw new Error("Missing Unsent API key.");
  }

  const { baseUrl, doFetch } = resolved.transport;
  const updates: StatusUpdate[] = [];

  for (const id of remoteIds) {
    let res: Response;
    try {
      res = await doFetch(`${baseUrl}/api/emails/${encodeURIComponent(id)}`, {
        method: "GET",
        headers: baseHeaders(apiKey),
        redirect: "manual",
      });
    } catch {
      throw new Error("Network error reaching Unsent.");
    }

    if (res.status >= 300 && res.status < 400) {
      throw new Error("Unsent returned an unexpected redirect.");
    }
    if (res.status === 404) continue;
    if (!res.ok) {
      const err = await readJson<UnsentErrorBody>(res);
      throw new Error(err?.error?.trim().slice(0, 200) || `Unsent returned HTTP ${res.status}.`);
    }

    const body = await readJson<{ email?: UnsentEmailRecord }>(res);
    if (!body?.email) continue;

    const mapped = mapUnsentEmailStatus(body.email);
    if (mapped) {
      updates.push({
        remote_id: id,
        state: mapped.state,
        ...(mapped.at ? { at: mapped.at } : {}),
        ...(mapped.detail ? { detail: mapped.detail } : {}),
        ...(mapped.delivery_uncertain ? { delivery_uncertain: true } : {}),
      });
    }
  }

  return updates;
}

async function queueDepth(conn: Connection): Promise<number> {
  const resolved = resolveTransport(conn);
  if (!resolved.ok) {
    throw new Error(resolved.message);
  }

  const apiKey = conn.secrets.api_key?.trim();
  if (!apiKey) {
    throw new Error("Missing Unsent API key.");
  }

  const { baseUrl, doFetch } = resolved.transport;
  let res: Response;
  try {
    res = await doFetch(`${baseUrl}/api/status`, {
      method: "GET",
      headers: baseHeaders(apiKey),
      redirect: "manual",
    });
  } catch {
    throw new Error("Network error reaching Unsent.");
  }

  if (res.status >= 300 && res.status < 400) {
    throw new Error("Unsent returned an unexpected redirect.");
  }
  if (res.status === 404) throw new Error(UNSENT_NOT_FOUND);
  if (!res.ok) {
    const err = await readJson<UnsentErrorBody>(res);
    throw new Error(err?.error?.trim().slice(0, 200) || `Unsent returned HTTP ${res.status}.`);
  }

  const data = await readJson<UnsentStatusResponse>(res);
  if (typeof data?.queued !== "number" || !Number.isFinite(data.queued)) {
    throw new Error("Unsent status response missing numeric queued count.");
  }

  return data.queued;
}

export const unsentAdapter: Adapter = {
  kind: "unsent",
  label: "Unsent (recommended)",
  capabilities: fullCapabilities,
  settingsSchema,
  validate,
  testConnection,
  checkSender,
  send,
  status,
  queueDepth,
  parseWebhook: parseUnsentWebhook,
};

export default unsentAdapter;
