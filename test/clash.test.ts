/**
 * Shared multi-project clash test suite (task H13, isolation rule 5.11).
 *
 * Every new public or admin endpoint adds a case here.
 * Use `clashCase` / `adminClashCase` from `./clash-helpers` to prove that two
 * projects with identical emails, subscriber ids, install ids, campaign ids,
 * categories, and senders never read, list, count, mutate, or delete each other's rows.
 */
import { describe, expect, it } from "vitest";
import { env, SELF } from "cloudflare:test";
import { addSuppression, scope, sequenceScope, setInstanceDefault, type ProjectScope } from "../src/data";
import { runCron } from "../src/cron";
import { createValidatedSequence, onSubscriberConfirmed } from "../src/sequences";
import { linkToken, newConfirmToken, nonceHash } from "../src/tokens";
import { resetTurnstileTransport, setTurnstileTransport, TURNSTILE_TEST_KEYS } from "../src/turnstile";
import {
  adminClashCase,
  clashCase,
  createClashContext,
  formPost,
  jsonPatch,
  jsonPost,
  jsonPut,
  type ClashContext,
} from "./clash-helpers";

type ScopeMethodName = {
  [K in keyof ProjectScope]: ProjectScope[K] extends (...args: never[]) => unknown ? K : never;
}[keyof ProjectScope];

const T1 = "2026-12-14T01:00:00.000Z";
const T2 = "2026-12-14T02:00:00.000Z";
const SUB_ONLY_A = "aaaaaaaa-1111-4111-8111-111111111111";
const SUB_ONLY_B = "bbbbbbbb-1111-4111-8111-111111111111";
const CAMP_ONLY_A = "aaaaaaaa-2222-4222-8222-222222222222";
const OUTBOX_A = "aaaaaaaa-3333-4333-8333-333333333333";
const OUTBOX_B = "bbbbbbbb-3333-4333-8333-333333333333";

async function seedPendingShared(ctx: ClashContext): Promise<{
  id: string;
  hashA: string;
  hashB: string;
}> {
  const id = "55555555-5555-4555-8555-555555555555";
  const hashA = await nonceHash("nonce-alpha-1234567890abcdef");
  const hashB = await nonceHash("nonce-beta-1234567890abcdef");
  const exp = new Date(Date.now() + 86_400_000).toISOString();
  await ctx.scopeA.createSubscriber({
    id,
    email: "pending-shared@example.com",
    name: "Pending Alpha",
    status: "pending",
    channel: "stable",
    signupBuildChannel: "website",
    source: "website",
    signupVersion: null,
    confirmHash: hashA,
    confirmExpiresAt: exp,
    at: T1,
  });
  await ctx.scopeB.createSubscriber({
    id,
    email: "pending-shared@example.com",
    name: "Pending Beta",
    status: "pending",
    channel: "beta",
    signupBuildChannel: "website",
    source: "website",
    signupVersion: null,
    confirmHash: hashB,
    confirmExpiresAt: exp,
    at: T1,
  });
  return { id, hashA, hashB };
}

const SHARED_SIGNUP = "66666666-6666-4666-8666-666666666666";

/** The same install, sign-up id, pending subscriber id and confirmation hash waiting in both projects. */
async function seedSharedSignup(ctx: ClashContext): Promise<{ id: string; hash: string }> {
  const { id } = await seedPendingShared(ctx);
  const hash = "hash-shared-by-both-projects";
  for (const db of [ctx.scopeA, ctx.scopeB]) {
    await db.claimConfirmation(id, SHARED_SIGNUP, null, "9999-01-01T00:00:00.000Z");
    const expires = new Date(Date.now() + 86_400_000).toISOString();
    await db.updatePendingConfirmation(id, null, hash, expires, T1, false, SHARED_SIGNUP);
    await db.startInstallSignup({
      installId: ctx.fixture.sharedInstallId,
      signupId: SHARED_SIGNUP,
      next: "check_email",
      channel: db === ctx.scopeA ? "stable" : "beta",
      subscriberId: null,
      proven: false,
      at: T1,
    });
    await db.attachInstallSignup(SHARED_SIGNUP, { subscriberId: id, confirmHash: hash });
  }
  return { id, hash };
}

