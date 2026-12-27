// SMTP delivery adapter (design 7.1, 7.2, 18).
// Uses Cloudflare Workers TCP sockets (`cloudflare:sockets`, lazily imported) behind `SmtpTransport`.

import { checkOutboundHost, isCallLimit, isNonCanonicalIpv4, isOutboundHostAllowListed, isPrivateAddress } from "../net";
import {
  NOT_CONNECTED,
  RECIPIENT_BUSY,
  type Adapter,
  type Capabilities,
  type CheckResult,
  type Connection,
  type ConnectionSecrets,
  type ConnectionSettings,
  type FieldSpec,
  type OutgoingMessage,
  type Problem,
  type SendResult,
} from "../types";
import { errorToSendResult, type SmtpConfig, SmtpProtocolError, SmtpSession } from "./client";
import { mapOutgoingMessage, parseAddress } from "./map";
import {
  createWorkersSmtpTransport,
  defaultSmtpTransport,
  setDefaultSmtpTransportFactory,
  SmtpTimeoutError,
  type SmtpTransportFactory,
  type TlsMode,
} from "./transport";

export {
  createWorkersSmtpTransport,
  defaultSmtpTransport,
  setDefaultSmtpTransportFactory,
  SmtpTimeoutError,
  SmtpTransportError,
  type SmtpConnectOptions,
  type SmtpTransport,
  type SmtpTransportFactory,
  type TlsMode,
} from "./transport";
export {
  dotStuffMessage,
  SmtpProtocolError,
  SmtpSession,
  type SmtpConfig,
  type SmtpReply,
  type SmtpStage,
} from "./client";
export {
  bytesToBase64,
  encodeQuotedPrintable,
  encodeRfc2047,
  formatAddress,
  formatRfc5322Date,
  mapOutgoingMessage,
  parseAddress,
  utf8ToBase64,
  type MappedSmtpMessage,
  type ParsedAddress,
} from "./map";

/** Default per-operation socket timeout (ms). */
const DEFAULT_TIMEOUT_MS = 15_000;

/** Max messages reused on a single SMTP connection in `sendBatch`. */
const SMTP_BATCH_SIZE = 20;

/** 25 MB (Gmail and standard relay limit). */
const SMTP_MAX_MESSAGE_BYTES = 25 * 1024 * 1024;

export const smtpCapabilities: Capabilities = {
  replyTo: true,
  customHeaders: true,
  idempotency: false,
  statusLookup: false,
  webhooks: false,
  bounces: false,
  priority: false,
  queueDepth: false,
  batchSize: SMTP_BATCH_SIZE,
  maxMessageBytes: SMTP_MAX_MESSAGE_BYTES,
};

export const smtpSettingsSchema: FieldSpec[] = [
  {
    key: "host",
    label: "SMTP host",
    type: "text",
    required: true,
    placeholder: "smtp.gmail.com",
    help: "Public hostname of your SMTP server. Private, loopback and metadata addresses are blocked.",
  },
  {
    key: "port",
    label: "Port",
    type: "number",
    required: true,
    default: 587,
    placeholder: "587",
    help: "Use 587 (STARTTLS) or 465 (implicit TLS). Port 25 is blocked on Cloudflare Workers.",
  },
  {
    key: "tls_mode",
    label: "TLS mode",
    type: "select",
    required: true,
    default: "starttls",
    options: [
      { value: "starttls", label: "STARTTLS (port 587)" },
      { value: "implicit", label: "Implicit TLS (port 465)" },
    ],
    help: "STARTTLS upgrades a plain connection on port 587; implicit TLS wraps the connection from the start on port 465.",
  },
  {
    key: "username",
    label: "Username",
    type: "text",
    required: true,
    placeholder: "you@example.com",
    help: "Usually your full email address or SMTP relay username.",
  },
  {
    key: "password",
    label: "Password",
    type: "password",
    secret: true,
    required: true,
    help: "For Gmail or Google Workspace, create an App Password rather than using your account password.",
  },
];

function parsePort(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw)) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

