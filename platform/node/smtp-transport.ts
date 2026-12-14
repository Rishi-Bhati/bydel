// Node.js TCP/TLS implementation of Bydel's `SmtpTransport` interface
// (src/adapters/smtp/transport.ts) using `node:net` and `node:tls`.

import * as net from "node:net";
import * as tls from "node:tls";
import {
  type SmtpConnectOptions,
  type SmtpTransport,
  SmtpTimeoutError,
  SmtpTransportError,
  withTimeout,
} from "../../src/adapters/smtp/transport";
import {
  isIpLiteral,
  OutboundBlockedError,
  resolveVettedAddress,
  type OutboundPolicy,
} from "./outbound";

const MAX_SERVER_LINE_BYTES = 64 * 1024;
const decoder = new TextDecoder();

class NodeSocketTransport implements SmtpTransport {
  #socket: net.Socket | tls.TLSSocket;
  #buffer: Buffer = Buffer.alloc(0);
  #closed = false;
  #ended = false;
  #fatalError: Error | null = null;
  #waiter: { resolve: () => void; reject: (err: Error) => void } | null = null;
  readonly #host: string;
  readonly #defaultTimeoutMs: number;

  constructor(socket: net.Socket | tls.TLSSocket, host: string, defaultTimeoutMs: number) {
    this.#socket = socket;
    this.#host = host;
    this.#defaultTimeoutMs = defaultTimeoutMs;
    this.#attachListeners(socket);
  }