const SCOPE_CASES: Record<ScopeMethodName, (ctx: ClashContext) => Promise<void>> = {
  async subscriberByEmail({ fixture, scopeA, scopeB }) {
    expect((await scopeA.subscriberByEmail(fixture.sharedEmail))?.name).toBe("Alpha Reader");
    expect((await scopeB.subscriberByEmail(fixture.sharedEmail))?.name).toBe("Beta Project Reader");
    await scopeA.createSubscriber({
      id: SUB_ONLY_A,
      email: "only-a@example.com",
      name: "Only A",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: T1,
    });
    expect(await scopeB.subscriberByEmail("only-a@example.com")).toBeNull();
  },

  async subscriberById({ fixture, scopeA, scopeB }) {
    expect((await scopeA.subscriberById(fixture.sharedSubscriberId))?.name).toBe("Alpha Reader");
    expect((await scopeB.subscriberById(fixture.sharedSubscriberId))?.name).toBe("Beta Project Reader");
    await scopeA.createSubscriber({
      id: SUB_ONLY_A,
      email: "only-a@example.com",
      name: "Only A",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: T1,
    });
    expect(await scopeB.subscriberById(SUB_ONLY_A)).toBeNull();
  },

  async createSubscriber({ fixture, scopeA, scopeB }) {
    await scopeA.createSubscriber({
      id: SUB_ONLY_A,
      email: "created-in-a@example.com",
      name: "Created A",
      status: "pending",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: "h-a",
      confirmExpiresAt: T2,
      at: T1,
    });
    expect((await scopeA.listSubscribers({}, 50, 0)).total).toBe(2);
    expect((await scopeB.listSubscribers({}, 50, 0)).total).toBe(1);
    expect((await scopeB.subscriberById(fixture.sharedSubscriberId))?.name).toBe("Beta Project Reader");
  },

  async updateSubscriberFields({ fixture, scopeA, scopeB }) {
    await scopeA.updateSubscriberFields(fixture.sharedSubscriberId, {
      name: "Alpha Renamed",
      channel: "beta",
      status: "unsubscribed",
      at: T1,
    });
    const a = await scopeA.subscriberById(fixture.sharedSubscriberId);
    const b = await scopeB.subscriberById(fixture.sharedSubscriberId);
    expect(a?.name).toBe("Alpha Renamed");
    expect(a?.status).toBe("unsubscribed");
    expect(b?.name).toBe("Beta Project Reader");
    expect(b?.channel).toBe("beta");
    expect(b?.status).toBe("subscribed");
  },

  async deleteSubscriber({ fixture, scopeA, scopeB }) {
    for (const [db, projectId, tag] of [
      [scopeA, fixture.projectA, "a"],
      [scopeB, fixture.projectB, "b"],
    ] as const) {
      await db.insertOutbox([
        {
          id: `outbox-delete-${tag}`,
          categoryId: fixture.sharedCategoryId,
          to: fixture.sharedEmail,
          from: "news@example.com",
          subject: `Outbox ${tag}`,
          html: "<p>x</p>",
          text: "x",
          createdAt: T1,
        },
      ]);
      await db.recordInstallEvent({
        installId: fixture.sharedInstallId,
        event: "prompt_shown",
        platform: "linux",
        version: "1.0.0",
        buildChannel: "stable",
        at: T1,
      });
      await env.DB.prepare(
        "INSERT INTO config_history (project_id, entity, entity_id, before_json, after_json, changed_at) VALUES (?, 'suppression', ?, NULL, NULL, ?)",
      )
        .bind(projectId, fixture.sharedEmail, T1)
        .run();
    }

    await scopeA.deleteSubscriber(fixture.sharedSubscriberId);
    expect(await scopeA.subscriberById(fixture.sharedSubscriberId)).toBeNull();
    expect(await scopeA.findInstallSubscriber(fixture.sharedInstallId)).toBeNull();
    expect(await scopeA.listOutbox(10)).toHaveLength(0);
    expect(
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM install_events WHERE project_id = ?")
          .bind(fixture.projectA)
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);
    expect(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM config_history WHERE project_id = ? AND entity = 'suppression'",
        )
          .bind(fixture.projectA)
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);

    const b = await scopeB.subscriberById(fixture.sharedSubscriberId);
    expect(b?.name).toBe("Beta Project Reader");
    expect(b?.status).toBe("subscribed");
    expect(await scopeB.findInstallSubscriber(fixture.sharedInstallId)).toBe(fixture.sharedSubscriberId);
    expect(await scopeB.listOutbox(10)).toHaveLength(1);
    expect(
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM install_events WHERE project_id = ?")
          .bind(fixture.projectB)
          .first<{ n: number }>()
      )?.n,
    ).toBe(2);
    expect(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM config_history WHERE project_id = ? AND entity = 'suppression'",
        )
          .bind(fixture.projectB)
          .first<{ n: number }>()
      )?.n,
    ).toBe(1);
    const [bView] = await scopeB.decorateSubscribers([b!]);
    expect(bView?.platforms).toHaveLength(1);
    expect(bView?.linkedInstalls).toBe(1);
  },

  async cleanupExpiredPending(ctx) {
    const expiredId = "66666666-6666-4666-8666-666666666666";
    const oldAt = "2026-12-01T00:00:00.000Z";
    const expiredAt = "2026-12-08T00:00:00.000Z";
    const futureAt = "2026-12-25T00:00:00.000Z";

    // Identical expired pending subscriber ID and email in both A and B.
    await ctx.scopeA.createSubscriber({
      id: expiredId,
      email: "expired-pending@example.com",
      name: "Expired A",
      status: "pending",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: "hash-a",
      confirmExpiresAt: expiredAt,
      at: oldAt,
    });
    await ctx.scopeA.touchPlatform(expiredId, "linux", "1.0.0", "stable", oldAt);
    await ctx.scopeA.linkInstall("inst-expired-clash", expiredId, "linux", "1.0.0", "stable", oldAt);
    await ctx.scopeA.recordInstallEvent({
      installId: "inst-expired-clash",
      event: "prompt_shown",
      platform: "linux",
      version: "1.0.0",
      buildChannel: "stable",
      at: oldAt,
    });
    await ctx.scopeA.insertOutbox([
      {
        id: "outbox-expired-a",
        categoryId: ctx.fixture.sharedCategoryId,
        to: "expired-pending@example.com",
        from: "news@example.com",
        subject: "Confirm",
        html: "<p>confirm</p>",
        text: "confirm",
        createdAt: oldAt,
      },
    ]);

    await ctx.scopeB.createSubscriber({
      id: expiredId,
      email: "expired-pending@example.com",
      name: "Expired B",
      status: "pending",
      channel: "beta",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: "hash-b",
      confirmExpiresAt: futureAt,
      at: oldAt,
    });
    await ctx.scopeB.touchPlatform(expiredId, "linux", "1.0.0", "beta", oldAt);
    await ctx.scopeB.linkInstall("inst-expired-clash", expiredId, "linux", "1.0.0", "beta", oldAt);
    await ctx.scopeB.recordInstallEvent({
      installId: "inst-expired-clash",
      event: "prompt_shown",
      platform: "linux",
      version: "1.0.0",
      buildChannel: "beta",
      at: oldAt,
    });
    await ctx.scopeB.insertOutbox([
      {
        id: "outbox-expired-b",
        categoryId: ctx.fixture.sharedCategoryId,
        to: "expired-pending@example.com",
        from: "news@example.com",
        subject: "Confirm",
        html: "<p>confirm</p>",
        text: "confirm",
        createdAt: oldAt,
      },
    ]);

    const deleted = await ctx.scopeA.cleanupExpiredPending("2026-12-09T00:00:00.000Z");
    expect(deleted).toEqual(["expired-pending@example.com"]);
    expect(await ctx.scopeA.subscriberById(expiredId)).toBeNull();
    expect(await ctx.scopeA.findInstallSubscriber("inst-expired-clash")).toBeNull();
    expect(await ctx.scopeA.listOutbox(10)).toHaveLength(0);
    expect(
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM install_events WHERE project_id = ? AND install_id = ?")
          .bind(ctx.fixture.projectA, "inst-expired-clash")
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);
    expect((await ctx.scopeB.subscriberById(expiredId))?.status).toBe("pending");
    expect(await ctx.scopeB.findInstallSubscriber("inst-expired-clash")).toBe(expiredId);
    expect(await ctx.scopeB.listOutbox(10)).toHaveLength(1);
    expect(
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM install_events WHERE project_id = ? AND install_id = ?")
          .bind(ctx.fixture.projectB, "inst-expired-clash")
          .first<{ n: number }>()
      )?.n,
    ).toBe(2);
  },

  async listSubscribers({ scopeA, scopeB }) {
    const aAll = await scopeA.listSubscribers({ platform: "linux", currentBuild: "stable" }, 50, 0);
    const bAll = await scopeB.listSubscribers({ platform: "linux", currentBuild: "stable" }, 50, 0);
    expect(aAll.total).toBe(1);
    expect(aAll.rows).toHaveLength(1);
    expect(aAll.rows[0]?.name).toBe("Alpha Reader");
    expect(bAll.total).toBe(1);
    expect(bAll.rows).toHaveLength(1);
    expect(bAll.rows[0]?.name).toBe("Beta Project Reader");
  },

  async decorateSubscribers({ fixture, scopeA, scopeB }) {
    await scopeB.touchPlatform(fixture.sharedSubscriberId, "android", "2.0.0", "beta", T1);
    await scopeB.linkInstall("inst-extra-b", fixture.sharedSubscriberId, "android", "2.0.0", "beta", T1);
    const subA = (await scopeA.subscriberById(fixture.sharedSubscriberId))!;
    const subB = (await scopeB.subscriberById(fixture.sharedSubscriberId))!;
    const [viewA] = await scopeA.decorateSubscribers([subA]);
    const [viewB] = await scopeB.decorateSubscribers([subB]);
    expect(viewA?.platforms).toHaveLength(1);
    expect(viewA?.linkedInstalls).toBe(1);
    expect(viewB?.platforms).toHaveLength(2);
    expect(viewB?.linkedInstalls).toBe(2);
  },

  async touchPlatform({ fixture, scopeA, scopeB }) {
    await scopeA.touchPlatform(fixture.sharedSubscriberId, "linux", "9.9.9", "beta", T1);
    const [viewA] = await scopeA.decorateSubscribers([(await scopeA.subscriberById(fixture.sharedSubscriberId))!]);
    const [viewB] = await scopeB.decorateSubscribers([(await scopeB.subscriberById(fixture.sharedSubscriberId))!]);
    expect(viewA?.platforms[0]?.version).toBe("9.9.9");
    expect(viewB?.platforms[0]?.version).toBe("1.0.0");
  },

  async touchSeenPlatform({ fixture, scopeA, scopeB }) {
    await scopeA.touchSeenPlatform(fixture.sharedSubscriberId, "linux", "3.1.0", "beta", T1);
    const [viewA] = await scopeA.decorateSubscribers([(await scopeA.subscriberById(fixture.sharedSubscriberId))!]);
    const [viewB] = await scopeB.decorateSubscribers([(await scopeB.subscriberById(fixture.sharedSubscriberId))!]);
    expect(viewA?.platforms[0]?.version).toBe("3.1.0");
    expect(viewB?.platforms[0]?.version).toBe("1.0.0");
  },

  async linkInstall({ fixture, scopeA, scopeB }) {
    await scopeA.createSubscriber({
      id: SUB_ONLY_A,
      email: "second-a@example.com",
      name: "Second A",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: T1,
    });
    await scopeA.linkInstall(fixture.sharedInstallId, SUB_ONLY_A, "linux", "1.1.0", "stable", T1);
    expect(await scopeA.findInstallSubscriber(fixture.sharedInstallId)).toBe(SUB_ONLY_A);
    expect(await scopeB.findInstallSubscriber(fixture.sharedInstallId)).toBe(fixture.sharedSubscriberId);
  },

  async findInstallSubscriber({ fixture, scopeA, scopeB }) {
    await scopeA.linkInstall("inst-only-a", fixture.sharedSubscriberId, "linux", "1.0.0", "stable", T1);
    expect(await scopeA.findInstallSubscriber("inst-only-a")).toBe(fixture.sharedSubscriberId);
    expect(await scopeB.findInstallSubscriber("inst-only-a")).toBeNull();
  },

  async installSignup({ fixture, scopeA, scopeB }) {
    await scopeA.startInstallSignup({
      installId: "inst-only-a",
      signupId: SHARED_SIGNUP,
      next: "check_email",
      channel: "stable",
      subscriberId: null,
      proven: false,
      at: T1,
    });
    expect((await scopeA.installSignup("inst-only-a"))?.project_id).toBe(fixture.projectA);
    expect(await scopeB.installSignup("inst-only-a")).toBeNull();
  },

  async startInstallSignup({ fixture, scopeA, scopeB }) {
    const start = (db: ProjectScope, channel: string, proven: boolean) =>
      db.startInstallSignup({
        installId: fixture.sharedInstallId,
        signupId: SHARED_SIGNUP,
        next: "done",
        channel,
        subscriberId: fixture.sharedSubscriberId,
        proven,
        at: T1,
      });
    await start(scopeB, "beta", true);
    await start(scopeA, "stable", false);
    expect((await scopeA.installSignup(fixture.sharedInstallId))?.channel).toBe("stable");
    expect((await scopeA.installSignup(fixture.sharedInstallId))?.proven_at).toBeNull();
    expect((await scopeB.installSignup(fixture.sharedInstallId))?.channel).toBe("beta");
    expect((await scopeB.installSignup(fixture.sharedInstallId))?.proven_at).toBe(T1);
    // An unproven sign-up unlinks the install, in its own project only.
    expect(await scopeA.findInstallSubscriber(fixture.sharedInstallId)).toBeNull();
    expect(await scopeB.findInstallSubscriber(fixture.sharedInstallId)).toBe(fixture.sharedSubscriberId);
  },

  async attachInstallSignup(ctx) {
    const { id, hash } = await seedSharedSignup(ctx);
    expect(await ctx.scopeA.attachInstallSignup(SHARED_SIGNUP, { subscriberId: id, confirmHash: "hash-a-v2" })).toBe(true);
    expect((await ctx.scopeA.installSignup(ctx.fixture.sharedInstallId))?.confirm_hash).toBe("hash-a-v2");
    expect((await ctx.scopeB.installSignup(ctx.fixture.sharedInstallId))?.confirm_hash).toBe(hash);

    // Withdrawn in A only: attaching switches off A's link and leaves B's alone.
    await ctx.scopeA.endInstallSignup(SHARED_SIGNUP, T2);
    expect(await ctx.scopeA.attachInstallSignup(SHARED_SIGNUP, { subscriberId: id, confirmHash: hash })).toBe(false);
    expect(await ctx.scopeB.attachInstallSignup(SHARED_SIGNUP, { subscriberId: id, confirmHash: hash })).toBe(true);
    expect((await ctx.scopeA.subscriberById(id))?.confirm_hash).toBe(`withdrawn:${hash}`);
    expect((await ctx.scopeB.subscriberById(id))?.confirm_hash).toBe(hash);
  },

  async addOptedOutTopics(ctx) {
    const { id } = await seedSharedSignup(ctx);
    const topic = ctx.fixture.sharedCategoryId;
    await ctx.scopeA.addOptedOutTopics(id, [topic], T1);
    await ctx.scopeA.addOptedOutTopics(id, [], T2);
    expect(await ctx.scopeA.listSubscriberOptedOutTopics(id)).toEqual([topic]);
    expect(await ctx.scopeB.listSubscriberOptedOutTopics(id)).toEqual([]);
  },

  async claimConfirmation(ctx) {
    const { id } = await seedSharedSignup(ctx);
    // Somebody else relies on A's link now, so there nobody may switch it off any more.
    await ctx.scopeA.claimConfirmation(id, "another-sign-up", null, T1);
    expect((await ctx.scopeA.subscriberById(id))?.confirm_signup_id).toBeNull();
    expect((await ctx.scopeB.subscriberById(id))?.confirm_signup_id).toBe(SHARED_SIGNUP);
  },

  async relyOnConfirmation(ctx) {
    const { id, hash } = await seedSharedSignup(ctx);
    await ctx.scopeA.endInstallSignup(SHARED_SIGNUP, T2);
    await ctx.scopeB.endInstallSignup(SHARED_SIGNUP, T2);
    await ctx.scopeA.relyOnConfirmation(id, SHARED_SIGNUP, T2);
    expect((await ctx.scopeA.subscriberById(id))?.confirm_hash).toBe(hash);
    expect((await ctx.scopeB.subscriberById(id))?.confirm_hash).toBe(`withdrawn:${hash}`);
    await ctx.scopeA.relyOnConfirmation(id, null, T2);
    expect((await ctx.scopeA.subscriberById(id))?.confirm_signup_id).toBeNull();
    expect((await ctx.scopeB.subscriberById(id))?.confirm_signup_id).toBe(SHARED_SIGNUP);
  },

  async replaceConfirmation(ctx) {
    const { id, hash } = await seedSharedSignup(ctx);
    expect(await ctx.scopeA.replaceConfirmation(id, hash, "hash-a-v2", T2)).toBe(true);
    expect(await ctx.scopeA.installSignup(ctx.fixture.sharedInstallId)).toMatchObject({
      confirm_hash: "hash-a-v2",
      created_at: T2,
    });
    expect(await ctx.scopeB.installSignup(ctx.fixture.sharedInstallId)).toMatchObject({
      confirm_hash: hash,
      created_at: T1,
    });
  },

  async awaitsConfirmation(ctx) {
    const { id, hash } = await seedSharedSignup(ctx);
    await ctx.scopeA.endInstallSignup(SHARED_SIGNUP, T2);
    expect(await ctx.scopeA.awaitsConfirmation(id, hash, "2026-12-01T00:00:00.000Z")).toBe(false);
    expect(await ctx.scopeB.awaitsConfirmation(id, hash, "2026-12-01T00:00:00.000Z")).toBe(true);
    expect(await ctx.scopeB.awaitsConfirmation(id, hash, T1)).toBe(false);
  },

  async proveInstallSignup(ctx) {
    const { id, hash } = await seedSharedSignup(ctx);
    expect(await ctx.scopeA.proveInstallSignup(id, hash, T2)).toBe(ctx.fixture.sharedInstallId);
    expect((await ctx.scopeA.installSignup(ctx.fixture.sharedInstallId))?.proven_at).toBe(T2);
    expect((await ctx.scopeB.installSignup(ctx.fixture.sharedInstallId))?.proven_at).toBeNull();
  },

  async endInstallSignup(ctx) {
    // Before the address is confirmed: only this project's link is switched off.
    const { id, hash } = await seedSharedSignup(ctx);
    await ctx.scopeA.endInstallSignup(SHARED_SIGNUP, T2);
    expect((await ctx.scopeA.subscriberById(id))?.confirm_hash).toBe(`withdrawn:${hash}`);
    expect((await ctx.scopeB.subscriberById(id))?.confirm_hash).toBe(hash);
    expect((await ctx.scopeB.installSignup(ctx.fixture.sharedInstallId))?.withdrawn_at).toBeNull();

    // After: only this project's subscriber is unsubscribed.
    for (const db of [ctx.scopeA, ctx.scopeB]) {
      await db.startInstallSignup({
        installId: ctx.fixture.sharedInstallId,
        signupId: SHARED_SIGNUP,
        next: "done",
        channel: "stable",
        subscriberId: ctx.fixture.sharedSubscriberId,
        proven: true,
        at: T1,
      });
      await db.linkInstall(ctx.fixture.sharedInstallId, ctx.fixture.sharedSubscriberId, "linux", "1.0.0", "stable", T1);
    }
    expect(await ctx.scopeA.endInstallSignup(SHARED_SIGNUP, T2)).toEqual({
      unsubscribedId: ctx.fixture.sharedSubscriberId,
      notSubscribedByIt: null,
    });
    expect((await ctx.scopeA.subscriberById(ctx.fixture.sharedSubscriberId))?.status).toBe("unsubscribed");
    expect((await ctx.scopeB.subscriberById(ctx.fixture.sharedSubscriberId))?.status).toBe("subscribed");
    expect(await ctx.scopeA.findInstallSubscriber(ctx.fixture.sharedInstallId)).toBeNull();
    expect(await ctx.scopeB.findInstallSubscriber(ctx.fixture.sharedInstallId)).toBe(ctx.fixture.sharedSubscriberId);
  },

  async recordInstallEvent({ fixture, scopeA, scopeB }) {
    await scopeA.recordInstallEvent({
      installId: fixture.sharedInstallId,
      event: "prompt_shown",
      platform: "linux",
      version: "1.0.0",
      buildChannel: "stable",
      at: T1,
    });
    await scopeA.recordInstallEvent({
      installId: "inst-deferred-a",
      event: "deferred",
      platform: "linux",
      version: "1.0.0",
      buildChannel: "stable",
      at: T1,
    });
    const statsA = await scopeA.overviewStats("2026-12-01");
    const statsB = await scopeB.overviewStats("2026-12-01");
    expect(statsA.promptEvents?.shown).toBe(1);
    expect(statsA.skippedInstalls).toBe(1);
    expect(statsB.promptEvents?.shown).toBe(0);
    expect(statsB.skippedInstalls).toBe(0);
  },

  async touchSubscriberLastSeen({ fixture, scopeA, scopeB }) {
    await scopeA.touchSubscriberLastSeen(fixture.sharedSubscriberId, T1);
    expect((await scopeA.subscriberById(fixture.sharedSubscriberId))?.last_seen_at).toBe(T1);
    expect((await scopeB.subscriberById(fixture.sharedSubscriberId))?.last_seen_at).toBeNull();
  },

  async updateSubscriberName({ fixture, scopeA, scopeB }) {
    await scopeA.updateSubscriberName(fixture.sharedSubscriberId, "Alpha Updated Name", T1);
    expect((await scopeA.subscriberById(fixture.sharedSubscriberId))?.name).toBe("Alpha Updated Name");
    expect((await scopeB.subscriberById(fixture.sharedSubscriberId))?.name).toBe("Beta Project Reader");
  },

  async updatePendingConfirmation(ctx) {
    const { id, hashB } = await seedPendingShared(ctx);
    await ctx.scopeA.updatePendingConfirmation(id, "Renamed Pending A", "hash-a-v2", T2, T1, false);
    expect((await ctx.scopeA.subscriberById(id))?.confirm_hash).toBe("hash-a-v2");
    expect((await ctx.scopeB.subscriberById(id))?.confirm_hash).toBe(hashB);

    await ctx.scopeA.updatePendingConfirmation(id, null, "hash-a-v3", T2, T1, true);
    expect((await ctx.scopeA.subscriberById(id))?.confirm_hash).toBe("hash-a-v3");
    expect((await ctx.scopeB.subscriberById(id))?.confirm_hash).toBe(hashB);
  },

  async refreshSubscribedSubscriber({ fixture, scopeA, scopeB }) {
    await scopeA.refreshSubscribedSubscriber(fixture.sharedSubscriberId, "Alpha Refreshed", T1);
    const a = await scopeA.subscriberById(fixture.sharedSubscriberId);
    const b = await scopeB.subscriberById(fixture.sharedSubscriberId);
    expect(a?.name).toBe("Alpha Refreshed");
    expect(a?.last_seen_at).toBe(T1);
    expect(b?.name).toBe("Beta Project Reader");
    expect(b?.last_seen_at).toBeNull();
  },

  async restartSubscriber({ fixture, scopeA, scopeB }) {
    await scopeA.restartSubscriber(fixture.sharedSubscriberId, "Alpha Restarted", "new-hash", T2, T1);
    expect((await scopeA.subscriberById(fixture.sharedSubscriberId))?.status).toBe("pending");
    expect((await scopeB.subscriberById(fixture.sharedSubscriberId))?.status).toBe("subscribed");
  },

  async confirmSubscriber(ctx) {
    const { id } = await seedPendingShared(ctx);
    await ctx.scopeA.confirmSubscriber(id, T1);
    expect((await ctx.scopeA.subscriberById(id))?.status).toBe("subscribed");
    expect((await ctx.scopeB.subscriberById(id))?.status).toBe("pending");
  },

  async unsubscribeSubscriber({ fixture, scopeA, scopeB }) {
    await scopeA.unsubscribeSubscriber(fixture.sharedSubscriberId, T1);
    expect((await scopeA.subscriberById(fixture.sharedSubscriberId))?.status).toBe("unsubscribed");
    expect((await scopeB.subscriberById(fixture.sharedSubscriberId))?.status).toBe("subscribed");
  },

  async moveSubscribedToEmail({ fixture, scopeA, scopeB }) {
    const id = fixture.sharedSubscriberId;
    // Only B's row has an opt-out, so a copy that forgot the project would show up in A.
    await scopeA.setSubscriberOptedOutTopics(id, [], T1);
    await scopeB.setSubscriberOptedOutTopics(id, [fixture.sharedCategoryId], T1);
    const move = { oldId: id, newId: "moved-id", newEmail: "moved@example.com", consentSource: "api", at: T1 };
    expect(await scopeA.moveSubscribedToEmail(move)).toBe(true);
    expect((await scopeA.subscriberById(id))?.status).toBe("unsubscribed");
    expect((await scopeA.subscriberById("moved-id"))?.name).toBe("Alpha Reader");
    expect(await scopeA.listSubscriberOptedOutTopics("moved-id")).toEqual([]);
    expect((await scopeB.subscriberById(id))?.status).toBe("subscribed");
    expect(await scopeB.subscriberById("moved-id")).toBeNull();
    // The same new id and address are free in B.
    expect(await scopeB.moveSubscribedToEmail(move)).toBe(true);
    expect((await scopeB.subscriberById("moved-id"))?.name).toBe("Beta Project Reader");
    expect(await scopeB.listSubscriberOptedOutTopics("moved-id")).toEqual([fixture.sharedCategoryId]);
  },

  async updateSubscriberPreferences({ fixture, scopeA, scopeB }) {
    await scopeA.updateSubscriberPreferences(fixture.sharedSubscriberId, "Alpha Prefs", "beta", T1);
    await scopeB.updateSubscriberPreferences(fixture.sharedSubscriberId, "Beta Prefs", "stable", T1);
    const a = await scopeA.subscriberById(fixture.sharedSubscriberId);
    const b = await scopeB.subscriberById(fixture.sharedSubscriberId);
    expect(a?.name).toBe("Alpha Prefs");
    expect(a?.channel).toBe("beta");
    expect(b?.name).toBe("Beta Prefs");
    expect(b?.channel).toBe("stable");
  },

  async overviewStats({ scopeA, scopeB }) {
    await scopeA.createSubscriber({
      id: SUB_ONLY_A,
      email: "extra-a@example.com",
      name: "Extra A",
      status: "pending",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: "h",
      confirmExpiresAt: T2,
      at: T1,
    });
    const statsA = await scopeA.overviewStats("2026-12-01");
    const statsB = await scopeB.overviewStats("2026-12-01");
    expect(statsA.counts?.subscribed).toBe(1);
    expect(statsA.counts?.pending).toBe(1);
    expect(statsA.recentCampaigns.map((c) => c.subject)).toEqual(["Alpha Issue 1"]);
    expect(statsB.counts?.subscribed).toBe(1);
    expect(statsB.counts?.pending).toBe(0);
    expect(statsB.recentCampaigns.map((c) => c.subject)).toEqual(["Beta Project Issue 1"]);
  },

  async listCampaigns({ scopeA, scopeB }) {
    const listA = await scopeA.listCampaigns(50);
    const listB = await scopeB.listCampaigns(50);
    expect(listA.map((c) => c.subject)).toEqual(["Alpha Issue 1"]);
    expect(listB.map((c) => c.subject)).toEqual(["Beta Project Issue 1"]);
  },

  async getCampaign({ fixture, scopeA, scopeB }) {
    expect((await scopeA.getCampaign(fixture.sharedCampaignId))?.subject).toBe("Alpha Issue 1");
    expect((await scopeB.getCampaign(fixture.sharedCampaignId))?.subject).toBe("Beta Project Issue 1");
    await scopeA.createCampaign({
      id: CAMP_ONLY_A,
      categoryId: fixture.sharedCategoryId,
      subject: "Only A Campaign",
      preview: "",
      bodyMd: "",
      audience: "all",
      platform: null,
      at: T1,
    });
    expect(await scopeB.getCampaign(CAMP_ONLY_A)).toBeNull();
  },

  async getCampaignByIdempotencyKey({ fixture, scopeA, scopeB }) {
    const key = "shared-hook-key";
    await scopeA.createCampaign({
      id: CAMP_ONLY_A,
      categoryId: fixture.sharedCategoryId,
      subject: "Only A Campaign",
      preview: "",
      bodyMd: "",
      audience: "all",
      platform: null,
      idempotencyKey: key,
      at: T1,
    });
    expect((await scopeA.getCampaignByIdempotencyKey(key))?.id).toBe(CAMP_ONLY_A);
    expect(await scopeB.getCampaignByIdempotencyKey(key)).toBeNull();

    await scopeB.createCampaign({
      id: CAMP_ONLY_A,
      categoryId: fixture.sharedCategoryId,
      subject: "Only B Campaign",
      preview: "",
      bodyMd: "",
      audience: "all",
      platform: null,
      idempotencyKey: key,
      at: T1,
    });
    expect((await scopeB.getCampaignByIdempotencyKey(key))?.subject).toBe("Only B Campaign");
    expect((await scopeA.getCampaignByIdempotencyKey(key))?.subject).toBe("Only A Campaign");
  },

  async createCampaign({ fixture, scopeA, scopeB }) {
    await scopeA.createCampaign({
      id: CAMP_ONLY_A,
      categoryId: fixture.sharedCategoryId,
      subject: "Only A Campaign",
      preview: "",
      bodyMd: "",
      audience: "all",
      platform: null,
      at: T1,
    });
    expect(await scopeA.listCampaigns(50)).toHaveLength(2);
    expect(await scopeB.listCampaigns(50)).toHaveLength(1);
  },

  async updateCampaignFields({ fixture, scopeA, scopeB }) {
    await scopeA.updateCampaignFields(fixture.sharedCampaignId, ["subject = ?"], ["Alpha Edited"], T1);
    expect((await scopeA.getCampaign(fixture.sharedCampaignId))?.subject).toBe("Alpha Edited");
    expect((await scopeB.getCampaign(fixture.sharedCampaignId))?.subject).toBe("Beta Project Issue 1");
  },

  async deleteCampaign({ fixture, scopeA, scopeB }) {
    await scopeA.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    await scopeB.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    await scopeA.deleteCampaign(fixture.sharedCampaignId);
    expect(await scopeA.getCampaign(fixture.sharedCampaignId)).toBeNull();
    expect(await scopeA.getPendingRecipients(fixture.sharedCampaignId, 10)).toHaveLength(0);
    expect((await scopeB.getCampaign(fixture.sharedCampaignId))?.subject).toBe("Beta Project Issue 1");
    expect(await scopeB.getPendingRecipients(fixture.sharedCampaignId, 10)).toHaveLength(1);
  },

  async cancelCampaign({ fixture, scopeA, scopeB }) {
    await scopeA.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    await scopeB.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    const cancelled = await scopeA.cancelCampaign(fixture.sharedCampaignId, T2);
    expect(cancelled).toBe(1);
    expect((await scopeA.getCampaign(fixture.sharedCampaignId))?.status).toBe("cancelled");
    expect((await scopeB.getCampaign(fixture.sharedCampaignId))?.status).toBe("queued");
    expect(await scopeB.getPendingRecipients(fixture.sharedCampaignId, 10)).toHaveLength(1);
  },

  async estimateAudience({ scopeA, scopeB }) {
    await scopeA.createSubscriber({
      id: SUB_ONLY_A,
      email: "extra-stable@example.com",
      name: "Extra Stable",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: T1,
    });
    expect(await scopeA.estimateAudience("all", null)).toBe(2);
    expect(await scopeA.estimateAudience("stable", null)).toBe(2);
    expect(await scopeB.estimateAudience("all", null)).toBe(1);
    expect(await scopeB.estimateAudience("beta", null)).toBe(1);
  },

  async queueCampaignRecipients({ fixture, scopeA, scopeB }) {
    const queued = await scopeA.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    expect(queued).toBe(1);
    expect((await scopeA.getCampaign(fixture.sharedCampaignId))?.status).toBe("queued");
    expect((await scopeB.getCampaign(fixture.sharedCampaignId))?.status).toBe("draft");
    expect(await scopeB.getPendingRecipients(fixture.sharedCampaignId, 10)).toHaveLength(0);
  },

  async getPendingRecipients({ fixture, scopeA, scopeB }) {
    await scopeB.createSubscriber({
      id: SUB_ONLY_B,
      email: "only-b@example.com",
      name: "Only B",
      status: "subscribed",
      channel: "beta",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: T1,
    });
    await scopeA.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    await scopeB.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    expect(await scopeA.getPendingRecipients(fixture.sharedCampaignId, 10)).toHaveLength(1);
    expect(await scopeB.getPendingRecipients(fixture.sharedCampaignId, 10)).toHaveLength(2);
  },

  async markRecipientsSkipped({ fixture, scopeA, scopeB }) {
    await scopeA.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    await scopeB.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    await scopeA.markRecipientsSkipped(fixture.sharedCampaignId, [fixture.sharedSubscriberId]);
    expect(await scopeA.getPendingRecipients(fixture.sharedCampaignId, 10)).toHaveLength(0);
    expect(await scopeB.getPendingRecipients(fixture.sharedCampaignId, 10)).toHaveLength(1);
  },

  async setCampaignStatus({ fixture, scopeA, scopeB }) {
    await scopeA.setCampaignStatus(fixture.sharedCampaignId, "sent", T1, { sent: 1, failed: 0 });
    expect((await scopeA.getCampaign(fixture.sharedCampaignId))?.status).toBe("sent");
    expect((await scopeB.getCampaign(fixture.sharedCampaignId))?.status).toBe("draft");
  },

  async recordRecipientSendOutcome({ fixture, scopeA, scopeB }) {
    await scopeA.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    await scopeB.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    await scopeA.recordRecipientSendOutcome({
      campaignId: fixture.sharedCampaignId,
      categoryId: fixture.sharedCategoryId,
      subscriberId: fixture.sharedSubscriberId,
      existingMessageId: null,
      providerId: "prov-a-1",
      connectionId: "outbox-default",
      senderId: fixture.sharedSenderId,
      at: T1,
    });
    expect(await scopeA.getCampaignRecipientCounts(fixture.sharedCampaignId)).toEqual({
      sent: 1,
      failed: 0,
      skipped: 0,
      left: 0,
    });
    expect(await scopeB.getCampaignRecipientCounts(fixture.sharedCampaignId)).toEqual({
      sent: 0,
      failed: 0,
      skipped: 0,
      left: 1,
    });
  },

  async getCampaignRecipientCounts({ fixture, scopeA, scopeB }) {
    await scopeB.createSubscriber({
      id: SUB_ONLY_B,
      email: "only-b@example.com",
      name: "Only B",
      status: "subscribed",
      channel: "beta",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: T1,
    });
    await scopeA.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    await scopeB.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    expect(await scopeA.getCampaignRecipientCounts(fixture.sharedCampaignId)).toEqual({
      sent: 0,
      failed: 0,
      skipped: 0,
      left: 1,
    });
    expect(await scopeB.getCampaignRecipientCounts(fixture.sharedCampaignId)).toEqual({
      sent: 0,
      failed: 0,
      skipped: 0,
      left: 2,
    });
  },

  async getCampaignBreakdown({ fixture, scopeA, scopeB }) {
    await scopeA.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    await scopeB.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    await scopeA.markRecipientsSkipped(fixture.sharedCampaignId, [fixture.sharedSubscriberId]);
    expect(await scopeA.getCampaignBreakdown(fixture.sharedCampaignId)).toEqual([{ status: "skipped", n: 1 }]);
    expect(await scopeB.getCampaignBreakdown(fixture.sharedCampaignId)).toEqual([{ status: "queued", n: 1 }]);
  },

  async getCampaignWaiting({ fixture, scopeA, scopeB }) {
    await scopeA.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    await scopeB.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    await scopeA.markRecipientsSkipped(fixture.sharedCampaignId, [fixture.sharedSubscriberId]);
    expect(await scopeA.getCampaignWaiting(fixture.sharedCampaignId)).toEqual([]);
    expect(await scopeB.getCampaignWaiting(fixture.sharedCampaignId)).toEqual([
      { code: "not_tried", n: 1, since: null, last_try: null },
    ]);
  },

  async insertOutbox({ fixture, scopeA, scopeB }) {
    await scopeA.insertOutbox([
      {
        id: OUTBOX_A,
        categoryId: "updates",
        to: fixture.sharedEmail,
        from: "Alpha <news@example.com>",
        subject: "Outbox Alpha",
        html: "<p>A</p>",
        text: "A",
        createdAt: T1,
      },
    ]);
    expect(await scopeA.listOutbox(50)).toHaveLength(1);
    expect(await scopeB.listOutbox(50)).toHaveLength(0);
  },

  async listOutbox({ fixture, scopeA, scopeB }) {
    await scopeA.insertOutbox([
      {
        id: OUTBOX_A,
        categoryId: "updates",
        to: fixture.sharedEmail,
        from: "Alpha <news@example.com>",
        subject: "Outbox Alpha",
        html: "<p>A</p>",
        text: "A",
        createdAt: T1,
      },
    ]);
    await scopeB.insertOutbox([
      {
        id: OUTBOX_B,
        categoryId: "updates",
        to: fixture.sharedEmail,
        from: "Beta <news@example.com>",
        subject: "Outbox Beta",
        html: "<p>B</p>",
        text: "B",
        createdAt: T1,
      },
    ]);
    expect((await scopeA.listOutbox(50)).map((r) => r.subject)).toEqual(["Outbox Alpha"]);
    expect((await scopeB.listOutbox(50)).map((r) => r.subject)).toEqual(["Outbox Beta"]);
  },

  async getOutboxItem({ fixture, scopeA, scopeB }) {
    await scopeA.insertOutbox([
      {
        id: OUTBOX_A,
        categoryId: "updates",
        to: fixture.sharedEmail,
        from: "Alpha <news@example.com>",
        subject: "Outbox Alpha",
        html: "<p>A</p>",
        text: "A",
        createdAt: T1,
      },
    ]);
    expect((await scopeA.getOutboxItem(OUTBOX_A))?.subject).toBe("Outbox Alpha");
    expect(await scopeB.getOutboxItem(OUTBOX_A)).toBeNull();
  },

  async clearOutbox({ fixture, scopeA, scopeB }) {
    await scopeA.insertOutbox([
      {
        id: OUTBOX_A,
        categoryId: "updates",
        to: fixture.sharedEmail,
        from: "Alpha <news@example.com>",
        subject: "Outbox Alpha",
        html: "<p>A</p>",
        text: "A",
        createdAt: T1,
      },
    ]);
    await scopeB.insertOutbox([
      {
        id: OUTBOX_B,
        categoryId: "updates",
        to: fixture.sharedEmail,
        from: "Beta <news@example.com>",
        subject: "Outbox Beta",
        html: "<p>B</p>",
        text: "B",
        createdAt: T1,
      },
    ]);
    await scopeA.clearOutbox();
    expect(await scopeA.listOutbox(50)).toHaveLength(0);
    expect(await scopeB.listOutbox(50)).toHaveLength(1);
  },

  async listSenders({ scopeA, scopeB }) {
    const sendersA = await scopeA.listSenders();
    const sendersB = await scopeB.listSenders();
    expect(sendersA.map((s) => s.label)).toEqual(["Alpha News"]);
    expect(sendersB.map((s) => s.label)).toEqual(["Beta Project News"]);
  },

  async createSender({ scopeA, scopeB }) {
    await scopeA.createSender({
      id: "transactional-a",
      label: "A Only Sender",
      fromName: "Alpha Tx",
      fromAddress: "tx@example.com",
    });
    expect((await scopeA.listSenders()).map((s) => s.id)).toContain("transactional-a");
    expect((await scopeB.listSenders()).map((s) => s.id)).not.toContain("transactional-a");
  },

  async createLayout({ scopeA, scopeB }) {
    await scopeA.createLayout({
      id: "layout-a-only",
      name: "A Only Layout",
      html: "{{content}}",
      text: "{{content}}",
    });
    await expect(
      scopeA.createCategory({
        id: "cat-with-layout-a",
        type: "topic",
        label: "Layout Test",
        layoutId: "layout-a-only",
      }),
    ).resolves.toBeUndefined();
    await expect(
      scopeB.createCategory({
        id: "cat-with-layout-a",
        type: "topic",
        label: "Layout Test",
        layoutId: "layout-a-only",
      }),
    ).rejects.toThrow(/layout_id/);
  },

  async listCategories({ scopeA, scopeB }) {
    await scopeA.createCategory({
      id: "promo-a",
      type: "topic",
      label: "Alpha Promos",
    });
    expect((await scopeA.listCategories()).map((c) => c.id)).toContain("promo-a");
    expect((await scopeB.listCategories()).map((c) => c.id)).not.toContain("promo-a");
  },

  async createCategory({ scopeA, scopeB }) {
    await scopeA.createCategory({
      id: "alerts-only-a",
      type: "important",
      label: "Alerts A",
    });
    expect((await scopeA.listCategories()).map((c) => c.id)).toContain("alerts-only-a");
    expect((await scopeB.listCategories()).map((c) => c.id)).not.toContain("alerts-only-a");
  },

  async getSender({ fixture, scopeA, scopeB }) {
    await scopeA.createSender({
      id: "sender-only-a",
      label: "A Only Sender",
      fromName: "Alpha Only",
      fromAddress: "only-a@example.com",
    });
    expect((await scopeA.getSender("sender-only-a"))?.label).toBe("A Only Sender");
    expect(await scopeB.getSender("sender-only-a")).toBeNull();
    // Same id in both projects resolves to each project's own row.
    expect((await scopeA.getSender(fixture.sharedSenderId))?.label).toBe("Alpha News");
    expect((await scopeB.getSender(fixture.sharedSenderId))?.label).toBe("Beta Project News");
  },

  async getCategory({ fixture, scopeA, scopeB }) {
    await scopeA.createCategory({
      id: "cat-only-a",
      type: "topic",
      label: "A Only Category",
    });
    expect((await scopeA.getCategory("cat-only-a"))?.label).toBe("A Only Category");
    expect(await scopeB.getCategory("cat-only-a")).toBeNull();
    expect((await scopeA.getCategory(fixture.sharedCategoryId))?.label).toBe("Updates");
    expect((await scopeB.getCategory(fixture.sharedCategoryId))?.label).toBe("Updates");
  },

  async isTopicOptedOut({ fixture, scopeA, scopeB }) {
    await env.DB.prepare(
      "INSERT INTO subscriber_topics (project_id, subscriber_id, category_id, opted_out_at) VALUES (?, ?, ?, ?)",
    )
      .bind(fixture.projectA, fixture.sharedSubscriberId, fixture.sharedCategoryId, T1)
      .run();
    expect(await scopeA.isTopicOptedOut(fixture.sharedSubscriberId, fixture.sharedCategoryId)).toBe(true);
    expect(await scopeB.isTopicOptedOut(fixture.sharedSubscriberId, fixture.sharedCategoryId)).toBe(false);
  },

  async countTopicOptOuts({ fixture, scopeA, scopeB }) {
    await scopeA.setSubscriberOptedOutTopics(fixture.sharedSubscriberId, [fixture.sharedCategoryId], T1);
    expect(await scopeA.countTopicOptOuts(fixture.sharedCategoryId)).toBe(1);
    expect(await scopeB.countTopicOptOuts(fixture.sharedCategoryId)).toBe(0);
  },

  async hasSentCampaignsForCategory({ fixture, scopeA, scopeB }) {
    await scopeA.setCampaignStatus(fixture.sharedCampaignId, "sent", T2, { sent: 1, failed: 0 });
    expect(await scopeA.hasSentCampaignsForCategory(fixture.sharedCategoryId)).toBe(true);
    expect(await scopeB.hasSentCampaignsForCategory(fixture.sharedCategoryId)).toBe(false);
  },

  async getCategoryComplaintStats({ fixture, scopeA, scopeB }) {
    await env.DB.prepare(
      `INSERT INTO messages
         (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
          idempotency_key, status, attempts, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?, 'outbox-default', ?, 'complained', 1, ?, ?)`,
    )
      .bind(
        "msg-clash-comp-a",
        fixture.projectA,
        fixture.sharedCategoryId,
        fixture.sharedSubscriberId,
        fixture.sharedSenderId,
        "bydel:test:a:comp:1",
        T1,
        T1,
      )
      .run();
    expect(await scopeA.getCategoryComplaintStats(fixture.sharedCategoryId)).toEqual({ sent: 1, complained: 1 });
    expect(await scopeB.getCategoryComplaintStats(fixture.sharedCategoryId)).toEqual({ sent: 0, complained: 0 });
  },

  async updateSender({ fixture, scopeA, scopeB }) {
    const updated = await scopeA.updateSender(fixture.sharedSenderId, {
      label: "Alpha Updated Sender",
      route: "route-a",
      resetCheck: true,
    });
    expect(updated?.label).toBe("Alpha Updated Sender");
    expect(updated?.route).toBe("route-a");
    expect(updated?.check_status).toBe("unchecked");
    const bSender = await scopeB.getSender(fixture.sharedSenderId);
    expect(bSender?.label).toBe("Beta Project News");
    expect(bSender?.route).toBeNull();
    expect(bSender?.check_status).toBe("ok");
  },

  async recordSenderCheck({ fixture, scopeA, scopeB }) {
    await scopeA.recordSenderCheck(fixture.sharedSenderId, "rejected", "domain not verified", T2);
    expect((await scopeA.getSender(fixture.sharedSenderId))?.check_status).toBe("rejected");
    expect((await scopeB.getSender(fixture.sharedSenderId))?.check_status).toBe("ok");
  },

  async deleteSender({ scopeA, scopeB }) {
    await scopeA.createSender({
      id: "shared-del-sender",
      label: "A",
      fromName: "A",
      fromAddress: "a@example.com",
    });
    await scopeB.createSender({
      id: "shared-del-sender",
      label: "B",
      fromName: "B",
      fromAddress: "b@example.com",
    });
    expect(await scopeA.deleteSender("shared-del-sender")).toBe(true);
    expect(await scopeA.getSender("shared-del-sender")).toBeNull();
    expect((await scopeB.getSender("shared-del-sender"))?.label).toBe("B");
  },

  async listLayouts({ scopeA, scopeB }) {
    await scopeA.createLayout({
      id: "layout-list-a",
      name: "A Layout",
      html: "{{content}}",
      text: "{{content}}",
    });
    expect((await scopeA.listLayouts()).map((l) => l.id)).toContain("layout-list-a");
    expect((await scopeB.listLayouts()).map((l) => l.id)).not.toContain("layout-list-a");
  },

  async getLayout({ scopeA, scopeB }) {
    await scopeA.createLayout({
      id: "shared-layout-id",
      name: "Alpha Layout",
      html: "<p>{{content}}</p>",
      text: "{{content}}",
    });
    await scopeB.createLayout({
      id: "shared-layout-id",
      name: "Beta Layout",
      html: "<div>{{content}}</div>",
      text: "{{content}}",
    });
    expect((await scopeA.getLayout("shared-layout-id"))?.name).toBe("Alpha Layout");
    expect((await scopeB.getLayout("shared-layout-id"))?.name).toBe("Beta Layout");
  },

  async updateLayout({ scopeA, scopeB }) {
    await scopeA.createLayout({ id: "upd-layout", name: "A1", html: "{{content}}", text: "{{content}}" });
    await scopeB.createLayout({ id: "upd-layout", name: "B1", html: "{{content}}", text: "{{content}}" });
    await scopeA.updateLayout("upd-layout", { name: "A2", at: T2 });
    expect((await scopeA.getLayout("upd-layout"))?.name).toBe("A2");
    expect((await scopeB.getLayout("upd-layout"))?.name).toBe("B1");
  },

  async deleteLayout({ scopeA, scopeB }) {
    await scopeA.createLayout({ id: "del-layout", name: "A", html: "{{content}}", text: "{{content}}" });
    await scopeB.createLayout({ id: "del-layout", name: "B", html: "{{content}}", text: "{{content}}" });
    expect(await scopeA.deleteLayout("del-layout")).toBe(true);
    expect(await scopeA.getLayout("del-layout")).toBeNull();
    expect((await scopeB.getLayout("del-layout"))?.name).toBe("B");
  },

  async updateCategory({ fixture, scopeA, scopeB }) {
    await scopeA.updateCategory(fixture.sharedCategoryId, { label: "Alpha Updates", priority: "bulk" });
    expect((await scopeA.getCategory(fixture.sharedCategoryId))?.label).toBe("Alpha Updates");
    expect((await scopeB.getCategory(fixture.sharedCategoryId))?.label).toBe("Updates");
  },

  async deleteCategory({ scopeA, scopeB }) {
    await scopeA.createCategory({ id: "shared-del-cat", type: "topic", label: "A Cat" });
    await scopeB.createCategory({ id: "shared-del-cat", type: "topic", label: "B Cat" });
    expect(await scopeA.deleteCategory("shared-del-cat")).toBe(true);
    expect(await scopeA.getCategory("shared-del-cat")).toBeNull();
    expect((await scopeB.getCategory("shared-del-cat"))?.label).toBe("B Cat");
  },

  async listTemplates({ fixture, scopeA, scopeB }) {
    await scopeA.upsertTemplate({
      categoryId: fixture.sharedCategoryId,
      subject: "Alpha Template",
      bodyMd: "Hello from Alpha",
      at: T1,
    });
    expect((await scopeA.listTemplates()).map((t) => t.subject)).toContain("Alpha Template");
    expect((await scopeB.listTemplates()).map((t) => t.subject)).not.toContain("Alpha Template");
  },

  async getTemplate({ fixture, scopeA, scopeB }) {
    await scopeA.upsertTemplate({
      categoryId: fixture.sharedCategoryId,
      subject: "Alpha Subj",
      bodyMd: "Alpha Body",
      at: T1,
    });
    await scopeB.upsertTemplate({
      categoryId: fixture.sharedCategoryId,
      subject: "Beta Subj",
      bodyMd: "Beta Body",
      at: T1,
    });
    expect((await scopeA.getTemplate(fixture.sharedCategoryId))?.subject).toBe("Alpha Subj");
    expect((await scopeB.getTemplate(fixture.sharedCategoryId))?.subject).toBe("Beta Subj");
  },

  async upsertTemplate({ fixture, scopeA, scopeB }) {
    await scopeA.upsertTemplate({
      categoryId: fixture.sharedCategoryId,
      subject: "Only Alpha",
      bodyMd: "Body A",
      at: T1,
    });
    expect((await scopeA.getTemplate(fixture.sharedCategoryId))?.subject).toBe("Only Alpha");
    expect(await scopeB.getTemplate(fixture.sharedCategoryId)).toBeNull();
  },

  async deleteTemplate({ fixture, scopeA, scopeB }) {
    await scopeA.upsertTemplate({ categoryId: fixture.sharedCategoryId, subject: "A", bodyMd: "A", at: T1 });
    await scopeB.upsertTemplate({ categoryId: fixture.sharedCategoryId, subject: "B", bodyMd: "B", at: T1 });
    expect(await scopeA.deleteTemplate(fixture.sharedCategoryId)).toBe(true);
    expect(await scopeA.getTemplate(fixture.sharedCategoryId)).toBeNull();
    expect((await scopeB.getTemplate(fixture.sharedCategoryId))?.subject).toBe("B");
  },

  async listApiKeys({ scopeA, scopeB }) {
    const sharedKeyId = "77777777-7777-4777-8777-777777777777";
    await scopeA.createApiKey({
      id: sharedKeyId,
      label: "Alpha Key",
      keyPrefix: "bydel_sk_alpha00",
      keyHash: "hash-list-alpha-1",
      categories: ["receipts"],
      at: T1,
    });
    await scopeB.createApiKey({
      id: sharedKeyId,
      label: "Beta Key",
      keyPrefix: "bydel_sk_beta000",
      keyHash: "hash-list-beta-1",
      categories: ["receipts"],
      at: T1,
    });
    const aKeys = await scopeA.listApiKeys();
    const bKeys = await scopeB.listApiKeys();
    expect(aKeys).toHaveLength(1);
    expect(aKeys[0]?.label).toBe("Alpha Key");
    expect(bKeys).toHaveLength(1);
    expect(bKeys[0]?.label).toBe("Beta Key");
  },

  async getApiKey({ scopeA, scopeB }) {
    const sharedKeyId = "77777777-7777-4777-8777-777777777778";
    const onlyAId = "77777777-7777-4777-8777-777777777779";
    await scopeA.createApiKey({
      id: sharedKeyId,
      label: "Alpha Shared",
      keyPrefix: "bydel_sk_alpha01",
      keyHash: "hash-get-alpha-1",
      categories: ["receipts"],
      at: T1,
    });
    await scopeA.createApiKey({
      id: onlyAId,
      label: "Alpha Only",
      keyPrefix: "bydel_sk_alpha02",
      keyHash: "hash-get-alpha-2",
      categories: ["receipts"],
      at: T1,
    });
    await scopeB.createApiKey({
      id: sharedKeyId,
      label: "Beta Shared",
      keyPrefix: "bydel_sk_beta001",
      keyHash: "hash-get-beta-1",
      categories: ["receipts"],
      at: T1,
    });
    expect((await scopeA.getApiKey(sharedKeyId))?.label).toBe("Alpha Shared");
    expect((await scopeB.getApiKey(sharedKeyId))?.label).toBe("Beta Shared");
    expect(await scopeB.getApiKey(onlyAId)).toBeNull();
  },

  async findApiKeyByHash({ scopeA, scopeB }) {
    const sharedKeyId = "77777777-7777-4777-8777-777777777780";
    await scopeA.createApiKey({
      id: sharedKeyId,
      label: "Alpha Hash",
      keyPrefix: "bydel_sk_alpha03",
      keyHash: "hash-find-alpha-only",
      categories: ["receipts"],
      at: T1,
    });
    expect((await scopeA.findApiKeyByHash("hash-find-alpha-only"))?.label).toBe("Alpha Hash");
    expect(await scopeB.findApiKeyByHash("hash-find-alpha-only")).toBeNull();
  },

  async createApiKey({ scopeA, scopeB }) {
    const sharedKeyId = "77777777-7777-4777-8777-777777777781";
    await scopeA.createApiKey({
      id: sharedKeyId,
      label: "Created Alpha",
      keyPrefix: "bydel_sk_alpha04",
      keyHash: "hash-create-alpha",
      categories: ["receipts"],
      at: T1,
    });
    expect(await scopeA.listApiKeys()).toHaveLength(1);
    expect(await scopeB.listApiKeys()).toHaveLength(0);
  },

  async updateApiKey({ scopeA, scopeB }) {
    const sharedKeyId = "77777777-7777-4777-8777-777777777782";
    await scopeA.createApiKey({
      id: sharedKeyId,
      label: "Alpha Before",
      keyPrefix: "bydel_sk_alpha05",
      keyHash: "hash-upd-alpha",
      categories: ["receipts"],
      at: T1,
    });
    await scopeB.createApiKey({
      id: sharedKeyId,
      label: "Beta Before",
      keyPrefix: "bydel_sk_beta005",
      keyHash: "hash-upd-beta",
      categories: ["receipts"],
      at: T1,
    });
    await scopeA.updateApiKey(sharedKeyId, { label: "Alpha After", categories: ["alerts"] });
    expect((await scopeA.getApiKey(sharedKeyId))?.label).toBe("Alpha After");
    expect((await scopeB.getApiKey(sharedKeyId))?.label).toBe("Beta Before");
    expect((await scopeB.getApiKey(sharedKeyId))?.categories).toBe('["receipts"]');
  },

  async touchApiKeyLastUsed({ scopeA, scopeB }) {
    const sharedKeyId = "77777777-7777-4777-8777-777777777783";
    await scopeA.createApiKey({
      id: sharedKeyId,
      label: "Alpha Touch",
      keyPrefix: "bydel_sk_alpha06",
      keyHash: "hash-touch-alpha",
      categories: ["receipts"],
      at: T1,
    });
    await scopeB.createApiKey({
      id: sharedKeyId,
      label: "Beta Touch",
      keyPrefix: "bydel_sk_beta006",
      keyHash: "hash-touch-beta",
      categories: ["receipts"],
      at: T1,
    });
    await scopeA.touchApiKeyLastUsed(sharedKeyId, T2);
    expect((await scopeA.getApiKey(sharedKeyId))?.last_used_at).toBe(T2);
    expect((await scopeB.getApiKey(sharedKeyId))?.last_used_at).toBeNull();
  },

  async revokeApiKey({ scopeA, scopeB }) {
    const sharedKeyId = "77777777-7777-4777-8777-777777777784";
    await scopeA.createApiKey({
      id: sharedKeyId,
      label: "Alpha Revoke",
      keyPrefix: "bydel_sk_alpha07",
      keyHash: "hash-revoke-alpha",
      categories: ["receipts"],
      at: T1,
    });
    await scopeB.createApiKey({
      id: sharedKeyId,
      label: "Beta Revoke",
      keyPrefix: "bydel_sk_beta007",
      keyHash: "hash-revoke-beta",
      categories: ["receipts"],
      at: T1,
    });
    await scopeA.revokeApiKey(sharedKeyId, T2);
    expect((await scopeA.getApiKey(sharedKeyId))?.revoked_at).toBe(T2);
    expect((await scopeB.getApiKey(sharedKeyId))?.revoked_at).toBeNull();
  },

  async deleteApiKey({ scopeA, scopeB }) {
    const sharedKeyId = "77777777-7777-4777-8777-777777777785";
    await scopeA.createApiKey({
      id: sharedKeyId,
      label: "Alpha Delete",
      keyPrefix: "bydel_sk_alpha08",
      keyHash: "hash-delete-alpha",
      categories: ["receipts"],
      at: T1,
    });
    await scopeB.createApiKey({
      id: sharedKeyId,
      label: "Beta Delete",
      keyPrefix: "bydel_sk_beta008",
      keyHash: "hash-delete-beta",
      categories: ["receipts"],
      at: T1,
    });
    expect(await scopeA.deleteApiKey(sharedKeyId)).toBe(true);
    expect(await scopeA.getApiKey(sharedKeyId)).toBeNull();
    expect((await scopeB.getApiKey(sharedKeyId))?.label).toBe("Beta Delete");
  },

  async promotePendingToSubscribed(ctx) {
    const { id } = await seedPendingShared(ctx);
    await ctx.scopeA.promotePendingToSubscribed(id, "Promoted A", "api", T2);
    expect((await ctx.scopeA.subscriberById(id))?.status).toBe("subscribed");
    expect((await ctx.scopeA.subscriberById(id))?.name).toBe("Promoted A");
    expect((await ctx.scopeB.subscriberById(id))?.status).toBe("pending");
  },

  async listSubscriberOptedOutTopics({ fixture, scopeA, scopeB }) {
    await scopeA.setSubscriberOptedOutTopics(fixture.sharedSubscriberId, [fixture.sharedCategoryId], T1);
    expect(await scopeA.listSubscriberOptedOutTopics(fixture.sharedSubscriberId)).toEqual([fixture.sharedCategoryId]);
    expect(await scopeB.listSubscriberOptedOutTopics(fixture.sharedSubscriberId)).toEqual([]);
  },

  async listSubscriberPlatforms({ fixture, scopeA, scopeB }) {
    await scopeA.touchSeenPlatform(fixture.sharedSubscriberId, "android", "1.0.0", "stable", T1);
    expect(await scopeA.listSubscriberPlatforms(fixture.sharedSubscriberId)).toContain("android");
    expect(await scopeB.listSubscriberPlatforms(fixture.sharedSubscriberId)).not.toContain("android");
  },

  async setSubscriberOptedOutTopics({ fixture, scopeA, scopeB }) {
    await scopeA.setSubscriberOptedOutTopics(fixture.sharedSubscriberId, [fixture.sharedCategoryId], T1);
    expect(await scopeA.listSubscriberOptedOutTopics(fixture.sharedSubscriberId)).toEqual([fixture.sharedCategoryId]);
    expect(await scopeB.listSubscriberOptedOutTopics(fixture.sharedSubscriberId)).toEqual([]);
    await scopeA.setSubscriberOptedOutTopics(fixture.sharedSubscriberId, [], T2);
    expect(await scopeA.listSubscriberOptedOutTopics(fixture.sharedSubscriberId)).toEqual([]);
  },

  async listPageTexts({ scopeA, scopeB }) {
    await scopeA.setPageText("subscribe", "heading", "A Heading");
    await scopeB.setPageText("subscribe", "heading", "B Heading");
    expect((await scopeA.listPageTexts()).map((r) => r.value)).toEqual(["A Heading"]);
    expect((await scopeB.listPageTexts()).map((r) => r.value)).toEqual(["B Heading"]);
  },

  async setPageText({ scopeA, scopeB }) {
    await scopeA.setPageText("subscribe", "heading", "A Heading");
    expect((await scopeA.listPageTexts()).map((r) => r.value)).toContain("A Heading");
    expect((await scopeB.listPageTexts()).map((r) => r.value)).not.toContain("A Heading");
    await scopeA.setPageText("subscribe", "heading", "A Updated");
    expect((await scopeA.listPageTexts()).filter((r) => r.key === "heading").map((r) => r.value)).toEqual(["A Updated"]);
    expect(await scopeB.listPageTexts()).toEqual([]);
  },

  async recordBlockedOrigin({ scopeA, scopeB }) {
    await scopeA.recordBlockedOrigin("https://evil.example.com", T1);
    await scopeA.recordBlockedOrigin("https://evil.example.com", T1);
    const aRows = await scopeA.listBlockedOrigins();
    expect(aRows).toHaveLength(1);
    expect(aRows[0]?.count).toBe(2);
    expect(await scopeB.listBlockedOrigins()).toEqual([]);
  },

  async listBlockedOrigins({ fixture, scopeA, scopeB }) {
    await scopeA.recordBlockedOrigin("https://evil.example.com", T1);
    await scopeB.recordBlockedOrigin("https://evil.example.com", T1);
    const aRows = await scopeA.listBlockedOrigins();
    const bRows = await scopeB.listBlockedOrigins();
    expect(aRows.map((r) => r.project_id)).toEqual([fixture.projectA]);
    expect(bRows.map((r) => r.project_id)).toEqual([fixture.projectB]);
  },

  async recordPublicRequest({ scopeA, scopeB }) {
    await scopeA.recordPublicRequest({ endpoint: "subscribe", result: "ok", at: T1 });
    const aRows = await scopeA.listPublicRequests();
    expect(aRows.map((r) => r.endpoint)).toEqual(["subscribe"]);
    expect(await scopeB.listPublicRequests()).toEqual([]);
  },

  async listPublicRequests({ scopeA, scopeB }) {
    await scopeA.recordPublicRequest({ endpoint: "subscribe", result: "ok", at: T1 });
    await scopeB.recordPublicRequest({ endpoint: "events", result: "ok", at: T1 });
    expect((await scopeA.listPublicRequests()).map((r) => r.endpoint)).toEqual(["subscribe"]);
    expect((await scopeB.listPublicRequests()).map((r) => r.endpoint)).toEqual(["events"]);
  },

  async listPublicRequestHourly({ scopeA, scopeB }) {
    await scopeA.recordPublicRequest({ endpoint: "subscribe", result: "check_email", at: T1 });
    await scopeA.recordPublicRequest({ endpoint: "subscribe", result: "check_email", at: T1 });
    await scopeB.recordPublicRequest({ endpoint: "subscribe", result: "honeypot", at: T1 });
    expect(await scopeA.listPublicRequestHourly("2026-12-14T00")).toEqual([
      { hour: "2026-12-14T01", endpoint: "subscribe", result: "check_email", count: 2 },
    ]);
    expect(await scopeB.listPublicRequestHourly("2026-12-14T00")).toEqual([
      { hour: "2026-12-14T01", endpoint: "subscribe", result: "honeypot", count: 1 },
    ]);
  },

  async listConfirmationsHourly({ scopeA, scopeB, fixture }) {
    // Both projects hold the same subscriber id and email; confirm it only in A.
    await env.DB.prepare(
      "UPDATE subscribers SET confirmed_at = ?, consent_method = 'double_opt_in' WHERE project_id = ? AND id = ?",
    )
      .bind(T2, fixture.projectA, fixture.sharedSubscriberId)
      .run();
    await env.DB.prepare("UPDATE subscribers SET confirmed_at = NULL WHERE project_id = ?").bind(fixture.projectB).run();
    expect(await scopeA.listConfirmationsHourly(T1)).toEqual([{ hour: "2026-12-14T02", n: 1 }]);
    expect(await scopeB.listConfirmationsHourly(T1)).toEqual([]);
  },

  async listHosts({ scopeA, scopeB }) {
    expect(await scopeA.listHosts()).toEqual(["alpha.example.com"]);
    expect(await scopeB.listHosts()).toEqual(["beta.example.com"]);
  },

  async getTurnstileSecretEnc({ scopeA, scopeB }) {
    await scopeA.setTurnstileSecretEnc("v1:alpha-secret", T1);
    expect(await scopeA.getTurnstileSecretEnc()).toBe("v1:alpha-secret");
    expect(await scopeB.getTurnstileSecretEnc()).toBeNull();
  },

  async setTurnstileSecretEnc({ scopeA, scopeB }) {
    await scopeA.setTurnstileSecretEnc("v1:alpha-secret", T1);
    await scopeB.setTurnstileSecretEnc("v1:beta-secret", T1);
    await scopeA.setTurnstileSecretEnc(null, T2);
    expect(await scopeA.getTurnstileSecretEnc()).toBeNull();
    expect(await scopeB.getTurnstileSecretEnc()).toBe("v1:beta-secret");
  },

  async hasUsedTurnstileToken({ scopeA, scopeB }) {
    await scopeA.recordUsedTurnstileToken("hash-shared-token", 1700000100);
    expect(await scopeA.hasUsedTurnstileToken("hash-shared-token", 1700000000)).toBe(true);
    expect(await scopeB.hasUsedTurnstileToken("hash-shared-token", 1700000000)).toBe(false);
  },

  async recordUsedTurnstileToken({ scopeA, scopeB }) {
    expect(await scopeA.recordUsedTurnstileToken("hash-shared-token", 1700000100)).toBe(true);
    expect(await scopeA.recordUsedTurnstileToken("hash-shared-token", 1700000101)).toBe(false);
    expect(await scopeB.recordUsedTurnstileToken("hash-shared-token", 1700000100)).toBe(true);
  },

  async cleanupUsedTurnstileTokens({ scopeA, scopeB }) {
    await scopeA.recordUsedTurnstileToken("hash-old", 1700000000);
    await scopeB.recordUsedTurnstileToken("hash-old", 1700000000);
    await scopeA.cleanupUsedTurnstileTokens(1700000100);
    expect(await scopeA.hasUsedTurnstileToken("hash-old", 0)).toBe(false);
    expect(await scopeB.hasUsedTurnstileToken("hash-old", 0)).toBe(true);
  },

  async getAttackState({ scopeA, scopeB }) {
    await scopeA.upsertAttackState({
      manualEnabled: true,
      autoActive: false,
      autoTriggeredAt: null,
      autoReason: null,
      baselinePerWindow: 1,
      lastWindowCount: 2,
      quietWindows: 0,
      updatedAt: T1,
    });
    expect((await scopeA.getAttackState())?.manual_enabled).toBe(1);
    expect(await scopeB.getAttackState()).toBeNull();
  },

  async upsertAttackState({ scopeA, scopeB }) {
    await scopeA.upsertAttackState({
      manualEnabled: true,
      autoActive: true,
      autoTriggeredAt: T1,
      autoReason: "spike-a",
      baselinePerWindow: 2,
      lastWindowCount: 25,
      quietWindows: 0,
      updatedAt: T1,
    });
    await scopeB.upsertAttackState({
      manualEnabled: false,
      autoActive: false,
      autoTriggeredAt: null,
      autoReason: null,
      baselinePerWindow: 0,
      lastWindowCount: 1,
      quietWindows: 0,
      updatedAt: T1,
    });
    expect((await scopeA.getAttackState())?.auto_reason).toBe("spike-a");
    expect((await scopeB.getAttackState())?.auto_active).toBe(0);
  },

  async recordSignupRateHit({ scopeA, scopeB }) {
    expect(await scopeA.recordSignupRateHit(1700000040)).toBe(1);
    expect(await scopeA.recordSignupRateHit(1700000040)).toBe(2);
    expect(await scopeB.recordSignupRateHit(1700000040)).toBe(1);
  },

  async listSignupRateWindows({ scopeA, scopeB }) {
    await scopeA.recordSignupRateHit(1700000040);
    await scopeA.recordSignupRateHit(1700000040);
    await scopeB.recordSignupRateHit(1700000040);
    const aRows = await scopeA.listSignupRateWindows(1700000000);
    const bRows = await scopeB.listSignupRateWindows(1700000000);
    expect(aRows.map((r) => r.count)).toEqual([2]);
    expect(bRows.map((r) => r.count)).toEqual([1]);
  },

  async cleanupSignupRateWindows({ scopeA, scopeB }) {
    await scopeA.recordSignupRateHit(1700000000);
    await scopeB.recordSignupRateHit(1700000000);
    await scopeA.cleanupSignupRateWindows(1700000100);
    expect(await scopeA.listSignupRateWindows(0)).toEqual([]);
    expect((await scopeB.listSignupRateWindows(0)).length).toBe(1);
  },

  async deletePageText({ scopeA, scopeB }) {
    await scopeA.setPageText("subscribe", "heading", "Alpha Heading");
    await scopeB.setPageText("subscribe", "heading", "Beta Heading");
    expect(await scopeA.deletePageText("subscribe", "heading")).toBe(true);
    expect(await scopeA.listPageTexts()).toEqual([]);
    expect((await scopeB.listPageTexts()).map((r) => r.value)).toEqual(["Beta Heading"]);
  },

  async consentSplit({ scopeA, scopeB }) {
    await scopeA.createSubscriber({
      id: SUB_ONLY_A,
      email: "consent-a@example.com",
      name: "Consent A",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "admin",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: T1,
      consentMethod: "admin",
      consentSource: "admin",
      consentAt: T1,
      at: T1,
    });
    const splitA = await scopeA.consentSplit();
    const splitB = await scopeB.consentSplit();
    expect(splitA.find((r) => r.method === "admin")?.n).toBe(1);
    expect(splitB.find((r) => r.method === "admin")).toBeUndefined();
  },

  async listProjectSuppressions({ fixture, scopeA, scopeB }) {
    await env.DB.prepare(
      "INSERT INTO suppressions (email, reason, project_id, created_at) VALUES (?, 'manual', ?, ?), (?, 'manual', ?, ?)",
    )
      .bind("supp-only-a@example.com", fixture.projectA, T1, "supp-only-b@example.com", fixture.projectB, T1)
      .run();
    const resA = await scopeA.listProjectSuppressions();
    const resB = await scopeB.listProjectSuppressions();
    expect(resA.rows.map((r) => r.email)).toContain("supp-only-a@example.com");
    expect(resA.rows.map((r) => r.email)).not.toContain("supp-only-b@example.com");
    expect(resB.rows.map((r) => r.email)).toContain("supp-only-b@example.com");
    expect(resB.rows.map((r) => r.email)).not.toContain("supp-only-a@example.com");
  },

  async countSingleOptInSubscribers({ scopeA, scopeB }) {
    await scopeA.createSubscriber({
      id: "88000000-0000-4000-8000-000000000001",
      email: "soi-clash@example.com",
      name: null,
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "app",
      source: "app",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: T1,
      consentMethod: "single_opt_in",
      consentSource: "app",
      consentAt: T1,
      at: T1,
    });
    expect(await scopeA.countSingleOptInSubscribers()).toBe(1);
    expect(await scopeB.countSingleOptInSubscribers()).toBe(0);
  },

  async listSingleOptInSubscribers({ scopeA, scopeB }) {
    await scopeA.createSubscriber({
      id: "88000000-0000-4000-8000-000000000002",
      email: "soi-list@example.com",
      name: null,
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "app",
      source: "app",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: T1,
      consentMethod: "single_opt_in",
      consentSource: "app",
      consentAt: T1,
      at: T1,
    });
    expect((await scopeA.listSingleOptInSubscribers()).map((s) => s.email)).toEqual(["soi-list@example.com"]);
    expect(await scopeB.listSingleOptInSubscribers()).toHaveLength(0);
  },

  async listReconfirmCampaigns({ scopeA, scopeB }) {
    await scopeA.createReconfirmCampaign({
      id: "rc-shared-1",
      subject: "A",
      bodyMd: "body A",
      deadlineDays: 14,
      deadlineAt: T2,
      autoUnsubscribe: false,
      status: "sent",
      total: 1,
      at: T1,
    });
    expect((await scopeA.listReconfirmCampaigns()).map((c) => c.id)).toContain("rc-shared-1");
    expect((await scopeB.listReconfirmCampaigns()).map((c) => c.id)).not.toContain("rc-shared-1");
  },

  async getReconfirmCampaign({ scopeA, scopeB }) {
    await scopeA.createReconfirmCampaign({
      id: "rc-shared-2",
      subject: "A",
      bodyMd: "body A",
      deadlineDays: 14,
      deadlineAt: T2,
      autoUnsubscribe: false,
      status: "sent",
      total: 1,
      at: T1,
    });
    expect((await scopeA.getReconfirmCampaign("rc-shared-2"))?.subject).toBe("A");
    expect(await scopeB.getReconfirmCampaign("rc-shared-2")).toBeNull();
  },

  async listReconfirmRecipients({ fixture, scopeA, scopeB }) {
    await scopeA.createReconfirmCampaign({
      id: "rc-shared-3",
      subject: "A",
      bodyMd: "body",
      deadlineDays: 14,
      deadlineAt: T2,
      autoUnsubscribe: false,
      status: "sent",
      total: 1,
      at: T1,
    });
    await scopeA.addReconfirmRecipients("rc-shared-3", [
      { subscriberId: fixture.sharedSubscriberId, email: fixture.sharedEmail, tokenHash: "h1" },
    ]);
    expect((await scopeA.listReconfirmRecipients("rc-shared-3")).total).toBe(1);
    expect((await scopeB.listReconfirmRecipients("rc-shared-3")).total).toBe(0);
  },

  async getReconfirmRecipient({ fixture, scopeA, scopeB }) {
    await scopeA.createReconfirmCampaign({
      id: "rc-shared-4",
      subject: "A",
      bodyMd: "body",
      deadlineDays: 14,
      deadlineAt: T2,
      autoUnsubscribe: false,
      status: "sent",
      total: 1,
      at: T1,
    });
    await scopeA.addReconfirmRecipients("rc-shared-4", [
      { subscriberId: fixture.sharedSubscriberId, email: fixture.sharedEmail, tokenHash: "h2" },
    ]);
    expect((await scopeA.getReconfirmRecipient("rc-shared-4", fixture.sharedSubscriberId))?.email).toBe(fixture.sharedEmail);
    expect(await scopeB.getReconfirmRecipient("rc-shared-4", fixture.sharedSubscriberId)).toBeNull();
  },

  async createReconfirmCampaign({ scopeA, scopeB }) {
    await scopeA.createReconfirmCampaign({
      id: "rc-same-id",
      subject: "Subject A",
      bodyMd: "body A",
      deadlineDays: 14,
      deadlineAt: T2,
      autoUnsubscribe: false,
      status: "sent",
      total: 1,
      at: T1,
    });
    await scopeB.createReconfirmCampaign({
      id: "rc-same-id",
      subject: "Subject B",
      bodyMd: "body B",
      deadlineDays: 14,
      deadlineAt: T2,
      autoUnsubscribe: false,
      status: "sent",
      total: 2,
      at: T1,
    });
    expect((await scopeA.getReconfirmCampaign("rc-same-id"))?.subject).toBe("Subject A");
    expect((await scopeB.getReconfirmCampaign("rc-same-id"))?.subject).toBe("Subject B");
  },

  async addReconfirmRecipients({ fixture, scopeA, scopeB }) {
    for (const s of [scopeA, scopeB]) {
      await s.createReconfirmCampaign({
        id: "rc-add",
        subject: "S",
        bodyMd: "b",
        deadlineDays: 14,
        deadlineAt: T2,
        autoUnsubscribe: false,
        status: "sent",
        total: 1,
        at: T1,
      });
    }
    await scopeA.addReconfirmRecipients("rc-add", [
      { subscriberId: fixture.sharedSubscriberId, email: fixture.sharedEmail, tokenHash: "ha" },
    ]);
    expect((await scopeA.listReconfirmRecipients("rc-add")).total).toBe(1);
    expect((await scopeB.listReconfirmRecipients("rc-add")).total).toBe(0);
  },

  async markReconfirmRecipientSent({ fixture, scopeA, scopeB }) {
    for (const s of [scopeA, scopeB]) {
      await s.createReconfirmCampaign({
        id: "rc-sent",
        subject: "S",
        bodyMd: "b",
        deadlineDays: 14,
        deadlineAt: T2,
        autoUnsubscribe: false,
        status: "sending",
        total: 1,
        at: T1,
      });
      await s.addReconfirmRecipients("rc-sent", [
        { subscriberId: fixture.sharedSubscriberId, email: fixture.sharedEmail, tokenHash: "hs" },
      ]);
    }
    await scopeA.markReconfirmRecipientSent("rc-sent", fixture.sharedSubscriberId, T2);
    expect((await scopeA.getReconfirmRecipient("rc-sent", fixture.sharedSubscriberId))?.status).toBe("sent");
    expect((await scopeB.getReconfirmRecipient("rc-sent", fixture.sharedSubscriberId))?.status).toBe("pending");
  },

  async markReconfirmRecipientFailed({ fixture, scopeA, scopeB }) {
    for (const s of [scopeA, scopeB]) {
      await s.createReconfirmCampaign({
        id: "rc-fail",
        subject: "S",
        bodyMd: "b",
        deadlineDays: 14,
        deadlineAt: T2,
        autoUnsubscribe: false,
        status: "sending",
        total: 1,
        at: T1,
      });
      await s.addReconfirmRecipients("rc-fail", [
        { subscriberId: fixture.sharedSubscriberId, email: fixture.sharedEmail, tokenHash: "hf" },
      ]);
    }
    await scopeA.markReconfirmRecipientFailed("rc-fail", fixture.sharedSubscriberId);
    expect((await scopeA.getReconfirmRecipient("rc-fail", fixture.sharedSubscriberId))?.status).toBe("failed");
    expect((await scopeB.getReconfirmRecipient("rc-fail", fixture.sharedSubscriberId))?.status).toBe("pending");
  },

  async updateReconfirmCampaignState({ scopeA, scopeB }) {
    for (const s of [scopeA, scopeB]) {
      await s.createReconfirmCampaign({
        id: "rc-state",
        subject: "S",
        bodyMd: "b",
        deadlineDays: 14,
        deadlineAt: T2,
        autoUnsubscribe: false,
        status: "sending",
        total: 1,
        at: T1,
      });
    }
    await scopeA.updateReconfirmCampaignState("rc-state", { status: "sent", sentCount: 1, at: T2 });
    expect((await scopeA.getReconfirmCampaign("rc-state"))?.status).toBe("sent");
    expect((await scopeB.getReconfirmCampaign("rc-state"))?.status).toBe("sending");
  },

  async confirmReconfirmRecipient({ scopeA, scopeB }) {
    const subId = "88000000-0000-4000-8000-000000000010";
    for (const s of [scopeA, scopeB]) {
      await s.createSubscriber({
        id: subId,
        email: "conf-shared@example.com",
        name: "Confirm Shared",
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "app",
        source: "app",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        confirmedAt: T1,
        consentMethod: "single_opt_in",
        consentSource: "app",
        consentAt: T1,
        at: T1,
      });
      await s.createReconfirmCampaign({
        id: "rc-conf",
        subject: "S",
        bodyMd: "b",
        deadlineDays: 14,
        deadlineAt: T2,
        autoUnsubscribe: false,
        status: "sent",
        total: 1,
        at: T1,
      });
      await s.addReconfirmRecipients("rc-conf", [
        { subscriberId: subId, email: "conf-shared@example.com", tokenHash: "hc" },
      ]);
    }
    expect(await scopeA.confirmReconfirmRecipient("rc-conf", subId, T2)).toBe("confirmed");
    expect((await scopeA.getReconfirmRecipient("rc-conf", subId))?.status).toBe("confirmed");
    expect((await scopeA.subscriberById(subId))?.consent_method).toBe("double_opt_in");
    expect((await scopeB.getReconfirmRecipient("rc-conf", subId))?.status).toBe("pending");
    expect((await scopeB.subscriberById(subId))?.consent_method).toBe("single_opt_in");
  },

  async finalizeReconfirmCampaign({ scopeA, scopeB }) {
    const subId = "88000000-0000-4000-8000-000000000009";
    for (const s of [scopeA, scopeB]) {
      await s.createSubscriber({
        id: subId,
        email: "fin-shared@example.com",
        name: null,
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "app",
        source: "app",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        confirmedAt: T1,
        consentMethod: "single_opt_in",
        consentSource: "app",
        consentAt: T1,
        at: T1,
      });
      await s.createReconfirmCampaign({
        id: "rc-fin",
        subject: "S",
        bodyMd: "b",
        deadlineDays: 14,
        deadlineAt: T2,
        autoUnsubscribe: false,
        status: "sent",
        total: 1,
        at: T1,
      });
      await s.addReconfirmRecipients("rc-fin", [
        { subscriberId: subId, email: "fin-shared@example.com", tokenHash: "hfin" },
      ]);
    }
    const res = await scopeA.finalizeReconfirmCampaign("rc-fin", T2);
    expect(res.unsubscribed).toBe(1);
    expect((await scopeA.subscriberById(subId))?.status).toBe("unsubscribed");
    expect((await scopeB.subscriberById(subId))?.status).toBe("subscribed");
    expect((await scopeB.getReconfirmCampaign("rc-fin"))?.status).toBe("sent");
  },

  async cancelReconfirmCampaign({ scopeA, scopeB }) {
    for (const s of [scopeA, scopeB]) {
      await s.createReconfirmCampaign({
        id: "rc-cancel",
        subject: "S",
        bodyMd: "b",
        deadlineDays: 14,
        deadlineAt: T2,
        autoUnsubscribe: false,
        status: "sent",
        total: 1,
        at: T1,
      });
    }
    expect(await scopeA.cancelReconfirmCampaign("rc-cancel", T2)).toBe(true);
    expect((await scopeA.getReconfirmCampaign("rc-cancel"))?.status).toBe("cancelled");
    expect((await scopeB.getReconfirmCampaign("rc-cancel"))?.status).toBe("sent");
  },

  async exportPerson({ fixture, scopeA, scopeB }) {
    const a = await scopeA.exportPerson(fixture.sharedEmail);
    expect(a.has_data).toBe(true);
    expect(a.project_id).toBe(fixture.projectA);
    expect(a.subscriber?.id).toBe(fixture.sharedSubscriberId);
    expect(a.subscriber?.name).toBe("Alpha Reader");
    expect(JSON.stringify(a)).not.toContain("Beta Project Reader");

    const b = await scopeB.exportPerson(fixture.sharedEmail);
    expect(b.project_id).toBe(fixture.projectB);
    expect(b.subscriber?.name).toBe("Beta Project Reader");
    expect(JSON.stringify(b)).not.toContain("Alpha Reader");

    // An address that only exists in project A is invisible to project B.
    const onlyA = await scopeB.exportPerson("only-a@example.com");
    expect(onlyA.has_data).toBe(false);
  },

  async erasePerson({ fixture, scopeA, scopeB }) {
    const countsA = await scopeA.erasePerson(fixture.sharedEmail);
    expect(countsA.subscribers).toBe(1);
    expect(await scopeA.subscriberByEmail(fixture.sharedEmail)).toBeNull();

    // Project B keeps its own copy with the same id and address.
    expect((await scopeB.subscriberById(fixture.sharedSubscriberId))?.name).toBe("Beta Project Reader");
    expect((await scopeB.subscriberByEmail(fixture.sharedEmail))?.email).toBe(fixture.sharedEmail);

    const countsB = await scopeB.erasePerson(fixture.sharedEmail);
    expect(countsB.subscribers).toBe(1);
    expect(await scopeB.subscriberByEmail(fixture.sharedEmail)).toBeNull();
  },
};

