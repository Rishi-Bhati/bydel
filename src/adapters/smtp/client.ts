// SMTP protocol client over an injected SmtpTransport.
// Supports EHLO (with HELO fallback), multi-line replies, STARTTLS + re-EHLO,
// AUTH PLAIN and AUTH LOGIN, MAIL FROM / RCPT TO / DATA with dot-stuffing, RSET, and QUIT.

import { NOT_CONNECTED, RECIPIENT_BUSY, type SendResult } from "../types";
import { type MappedSmtpMessage, utf8ToBase64 } from "./map";
import {
  type SmtpTransport,
  type SmtpTransportFactory,
  SmtpTimeoutError,
  SmtpTransportError,
  type TlsMode,
} from "./transport";

export interface SmtpConfig {
  host: string;
  port: number;
  tlsMode: TlsMode;
  username: string;
  password: string;
  ehloDomain: string;
  timeoutMs: number;
}

export interface SmtpReply {
  code: number;
  lines: string[];
  text: string;
}

export type SmtpStage =
  | "greeting"
  | "ehlo"
  | "starttls"
  | "auth"
  | "mail_from"
  | "rcpt_to"
  | "data"
  | "data_end"
  | "rset";

export class SmtpProtocolError extends Error {
  readonly code: string;
  readonly smtpCode?: number;
  readonly stage: SmtpStage;
  readonly retryable: boolean;
  readonly permanentRecipientFailure: boolean;

  constructor(opts: {
    code: string;
    message: string;
    stage: SmtpStage;
    smtpCode?: number;
    retryable: boolean;
    permanentRecipientFailure?: boolean;
  }) {
    super(opts.message);
    this.name = "SmtpProtocolError";
    this.code = opts.code;
    this.smtpCode = opts.smtpCode;
    this.stage = opts.stage;
    this.retryable = opts.retryable;
    this.permanentRecipientFailure = opts.permanentRecipientFailure ?? false;
  }
}

interface EhloCapabilities {
  starttls: boolean;
  authMechanisms: Set<string>;
  advertisedAuth: boolean;
}

const MAX_REPLY_LINES = 200;

/** RFC 5321 §4.5.2 dot-stuffing + CRLF normalization + terminating `.\r\n`. */
export function dotStuffMessage(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const withoutTrailingLf = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  const lines = withoutTrailingLf.split("\n").map((line) => (line.startsWith(".") ? `.${line}` : line));
  return `${lines.join("\r\n")}\r\n.\r\n`;
}

function classifyReplyError(stage: SmtpStage, reply: SmtpReply): SmtpProtocolError {
  const { code } = reply;
  const summary = reply.text ? ` (${code} ${reply.text.slice(0, 160)})` : ` (${code})`;

  if (code === 535 || (stage === "auth" && (code === 530 || code === 534))) {
    return new SmtpProtocolError({
      code: "bad_credentials",
      smtpCode: code,
      stage,
      message: `SMTP authentication failed${summary}.`,
      retryable: false,
    });
  }

  if (code >= 400 && code < 500) {
    // The server took nothing and asks to come back later. After RCPT TO the answer may be about this one person, a full
    // mailbox or greylisting for example, and not about the server.
    return new SmtpProtocolError({
      code: stage === "rcpt_to" ? RECIPIENT_BUSY : "rate_limited",
      smtpCode: code,
      stage,
      message: `SMTP temporary failure at ${stage}${summary}.`,
      retryable: true,
    });
  }

  if (stage === "rcpt_to" && code >= 500 && code < 600) {
    return new SmtpProtocolError({
      code: "recipient_rejected",
      smtpCode: code,
      stage,
      message: `SMTP server permanently rejected recipient${summary}.`,
      retryable: false,
      permanentRecipientFailure: true,
    });
  }

  return new SmtpProtocolError({
    code: "rejected",
    smtpCode: code,
    stage,
    message: `SMTP server rejected ${stage}${summary}.`,
    retryable: false,
  });
}

function parseEhloCapabilities(lines: string[]): EhloCapabilities {
  const caps: EhloCapabilities = {
    starttls: false,
    authMechanisms: new Set<string>(),
    advertisedAuth: false,
  };

  for (const line of lines.slice(1)) {
    const trimmed = line.trim();
    const upper = trimmed.toUpperCase();
    if (upper === "STARTTLS") {
      caps.starttls = true;
    } else if (upper.startsWith("AUTH ") || upper.startsWith("AUTH=")) {
      caps.advertisedAuth = true;
      const rest = upper.slice(5).trim();
      for (const mech of rest.split(/[\s=]+/)) {
        if (mech) caps.authMechanisms.add(mech);
      }
    }
  }
  return caps;
}

