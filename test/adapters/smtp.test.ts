import { describe, it, expect } from "vitest";
import type { Connection, OutgoingMessage } from "../../src/adapters/types";
import {
  createSmtpAdapter,
  dotStuffMessage,
  encodeQuotedPrintable,
  encodeRfc2047,
  mapOutgoingMessage,
  smtpAdapter,
  SmtpTimeoutError,
  SmtpTransportError,
  type SmtpConnectOptions,
  type SmtpTransport,
  type SmtpTransportFactory,
} from "../../src/adapters/smtp/index";

// ---------------------------------------------------------------------------
// Scripted fake SMTP server behind SmtpTransport (Web APIs only, no node:*)
// ---------------------------------------------------------------------------

interface RecordedCommand {
  tls: boolean;
  line: string;
}

interface FakeServerOptions {
  greeting?: string[];
  ehloInitial?: string[];
  ehloAfterTls?: string[];
  heloReply?: string[];
  starttlsReply?: string[];
  authPlainReply?: string[];
  authLoginReplies?: string[][];
  mailFromReplies?: string[][];
  rcptToReplies?: string[][];
  dataStartReplies?: string[][];
  dataEndReplies?: string[][];
  rsetReplies?: string[][];
  quitReply?: string[];
  /** Delay (ms) before responding to a command matching this prefix (or "GREETING"). */
  delayOn?: { stage: string; ms: number };
  /** Drop connection (EOF) when receiving a command matching this prefix. */
  dropOn?: string;
}

interface FakeServerSession {
  connectOptions: SmtpConnectOptions;
  commands: RecordedCommand[];
  rawDataPayloads: string[];
  unstuffedMessages: string[];
  startTlsCalls: Array<string | undefined>;
  closed: boolean;
}

function unstuffDotData(payload: string): string {
  // Payload ends with `\r\n.\r\n`
  const body = payload.endsWith("\r\n.\r\n") ? payload.slice(0, -5) : payload;
  return body
    .split("\r\n")
    .map((line) => (line.startsWith("..") ? line.slice(1) : line))
    .join("\r\n");
}

