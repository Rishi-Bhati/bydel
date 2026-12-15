// Regression tests for security verification round 5 (Node runtime):
// R5-H1: NodeD1Database enforces Cloudflare D1's 100-variable bound parameter limit and
//        cleanupExpiredPending succeeds with >=200 expired pending subscribers on NodeD1Database.
// R5-L1: Non-canonical IPv4 literals (octal, hex, short forms, decimal integer, IPv6-mapped
//        octal) are rejected by isIpLiteral, resolveVettedAddress, createNodeOutboundHostGuard,
//        and isValidHostHeader.
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { scope } from "../../src/data";
import type { Env } from "../../src/env";
import { applyMigrations, NodeD1Database } from "./d1";
import { isValidHostHeader } from "./http";
import {
  createNodeOutboundHostGuard,
  isIpLiteral,
  OutboundBlockedError,
  resolveVettedAddress,
} from "./outbound";

const MIGRATIONS_DIR = path.resolve("migrations");

describe("R5-H1: NodeD1Database enforces D1 100-variable SQL limit", () => {
  it("rejects statements binding more than 100 variables and allows up to 100", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const d1 = new NodeD1Database(sqlite);
    try {
      await d1.exec("CREATE TABLE t (id TEXT)");
      const ok100 = Array.from({ length: 100 }, (_, i) => `v${i}`);
      const placeholders100 = ok100.map(() => "?").join(",");
      await expect(
        d1.prepare(`SELECT id FROM t WHERE id IN (${placeholders100})`).bind(...ok100).all(),
      ).resolves.toMatchObject({ success: true });

      const over101 = Array.from({ length: 101 }, (_, i) => `v${i}`);
      const placeholders101 = over101.map(() => "?").join(",");
      expect(() =>
        d1.prepare(`SELECT id FROM t WHERE id IN (${placeholders101})`).bind(...over101),
      ).toThrow(/too many SQL variables/i);
    } finally {
      d1.close();
    }
  });

  it("cleanupExpiredPending succeeds for 220 expired pending subscribers on NodeD1Database", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const d1 = new NodeD1Database(sqlite);
    try {
      applyMigrations(d1, MIGRATIONS_DIR);
      const oldAt = "2025-01-01T00:00:00.000Z";
      const expiredAt = "2025-01-08T00:00:00.000Z";
      const nowIso = "2026-12-15T00:00:00.000Z";
      const subStmt = d1.prepare(
        `INSERT INTO subscribers
           (project_id, id, email, name, status, channel, signup_build_channel, source,
            confirm_hash, confirm_expires_at, consent_method, consent_source, created_at, updated_at)
         VALUES ('default', ?, ?, NULL, 'pending', 'web', 'stable', 'form', NULL, ?, 'double_opt_in', 'web_form', ?, ?)`,
      );
      const batch: D1PreparedStatement[] = [];
      for (let i = 0; i < 220; i++) {
        batch.push(subStmt.bind(`node-exp-${i}`, `node-exp-${i}@example.com`, expiredAt, oldAt, oldAt));
      }
      for (let i = 0; i < batch.length; i += 40) {
        await d1.batch(batch.slice(i, i + 40));
      }

      const env = { DB: d1 } as unknown as Env;
      const erased = await scope(env, "default").cleanupExpiredPending(nowIso);
      expect(erased.length).toBe(220);
    } finally {
      d1.close();
    }
  });
});

describe("R5-L1: Node outbound vetting and Host validation reject non-canonical IPv4", () => {
  const nonCanonical: Array<[string, string]> = [
    ["012.0.0.1", "octal 10.0.0.1"],
    ["172.037.0.1", "octal 172.31.0.1"],
    ["0177.0.0.1", "octal 127.0.0.1"],
    ["010.010.010.010", "octal public 8.8.8.8"],
    ["08.0.0.1", "invalid octal with leading zero"],
    ["::ffff:012.0.0.1", "IPv4-mapped IPv6 with octal tail"],
    ["::ffff:127.1", "IPv4-mapped IPv6 with short IPv4 tail"],
    ["0x7f.1", "hex short form"],
    ["0x7f.0.0.1", "hex dotted quad"],
    ["0x7f000001", "hex integer"],
    ["127.1", "2-part short form"],
    ["192.168.1", "3-part short form"],
    ["8.8", "2-part public short form"],
    ["2130706433", "decimal integer"],
  ];

  it.each(nonCanonical)("rejects non-canonical IPv4 %s (%s)", async (host) => {
    if (!host.includes(":")) {
      expect(isIpLiteral(host), `isIpLiteral(${host})`).toBe(false);
    }
    await expect(resolveVettedAddress(host)).rejects.toBeInstanceOf(OutboundBlockedError);
    // Even if an operator listed it in allowPrivateHosts, non-canonical IPv4 is still rejected.
    await expect(
      resolveVettedAddress(host, { allowPrivateHosts: new Set([host]) }),
    ).rejects.toBeInstanceOf(OutboundBlockedError);
    const guard = createNodeOutboundHostGuard();
    expect(guard(host)).not.toBeNull();
    const headerHost = host.includes(":") ? `[${host}]` : host;
    expect(isValidHostHeader(headerHost), `isValidHostHeader(${headerHost})`).toBe(false);
  });

  it("keeps canonical IPv4 and IPv6 literals working in isIpLiteral and isValidHostHeader", () => {
    expect(isIpLiteral("127.0.0.1")).toBe(true);
    expect(isIpLiteral("8.8.8.8")).toBe(true);
    expect(isIpLiteral("::1")).toBe(true);
    expect(isIpLiteral("2001:db8::1")).toBe(true);
    expect(isValidHostHeader("127.0.0.1:8787")).toBe(true);
    expect(isValidHostHeader("[::1]:8787")).toBe(true);
    expect(isValidHostHeader("example.com")).toBe(true);
  });
});