describe("H13 clash suite: scope() data layer", () => {
  it("covers every exported method of scope() without gaps", () => {
    const instance = scope(env, "alpha");
    const actualMethods = Object.keys(instance)
      .filter((k) => typeof instance[k as keyof ProjectScope] === "function")
      .sort();
    const testedMethods = Object.keys(SCOPE_CASES).sort();
    expect(testedMethods).toEqual(actualMethods);
  });

  for (const [method, runCase] of Object.entries(SCOPE_CASES)) {
    it(`scope.${method}() isolates project A and project B`, async () => {
      const ctx = await createClashContext();
      await runCase(ctx);
    });
  }
});

describe("H13 clash suite: public endpoints (/p/<slug>/..., host-mapped, and legacy)", () => {
  clashCase(
    "POST /v1/subscribe isolates new and existing clashing emails across path, host, and legacy routes",
    async (ctx) => {
      const rA = await ctx.fetchA("/v1/subscribe", jsonPost({ email: "fresh@example.com", name: "Fresh A" }));
      const rHostA = await ctx.fetchHostA("/v1/subscribe", jsonPost({ email: ctx.fixture.sharedEmail }));
      const rLegacy = await ctx.fetchDefault(
        "/api/newsletter/subscribe",
        jsonPost({ email: "fresh@example.com", name: "Fresh Default" }),
      );
      return { rA: rA.status, rHostA: rHostA.status, rLegacy: rLegacy.status };
    },
    async (ctx) => ({
      aFresh: await ctx.scopeA.subscriberByEmail("fresh@example.com"),
      bFresh: await ctx.scopeB.subscriberByEmail("fresh@example.com"),
      defFresh: await ctx.scopeDefault.subscriberByEmail("fresh@example.com"),
      aOutbox: await ctx.scopeA.listOutbox(10),
      bOutbox: await ctx.scopeB.listOutbox(10),
      aShared: await ctx.scopeA.subscriberById(ctx.fixture.sharedSubscriberId),
      bShared: await ctx.scopeB.subscriberById(ctx.fixture.sharedSubscriberId),
    }),
    (statuses, db) => {
      expect(statuses).toEqual({ rA: 200, rHostA: 200, rLegacy: 200 });
      expect(db.aFresh?.name).toBe("Fresh A");
      expect(db.bFresh).toBeNull();
      expect(db.defFresh?.name).toBe("Fresh Default");
      expect(db.aOutbox).toHaveLength(2);
      expect(db.bOutbox).toHaveLength(0);
      // Anybody can sign an address up, so it is no sign that the person is active.
      expect(db.aShared?.last_seen_at).toBeNull();
      expect(db.bShared?.last_seen_at).toBeNull();
    },
  );

  clashCase(
    "POST /v1/subscribe confirmation throttle isolates project A from B (1/project/24h each)",
    async (ctx) => {
      const target = "throttle-clash@example.com";
      const a1 = await ctx.fetchA("/v1/subscribe", jsonPost({ email: target }, { "cf-connecting-ip": "198.51.100.20" }));
      const a2 = await ctx.fetchA("/v1/subscribe", jsonPost({ email: target }, { "cf-connecting-ip": "198.51.100.21" }));
      // Throttled on project A must NOT consume project B's per-project allowance.
      const b1 = await ctx.fetchB("/v1/subscribe", jsonPost({ email: target }, { "cf-connecting-ip": "198.51.100.22" }));
      const b2 = await ctx.fetchB("/v1/subscribe", jsonPost({ email: target }, { "cf-connecting-ip": "198.51.100.23" }));
      return {
        a1: await a1.json(),
        a2: await a2.json(),
        b1: await b1.json(),
        b2: await b2.json(),
      };
    },
    async (ctx) => ({
      aOutbox: await ctx.scopeA.listOutbox(10),
      bOutbox: await ctx.scopeB.listOutbox(10),
    }),
    (res, db) => {
      expect(res.a1).toEqual({ ok: true, next: "check_email" });
      expect(res.a2).toEqual({ ok: true, next: "check_email" });
      expect(res.b1).toEqual({ ok: true, next: "check_email" });
      expect(res.b2).toEqual({ ok: true, next: "check_email" });
      expect(db.aOutbox).toHaveLength(1);
      expect(db.bOutbox).toHaveLength(1);
    },
  );

  clashCase(
    "GET & POST /subscribe/confirm rejects project A token under project B and legacy paths without touching A",
    async (ctx) => {
      const { id } = await seedPendingShared(ctx);
      const tokenA = await newConfirmToken(env, "alpha", id, "nonce-alpha-1234567890abcdef");
      const getCross = await ctx.fetchB(`/subscribe/confirm?t=${encodeURIComponent(tokenA)}`);
      const postCross = await ctx.fetchB("/subscribe/confirm", formPost({ t: tokenA }));
      const resendCross = await ctx.fetchB("/subscribe/confirm", formPost({ t: tokenA, resend: "1" }));
      const legacyCross = await ctx.fetchDefault("/subscribe/confirm", formPost({ t: tokenA }));
      return {
        getCross: getCross.status,
        postCross: postCross.status,
        resendCross: resendCross.status,
        legacyCross: legacyCross.status,
        id,
        tokenA,
      };
    },
    async (ctx) => {
      const id = "55555555-5555-4555-8555-555555555555";
      const tokenA = await newConfirmToken(env, "alpha", id, "nonce-alpha-1234567890abcdef");
      const beforeA = await ctx.scopeA.subscriberById(id);
      const beforeB = await ctx.scopeB.subscriberById(id);
      const okA = await ctx.fetchA("/subscribe/confirm", formPost({ t: tokenA }));
      return {
        beforeAStatus: beforeA?.status,
        beforeBStatus: beforeB?.status,
        okAStatus: okA.status,
        afterAStatus: (await ctx.scopeA.subscriberById(id))?.status,
        afterBStatus: (await ctx.scopeB.subscriberById(id))?.status,
        bOutbox: await ctx.scopeB.listOutbox(10),
      };
    },
    (cross, own) => {
      expect(cross.getCross).toBe(400);
      expect(cross.postCross).toBe(400);
      expect(cross.resendCross).toBe(400);
      expect(cross.legacyCross).toBe(400);
      expect(own.beforeAStatus).toBe("pending");
      expect(own.beforeBStatus).toBe("pending");
      expect(own.okAStatus).toBe(200);
      expect(own.afterAStatus).toBe("subscribed");
      expect(own.afterBStatus).toBe("pending");
      expect(own.bOutbox).toHaveLength(0);
    },
  );

  clashCase(
    "GET & POST /subscribe/unsubscribe with A-only or shared token never unsubscribes A when hit on B or legacy",
    async (ctx) => {
      await ctx.scopeA.createSubscriber({
        id: SUB_ONLY_A,
        email: "only-a@example.com",
        name: "Only A",
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        at: T1,
      });
      const onlyAToken = await linkToken(env, SUB_ONLY_A, "unsubscribe", ctx.fixture.projectA);
      const sharedToken = await linkToken(env, ctx.fixture.sharedSubscriberId, "unsubscribe", ctx.fixture.projectA);

      const getOnlyAOnB = await ctx.fetchB(`/subscribe/unsubscribe?t=${encodeURIComponent(onlyAToken)}`);
      const postOnlyAOnB = await ctx.fetchB("/subscribe/unsubscribe", formPost({ t: onlyAToken }));
      const postOnlyAOnLegacy = await ctx.fetchDefault("/subscribe/unsubscribe", formPost({ t: onlyAToken }));
      const postSharedOnB = await ctx.fetchB("/subscribe/unsubscribe", formPost({ t: sharedToken }));
      const sharedTokenB = await linkToken(env, ctx.fixture.sharedSubscriberId, "unsubscribe", ctx.fixture.projectB);
      const postSharedBOnB = await ctx.fetchB("/subscribe/unsubscribe", formPost({ t: sharedTokenB }));
      return {
        getOnlyAOnB: getOnlyAOnB.status,
        postOnlyAOnB: postOnlyAOnB.status,
        postOnlyAOnLegacy: postOnlyAOnLegacy.status,
        postSharedOnB: postSharedOnB.status,
        postSharedBOnB: postSharedBOnB.status,
      };
    },
    async (ctx) => ({
      onlyA: await ctx.scopeA.subscriberById(SUB_ONLY_A),
      sharedA: await ctx.scopeA.subscriberById(ctx.fixture.sharedSubscriberId),
      sharedB: await ctx.scopeB.subscriberById(ctx.fixture.sharedSubscriberId),
      sharedDefault: await ctx.scopeDefault.subscriberById(ctx.fixture.sharedSubscriberId),
    }),
    (res, db) => {
      expect(res.getOnlyAOnB).toBe(400);
      expect(res.postOnlyAOnB).toBe(400);
      expect(res.postOnlyAOnLegacy).toBe(400);
      expect(res.postSharedOnB).toBe(400);
      expect(res.postSharedBOnB).toBe(200);
      expect(db.onlyA?.status).toBe("subscribed");
      expect(db.sharedA?.status).toBe("subscribed");
      expect(db.sharedB?.status).toBe("unsubscribed");
      expect(db.sharedDefault?.status).toBe("subscribed");
    },
    { seedDefault: true },
  );

  clashCase(
    "GET & POST /subscribe/manage isolates subscriber reads and updates across A, B, and legacy",
    async (ctx) => {
      await ctx.scopeA.createSubscriber({
        id: SUB_ONLY_A,
        email: "only-a@example.com",
        name: "Only A",
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        at: T1,
      });
      const onlyAToken = await linkToken(env, SUB_ONLY_A, "manage", ctx.fixture.projectA);
      const sharedToken = await linkToken(env, ctx.fixture.sharedSubscriberId, "manage", ctx.fixture.projectA);

      const getOnlyAOnB = await ctx.fetchB(`/subscribe/manage?t=${encodeURIComponent(onlyAToken)}`);
      const postOnlyAOnB = await ctx.fetchB("/subscribe/manage", formPost({ t: onlyAToken, name: "Hijack" }));
      const getA = await ctx.fetchA(`/subscribe/manage?t=${encodeURIComponent(sharedToken)}`);
      const sharedTokenB = await linkToken(env, ctx.fixture.sharedSubscriberId, "manage", ctx.fixture.projectB);
      const getB = await ctx.fetchB(`/subscribe/manage?t=${encodeURIComponent(sharedTokenB)}`);
      const postA = await ctx.fetchA(
        "/subscribe/manage",
        formPost({ t: sharedToken, name: "Alpha Managed", channel: "beta" }),
      );
      const sharedTokenDefault = await linkToken(env, ctx.fixture.sharedSubscriberId, "manage", "default");
      const postLegacy = await ctx.fetchDefault(
        "/subscribe/manage",
        formPost({ t: sharedTokenDefault, name: "Default Managed", channel: "stable" }),
      );
      return {
        getOnlyAOnB: getOnlyAOnB.status,
        postOnlyAOnB: postOnlyAOnB.status,
        htmlA: await getA.text(),
        htmlB: await getB.text(),
        postAStatus: postA.status,
        postLegacyStatus: postLegacy.status,
      };
    },
    async (ctx) => ({
      onlyA: await ctx.scopeA.subscriberById(SUB_ONLY_A),
      subA: await ctx.scopeA.subscriberById(ctx.fixture.sharedSubscriberId),
      subB: await ctx.scopeB.subscriberById(ctx.fixture.sharedSubscriberId),
      subDefault: await ctx.scopeDefault.subscriberById(ctx.fixture.sharedSubscriberId),
    }),
    (res, db) => {
      expect(res.getOnlyAOnB).toBe(400);
      expect(res.postOnlyAOnB).toBe(400);
      expect(res.htmlA).toContain("Alpha Reader");
      expect(res.htmlA).not.toContain("Beta Project Reader");
      expect(res.htmlB).toContain("Beta Project Reader");
      expect(res.htmlB).not.toContain("Alpha Reader");
      expect(res.postAStatus).toBe(200);
      expect(res.postLegacyStatus).toBe(200);
      expect(db.onlyA?.name).toBe("Only A");
      expect(db.subA?.name).toBe("Alpha Managed");
      expect(db.subA?.channel).toBe("beta");
      expect(db.subB?.name).toBe("Beta Project Reader");
      expect(db.subB?.channel).toBe("beta");
      expect(db.subDefault?.name).toBe("Default Managed");
    },
    { seedDefault: true },
  );

  clashCase(
    "POST /v1/status and legacy /api/newsletter/status isolate clashing install_ids",
    async (ctx) => {
      await ctx.scopeA.linkInstall("inst-only-a", ctx.fixture.sharedSubscriberId, "linux", "1.0.0", "stable", T1);
      const crossB = await ctx.fetchB("/v1/status", jsonPost({ install_id: "inst-only-a" }));
      const aSeenAfterCrossB = (await ctx.scopeA.subscriberById(ctx.fixture.sharedSubscriberId))?.last_seen_at ?? null;

      const statusA = await ctx.fetchA(
        "/v1/status",
        jsonPost({ install_id: ctx.fixture.sharedInstallId, platform: "android", version: "2.5.0" }),
      );
      const bSeenAfterA = (await ctx.scopeB.subscriberById(ctx.fixture.sharedSubscriberId))?.last_seen_at ?? null;
      const defSeenAfterA =
        (await ctx.scopeDefault.subscriberById(ctx.fixture.sharedSubscriberId))?.last_seen_at ?? null;

      const statusB = await ctx.fetchB("/v1/status", jsonPost({ install_id: ctx.fixture.sharedInstallId }));
      const defSeenAfterB =
        (await ctx.scopeDefault.subscriberById(ctx.fixture.sharedSubscriberId))?.last_seen_at ?? null;

      const statusLegacy = await ctx.fetchDefault(
        "/api/newsletter/status",
        jsonPost({ install_id: ctx.fixture.sharedInstallId }),
      );
      return {
        crossB: await crossB.json(),
        aSeenAfterCrossB,
        statusA: await statusA.json(),
        bSeenAfterA,
        defSeenAfterA,
        statusB: await statusB.json(),
        defSeenAfterB,
        statusLegacy: await statusLegacy.json(),
      };
    },
    async (ctx) => ({
      subA: await ctx.scopeA.subscriberById(ctx.fixture.sharedSubscriberId),
      subB: await ctx.scopeB.subscriberById(ctx.fixture.sharedSubscriberId),
      subDefault: await ctx.scopeDefault.subscriberById(ctx.fixture.sharedSubscriberId),
    }),
    (res, db) => {
      expect(res.crossB).toMatchObject({ ok: true, state: "not_asked", channel: null });
      expect(res.aSeenAfterCrossB).toBeNull();
      expect(res.statusA).toMatchObject({ ok: true, state: "subscribed", channel: "stable" });
      expect(res.bSeenAfterA).toBeNull();
      expect(res.defSeenAfterA).toBeNull();
      expect(res.statusB).toMatchObject({ ok: true, state: "subscribed", channel: "beta" });
      expect(res.defSeenAfterB).toBeNull();
      expect(res.statusLegacy).toMatchObject({ ok: true, state: "subscribed", channel: "stable" });
      expect(db.subA?.last_seen_at).not.toBeNull();
      expect(db.subB?.last_seen_at).not.toBeNull();
      expect(db.subDefault?.last_seen_at).not.toBeNull();
    },
    { seedDefault: true },
  );

  clashCase(
    "POST /v1/events and legacy /api/newsletter/events isolate install_events per project",
    async (ctx) => {
      const rA = await ctx.fetchA(
        "/v1/events",
        jsonPost({ install_id: ctx.fixture.sharedInstallId, event: "prompt_shown", platform: "linux" }),
      );
      const rLegacy = await ctx.fetchDefault(
        "/api/newsletter/events",
        jsonPost({ install_id: ctx.fixture.sharedInstallId, event: "settings_opened", platform: "linux" }),
      );
      return { rA: rA.status, rLegacy: rLegacy.status };
    },
    async (ctx) => ({
      statsA: await ctx.scopeA.overviewStats("2026-12-01"),
      statsB: await ctx.scopeB.overviewStats("2026-12-01"),
      statsDefault: await ctx.scopeDefault.overviewStats("2026-12-01"),
    }),
    (statuses, stats) => {
      expect(statuses).toEqual({ rA: 200, rLegacy: 200 });
      expect(stats.statsA.promptEvents?.shown).toBe(1);
      expect(stats.statsB.promptEvents?.shown).toBe(0);
      expect(stats.statsDefault.promptEvents?.shown).toBe(0);
    },
    { seedDefault: true },
  );
});