function createFakeSmtpFactory(opts: FakeServerOptions = {}): {
  factory: SmtpTransportFactory;
  sessions: FakeServerSession[];
} {
  const sessions: FakeServerSession[] = [];
  const decoder = new TextDecoder();

  const factory: SmtpTransportFactory = async (connectOptions) => {
    const session: FakeServerSession = {
      connectOptions,
      commands: [],
      rawDataPayloads: [],
      unstuffedMessages: [],
      startTlsCalls: [],
      closed: false,
    };
    sessions.push(session);

    let tlsActive = connectOptions.tlsMode === "implicit";
    let inData = false;
    let dataBuffer = "";
    let authLoginStep = 0;
    let mailIdx = 0;
    let rcptIdx = 0;
    let dataStartIdx = 0;
    let dataEndIdx = 0;
    let rsetIdx = 0;
    let pendingDrop = false;

    const queue: Array<{ line: string; delayMs?: number }> = [];
    const enqueue = (lines: string[], delayMs?: number) => {
      for (let i = 0; i < lines.length; i++) {
        queue.push({ line: lines[i]!, delayMs: i === 0 ? delayMs : undefined });
      }
    };

    const delayFor = (stage: string): number | undefined =>
      opts.delayOn?.stage === stage ? opts.delayOn.ms : undefined;

    enqueue(opts.greeting ?? ["220 mail.example.com ESMTP ready"], delayFor("GREETING"));

    const pickReply = (list: string[][] | undefined, idx: number, fallback: string[]): string[] => {
      if (!list || list.length === 0) return fallback;
      return list[Math.min(idx, list.length - 1)]!;
    };

    let writeLineBuf = "";

    const handleCommand = (line: string) => {
      session.commands.push({ tls: tlsActive, line });
      const upper = line.toUpperCase();

      if (opts.dropOn && upper.startsWith(opts.dropOn.toUpperCase())) {
        pendingDrop = true;
        return;
      }

      if (authLoginStep > 0) {
        const replies = opts.authLoginReplies ?? [
          ["334 VXNlcm5hbWU6"],
          ["334 UGFzc3dvcmQ6"],
          ["235 2.7.0 Authentication successful"],
        ];
        const reply = replies[authLoginStep] ?? ["235 2.7.0 Authentication successful"];
        enqueue(reply, delayFor("AUTH"));
        authLoginStep = authLoginStep >= 2 || !reply[0]?.startsWith("334") ? 0 : authLoginStep + 1;
        return;
      }

      if (upper.startsWith("EHLO ")) {
        if (!tlsActive) {
          enqueue(
            opts.ehloInitial ?? [
              "250-mail.example.com Hello",
              "250-SIZE 26214400",
              "250-STARTTLS",
              "250 AUTH PLAIN LOGIN",
            ],
            delayFor("EHLO"),
          );
        } else {
          enqueue(
            opts.ehloAfterTls ?? [
              "250-mail.example.com Hello",
              "250-SIZE 26214400",
              "250 AUTH PLAIN LOGIN",
            ],
            delayFor("EHLO"),
          );
        }
        return;
      }

      if (upper.startsWith("HELO ")) {
        enqueue(opts.heloReply ?? ["250 mail.example.com"], delayFor("HELO"));
        return;
      }

      if (upper === "STARTTLS") {
        enqueue(opts.starttlsReply ?? ["220 2.0.0 Ready to start TLS"], delayFor("STARTTLS"));
        return;
      }

      if (upper.startsWith("AUTH PLAIN")) {
        enqueue(opts.authPlainReply ?? ["235 2.7.0 Authentication successful"], delayFor("AUTH"));
        return;
      }

      if (upper === "AUTH LOGIN") {
        const replies = opts.authLoginReplies ?? [
          ["334 VXNlcm5hbWU6"],
          ["334 UGFzc3dvcmQ6"],
          ["235 2.7.0 Authentication successful"],
        ];
        const first = replies[0] ?? ["334 VXNlcm5hbWU6"];
        enqueue(first, delayFor("AUTH"));
        authLoginStep = first[0]?.startsWith("334") ? 1 : 0;
        return;
      }

      if (upper.startsWith("MAIL FROM:")) {
        enqueue(pickReply(opts.mailFromReplies, mailIdx++, ["250 2.1.0 OK"]), delayFor("MAIL FROM"));
        return;
      }

      if (upper.startsWith("RCPT TO:")) {
        enqueue(pickReply(opts.rcptToReplies, rcptIdx++, ["250 2.1.5 OK"]), delayFor("RCPT TO"));
        return;
      }

      if (upper === "DATA") {
        const reply = pickReply(opts.dataStartReplies, dataStartIdx++, ["354 End data with <CR><LF>.<CR><LF>"]);
        enqueue(reply, delayFor("DATA"));
        if (reply[0]?.startsWith("354")) {
          inData = true;
          dataBuffer = "";
        }
        return;
      }

      if (upper === "RSET") {
        enqueue(pickReply(opts.rsetReplies, rsetIdx++, ["250 2.0.0 Reset OK"]), delayFor("RSET"));
        return;
      }

      if (upper === "QUIT") {
        enqueue(opts.quitReply ?? ["221 2.0.0 Bye"], delayFor("QUIT"));
        return;
      }

      enqueue(["500 Unrecognized command"]);
    };

    const transport: SmtpTransport = {
      async readLine(timeoutMs = 1000): Promise<string> {
        if (session.closed) throw new SmtpTransportError("Closed");
        if (pendingDrop) {
          session.closed = true;
          throw new SmtpTransportError("Connection closed by server.");
        }
        const next = queue.shift();
        if (!next) {
          throw new SmtpTransportError("No scripted response available.");
        }
        if (next.delayMs && next.delayMs > 0) {
          await new Promise<void>((resolve, reject) => {
            let done = false;
            const t1 = setTimeout(() => {
              if (!done) {
                done = true;
                resolve();
              }
            }, next.delayMs);
            if (timeoutMs > 0 && timeoutMs < next.delayMs!) {
              setTimeout(() => {
                if (!done) {
                  done = true;
                  clearTimeout(t1);
                  reject(new Error("timeout"));
                }
              }, timeoutMs);
            }
          }).catch(() => {
            throw new SmtpTimeoutError(`SMTP read timed out after ${timeoutMs}ms.`);
          });
        }
        return next.line;
      },

      async write(data: Uint8Array | string): Promise<void> {
        if (session.closed) throw new SmtpTransportError("Closed");
        const text = typeof data === "string" ? data : decoder.decode(data);
        if (inData) {
          dataBuffer += text;
          const endIdx = dataBuffer.indexOf("\r\n.\r\n");
          if (endIdx !== -1) {
            const payload = dataBuffer.slice(0, endIdx + 5);
            session.rawDataPayloads.push(payload);
            session.unstuffedMessages.push(unstuffDotData(payload));
            inData = false;
            dataBuffer = "";
            if (opts.dropOn === "DATA_END") {
              pendingDrop = true;
              return;
            }
            enqueue(pickReply(opts.dataEndReplies, dataEndIdx++, ["250 2.0.0 Queued"]), delayFor("DATA_END"));
          }
          return;
        }

        writeLineBuf += text;
        let idx: number;
        while ((idx = writeLineBuf.indexOf("\r\n")) !== -1) {
          const line = writeLineBuf.slice(0, idx);
          writeLineBuf = writeLineBuf.slice(idx + 2);
          handleCommand(line);
        }
      },

      async startTls(expectedServerHostname?: string): Promise<void> {
        session.startTlsCalls.push(expectedServerHostname);
        tlsActive = true;
      },

      async close(): Promise<void> {
        session.closed = true;
      },
    };

    return transport;
  };

  return { factory, sessions };
}

