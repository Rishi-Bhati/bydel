// Regression tests for security audit 3 findings #3 and #10 (Node/Docker runtime).
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { setOutboundFetchHook, setOutboundHostGuard } from "../../src/adapters/net";
import { smtpAdapter } from "../../src/adapters/smtp";
import { unsentAdapter } from "../../src/adapters/unsent";
import { openSqliteDatabase } from "./d1";
import {
  createNodeOutboundHostGuard,
  createPinnedFetch,
  isIpLiteral,
  installNodeOutboundHooks,
  OutboundBlockedError,
  parseAllowPrivateHosts,
  resolveVettedAddress,
} from "./outbound";
import { createNodeSmtpTransport } from "./smtp-transport";

const publicLookup = async () => [{ address: "203.0.113.10", family: 4 }];
const loopbackLookup = async () => [{ address: "127.0.0.1", family: 4 }];

afterEach(() => {
  setOutboundHostGuard(null);
  setOutboundFetchHook(null);
});

describe("Node outbound host vetting (security audit 3 #3)", () => {
  it("rejects single-label, private literal, and private-resolving hosts; returns the pinned public address", async () => {
    await expect(resolveVettedAddress("redis", { lookup: publicLookup })).rejects.toBeInstanceOf(
      OutboundBlockedError,
    );
    await expect(
      resolveVettedAddress("internal-redis", { lookup: publicLookup }),
    ).rejects.toBeInstanceOf(OutboundBlockedError);
    await expect(resolveVettedAddress("127.0.0.1")).rejects.toBeInstanceOf(OutboundBlockedError);
    await expect(resolveVettedAddress("169.254.169.254")).rejects.toBeInstanceOf(OutboundBlockedError);
    await expect(resolveVettedAddress("::1")).rejects.toBeInstanceOf(OutboundBlockedError);
    await expect(resolveVettedAddress("fd00:ec2::254")).rejects.toBeInstanceOf(OutboundBlockedError);
    await expect(
      resolveVettedAddress("db.example.com", { lookup: async () => [{ address: "10.1.2.3", family: 4 }] }),
    ).rejects.toBeInstanceOf(OutboundBlockedError);
    // A mixed public/private answer is rejected: every address must be public.
    await expect(
      resolveVettedAddress("rebind.example.com", {
        lookup: async () => [
          { address: "203.0.113.10", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
      }),
    ).rejects.toBeInstanceOf(OutboundBlockedError);

    await expect(resolveVettedAddress("smtp.example.com", { lookup: publicLookup })).resolves.toEqual({
      address: "203.0.113.10",
      family: 4,
    });
    await expect(
      resolveVettedAddress("rebind.example.com", {
        lookup: async () => [
          { address: "203.0.113.11", family: 4 },
          { address: "203.0.113.12", family: 4 },
        ],
      }),
    ).resolves.toEqual({ address: "203.0.113.11", family: 4 });
  });

  it("keeps pinning for operator opt-in hosts but skips the private-address rejection", async () => {
    const policy = { allowPrivateHosts: parseAllowPrivateHosts("SMTP,unsent.local"), lookup: loopbackLookup };
    expect(policy.allowPrivateHosts.has("smtp")).toBe(true);
    expect(policy.allowPrivateHosts.has("unsent.local")).toBe(true);
    await expect(resolveVettedAddress("unsent.local", policy)).resolves.toEqual({
      address: "127.0.0.1",
      family: 4,
    });
    // Single-label opt-in names still resolve and pin.
    await expect(resolveVettedAddress("smtp", policy)).resolves.toEqual({ address: "127.0.0.1", family: 4 });
  });

  it("host guard rejects single-label service names unless allow-listed", () => {
    const guard = createNodeOutboundHostGuard();
    expect(guard("redis")).toMatch(/fully qualified/i);
    expect(guard("metadata")).toMatch(/private|metadata/i);
    expect(guard("smtp.example.com")).toBeNull();
    expect(guard("203.0.113.10")).toBeNull();
    expect(guard("127.0.0.1")).toMatch(/private|loopback/i);
    expect(guard("localhost")).toMatch(/private|loopback/i);
    expect(guard("127.0.0.1", { allowPrivate: true })).toBeNull();

    const allowed = createNodeOutboundHostGuard({ allowPrivateHosts: parseAllowPrivateHosts("redis,db") });
    expect(allowed("redis")).toBeNull();
    expect(allowed("db")).toBeNull();
    expect(isIpLiteral("2001:db8::1")).toBe(true);
  });

  it("pinned fetch connects to the vetted IP, keeps Host and SNI names, and re-vets redirects", async () => {
    const seen: Array<{ host?: string; url?: string; body?: string }> = [];
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      seen.push({ host: req.headers.host, url: req.url, body: Buffer.concat(chunks).toString("utf8") });
      if (req.url === "/redirect") {
        res.writeHead(302, { location: `http://rebind.example:${port}/evil` });
        res.end();
        return;
      }
      if (req.url === "/manual") {
        res.writeHead(302, { location: "http://192.168.1.1/" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "x-test": "ok" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;

    try {
      const pinned = createPinnedFetch({
        allowPrivateHosts: new Set(["svc.example"]),
        lookup: loopbackLookup,
      });

      const res = await pinned(`http://svc.example:${port}/send?q=1`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hello: "world" }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-test")).toBe("ok");
      expect(await res.json()).toEqual({ ok: true });
      expect(seen[0]).toEqual({
        host: `svc.example:${port}`,
        url: "/send?q=1",
        body: JSON.stringify({ hello: "world" }),
      });

      // A redirect to a private-resolving, non-allow-listed host must be rejected before connecting.
      await expect(pinned(`http://svc.example:${port}/redirect`)).rejects.toBeInstanceOf(OutboundBlockedError);
      expect(seen.some((entry) => entry.url === "/evil")).toBe(false);

      // redirect: "manual" returns the 3xx untouched.
      const manual = await pinned(`http://svc.example:${port}/manual`, { redirect: "manual" });
      expect(manual.status).toBe(302);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("rejects a private-resolving host and a single-label host before any connection", async () => {
    let connections = 0;
    const server = net.createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      await expect(
        createNodeSmtpTransport(
          { host: "internal-redis", port, tlsMode: "starttls", timeoutMs: 2000 },
          { lookup: loopbackLookup },
        ),
      ).rejects.toThrow(/Refusing to connect/);
      await expect(
        createNodeSmtpTransport(
          { host: "rebind.example", port, tlsMode: "starttls", timeoutMs: 2000 },
          { lookup: loopbackLookup },
        ),
      ).rejects.toThrow(/Refusing to connect/);
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("pins an opted-in SMTP host to the resolved address and keeps the original name for STARTTLS", async () => {
    let connections = 0;
    const server = net.createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      const transport = await createNodeSmtpTransport(
        { host: "smtp.internal", port, tlsMode: "starttls", timeoutMs: 2000 },
        { allowPrivateHosts: parseAllowPrivateHosts("smtp.internal"), lookup: loopbackLookup },
      );
      await transport.close();
      expect(connections).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("adapter validation rejects bare internal service names once the Node hooks are installed", () => {
    installNodeOutboundHooks({});
    const unsentProblems = unsentAdapter.validate(
      { base_url: "https://unsent:8787" },
      { api_key: "unk_test_1234567890" },
    );
    expect(unsentProblems.some((p) => p.field === "base_url" && /fully qualified|private/i.test(p.message))).toBe(true);

    const smtpProblems = smtpAdapter.validate(
      { host: "internal-redis", port: 587, username: "u", tls_mode: "starttls" },
      { password: "p" },
    );
    expect(smtpProblems.some((p) => p.field === "host" && p.code === "private_host")).toBe(true);

    // The Worker runtime (no hook) keeps its previous behaviour.
    setOutboundHostGuard(null);
    expect(
      smtpAdapter
        .validate(
          { host: "internal-redis", port: 587, username: "u", tls_mode: "starttls" },
          { password: "p" },
        )
        .some((p) => p.field === "host"),
    ).toBe(false);
  });
});

describe("Node database directory permissions (security audit 3 #10)", () => {
  it("tightens a pre-existing permissive BYDEL_DB_PATH parent directory to 0700", () => {
    // Prefer /tmp on POSIX: some shared TMPDIR mounts ignore chmod (0777), which would make
    // the permission assertions meaningless.
    const base = process.platform === "win32" ? os.tmpdir() : "/tmp";
    const root = mkdtempSync(path.join(base, "bydel-db-perm-"));
    try {
      const dir = path.join(root, "data");
      mkdirSync(dir, { recursive: true, mode: 0o755 });
      chmodSync(dir, 0o755);
      expect(statSync(dir).mode & 0o777).toBe(0o755);

      const db = openSqliteDatabase(path.join(dir, "bydel.sqlite"));
      db.close();
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
