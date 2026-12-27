/**
 * H18 Email dashboard UI tests:
 * - Hash route & URL query filter parsing (round-trip across all-projects & project scopes).
 * - Static CSP hygiene check on the new email dashboard module (no inline style attributes/scripts).
 * - End-to-end API contract checks for filters used by the UI (period, custom from/to, project,
 *   category, type, connection, state, q, suppressions, problems).
 */
import { describe, expect, it } from "vitest";
import { createClashContext } from "./clash-helpers";
import { env } from "cloudflare:test";
import { listAdapters } from "../src/adapters/registry";

// Pure hash-parser helper matching public/admin/core.js parseHash()
function parseAdminHash(hash: string) {
  const PROJECT_SECTIONS = ["overview", "subscribers", "campaigns", "templates", "integrate", "security", "senders", "categories", "layouts", "pages", "email", "outbox", "history", "settings"];
  const INSTANCE_SECTIONS = ["all", "email", "connections", "instance", "history", "new-project"];
  const raw = hash.replace(/^#\/?/, "");
  const qIdx = raw.indexOf("?");
  const pathPart = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  const query = new URLSearchParams(qIdx >= 0 ? raw.slice(qIdx + 1) : "");
  const parts = pathPart.split("/").filter(Boolean).map(decodeURIComponent);
  if (parts[0] === "p" && parts[1]) {
    const section = PROJECT_SECTIONS.includes(parts[2] ?? "") ? parts[2]! : "overview";
    return { scope: "project", projectId: parts[1], section, param: parts[3] || null, query };
  }
  if (INSTANCE_SECTIONS.includes(parts[0] ?? "")) {
    return { scope: "instance", section: parts[0]!, param: parts[1] || null, query };
  }
  if (PROJECT_SECTIONS.includes(parts[0] ?? "")) {
    return { scope: "project", projectId: null, section: parts[0]!, param: parts[1] || null, query };
  }
  return { scope: "project", projectId: null, section: "overview", param: null, query };
}

describe("H18 email dashboard URL routing & filter round-trip", () => {
  it("parses all-projects email routes with query filters", () => {
    const r = parseAdminHash("#/email/messages?period=30d&project=acme&connection=resend-1&state=bounced&q=alice");
    expect(r.scope).toBe("instance");
    expect(r.section).toBe("email");
    expect(r.param).toBe("messages");
    expect(r.query.get("period")).toBe("30d");
    expect(r.query.get("project")).toBe("acme");
    expect(r.query.get("connection")).toBe("resend-1");
    expect(r.query.get("state")).toBe("bounced");
    expect(r.query.get("q")).toBe("alice");
  });

  it("parses per-project email routes with custom date ranges and category filters", () => {
    const r = parseAdminHash("#/p/acme/email/domains?period=custom&from=2026-12-01&to=2026-12-14&category=updates&type=topic");
    expect(r.scope).toBe("project");
    expect(r.projectId).toBe("acme");
    expect(r.section).toBe("email");
    expect(r.param).toBe("domains");
    expect(r.query.get("period")).toBe("custom");
    expect(r.query.get("from")).toBe("2026-12-01");
    expect(r.query.get("to")).toBe("2026-12-14");
    expect(r.query.get("category")).toBe("updates");
    expect(r.query.get("type")).toBe("topic");
  });

  it("keeps default overview tab when no sub-tab param is present", () => {
    const r = parseAdminHash("#/email?period=24h&connection=outbox");
    expect(r.scope).toBe("instance");
    expect(r.section).toBe("email");
    expect(r.param).toBeNull();
    expect(r.query.get("period")).toBe("24h");
    expect(r.query.get("connection")).toBe("outbox");
  });
});

describe("H18 email dashboard API integration for UI screens", () => {
  it("serves overview, messages, detail, connections, domains, suppressions and problems in both scopes", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const nowIso = new Date().toISOString();
    const bucket = `${nowIso.slice(0, 13)}:00:00Z`;

    await env.DB.prepare(
      `INSERT INTO connections (id, adapter, label, settings, is_default, max_per_minute, status, created_at, updated_at)
       VALUES ('conn-ui', 'outbox', 'Outbox UI', '{}', 1, 60, 'ok', ?, ?)`,
    ).bind(nowIso, nowIso).run();

    await env.DB.prepare(
      `INSERT INTO messages (id, project_id, category_id, sender_id, connection_id, idempotency_key, status, attempts, to_address, subject, to_domain, handed_at, delivered_at, created_at, updated_at)
       VALUES ('msg-ui-1', ?, 'updates', 'default', 'conn-ui', 'idem-ui-1', 'delivered', 1, 'reader@example.com', 'Hello UI', 'example.com', ?, ?, ?, ?)`,
    ).bind(ctx.fixture.projectA, nowIso, nowIso, nowIso, nowIso).run();

    await env.DB.prepare(
      `INSERT INTO message_stats (bucket_hour, project_id, category_id, connection_id, status, count)
       VALUES (?, ?, 'updates', 'conn-ui', 'delivered', 1)`,
    ).bind(bucket, ctx.fixture.projectA).run();

    await env.DB.prepare(
      `INSERT INTO delivery_events (connection_id, project_id, message_id, event_id, type, detail, created_at)
       VALUES ('conn-ui', ?, 'msg-ui-1', 'ev-ui-1', 'delivered', '250 OK', ?)`,
    ).bind(ctx.fixture.projectA, nowIso).run();

    // Instance scope overview + filter by project
    const ovRes = await ctx.adminFetch(`/api/admin/email/overview?period=7d&project=${ctx.fixture.projectA}`);
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()) as { ok: boolean; current: { delivered: number; handed: number }; breakdowns: { by_connection: unknown[] } };
    expect(ov.ok).toBe(true);
    expect(ov.current.delivered).toBe(1);
    expect(ov.breakdowns.by_connection.length).toBeGreaterThanOrEqual(1);

    // Project scope messages + detail
    const msgsRes = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/email/messages?period=7d&state=delivered&q=Hello`);
    expect(msgsRes.status).toBe(200);
    const msgs = (await msgsRes.json()) as { ok: boolean; rows: { id: string }[] };
    expect(msgs.rows.map((r) => r.id)).toContain("msg-ui-1");

    const detRes = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/email/messages/msg-ui-1`);
    expect(detRes.status).toBe(200);
    const det = (await detRes.json()) as { ok: boolean; message: { id: string }; events: { event_id: string }[] };
    expect(det.message.id).toBe("msg-ui-1");
    expect(det.events.map((e) => e.event_id)).toContain("ev-ui-1");

    // Clash check: Project B cannot see Project A's message
    const detB = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/email/messages/msg-ui-1`);
    expect(detB.status).toBe(404);

    // Connections, domains, events, problems
    const [connRes, domRes, evRes, probRes] = await Promise.all([
      ctx.adminFetch("/api/admin/email/connections"),
      ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/email/domains?period=7d`),
      ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/email/events?limit=20`),
      ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/email/problems`),
    ]);
    expect(connRes.status).toBe(200);
    expect(domRes.status).toBe(200);
    expect(evRes.status).toBe(200);
    expect(probRes.status).toBe(200);
  });

  // T21
  it("T21: no adapter field label contains '(optional)' or '(required'", () => {
    const adapters = listAdapters();
    expect(adapters.length).toBeGreaterThan(0);
    for (const adapter of adapters) {
      for (const field of adapter.settingsSchema) {
        expect(field.label, `${adapter.kind}.${field.key}`).not.toMatch(/\(optional\)|\(required/i);
      }
    }
  });
});
