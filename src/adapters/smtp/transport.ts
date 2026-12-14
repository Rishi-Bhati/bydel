// SMTP transport abstraction and Cloudflare Workers TCP sockets implementation.
// `cloudflare:sockets` is imported lazily inside createWorkersSmtpTransport so this module
// loads cleanly in non-Workers test runners without real sockets.

export type TlsMode = "starttls" | "implicit";

export interface SmtpConnectOptions {
  host: string;
  port: number;
  tlsMode: TlsMode;
  timeoutMs: number;
}

export interface SmtpTransport {
  /** Read one CRLF- or LF-terminated line from the server (without trailing CR/LF). */
  readLine(timeoutMs?: number): Promise<string>;
  /** Write raw bytes or a UTF-8 string to the server. */
  write(data: Uint8Array | string): Promise<void>;
  /** Upgrade the active connection to TLS (used after STARTTLS 220). */
  startTls(expectedServerHostname?: string): Promise<void>;
  /** Close the connection. Safe to call more than once. */
  close(): Promise<void>;
}

export type SmtpTransportFactory = (opts: SmtpConnectOptions) => Promise<SmtpTransport>;

export class SmtpTimeoutError extends Error {
  readonly code = "timeout";
  constructor(message: string) {
    super(message);
    this.name = "SmtpTimeoutError";
  }
}

export class SmtpTransportError extends Error {
  readonly code = "unreachable";
  constructor(message: string) {
    super(message);
    this.name = "SmtpTransportError";
  }
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new SmtpTimeoutError(`SMTP ${label} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Maximum line length buffered from an SMTP server before rejecting as malformed. */
const MAX_SERVER_LINE_BYTES = 64 * 1024;

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

class WorkersSocketTransport implements SmtpTransport {
  private socket: Socket;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private buffer: Uint8Array = new Uint8Array(0);
  private closed = false;
  private readonly defaultTimeoutMs: number;

  constructor(socket: Socket, defaultTimeoutMs: number) {
    this.socket = socket;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.reader = socket.readable.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    this.writer = socket.writable.getWriter() as WritableStreamDefaultWriter<Uint8Array>;
  }

  async readLine(timeoutMs = this.defaultTimeoutMs): Promise<string> {
    if (this.closed) throw new SmtpTransportError("SMTP connection is closed.");

    const readLoop = async (): Promise<string> => {
      while (true) {
        const nl = this.buffer.indexOf(0x0a); // '\n'
        if (nl !== -1) {
          const end = nl > 0 && this.buffer[nl - 1] === 0x0d ? nl - 1 : nl;
          const line = decoder.decode(this.buffer.subarray(0, end));
          this.buffer = this.buffer.subarray(nl + 1);
          return line;
        }
        if (this.buffer.length > MAX_SERVER_LINE_BYTES) {
          throw new SmtpTransportError("SMTP server line exceeded maximum length.");
        }
        const { value, done } = await this.reader.read();
        if (done) {
          if (this.buffer.length > 0) {
            const line = decoder.decode(this.buffer).replace(/\r$/, "");
            this.buffer = new Uint8Array(0);
            return line;
          }
          throw new SmtpTransportError("SMTP server closed the connection unexpectedly.");
        }
        if (value && value.length > 0) {
          this.buffer = concatBytes(this.buffer, value);
        }
      }
    };

    return withTimeout(readLoop(), timeoutMs, "read");
  }

  async write(data: Uint8Array | string): Promise<void> {
    if (this.closed) throw new SmtpTransportError("SMTP connection is closed.");
    const bytes = typeof data === "string" ? encoder.encode(data) : data;
    try {
      await withTimeout(this.writer.write(bytes), this.defaultTimeoutMs, "write");
    } catch (err) {
      if (err instanceof SmtpTimeoutError) throw err;
      throw new SmtpTransportError(`SMTP write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async startTls(expectedServerHostname?: string): Promise<void> {
    if (this.closed) throw new SmtpTransportError("SMTP connection is closed.");
    try {
      this.reader.releaseLock();
      this.writer.releaseLock();
      const upgraded = this.socket.startTls(
        expectedServerHostname ? { expectedServerHostname } : undefined,
      );
      this.socket = upgraded;
      this.buffer = new Uint8Array(0);
      this.reader = upgraded.readable.getReader() as ReadableStreamDefaultReader<Uint8Array>;
      this.writer = upgraded.writable.getWriter() as WritableStreamDefaultWriter<Uint8Array>;
    } catch (err) {
      throw new SmtpTransportError(`SMTP STARTTLS upgrade failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.reader.releaseLock();
    } catch {
      // ignore
    }
    try {
      this.writer.releaseLock();
    } catch {
      // ignore
    }
    try {
      await this.socket.close();
    } catch {
      // ignore
    }
  }
}

/** Real transport factory backed by Cloudflare Workers `cloudflare:sockets`. */
export const createWorkersSmtpTransport: SmtpTransportFactory = async (opts) => {
  let connectFn: (address: SocketAddress, options?: SocketOptions) => Socket;
  try {
    const mod = await import("cloudflare:sockets");
    connectFn = mod.connect;
  } catch (err) {
    throw new SmtpTransportError(
      `Workers TCP sockets unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let socket: Socket;
  try {
    socket = connectFn(
      { hostname: opts.host, port: opts.port },
      {
        secureTransport: opts.tlsMode === "implicit" ? "on" : "starttls",
        allowHalfOpen: false,
      },
    );
    await withTimeout(socket.opened, opts.timeoutMs, "connect");
  } catch (err) {
    if (err instanceof SmtpTimeoutError) throw err;
    throw new SmtpTransportError(
      `Could not connect to ${opts.host}:${opts.port}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return new WorkersSocketTransport(socket, opts.timeoutMs);
};

let defaultTransportFactory: SmtpTransportFactory = createWorkersSmtpTransport;

/**
 * Override the default SMTP transport factory.
 * Used by non-Workers runtimes (such as `platform/node/`) to plug in a `node:net`/`node:tls` transport
 * without bundling Node built-ins into the Cloudflare Worker.
 */
export function setDefaultSmtpTransportFactory(factory: SmtpTransportFactory): void {
  defaultTransportFactory = factory;
}

/** Delegates to the active default SMTP transport factory (Workers sockets unless overridden). */
export const defaultSmtpTransport: SmtpTransportFactory = (opts) => defaultTransportFactory(opts);
