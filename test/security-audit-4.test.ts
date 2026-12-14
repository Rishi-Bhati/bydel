/**
 * Round-4 Muse security audit regression tests (SECURITY-AUDIT-4-muse.md).
 *
 * F1 project deletion must erase every person row in that project while leaving a clashing project
 *    untouched (messages, delivery events, outbox bodies, install events, suppression history).
 * F2 hosted token pages are rate-limited per IP + project and answer a friendly 429.
 * F3 JSON/form bodies are capped before parsing and answer 413 payload_too_large.
 * F4 dashboard retention prunes mail_outbox on the same window as messages/events.
 * F5 a stale re-confirm link cannot resurrect an unsubscribed or pending subscriber.
 * F6 the email preview sanitizer strips active elements, event handlers and unsafe URLs.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import {
  addSuppression,
  getHashedSuppression,
  getSuppression,
  isSuppressed,
  runDashboardRetention,
  scope,
} from "../src/data";
import { runCron } from "../src/cron";
import { createProjectApiKey } from "../src/send-api";
import { createValidatedCategory } from "../src/email-config";
import {
  JSON_BODY_CONTENT_MAX_BYTES,
  JSON_BODY_LARGE_MAX_BYTES,
  JSON_BODY_MAX_BYTES,
  JSON_BODY_SMALL_MAX_BYTES,
  readJson,
} from "../src/http";
import { newReconfirmToken, nonceHash } from "../src/tokens";
// @ts-expect-error -- plain JS module without type declarations
import { sanitizePreviewTree } from "../public/admin/preview-sanitize.js";
import { createClashContext } from "./clash-helpers";
import { setupTestDb } from "./helpers";

const T1 = "2026-12-10T10:00:00.000Z";

let seq = 0;
function uuid(prefix: string): string {
  seq += 1;
  return `${prefix}-${String(seq).padStart(12, "0")}`;
}

async function insertMessage(opts: {
  projectId: string;
  subscriberId: string | null;
  to: string;
  id?: string;
  createdAt?: string;
}): Promise<string> {
  const id = opts.id ?? uuid("msg");
  const created = opts.createdAt ?? T1;
  const domain = opts.to.slice(opts.to.lastIndexOf("@") + 1).toLowerCase();
  await env.DB.prepare(
    `INSERT INTO messages (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
       idempotency_key, remote_id, status, error, attempts, to_address, subject, to_domain, handed_at, delivered_at, last_event_at, created_at, updated_at)
     VALUES (?, ?, 'updates', NULL, ?, 'news', 'outbox-default', ?, NULL, 'delivered', NULL, 1, ?, 'Hello', ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      opts.projectId,
      opts.subscriberId,
      `idem-${id}`,
      opts.to,
      domain,
      created,
      created,
      created,
      created,
      created,
    )
    .run();
  return id;
}

async function insertEvent(opts: { projectId: string; messageId: string; to?: string }): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO delivery_events (connection_id, project_id, message_id, type, bounce_kind, detail, created_at) VALUES ('outbox-default', ?, ?, 'delivered', NULL, 'detail', ?)",
  )
    .bind(opts.projectId, opts.messageId, T1)
    .run();
}

async function insertSuppressionHistory(projectId: string, email: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO config_history (project_id, entity, entity_id, before_json, after_json, changed_at) VALUES (?, 'suppression', ?, NULL, NULL, ?)",
  )
    .bind(projectId, email, T1)
    .run();
}

async function countSuppressionHistory(projectId: string, email: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM config_history WHERE project_id = ? AND entity = 'suppression' AND lower(entity_id) = ?",
  )
    .bind(projectId, email.toLowerCase())
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function countRows(table: string, projectId: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`)
    .bind(projectId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function countInstallEvents(projectId: string, installId: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM install_events WHERE project_id = ? AND install_id = ?",
  )
    .bind(projectId, installId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function insertReconfirm(opts: {
  projectId: string;
  campaignId: string;
  subscriberId: string;
  email: string;
  tokenHash: string;
  deadlineAt?: string;
}): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO reconfirm_campaigns
         (project_id, id, subject, body_md, deadline_days, deadline_at, auto_unsubscribe, status,
          total, sent_count, confirmed_count, unsubscribed_count, created_at, updated_at)
       VALUES (?, ?, 'Keep in touch?', 'Body', 14, ?, 0, 'sent', 1, 1, 0, 0, ?, ?)`,
    ).bind(opts.projectId, opts.campaignId, opts.deadlineAt ?? "2027-01-01T00:00:00.000Z", T1, T1),
    env.DB.prepare(
      `INSERT INTO reconfirm_recipients
         (project_id, campaign_id, subscriber_id, email, token_hash, status, sent_at)
       VALUES (?, ?, ?, ?, ?, 'sent', ?)`,
    ).bind(opts.projectId, opts.campaignId, opts.subscriberId, opts.email, opts.tokenHash, T1),
  ]);
}

describe("security audit 4 F1: deleting a subscriber erases that project's person data", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  it("admin delete removes messages, delivery events, outbox, install events and suppression history, and leaves project B intact", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const { projectA: a, projectB: b, sharedEmail: email, sharedSubscriberId: subId, sharedInstallId: installId } =
      ctx.fixture;

    const msgA = await insertMessage({ projectId: a, subscriberId: subId, to: email });
    const msgB = await insertMessage({ projectId: b, subscriberId: subId, to: email });
    await insertEvent({ projectId: a, messageId: msgA });
    await insertEvent({ projectId: b, messageId: msgB });

    await ctx.scopeA.insertOutbox([
      {
        id: `outbox-a-${Date.now()}`,
        categoryId: "updates",
        to: email,
        from: "news@example.com",
        subject: "Alpha",
        html: "<p>Alpha</p>",
        text: "Alpha",
        createdAt: T1,
      },
    ]);
    await ctx.scopeB.insertOutbox([
      {
        id: `outbox-b-${Date.now()}`,
        categoryId: "updates",
        to: email,
        from: "news@example.com",
        subject: "Beta",
        html: "<p>Beta</p>",
        text: "Beta",
        createdAt: T1,
      },
    ]);
    await addSuppression(env, email, "manual", a);
    await insertSuppressionHistory(a, email);
    await insertSuppressionHistory(b, email);

    const res = await ctx.adminFetch(`/api/admin/projects/${a}/subscribers/${subId}`, { method: "DELETE" });
    expect(res.status).toBe(200);

    // The per-person export for the deleted project is empty.
    const exported = await ctx.scopeA.exportPerson(email);
    expect(exported.subscriber).toBeNull();
    expect(exported.messages).toHaveLength(0);
    expect(exported.delivery_events).toHaveLength(0);
    expect(exported.install_events).toHaveLength(0);
    expect(exported.outbox).toHaveLength(0);
    expect(exported.suppressions).toHaveLength(0);
    expect(exported.has_data).toBe(false);

    expect(await countRows("messages", a)).toBe(0);
    expect(await countRows("delivery_events", a)).toBe(0);
    expect(await countRows("mail_outbox", a)).toBe(0);
    expect(await countRows("install_events", a)).toBe(0);
    expect(await countSuppressionHistory(a, email)).toBe(0);

    // Project B's rows (same email, same ids) are untouched.
    expect(await countRows("messages", b)).toBe(1);
    expect(await countRows("delivery_events", b)).toBe(1);
    expect(await countRows("mail_outbox", b)).toBe(1);
    expect(await countRows("install_events", b)).toBe(1);
    expect(await countSuppressionHistory(b, email)).toBe(1);
    expect((await ctx.scopeB.subscriberById(subId))?.name).toBe("Beta Project Reader");
    // Project B still holds the address, so the suppression stays in plain text but is detached
    // from project A (it no longer exports from A) and keeps protecting B.
    expect((await getSuppression(env, email))?.project_id).toBeNull();
    expect(await isSuppressed(env, email)).toBe(true);
  });

  it("leaves instance-level and other-project suppression rows alone", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const { projectA: a, projectB: b, sharedEmail: email, sharedSubscriberId: subId } = ctx.fixture;
    const other = "owned-by-b@example.com";
    await addSuppression(env, email, "manual", null);
    await addSuppression(env, other, "complaint", b);

    const res = await ctx.adminFetch(`/api/admin/projects/${a}/subscribers/${subId}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect((await getSuppression(env, email))?.project_id).toBeNull();
    expect((await getSuppression(env, other))?.project_id).toBe(b);
    expect(await getHashedSuppression(env, email)).toBeNull();
  });

  it("deleting the last copy removes the address suppression row and keeps only a keyed hash", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const a = ctx.fixture.projectA;
    const email = "last-copy@example.com";
    const subId = "cccccccc-1111-4111-8111-111111111111";

    await ctx.scopeA.createSubscriber({
      id: subId,
      email,
      name: "Last Copy",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: T1,
      consentAt: T1,
      at: T1,
    });
    await addSuppression(env, email, "bounce", a);
    await insertSuppressionHistory(a, email);

    const res = await ctx.adminFetch(`/api/admin/projects/${a}/subscribers/${subId}`, { method: "DELETE" });
    expect(res.status).toBe(200);

    const plain = await env.DB.prepare("SELECT 1 AS hit FROM suppressions WHERE email = ?")
      .bind(email)
      .first<{ hit: number }>();
    expect(plain).toBeNull();
    expect(await countSuppressionHistory(a, email)).toBe(0);
    const hashed = await getHashedSuppression(env, email);
    expect(hashed?.reason).toBe("bounce");
    expect(await isSuppressed(env, email)).toBe(true);

    const exported = await ctx.scopeA.exportPerson(email);
    expect(exported.has_data).toBe(false);
    expect(exported.suppressions).toHaveLength(0);
  });

  it("cron pending clean-up erases outbox bodies, messages, delivery events and install events only in that project", async () => {
    const ctx = await createClashContext();
    const a = ctx.fixture.projectA;
    const b = ctx.fixture.projectB;
    const subId = "dddddddd-1111-4111-8111-111111111111";
    const installId = "inst-expired-audit4";
    const email = "expired-audit4@example.com";

    for (const [projectId, expiry] of [
      [a, "2026-12-01T00:00:00.000Z"],
      [b, "2027-01-01T00:00:00.000Z"],
    ] as const) {
      await scope(env, projectId).createSubscriber({
        id: subId,
        email,
        name: "Expired",
        status: "pending",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: "hash",
        confirmExpiresAt: expiry,
        at: T1,
      });
      await scope(env, projectId).linkInstall(installId, subId, "linux", "1.0.0", "stable", T1);
      await scope(env, projectId).insertOutbox([
        {
          id: `expired-${projectId}`,
          categoryId: "system",
          to: email,
          from: "news@example.com",
          subject: "Confirm",
          html: "<p>confirm</p>",
          text: "confirm",
          createdAt: T1,
        },
      ]);
      const messageId = await insertMessage({ projectId, subscriberId: subId, to: email });
      await insertEvent({ projectId, messageId });
    }

    await addSuppression(env, email, "bounce", a);

    const cron = await runCron(env, { nowMs: Date.parse("2026-12-15T00:00:00.000Z") });
    expect(cron.deletedPending).toBe(1);

    expect(await ctx.scopeA.subscriberById(subId)).toBeNull();
    expect(await countRows("mail_outbox", a)).toBe(0);
    expect(await countRows("messages", a)).toBe(0);
    expect(await countRows("delivery_events", a)).toBe(0);
    expect(await countInstallEvents(a, installId)).toBe(0);

    expect((await ctx.scopeB.subscriberById(subId))?.status).toBe("pending");
    expect(await countRows("mail_outbox", b)).toBe(1);
    expect(await countRows("messages", b)).toBe(1);
    expect(await countRows("delivery_events", b)).toBe(1);
    expect(await countInstallEvents(b, installId)).toBe(1);
    // B still has the address (pending), so A's suppression row is detached, not dropped.
    expect((await getSuppression(env, email))?.project_id).toBeNull();
    expect((await ctx.scopeA.exportPerson(email)).has_data).toBe(false);
  });

  it("cron pending clean-up replaces the last copy's suppression row with a hash", async () => {
    const ctx = await createClashContext();
    const a = ctx.fixture.projectA;
    const email = "expired-only-a@example.com";
    const subId = "dddddddd-2222-4222-8222-222222222222";
    await ctx.scopeA.createSubscriber({
      id: subId,
      email,
      name: "Expired",
      status: "pending",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: "hash",
      confirmExpiresAt: "2026-12-01T00:00:00.000Z",
      at: T1,
    });
    await addSuppression(env, email, "bounce", a);

    const cron = await runCron(env, { nowMs: Date.parse("2026-12-15T00:00:00.000Z") });
    expect(cron.deletedPending).toBe(1);
    expect(await getSuppression(env, email)).toBeNull();
    expect((await getHashedSuppression(env, email))?.reason).toBe("bounce");
    expect(await isSuppressed(env, email)).toBe(true);
  });
});

describe("security audit 4 F2: hosted token pages are rate-limited", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  it("answers a friendly 429 with Retry-After once a manage POST bucket is exhausted", async () => {
    const ip = { "cf-connecting-ip": "198.51.100.21" };
    const ctx = await createClashContext();
    let limited: Response | null = null;
    for (let i = 0; i < 40; i++) {
      const res = await ctx.fetchA("/subscribe/manage", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...ip },
        body: "t=not-a-real-token",
      });
      if (res.status === 429) {
        limited = res;
        break;
      }
    }
    expect(limited).not.toBeNull();
    expect(limited!.headers.get("content-type")).toContain("text/html");
    expect(limited!.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(await limited!.text()).toContain("Too many requests");
  });

  it("keeps one-click unsubscribe POSTs generous for shared mail-provider egress IPs", async () => {
    const ip = { "cf-connecting-ip": "198.51.100.22" };
    const ctx = await createClashContext();
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) {
      const res = await ctx.fetchA("/subscribe/unsubscribe", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...ip },
        body: "t=not-a-real-token",
      });
      statuses.push(res.status);
    }
    expect(statuses).not.toContain(429);
    expect(statuses.every((s) => s === 400)).toBe(true);
  });

  it("counts per project: exhausting project A's bucket does not limit project B for the same IP", async () => {
    const ip = { "cf-connecting-ip": "198.51.100.24" };
    const ctx = await createClashContext();
    let statusA = 0;
    for (let i = 0; i < 70 && statusA !== 429; i++) {
      statusA = (await ctx.fetchA("/subscribe/confirm?t=bad", { headers: ip })).status;
    }
    expect(statusA).toBe(429);
    expect((await ctx.fetchB("/subscribe/confirm?t=bad", { headers: ip })).status).not.toBe(429);
    // A different IP is not affected by the first one's bucket either.
    const other = await ctx.fetchA("/subscribe/confirm?t=bad", { headers: { "cf-connecting-ip": "198.51.100.25" } });
    expect(other.status).not.toBe(429);
  });

  it("rate-limits the hosted subscribe GET page at the config tier", async () => {
    const ip = { "cf-connecting-ip": "198.51.100.23" };
    const ctx = await createClashContext();
    let status = 0;
    for (let i = 0; i < 125 && status !== 429; i++) {
      const res = await ctx.fetchA("/subscribe", { headers: ip });
      status = res.status;
    }
    expect(status).toBe(429);
  });
});

describe("security audit 4 F3: request bodies are capped before parsing", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  it("exposes the documented caps and rejects oversized JSON in readJson", async () => {
    expect(JSON_BODY_SMALL_MAX_BYTES).toBe(64 * 1024);
    expect(JSON_BODY_MAX_BYTES).toBe(256 * 1024);
    expect(JSON_BODY_CONTENT_MAX_BYTES).toBe(1024 * 1024);
    expect(JSON_BODY_LARGE_MAX_BYTES).toBe(8 * 1024 * 1024);

    const big = new Request("https://example.com/api/admin/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(200_000) }),
    });
    await expect(readJson(big, JSON_BODY_SMALL_MAX_BYTES)).rejects.toThrow("payload_too_large");

    const accepted = new Request("https://example.com/api/admin/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ html: "x".repeat(1_000_000) }),
    });
    const parsed = await readJson(accepted, JSON_BODY_LARGE_MAX_BYTES);
    expect(parsed).not.toBeNull();

    // A declared Content-Length over the cap is refused before the body is read.
    const declared = new Request("https://example.com/api/admin/x", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(JSON_BODY_MAX_BYTES + 1) },
      body: "{}",
    });
    await expect(readJson(declared)).rejects.toThrow("payload_too_large");
  });

  it("never reads JSON from a text/plain body (no cross-site form CSRF through the cap)", async () => {
    const req = new Request("https://example.com/api/admin/x", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ password: "x" }),
    });
    expect(await readJson(req)).toBeNull();
    const form = new Request("https://example.com/p/x/subscribe/confirm", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "t=abc&choice=yes",
    });
    expect(await readJson(form)).toEqual({ t: "abc", choice: "yes" });
  });

  it("answers 413 on an oversized send API body", async () => {
    const ctx = await createClashContext();
    await createValidatedCategory(env, ctx.fixture.projectA, {
      id: "receipts",
      type: "transactional",
      label: "Receipts",
      description: "Payment receipts",
      priority: "immediate",
    });
    const keyRes = await createProjectApiKey(env, ctx.fixture.projectA, { label: "Big", categories: ["receipts"] });
    expect(keyRes.ok).toBe(true);
    if (!keyRes.ok) return;
    const res = await ctx.fetchA("/v1/send", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyRes.key}` },
      body: JSON.stringify({ to: "a@example.com", pad: "x".repeat(JSON_BODY_CONTENT_MAX_BYTES + 10) }),
    });
    expect(res.status).toBe(413);
  });

  it("answers 413 on an oversized unauthenticated admin login body", async () => {
    const res = await SELF.fetch("https://example.com/api/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "", pad: "x".repeat(200_000) }),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ ok: false, error: "payload_too_large" });
  });

  it("answers 413 on an oversized admin write body and on a normal-size one still parses", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const projectId = ctx.fixture.projectA;

    const big = await ctx.adminFetch(`/api/admin/projects/${projectId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Alpha", pad: "x".repeat(300_000) }),
    });
    expect(big.status).toBe(413);

    const small = await ctx.adminFetch(`/api/admin/projects/${projectId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Alpha Renamed" }),
    });
    expect(small.status).not.toBe(413);
  });
});

describe("security audit 4 F4: retention prunes stored outbox bodies", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  it("deletes outbox rows older than the retention window and reports the count", async () => {
    const ctx = await createClashContext();
    await ctx.scopeA.insertOutbox([
      {
        id: "outbox-old-audit4",
        categoryId: "updates",
        to: "old@example.com",
        from: "news@example.com",
        subject: "Old",
        html: "<p>old</p>",
        text: "old",
        createdAt: "2020-01-01T00:00:00.000Z",
      },
      {
        id: "outbox-new-audit4",
        categoryId: "updates",
        to: "new@example.com",
        from: "news@example.com",
        subject: "New",
        html: "<p>new</p>",
        text: "new",
        createdAt: "2026-12-14T00:00:00.000Z",
      },
    ]);

    const result = await runDashboardRetention(env, { nowIso: "2026-12-15T00:00:00.000Z" });
    expect(result.retention_days).toBe(90);
    expect(result.outbox_deleted).toBe(1);
    expect(await ctx.scopeA.getOutboxItem("outbox-old-audit4")).toBeNull();
    expect(await ctx.scopeA.getOutboxItem("outbox-new-audit4")).not.toBeNull();
  });
});

describe("security audit 4 F5: a stale re-confirm link cannot change a non-subscribed person", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  async function seed(projectId: string, status: "subscribed" | "unsubscribed" | "pending") {
    const subId = "eeeeeeee-1111-4111-8111-111111111111";
    const campaignId = "eeeeeeee-2222-4222-8222-222222222222";
    const email = "reconfirm-audit4@example.com";
    const nonce = `nonce-audit4-${projectId}-1234567890`;
    const db = scope(env, projectId);
    await db.createSubscriber({
      id: subId,
      email,
      name: "Reconfirm",
      status,
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: T1,
      consentMethod: "single_opt_in",
      consentAt: T1,
      at: T1,
    });
    await insertReconfirm({
      projectId,
      campaignId,
      subscriberId: subId,
      email,
      tokenHash: await nonceHash(nonce),
    });
    return {
      subId,
      email,
      token: await newReconfirmToken(env, projectId, campaignId, subId, nonce),
    };
  }

  it("leaves an unsubscribed subscriber unsubscribed and leaves project B untouched", async () => {
    const ctx = await createClashContext();
    const a = ctx.fixture.projectA;
    const b = ctx.fixture.projectB;
    const seeded = await seed(a, "unsubscribed");
    const bSeed = await seed(b, "subscribed");

    const res = await ctx.fetchA("/subscribe/reconfirm", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `t=${encodeURIComponent(seeded.token)}`,
    });
    expect(res.status).toBe(400);

    const after = await ctx.scopeA.subscriberById(seeded.subId);
    expect(after?.status).toBe("unsubscribed");
    expect(after?.consent_method).toBe("single_opt_in");

    const bAfter = await ctx.scopeB.subscriberById(bSeed.subId);
    expect(bAfter?.status).toBe("subscribed");
    expect(bAfter?.consent_method).toBe("single_opt_in");
  });

  it("does not promote a pending subscriber on a stale link, but still confirms a subscribed one", async () => {
    const ctx = await createClashContext();
    const a = ctx.fixture.projectA;
    const seeded = await seed(a, "pending");

    const blocked = await ctx.fetchA("/subscribe/reconfirm", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `t=${encodeURIComponent(seeded.token)}`,
    });
    expect(blocked.status).toBe(400);
    expect((await ctx.scopeA.subscriberById(seeded.subId))?.status).toBe("pending");

    await env.DB.prepare(
      "UPDATE subscribers SET status = 'subscribed' WHERE project_id = ? AND id = ?",
    )
      .bind(a, seeded.subId)
      .run();

    const confirmed = await ctx.fetchA("/subscribe/reconfirm", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `t=${encodeURIComponent(seeded.token)}`,
    });
    expect(confirmed.status).toBe(200);
    const after = await ctx.scopeA.subscriberById(seeded.subId);
    expect(after?.status).toBe("subscribed");
    expect(after?.consent_method).toBe("double_opt_in");
  });
});

describe("security audit 4 F5: re-confirm link bound to its issue-time state", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  it("refuses a link issued before an unsubscribe even after an admin set the row back to subscribed", async () => {
    const ctx = await createClashContext();
    const a = ctx.fixture.projectA;
    const subId = "ffffffff-1111-4111-8111-111111111111";
    const campaignId = "ffffffff-2222-4222-8222-222222222222";
    const nonce = "nonce-audit4-stale-unsub-1234567890";
    await ctx.scopeA.createSubscriber({
      id: subId,
      email: "stale-unsub@example.com",
      name: "Stale",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: T1,
      consentMethod: "single_opt_in",
      consentAt: T1,
      at: T1,
    });
    await insertReconfirm({
      projectId: a,
      campaignId,
      subscriberId: subId,
      email: "stale-unsub@example.com",
      tokenHash: await nonceHash(nonce),
    });
    await env.DB.prepare(
      "UPDATE subscribers SET status = 'subscribed', unsubscribed_at = ? WHERE project_id = ? AND id = ?",
    )
      .bind("2026-12-11T00:00:00.000Z", a, subId)
      .run();
    expect(await ctx.scopeA.confirmReconfirmRecipient(campaignId, subId, "2026-12-12T00:00:00.000Z")).toBe(
      "blocked",
    );
    expect((await ctx.scopeA.subscriberById(subId))?.consent_method).toBe("single_opt_in");
  });

  it("reports already-confirmed, without changes, for a person who became double opt-in another way", async () => {
    const ctx = await createClashContext();
    const a = ctx.fixture.projectA;
    const subId = "ffffffff-3333-4333-8333-333333333333";
    const campaignId = "ffffffff-4444-4444-8444-444444444444";
    await ctx.scopeA.createSubscriber({
      id: subId,
      email: "now-double@example.com",
      name: "Double",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: T1,
      consentMethod: "double_opt_in",
      consentAt: T1,
      at: T1,
    });
    await insertReconfirm({
      projectId: a,
      campaignId,
      subscriberId: subId,
      email: "now-double@example.com",
      tokenHash: "unused",
    });
    expect(await ctx.scopeA.confirmReconfirmRecipient(campaignId, subId, "2026-12-12T00:00:00.000Z")).toBe(
      "already",
    );
    expect((await ctx.scopeA.getReconfirmRecipient(campaignId, subId))?.status).toBe("sent");
  });
});

describe("security audit 4 F6: email preview sanitizer hardening", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  function fakeTree(html: string) {
    // Minimal DOM stand-in for sanitizePreviewTree: enough for querySelectorAll("*"), attributes,
    // remove() and removeAttribute(). Attributes are parsed from a tiny HTML-ish string.
    interface Attr {
      name: string;
      value: string;
    }
    class Node {
      localName: string;
      attributes: Attr[] = [];
      children: Node[] = [];
      parent: Node | null = null;

      constructor(localName: string, attrs: Record<string, string> = {}) {
        this.localName = localName;
        for (const [name, value] of Object.entries(attrs)) this.attributes.push({ name, value });
      }

      append(child: Node): Node {
        child.parent = this;
        this.children.push(child);
        return child;
      }

      removeAttribute(name: string): void {
        this.attributes = this.attributes.filter((attr) => attr.name !== name);
      }

      remove(): void {
        if (!this.parent) return;
        this.parent.children = this.parent.children.filter((child) => child !== this);
        this.parent = null;
      }

      querySelectorAll(): Node[] {
        const out: Node[] = [];
        const walk = (node: Node): void => {
          for (const child of node.children) {
            out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      }
    }

    const root = new Node("body");
    const add = (tag: string, attrs: Record<string, string> = {}, parent: Node = root): Node =>
      parent.append(new Node(tag, attrs));
    const make = (tag: string, attrs: Record<string, string> = {}): Node => new Node(tag, attrs);
    void html;
    return { root, add, make };
  }

  it("drops active elements and unsafe attributes while keeping legitimate email markup", () => {
    const { root, add, make } = fakeTree("");
    const script = add("script");
    add("img", { src: "https://example.com/x.png", onerror: "alert(1)" });
    add("a", { href: "javascript:alert(1)" });
    add("a", { href: "data:text/html,<script>" });
    add("a", { href: "data:image/png;base64,AAA" });
    add("a", { "xlink:href": "javascript:alert(1)" });
    add("iframe", { srcdoc: "<script>alert(1)</script>" });
    add("object");
    add("embed");
    add("form", { action: "https://evil.example" });
    add("base", { href: "https://evil.example/" });
    add("meta", { "http-equiv": "refresh", content: "0;url=https://evil.example" });
    add("link", { rel: "import", href: "https://evil.example/x" });
    add("svg", { onload: "alert(1)" });
    add("svg").append(make("foreignobject"));
    add("a", { href: "java\tscript:alert(1)" });
    add("a", { href: " \nJaVaScRiPt:alert(1)" });
    add("img", { src: "data:image/png;base64,AAA" });
    add("img", { src: "data:image/svg+xml,<svg onload=alert(1)>" });
    add("button", { formaction: "javascript:alert(1)" });
    add("animate", { attributeName: "href", to: "javascript:alert(1)" });
    add("set", { attributeName: "href", to: "javascript:alert(1)" });
    add("div", { style: "color: red" });
    add("div", { style: "background: url(javascript:alert(1))" });
    add("div", { style: "width: expression(alert(1))" });
    const keep = add("p", { align: "center" });
    keep.append(make("strong"));
    add("style");

    // @ts-expect-error -- plain JS module without type declarations
    sanitizePreviewTree(root);

    const all = root.querySelectorAll();
    const tags = all.map((n: { localName: string }) => n.localName);
    for (const dropped of [
      "script",
      "iframe",
      "object",
      "embed",
      "form",
      "base",
      "meta",
      "link",
      "foreignobject",
      "animate",
      "set",
    ]) {
      expect(tags).not.toContain(dropped);
    }
    expect(script.parent).toBeNull();

    const byTag = (tag: string) => all.filter((n: { localName: string }) => n.localName === tag);
    const img = byTag("img")[0] as { attributes: { name: string }[] };
    expect(img.attributes.map((a) => a.name)).toEqual(["src"]);

    const hrefs = byTag("a").map((n: { attributes: { name: string; value: string }[] }) =>
      Object.fromEntries(n.attributes.map((a) => [a.name, a.value])),
    );
    expect(hrefs.some((attrs: Record<string, string>) => attrs.href === "javascript:alert(1)")).toBe(false);
    expect(hrefs.some((attrs: Record<string, string>) => attrs.href?.startsWith("data:text/html"))).toBe(false);
    expect(hrefs.some((attrs: Record<string, string>) => attrs["xlink:href"])).toBe(false);
    expect(hrefs.some((attrs: Record<string, string>) => /script/i.test(attrs.href ?? ""))).toBe(false);
    // data:image/... stays only where an inline image is loaded, never as a link target, and never SVG.
    expect(hrefs.some((attrs: Record<string, string>) => attrs.href?.startsWith("data:"))).toBe(false);
    const imgSrcs = byTag("img").map((n: { attributes: { name: string; value: string }[] }) =>
      n.attributes.find((a) => a.name === "src")?.value,
    );
    expect(imgSrcs).toContain("data:image/png;base64,AAA");
    expect(imgSrcs.some((v: string | undefined) => v?.includes("svg"))).toBe(false);
    const button = byTag("button")[0] as { attributes: { name: string }[] };
    expect(button.attributes).toHaveLength(0);

    const styles = byTag("div").map((n: { attributes: { name: string; value: string }[] }) =>
      n.attributes.find((a) => a.name === "style")?.value,
    );
    expect(styles).toContain("color: red");
    expect(styles).not.toContain("background: url(javascript:alert(1))");
    expect(styles).not.toContain("width: expression(alert(1))");
    expect(byTag("style")).toHaveLength(1);
    expect(byTag("p")[0]?.attributes.map((a: { name: string }) => a.name)).toEqual(["align"]);
  });
});