describe("H13 clash suite: admin endpoints (/api/newsletter/admin/*)", () => {
  adminClashCase(
    "GET /api/newsletter/admin/overview reports only default project counts and recent campaigns",
    async (ctx) => {
      await ctx.scopeA.createSubscriber({
        id: SUB_ONLY_A,
        email: "extra-a@example.com",
        name: "Extra A",
        status: "pending",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: "h",
        confirmExpiresAt: T2,
        at: T1,
      });
      await ctx.scopeB.createCampaign({
        id: "bbbbbbbb-2222-4222-8222-222222222222",
        categoryId: ctx.fixture.sharedCategoryId,
        subject: "Beta Secret Campaign",
        preview: "",
        bodyMd: "",
        audience: "all",
        platform: null,
        at: T1,
      });
      const res = await ctx.adminFetch("/api/newsletter/admin/overview");
      return { status: res.status, body: (await res.json()) as { cards: { subscribed: number; pending: number }; recent: { subject: string }[] } };
    },
    async (ctx) => ctx.scopeA.overviewStats("2026-12-01"),
    (admin, aStats) => {
      expect(admin.status).toBe(200);
      expect(admin.body.cards.subscribed).toBe(1);
      expect(admin.body.cards.pending).toBe(0);
      expect(admin.body.recent.map((c) => c.subject)).toEqual(["Default Issue 1"]);
      expect(aStats.counts?.pending).toBe(1);
    },
  );

  adminClashCase(
    "GET /api/newsletter/admin/subscribers and .csv never leak alpha or beta-proj rows",
    async (ctx) => {
      await ctx.scopeA.createSubscriber({
        id: SUB_ONLY_A,
        email: "alpha-only@example.com",
        name: "Alpha Secret",
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        at: T1,
      });
      const listRes = await ctx.adminFetch("/api/newsletter/admin/subscribers");
      const queryRes = await ctx.adminFetch("/api/newsletter/admin/subscribers?query=alpha-only");
      const csvRes = await ctx.adminFetch("/api/newsletter/admin/subscribers.csv");
      return {
        list: (await listRes.json()) as { total: number; rows: { name: string }[] },
        query: (await queryRes.json()) as { total: number; rows: unknown[] },
        csv: await csvRes.text(),
      };
    },
    async (ctx) => ctx.scopeA.listSubscribers({}, 50, 0),
    (admin, aList) => {
      expect(admin.list.total).toBe(1);
      expect(admin.list.rows.map((r) => r.name)).toEqual(["Default Reader"]);
      expect(admin.query.total).toBe(0);
      expect(admin.csv).toContain("Default Reader");
      expect(admin.csv).not.toContain("Alpha Reader");
      expect(admin.csv).not.toContain("Beta Project Reader");
      expect(admin.csv).not.toContain("Alpha Secret");
      expect(aList.total).toBe(2);
    },
  );

  adminClashCase(
    "PATCH & DELETE /api/newsletter/admin/subscribers/:id act only on default, never alpha or beta-proj",
    async (ctx) => {
      await ctx.scopeA.createSubscriber({
        id: SUB_ONLY_A,
        email: "alpha-only@example.com",
        name: "Alpha Secret",
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        at: T1,
      });
      const patchMissing = await ctx.adminFetch(
        `/api/newsletter/admin/subscribers/${SUB_ONLY_A}`,
        jsonPatch({ name: "Hijacked" }),
      );
      const patchShared = await ctx.adminFetch(
        `/api/newsletter/admin/subscribers/${ctx.fixture.sharedSubscriberId}`,
        jsonPatch({ name: "Default Patched" }),
      );
      const delOnlyA = await ctx.adminFetch(`/api/newsletter/admin/subscribers/${SUB_ONLY_A}`, { method: "DELETE" });
      const delShared = await ctx.adminFetch(
        `/api/newsletter/admin/subscribers/${ctx.fixture.sharedSubscriberId}`,
        { method: "DELETE" },
      );
      return {
        patchMissing: patchMissing.status,
        patchShared: patchShared.status,
        delOnlyA: delOnlyA.status,
        delShared: delShared.status,
      };
    },
    async (ctx) => ({
      defShared: await ctx.scopeDefault.subscriberById(ctx.fixture.sharedSubscriberId),
      aOnly: await ctx.scopeA.subscriberById(SUB_ONLY_A),
      aShared: await ctx.scopeA.subscriberById(ctx.fixture.sharedSubscriberId),
      bShared: await ctx.scopeB.subscriberById(ctx.fixture.sharedSubscriberId),
    }),
    (res, db) => {
      expect(res.patchMissing).toBe(404);
      expect(res.patchShared).toBe(200);
      expect(res.delOnlyA).toBe(404);
      expect(res.delShared).toBe(200);
      expect(db.defShared).toBeNull();
      expect(db.aOnly?.name).toBe("Alpha Secret");
      expect(db.aShared?.name).toBe("Alpha Reader");
      expect(db.bShared?.name).toBe("Beta Project Reader");
    },
  );

  adminClashCase(
    "GET, POST, PATCH, DELETE /api/newsletter/admin/campaigns* act only on default",
    async (ctx) => {
      await ctx.scopeA.createCampaign({
        id: CAMP_ONLY_A,
        categoryId: ctx.fixture.sharedCategoryId,
        subject: "Alpha Secret Campaign",
        preview: "",
        bodyMd: "",
        audience: "all",
        platform: null,
        at: T1,
      });
      const listRes = await ctx.adminFetch("/api/newsletter/admin/campaigns");
      const getMissing = await ctx.adminFetch(`/api/newsletter/admin/campaigns/${CAMP_ONLY_A}`);
      const getShared = await ctx.adminFetch(`/api/newsletter/admin/campaigns/${ctx.fixture.sharedCampaignId}`);
      const patchMissing = await ctx.adminFetch(
        `/api/newsletter/admin/campaigns/${CAMP_ONLY_A}`,
        jsonPatch({ subject: "Hijacked" }),
      );
      const patchShared = await ctx.adminFetch(
        `/api/newsletter/admin/campaigns/${ctx.fixture.sharedCampaignId}`,
        jsonPatch({ subject: "Default Updated" }),
      );
      const createRes = await ctx.adminFetch(
        "/api/newsletter/admin/campaigns",
        jsonPost({ subject: "Created In Default" }),
      );
      const delMissing = await ctx.adminFetch(`/api/newsletter/admin/campaigns/${CAMP_ONLY_A}`, { method: "DELETE" });
      const delShared = await ctx.adminFetch(`/api/newsletter/admin/campaigns/${ctx.fixture.sharedCampaignId}`, {
        method: "DELETE",
      });
      return {
        list: (await listRes.json()) as { rows: { subject: string }[] },
        getMissing: getMissing.status,
        getShared: (await getShared.json()) as { campaign: { subject: string } },
        patchMissing: patchMissing.status,
        patchShared: patchShared.status,
        createStatus: createRes.status,
        delMissing: delMissing.status,
        delShared: delShared.status,
      };
    },
    async (ctx) => ({
      defList: await ctx.scopeDefault.listCampaigns(50),
      aOnly: await ctx.scopeA.getCampaign(CAMP_ONLY_A),
      aShared: await ctx.scopeA.getCampaign(ctx.fixture.sharedCampaignId),
      bShared: await ctx.scopeB.getCampaign(ctx.fixture.sharedCampaignId),
    }),
    (res, db) => {
      expect(res.list.rows.map((r) => r.subject)).toEqual(["Default Issue 1"]);
      expect(res.getMissing).toBe(404);
      expect(res.getShared.campaign.subject).toBe("Default Issue 1");
      expect(res.patchMissing).toBe(404);
      expect(res.patchShared).toBe(200);
      expect(res.createStatus).toBe(201);
      expect(res.delMissing).toBe(404);
      expect(res.delShared).toBe(200);
      expect(db.defList.map((c) => c.subject)).toEqual(["Created In Default"]);
      expect(db.aOnly?.subject).toBe("Alpha Secret Campaign");
      expect(db.aShared?.subject).toBe("Alpha Issue 1");
      expect(db.bShared?.subject).toBe("Beta Project Issue 1");
    },
  );

  adminClashCase(
    "POST /api/newsletter/admin/campaigns/:id/{preview,test,queue,batch,cancel} act only on default",
    async (ctx) => {
      await ctx.scopeA.createCampaign({
        id: CAMP_ONLY_A,
        categoryId: ctx.fixture.sharedCategoryId,
        subject: "Alpha Secret Campaign",
        preview: "",
        bodyMd: "",
        audience: "all",
        platform: null,
        at: T1,
      });
      const id = ctx.fixture.sharedCampaignId;
      const previewShared = await ctx.adminFetch(`/api/newsletter/admin/campaigns/${id}/preview`, jsonPost({}));
      const previewMissing = await ctx.adminFetch(`/api/newsletter/admin/campaigns/${CAMP_ONLY_A}/preview`, jsonPost({}));
      const testShared = await ctx.adminFetch(
        `/api/newsletter/admin/campaigns/${id}/test`,
        jsonPost({ to: "qa@example.com" }),
      );
      const testMissing = await ctx.adminFetch(
        `/api/newsletter/admin/campaigns/${CAMP_ONLY_A}/test`,
        jsonPost({ to: "qa@example.com" }),
      );
      const queueShared = await ctx.adminFetch(`/api/newsletter/admin/campaigns/${id}/queue`, { method: "POST" });
      const queueMissing = await ctx.adminFetch(`/api/newsletter/admin/campaigns/${CAMP_ONLY_A}/queue`, {
        method: "POST",
      });
      const batchShared = await ctx.adminFetch(`/api/newsletter/admin/campaigns/${id}/batch`, jsonPost({ size: 10 }));
      const batchMissing = await ctx.adminFetch(
        `/api/newsletter/admin/campaigns/${CAMP_ONLY_A}/batch`,
        jsonPost({ size: 10 }),
      );
      const cancelMissing = await ctx.adminFetch(`/api/newsletter/admin/campaigns/${CAMP_ONLY_A}/cancel`, {
        method: "POST",
      });
      // Create a second draft campaign in default + shared id in A/B? Instead cancel a fresh queued one in default.
      const cancelId = "cccccccc-2222-4222-8222-222222222222";
      await ctx.scopeDefault.createCampaign({
        id: cancelId,
        categoryId: ctx.fixture.sharedCategoryId,
        subject: "Cancelable Default",
        preview: "",
        bodyMd: "",
        audience: "all",
        platform: null,
        at: T1,
      });
      await ctx.scopeA.createCampaign({
        id: cancelId,
        categoryId: ctx.fixture.sharedCategoryId,
        subject: "Cancelable Alpha",
        preview: "",
        bodyMd: "",
        audience: "all",
        platform: null,
        at: T1,
      });
      const cancelShared = await ctx.adminFetch(`/api/newsletter/admin/campaigns/${cancelId}/cancel`, { method: "POST" });

      return {
        previewShared: (await previewShared.json()) as { subject: string },
        previewMissing: previewMissing.status,
        testShared: testShared.status,
        testMissing: testMissing.status,
        queueShared: (await queueShared.json()) as { total: number },
        queueMissing: queueMissing.status,
        batchShared: (await batchShared.json()) as { sent: number },
        batchMissing: batchMissing.status,
        cancelMissing: cancelMissing.status,
        cancelShared: cancelShared.status,
        cancelId,
      };
    },
    async (ctx) => ({
      defOutbox: await ctx.scopeDefault.listOutbox(50),
      aOutbox: await ctx.scopeA.listOutbox(50),
      bOutbox: await ctx.scopeB.listOutbox(50),
      aCampaign: await ctx.scopeA.getCampaign(ctx.fixture.sharedCampaignId),
      bCampaign: await ctx.scopeB.getCampaign(ctx.fixture.sharedCampaignId),
      aCancel: await ctx.scopeA.getCampaign("cccccccc-2222-4222-8222-222222222222"),
      defCancel: await ctx.scopeDefault.getCampaign("cccccccc-2222-4222-8222-222222222222"),
    }),
    (res, db) => {
      expect(res.previewShared.subject).toBe("Default Issue 1");
      expect(res.previewMissing).toBe(404);
      expect(res.testShared).toBe(200);
      expect(res.testMissing).toBe(404);
      expect(res.queueShared.total).toBe(1);
      expect(res.queueMissing).toBe(404);
      expect(res.batchShared.sent).toBe(1);
      expect(res.batchMissing).toBe(404);
      expect(res.cancelMissing).toBe(404);
      expect(res.cancelShared).toBe(200);
      expect(db.defOutbox).toHaveLength(2);
      expect(db.aOutbox).toHaveLength(0);
      expect(db.bOutbox).toHaveLength(0);
      expect(db.aCampaign?.status).toBe("draft");
      expect(db.bCampaign?.status).toBe("draft");
      expect(db.defCancel?.status).toBe("cancelled");
      expect(db.aCancel?.status).toBe("draft");
    },
  );

  adminClashCase(
    "GET, GET/:id, DELETE /api/newsletter/admin/outbox isolate outbox items per project",
    async (ctx) => {
      await ctx.scopeDefault.insertOutbox([
        {
          id: "dddddddd-3333-4333-8333-333333333333",
          categoryId: "updates",
          to: ctx.fixture.sharedEmail,
          from: "Default <news@example.com>",
          subject: "Default Outbox Item",
          html: "<p>D</p>",
          text: "D",
          createdAt: T1,
        },
      ]);
      await ctx.scopeA.insertOutbox([
        {
          id: OUTBOX_A,
          categoryId: "updates",
          to: ctx.fixture.sharedEmail,
          from: "Alpha <news@example.com>",
          subject: "Alpha Outbox Item",
          html: "<p>A</p>",
          text: "A",
          createdAt: T1,
        },
      ]);
      const listRes = await ctx.adminFetch("/api/newsletter/admin/outbox");
      const getMissing = await ctx.adminFetch(`/api/newsletter/admin/outbox/${OUTBOX_A}`);
      const getOwn = await ctx.adminFetch("/api/newsletter/admin/outbox/dddddddd-3333-4333-8333-333333333333");
      const delRes = await ctx.adminFetch("/api/newsletter/admin/outbox", { method: "DELETE" });
      return {
        list: (await listRes.json()) as { rows: { subject: string }[] },
        getMissing: getMissing.status,
        getOwn: getOwn.status,
        delStatus: delRes.status,
      };
    },
    async (ctx) => ({
      defOutbox: await ctx.scopeDefault.listOutbox(50),
      aOutbox: await ctx.scopeA.listOutbox(50),
    }),
    (res, db) => {
      expect(res.list.rows.map((r) => r.subject)).toEqual(["Default Outbox Item"]);
      expect(res.getMissing).toBe(404);
      expect(res.getOwn).toBe(200);
      expect(res.delStatus).toBe(200);
      expect(db.defOutbox).toHaveLength(0);
      expect(db.aOutbox.map((r) => r.subject)).toEqual(["Alpha Outbox Item"]);
    },
  );

  adminClashCase(
    "GET & PUT /api/newsletter/admin/settings updates default sender without touching alpha or beta-proj",
    async (ctx) => {
      const getRes = await ctx.adminFetch("/api/newsletter/admin/settings");
      const putRes = await ctx.adminFetch(
        "/api/newsletter/admin/settings",
        jsonPut({ from_name: "Updated Default", from_address: "def-updated@example.com" }),
      );
      return { getStatus: getRes.status, putStatus: putRes.status };
    },
    async (ctx) => ({
      defSenders: await ctx.scopeDefault.listSenders(),
      aSenders: await ctx.scopeA.listSenders(),
      bSenders: await ctx.scopeB.listSenders(),
    }),
    (res, db) => {
      expect(res.getStatus).toBe(200);
      expect(res.putStatus).toBe(200);
      expect(db.defSenders[0]?.from_address).toBe("def-updated@example.com");
      expect(db.aSenders[0]?.from_address).toBe("news@example.com");
      expect(db.bSenders[0]?.from_address).toBe("news@example.com");
    },
  );

  adminClashCase(
    "GET /api/admin/people/export groups the clashing email by project and never leaks another address",
    async (ctx) => {
      await ctx.scopeA.createSubscriber({
        id: SUB_ONLY_A,
        email: "alpha-only@example.com",
        name: "Alpha Secret",
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        at: T1,
      });
      const res = await ctx.adminFetch(
        `/api/admin/people/export?email=${encodeURIComponent(ctx.fixture.sharedEmail)}`,
      );
      const text = await res.text();
      return { status: res.status, text, doc: JSON.parse(text) as { projects: { project_id: string; subscriber: { id: string; name: string } }[] } };
    },
    async (ctx) => ({ aOnly: await ctx.scopeA.subscriberByEmail("alpha-only@example.com") }),
    (res, db, ctx) => {
      expect(res.status).toBe(200);
      const byProject = new Map(res.doc.projects.map((p) => [p.project_id, p]));
      expect(byProject.get("default")?.subscriber.name).toBe("Default Reader");
      expect(byProject.get("alpha")?.subscriber.name).toBe("Alpha Reader");
      expect(byProject.get("beta-proj")?.subscriber.name).toBe("Beta Project Reader");
      for (const project of res.doc.projects) {
        expect(project.subscriber.id).toBe(ctx.fixture.sharedSubscriberId);
      }
      expect(res.text).not.toContain("alpha-only@example.com");
      expect(res.text).not.toContain("Alpha Secret");
      expect(db.aOnly?.name).toBe("Alpha Secret");
    },
  );

  adminClashCase(
    "POST /api/admin/people/delete erases the clashing email in both projects and leaves other emails untouched",
    async (ctx) => {
      await ctx.scopeA.createSubscriber({
        id: SUB_ONLY_A,
        email: "keep-a@example.com",
        name: "Keep A",
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        at: T1,
      });
      await ctx.scopeB.createSubscriber({
        id: SUB_ONLY_B,
        email: "keep-b@example.com",
        name: "Keep B",
        status: "subscribed",
        channel: "beta",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        at: T1,
      });
      const res = await ctx.adminFetch(
        "/api/admin/people/delete",
        jsonPost({ email: ctx.fixture.sharedEmail, confirm: ctx.fixture.sharedEmail }),
      );
      const body = (await res.json()) as {
        projects: { project_id: string }[];
        totals: Record<string, number>;
      };
      return { status: res.status, projects: body.projects.map((p) => p.project_id).sort(), totals: body.totals };
    },
    async (ctx) => ({
      aKeep: await ctx.scopeA.subscriberByEmail("keep-a@example.com"),
      bKeep: await ctx.scopeB.subscriberByEmail("keep-b@example.com"),
    }),
    (res, db) => {
      expect(res.status).toBe(200);
      expect(res.projects).toEqual(["alpha", "beta-proj", "default"]);
      expect(res.totals.subscribers).toBe(3);
      expect(db.aKeep?.name).toBe("Keep A");
      expect(db.bKeep?.name).toBe("Keep B");
    },
  );
});

