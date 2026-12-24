/**
 * Per-person export and deletion across projects (design/13-admin.md).
 *
 * Covers the export contents (grouped by project, no secrets), deletion completeness
 * (every table with an address column and every subscriber-keyed table), the hash-only
 * global suppression that still blocks a new signup, and the clash guarantees.
 */
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createClashContext, jsonPost } from "./clash-helpers";
import { getHashedSuppression, hashPersonEmail, isSuppressed, scope, sequenceScope } from "../src/data";

const AT = "2026-12-10T11:00:00.000Z";

/** Every current table with a column that stores an address, and that column. */
const EMAIL_TABLES: [table: string, column: string][] = [
  ["subscribers", "email"],
  ["suppressions", "email"],
  ["reconfirm_recipients", "email"],
  ["messages", "to_address"],
  ["mail_outbox", "to_address"],
];

/** Per-project tables keyed by subscriber id. */
const SUBSCRIBER_ID_TABLES = [
  "subscriber_platforms",
  "subscriber_installs",
  "install_signups",
  "subscriber_topics",
  "campaign_recipients",
  "sequence_enrollments",
  "sequence_pacing",
];

interface PersonExportProject {
  project_id: string;
  project_name: string;
  subscriber: { id: string; email: string; name: string | null; channel: string; consent_method: string };
  consent: { method: string; source: string; at: string | null };
  topics: { category_id: string; label: string | null }[];
  messages: { id: string; to_address: string }[];
  delivery_events: { message_id: string }[];
  sequence_enrollments: { sequence_id: string; sequence_name: string | null }[];
  sequence_pacing: { day: string; sent_count: number }[];
  reconfirm_recipients: { campaign_id: string; email: string }[];
  outbox: { id: string; to_address: string }[];
  suppressions: { email: string; project_id: string | null }[];
  platforms: { platform: string }[];
  installs: { install_id: string }[];
  install_events: { install_id: string }[];
}

interface PersonExportDocument {
  ok: boolean;
  format: string;
  email: string;
  projects: PersonExportProject[];
  global: { suppressions: { email: string }[]; hashed_suppression: { reason: string } | null };
  totals: Record<string, number>;
}

interface PersonEraseResponse {
  ok: boolean;
  deleted: boolean;
  found: boolean;
  note: string;
  email: string;
  projects: { project_id: string; counts: Record<string, number> }[];
  totals: Record<string, number>;
  suppression: { reason: string } | null;
  history: { entity: string; entity_id: string };
}

/** Seed one message + delivery event, one outbox item, a sequence enrollment, pacing, a reconfirm
 * recipient and a topic opt-out for the given subscriber. A second optional address is seeded too. */
