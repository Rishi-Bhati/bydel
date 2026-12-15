/**
 * Round-5 verification security audit regression tests (SECURITY-VERIFY-5-neon.md).
 *
 * R5-H1: All dynamic IN (...) queries in src/data/ stay within D1's 100-variable SQL limit
 *        (chunked to <=90 bound parameters including fixed args), purgeSubscriberData /
 *        cleanupExpiredPending handles >=200 expired pending subscribers, and runCron isolates
 *        per-project / per-job failures.
 * R5-L1: Non-canonical IPv4 literals (octal, hex, short forms, decimal integer, IPv6-mapped
 *        non-canonical IPv4) are rejected as invalid hosts everywhere a host is accepted.
 * R5-I1: preview-sanitize.js checks every candidate URL in srcset and ping, not just the first.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { checkOutboundUrl, isPrivateAddress } from "../src/adapters/net";
import { validateSmtpConfig } from "../src/adapters/smtp";
import { runCron } from "../src/cron";
import { scope } from "../src/data";
import type { Env } from "../src/env";
// @ts-expect-error -- plain JS module without type declarations
import { sanitizePreviewAttributes, sanitizePreviewTree } from "../public/admin/preview-sanitize.js";
import { setupTestDb } from "./helpers";

/** Wrap env.DB so every prepare().bind(...) call records its bound-parameter count. */
function wrapDbWithBindTracker(db: D1Database, limit = 100): {
  db: D1Database;
  maxBound: () => number;
  violations: Array<{ sql: string; count: number }>;
} {
  let max = 0;
  const violations: Array<{ sql: string; count: number }> = [];

  const wrapStmt = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === "bind") {
          return (...values: unknown[]) => {
            if (values.length > max) max = values.length;
            if (values.length > limit) violations.push({ sql, count: values.length });
            return wrapStmt(target.bind(...values), sql);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => wrapStmt(target.prepare(sql), sql);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return { db: wrapped, maxBound: () => max, violations };
}

interface FakeAttr {
  name: string;
  value: string;
}

class FakeElement {
  tagName: string;
  localName: string;
  attributes: FakeAttr[];
  children: FakeElement[];
  removed = false;

  constructor(tag: string, attrs: Record<string, string> = {}, children: FakeElement[] = []) {
    this.tagName = tag.toUpperCase();
    this.localName = tag.toLowerCase();
    this.attributes = Object.entries(attrs).map(([name, value]) => ({ name, value }));
    this.children = children;
  }

  hasAttribute(name: string): boolean {
    const low = name.toLowerCase();
    return this.attributes.some((a) => a.name.toLowerCase() === low);
  }

  getAttribute(name: string): string | null {
    const low = name.toLowerCase();
    return this.attributes.find((a) => a.name.toLowerCase() === low)?.value ?? null;
  }

  removeAttribute(name: string): void {
    const low = name.toLowerCase();
    this.attributes = this.attributes.filter((a) => a.name.toLowerCase() !== low);
  }

  remove(): void {
    this.removed = true;
  }

  querySelectorAll(selector: string): FakeElement[] {
    if (selector !== "*") return [];
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

describe("R5-H1: D1 bound-parameter chunking & runCron failure isolation", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  it("purges >=200 expired pending subscribers via runCron without exceeding 90 bound SQL params", async () => {
    const EXPIRED_COUNT = 220;
    const oldAt = "2025-01-01T00:00:00.000Z";
    const expiredAt = "2025-01-08T00:00:00.000Z";
    const nowMs = Date.parse("2026-12-15T00:00:00.000Z");

    // Seed 220 expired pending subscribers + messages + outbox rows + 1 active subscriber to keep
    const subStmt = env.DB.prepare(
      `INSERT INTO subscribers
         (project_id, id, email, name, status, channel, signup_build_channel, source,
          confirm_hash, confirm_expires_at, consent_method, consent_source, created_at, updated_at)
       VALUES ('default', ?, ?, NULL, 'pending', 'web', 'stable', 'form', NULL, ?, 'double_opt_in', 'web_form', ?, ?)`,
    );
    const msgStmt = env.DB.prepare(
      `INSERT INTO messages
         (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
          idempotency_key, remote_id, status, error, attempts, to_address, subject, to_domain,
          created_at, updated_at)
       VALUES (?, 'default', 'updates', NULL, ?, 'news', 'outbox-default', ?, NULL, 'outbox', NULL, 1, ?, 'Confirm', 'example.com', ?, ?)`,
    );
    const outboxStmt = env.DB.prepare(
      `INSERT INTO mail_outbox (id, project_id, category_id, from_address, to_address, subject, html, text, headers, created_at)
       VALUES (?, 'default', 'updates', 'news@example.com', ?, 'Confirm', '<p>hi</p>', 'hi', '{}', ?)`,
    );

    const seedStmts: D1PreparedStatement[] = [];
    for (let i = 0; i < EXPIRED_COUNT; i++) {
      const subId = `exp-sub-${String(i).padStart(4, "0")}`;
      const email = `expired-${i}@example.com`;
      const msgId = `exp-msg-${String(i).padStart(4, "0")}`;
      seedStmts.push(subStmt.bind(subId, email, expiredAt, oldAt, oldAt));
      seedStmts.push(msgStmt.bind(msgId, subId, `idem-${msgId}`, email, oldAt, oldAt));
      seedStmts.push(outboxStmt.bind(`out-${i}`, email, oldAt));
    }
    seedStmts.push(
      env.DB.prepare(
        `INSERT INTO subscribers
           (project_id, id, email, name, status, channel, signup_build_channel, source,
            confirm_hash, confirm_expires_at, confirmed_at, consent_method, consent_source, created_at, updated_at)
         VALUES ('default', 'keep-sub', 'keep@example.com', NULL, 'subscribed', 'web', 'stable', 'form', NULL, NULL, ?, 'double_opt_in', 'web_form', ?, ?)`,
      ).bind(oldAt, oldAt, oldAt),
    );
    for (let i = 0; i < seedStmts.length; i += 40) {
      await env.DB.batch(seedStmts.slice(i, i + 40));
    }

    const tracker = wrapDbWithBindTracker(env.DB, 90);
    const trackedEnv: Env = { ...env, DB: tracker.db };

    const result = await runCron(trackedEnv, { nowMs });

    expect(result.deletedPending).toBe(EXPIRED_COUNT);
    expect(tracker.violations).toEqual([]);
    expect(tracker.maxBound()).toBeLessThanOrEqual(90);

    const remainingSubs = await env.DB.prepare("SELECT id FROM subscribers WHERE project_id = 'default'").all<{ id: string }>();
    expect((remainingSubs.results ?? []).map((r) => r.id)).toEqual(["keep-sub"]);

    const remainingMsgs = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE project_id = 'default'").first<{ n: number }>();
    expect(remainingMsgs?.n).toBe(0);

    const remainingOutbox = await env.DB.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE project_id = 'default'").first<{ n: number }>();
    expect(remainingOutbox?.n).toBe(0);
  });

  it("decorateSubscribers handles >100 rows without exceeding 90 bound SQL params", async () => {
    const COUNT = 120;
    const nowIso = "2026-12-15T00:00:00.000Z";
    const subStmt = env.DB.prepare(
      `INSERT INTO subscribers
         (project_id, id, email, name, status, channel, signup_build_channel, source,
          confirm_hash, confirm_expires_at, confirmed_at, consent_method, consent_source, created_at, updated_at)
       VALUES ('default', ?, ?, NULL, 'subscribed', 'web', 'stable', 'form', NULL, NULL, ?, 'double_opt_in', 'web_form', ?, ?)`,
    );
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < COUNT; i++) {
      stmts.push(subStmt.bind(`dec-sub-${String(i).padStart(4, "0")}`, `dec-${i}@example.com`, nowIso, nowIso, nowIso));
    }
    for (let i = 0; i < stmts.length; i += 40) {
      await env.DB.batch(stmts.slice(i, i + 40));
    }

    const tracker = wrapDbWithBindTracker(env.DB, 90);
    const trackedEnv: Env = { ...env, DB: tracker.db };
    const { rows } = await scope(trackedEnv, "default").listSubscribers({}, 200, 0);
    const decorated = await scope(trackedEnv, "default").decorateSubscribers(rows);

    expect(rows.length).toBeGreaterThanOrEqual(COUNT);
    expect(decorated.length).toBe(rows.length);
    expect(tracker.violations).toEqual([]);
    expect(tracker.maxBound()).toBeLessThanOrEqual(90);
  });

  it("runCron isolates a failing project in pending cleanup and logs it without halting other projects or later steps", async () => {
    const oldAt = "2025-01-01T00:00:00.000Z";
    const expiredAt = "2025-01-08T00:00:00.000Z";
    const nowMs = Date.parse("2026-12-15T00:00:00.000Z");

    await env.DB.prepare(
      "INSERT INTO projects (id, name, config, created_at, updated_at) VALUES ('other', 'Other', '{}', ?, ?)",
    )
      .bind(oldAt, oldAt)
      .run();
    await env.DB.prepare(
      `INSERT INTO subscribers
         (project_id, id, email, name, status, channel, signup_build_channel, source,
          confirm_hash, confirm_expires_at, consent_method, consent_source, created_at, updated_at)
       VALUES ('default', 'bad-proj-sub', 'bad@example.com', NULL, 'pending', 'web', 'stable', 'form', NULL, ?, 'double_opt_in', 'web_form', ?, ?)`,
    )
      .bind(expiredAt, oldAt, oldAt)
      .run();
    await env.DB.prepare(
      `INSERT INTO subscribers
         (project_id, id, email, name, status, channel, signup_build_channel, source,
          confirm_hash, confirm_expires_at, consent_method, consent_source, created_at, updated_at)
       VALUES ('other', 'good-proj-sub', 'good@example.com', NULL, 'pending', 'web', 'stable', 'form', NULL, ?, 'double_opt_in', 'web_form', ?, ?)`,
    )
      .bind(expiredAt, oldAt, oldAt)
      .run();

    // Fault-inject: fail DELETE FROM subscribers only for project 'default'.
    const baseDb = env.DB;
    const faultyDb = new Proxy(baseDb, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (sql.includes("FROM subscribers WHERE project_id = ? AND id IN")) {
              return new Proxy(stmt, {
                get(sTarget, sProp, sReceiver) {
                  if (sProp === "bind") {
                    return (...args: unknown[]) => {
                      if (args[0] === "default") {
                        return {
                          ...sTarget.bind(...args),
                          all: () => Promise.reject(new Error("simulated D1 failure for default")),
                          first: () => Promise.reject(new Error("simulated D1 failure for default")),
                          run: () => Promise.reject(new Error("simulated D1 failure for default")),
                        };
                      }
                      return sTarget.bind(...args);
                    };
                  }
                  const v = Reflect.get(sTarget, sProp, sReceiver);
                  return typeof v === "function" ? v.bind(sTarget) : v;
                },
              });
            }
            return stmt;
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await runCron({ ...env, DB: faultyDb }, { nowMs });
      // 'other' still got cleaned up despite 'default' failing
      expect(result.deletedPending).toBe(1);
      expect(errSpy).toHaveBeenCalled();
      const otherLeft = await env.DB.prepare("SELECT COUNT(*) AS n FROM subscribers WHERE project_id = 'other'").first<{ n: number }>();
      expect(otherLeft?.n).toBe(0);
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("R5-L1: Non-canonical IPv4 literals rejected across net.ts and SMTP validation", () => {
  const nonCanonicalCases: Array<[string, string]> = [
    ["012.0.0.1", "3-digit octal 10.0.0.1"],
    ["172.037.0.1", "3-digit octal 172.31.0.1"],
    ["0177.0.0.1", "4-digit octal 127.0.0.1"],
    ["010.010.010.010", "octal public 8.8.8.8 (still non-canonical)"],
    ["08.0.0.1", "leading-zero invalid octal"],
    ["::ffff:012.0.0.1", "IPv4-mapped IPv6 with octal tail"],
    ["::ffff:172.037.0.1", "IPv4-mapped IPv6 with octal 172.31.0.1"],
    ["::ffff:127.1", "IPv4-mapped IPv6 with short IPv4 tail"],
    ["0x7f.1", "hex short form"],
    ["0x7f.0.0.1", "hex dotted quad"],
    ["0x7f000001", "hex integer loopback"],
    ["0x08080808", "hex integer public (still non-canonical)"],
    ["127.1", "2-part short form loopback"],
    ["10.1", "2-part short form RFC1918"],
    ["192.168.1", "3-part short form"],
    ["8.8", "2-part short form public (still non-canonical)"],
    ["2130706433", "decimal integer loopback"],
    ["134744072", "decimal integer public (still non-canonical)"],
  ];

  it.each(nonCanonicalCases)("rejects %s (%s)", (host) => {
    expect(isPrivateAddress(host), `isPrivateAddress(${host})`).toBe(true);
    const urlHost = host.includes(":") ? `[${host}]` : host;
    expect(checkOutboundUrl(`https://${urlHost}/`), `checkOutboundUrl(${host})`).not.toBeNull();
    const probs = validateSmtpConfig(
      { host, port: 587, tls_mode: "starttls", username: "u" },
      { password: "p" },
    );
    expect(probs.length, `validateSmtpConfig(${host})`).toBeGreaterThan(0);
    expect(probs[0]?.code).toBe("invalid_host");
  });

  const validCanonicalCases: Array<[string, string]> = [
    ["8.8.8.8", "canonical public IPv4"],
    ["1.1.1.1", "canonical public IPv4"],
    ["2606:4700:4700::1111", "canonical public IPv6"],
    ["smtp.example.com", "standard FQDN"],
    ["01.example.com", "hostname with leading-zero label and non-numeric TLD"],
  ];

  it.each(validCanonicalCases)("allows valid canonical host %s (%s)", (host) => {
    expect(isPrivateAddress(host), `isPrivateAddress(${host})`).toBe(false);
    const urlHost = host.includes(":") ? `[${host}]` : host;
    expect(checkOutboundUrl(`https://${urlHost}/`), `checkOutboundUrl(${host})`).toBeNull();
    const probs = validateSmtpConfig(
      { host, port: 587, tls_mode: "starttls", username: "u" },
      { password: "p" },
    );
    expect(probs, `validateSmtpConfig(${host})`).toEqual([]);
  });
});

describe("R5-I1: preview-sanitize.js validates every candidate in srcset and ping", () => {
  const unsafeCases: Array<[string, string, string, string]> = [
    ["img", "srcset", "https://example.com/a.png 1x, data:image/svg+xml,<svg onload=alert(1)> 2x", "trailing svg data URL"],
    ["img", "srcset", "https://example.com/a.png 1x, javascript:alert(1) 2x", "trailing javascript URL"],
    ["img", "srcset", "https://example.com/a.png, javascript:alert(1)", "comma-separated without descriptor"],
    ["img", "srcset", "https://example.com/a.png 1x,vbscript:msgbox(1) 2x", "no space after comma"],
    ["img", "srcset", "data:image/png;base64,iVBORw0KGgo= 1x, data:image/svg+xml,<svg/> 2x", "safe data image then unsafe svg"],
    ["source", "srcset", "https://example.com/a.png 1x, java\x00script:alert(1) 2x", "control-char obfuscated trailing candidate"],
    ["a", "ping", "https://example.com/ok javascript:alert(1)", "trailing javascript URL in ping"],
    ["a", "ping", "https://example.com/ok data:text/html,<script>alert(1)</script>", "trailing data URL in ping"],
    ["a", "ping", "https://example.com/ok\tvbscript:foo", "tab-separated unsafe URL in ping"],
  ];

  it.each(unsafeCases)("strips %s[%s] when any candidate is unsafe (%s)", (tag, attr, value) => {
    const el = new FakeElement(tag, { [attr]: value });
    const root = new FakeElement("div", {}, [el]);
    sanitizePreviewTree(root);
    expect(el.hasAttribute(attr)).toBe(false);
  });

  const safeCases: Array<[string, string, string, string]> = [
    ["img", "srcset", "https://example.com/a.png 1x, https://example.com/b.png 2x", "multiple https candidates"],
    ["img", "srcset", "data:image/png;base64,iVBORw0KGgo= 1x, data:image/webp;base64,UklGRg== 2x", "multiple safe data image candidates with commas"],
    ["a", "ping", "https://example.com/a https://example.com/b", "multiple https ping URLs"],
  ];

  it.each(safeCases)("keeps %s[%s] when all candidates are safe (%s)", (tag, attr, value) => {
    const el = new FakeElement(tag, { [attr]: value });
    sanitizePreviewAttributes(el);
    expect(el.hasAttribute(attr)).toBe(true);
  });
});