describe("H13 clash suite: isolation rules 5.3, 5.4, and 5.6", () => {
  it("rule 5.3 triggers reject all cross-project category, sender, layout, campaign, recipient, and topic references", async () => {
    const { fixture, scopeA, scopeB } = await createClashContext();

    await scopeB.createSender({
      id: "sender-only-b",
      label: "B Sender",
      fromName: "B",
      fromAddress: "b-only@example.com",
    });
    await scopeB.createLayout({
      id: "layout-only-b",
      name: "B Layout",
      html: "{{content}}",
      text: "{{content}}",
    });
    await scopeB.createCategory({
      id: "cat-only-b",
      type: "topic",
      label: "B Cat",
    });
    await scopeB.createSubscriber({
      id: SUB_ONLY_B,
      email: "sub-only-b@example.com",
      name: "Sub B",
      status: "subscribed",
      channel: "beta",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: T1,
    });
    await scopeB.createCampaign({
      id: "bbbbbbbb-2222-4222-8222-222222222222",
      categoryId: "cat-only-b",
      subject: "B Only Camp",
      preview: "",
      bodyMd: "",
      audience: "all",
      platform: null,
      at: T1,
    });
    await scopeA.createCategory({
      id: "system-cat-a",
      type: "system",
      label: "System A",
    });

    // Category INSERT / UPDATE cross-project sender_id and layout_id
    await expect(
      scopeA.createCategory({ id: "bad-1", type: "topic", label: "Bad", senderId: "sender-only-b" }),
    ).rejects.toThrow(/sender_id/);
    await expect(
      env.DB.prepare("UPDATE categories SET sender_id = ? WHERE project_id = ? AND id = ?")
        .bind("sender-only-b", fixture.projectA, fixture.sharedCategoryId)
        .run(),
    ).rejects.toThrow(/sender_id/);

    await expect(
      scopeA.createCategory({ id: "bad-2", type: "topic", label: "Bad", layoutId: "layout-only-b" }),
    ).rejects.toThrow(/layout_id/);
    await expect(
      env.DB.prepare("UPDATE categories SET layout_id = ? WHERE project_id = ? AND id = ?")
        .bind("layout-only-b", fixture.projectA, fixture.sharedCategoryId)
        .run(),
    ).rejects.toThrow(/layout_id/);

    // Campaign INSERT / UPDATE cross-project category_id and layout_id
    await expect(
      scopeA.createCampaign({
        id: CAMP_ONLY_A,
        categoryId: "cat-only-b",
        subject: "Bad",
        preview: "",
        bodyMd: "",
        audience: "all",
        platform: null,
        at: T1,
      }),
    ).rejects.toThrow(/category_id/);
    await expect(
      env.DB.prepare("UPDATE campaigns SET category_id = ? WHERE project_id = ? AND id = ?")
        .bind("cat-only-b", fixture.projectA, fixture.sharedCampaignId)
        .run(),
    ).rejects.toThrow(/category_id/);

    await expect(
      scopeA.createCampaign({
        id: CAMP_ONLY_A,
        categoryId: fixture.sharedCategoryId,
        layoutId: "layout-only-b",
        subject: "Bad",
        preview: "",
        bodyMd: "",
        audience: "all",
        platform: null,
        at: T1,
      }),
    ).rejects.toThrow(/layout_id/);
    await expect(
      env.DB.prepare("UPDATE campaigns SET layout_id = ? WHERE project_id = ? AND id = ?")
        .bind("layout-only-b", fixture.projectA, fixture.sharedCampaignId)
        .run(),
    ).rejects.toThrow(/layout_id/);

    // Campaign recipient INSERT / UPDATE cross-project campaign_id and subscriber_id
    await expect(
      env.DB.prepare(
        "INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status) VALUES (?, ?, ?, 'queued')",
      )
        .bind(fixture.projectA, "bbbbbbbb-2222-4222-8222-222222222222", fixture.sharedSubscriberId)
        .run(),
    ).rejects.toThrow(/campaign_id/);
    await expect(
      env.DB.prepare(
        "INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status) VALUES (?, ?, ?, 'queued')",
      )
        .bind(fixture.projectA, fixture.sharedCampaignId, SUB_ONLY_B)
        .run(),
    ).rejects.toThrow(/subscriber_id/);

    // Valid recipient in A cannot be updated to point at B's campaign or subscriber
    await scopeA.queueCampaignRecipients(fixture.sharedCampaignId, "all", null, T1);
    await expect(
      env.DB.prepare(
        "UPDATE campaign_recipients SET campaign_id = ? WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ?",
      )
        .bind("bbbbbbbb-2222-4222-8222-222222222222", fixture.projectA, fixture.sharedCampaignId, fixture.sharedSubscriberId)
        .run(),
    ).rejects.toThrow(/campaign_id/);
    await expect(
      env.DB.prepare(
        "UPDATE campaign_recipients SET subscriber_id = ? WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ?",
      )
        .bind(SUB_ONLY_B, fixture.projectA, fixture.sharedCampaignId, fixture.sharedSubscriberId)
        .run(),
    ).rejects.toThrow(/subscriber_id/);

    // Subscriber topics INSERT cross-project subscriber_id / category_id / non-topic category
    await expect(
      env.DB.prepare(
        "INSERT INTO subscriber_topics (project_id, subscriber_id, category_id, opted_out_at) VALUES (?, ?, ?, ?)",
      )
        .bind(fixture.projectA, SUB_ONLY_B, fixture.sharedCategoryId, T1)
        .run(),
    ).rejects.toThrow(/subscriber_id/);
    await expect(
      env.DB.prepare(
        "INSERT INTO subscriber_topics (project_id, subscriber_id, category_id, opted_out_at) VALUES (?, ?, ?, ?)",
      )
        .bind(fixture.projectA, fixture.sharedSubscriberId, "cat-only-b", T1)
        .run(),
    ).rejects.toThrow(/category_id/);
    await expect(
      env.DB.prepare(
        "INSERT INTO subscriber_topics (project_id, subscriber_id, category_id, opted_out_at) VALUES (?, ?, ?, ?)",
      )
        .bind(fixture.projectA, fixture.sharedSubscriberId, "system-cat-a", T1)
        .run(),
    ).rejects.toThrow(/topic/);
  });

  clashCase(
    "rule 5.4: project slugs in request bodies are ignored on public and admin endpoints",
    async (ctx) => {
      const token = await linkToken(env, ctx.fixture.sharedSubscriberId, "manage", ctx.fixture.projectA);
      const subRes = await ctx.fetchA(
        "/v1/subscribe",
        jsonPost({
          email: "body-slug@example.com",
          project: ctx.fixture.projectB,
          project_id: ctx.fixture.projectB,
          slug: ctx.fixture.projectB,
        }),
      );
      const evtRes = await ctx.fetchA(
        "/v1/events",
        jsonPost({
          install_id: "inst-body-slug-1",
          event: "prompt_shown",
          project: ctx.fixture.projectB,
          project_id: ctx.fixture.projectB,
        }),
      );
      const statusRes = await ctx.fetchA(
        "/v1/status",
        jsonPost({
          install_id: ctx.fixture.sharedInstallId,
          project: ctx.fixture.projectB,
          project_id: ctx.fixture.projectB,
        }),
      );
      const manageRes = await ctx.fetchA(
        "/subscribe/manage",
        jsonPost({
          t: token,
          name: "Kept In Alpha",
          channel: "beta",
          project: ctx.fixture.projectB,
          project_id: ctx.fixture.projectB,
        }),
      );
      const adminCampRes = await ctx.adminFetch(
        "/api/newsletter/admin/campaigns",
        jsonPost({
          subject: "Body Slug Campaign",
          project: ctx.fixture.projectA,
          project_id: ctx.fixture.projectA,
        }),
      );
      return {
        sub: subRes.status,
        evt: evtRes.status,
        statusBody: await statusRes.json(),
        manage: manageRes.status,
        adminCamp: adminCampRes.status,
      };
    },
    async (ctx) => ({
      aBodySub: await ctx.scopeA.subscriberByEmail("body-slug@example.com"),
      bBodySub: await ctx.scopeB.subscriberByEmail("body-slug@example.com"),
      aStats: await ctx.scopeA.overviewStats("2026-12-01"),
      bStats: await ctx.scopeB.overviewStats("2026-12-01"),
      aShared: await ctx.scopeA.subscriberById(ctx.fixture.sharedSubscriberId),
      bShared: await ctx.scopeB.subscriberById(ctx.fixture.sharedSubscriberId),
      aCampaigns: await ctx.scopeA.listCampaigns(50),
      defCampaigns: await ctx.scopeDefault.listCampaigns(50),
    }),
    (res, db) => {
      expect(res.sub).toBe(200);
      expect(res.evt).toBe(200);
      expect(res.statusBody).toMatchObject({ ok: true, state: "subscribed", channel: "stable" });
      expect(res.manage).toBe(200);
      expect(res.adminCamp).toBe(201);
      expect(db.aBodySub).not.toBeNull();
      expect(db.bBodySub).toBeNull();
      expect(db.aStats.promptEvents?.shown).toBe(1);
      expect(db.bStats.promptEvents?.shown).toBe(0);
      expect(db.aShared?.name).toBe("Kept In Alpha");
      expect(db.bShared?.name).toBe("Beta Project Reader");
      expect(db.aCampaigns.map((c) => c.subject)).toEqual(["Alpha Issue 1"]);
      expect(db.defCampaigns.map((c) => c.subject)).toContain("Body Slug Campaign");
    },
    { seedDefault: true, withAdmin: true },
  );

  it("rule 5.6: rate limit buckets include projectId for subscribe and events", async () => {
    const ctx = await createClashContext();

    // Exhaust subscribe bucket (limit 10) for IP 198.51.100.10 in project A.
    const subIp = { "cf-connecting-ip": "198.51.100.10" };
    for (let i = 0; i < 10; i++) {
      const r = await ctx.fetchA(
        "/v1/subscribe",
        jsonPost({ email: `rl-${i}@example.com` }, subIp),
      );
      expect(r.status).toBe(200);
    }
    const blockedSubA = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost({ email: "rl-blocked@example.com" }, subIp),
    );
    expect(blockedSubA.status).toBe(429);

    // Same IP in project B has an independent bucket and succeeds.
    const allowedSubB = await ctx.fetchB(
      "/v1/subscribe",
      jsonPost({ email: "rl-allowed-b@example.com" }, subIp),
    );
    expect(allowedSubB.status).toBe(200);

    // Exhaust events bucket (limit 120) for IP 198.51.100.11 in project A.
    const evtIp = { "cf-connecting-ip": "198.51.100.11" };
    for (let i = 0; i < 120; i++) {
      const r = await ctx.fetchA(
        "/v1/events",
        jsonPost({ install_id: `inst-rl-${String(i).padStart(4, "0")}`, event: "prompt_shown" }, evtIp),
      );
      expect(r.status).toBe(200);
    }
    const blockedEvtA = await ctx.fetchA(
      "/v1/events",
      jsonPost({ install_id: "inst-rl-blocked", event: "prompt_shown" }, evtIp),
    );
    expect(blockedEvtA.status).toBe(429);

    // Same IP in project B has an independent events bucket and succeeds.
    const allowedEvtB = await ctx.fetchB(
      "/v1/events",
      jsonPost({ install_id: "inst-rl-allowed-b", event: "prompt_shown" }, evtIp),
    );
    expect(allowedEvtB.status).toBe(200);
    // 120 sequential events requests to exhaust the bucket: 30 s instead of the default 5 s on a busy machine.
  }, 30_000);

  it("S3: attack mode (manual & admin API) and per-project overall rate limits isolate project A and project B", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    // Enable manual attack mode on project A via admin API; project B must remain unaffected.
    const putA = await ctx.adminFetch(
      `/api/newsletter/admin/security/attack-mode?project=${ctx.fixture.projectA}`,
      jsonPut({ manual: true }),
    );
    expect(putA.status).toBe(200);
    const putABody = (await putA.json()) as { ok: boolean; attack_mode: { active: boolean; manual: boolean } };
    expect(putABody.attack_mode.active).toBe(true);
    expect(putABody.attack_mode.manual).toBe(true);

    const getB = await ctx.adminFetch(
      `/api/newsletter/admin/security/attack-mode?project=${ctx.fixture.projectB}`,
    );
    expect(getB.status).toBe(200);
    const getBBody = (await getB.json()) as { ok: boolean; attack_mode: { active: boolean; manual: boolean } };
    expect(getBBody.attack_mode.active).toBe(false);
    expect(getBBody.attack_mode.manual).toBe(false);

    // Clashing email without Turnstile token is challenged on A, allowed on B.
    const subA = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost({ email: "clash-attack@example.com" }, { "cf-connecting-ip": "198.51.100.30" }),
    );
    expect(subA.status).toBe(403);
    expect(((await subA.json()) as { error: string }).error).toBe("challenge_required");

    const subB = await ctx.fetchB(
      "/v1/subscribe",
      jsonPost({ email: "clash-attack@example.com" }, { "cf-connecting-ip": "198.51.100.30" }),
    );
    expect(subB.status).toBe(200);

    // Per-project overall subscribe cap on A does not block B.
    const projA = await env.DB.prepare("SELECT config FROM projects WHERE id = ?")
      .bind(ctx.fixture.projectA)
      .first<{ config: string }>();
    const cfgA = JSON.parse(projA!.config) as Record<string, unknown>;
    cfgA.rate_limits = {
      window_seconds: 600,
      subscribe_per_ip: 10,
      subscribe_with_token_per_ip: 30,
      subscribe_per_project: 2,
    };
    await env.DB.prepare("UPDATE projects SET config = ? WHERE id = ?")
      .bind(JSON.stringify(cfgA), ctx.fixture.projectA)
      .run();
    await ctx.adminFetch(
      `/api/newsletter/admin/security/attack-mode?project=${ctx.fixture.projectA}`,
      jsonPut({ manual: false }),
    );

    // 2nd and 3rd calls on A from different IPs hit A's per-project overall limit (1 was already counted above).
    const a2 = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost({ email: "overall-2@example.com" }, { "cf-connecting-ip": "198.51.100.31" }),
    );
    expect(a2.status).toBe(200);
    const a3 = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost({ email: "overall-3@example.com" }, { "cf-connecting-ip": "198.51.100.32" }),
    );
    expect(a3.status).toBe(429);

    // Project B is unaffected by A's overall limit.
    const bOk = await ctx.fetchB(
      "/v1/subscribe",
      jsonPost({ email: "overall-3@example.com" }, { "cf-connecting-ip": "198.51.100.32" }),
    );
    expect(bOk.status).toBe(200);
  });

  it("S3: disposable-domain project overrides isolate project A and project B for the same email", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    // Add a dummy disposable domain via admin API.
    const addRes = await ctx.adminFetch(
      "/api/newsletter/admin/security/disposable-domains",
      jsonPost({ domains: ["disposable.example.com"] }),
    );
    expect(addRes.status).toBe(201);

    // Enable disposable blocking on project A only; leave project B off.
    const projA = await env.DB.prepare("SELECT config FROM projects WHERE id = ?")
      .bind(ctx.fixture.projectA)
      .first<{ config: string }>();
    const cfgA = JSON.parse(projA!.config) as Record<string, unknown>;
    cfgA.security = { block_disposable_domains: true, disposable_allow: [], disposable_block: [] };
    await env.DB.prepare("UPDATE projects SET config = ? WHERE id = ?")
      .bind(JSON.stringify(cfgA), ctx.fixture.projectA)
      .run();

    const email = "shared-throwaway@disposable.example.com";
    const resA = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost({ email }, { "cf-connecting-ip": "198.51.100.40" }),
    );
    expect(resA.status).toBe(400);
    expect(((await resA.json()) as { error: string }).error).toBe("disposable_email");

    const resB = await ctx.fetchB(
      "/v1/subscribe",
      jsonPost({ email }, { "cf-connecting-ip": "198.51.100.40" }),
    );
    expect(resB.status).toBe(200);
  });
  clashCase(
    "public GET /embed/v1.js injects only the resolved project URL and never leaks across projects",
    async (ctx) => {
      const [resA, resB, hostA, hostB] = await Promise.all([
        ctx.fetchA("/embed/v1.js"),
        ctx.fetchB("/embed/v1.js"),
        ctx.fetchHostA("/embed/v1.js"),
        ctx.fetchHostB("/embed/v1.js"),
      ]);
      const [bodyA, bodyB, hostBodyA, hostBodyB] = await Promise.all([
        resA.text(),
        resB.text(),
        hostA.text(),
        hostB.text(),
      ]);
      return {
        statusA: resA.status,
        statusB: resB.status,
        bodyA,
        bodyB,
        hostBodyA,
        hostBodyB,
        urlA: `https://example.com/p/${ctx.fixture.projectA}`,
        urlB: `https://example.com/p/${ctx.fixture.projectB}`,
      };
    },
    async () => ({}),
    (res) => {
      expect(res.statusA).toBe(200);
      expect(res.statusB).toBe(200);
      expect(res.bodyA).toContain(res.urlA);
      expect(res.bodyA).not.toContain(res.urlB);
      expect(res.bodyB).toContain(res.urlB);
      expect(res.bodyB).not.toContain(res.urlA);
      expect(res.hostBodyA).toContain("https://alpha.example.com");
      expect(res.hostBodyA).not.toContain("https://beta.example.com");
      expect(res.hostBodyB).toContain("https://beta.example.com");
      expect(res.hostBodyB).not.toContain("https://alpha.example.com");
    },
  );

  it("H15: POST /{p}/v1/send and admin /api-keys isolate keys, categories, templates, and idempotency across projects", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    // Create identical transactional category 'receipts' + distinct templates in A and B,
    // plus an A-only transactional category 'alpha_only'.
    await ctx.scopeA.createCategory({
      id: "receipts",
      type: "transactional",
      label: "Alpha Receipts",
      priority: "immediate",
    });
    await ctx.scopeA.createCategory({
      id: "alpha_only",
      type: "transactional",
      label: "Alpha Only",
      priority: "immediate",
    });
    await ctx.scopeA.upsertTemplate({
      categoryId: "receipts",
      subject: "Alpha receipt {{vars.order_id}}",
      bodyMd: "Alpha total: {{vars.total}}",
      at: T1,
    });

    await ctx.scopeB.createCategory({
      id: "receipts",
      type: "transactional",
      label: "Beta Receipts",
      priority: "immediate",
    });
    await ctx.scopeB.upsertTemplate({
      categoryId: "receipts",
      subject: "Beta receipt {{vars.order_id}}",
      bodyMd: "Beta total: {{vars.total}}",
      at: T1,
    });

    // Project B cannot create a key listing A's 'alpha_only' category.
    const crossCatKeyRes = await ctx.adminFetch(
      `/api/newsletter/admin/api-keys?project=${ctx.fixture.projectB}`,
      jsonPost({ label: "Bad Cross Cat", categories: ["alpha_only"] }),
    );
    expect(crossCatKeyRes.status).toBe(400);
    expect(((await crossCatKeyRes.json()) as { error: string }).error).toBe("category_not_found");

    // Create keys for A and B via admin API.
    const createARes = await ctx.adminFetch(
      `/api/newsletter/admin/api-keys?project=${ctx.fixture.projectA}`,
      jsonPost({ label: "Alpha Billing", categories: ["receipts", "alpha_only"] }),
    );
    expect(createARes.status).toBe(201);
    const createdA = (await createARes.json()) as { ok: boolean; api_key: { id: string }; key: string };

    const createBRes = await ctx.adminFetch(
      `/api/newsletter/admin/api-keys?project=${ctx.fixture.projectB}`,
      jsonPost({ label: "Beta Billing", categories: ["receipts"] }),
    );
    expect(createBRes.status).toBe(201);
    const createdB = (await createBRes.json()) as { ok: boolean; api_key: { id: string }; key: string };

    // Admin list/get/revoke/delete on B never sees or mutates A's key.
    const listB = (await (
      await ctx.adminFetch(`/api/newsletter/admin/api-keys?project=${ctx.fixture.projectB}`)
    ).json()) as { rows: { id: string; label: string }[] };
    expect(listB.rows.map((r) => r.id)).toEqual([createdB.api_key.id]);
    expect(
      (await ctx.adminFetch(`/api/newsletter/admin/api-keys/${createdA.api_key.id}?project=${ctx.fixture.projectB}`))
        .status,
    ).toBe(404);
    expect(
      (
        await ctx.adminFetch(
          `/api/newsletter/admin/api-keys/${createdA.api_key.id}/revoke?project=${ctx.fixture.projectB}`,
          jsonPost({}),
        )
      ).status,
    ).toBe(404);

    // Key from A is rejected on B (both path and custom host routing).
    const crossSendPath = await ctx.fetchB(
      "/v1/send",
      jsonPost(
        { category: "receipts", to: ctx.fixture.sharedEmail, vars: { order_id: "1" } },
        { authorization: `Bearer ${createdA.key}` },
      ),
    );
    expect(crossSendPath.status).toBe(401);

    const crossSendHost = await ctx.fetchHostB(
      "/v1/send",
      jsonPost(
        { category: "receipts", to: ctx.fixture.sharedEmail, vars: { order_id: "1" } },
        { authorization: `Bearer ${createdA.key}` },
      ),
    );
    expect(crossSendHost.status).toBe(401);

    // Same category ('receipts'), same recipient, and SAME idempotency_key on A and B both send independently!
    const sendA = await ctx.fetchA(
      "/v1/send",
      jsonPost(
        {
          category: "receipts",
          to: ctx.fixture.sharedEmail,
          vars: { order_id: "ORD-99", total: "$10" },
          idempotency_key: "shared-idem-key-1",
        },
        { authorization: `Bearer ${createdA.key}` },
      ),
    );
    expect(sendA.status).toBe(200);
    const bodyA = (await sendA.json()) as { ok: boolean; message_id: string; idempotent: boolean };
    expect(bodyA.ok).toBe(true);
    expect(bodyA.idempotent).toBe(false);

    const sendB = await ctx.fetchB(
      "/v1/send",
      jsonPost(
        {
          category: "receipts",
          to: ctx.fixture.sharedEmail,
          vars: { order_id: "ORD-99", total: "$20" },
          idempotency_key: "shared-idem-key-1",
        },
        { authorization: `Bearer ${createdB.key}` },
      ),
    );
    expect(sendB.status).toBe(200);
    const bodyB = (await sendB.json()) as { ok: boolean; message_id: string; idempotent: boolean };
    expect(bodyB.ok).toBe(true);
    expect(bodyB.idempotent).toBe(false);
    expect(bodyB.message_id).not.toBe(bodyA.message_id);

    // Outboxes are strictly isolated and rendered with each project's own template & brand.
    const outboxA = await ctx.scopeA.listOutbox(10);
    const outboxB = await ctx.scopeB.listOutbox(10);
    expect(outboxA).toHaveLength(1);
    expect(outboxB).toHaveLength(1);
    expect(outboxA[0]?.subject).toBe("Alpha receipt ORD-99");
    expect(outboxB[0]?.subject).toBe("Beta receipt ORD-99");
  });

  it("S2: admin Turnstile settings and public verification isolate project A and project B for the same email and token", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    try {
      // Configure Turnstile mode="always" with secretPass on project A only; leave project B off.
      const putA = await ctx.adminFetch(
        `/api/newsletter/admin/security/turnstile?project=${ctx.fixture.projectA}`,
        jsonPut({
          mode: "always",
          site_key: TURNSTILE_TEST_KEYS.siteKeyPass,
          secret_key: TURNSTILE_TEST_KEYS.secretPass,
          allowed_hostnames: ["alpha.example.com"],
        }),
      );
      expect(putA.status).toBe(200);
      const putABody = (await putA.json()) as {
        ok: boolean;
        turnstile: { mode: string; has_secret: boolean; allowed_hostnames: string[] };
      };
      expect(putABody.turnstile.mode).toBe("always");
      expect(putABody.turnstile.has_secret).toBe(true);
      expect(putABody.turnstile.allowed_hostnames).toEqual(["alpha.example.com"]);

      // Project B's Turnstile settings remain independent ("off", no secret).
      const getB = await ctx.adminFetch(
        `/api/newsletter/admin/security/turnstile?project=${ctx.fixture.projectB}`,
      );
      expect(getB.status).toBe(200);
      const getBBody = (await getB.json()) as {
        ok: boolean;
        turnstile: { mode: string; has_secret: boolean; site_key: string | null };
      };
      expect(getBBody.turnstile.mode).toBe("off");
      expect(getBBody.turnstile.has_secret).toBe(false);
      expect(getBBody.turnstile.site_key).toBeNull();

      // Same email without token: project A rejects with 403 challenge_required, project B accepts 200.
      const clashEmail = "turnstile-clash@example.com";
      const subA = await ctx.fetchA(
        "/v1/subscribe",
        jsonPost({ email: clashEmail }, { "cf-connecting-ip": "198.51.100.40" }),
      );
      expect(subA.status).toBe(403);
      expect(((await subA.json()) as { error: string }).error).toBe("challenge_required");

      const subB = await ctx.fetchB(
        "/v1/subscribe",
        jsonPost({ email: clashEmail }, { "cf-connecting-ip": "198.51.100.40" }),
      );
      expect(subB.status).toBe(200);

      // Token minted for beta.example.com is rejected on project A (hostname mismatch),
      // while token minted for alpha.example.com succeeds on project A and cannot be replayed.
      setTurnstileTransport(async (req) => ({
        success: req.secret === TURNSTILE_TEST_KEYS.secretPass,
        hostname: req.response === "tok-alpha" ? "alpha.example.com" : "beta.example.com",
      }));

      const wrongHostA = await ctx.fetchA(
        "/v1/subscribe",
        jsonPost({ email: clashEmail, turnstile_token: "tok-beta" }, { "cf-connecting-ip": "198.51.100.41" }),
      );
      expect(wrongHostA.status).toBe(403);

      const goodA = await ctx.fetchA(
        "/v1/subscribe",
        jsonPost({ email: clashEmail, turnstile_token: "tok-alpha" }, { "cf-connecting-ip": "198.51.100.42" }),
      );
      expect(goodA.status).toBe(200);

      const replayA = await ctx.fetchA(
        "/v1/subscribe",
        jsonPost({ email: "turnstile-replay@example.com", turnstile_token: "tok-alpha" }, { "cf-connecting-ip": "198.51.100.43" }),
      );
      expect(replayA.status).toBe(403);
    } finally {
      resetTurnstileTransport();
    }
  });
});