async function seedPersonRows(
  projectId: string,
  email: string,
  subscriberId: string,
  extraEmail?: string,
): Promise<void> {
  const db = scope(env, projectId);

  const seedMessage = async (id: string, to: string, subId: string | null): Promise<void> => {
    await env.DB.prepare(
      `INSERT INTO messages
         (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
          idempotency_key, remote_id, status, error, attempts, to_address, subject, to_domain,
          handed_at, delivered_at, last_event_at, created_at, updated_at)
       VALUES (?, ?, 'updates', NULL, ?, 'news', 'outbox-default', ?, NULL, 'delivered', NULL, 1,
               ?, 'Hello', 'example.com', ?, ?, ?, ?, ?)`,
    )
      .bind(id, projectId, subId, `bydel:${projectId}:updates:${id}`, to, AT, AT, AT, AT, AT)
      .run();
    await env.DB.prepare(
      `INSERT INTO delivery_events
         (connection_id, project_id, message_id, event_id, type, bounce_kind, detail, created_at)
       VALUES ('outbox-default', ?, ?, NULL, 'delivered', NULL, 'ok', ?)`,
    )
      .bind(projectId, id, AT)
      .run();
  };

  await seedMessage(`msg-${projectId}-shared`, email, subscriberId);
  if (extraEmail) await seedMessage(`msg-${projectId}-other`, extraEmail, null);

  await db.insertOutbox([
    {
      id: `44444444-4444-4444-8444-44444444444${projectId === "alpha" ? "1" : "2"}`,
      categoryId: "updates",
      to: email,
      from: "News <news@example.com>",
      subject: `${projectId} outbox`,
      html: "<p>Hello</p>",
      text: "Hello",
      createdAt: AT,
    },
  ]);

  const seq = sequenceScope(env, projectId);
  await seq.createSequence({
    id: "seq-people",
    name: `${projectId} onboarding`,
    trigger: "manual",
    triggerFilter: null,
    exitChannels: null,
    allowReentry: false,
    status: "active",
    at: AT,
  });
  await seq.upsertEnrollment({
    sequenceId: "seq-people",
    subscriberId,
    runNumber: 1,
    nextDueAt: AT,
    startedAt: AT,
  });
  await env.DB.prepare(
    "INSERT INTO sequence_pacing (project_id, subscriber_id, day, sent_count) VALUES (?, ?, '2026-12-11', 1)",
  )
    .bind(projectId, subscriberId)
    .run();

  await db.createReconfirmCampaign({
    id: "rc-people",
    subject: "Still with us?",
    bodyMd: "Confirm",
    deadlineDays: 14,
    deadlineAt: "2026-12-31T00:00:00.000Z",
    autoUnsubscribe: false,
    status: "sent",
    total: 1,
    at: AT,
  });
  await db.addReconfirmRecipients("rc-people", [
    { subscriberId, email, tokenHash: "token-secret-xyz" },
  ]);

  await db.setSubscriberOptedOutTopics(subscriberId, ["updates"], AT);
  await db.startInstallSignup({
    installId: "inst-signed-up",
    signupId: crypto.randomUUID(),
    next: "check_email",
    channel: "stable",
    subscriberId,
    proven: false,
    at: AT,
  });
}

async function countRows(sql: string, ...args: unknown[]): Promise<number> {
  const row = await env.DB.prepare(sql).bind(...args).first<{ n: number }>();
  return row?.n ?? 0;
}