function makeConn(overrides: Partial<Connection> = {}): Connection {
  return {
    id: "conn_smtp_1",
    kind: "smtp",
    settings: {
      host: "smtp.example.com",
      port: 587,
      tls_mode: "starttls",
      username: "sender@example.com",
    },
    secrets: {
      password: "super-secret-app-password",
    },
    ...overrides,
  };
}

function makeMsg(overrides: Partial<OutgoingMessage> = {}): OutgoingMessage {
  return {
    to: "recipient@example.com",
    from: "Bydel News <news@example.com>",
    reply_to: "reply@example.com",
    subject: "Hello from Bydel",
    text: "Plain text body.\nSecond line.",
    html: "<p>HTML body.</p>",
    headers: {
      "List-Unsubscribe": "<https://example.com/unsub/123>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      "List-Id": "news.example.com",
    },
    idempotency_key: "bydel:inst:proj:updates:msg1",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("smtpAdapter metadata and validation", () => {
  it("exposes accurate capabilities and schema", () => {
    expect(smtpAdapter.kind).toBe("smtp");
    expect(smtpAdapter.capabilities.replyTo).toBe(true);
    expect(smtpAdapter.capabilities.customHeaders).toBe(true);
    expect(smtpAdapter.capabilities.idempotency).toBe(false);
    expect(smtpAdapter.capabilities.statusLookup).toBe(false);
    expect(smtpAdapter.capabilities.webhooks).toBe(false);
    expect(smtpAdapter.capabilities.bounces).toBe(false);
    expect(smtpAdapter.capabilities.batchSize).toBeGreaterThanOrEqual(1);
    expect(smtpAdapter.settingsSchema.map((f) => f.key)).toEqual([
      "host",
      "port",
      "tls_mode",
      "username",
      "password",
    ]);
  });

  it("accepts valid 587/starttls and 465/implicit configs", () => {
    expect(
      smtpAdapter.validate(
        { host: "smtp.example.com", port: 587, tls_mode: "starttls", username: "u@example.com" },
        { password: "secret" },
      ),
    ).toEqual([]);

    expect(
      smtpAdapter.validate(
        { host: "smtp.example.com", port: 465, tls_mode: "implicit", username: "u@example.com" },
        { password: "secret" },
      ),
    ).toEqual([]);
  });

  it("refuses port 25 and unsupported ports", () => {
    const p25 = smtpAdapter.validate(
      { host: "smtp.example.com", port: 25, tls_mode: "starttls", username: "u@example.com" },
      { password: "secret" },
    );
    expect(p25.some((p) => p.field === "port" && p.code === "port_blocked")).toBe(true);

    const pOther = smtpAdapter.validate(
      { host: "smtp.example.com", port: 2525, tls_mode: "starttls", username: "u@example.com" },
      { password: "secret" },
    );
    expect(pOther.some((p) => p.field === "port" && p.code === "invalid_port")).toBe(true);
  });

  it("refuses private, loopback, link-local and metadata hosts", () => {
    const blocked = [
      "localhost",
      "sub.localhost",
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.1",
      "192.168.1.10",
      "169.254.169.254",
      "::1",
      "metadata.google.internal",
      "mail.local",
    ];
    for (const host of blocked) {
      const problems = smtpAdapter.validate(
        { host, port: 587, tls_mode: "starttls", username: "u@example.com" },
        { password: "secret" },
      );
      expect(problems.some((p) => p.field === "host" && p.code === "private_host"), `host=${host}`).toBe(true);
    }
  });

  it("refuses TLS mode / port mismatches and invalid hostnames", () => {
    const mismatch = smtpAdapter.validate(
      { host: "smtp.example.com", port: 587, tls_mode: "implicit", username: "u@example.com" },
      { password: "secret" },
    );
    expect(mismatch.some((p) => p.code === "tls_port_mismatch")).toBe(true);

    const withProto = smtpAdapter.validate(
      { host: "smtp://smtp.example.com", port: 587, tls_mode: "starttls", username: "u@example.com" },
      { password: "secret" },
    );
    expect(withProto.some((p) => p.field === "host" && p.code === "invalid_host")).toBe(true);
  });

  it("never opens a socket when config has port 25 or a private host", async () => {
    let called = false;
    const adapter = createSmtpAdapter(async () => {
      called = true;
      throw new Error("should not connect");
    });

    const res1 = await adapter.send(
      makeConn({ settings: { host: "127.0.0.1", port: 587, tls_mode: "starttls", username: "u@example.com" } }),
      makeMsg(),
    );
    expect(res1.ok).toBe(false);
    expect(res1.code).toBe("invalid_config");
    expect(called).toBe(false);

    const res2 = await adapter.testConnection(
      makeConn({ settings: { host: "smtp.example.com", port: 25, tls_mode: "starttls", username: "u@example.com" } }),
    );
    expect(res2.ok).toBe(false);
    expect(res2.code).toBe("invalid_config");
    expect(called).toBe(false);
  });
});

describe("smtpAdapter protocol flows", () => {
  it("completes full happy path with STARTTLS, multi-line EHLO, AUTH PLAIN, DATA, QUIT", async () => {
    const { factory, sessions } = createFakeSmtpFactory({
      ehloInitial: [
        "250-mail.example.com at your service",
        "250-PIPELINING",
        "250-STARTTLS",
        "250 8BITMIME",
      ],
      ehloAfterTls: [
        "250-mail.example.com at your service",
        "250-SIZE 26214400",
        "250 AUTH PLAIN LOGIN",
      ],
    });
    const adapter = createSmtpAdapter(factory);
    const result = await adapter.send(makeConn(), makeMsg());

    expect(result.ok).toBe(true);
    expect(result.remote_id).toMatch(/^<.+@example\.com>$/);

    expect(sessions).toHaveLength(1);
    const s = sessions[0]!;
    expect(s.connectOptions).toMatchObject({ host: "smtp.example.com", port: 587, tlsMode: "starttls" });
    expect(s.startTlsCalls).toEqual(["smtp.example.com"]);
    expect(s.closed).toBe(true);

    // Verify exact command sequence including second EHLO after STARTTLS
    expect(s.commands.map((c) => [c.tls, c.line.split(" ")[0]])).toEqual([
      [false, "EHLO"],
      [false, "STARTTLS"],
      [true, "EHLO"],
      [true, "AUTH"],
      [true, "MAIL"],
      [true, "RCPT"],
      [true, "DATA"],
      [true, "QUIT"],
    ]);

    const authCmd = s.commands.find((c) => c.line.startsWith("AUTH PLAIN "));
    expect(authCmd).toBeDefined();
    expect(authCmd!.tls).toBe(true);
    expect(atob(authCmd!.line.slice("AUTH PLAIN ".length))).toBe("\0sender@example.com\0super-secret-app-password");

    expect(s.unstuffedMessages).toHaveLength(1);
    const mime = s.unstuffedMessages[0]!;
    expect(mime).toContain("From: Bydel News <news@example.com>");
    expect(mime).toContain("To: recipient@example.com");
    expect(mime).toContain("Reply-To: reply@example.com");
    expect(mime).toContain("List-Unsubscribe: <https://example.com/unsub/123>");
    expect(mime).toContain("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
    expect(mime).toContain("List-Id: news.example.com");
    expect(mime).toContain("Content-Type: multipart/alternative;");
  });

  it("supports AUTH LOGIN on implicit TLS (port 465)", async () => {
    const { factory, sessions } = createFakeSmtpFactory({
      ehloAfterTls: ["250-mail.example.com", "250 AUTH LOGIN"],
    });
    const adapter = createSmtpAdapter(factory);
    const conn = makeConn({
      settings: { host: "smtp.example.com", port: 465, tls_mode: "implicit", username: "user@example.com" },
      secrets: { password: "p@ssword!" },
    });

    const result = await adapter.send(conn, makeMsg());
    expect(result.ok).toBe(true);

    const s = sessions[0]!;
    expect(s.connectOptions.tlsMode).toBe("implicit");
    expect(s.startTlsCalls).toEqual([]);
    const lines = s.commands.map((c) => c.line);
    expect(lines).toContain("AUTH LOGIN");
    expect(lines).toContain(btoa("user@example.com"));
    expect(lines).toContain(btoa("p@ssword!"));
  });

  it("falls back to HELO when EHLO returns 500 on implicit TLS", async () => {
    const { factory, sessions } = createFakeSmtpFactory({
      ehloAfterTls: ["500 Command not recognized"],
      heloReply: ["250 mail.example.com"],
    });
    const adapter = createSmtpAdapter(factory);
    const conn = makeConn({
      settings: { host: "smtp.example.com", port: 465, tls_mode: "implicit", username: "user@example.com" },
    });

    const res = await adapter.send(conn, makeMsg());
    expect(res.ok).toBe(true);
    expect(sessions[0]!.commands.map((c) => c.line.split(" ")[0])).toContain("HELO");
  });

  it("refuses to downgrade to plaintext if STARTTLS is not advertised in starttls mode", async () => {
    const { factory, sessions } = createFakeSmtpFactory({
      ehloInitial: ["250-mail.example.com", "250 AUTH PLAIN"],
    });
    const adapter = createSmtpAdapter(factory);

    const res = await adapter.send(makeConn(), makeMsg());
    expect(res.ok).toBe(false);
    // Nothing was sent: the mail waits until the settings are right, and the message says what is wrong.
    expect(res).toMatchObject({ code: "not_connected", retryable: true, message: expect.stringContaining("STARTTLS") });
    expect(sessions[0]!.commands.some((c) => c.line.startsWith("AUTH"))).toBe(false);
  });

  it("dot-stuffs lines starting with a period during DATA", async () => {
    const { factory, sessions } = createFakeSmtpFactory();
    const adapter = createSmtpAdapter(factory);

    const res = await adapter.send(
      makeConn(),
      makeMsg({
        text: "Line 1\n.leading dot\n.\n..double dot\nLast line",
        html: undefined,
      }),
    );
    expect(res.ok).toBe(true);

    const rawWire = sessions[0]!.rawDataPayloads[0]!;
    expect(rawWire).toContain("\r\n..leading dot\r\n");
    expect(rawWire).toContain("\r\n..\r\n");
    expect(rawWire).toContain("\r\n...double dot\r\n");
    expect(rawWire.endsWith("\r\n.\r\n")).toBe(true);

    const unstuffed = sessions[0]!.unstuffedMessages[0]!;
    expect(unstuffed).toContain("\r\n.leading dot\r\n.\r\n..double dot\r\n");
  });

  it("dotStuffMessage handles leading dot on first line", () => {
    expect(dotStuffMessage(".first\r\n.\r\nlast\r\n")).toBe("..first\r\n..\r\nlast\r\n.\r\n");
  });
});

describe("smtpAdapter testConnection and checkSender", () => {
  it("testConnection connects, STARTTLS, AUTH, QUIT without sending", async () => {
    const { factory, sessions } = createFakeSmtpFactory();
    const adapter = createSmtpAdapter(factory);

    const res = await adapter.testConnection(makeConn());
    expect(res.ok).toBe(true);
    expect(res.code).toBe("ok");
    const cmds = sessions[0]!.commands.map((c) => c.line.split(" ")[0]);
    expect(cmds).toEqual(["EHLO", "STARTTLS", "EHLO", "AUTH", "QUIT"]);
    expect(cmds).not.toContain("MAIL");
    expect(cmds).not.toContain("DATA");
  });

  it("testConnection maps 535 to bad_credentials without leaking password", async () => {
    const { factory } = createFakeSmtpFactory({
      authPlainReply: ["535 5.7.8 Username and Password not accepted"],
    });
    const adapter = createSmtpAdapter(factory);

    const res = await adapter.testConnection(makeConn());
    expect(res.ok).toBe(false);
    expect(res.code).toBe("bad_credentials");
    expect(res.message).not.toContain("super-secret-app-password");
  });

  it("testConnection maps transport errors to unreachable", async () => {
    const adapter = createSmtpAdapter(async () => {
      throw new SmtpTransportError("Connection refused");
    });
    const res = await adapter.testConnection(makeConn());
    expect(res.ok).toBe(false);
    expect(res.code).toBe("unreachable");
  });

  it("checkSender runs login test only and states SMTP cannot verify From without sending", async () => {
    const { factory, sessions } = createFakeSmtpFactory();
    const adapter = createSmtpAdapter(factory);

    const res = await adapter.checkSender(makeConn(), "Bydel <news@example.com>");
    expect(res.ok).toBe(true);
    expect(res.code).toBe("ok");
    expect(res.message.toLowerCase()).toContain("without sending");
    expect(sessions[0]!.commands.some((c) => c.line.startsWith("MAIL"))).toBe(false);
  });

  it("checkSender rejects invalid sender format without connecting", async () => {
    let connected = false;
    const adapter = createSmtpAdapter(async () => {
      connected = true;
      throw new Error("should not connect");
    });
    const res = await adapter.checkSender(makeConn(), "not-an-email");
    expect(res.ok).toBe(false);
    expect(res.code).toBe("invalid_sender");
    expect(connected).toBe(false);
  });
});

describe("smtpAdapter error mapping at each stage", () => {
  const fourXxStages: Array<{ name: string; opts: FakeServerOptions }> = [
    { name: "greeting 450", opts: { greeting: ["450 Try again later"] } },
    { name: "DATA end 451", opts: { dataEndReplies: [["451 Local error in processing"]] } },
    { name: "greeting 421", opts: { greeting: ["421 Service not available"] } },
    { name: "EHLO 451", opts: { ehloInitial: ["451 Try again later"] } },
    { name: "STARTTLS 454", opts: { starttlsReply: ["454 TLS not available due to temporary reason"] } },
    { name: "AUTH 454", opts: { authPlainReply: ["454 Temporary authentication failure"] } },
    { name: "MAIL FROM 451", opts: { mailFromReplies: [["451 Temporary sender failure"]] } },
    { name: "RCPT TO 450", opts: { rcptToReplies: [["450 Mailbox temporarily unavailable"]] } },
    { name: "DATA 451", opts: { dataStartReplies: [["451 Requested action aborted"]] } },
    { name: "DATA end 452", opts: { dataEndReplies: [["452 Insufficient system storage"]] } },
  ];

  for (const { name, opts } of fourXxStages) {
    it(`maps 4xx (${name}) to a refusal that took nothing`, async () => {
      const { factory } = createFakeSmtpFactory(opts);
      const adapter = createSmtpAdapter(factory);
      const res = await adapter.send(makeConn(), makeMsg());
      expect(res.ok).toBe(false);
      expect(res.retryable).toBe(true);
      expect(res.code).toBe(name.startsWith("RCPT") ? "recipient_busy" : "rate_limited");
      expect(res.permanent_recipient_failure).toBeFalsy();
    });
  }

  it("maps 5xx on RCPT TO to permanent_recipient_failure", async () => {
    const { factory } = createFakeSmtpFactory({
      rcptToReplies: [["550 5.1.1 The email account does not exist"]],
    });
    const adapter = createSmtpAdapter(factory);
    const res = await adapter.send(makeConn(), makeMsg());
    expect(res.ok).toBe(false);
    expect(res.code).toBe("recipient_rejected");
    expect(res.retryable).toBe(false);
    expect(res.permanent_recipient_failure).toBe(true);
  });

  it.each(["421 4.7.0 Try again later", "452 4.2.2 Mailbox full"])("tells one busy mailbox from a limit of the server: %s", async (reply) => {
    const { factory } = createFakeSmtpFactory({ rcptToReplies: [[reply], ["250 2.1.5 OK"]] });
    const results = await createSmtpAdapter(factory).sendBatch!(makeConn(), [makeMsg(), makeMsg()]);
    expect(results[0]).toMatchObject({ ok: false, code: "recipient_busy", retryable: true });
    expect(results[1]).toMatchObject(reply.startsWith("421") ? { ok: false, code: "rate_limited" } : { ok: true });

    const early = createFakeSmtpFactory({ mailFromReplies: [[reply]] });
    expect(await createSmtpAdapter(early.factory).send(makeConn(), makeMsg())).toMatchObject({ code: "rate_limited" });
  });

  it("maps 535 on AUTH to bad_credentials", async () => {
    const { factory } = createFakeSmtpFactory({
      authPlainReply: ["535 5.7.8 Bad credentials"],
    });
    const adapter = createSmtpAdapter(factory);
    const res = await adapter.send(makeConn(), makeMsg());
    expect(res.ok).toBe(false);
    expect(res.code).toBe("bad_credentials");
    expect(res.retryable).toBe(false);
    expect(res.permanent_recipient_failure).toBeFalsy();
  });

  const fiveXxNonRcpt: Array<{ name: string; opts: FakeServerOptions }> = [
    { name: "MAIL FROM 550", opts: { mailFromReplies: [["550 Sender rejected"]] } },
    { name: "DATA 554", opts: { dataStartReplies: [["554 No valid recipients"]] } },
    { name: "DATA end 552", opts: { dataEndReplies: [["552 Message size exceeds fixed maximum"]] } },
  ];

  for (const { name, opts } of fiveXxNonRcpt) {
    it(`maps 5xx (${name}) to non-retryable, non-recipient failure`, async () => {
      const { factory } = createFakeSmtpFactory(opts);
      const adapter = createSmtpAdapter(factory);
      const res = await adapter.send(makeConn(), makeMsg());
      expect(res.ok).toBe(false);
      expect(res.retryable).toBe(false);
      expect(res.permanent_recipient_failure).toBeFalsy();
    });
  }

  it("leaves people waiting whose turn never came, whatever the server said to somebody else", async () => {
    const three = () => [makeMsg(), makeMsg(), makeMsg()];
    const codes = async (opts: FakeServerOptions) =>
      (await createSmtpAdapter(createFakeSmtpFactory(opts).factory).sendBatch!(makeConn(), three())).map((r) => r.code ?? "ok");
    // Nobody's turn came: the server takes no mail at all.
    expect(await codes({ greeting: ["554 No service here"] })).toEqual(["not_connected", "not_connected", "not_connected"]);
    // Only the first one's came.
    expect(await codes({ rsetReplies: [["451 Not now"]] })).toEqual(["ok", "rate_limited", "rate_limited"]);
    expect(await codes({ rsetReplies: [["554 No"]] })).toEqual(["ok", "not_connected", "not_connected"]);
    // An answer that cannot be read: nobody knows about the first, the others are certain.
    expect(await codes({ mailFromReplies: [["what?"]] })).toEqual(["protocol_error", "not_connected", "not_connected"]);
    // A refused key stays one, and a lasting refusal is about one person only.
    expect(await codes({ authPlainReply: ["535 Bad credentials"] })).toEqual(["bad_credentials", "bad_credentials", "bad_credentials"]);
    expect(await codes({ rcptToReplies: [["550 No such user"], ["250 OK"]] })).toEqual(["recipient_rejected", "ok", "ok"]);
  });

  it("does not take the server's own words for the limit of outside calls", async () => {
    let reported = 0;
    const conn = makeConn({ onCallLimit: () => void reported++ });
    for (const greeting of ["554 Too many subrequests", "421 too many subrequests, try later"]) {
      const res = await createSmtpAdapter(createFakeSmtpFactory({ greeting: [greeting] }).factory).send(conn, makeMsg());
      expect(res.ok).toBe(false);
    }
    expect(reported).toBe(0);
  });

  it("maps read timeouts to retryable timeout error", async () => {
    const { factory } = createFakeSmtpFactory({
      delayOn: { stage: "DATA_END", ms: 250 },
    });
    const adapter = createSmtpAdapter(factory, { timeoutMs: 40 });
    const res = await adapter.send(makeConn(), makeMsg());
    expect(res.ok).toBe(false);
    expect(res.retryable).toBe(true);
    expect(res.code).toBe("timeout");
  });
});

describe("MIME encoding and blind-copy invariant", () => {
  it("encodes non-ASCII subjects and display names with RFC 2047", () => {
    const mapped = mapOutgoingMessage(
      makeMsg({
        from: "Café Bydel <news@example.com>",
        reply_to: "Équipe Support <support@example.com>",
        subject: "Mise à jour d'été — 日本語テスト 🚀",
        text: "Bonjour à tous! Price: 10€ = fair.",
        html: "<p>Bonjour à tous! <strong>日本語</strong></p>",
      }),
      { now: new Date("2026-12-14T03:45:00Z") },
    );

    expect(mapped.envelopeFrom).toBe("news@example.com");
    expect(mapped.envelopeTo).toBe("recipient@example.com");
    expect(mapped.messageId).toMatch(/^<.+@example\.com>$/);
    expect(mapped.raw).toContain("Date: Mon, 14 Dec 2026 03:45:00 +0000\r\n");
    expect(mapped.raw).toContain("Subject: =?UTF-8?B?");
    expect(mapped.raw).toContain("From: =?UTF-8?B?");
    expect(mapped.raw).toContain("Reply-To: =?UTF-8?B?");

    // Every RFC 2047 encoded-word must be <= 75 chars
    const encodedWords = mapped.raw.match(/=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=/g) ?? [];
    expect(encodedWords.length).toBeGreaterThanOrEqual(3);
    for (const word of encodedWords) {
      expect(word.length).toBeLessThanOrEqual(75);
    }

    // No raw non-ASCII bytes in headers or quoted-printable body
    for (let i = 0; i < mapped.raw.length; i++) {
      expect(mapped.raw.charCodeAt(i)).toBeLessThanOrEqual(0x7e);
    }
  });

  it("wraps long body lines so every physical line is <= 76 chars (well under 998)", () => {
    const veryLongUrl = `https://example.com/track/${"a".repeat(1500)}`;
    const mapped = mapOutgoingMessage(
      makeMsg({
        text: `Check this link: ${veryLongUrl}`,
        html: `<p><a href="${veryLongUrl}">Click here</a></p>`,
      }),
    );

    const lines = mapped.raw.split("\r\n");
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(998);
    }
    const qp = encodeQuotedPrintable(veryLongUrl);
    for (const line of qp.split("\r\n")) {
      expect(line.length).toBeLessThanOrEqual(76);
    }
    expect(encodeRfc2047("Plain ASCII")).toBe("Plain ASCII");
  });

  it("enforces blind-copy invariant: single To recipient, never emits Bcc or non-allowlisted headers", () => {
    const mapped = mapOutgoingMessage(
      makeMsg({
        headers: {
          "List-Unsubscribe": "<https://example.com/unsub>",
          Bcc: "secret@example.com",
          Cc: "other@example.com",
          "X-Secret": "leak",
        },
      }),
    );

    const headerSection = mapped.raw.split("\r\n\r\n")[0]!;
    expect(headerSection).toContain("To: recipient@example.com");
    expect(headerSection).toContain("List-Unsubscribe: <https://example.com/unsub>");
    expect(headerSection).not.toMatch(/^Bcc:/im);
    expect(headerSection).not.toMatch(/^Cc:/im);
    expect(headerSection).not.toMatch(/^X-Secret:/im);
  });
});

describe("smtpAdapter sendBatch connection reuse", () => {
  it("reuses one connection with RSET between messages and continues after a 550 RCPT rejection", async () => {
    const { factory, sessions } = createFakeSmtpFactory({
      rcptToReplies: [
        ["250 2.1.5 OK"],
        ["550 5.1.1 User unknown"],
        ["250 2.1.5 OK"],
      ],
    });
    const adapter = createSmtpAdapter(factory);

    const results = await adapter.sendBatch!(makeConn(), [
      makeMsg({ to: "one@example.com", idempotency_key: "k1" }),
      makeMsg({ to: "bad@example.com", idempotency_key: "k2" }),
      makeMsg({ to: "three@example.com", idempotency_key: "k3" }),
    ]);

    expect(sessions).toHaveLength(1);
    expect(results).toHaveLength(3);
    expect(results[0]!.ok).toBe(true);
    expect(results[1]!.ok).toBe(false);
    expect(results[1]!.permanent_recipient_failure).toBe(true);
    expect(results[2]!.ok).toBe(true);

    const cmds = sessions[0]!.commands.map((c) => c.line.split(" ")[0]);
    expect(cmds.filter((c) => c === "RSET")).toHaveLength(2);
    expect(cmds.filter((c) => c === "QUIT")).toHaveLength(1);
  });

  it("marks remaining messages retryable if the connection drops mid-batch", async () => {
    const { factory } = createFakeSmtpFactory({
      dropOn: "RSET",
    });
    const adapter = createSmtpAdapter(factory);

    const results = await adapter.sendBatch!(makeConn(), [
      makeMsg({ to: "one@example.com", idempotency_key: "k1" }),
      makeMsg({ to: "two@example.com", idempotency_key: "k2" }),
      makeMsg({ to: "three@example.com", idempotency_key: "k3" }),
    ]);

    expect(results).toHaveLength(3);
    expect(results[0]!.ok).toBe(true);
    expect(results[1]!.ok).toBe(false);
    expect(results[1]!.retryable).toBe(true);
    expect(results[2]!.ok).toBe(false);
    expect(results[2]!.retryable).toBe(true);
  });

  // T16
  it("T16: returns not_connected when the connection fails to open, RSET fails, or drops before a person's turn — not during it", async () => {
    // 1. Connection refused when opening.
    let callLimitHit = false;
    const refusedAdapter = createSmtpAdapter(async () => {
      throw new Error("Too many subrequests by single Worker invocation.");
    });
    const refusedRes = await refusedAdapter.sendBatch!(
      makeConn({
        onCallLimit: () => {
          callLimitHit = true;
        },
      }),
      [makeMsg({ to: "one@example.com", idempotency_key: "k1" })],
    );
    expect(callLimitHit).toBe(true);
    expect(refusedRes[0]!.ok).toBe(false);
    expect(refusedRes[0]!.code).toBe("not_connected");
    expect(refusedRes[0]!.retryable).toBe(true);

    // 2. RSET fails between message 1 and message 2.
    const rsetFactory = createFakeSmtpFactory({ dropOn: "RSET" });
    const rsetRes = await createSmtpAdapter(rsetFactory.factory).sendBatch!(makeConn(), [
      makeMsg({ to: "one@example.com", idempotency_key: "k1" }),
      makeMsg({ to: "two@example.com", idempotency_key: "k2" }),
      makeMsg({ to: "three@example.com", idempotency_key: "k3" }),
    ]);
    expect(rsetRes[0]!.ok).toBe(true);
    expect(rsetRes[1]!.code).toBe("not_connected");
    expect(rsetRes[1]!.retryable).toBe(true);
    expect(rsetRes[2]!.code).toBe("not_connected");
    expect(rsetRes[2]!.retryable).toBe(true);

    // 3. Connection drops during message 1's DATA_END (under way) vs message 2 (before their turn).
    const dataFactory = createFakeSmtpFactory({ dropOn: "DATA_END" });
    const dataRes = await createSmtpAdapter(dataFactory.factory).sendBatch!(makeConn(), [
      makeMsg({ to: "one@example.com", idempotency_key: "k1" }),
      makeMsg({ to: "two@example.com", idempotency_key: "k2" }),
    ]);
    expect(dataRes[0]!.ok).toBe(false);
    expect(["unreachable", "timeout"]).toContain(dataRes[0]!.code);
    expect(dataRes[1]!.ok).toBe(false);
    expect(dataRes[1]!.code).toBe("not_connected");
    expect(dataRes[1]!.retryable).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Opt-in live test (stays skipped unless BYDEL_LIVE_SMTP is set)
// ---------------------------------------------------------------------------

const liveEnv =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};

describe.skipIf(!liveEnv.BYDEL_LIVE_SMTP)("smtpAdapter live (opt-in)", () => {
  it("connects and authenticates against a live SMTP server (e.g. Gmail App Password)", async () => {
    const conn: Connection = {
      id: "live_smtp",
      kind: "smtp",
      settings: {
        host: liveEnv.BYDEL_LIVE_SMTP_HOST ?? "smtp.gmail.com",
        port: Number(liveEnv.BYDEL_LIVE_SMTP_PORT ?? "587"),
        tls_mode: liveEnv.BYDEL_LIVE_SMTP_TLS ?? "starttls",
        username: liveEnv.BYDEL_LIVE_SMTP_USER ?? "",
      },
      secrets: {
        password: liveEnv.BYDEL_LIVE_SMTP_PASS ?? "",
      },
    };

    const check = await smtpAdapter.testConnection(conn);
    expect(check.ok).toBe(true);

    if (liveEnv.BYDEL_LIVE_SMTP_TO && liveEnv.BYDEL_LIVE_SMTP_FROM) {
      const sendRes = await smtpAdapter.send(conn, {
        to: liveEnv.BYDEL_LIVE_SMTP_TO,
        from: liveEnv.BYDEL_LIVE_SMTP_FROM,
        subject: "Bydel SMTP live test",
        text: "Hello from Bydel SMTP live test.",
        html: "<p>Hello from Bydel SMTP live test.</p>",
        idempotency_key: `bydel:live:smtp:${Date.now()}`,
      });
      expect(sendRes.ok).toBe(true);
    }
  });
});
