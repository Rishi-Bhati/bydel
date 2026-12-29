// Amazon SES adapter (design 7.2). SES v2 API over fetch, signed with SigV4. Events arrive through SNS.
// Docs checked 2026-12-14: see README.md.
import { checkOutboundUrl, fetchFor, isNotConnectedError } from "../net";
import {
  NOT_CONNECTED,
  type Adapter,
  Capabilities,
  CheckResult,
  Connection,
  ConnectionSecrets,
  ConnectionSettings,
  DeliveryEvent,
  FieldSpec,
  OutgoingMessage,
  Problem,
  SendResult,
} from "../types";
import { buildSendBody, classifyFailure, failureToSendResult, MappingError, parseAddress, parseSesError } from "./map";
import type { SesError } from "./map";
import { signRequest } from "./sigv4";
import { parseWebhookFor } from "./webhook";

const SERVICE = "ses";
const REGION = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
const ACCESS_KEY_ID = /^[A-Z0-9]{16,128}$/;
const CONFIG_SET = /^[A-Za-z0-9_-]{1,64}$/;
const TOPIC_ARN = /^arn:aws(-[a-z]+)*:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,256}$/;

const capabilities: Capabilities = {
  replyTo: true,
  customHeaders: true,
  idempotency: false,
  statusLookup: false,
  webhooks: true,
  bounces: true,
  priority: false,
  queueDepth: false,
  batchSize: 1,
  // SES v2 allows 40 MB per message after base64. Bydel sends no attachments, so this is a generous ceiling.
  maxMessageBytes: 40 * 1024 * 1024,
};

const settingsSchema: FieldSpec[] = [
  {
    key: "region",
    label: "AWS region",
    type: "text",
    required: true,
    placeholder: "eu-west-1",
    help: "The region where your SES identities are verified.",
  },
  {
    key: "access_key_id",
    label: "Access key id",
    type: "text",
    required: true,
    placeholder: "AKIA...",
    help: "An IAM user's access key with permission to send through SES (see the adapter README for the policy).",
  },
  {
    key: "secret_access_key",
    label: "Secret access key",
    type: "password",
    secret: true,
    required: true,
  },
  {
    key: "configuration_set",
    label: "Configuration set",
    type: "text",
    help: "Needed for delivery events: attach an SNS event destination to it.",
  },
  {
    key: "sns_topic_arn",
    label: "SNS topic ARN",
    type: "text",
    placeholder: "arn:aws:sns:eu-west-1:123456789012:bydel-ses-events",
    help: "Required to accept SES delivery webhooks. Events from any other SNS topic are rejected.",
  },
];

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function validate(settings: ConnectionSettings, secrets: ConnectionSecrets): Problem[] {
  const problems: Problem[] = [];
  const region = str(settings["region"]);
  if (!region) problems.push({ field: "region", code: "required", message: "Enter the AWS region." });
  else if (!REGION.test(region)) problems.push({ field: "region", code: "invalid", message: "That does not look like an AWS region (for example eu-west-1)." });

  const keyId = str(settings["access_key_id"]);
  if (!keyId) problems.push({ field: "access_key_id", code: "required", message: "Enter the access key id." });
  else if (!ACCESS_KEY_ID.test(keyId)) problems.push({ field: "access_key_id", code: "invalid", message: "An access key id is 16 to 128 capital letters and digits." });

  const secret = str(secrets["secret_access_key"]);
  if (!secret) problems.push({ field: "secret_access_key", code: "required", message: "Enter the secret access key." });
  else if (secret.length < 20 || /\s/.test(secret)) problems.push({ field: "secret_access_key", code: "invalid", message: "That does not look like a secret access key." });

  const set = str(settings["configuration_set"]);
  if (set && !CONFIG_SET.test(set)) problems.push({ field: "configuration_set", code: "invalid", message: "Letters, digits, dashes and underscores only (up to 64)." });

  const topic = str(settings["sns_topic_arn"]);
  if (topic && !TOPIC_ARN.test(topic)) problems.push({ field: "sns_topic_arn", code: "invalid", message: "That does not look like an SNS topic ARN." });
  return problems;
}