describe("Per-person export across projects", () => {
  it("returns everything stored about the address, grouped by project, without secrets or other addresses", async () => {
    const ctx = await createClashContext({ withAdmin: true, seedDefault: true });
    await env.DB.prepare("DELETE FROM suppression_hashes").run();
    const email = ctx.fixture.sharedEmail;

    await seedPersonRows(ctx.fixture.projectA, email, ctx.fixture.sharedSubscriberId, "other@example.com");
    await seedPersonRows(ctx.fixture.projectB, email, ctx.fixture.sharedSubscriberId);
    await ctx.scopeA.createSubscriber({
      id: "99999999-9999-4999-8999-999999999999",
      email: "other@example.com",
      name: "Other Reader",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: AT,
    });
    await env.DB.prepare(
      "INSERT INTO suppressions (email, reason, project_id, created_at) VALUES (?, 'manual', ?, ?)",
    )
      .bind(email, ctx.fixture.projectA, AT)
      .run();
    // A real confirm hash and a real reconfirm token hash must never be exported.
    await env.DB.prepare("UPDATE subscribers SET confirm_hash = 'confirm-secret-abc' WHERE project_id = ? AND email = ?")
      .bind(ctx.fixture.projectA, email)
      .run();

    const res = await ctx.adminFetch(`/api/admin/people/export?email=${encodeURIComponent(email)}`);
    expect(res.status).toBe(200);
    const raw = await res.text();
    const doc = JSON.parse(raw) as PersonExportDocument;

    expect(doc.ok).toBe(true);
    expect(doc.format).toBe("bydel-person-export-v1");
    expect(doc.email).toBe(email);
    expect(doc.projects.map((p) => p.project_id).sort()).toEqual([
      ctx.fixture.projectA,
      ctx.fixture.projectB,
      "default",
    ]);

    const alpha = doc.projects.find((p) => p.project_id === ctx.fixture.projectA)!;
    expect(alpha.project_name).toBe("Alpha");
    expect(alpha.subscriber.id).toBe(ctx.fixture.sharedSubscriberId);
    expect(alpha.subscriber.email).toBe(email);
    expect(alpha.subscriber.name).toBe("Alpha Reader");
    expect(alpha.subscriber.channel).toBe("stable");
    expect(alpha.consent.method).toBe("double_opt_in");
    expect(alpha.consent.source).toBe("website");
    expect(alpha.platforms.map((p) => p.platform)).toContain("linux");
    expect(alpha.installs.map((i) => i.install_id)).toContain(ctx.fixture.sharedInstallId);
    expect(alpha.install_events.map((e) => e.install_id)).toContain(ctx.fixture.sharedInstallId);
    expect(alpha.topics.map((t) => t.category_id)).toContain(ctx.fixture.sharedCategoryId);
    expect(alpha.messages.map((m) => m.to_address)).toEqual([email]);
    expect(alpha.delivery_events).toHaveLength(1);
    expect(alpha.sequence_enrollments).toHaveLength(1);
    expect(alpha.sequence_enrollments[0]!.sequence_name).toBe("alpha onboarding");
    expect(alpha.sequence_pacing).toEqual([{ day: "2026-12-11", sent_count: 1 }]);
    expect(alpha.reconfirm_recipients).toEqual([
      { project_id: ctx.fixture.projectA, campaign_id: "rc-people", subscriber_id: ctx.fixture.sharedSubscriberId, email, status: "pending", sent_at: null, confirmed_at: null, unsubscribed_at: null },
    ]);
    expect(alpha.outbox).toHaveLength(1);
    expect(alpha.suppressions).toEqual([
      { email, reason: "manual", project_id: ctx.fixture.projectA, created_at: AT },
    ]);

    const beta = doc.projects.find((p) => p.project_id === ctx.fixture.projectB)!;
    expect(beta.subscriber.name).toBe("Beta Project Reader");
    expect(beta.subscriber.channel).toBe("beta");
    expect(beta.messages.map((m) => m.to_address)).toEqual([email]);

    expect(doc.global.hashed_suppression).toBeNull();
    expect(doc.global.suppressions).toEqual([]);
    expect(doc.totals.subscribers).toBe(3);

    // Secrets and other people never appear.
    expect(raw).not.toContain("confirm-secret-abc");
    expect(raw).not.toContain("token-secret-xyz");
    expect(raw).not.toContain("other@example.com");
    expect(raw).not.toContain("Other Reader");
  });

  it("rejects a missing or malformed email", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    expect((await ctx.adminFetch("/api/admin/people/export")).status).toBe(400);
    expect((await ctx.adminFetch("/api/admin/people/export?email=not-an-email")).status).toBe(400);
  });
});