export class SmtpSession {
  private readonly transport: SmtpTransport;
  private readonly config: SmtpConfig;
  private authMechanism: string | undefined;
  private closed = false;

  private constructor(transport: SmtpTransport, config: SmtpConfig) {
    this.transport = transport;
    this.config = config;
  }

  static async open(
    transportFactory: SmtpTransportFactory,
    config: SmtpConfig,
  ): Promise<SmtpSession> {
    const transport = await transportFactory({
      host: config.host,
      port: config.port,
      tlsMode: config.tlsMode,
      timeoutMs: config.timeoutMs,
    });
    const session = new SmtpSession(transport, config);
    try {
      await session.handshake();
      return session;
    } catch (err) {
      await session.close();
      throw err;
    }
  }

  get negotiatedAuth(): string | undefined {
    return this.authMechanism;
  }

  private async readReply(stage: SmtpStage): Promise<SmtpReply> {
    const lines: string[] = [];
    let code = -1;

    for (let i = 0; i < MAX_REPLY_LINES; i++) {
      const line = await this.transport.readLine(this.config.timeoutMs);
      const match = /^(\d{3})([ -]?)(.*)$/.exec(line);
      if (!match) {
        throw new SmtpProtocolError({
          code: "protocol_error",
          stage,
          message: `Malformed SMTP reply at ${stage}.`,
          retryable: true,
        });
      }
      const lineCode = Number(match[1]);
      const sep = match[2] ?? " ";
      const text = (match[3] ?? "").trim();

      if (code === -1) {
        code = lineCode;
      } else if (lineCode !== code) {
        throw new SmtpProtocolError({
          code: "protocol_error",
          stage,
          message: `Inconsistent multi-line SMTP reply code at ${stage}.`,
          retryable: true,
        });
      }

      lines.push(text);
      if (sep !== "-") {
        return { code, lines, text: lines.join(" ").trim() };
      }
    }

    throw new SmtpProtocolError({
      code: "protocol_error",
      stage,
      message: `SMTP reply exceeded ${MAX_REPLY_LINES} lines at ${stage}.`,
      retryable: true,
    });
  }

  private async command(cmd: string, stage: SmtpStage): Promise<SmtpReply> {
    await this.transport.write(`${cmd}\r\n`);
    return this.readReply(stage);
  }

  private async ehloOrHelo(): Promise<{ caps: EhloCapabilities; usedHelo: boolean }> {
    const ehlo = await this.command(`EHLO ${this.config.ehloDomain}`, "ehlo");
    if (ehlo.code === 250) {
      return { caps: parseEhloCapabilities(ehlo.lines), usedHelo: false };
    }
    if (ehlo.code === 500 || ehlo.code === 502 || ehlo.code === 504) {
      const helo = await this.command(`HELO ${this.config.ehloDomain}`, "ehlo");
      if (helo.code === 250) {
        return {
          caps: { starttls: false, authMechanisms: new Set(), advertisedAuth: false },
          usedHelo: true,
        };
      }
      throw classifyReplyError("ehlo", helo);
    }
    throw classifyReplyError("ehlo", ehlo);
  }

  private async authenticate(caps: EhloCapabilities): Promise<void> {
    const { username, password } = this.config;
    if (!username && !password) return;

    const tryPlain = async (): Promise<SmtpReply> => {
      const token = utf8ToBase64(`\0${username}\0${password}`);
      return this.command(`AUTH PLAIN ${token}`, "auth");
    };

    const tryLogin = async (): Promise<SmtpReply> => {
      const init = await this.command("AUTH LOGIN", "auth");
      if (init.code !== 334) return init;
      const userReply = await this.command(utf8ToBase64(username), "auth");
      if (userReply.code !== 334) return userReply;
      return this.command(utf8ToBase64(password), "auth");
    };

    if (caps.authMechanisms.has("PLAIN")) {
      const reply = await tryPlain();
      if (reply.code !== 235) throw classifyReplyError("auth", reply);
      this.authMechanism = "PLAIN";
      return;
    }

    if (caps.authMechanisms.has("LOGIN")) {
      const reply = await tryLogin();
      if (reply.code !== 235) throw classifyReplyError("auth", reply);
      this.authMechanism = "LOGIN";
      return;
    }

    if (caps.advertisedAuth) {
      throw new SmtpProtocolError({
        code: "unsupported_auth",
        stage: "auth",
        message: "SMTP server does not advertise AUTH PLAIN or AUTH LOGIN.",
        retryable: false,
      });
    }

    // No AUTH capability listed (e.g., HELO fallback over implicit TLS): attempt PLAIN, then LOGIN.
    const plainReply = await tryPlain();
    if (plainReply.code === 235) {
      this.authMechanism = "PLAIN";
      return;
    }
    if (plainReply.code === 504) {
      const loginReply = await tryLogin();
      if (loginReply.code === 235) {
        this.authMechanism = "LOGIN";
        return;
      }
      throw classifyReplyError("auth", loginReply);
    }
    throw classifyReplyError("auth", plainReply);
  }