/** The regional API host. China regions use a different domain. */
export function sesEndpoint(region: string): string {
  return `https://email.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}`;
}

interface Reply {
  status: number;
  headers: Headers;
  text: string;
}

function creds(conn: Connection): { region: string; accessKeyId: string; secretAccessKey: string } | null {
  const region = str(conn.settings["region"]);
  const accessKeyId = str(conn.settings["access_key_id"]);
  const secretAccessKey = str(conn.secrets["secret_access_key"]);
  if (!REGION.test(region) || !accessKeyId || !secretAccessKey) return null;
  return { region, accessKeyId, secretAccessKey };
}

/** One signed call to the SES v2 API. Network failures come back as `unreachable`, never thrown. */
async function call(conn: Connection, method: "GET" | "POST", path: string, body?: string): Promise<{ reply?: Reply; fail?: SendResult }> {
  const c = creds(conn);
  if (!c) return { fail: { ok: false, code: "bad_settings", message: "Region, access key id or secret access key is missing or invalid.", retryable: false } };
  const url = sesEndpoint(c.region) + path;
  const unsafe = checkOutboundUrl(url);
  if (unsafe) return { fail: { ok: false, code: "bad_settings", message: unsafe, retryable: false } };

  const signed = await signRequest({
    method,
    url,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body,
    region: c.region,
    service: SERVICE,
    credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey },
  });
  try {
    const res = await fetchFor(conn)(url, { method, headers: signed.headers, body, redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      return {
        fail: {
          ok: false,
          code: "redirect_refused",
          message: `Amazon SES returned an unexpected redirect (HTTP ${res.status}).`,
          retryable: false,
        },
      };
    }
    return { reply: { status: res.status, headers: res.headers, text: await res.text() } };
  } catch (err) {
    return { fail: { ok: false, code: isNotConnectedError(err) ? NOT_CONNECTED : "unreachable", message: "Could not reach Amazon SES.", retryable: true } };
  }
}

function errorOf(reply: Reply): SesError {
  return parseSesError(reply.headers, reply.text);
}

