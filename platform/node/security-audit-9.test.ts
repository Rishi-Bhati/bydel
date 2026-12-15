// Regression tests for independent security audit finding 4 (Node runtime):
// 4. [L] createPinnedFetch enforces a max response body byte cap (default 10 MiB)
//    and a default socket idle timeout (default 30 s) when no AbortSignal is supplied.

import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  createPinnedFetch,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_OUTBOUND_TIMEOUT_MS,
} from "./outbound";

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe("Independent security audit finding 4: Node createPinnedFetch limits", () => {
  it("exports safe default byte cap (10 MiB) and idle timeout (30 s)", () => {
    expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(10 * 1024 * 1024);
    expect(DEFAULT_OUTBOUND_TIMEOUT_MS).toBe(30_000);
  });

  it("aborts and rejects when a response declares Content-Length above maxResponseBytes", async () => {
    const srv = await startServer((_req, res) => {
      const payload = Buffer.alloc(4096, 0x61);
      res.writeHead(200, { "content-type": "text/plain", "content-length": String(payload.byteLength) });
      res.end(payload);
    });
    try {
      const pinned = createPinnedFetch({
        allowPrivateHosts: new Set(["127.0.0.1"]),
        maxResponseBytes: 1024,
      });
      await expect(pinned(`http://127.0.0.1:${srv.port}/big`)).rejects.toThrow(/exceeded limit of 1024 bytes/i);
    } finally {
      await srv.close();
    }
  });

  it("aborts and rejects when a chunked response streams more than maxResponseBytes without Content-Length", async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      for (let i = 0; i < 8; i++) {
        res.write(Buffer.alloc(512, 0x62));
      }
      res.end();
    });
    try {
      const pinned = createPinnedFetch({
        allowPrivateHosts: new Set(["127.0.0.1"]),
        maxResponseBytes: 1024,
      });
      await expect(pinned(`http://127.0.0.1:${srv.port}/chunked`)).rejects.toThrow(/exceeded limit of 1024 bytes/i);
    } finally {
      await srv.close();
    }
  });

  it("succeeds when the response body is at or below maxResponseBytes", async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(Buffer.alloc(1024, 0x63));
    });
    try {
      const pinned = createPinnedFetch({
        allowPrivateHosts: new Set(["127.0.0.1"]),
        maxResponseBytes: 1024,
      });
      const res = await pinned(`http://127.0.0.1:${srv.port}/exact`);
      expect(res.status).toBe(200);
      expect((await res.text()).length).toBe(1024);
    } finally {
      await srv.close();
    }
  });

  it("enforces default socket idle timeout when no AbortSignal is passed", async () => {
    const srv = await startServer((_req, _res) => {
      // Intentionally stall without sending headers or body.
    });
    try {
      const pinned = createPinnedFetch({
        allowPrivateHosts: new Set(["127.0.0.1"]),
        timeoutMs: 120,
      });
      await expect(pinned(`http://127.0.0.1:${srv.port}/stall`)).rejects.toThrow(/timed out after 120 ms/i);
    } finally {
      await srv.close();
    }
  });

  it("still honors an explicit AbortSignal when provided", async () => {
    const srv = await startServer((_req, _res) => {
      // Intentionally stall.
    });
    try {
      const pinned = createPinnedFetch({
        allowPrivateHosts: new Set(["127.0.0.1"]),
        timeoutMs: 5_000,
      });
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      await expect(pinned(`http://127.0.0.1:${srv.port}/stall`, { signal: ac.signal })).rejects.toThrow(/aborted/i);
    } finally {
      await srv.close();
    }
  });
});