  private async handshake(): Promise<void> {
    const greeting = await this.readReply("greeting");
    if (greeting.code !== 220) {
      throw classifyReplyError("greeting", greeting);
    }

    let { caps } = await this.ehloOrHelo();

    if (this.config.tlsMode === "starttls") {
      if (!caps.starttls) {
        throw new SmtpProtocolError({
          code: "tls_not_supported",
          stage: "starttls",
          message: "SMTP server does not advertise STARTTLS.",
          retryable: false,
        });
      }
      const tlsReply = await this.command("STARTTLS", "starttls");
      if (tlsReply.code !== 220) {
        throw classifyReplyError("starttls", tlsReply);
      }
      await this.transport.startTls(this.config.host);
      // RFC 3207 §4.2: client MUST re-issue EHLO after STARTTLS.
      ({ caps } = await this.ehloOrHelo());
    }

    await this.authenticate(caps);
  }

  async reset(): Promise<void> {
    const reply = await this.command("RSET", "rset");
    if (reply.code !== 250) {
      throw classifyReplyError("rset", reply);
    }
  }

  async sendMessage(mapped: MappedSmtpMessage): Promise<SendResult> {
    try {
      const mailReply = await this.command(`MAIL FROM:<${mapped.envelopeFrom}>`, "mail_from");
      if (mailReply.code !== 250) {
        throw classifyReplyError("mail_from", mailReply);
      }

      const rcptReply = await this.command(`RCPT TO:<${mapped.envelopeTo}>`, "rcpt_to");
      if (rcptReply.code !== 250 && rcptReply.code !== 251) {
        throw classifyReplyError("rcpt_to", rcptReply);
      }

      const dataReply = await this.command("DATA", "data");
      if (dataReply.code !== 354) {
        throw classifyReplyError("data", dataReply);
      }
    } catch (err) {
      if (err instanceof SmtpProtocolError) throw err;
      throw new SmtpProtocolError({
        code: NOT_CONNECTED,
        stage: "mail_from",
        message: err instanceof Error ? err.message : "SMTP dropped before message data was sent.",
        retryable: true,
      });
    }

    await this.transport.write(dotStuffMessage(mapped.raw));
    const endReply = await this.readReply("data_end");
    if (endReply.code !== 250) {
      throw classifyReplyError("data_end", endReply);
    }

    return {
      ok: true,
      remote_id: mapped.messageId,
    };
  }

  async quit(): Promise<void> {
    if (this.closed) return;
    try {
      await this.command("QUIT", "rset");
    } catch {
      // Ignore QUIT failures during teardown.
    } finally {
      await this.close();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.transport.close();
  }
}

export function errorToSendResult(err: unknown): SendResult {
  if (err instanceof SmtpProtocolError) {
    return {
      ok: false,
      code: err.code,
      message: err.message,
      retryable: err.retryable,
      ...(err.permanentRecipientFailure ? { permanent_recipient_failure: true } : {}),
    };
  }
  if (err instanceof SmtpTimeoutError) {
    return {
      ok: false,
      code: "timeout",
      message: err.message,
      retryable: true,
    };
  }
  if (err instanceof SmtpTransportError) {
    return {
      ok: false,
      code: "unreachable",
      message: err.message,
      retryable: true,
    };
  }
  return {
    ok: false,
    code: "unreachable",
    message: err instanceof Error ? err.message : "SMTP delivery failed.",
    retryable: true,
  };
}