function failureCheck(reply: Reply, what: string): CheckResult {
  const err = errorOf(reply);
  const c = classifyFailure(reply.status, err);
  const hint =
    c.code === "bad_credentials"
      ? "AWS rejected the access key or secret."
      : c.code === "access_denied"
        ? `The key is valid but is not allowed to ${what}.`
        : err.message || err.type || `HTTP ${reply.status}`;
  return { ok: false, code: c.code, message: hint, details: { status: reply.status, type: err.type || undefined } };
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function testConnection(conn: Connection): Promise<CheckResult> {
  const { reply, fail } = await call(conn, "GET", "/v2/email/account");
  if (!reply) return { ok: false, code: fail!.code ?? "unreachable", message: fail!.message ?? "Could not reach Amazon SES." };
  if (reply.status !== 200) return failureCheck(reply, "read the SES account (ses:GetAccount)");
  const acct = parseJson(reply.text) ?? {};
  const quota = (acct["SendQuota"] ?? {}) as Record<string, unknown>;
  const details = {
    sendingEnabled: acct["SendingEnabled"] === true,
    productionAccess: acct["ProductionAccessEnabled"] === true,
    enforcementStatus: acct["EnforcementStatus"],
    max24HourSend: quota["Max24HourSend"],
    maxSendRate: quota["MaxSendRate"],
    sentLast24Hours: quota["SentLast24Hours"],
  };
  if (acct["SendingEnabled"] !== true) {
    return { ok: false, code: "sending_disabled", message: "Sending is disabled for this AWS account in this region.", details };
  }
  const sandbox = acct["ProductionAccessEnabled"] !== true;
  return {
    ok: true,
    code: "ok",
    message: sandbox
      ? "Connected. The account is in the SES sandbox: it can only send to verified addresses until you request production access."
      : "Connected. Sending is enabled.",
    details,
  };
}

interface IdentityLookup {
  found: boolean;
  verified: boolean;
  status?: string;
  type?: string;
  fail?: CheckResult;
}

async function lookupIdentity(conn: Connection, identity: string): Promise<IdentityLookup> {
  const { reply, fail } = await call(conn, "GET", `/v2/email/identities/${encodeURIComponent(identity)}`);
  if (!reply) return { found: false, verified: false, fail: { ok: false, code: fail!.code ?? "unreachable", message: fail!.message ?? "Could not reach Amazon SES." } };
  if (reply.status === 404) return { found: false, verified: false };
  if (reply.status !== 200) return { found: false, verified: false, fail: failureCheck(reply, "read identities (ses:GetEmailIdentity)") };
  const body = parseJson(reply.text) ?? {};
  return {
    found: true,
    verified: body["VerifiedForSendingStatus"] === true,
    status: typeof body["VerificationStatus"] === "string" ? body["VerificationStatus"] : undefined,
    type: typeof body["IdentityType"] === "string" ? body["IdentityType"] : undefined,
  };
}

async function checkSender(conn: Connection, sender: string): Promise<CheckResult> {
  const { address } = parseAddress(sender);
  const at = address.lastIndexOf("@");
  if (at < 1 || at === address.length - 1) {
    return { ok: false, code: "invalid_sender", message: "That is not an email address." };
  }
  const domain = address.slice(at + 1).toLowerCase();
  const normalised = `${address.slice(0, at)}@${domain}`;

  const byAddress = await lookupIdentity(conn, normalised);
  if (byAddress.fail) return byAddress.fail;
  if (byAddress.verified) {
    return { ok: true, code: "ok", message: `${normalised} is verified in SES.`, details: { identity: normalised, identityType: byAddress.type ?? "EMAIL_ADDRESS" } };
  }
  const byDomain = await lookupIdentity(conn, domain);
  if (byDomain.fail) return byDomain.fail;
  if (byDomain.verified) {
    return { ok: true, code: "ok", message: `The domain ${domain} is verified in SES.`, details: { identity: domain, identityType: byDomain.type ?? "DOMAIN" } };
  }
  const pending = byAddress.found ? byAddress.status : byDomain.found ? byDomain.status : undefined;
  return {
    ok: false,
    code: "sender_not_verified",
    message: pending
      ? `Neither ${normalised} nor ${domain} is verified in SES yet (status: ${pending}).`
      : `Neither ${normalised} nor ${domain} is an SES identity in this region. Verify one of them in the SES console.`,
    details: { addressStatus: byAddress.status, domainStatus: byDomain.status },
  };
}

async function send(conn: Connection, msg: OutgoingMessage): Promise<SendResult> {
  const set = str(conn.settings["configuration_set"]);
  let body: string;
  try {
    body = JSON.stringify(buildSendBody(msg, { configurationSet: set || undefined }));
  } catch (e) {
    if (e instanceof MappingError) return { ok: false, code: e.code, message: e.message, retryable: false };
    throw e;
  }
  const { reply, fail } = await call(conn, "POST", "/v2/email/outbound-emails", body);
  if (!reply) return fail!;
  if (reply.status === 200) {
    const id = parseJson(reply.text)?.["MessageId"];
    return typeof id === "string" ? { ok: true, remote_id: id } : { ok: true };
  }
  return failureToSendResult(reply.status, errorOf(reply));
}

async function parseWebhook(conn: Connection, request: Request): Promise<DeliveryEvent[]> {
  return parseWebhookFor(conn, request);
}

export const sesAdapter: Adapter = {
  kind: "ses",
  label: "Amazon SES",
  capabilities,
  settingsSchema,
  validate,
  testConnection,
  checkSender,
  send,
  parseWebhook,
};

export { confirmSnsSubscription, snsConfirmationUrl, SNS_CONFIRM_PREFIX } from "./webhook";
export default sesAdapter;