  #attachListeners(sock: net.Socket | tls.TLSSocket): void {
    sock.on("data", this.#onData);
    sock.on("end", this.#onEnd);
    sock.on("close", this.#onClose);
    sock.on("error", this.#onError);
  }

  #detachListeners(sock: net.Socket | tls.TLSSocket): void {
    sock.off("data", this.#onData);
    sock.off("end", this.#onEnd);
    sock.off("close", this.#onClose);
    sock.off("error", this.#onError);
  }

  #notifyWaiter(err?: Error): void {
    const w = this.#waiter;
    if (!w) return;
    this.#waiter = null;
    if (err) w.reject(err);
    else w.resolve();
  }

  #onData = (chunk: Buffer): void => {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    this.#notifyWaiter();
  };

  #onEnd = (): void => {
    this.#ended = true;
    this.#notifyWaiter();
  };

  #onClose = (): void => {
    this.#ended = true;
    this.#notifyWaiter();
  };

  #onError = (err: Error): void => {
    this.#fatalError = new SmtpTransportError(`SMTP socket error: ${err.message}`);
    this.#notifyWaiter(this.#fatalError);
  };

  async readLine(timeoutMs = this.#defaultTimeoutMs): Promise<string> {
    if (this.#closed) throw new SmtpTransportError("SMTP connection is closed.");

    const readLoop = async (): Promise<string> => {
      while (true) {
        const nl = this.#buffer.indexOf(0x0a);
        if (nl !== -1) {
          const end = nl > 0 && this.#buffer[nl - 1] === 0x0d ? nl - 1 : nl;
          const line = decoder.decode(this.#buffer.subarray(0, end));
          this.#buffer = this.#buffer.subarray(nl + 1);
          return line;
        }
        if (this.#buffer.length > MAX_SERVER_LINE_BYTES) {
          throw new SmtpTransportError("SMTP server line exceeded maximum length.");
        }
        if (this.#fatalError) {
          throw this.#fatalError;
        }
        if (this.#ended) {
          if (this.#buffer.length > 0) {
            const line = decoder.decode(this.#buffer).replace(/\r$/, "");
            this.#buffer = Buffer.alloc(0);
            return line;
          }
          throw new SmtpTransportError("SMTP server closed the connection unexpectedly.");
        }
        await new Promise<void>((resolve, reject) => {
          this.#waiter = { resolve, reject };
        });
      }
    };

    try {
      return await withTimeout(readLoop(), timeoutMs, "read");
    } catch (err) {
      this.#waiter = null;
      throw err;
    }
  }

  async write(data: Uint8Array | string): Promise<void> {
    if (this.#closed) throw new SmtpTransportError("SMTP connection is closed.");
    if (this.#fatalError) throw this.#fatalError;

    const writePromise = new Promise<void>((resolve, reject) => {
      const payload = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
      this.#socket.write(payload, (err) => {
        if (err) {
          reject(new SmtpTransportError(`SMTP write failed: ${err.message}`));
        } else {
          resolve();
        }
      });
    });

    await withTimeout(writePromise, this.#defaultTimeoutMs, "write");
  }

  async startTls(expectedServerHostname?: string): Promise<void> {
    if (this.#closed) throw new SmtpTransportError("SMTP connection is closed.");
    const plain = this.#socket;
    this.#detachListeners(plain);
    this.#buffer = Buffer.alloc(0);

    const requestedServername = expectedServerHostname ?? this.#host;
    const servername = isIpLiteral(requestedServername) ? undefined : requestedServername;
    const upgradePromise = new Promise<tls.TLSSocket>((resolve, reject) => {
      const tlsSocket = tls.connect({
        socket: plain,
        ...(servername ? { servername } : {}),
        rejectUnauthorized: true,
      });
      const onError = (err: Error) => {
        tlsSocket.off("secureConnect", onSecure);
        reject(new SmtpTransportError(`SMTP STARTTLS upgrade failed: ${err.message}`));
      };
      const onSecure = () => {
        tlsSocket.off("error", onError);
        resolve(tlsSocket);
      };
      tlsSocket.once("error", onError);
      tlsSocket.once("secureConnect", onSecure);
    });

    const upgraded = await withTimeout(upgradePromise, this.#defaultTimeoutMs, "STARTTLS");
    this.#socket = upgraded;
    this.#attachListeners(upgraded);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#notifyWaiter(new SmtpTransportError("SMTP connection closed."));
    this.#detachListeners(this.#socket);
    try {
      this.#socket.destroy();
    } catch {
      // ignore
    }
  }
}

export async function createNodeSmtpTransport(
  opts: SmtpConnectOptions,
  policy: OutboundPolicy = {},
): Promise<SmtpTransport> {
  // Resolve once and connect to the vetted IP so a rebind between check and connect cannot
  // point the socket at loopback, a Docker bridge, or a cloud metadata service.
  let pinned: Awaited<ReturnType<typeof resolveVettedAddress>>;
  try {
    pinned = await resolveVettedAddress(opts.host, policy);
  } catch (err) {
    if (err instanceof OutboundBlockedError) {
      throw new SmtpTransportError(`Refusing to connect to ${opts.host}: ${err.message}`);
    }
    throw err;
  }
  const connectHost = pinned?.address ?? opts.host;
  const servername = isIpLiteral(opts.host) ? undefined : opts.host;

  const connectPromise = new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
    const sock =
      opts.tlsMode === "implicit"
        ? tls.connect({
            host: connectHost,
            port: opts.port,
            ...(servername ? { servername } : {}),
            rejectUnauthorized: true,
          })
        : net.createConnection({
            host: connectHost,
            port: opts.port,
          });

    const readyEvent = opts.tlsMode === "implicit" ? "secureConnect" : "connect";

    const onError = (err: Error) => {
      sock.off(readyEvent, onReady);
      sock.destroy();
      reject(new SmtpTransportError(`Could not connect to ${opts.host}:${opts.port}: ${err.message}`));
    };

    const onReady = () => {
      sock.off("error", onError);
      resolve(sock);
    };

    sock.once("error", onError);
    sock.once(readyEvent, onReady);
  });

  try {
    const socket = await withTimeout(connectPromise, opts.timeoutMs, "connect");
    return new NodeSocketTransport(socket, opts.host, opts.timeoutMs);
  } catch (err) {
    if (err instanceof SmtpTimeoutError || err instanceof SmtpTransportError) throw err;
    throw new SmtpTransportError(
      `Could not connect to ${opts.host}:${opts.port}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