describe("H9 clash suite: multi-project admin API (/api/admin/projects/:projectId/*)", () => {
  clashCase(
    "GET|PATCH /api/admin/projects/:projectId and /hosts isolate config and host ownership between A and B",
    async (ctx) => {
      const patchA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}`,
        jsonPatch({ name: "Alpha Renamed" }),
      );
      // Project A cannot steal or delete project B's host
      const stealBHost = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/hosts`,
        jsonPost({ host: "beta.example.com" }),
      );
      const stealBHostBody = (await stealBHost.json()) as { error?: string };
      const patchStealBHost = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}`,
        jsonPatch({ hosts: [{ host: "beta.example.com", is_primary: true }] }),
      );
      const patchStealBHostBody = (await patchStealBHost.json()) as { error?: string };
      const delBHostFromA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/hosts/beta.example.com`,
        { method: "DELETE" },
      );
      const getA = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}`);
      return {
        patchStatus: patchA.status,
        stealStatus: stealBHost.status,
        stealError: stealBHostBody.error,
        patchStealStatus: patchStealBHost.status,
        patchStealError: patchStealBHostBody.error,
        delBHostStatus: delBHostFromA.status,
        projA: (await getA.json()) as { project: { name: string; hosts: { host: string }[] } },
      };
    },
    async (ctx) => {
      const getB = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}`);
      return {
        projB: (await getB.json()) as { project: { name: string; hosts: { host: string }[] } },
      };
    },
    (resA, resB) => {
      expect(resA.patchStatus).toBe(200);
      expect(resA.stealStatus).toBe(409);
      expect(resA.stealError).toBe("host_taken");
      expect(resA.patchStealStatus).toBe(409);
      expect(resA.patchStealError).toBe("host_taken");
      expect(resA.delBHostStatus).toBe(404);
      expect(resA.projA.project.name).toBe("Alpha Renamed");
      expect(resB.projB.project.name).not.toBe("Alpha Renamed");
      expect(resB.projB.project.hosts.map((h) => h.host)).toContain("beta.example.com");
    },
    { withAdmin: true },
  );

  clashCase(
    "GET /api/admin/projects/:projectId/{overview,stats} isolate counts and consent split between A and B",
    async (ctx) => {
      await ctx.scopeA.createSubscriber({
        id: SUB_ONLY_A,
        email: "ov-only-a@example.com",
        name: "OV A",
        status: "subscribed",
        channel: "beta",
        signupBuildChannel: "beta",
        source: "admin",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        confirmedAt: T1,
        consentMethod: "admin",
        consentSource: "admin",
        consentAt: T1,
        at: T1,
      });
      const ovA = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/overview`);
      const stA = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/stats`);
      return {
        ovA: (await ovA.json()) as { project_id: string; cards: { subscribed: number }; consentSplit: { method: string; n: number }[] },
        stA: (await stA.json()) as { project_id: string; cards: { subscribed: number } },
      };
    },
    async (ctx) => {
      const ovB = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/overview`);
      return (await ovB.json()) as { project_id: string; cards: { subscribed: number }; consentSplit: { method: string; n: number }[] };
    },
    (resA, resB) => {
      expect(resA.ovA.project_id).toBe("alpha");
      expect(resA.ovA.cards.subscribed).toBe(2);
      expect(resA.stA.cards.subscribed).toBe(2);
      expect(resA.ovA.consentSplit.find((c) => c.method === "admin")?.n).toBe(1);
      expect(resB.project_id).toBe("beta-proj");
      expect(resB.cards.subscribed).toBe(1);
      expect(resB.consentSplit.find((c) => c.method === "admin")).toBeUndefined();
    },
    { withAdmin: true },
  );

  clashCase(
    "GET|POST|PATCH|DELETE /api/admin/projects/:projectId/subscribers* and .csv isolate shared ids/emails",
    async (ctx) => {
      const patchA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/subscribers/${ctx.fixture.sharedSubscriberId}`,
        jsonPatch({ name: "Mutated Alpha" }),
      );
      const createA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/subscribers`,
        jsonPost({ email: "admin-added@example.com", name: "Added A" }),
      );
      const csvA = await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/subscribers.csv`)).text();
      const delA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/subscribers/${ctx.fixture.sharedSubscriberId}`,
        { method: "DELETE" },
      );
      return { patchStatus: patchA.status, createStatus: createA.status, csvA, delStatus: delA.status };
    },
    async (ctx) => {
      const listB = (await (
        await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/subscribers`)
      ).json()) as { total: number; rows: { id: string; email: string; name: string }[] };
      const csvB = await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/subscribers.csv`)).text();
      return { listB, csvB };
    },
    (resA, resB, ctx) => {
      expect(resA.patchStatus).toBe(200);
      expect(resA.createStatus).toBe(201);
      expect(resA.delStatus).toBe(200);
      expect(resA.csvA).toContain("admin-added@example.com");
      expect(resB.listB.total).toBe(1);
      expect(resB.listB.rows[0]!.id).toBe(ctx.fixture.sharedSubscriberId);
      expect(resB.listB.rows[0]!.name).toBe("Beta Project Reader");
      expect(resB.csvB).not.toContain("admin-added@example.com");
    },
    { withAdmin: true },
  );

  clashCase(
    "GET|POST|PATCH|DELETE /api/admin/projects/:projectId/senders* and /check isolate shared sender ids",
    async (ctx) => {
      const createA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/senders`,
        jsonPost({ id: "alerts", label: "Alpha Alerts", from_name: "Alpha", from_address: "alerts@alpha.example.com" }),
      );
      const patchA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/senders/${ctx.fixture.sharedSenderId}`,
        jsonPatch({ label: "Alpha Mutated Sender" }),
      );
      const checkA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/senders/alerts/check`,
        { method: "POST" },
      );
      return { createStatus: createA.status, patchStatus: patchA.status, checkStatus: checkA.status };
    },
    async (ctx) => {
      const listB = (await (
        await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/senders`)
      ).json()) as { rows: { id: string; label: string }[] };
      const getMissingB = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/senders/alerts`);
      const delMissingB = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/senders/alerts`, {
        method: "DELETE",
      });
      return { listB, getMissingStatus: getMissingB.status, delMissingStatus: delMissingB.status };
    },
    (resA, resB, ctx) => {
      expect(resA.createStatus).toBe(201);
      expect(resA.patchStatus).toBe(200);
      expect(resA.checkStatus).toBe(200);
      expect(resB.getMissingStatus).toBe(404);
      expect(resB.delMissingStatus).toBe(404);
      const sharedB = resB.listB.rows.find((s) => s.id === ctx.fixture.sharedSenderId);
      expect(sharedB?.label).not.toBe("Alpha Mutated Sender");
    },
    { withAdmin: true },
  );

  clashCase(
    "GET|POST|PATCH|DELETE /api/admin/projects/:projectId/categories* and /resume isolate shared category ids",
    async (ctx) => {
      const createA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/categories`,
        jsonPost({ id: "promo-a", type: "topic", label: "Alpha Promo" }),
      );
      const patchSharedA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/categories/${ctx.fixture.sharedCategoryId}`,
        jsonPatch({ label: "Alpha Shared Cat" }),
      );
      const getSharedA = (await (
        await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/categories/${ctx.fixture.sharedCategoryId}`)
      ).json()) as { category: { label: string; resolved: { sender: { value: { from_address: string } | null } } } };
      return { createStatus: createA.status, patchStatus: patchSharedA.status, getSharedA };
    },
    async (ctx) => {
      const getSharedB = (await (
        await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/categories/${ctx.fixture.sharedCategoryId}`)
      ).json()) as { category: { label: string; resolved: { sender: { value: { from_address: string } | null } } } };
      const getOnlyAFromB = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/categories/promo-a`);
      const resumeMissingB = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectB}/categories/promo-a/resume`,
        { method: "POST" },
      );
      return { getSharedB, getOnlyAStatus: getOnlyAFromB.status, resumeMissingStatus: resumeMissingB.status };
    },
    (resA, resB) => {
      expect(resA.createStatus).toBe(201);
      expect(resA.patchStatus).toBe(200);
      expect(resA.getSharedA.category.label).toBe("Alpha Shared Cat");
      expect(resB.getSharedB.category.label).not.toBe("Alpha Shared Cat");
      expect(resB.getOnlyAStatus).toBe(404);
      expect(resB.resumeMissingStatus).toBe(404);
    },
    { withAdmin: true },
  );

  clashCase(
    "GET|POST|PATCH|DELETE /api/admin/projects/:projectId/layouts* and /preview isolate layouts between A and B",
    async (ctx) => {
      const html = "<html><body>{{content}}<a href=\"{{unsubscribe_url}}\">Unsub</a>{{footer_address}}</body></html>";
      const text = "{{content}}\n{{unsubscribe_url}}\n{{footer_address}}";
      const createA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/layouts`,
        jsonPost({ id: "custom-a", name: "Alpha Layout", html, text }),
      );
      const prevA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/layouts/custom-a/preview`,
        jsonPost({ subject: "Hi" }),
      );
      return { createStatus: createA.status, prevStatus: prevA.status };
    },
    async (ctx) => {
      const getB = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/layouts/custom-a`);
      const delB = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/layouts/custom-a`, {
        method: "DELETE",
      });
      return { getStatus: getB.status, delStatus: delB.status };
    },
    (resA, resB) => {
      expect(resA.createStatus).toBe(201);
      expect(resA.prevStatus).toBe(200);
      expect(resB.getStatus).toBe(404);
      expect(resB.delStatus).toBe(404);
    },
    { withAdmin: true },
  );

  clashCase(
    "GET|PUT|DELETE /api/admin/projects/:projectId/templates* and /{preview,test} isolate shared category templates",
    async (ctx) => {
      const putA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/templates/${ctx.fixture.sharedCategoryId}`,
        jsonPut({ subject: "Alpha Template", preheader: "Pre A", body_md: "Body A" }),
      );
      const prevA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/templates/${ctx.fixture.sharedCategoryId}/preview`,
        jsonPost({}),
      );
      return { putStatus: putA.status, prevStatus: prevA.status };
    },
    async (ctx) => {
      const getB = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectB}/templates/${ctx.fixture.sharedCategoryId}`,
      );
      const delB = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectB}/templates/${ctx.fixture.sharedCategoryId}`,
        { method: "DELETE" },
      );
      return { getStatus: getB.status, delStatus: delB.status };
    },
    (resA, resB) => {
      expect(resA.putStatus).toBe(200);
      expect(resA.prevStatus).toBe(200);
      expect(resB.getStatus).toBe(404);
      expect(resB.delStatus).toBe(404);
    },
    { withAdmin: true },
  );

  clashCase(
    "GET|PUT|DELETE /api/admin/projects/:projectId/pages* isolate page_texts between A and B",
    async (ctx) => {
      const putA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/pages`,
        jsonPut({ page: "subscribe", key: "heading", value: "Join Alpha" }),
      );
      const putB = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectB}/pages`,
        jsonPut({ page: "subscribe", key: "heading", value: "Join Beta" }),
      );
      const delA = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/pages/subscribe/heading`, {
        method: "DELETE",
      });
      return { putA: putA.status, putB: putB.status, delA: delA.status };
    },
    async (ctx) => {
      const getA = (await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/pages`)).json()) as {
        rows: { value: string }[];
      };
      const getB = (await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/pages`)).json()) as {
        rows: { value: string }[];
      };
      return { getA, getB };
    },
    (resA, resB) => {
      expect(resA.putA).toBe(200);
      expect(resA.putB).toBe(200);
      expect(resA.delA).toBe(200);
      expect(resB.getA.rows).toEqual([]);
      expect(resB.getB.rows.map((r) => r.value)).toEqual(["Join Beta"]);
    },
    { withAdmin: true },
  );

  clashCase(
    "GET|POST|PATCH|DELETE /api/admin/projects/:projectId/campaigns* and actions isolate shared campaign ids",
    async (ctx) => {
      const id = ctx.fixture.sharedCampaignId;
      const patchA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/campaigns/${id}`,
        jsonPatch({ subject: "Alpha Updated Issue" }),
      );
      const prevA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/campaigns/${id}/preview`,
        jsonPost({}),
      );
      const queueA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/campaigns/${id}/queue`,
        { method: "POST" },
      );
      const cancelA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/campaigns/${id}/cancel`,
        { method: "POST" },
      );
      return {
        patchStatus: patchA.status,
        prevStatus: prevA.status,
        queueStatus: queueA.status,
        cancelStatus: cancelA.status,
      };
    },
    async (ctx) => {
      const getB = (await (
        await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/campaigns/${ctx.fixture.sharedCampaignId}`)
      ).json()) as { campaign: { subject: string; status: string } };
      return getB;
    },
    (resA, resB) => {
      expect(resA.patchStatus).toBe(200);
      expect(resA.prevStatus).toBe(200);
      expect(resA.queueStatus).toBe(200);
      expect(resA.cancelStatus).toBe(200);
      expect(resB.campaign.subject).toBe("Beta Project Issue 1");
      expect(resB.campaign.status).toBe("draft");
    },
    { withAdmin: true },
  );

  clashCase(
    "GET|DELETE /api/admin/projects/:projectId/outbox* isolate outbox items between A and B",
    async (ctx) => {
      await ctx.scopeA.insertOutbox([
        {
          id: OUTBOX_A,
          categoryId: "test",
          to: ctx.fixture.sharedEmail,
          from: "news@alpha.example.com",
          subject: "Alpha Outbox",
          html: "<p>A</p>",
          text: "A",
          createdAt: T1,
        },
      ]);
      await ctx.scopeB.insertOutbox([
        {
          id: OUTBOX_B,
          categoryId: "test",
          to: ctx.fixture.sharedEmail,
          from: "news@beta.example.com",
          subject: "Beta Outbox",
          html: "<p>B</p>",
          text: "B",
          createdAt: T1,
        },
      ]);
      const getBFromA = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/outbox/${OUTBOX_B}`);
      const clearA = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/outbox`, { method: "DELETE" });
      return { getBFromAStatus: getBFromA.status, clearAStatus: clearA.status };
    },
    async (ctx) => {
      const listB = (await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/outbox`)).json()) as {
        rows: { id: string }[];
      };
      return listB;
    },
    (resA, resB) => {
      expect(resA.getBFromAStatus).toBe(404);
      expect(resA.clearAStatus).toBe(200);
      expect(resB.rows.map((r) => r.id)).toEqual([OUTBOX_B]);
    },
    { withAdmin: true },
  );

  clashCase(
    "GET /api/admin/projects/:projectId/suppressions and /history* isolate project A from project B",
    async (ctx) => {
      await ctx.adminFetch(
        "/api/admin/suppressions",
        jsonPost({ email: "a-only-supp@example.com", reason: "manual", project_id: ctx.fixture.projectA }),
      );
      await ctx.adminFetch(
        "/api/admin/suppressions",
        jsonPost({ email: "b-only-supp@example.com", reason: "manual", project_id: ctx.fixture.projectB }),
      );
      // Create a config history entry in project B, then attempt to view/revert it via project A
      await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectB}`,
        jsonPatch({ name: "Beta Changed For History" }),
      );
      const histB = (await (
        await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/history`)
      ).json()) as { rows: { id: number; project_id: string }[] };
      const histA = (await (
        await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/history`)
      ).json()) as { rows: { id: number; project_id: string }[] };
      const bEntryId = histB.rows[0]!.id;
      const crossRevert = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/history/${bEntryId}/revert`,
        { method: "POST" },
      );
      const suppA = (await (
        await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/suppressions`)
      ).json()) as { rows: { email: string }[] };
      return { histA, histB, crossRevertStatus: crossRevert.status, suppA };
    },
    async (ctx) => {
      const suppB = (await (
        await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/suppressions`)
      ).json()) as { rows: { email: string }[] };
      return { suppB };
    },
    (resA, resB) => {
      expect(resA.crossRevertStatus).toBe(404);
      expect(resA.histA.rows.every((r) => r.project_id === "alpha")).toBe(true);
      expect(resA.histB.rows.every((r) => r.project_id === "beta-proj")).toBe(true);
      expect(resA.suppA.rows.map((r) => r.email)).toContain("a-only-supp@example.com");
      expect(resA.suppA.rows.map((r) => r.email)).not.toContain("b-only-supp@example.com");
      expect(resB.suppB.rows.map((r) => r.email)).toContain("b-only-supp@example.com");
      expect(resB.suppB.rows.map((r) => r.email)).not.toContain("a-only-supp@example.com");
    },
    { withAdmin: true },
  );

  clashCase(
    "GET /api/admin/config/export?project=alpha exports only alpha and never leaks beta or secrets",
    async (ctx) => {
      await ctx.scopeB.setPageText("subscribe", "heading", "Secret Beta Heading");
      const res = await ctx.adminFetch(`/api/admin/config/export?project=${ctx.fixture.projectA}`);
      const text = await res.text();
      return { status: res.status, text, parsed: JSON.parse(text) as { projects: { id: string }[] } };
    },
    async () => ({}),
    (res) => {
      expect(res.status).toBe(200);
      expect(res.parsed.projects.map((p) => p.id)).toEqual(["alpha"]);
      expect(res.text).not.toContain("Secret Beta Heading");
      expect(res.text).not.toContain("secrets_enc");
      expect(res.text).not.toContain("webhook_secret_enc");
    },
    { withAdmin: true },
  );

  // --- S6: Confirmation setting & re-confirm campaign clash cases --------

  clashCase(
    "S6: per-project confirmation settings and automatic protections isolate project A from project B",
    async (ctx) => {
      // Turn confirmation off on A only (project B stays on instance default 'on')
      await ctx.scopeA.updateCategory("welcome", { enabled: false });
      await ctx.scopeB.updateCategory("welcome", { enabled: false });

      const patchA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}`,
        jsonPatch({
          config: {
            confirmation: {
              default: "off",
              website: "inherit",
              hosted_page: "inherit",
              app: "inherit",
              api: "inherit",
              attack_fallback: true,
            },
          },
        }),
      );
      const detailA = (await (
        await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}`)
      ).json()) as {
        project: {
          config: { turnstile: { mode: string } };
          effective_confirmation: Record<string, { value: string; source: string }>;
        };
      };
      const welcomeA = await ctx.scopeA.getCategory("welcome");
      return { patchStatus: patchA.status, detailA, welcomeAEnabled: welcomeA?.enabled };
    },
    async (ctx) => {
      const detailB = (await (
        await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}`)
      ).json()) as {
        project: {
          config: { turnstile: { mode: string } };
          effective_confirmation: Record<string, { value: string; source: string }>;
        };
      };
      const welcomeB = await ctx.scopeB.getCategory("welcome");
      return { detailB, welcomeBEnabled: welcomeB?.enabled };
    },
    (resA, resB) => {
      expect(resA.patchStatus).toBe(200);
      expect(resA.detailA.project.effective_confirmation.website).toEqual({ value: "off", source: "project" });
      expect(resA.detailA.project.config.turnstile.mode).toBe("always");
      expect(resA.welcomeAEnabled).toBe(1);
      // Project B is completely unaffected!
      expect(resB.detailB.project.effective_confirmation.website).toEqual({ value: "on", source: "instance" });
      expect(resB.detailB.project.config.turnstile?.mode ?? "off").toBe("off");
      expect(resB.welcomeBEnabled ?? 0).toBe(0);
    },
    { withAdmin: true },
  );

  clashCase(
    "S6: re-confirm campaigns, tokens, and finalization isolate project A and project B for the same email and subscriber ID",
    async (ctx) => {
      const at = T1;
      // Seed the SAME email and SAME subscriber ID as single_opt_in in both A and B
      const clashSubId = "66666666-6666-4666-8666-666666666666";
      const clashEmail = "reconfirm-clash@example.com";
      for (const sc of [ctx.scopeA, ctx.scopeB]) {
        await sc.createSubscriber({
          id: clashSubId,
          email: clashEmail,
          name: "Clash",
          status: "subscribed",
          channel: "stable",
          signupBuildChannel: "website",
          source: "website",
          signupVersion: null,
          confirmHash: null,
          confirmExpiresAt: null,
          confirmedAt: at,
          consentMethod: "single_opt_in",
          consentSource: "website",
          consentAt: at,
          at,
        });
      }

      // Create re-confirm campaign in A
      const createA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/reconfirm`,
        jsonPost({ deadline_days: 7 }),
      );
      const bodyA = (await createA.json()) as { ok: boolean; campaign: { id: string } };
      const outboxA = await ctx.scopeA.listOutbox(10);
      const mailA = outboxA.find((m) => m.to_address === clashEmail);
      const match = /\/subscribe\/reconfirm\?t=([^\s]+)/.exec(mailA?.text ?? "");
      const tokenA = match?.[1] ?? "";

      // Project B cannot read, finalize, or cancel A's campaign, and rejects A's reconfirm token!
      const crossGet = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/reconfirm/${bodyA.campaign.id}`);
      const crossFin = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectB}/reconfirm/${bodyA.campaign.id}/finalize`,
        jsonPost({ force: true }),
      );
      const crossTokenRes = await ctx.fetchB("/subscribe/reconfirm", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ t: tokenA }).toString(),
      });

      // Finalize A's campaign -> unsubscribes clashEmail in A only!
      const finA = await ctx.adminFetch(
        `/api/admin/projects/${ctx.fixture.projectA}/reconfirm/${bodyA.campaign.id}/finalize`,
        jsonPost({ force: true }),
      );
      const subAAfter = await ctx.scopeA.subscriberByEmail(clashEmail);
      return {
        createStatus: createA.status,
        crossGetStatus: crossGet.status,
        crossFinStatus: crossFin.status,
        crossTokenStatus: crossTokenRes.status,
        finStatus: finA.status,
        subAStatus: subAAfter?.status,
      };
    },
    async (ctx) => {
      const listB = (await (
        await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/reconfirm`)
      ).json()) as { eligible_single_opt_in_count: number; rows: unknown[] };
      const subBAfter = await ctx.scopeB.subscriberByEmail("reconfirm-clash@example.com");
      return { listB, subBStatus: subBAfter?.status, subBMethod: subBAfter?.consent_method };
    },
    (resA, resB) => {
      expect(resA.createStatus).toBe(201);
      expect(resA.crossGetStatus).toBe(404);
      expect(resA.crossFinStatus).toBe(404);
      expect(resA.crossTokenStatus).toBe(400);
      expect(resA.finStatus).toBe(200);
      expect(resA.subAStatus).toBe("unsubscribed");
      // Project B's subscriber with the exact same email & ID is untouched!
      expect(resB.listB.rows).toHaveLength(0);
      expect(resB.listB.eligible_single_opt_in_count).toBe(1);
      expect(resB.subBStatus).toBe("subscribed");
      expect(resB.subBMethod).toBe("single_opt_in");
    },
    { withAdmin: true },
  );

  it("H17: project email views isolate messages, figures and detail across A and B", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const insertMsg = async (projectId: string, status: string, to: string, id: string) => {
      const at = new Date(Date.now() - 3_600_000).toISOString();
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO messages (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id, idempotency_key, remote_id, status, error, attempts, to_address, subject, to_domain, handed_at, delivered_at, last_event_at, created_at, updated_at)
           VALUES (?, ?, 'updates', NULL, NULL, 'news', 'outbox-default', ?, NULL, ?, NULL, 1, ?, 'Clash dashboard', 'example.com', ?, ?, ?, ?, ?)`,
        ).bind(id, projectId, `idem-${id}`, status, to, at, at, at, at, at),
        env.DB.prepare(
          `INSERT INTO message_stats (bucket_hour, project_id, category_id, connection_id, status, count) VALUES (?, ?, 'updates', 'outbox-default', ?, 1)
           ON CONFLICT(bucket_hour, project_id, category_id, connection_id, status) DO UPDATE SET count = count + 1`,
        ).bind(`${at.slice(0, 13)}:00:00Z`, projectId, status),
      ]);
    };
    await insertMsg(ctx.fixture.projectA, "delivered", "only-a@example.com", "h17-msg-a1");
    await insertMsg(ctx.fixture.projectA, "failed", "only-a@example.com", "h17-msg-a2");
    await insertMsg(ctx.fixture.projectB, "delivered", "only-b@example.com", "h17-msg-b1");

    // Project views are forced to their own project.
    const listA = await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/email/messages?limit=50`)).json() as { rows: { id: string; project_id: string }[] };
    expect(listA.rows.map((r) => r.id).sort()).toEqual(["h17-msg-a1", "h17-msg-a2"]);
    expect(listA.rows.every((r) => r.project_id === ctx.fixture.projectA)).toBe(true);
    const listB = await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/email/messages?limit=50`)).json() as { rows: { id: string }[] };
    expect(listB.rows.map((r) => r.id)).toEqual(["h17-msg-b1"]);

    // Overview figures are project-scoped.
    const ovA = await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/email/overview?period=7d`)).json() as { current: { delivered: number; failed: number } };
    expect(ovA.current.delivered).toBe(1);
    expect(ovA.current.failed).toBe(1);
    const ovB = await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/email/overview?period=7d`)).json() as { current: { delivered: number; failed: number } };
    expect(ovB.current.delivered).toBe(1);
    expect(ovB.current.failed).toBe(0);

    // Detail cross-project is 404 through the project mount; found through its own.
    const cross = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/email/messages/h17-msg-a1`);
    expect(cross.status).toBe(404);
    const own = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/email/messages/h17-msg-a1`);
    expect(own.status).toBe(200);

    // Instance view with ?project= filters the same way.
    const instB = await (await ctx.adminFetch(`/api/admin/email/messages?project=${ctx.fixture.projectB}&limit=50`)).json() as { rows: { id: string }[] };
    expect(instB.rows.map((r) => r.id)).toEqual(["h17-msg-b1"]);
  });
});