function isValidHostname(host: string): boolean {
  if (!host || host.length > 253) return false;
  if (/[\s/@?#"'\r\n\0]/.test(host)) return false;
  if (host.includes("://")) return false;
  if (isNonCanonicalIpv4(host)) return false;
  // Reject host:port while still allowing valid IPv6 literals (e.g. [2001:db8::1] or 2001:db8::1).
  if (host.includes(":")) {
    const bare = host.replace(/^\[|\]$/g, "");
    try {
      const u = new URL(`http://[${bare}]/`);
      return u.hostname.startsWith("[") && u.hostname.endsWith("]");
    } catch {
      return false;
    }
  }
  return true;
}

export function validateSmtpConfig(settings: ConnectionSettings, secrets: ConnectionSecrets): Problem[] {
  const problems: Problem[] = [];

  const rawHost = typeof settings.host === "string" ? settings.host.trim() : "";
  if (!rawHost) {
    problems.push({ field: "host", code: "required", message: "SMTP host is required." });
  } else if (isNonCanonicalIpv4(rawHost) || !isValidHostname(rawHost)) {
    problems.push({
      field: "host",
      code: "invalid_host",
      message: "SMTP host must be a bare hostname or canonical IP address (no protocol, port or path).",
    });
  } else if (!isOutboundHostAllowListed(rawHost) && isPrivateAddress(rawHost)) {
    problems.push({
      field: "host",
      code: "private_host",
      message: "SMTP host must not point to a private, loopback or metadata address.",
    });
  } else {
    const hostErr = checkOutboundHost(rawHost);
    if (hostErr) {
      problems.push({ field: "host", code: "private_host", message: hostErr });
    }
  }

  const port = parsePort(settings.port);
  if (port === null) {
    problems.push({ field: "port", code: "required", message: "SMTP port is required (587 or 465)." });
  } else if (port === 25) {
    problems.push({
      field: "port",
      code: "port_blocked",
      message: "Port 25 is blocked on Cloudflare Workers. Use port 587 (STARTTLS) or 465 (implicit TLS).",
    });
  } else if (port !== 587 && port !== 465) {
    problems.push({
      field: "port",
      code: "invalid_port",
      message: "Only SMTP ports 587 (STARTTLS) and 465 (implicit TLS) are supported.",
    });
  }

  const rawTls = typeof settings.tls_mode === "string" ? settings.tls_mode.trim().toLowerCase() : "";
  const effectiveTls: TlsMode | null =
    rawTls === "starttls" || rawTls === "implicit"
      ? rawTls
      : rawTls === "" && (port === 587 || port === 465)
        ? port === 465
          ? "implicit"
          : "starttls"
        : null;

  if (!effectiveTls) {
    problems.push({
      field: "tls_mode",
      code: "invalid_tls_mode",
      message: "TLS mode must be 'starttls' (port 587) or 'implicit' (port 465).",
    });
  } else if (port === 587 && effectiveTls !== "starttls") {
    problems.push({
      field: "tls_mode",
      code: "tls_port_mismatch",
      message: "Port 587 requires STARTTLS ('starttls').",
    });
  } else if (port === 465 && effectiveTls !== "implicit") {
    problems.push({
      field: "tls_mode",
      code: "tls_port_mismatch",
      message: "Port 465 requires implicit TLS ('implicit').",
    });
  }

  const username = typeof settings.username === "string" ? settings.username.trim() : "";
  if (!username) {
    problems.push({ field: "username", code: "required", message: "SMTP username is required." });
  } else if (/[\r\n\0]/.test(username)) {
    problems.push({ field: "username", code: "invalid_username", message: "SMTP username contains invalid characters." });
  }

  const password = typeof secrets.password === "string" ? secrets.password : "";
  if (!password) {
    problems.push({ field: "password", code: "required", message: "SMTP password is required." });
  } else if (/[\r\n\0]/.test(password)) {
    problems.push({ field: "password", code: "invalid_password", message: "SMTP password contains invalid characters." });
  }

  return problems;
}

function resolveEhloDomain(username: string, fromAddress?: string): string {
  if (fromAddress) {
    const parsed = parseAddress(fromAddress);
    if (parsed?.domain) return parsed.domain;
  }
  const parsedUser = parseAddress(username);
  if (parsedUser?.domain) return parsedUser.domain;
  return "bydel.invalid";
}

function buildConfig(
  conn: Connection,
  timeoutMs: number,
  fromAddress?: string,
): { config?: SmtpConfig; problems: Problem[] } {
  const problems = validateSmtpConfig(conn.settings, conn.secrets);
  if (problems.length > 0) return { problems };

  const host = String(conn.settings.host).trim();
  const port = parsePort(conn.settings.port)!;
  const rawTls = typeof conn.settings.tls_mode === "string" ? conn.settings.tls_mode.trim().toLowerCase() : "";
  const tlsMode: TlsMode = rawTls === "implicit" || (rawTls === "" && port === 465) ? "implicit" : "starttls";
  const username = String(conn.settings.username).trim();
  const password = String(conn.secrets.password);

  return {
    problems: [],
    config: {
      host,
      port,
      tlsMode,
      username,
      password,
      ehloDomain: resolveEhloDomain(username, fromAddress),
      timeoutMs,
    },
  };
}

function errorToCheckResult(err: unknown): CheckResult {
  if (err instanceof SmtpProtocolError) {
    return {
      ok: false,
      code: err.code,
      message: err.message,
    };
  }
  if (err instanceof SmtpTimeoutError) {
    return {
      ok: false,
      code: "timeout",
      message: err.message,
    };
  }
  return {
    ok: false,
    code: "unreachable",
    message: err instanceof Error ? err.message : "Could not reach SMTP server.",
  };
}

/**
 * For people whose mail was not under way: whatever went wrong while connecting or with somebody else, the server took
 * nothing of theirs. Only a refused login keeps its code, because the operator has to act, and so does a passing refusal.
 */
function notReached(failure: SendResult): SendResult {
  if (failure.code === "bad_credentials" || failure.code === "rate_limited") return failure;
  return { ...failure, code: failure.code === RECIPIENT_BUSY ? "rate_limited" : NOT_CONNECTED, retryable: true };
}

export interface CreateSmtpAdapterOptions {
  timeoutMs?: number;
}

/**
 * Create an SMTP adapter backed by the given `SmtpTransportFactory`.
 * Defaults to Cloudflare Workers `cloudflare:sockets` (imported lazily).
 */
export function createSmtpAdapter(
  transportFactory: SmtpTransportFactory = defaultSmtpTransport,
  options: CreateSmtpAdapterOptions = {},
): Adapter {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const testConnection = async (conn: Connection): Promise<CheckResult> => {
    const { config, problems } = buildConfig(conn, timeoutMs);
    if (!config) {
      return {
        ok: false,
        code: "invalid_config",
        message: problems[0]?.message ?? "Invalid SMTP configuration.",
        details: { problems },
      };
    }

    try {
      const session = await SmtpSession.open(transportFactory, config);
      const auth = session.negotiatedAuth;
      await session.quit();
      return {
        ok: true,
        code: "ok",
        message: "Connected and authenticated with SMTP server.",
        details: {
          host: config.host,
          port: config.port,
          tls_mode: config.tlsMode,
          ...(auth ? { auth } : {}),
        },
      };
    } catch (err) {
      return errorToCheckResult(err);
    }
  };

  const checkSender = async (conn: Connection, sender: string): Promise<CheckResult> => {
    const parsed = parseAddress(sender);
    if (!parsed) {
      return {
        ok: false,
        code: "invalid_sender",
        message: "Invalid sender email address.",
      };
    }
    const login = await testConnection(conn);
    if (!login.ok) return login;
    return {
      ok: true,
      code: "ok",
      message:
        "SMTP login succeeded. SMTP cannot verify whether this From address is authorized without sending a message.",
      details: {
        ...login.details,
        sender: parsed.email,
        verified: "login_only",
      },
    };
  };

  const sendBatch = async (conn: Connection, msgs: OutgoingMessage[]): Promise<SendResult[]> => {
    if (msgs.length === 0) return [];

    const { config, problems } = buildConfig(conn, timeoutMs, msgs[0]?.from);
    if (!config) {
      const failure: SendResult = {
        ok: false,
        code: "invalid_config",
        message: problems[0]?.message ?? "Invalid SMTP configuration.",
        retryable: false,
      };
      return msgs.map(() => ({ ...failure }));
    }

    let session: SmtpSession;
    try {
      session = await SmtpSession.open(transportFactory, config);
    } catch (err) {
      // What the server itself says is an answer, whatever words it uses.
      if (!(err instanceof SmtpProtocolError) && isCallLimit(err)) conn.onCallLimit?.();
      const failure = notReached(errorToSendResult(err));
      return msgs.map(() => ({ ...failure }));
    }

    const results: SendResult[] = [];
    let sentAnyTransaction = false;

    try {
      for (let i = 0; i < msgs.length; i++) {
        const msg = msgs[i]!;
        let mapped;
        try {
          mapped = mapOutgoingMessage(msg);
        } catch (err) {
          results.push({
            ok: false,
            code: "invalid_message",
            message: err instanceof Error ? err.message : "Invalid message.",
            retryable: false,
          });
          continue;
        }

        if (mapped.byteLength > SMTP_MAX_MESSAGE_BYTES) {
          results.push({
            ok: false,
            code: "message_too_large",
            message: `Message exceeds ${SMTP_MAX_MESSAGE_BYTES} bytes.`,
            retryable: false,
          });
          continue;
        }

        if (sentAnyTransaction) {
          try {
            await session.reset();
          } catch (err) {
            const failure = notReached(errorToSendResult(err));
            for (let j = i; j < msgs.length; j++) {
              results.push({ ...failure });
            }
            break;
          }
        }

        sentAnyTransaction = true;
        try {
          const res = await session.sendMessage(mapped);
          results.push(res);
        } catch (err) {
          const failure = errorToSendResult(err);
          results.push(failure);
          // If the connection itself broke (timeout, EOF, 421 closing channel), fail remaining messages.
          const isFatalConnection =
            !(err instanceof SmtpProtocolError) || err.smtpCode === 421 || err.code === "protocol_error";
          if (isFatalConnection) {
            // Their turn never came, so what the server said about this person does not hold for them.
            const others = notReached(failure);
            for (let j = i + 1; j < msgs.length; j++) {
              results.push({ ...others });
            }
            break;
          }
        }
      }
    } finally {
      await session.quit();
    }

    return results;
  };

  const send = async (conn: Connection, msg: OutgoingMessage): Promise<SendResult> => {
    const [result] = await sendBatch(conn, [msg]);
    return (
      result ?? {
        ok: false,
        code: "unreachable",
        message: "SMTP send returned no result.",
        retryable: true,
      }
    );
  };

  return {
    kind: "smtp",
    label: "SMTP",
    capabilities: smtpCapabilities,
    settingsSchema: smtpSettingsSchema,
    validate: validateSmtpConfig,
    testConnection,
    checkSender,
    send,
    sendBatch,
  };
}

export const smtpAdapter: Adapter = createSmtpAdapter();
export default smtpAdapter;