describe("Per-person deletion across projects", () => {
  it("erases the address in every project and leaves only a hash that blocks a new signup", async () => {
    const ctx = await createClashContext({ withAdmin: true, seedDefault: true });
    await env.DB.prepare("DELETE FROM suppression_hashes").run();
    const email = ctx.fixture.sharedEmail;

    await seedPersonRows(ctx.fixture.projectA, email, ctx.fixture.sharedSubscriberId, "other@example.com");
    await seedPersonRows(ctx.fixture.projectB, email, ctx.fixture.sharedSubscriberId);
    await ctx.scopeA.createSubscriber({
      id: "77777777-7777-4777-8777-777777777777",
      email: "other@example.com",
      name: "Other Reader",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: AT,
    });
    await env.DB.prepare(
      "INSERT INTO suppressions (email, reason, project_id, created_at) VALUES (?, 'manual', ?, ?)",
    )
      .bind(email, ctx.fixture.projectA, AT)
      .run();

    // Confirmation must repeat the address.
    const mismatch = await ctx.adminFetch(
      "/api/admin/people/delete",
      jsonPost({ email, confirm: "someone-else@example.com" }),
    );
    expect(mismatch.status).toBe(400);
    expect(await ctx.scopeA.subscriberByEmail(email)).not.toBeNull();

    const res = await ctx.adminFetch("/api/admin/people/delete", jsonPost({ email, confirm: email }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as PersonEraseResponse;
    expect(body.deleted).toBe(true);
    expect(body.found).toBe(true);
    expect(body.note).toContain("keyed hash");
    expect(body.note).toContain("never mailed again");
    expect(body.projects.map((p) => p.project_id).sort()).toEqual([
      ctx.fixture.projectA,
      ctx.fixture.projectB,
      "default",
    ]);
    expect(body.totals.subscribers).toBe(3);
    expect(body.suppression?.reason).toBe("manual");

    // 1. No table that stores an address has any row with it.
    for (const [table, column] of EMAIL_TABLES) {
      const n = await countRows(`SELECT COUNT(*) AS n FROM ${table} WHERE lower(${column}) = ?`, email);
      expect(n, `${table}.${column}`).toBe(0);
    }

    // 2. No subscriber-keyed row survives in any project.
    for (const projectId of [ctx.fixture.projectA, ctx.fixture.projectB, "default"]) {
      for (const table of SUBSCRIBER_ID_TABLES) {
        const n = await countRows(
          `SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ? AND subscriber_id = ?`,
          projectId,
          ctx.fixture.sharedSubscriberId,
        );
        expect(n, `${projectId}.${table}`).toBe(0);
      }
      const events = await countRows(
        "SELECT COUNT(*) AS n FROM install_events WHERE project_id = ? AND install_id = ?",
        projectId,
        ctx.fixture.sharedInstallId,
      );
      expect(events, `${projectId}.install_events`).toBe(0);
    }

    // 3. No history entry still carries the address; the erasure itself is in history by hash.
    const leakedHistory = await countRows(
      "SELECT COUNT(*) AS n FROM config_history WHERE before_json LIKE ? OR after_json LIKE ?",
      `%${email}%`,
      `%${email}%`,
    );
    expect(leakedHistory).toBe(0);
    const hash = await hashPersonEmail(env, email);
    const erasure = await env.DB.prepare(
      "SELECT entity, entity_id FROM config_history WHERE entity = 'person_erasure'",
    ).first<{ entity: string; entity_id: string }>();
    expect(erasure?.entity).toBe("person_erasure");
    expect(erasure?.entity_id).toBe(hash);

    // 4. Only a keyed hash remains, and it is not the address.
    const hashes = await env.DB.prepare("SELECT email_hash, reason FROM suppression_hashes").all<{
      email_hash: string;
      reason: string;
    }>();
    expect(hashes.results).toHaveLength(1);
    expect(hashes.results![0]!.email_hash).toBe(hash);
    expect(hashes.results![0]!.email_hash).not.toContain("@");
    expect(hashes.results![0]!.reason).toBe("manual");
    expect(await isSuppressed(env, email)).toBe(true);
    expect(await getHashedSuppression(env, email)).not.toBeNull();

    // 5. A new signup for the erased address is accepted silently but never stored.
    const signup = await ctx.fetchA("/v1/subscribe", jsonPost({ email }));
    expect(signup.status).toBe(200);
    expect(await ctx.scopeA.subscriberByEmail(email)).toBeNull();
    expect(await ctx.scopeB.subscriberByEmail(email)).toBeNull();
    expect(
      await countRows("SELECT COUNT(*) AS n FROM suppressions WHERE lower(email) = ?", email),
    ).toBe(0);

    // 6. A different address is untouched.
    expect((await ctx.scopeA.subscriberByEmail("other@example.com"))?.name).toBe("Other Reader");
    expect(
      await countRows("SELECT COUNT(*) AS n FROM messages WHERE lower(to_address) = ?", "other@example.com"),
    ).toBe(1);
  });

  it("is idempotent and reports a mistyped address as not found without storing it", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    await env.DB.prepare("DELETE FROM suppression_hashes").run();

    const first = await ctx.adminFetch(
      "/api/admin/people/delete",
      jsonPost({ email: "missing@example.com", confirm: "missing@example.com" }),
    );
    expect(first.status).toBe(200);
    const body = (await first.json()) as PersonEraseResponse;
    expect(body.found).toBe(false);
    expect(body.suppression).toBeNull();
    expect(await getHashedSuppression(env, "missing@example.com")).toBeNull();
    expect(body.note).toContain("No rows");

    const second = await ctx.adminFetch(
      "/api/admin/people/delete",
      jsonPost({ email: "missing@example.com", confirm: "missing@example.com" }),
    );
    expect(second.status).toBe(200);
  });
});