describe("H10/S5 admin monitoring and page texts clash", () => {
  clashCase(
    "GET /api/admin/projects/:id/security/monitoring and /pages see only their own project",
    async (ctx) => {
      await ctx.fetchA("/v1/subscribe", jsonPost({ email: ctx.fixture.sharedEmail }, { "cf-connecting-ip": "198.51.100.60" }));
      await ctx.fetchA("/v1/subscribe", jsonPost({ email: "bad" }, { "cf-connecting-ip": "198.51.100.61" }));
      await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/pages`, jsonPut({ page: "subscribe", key: "heading", value: "A only" }));
      const mon = (await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/security/monitoring`)).json()) as {
        totals: { requests: number; blocked: number };
      };
      const pages = (await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/pages`)).json()) as {
        pages: Record<string, Record<string, string>>;
      };
      return { mon, pages };
    },
    async (ctx) => {
      const mon = (await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/security/monitoring`)).json()) as {
        totals: { requests: number; blocked: number };
      };
      const pages = (await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/pages`)).json()) as {
        pages: Record<string, Record<string, string>>;
      };
      return { mon, pages };
    },
    (a, b) => {
      expect(a.mon.totals.requests).toBe(2);
      expect(a.mon.totals.blocked).toBe(1);
      expect(a.pages.pages.subscribe?.heading).toBe("A only");
      expect(b.mon.totals.requests).toBe(0);
      expect(b.pages.pages.subscribe?.heading).toBeUndefined();
    },
    { withAdmin: true },
  );
});

describe("22.5 product-updates hook clash", () => {
  clashCase(
    "POST /api/admin/campaign-drafts writes only the named project, even with a shared idempotency key",
    async (ctx) => {
      const res = await ctx.adminFetch(
        "/api/admin/campaign-drafts",
        jsonPost({
          project: ctx.fixture.projectA,
          category: ctx.fixture.sharedCategoryId,
          subject: "Alpha release post",
          markdown: "Alpha body",
          source_url: "https://example.com/alpha-release",
          idempotency_key: "shared-hook-key",
        }),
      );
      return { status: res.status, body: (await res.json()) as { created: boolean; id: string } };
    },
    async (ctx) => {
      const res = await ctx.adminFetch(
        "/api/admin/campaign-drafts",
        jsonPost({
          project: ctx.fixture.projectB,
          category: ctx.fixture.sharedCategoryId,
          subject: "Beta release post",
          markdown: "Beta body",
          source_url: "https://example.com/beta-release",
          idempotency_key: "shared-hook-key",
        }),
      );
      return { status: res.status, body: (await res.json()) as { created: boolean; id: string } };
    },
    async (a, b, ctx) => {
      expect(a.status).toBe(201);
      expect(b.status).toBe(201);
      expect(a.body.created).toBe(true);
      expect(b.body.created).toBe(true);
      expect(a.body.id).not.toBe(b.body.id);

      const draftA = await ctx.scopeA.getCampaignByIdempotencyKey("shared-hook-key");
      const draftB = await ctx.scopeB.getCampaignByIdempotencyKey("shared-hook-key");
      expect(draftA?.id).toBe(a.body.id);
      expect(draftA?.subject).toBe("Alpha release post");
      expect(draftA?.source_url).toBe("https://example.com/alpha-release");
      expect(draftB?.id).toBe(b.body.id);
      expect(draftB?.subject).toBe("Beta release post");
      expect(draftB?.source_url).toBe("https://example.com/beta-release");

      const aRows = (await ctx.scopeA.listCampaigns(100)).filter((r) => r.idempotency_key === "shared-hook-key");
      const bRows = (await ctx.scopeB.listCampaigns(100)).filter((r) => r.idempotency_key === "shared-hook-key");
      expect(aRows).toHaveLength(1);
      expect(bRows).toHaveLength(1);
      expect(aRows[0]!.project_id).toBe(ctx.fixture.projectA);
      expect(bRows[0]!.project_id).toBe(ctx.fixture.projectB);

      const replay = await ctx.adminFetch(
        "/api/admin/campaign-drafts",
        jsonPost({
          project: ctx.fixture.projectA,
          category: ctx.fixture.sharedCategoryId,
          subject: "Alpha release post",
          markdown: "Alpha body",
          idempotency_key: "shared-hook-key",
        }),
      );
      expect(replay.status).toBe(200);
      const replayBody = (await replay.json()) as { created: boolean; id: string };
      expect(replayBody.created).toBe(false);
      expect(replayBody.id).toBe(a.body.id);
    },
    { withAdmin: true },
  );
});

describe("H11 clash suite: /setup project and test-email isolation", () => {
  it("POST /api/admin/setup/project and /setup/test-email target only the named project without touching clashing projects", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    // Ensure setup_done_at is NULL so setup routes are active.
    await env.DB.prepare("UPDATE instance SET setup_done_at = NULL").run();

    const updateA = await ctx.adminFetch(
      "/api/admin/setup/project",
      jsonPost({
        id: ctx.fixture.projectA,
        name: "Alpha Updated",
        preset: "newsletter",
        from_name: "Alpha Setup",
        from_address: "setup-alpha@example.com",
      }),
    );
    expect(updateA.status).toBe(200);

    // Project B's sender and name must remain untouched.
    const senderB = await ctx.scopeB.getSender(ctx.fixture.sharedSenderId);
    expect(senderB?.from_address).toBe(ctx.fixture.sharedSenderAddress);

    // Sending a setup test email to the shared address under project A must only write to project A's outbox.
    const mailA = await ctx.adminFetch(
      "/api/admin/setup/test-email",
      jsonPost({ to: ctx.fixture.sharedEmail, project_id: ctx.fixture.projectA }),
    );
    expect(mailA.status).toBe(200);

    const outA = await ctx.scopeA.listOutbox(20);
    const outB = await ctx.scopeB.listOutbox(20);
    expect(outA.some((m) => m.to_address === ctx.fixture.sharedEmail && m.subject.includes("Setup test email"))).toBe(
      true,
    );
    expect(outB.some((m) => m.subject.includes("Setup test email"))).toBe(false);
  });

  it("Audit #7: isolates email dashboard latency, connection health/webhooks, and suppression provenance across projects", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const nowIso = new Date().toISOString();

    // 1. Send an immediate message from project A via shared default connection -> records latency for project A
    const sendA = await ctx.adminFetch(
      "/api/admin/setup/test-email",
      jsonPost({ to: ctx.fixture.sharedEmail, project_id: ctx.fixture.projectA }),
    );
    expect(sendA.status).toBe(200);

    // Insert a delivery_events row for project A on the default outbox connection
    await env.DB.prepare(
      `INSERT INTO delivery_events (connection_id, project_id, event_id, type, created_at)
       VALUES ('outbox-default', ?, 'ev-audit7-a', 'delivered', ?)`,
    )
      .bind(ctx.fixture.projectA, nowIso)
      .run();

    // Project A sees latency samples and last_webhook_at; Project B sees neither
    const ovA = await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/email/overview?period=24h`)).json() as {
      latency: Array<{ samples: number }>;
    };
    const ovB = await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/email/overview?period=24h`)).json() as {
      latency: Array<{ samples: number }>;
    };
    expect(ovA.latency.length).toBeGreaterThan(0);
    expect(ovB.latency).toEqual([]);

    const connA = await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/email/connections`)).json() as {
      rows: Array<{ id: string; last_webhook_at: string | null }>;
    };
    const connB = await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/email/connections`)).json() as {
      rows: Array<{ id: string; last_webhook_at: string | null }>;
    };
    const defA = connA.rows.find((c) => c.id === "outbox-default");
    const defB = connB.rows.find((c) => c.id === "outbox-default");
    expect(defA?.last_webhook_at).toBe(nowIso);
    expect(defB?.last_webhook_at).toBeNull();

    // 2. Global suppression attributed to project B for sharedEmail must NOT leak projectB's id to project A
    await addSuppression(env, ctx.fixture.sharedEmail, "bounce", ctx.fixture.projectB);
    const supA = await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/suppressions`)).json() as {
      rows: Array<{ email: string; project_id: string | null }>;
    };
    const sharedRowA = supA.rows.find((r) => r.email === ctx.fixture.sharedEmail);
    expect(sharedRowA).toBeTruthy();
    expect(sharedRowA?.project_id).toBeNull();

    const supB = await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}/suppressions`)).json() as {
      rows: Array<{ email: string; project_id: string | null }>;
    };
    const sharedRowB = supB.rows.find((r) => r.email === ctx.fixture.sharedEmail);
    expect(sharedRowB?.project_id).toBe(ctx.fixture.projectB);
  });
});

describe("9.1 clash suite: scheduled campaigns and send windows", () => {
  it("isolates scheduled_at operations and per-project send windows across two clashing projects with identical ids and emails", async () => {
    const ctx = await createClashContext({ withAdmin: true, seedDefault: true });
    const { projectA, projectB, sharedCampaignId, sharedSubscriberId, sharedEmail, sharedCategoryId } = ctx.fixture;

    // Configure distinct send_windows on A and B via Admin API:
    // At 2027-06-15T20:00:00Z (Tue 22:00 CEST in Berlin, 16:00 EDT in New York):
    // - Alpha (Europe/Berlin, 09..17) is CLOSED (opens Wed 2027-06-16T07:00:00Z = 09:00 CEST)
    // - Beta (America/New_York, 09..17) is OPEN!
    const patchWinA = await ctx.adminFetch(
      `/api/admin/projects/${projectA}`,
      jsonPatch({
        config: {
          send_window: { enabled: true, days: [1, 2, 3, 4, 5], start_hour: 9, end_hour: 17, timezone: "Europe/Berlin" },
        },
      }),
    );
    expect(patchWinA.status).toBe(200);

    const patchWinB = await ctx.adminFetch(
      `/api/admin/projects/${projectB}`,
      jsonPatch({
        config: {
          send_window: { enabled: true, days: [1, 2, 3, 4, 5], start_hour: 9, end_hour: 17, timezone: "America/New_York" },
        },
      }),
    );
    expect(patchWinB.status).toBe(200);

    const schedFuture = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const schedLater = new Date(Date.now() + 4 * 3_600_000).toISOString();

    // Queue sharedCampaignId in both A and B, plus reschedule/cancel in default (must not leak to A/B)
    expect(
      (await ctx.adminFetch(`/api/admin/projects/${projectA}/campaigns/${sharedCampaignId}/queue`, jsonPost({ scheduled_at: schedFuture }))).status,
    ).toBe(200);
    expect(
      (await ctx.adminFetch(`/api/admin/projects/${projectB}/campaigns/${sharedCampaignId}/queue`, jsonPost({ scheduled_at: schedFuture }))).status,
    ).toBe(200);
    expect(
      (await ctx.adminFetch(`/api/admin/campaigns/${sharedCampaignId}/queue`, jsonPost({ scheduled_at: schedFuture }))).status,
    ).toBe(200);

    // Reschedule A -> B and default keep schedFuture
    const reschedA = await ctx.adminFetch(
      `/api/admin/projects/${projectA}/campaigns/${sharedCampaignId}`,
      jsonPatch({ scheduled_at: schedLater }),
    );
    expect(reschedA.status).toBe(200);
    expect((await ctx.scopeA.getCampaign(sharedCampaignId))?.scheduled_at).toBe(schedLater);
    expect((await ctx.scopeB.getCampaign(sharedCampaignId))?.scheduled_at).toBe(schedFuture);
    expect((await ctx.scopeDefault.getCampaign(sharedCampaignId))?.scheduled_at).toBe(schedFuture);

    // Cancel default -> A and B stay queued
    expect((await ctx.adminFetch(`/api/admin/campaigns/${sharedCampaignId}/cancel`, jsonPost({}))).status).toBe(200);
    expect((await ctx.scopeDefault.getCampaign(sharedCampaignId))?.status).toBe("cancelled");
    expect((await ctx.scopeA.getCampaign(sharedCampaignId))?.status).toBe("queued");
    expect((await ctx.scopeB.getCampaign(sharedCampaignId))?.status).toBe("queued");

    // Seed identical active sequence ID + enrollment in A and B, due on Tue 2027-06-15T20:00:00Z
    const testNowMs = Date.parse("2027-06-15T20:00:00.000Z");
    const testNowIso = new Date(testNowMs).toISOString();
    for (const pid of [projectA, projectB]) {
      const seqRes = await createValidatedSequence(env, pid, {
        id: "shared-seq",
        name: `Seq ${pid}`,
        trigger: "confirmed",
        status: "active",
        steps: [{ delay_minutes: 0, category_id: sharedCategoryId, subject: `Seq from ${pid}`, body_md: "Hello" }],
      });
      expect(seqRes.ok).toBe(true);
      await onSubscriberConfirmed(env, pid, sharedSubscriberId, testNowIso);
    }

    // Set both campaigns' scheduled_at to testNowIso (2027-06-15T20:00Z) so both are due in cron,
    // differing only by their send_windows (A closed, B open)!
    await ctx.scopeA.updateCampaignFields(sharedCampaignId, ["scheduled_at = ?"], [testNowIso], testNowIso);
    await ctx.scopeB.updateCampaignFields(sharedCampaignId, ["scheduled_at = ?"], [testNowIso], testNowIso);

    // Keep this send-window test independent of retention: the simulated clock is 2027 while the
    // outbox rows are written with the real clock, so the default 90-day window would prune them.
    await setInstanceDefault(env, "retention_days", "3650");

    const cronRes = await runCron(env, { nowMs: testNowMs });

    // Alpha was deferred by its Berlin window; Beta delivered both campaign and sequence!
    const outcomeA = cronRes.outcomes.find((o) => o.projectId === projectA && o.campaignId === sharedCampaignId);
    const outcomeB = cronRes.outcomes.find((o) => o.projectId === projectB && o.campaignId === sharedCampaignId);
    expect(outcomeA?.deferredByWindow).toBe(true);
    expect(outcomeA?.nextWindowAt).toBe("2027-06-16T07:00:00.000Z");
    expect(outcomeB?.sent).toBe(1);
    expect(outcomeB?.status).toBe("sent");

    expect((await ctx.scopeA.getCampaign(sharedCampaignId))?.status).toBe("queued");
    expect((await ctx.scopeB.getCampaign(sharedCampaignId))?.status).toBe("sent");

    const enrA = await sequenceScope(env, projectA).getEnrollment("shared-seq", sharedSubscriberId);
    const enrB = await sequenceScope(env, projectB).getEnrollment("shared-seq", sharedSubscriberId);
    expect(enrA?.status).toBe("active");
    expect(enrA?.next_due_at).toBe("2027-06-16T07:00:00.000Z");
    expect(enrB?.status).toBe("finished");

    const outA = await ctx.scopeA.listOutbox(20);
    const outB = await ctx.scopeB.listOutbox(20);
    expect(outA).toHaveLength(0);
    expect(outB).toHaveLength(2);
    expect(outB.every((m) => m.to_address === sharedEmail)).toBe(true);
  });

  it("F2-1: project-scoped /api/admin/projects/:id/send-keys isolates keys across two projects and enforces scopes", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const { projectA, projectB } = ctx.fixture;

    // Seed identical transactional category ID ("receipts") in both projects
    for (const pid of [projectA, projectB]) {
      const catRes = await ctx.adminFetch(
        `/api/admin/projects/${pid}/categories`,
        jsonPost({ id: "receipts", type: "transactional", label: `Receipts ${pid}` }),
      );
      expect(catRes.status).toBe(201);
    }

    // Create send keys via the project-scoped route in both projects
    const createA = await ctx.adminFetch(
      `/api/admin/projects/${projectA}/send-keys`,
      jsonPost({ label: "Alpha Key", categories: ["receipts"] }),
    );
    expect(createA.status).toBe(201);
    const keyA = (await createA.json()) as { ok: boolean; api_key: { id: string; label: string }; key: string };
    expect(keyA.ok).toBe(true);
    expect(keyA.key.startsWith("bydel_sk_")).toBe(true);

    const createB = await ctx.adminFetch(
      `/api/admin/projects/${projectB}/send-keys`,
      jsonPost({ label: "Beta Key", categories: ["receipts"] }),
    );
    expect(createB.status).toBe(201);
    const keyB = (await createB.json()) as { ok: boolean; api_key: { id: string; label: string }; key: string };
    expect(keyB.ok).toBe(true);

    // Listing each project shows only its own key
    const listA = (await (await ctx.adminFetch(`/api/admin/projects/${projectA}/send-keys`)).json()) as {
      rows: { id: string; label: string }[];
    };
    const listB = (await (await ctx.adminFetch(`/api/admin/projects/${projectB}/send-keys`)).json()) as {
      rows: { id: string; label: string }[];
    };
    expect(listA.rows.map((r) => r.id)).toEqual([keyA.api_key.id]);
    expect(listB.rows.map((r) => r.id)).toEqual([keyB.api_key.id]);

    // Cross-project GET / PATCH / revoke / DELETE of A's key via B's path all return 404 and never touch A
    expect((await ctx.adminFetch(`/api/admin/projects/${projectB}/send-keys/${keyA.api_key.id}`)).status).toBe(404);
    expect(
      (
        await ctx.adminFetch(
          `/api/admin/projects/${projectB}/send-keys/${keyA.api_key.id}`,
          jsonPatch({ label: "Hijacked" }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await ctx.adminFetch(
          `/api/admin/projects/${projectB}/send-keys/${keyA.api_key.id}/revoke`,
          jsonPost({}),
        )
      ).status,
    ).toBe(404);
    expect(
      (await ctx.adminFetch(`/api/admin/projects/${projectB}/send-keys/${keyA.api_key.id}`, { method: "DELETE" }))
        .status,
    ).toBe(404);

    // A's key is still intact and unrevoked
    const getA = (await (
      await ctx.adminFetch(`/api/admin/projects/${projectA}/send-keys/${keyA.api_key.id}`)
    ).json()) as { api_key: { label: string; revoked_at: string | null } };
    expect(getA.api_key.label).toBe("Alpha Key");
    expect(getA.api_key.revoked_at).toBeNull();

    // Token scope enforcement: read can GET, draft cannot POST/revoke/DELETE, project-B token cannot access A
    const mintTok = async (scopeName: string, projectId: string | null = null) => {
      const r = (await (
        await ctx.adminFetch("/api/admin/tokens", jsonPost({ label: `tok-${scopeName}`, scope: scopeName, project_id: projectId }))
      ).json()) as { token: string };
      return r.token;
    };
    const readTok = await mintTok("read");
    const draftTok = await mintTok("draft");
    const projBAdminTok = await mintTok("admin", projectB);

    const authGet = await SELF.fetch(`https://example.com/api/admin/projects/${projectA}/send-keys`, {
      headers: { authorization: `Bearer ${readTok}` },
    });
    expect(authGet.status).toBe(200);

    const draftPost = await SELF.fetch(`https://example.com/api/admin/projects/${projectA}/send-keys`, {
      method: "POST",
      headers: { authorization: `Bearer ${draftTok}`, "content-type": "application/json" },
      body: JSON.stringify({ label: "Nope", categories: ["receipts"] }),
    });
    expect(draftPost.status).toBe(403);

    const wrongProjGet = await SELF.fetch(`https://example.com/api/admin/projects/${projectA}/send-keys`, {
      headers: { authorization: `Bearer ${projBAdminTok}` },
    });
    expect(wrongProjGet.status).toBe(403);

    // Revoke and delete on A succeed; repeat DELETE returns 404
    const revA = await ctx.adminFetch(`/api/admin/projects/${projectA}/send-keys/${keyA.api_key.id}/revoke`, jsonPost({}));
    expect(revA.status).toBe(200);
    const delA = await ctx.adminFetch(`/api/admin/projects/${projectA}/send-keys/${keyA.api_key.id}`, {
      method: "DELETE",
    });
    expect(delA.status).toBe(200);
    const delA2 = await ctx.adminFetch(`/api/admin/projects/${projectA}/send-keys/${keyA.api_key.id}`, {
      method: "DELETE",
    });
    expect(delA2.status).toBe(404);
  });

  it("F5-1: DELETE /api/admin/projects/:id/subscribers/:subId returns 404 for another project, missing id, or repeat delete", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const { projectA, projectB } = ctx.fixture;

    const addA = await ctx.adminFetch(
      `/api/admin/projects/${projectA}/subscribers`,
      jsonPost({ email: "only-in-a@example.com", name: "Only A" }),
    );
    expect(addA.status).toBe(201);
    const { id: subOnlyA } = (await addA.json()) as { id: string };

    // Deleting A's subscriber via B's path -> 404 not_found; A's row stays intact
    const crossDel = await ctx.adminFetch(`/api/admin/projects/${projectB}/subscribers/${subOnlyA}`, {
      method: "DELETE",
    });
    expect(crossDel.status).toBe(404);
    expect(((await crossDel.json()) as { error: string }).error).toBe("not_found");
    expect(await ctx.scopeA.subscriberById(subOnlyA)).not.toBeNull();

    // Deleting a non-existent id -> 404 not_found
    const missingDel = await ctx.adminFetch(
      `/api/admin/projects/${projectA}/subscribers/00000000-0000-4000-8000-000000000099`,
      { method: "DELETE" },
    );
    expect(missingDel.status).toBe(404);
    expect(((await missingDel.json()) as { error: string }).error).toBe("not_found");

    // Deleting via A succeeds once (200) and repeat DELETE returns 404 not_found
    const firstDel = await ctx.adminFetch(`/api/admin/projects/${projectA}/subscribers/${subOnlyA}`, {
      method: "DELETE",
    });
    expect(firstDel.status).toBe(200);
    const repeatDel = await ctx.adminFetch(`/api/admin/projects/${projectA}/subscribers/${subOnlyA}`, {
      method: "DELETE",
    });
    expect(repeatDel.status).toBe(404);
    expect(((await repeatDel.json()) as { error: string }).error).toBe("not_found");
  });

  // T18
  it("T18: two projects with the same campaign id keep waiting counts and stalled Problems isolated", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const { projectA, projectB } = ctx.fixture;
    const sharedCamp = "66666666-6666-4666-8666-666666666666";
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, queued_at, created_at, updated_at)
         VALUES (?, ?, 'updates', 'Shared A', '', 'Hi', 'all', 'sending', 1, ?, ?, ?)`,
      ).bind(projectA, sharedCamp, tenDaysAgo, tenDaysAgo, yesterday),
      env.DB.prepare(
        `INSERT INTO messages (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
           idempotency_key, status, error, attempts, to_address, to_domain, subject, created_at, updated_at)
         VALUES ('m-clash-a', ?, 'updates', ?, NULL, 'news', 'outbox-default', 'k-clash-a', 'failed', 'recipient_busy: full', 1, 'a@example.com', 'example.com', 'Shared A', ?, ?)`,
      ).bind(projectA, sharedCamp, tenDaysAgo, yesterday),
      env.DB.prepare(
        `INSERT INTO subscribers (project_id, id, email, status, channel, signup_build_channel, source, consent_method, consent_source, confirmed_at, consent_at, created_at, updated_at)
         VALUES (?, 'clash-wait-a', 'a@example.com', 'subscribed', 'stable', 'website', 'website', 'double_opt_in', 'website', ?, ?, ?, ?)`,
      ).bind(projectA, tenDaysAgo, tenDaysAgo, tenDaysAgo, tenDaysAgo),
      env.DB.prepare(
        `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status, message_id)
         VALUES (?, ?, 'clash-wait-a', 'queued', 'm-clash-a')`,
      ).bind(projectA, sharedCamp),
      env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, queued_at, created_at, updated_at)
         VALUES (?, ?, 'updates', 'Shared B', '', 'Hi', 'all', 'sending', 1, ?, ?, ?)`,
      ).bind(projectB, sharedCamp, tenDaysAgo, tenDaysAgo, yesterday),
      env.DB.prepare(
        `INSERT INTO messages (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
           idempotency_key, status, error, attempts, to_address, to_domain, subject, handed_at, created_at, updated_at)
         VALUES ('m-clash-b', ?, 'updates', ?, NULL, 'news', 'outbox-default', 'k-clash-b', 'failed', 'rate_limited: quota', 1, 'b@example.com', 'example.com', 'Shared B', ?, ?, ?)`,
      ).bind(projectB, sharedCamp, yesterday, yesterday, yesterday),
      env.DB.prepare(
        `INSERT INTO subscribers (project_id, id, email, status, channel, signup_build_channel, source, consent_method, consent_source, confirmed_at, consent_at, created_at, updated_at)
         VALUES (?, 'clash-wait-b', 'b@example.com', 'subscribed', 'stable', 'website', 'website', 'double_opt_in', 'website', ?, ?, ?, ?)`,
      ).bind(projectB, tenDaysAgo, tenDaysAgo, tenDaysAgo, tenDaysAgo),
      env.DB.prepare(
        `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status, message_id)
         VALUES (?, ?, 'clash-wait-b', 'queued', 'm-clash-b')`,
      ).bind(projectB, sharedCamp),
    ]);

    const resA = await ctx.adminFetch(`/api/admin/projects/${projectA}/campaigns/${sharedCamp}`);
    const resB = await ctx.adminFetch(`/api/admin/projects/${projectB}/campaigns/${sharedCamp}`);
    const waitA = ((await resA.json()) as { waiting: { busy: number; limited: number } }).waiting;
    const waitB = ((await resB.json()) as { waiting: { busy: number; limited: number } }).waiting;
    expect(waitA.busy).toBe(1);
    expect(waitA.limited).toBe(0);
    expect(waitB.busy).toBe(0);
    expect(waitB.limited).toBe(1);

    // Problems: A is stalled (nothing handed in last 7 days); B handed a mail yesterday so B is not stalled.
    const probsA = ((await (await ctx.adminFetch(`/api/admin/projects/${projectA}/email/problems`)).json()) as {
      problems: { stalled_campaigns: { project_id: string; campaign_id: string; open_since: string }[] };
    }).problems.stalled_campaigns;
    const probsB = ((await (await ctx.adminFetch(`/api/admin/projects/${projectB}/email/problems`)).json()) as {
      problems: { stalled_campaigns: { project_id: string; campaign_id: string }[] };
    }).problems.stalled_campaigns;
    expect(probsA.map((s) => `${s.project_id}:${s.campaign_id}`)).toContain(`${projectA}:${sharedCamp}`);
    expect(probsA.map((s) => s.project_id)).not.toContain(projectB);
    expect(probsB.map((s) => s.campaign_id)).not.toContain(sharedCamp);
  });
});
