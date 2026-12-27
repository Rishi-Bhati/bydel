/**
 * Section 9.1 tests: scheduled campaigns (`scheduled_at`) and per-project send windows.
 *
 * Covers:
 * - Send-window validation, boundaries, multi-day wrap, and DST spring-forward/fall-back in Europe/Berlin
 * - Scheduled campaigns: create/update/queue/reschedule/cancel, past & >1-year validation,
 *   due/not-due cron execution, dashboard stalled-campaign exclusion, and re-queue after cancel
 * - Campaign & sequence cron send-window deferral, bounded batches without starving open projects,
 *   idempotency across deferral, and immediate exit of suppressed/unsubscribed enrollments
 * - Immediate & transactional sends (confirm, welcome, POST /{p}/v1/send, campaign test) unaffected by closed windows
 * - Admin UI assets under strict ADMIN_CSP with new campaign schedule & project window controls
 */
import { describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { sendBatch, validateScheduledAt } from "../src/campaigns";
import { runCron } from "../src/cron";
import { getDashboardProblems, getInstance, getMessageByIdempotencyKey, scope, sequenceScope } from "../src/data";
import { createValidatedCategory, seedProjectCategories, upsertValidatedTemplate } from "../src/email-config";
import { createProjectApiKey, hashApiKey } from "../src/send-api";
import {
  isInsideSendWindow,
  isValidIanaTimeZone,
  nextWindowOpenIso,
  nextWindowOpenMs,
  type SendWindowConfig,
} from "../src/send-window";
import { buildSequenceIdempotencyKey, createValidatedSequence, onSubscriberConfirmed, runSequencesCron } from "../src/sequences";
import { createClashContext, jsonPatch, jsonPost } from "./clash-helpers";

const BERLIN_WEEKDAYS: SendWindowConfig = {
  enabled: true,
  days: [1, 2, 3, 4, 5],
  start_hour: 9,
  end_hour: 17,
  timezone: "Europe/Berlin",
};

/** 09:00 in Berlin on the first Monday at least a day away, in winter or summer time. */
function nextMondayInBerlin(): { opensAt: Date } {
  const day = new Date(Date.now() + 86_400_000);
  while (day.getUTCDay() !== 1) day.setUTCDate(day.getUTCDate() + 1);
  day.setUTCHours(12, 0, 0, 0);
  const berlinNoon = Number(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", hourCycle: "h23" }).format(day),
  );
  day.setUTCHours(9 - (berlinNoon - 12));
  return { opensAt: day };
}

describe("9.1 Send windows & scheduled campaigns", () => {
  it("evaluates send-window hour/day edges and resolves Europe/Berlin DST spring-forward and fall-back transitions", () => {
    expect(isValidIanaTimeZone("Europe/Berlin")).toBe(true);
    expect(isValidIanaTimeZone("UTC")).toBe(true);
    expect(isValidIanaTimeZone("America/New_York")).toBe(true);
    expect(isValidIanaTimeZone("Invalid/Zone")).toBe(false);
    expect(isValidIanaTimeZone("PST")).toBe(false);
    expect(isValidIanaTimeZone("+02:00")).toBe(false);

    // Inclusive start_hour (09:00 CET = 08:00Z), exclusive end_hour (17:00 CET = 16:00Z) on Mon 2026-12-14
    const beforeOpen = Date.parse("2026-12-14T07:59:59.999Z"); // 08:59:59 CET
    const atOpen = Date.parse("2026-12-14T08:00:00.000Z"); // 09:00:00 CET
    const beforeClose = Date.parse("2026-12-14T15:59:59.999Z"); // 16:59:59 CET
    const atClose = Date.parse("2026-12-14T16:00:00.000Z"); // 17:00:00 CET
    expect(isInsideSendWindow(beforeOpen, BERLIN_WEEKDAYS)).toBe(false);
    expect(isInsideSendWindow(atOpen, BERLIN_WEEKDAYS)).toBe(true);
    expect(isInsideSendWindow(beforeClose, BERLIN_WEEKDAYS)).toBe(true);
    expect(isInsideSendWindow(atClose, BERLIN_WEEKDAYS)).toBe(false);

    expect(nextWindowOpenIso(beforeOpen, BERLIN_WEEKDAYS)).toBe("2026-12-14T08:00:00.000Z");
    expect(nextWindowOpenIso(atOpen, BERLIN_WEEKDAYS)).toBe("2026-12-14T08:00:00.000Z");
    expect(nextWindowOpenIso(atClose, BERLIN_WEEKDAYS)).toBe("2026-12-15T08:00:00.000Z");

    // Friday after close -> Monday morning
    const friAfterClose = Date.parse("2026-12-18T16:00:00.000Z"); // Fri 17:00 CET
    expect(isInsideSendWindow(friAfterClose, BERLIN_WEEKDAYS)).toBe(false);
    expect(nextWindowOpenIso(friAfterClose, BERLIN_WEEKDAYS)).toBe("2026-12-21T08:00:00.000Z");

    // Europe/Berlin DST Spring Forward: Sun 2027-03-28 02:00 CET -> 03:00 CEST (at 01:00Z).
    // 1) Daytime [9, 17) across Sat (CET +1) -> Sun (CEST +2)
    const springWinDay: SendWindowConfig = {
      enabled: true,
      days: [0, 6],
      start_hour: 9,
      end_hour: 17,
      timezone: "Europe/Berlin",
    };
    const satEveningCet = Date.parse("2027-03-27T16:30:00.000Z"); // Sat 17:30 CET
    expect(nextWindowOpenIso(satEveningCet, springWinDay)).toBe("2027-03-28T07:00:00.000Z"); // Sun 09:00 CEST (+2)

    // 2) Spring-forward gap window [2, 5): 02:00 CET jumps directly to 03:00 CEST (01:00Z)
    const springGapWin: SendWindowConfig = {
      enabled: true,
      days: [0],
      start_hour: 2,
      end_hour: 5,
      timezone: "Europe/Berlin",
    };
    const beforeGap = Date.parse("2027-03-28T00:30:00.000Z"); // Sun 01:30 CET
    const atJump = Date.parse("2027-03-28T01:00:00.000Z"); // Sun 03:00 CEST (first valid instant)
    const beforeGapClose = Date.parse("2027-03-28T02:59:59.000Z"); // Sun 04:59:59 CEST
    const atGapClose = Date.parse("2027-03-28T03:00:00.000Z"); // Sun 05:00:00 CEST
    expect(isInsideSendWindow(beforeGap, springGapWin)).toBe(false);
    expect(isInsideSendWindow(atJump, springGapWin)).toBe(true);
    expect(isInsideSendWindow(beforeGapClose, springGapWin)).toBe(true);
    expect(isInsideSendWindow(atGapClose, springGapWin)).toBe(false);
    expect(nextWindowOpenIso(beforeGap, springGapWin)).toBe("2027-03-28T01:00:00.000Z");

    // Europe/Berlin DST Fall Back: Sun 2026-10-25 03:00 CEST (+2) -> 02:00 CET (+1) (at 01:00Z).
    // 1) Daytime [9, 17) across Sat (CEST +2) -> Sun (CET +1)
    const fallWinDay: SendWindowConfig = {
      enabled: true,
      days: [0, 6],
      start_hour: 9,
      end_hour: 17,
      timezone: "Europe/Berlin",
    };
    const satEveningCest = Date.parse("2026-10-24T15:30:00.000Z"); // Sat 17:30 CEST
    expect(nextWindowOpenIso(satEveningCest, fallWinDay)).toBe("2026-10-25T08:00:00.000Z"); // Sun 09:00 CET (+1)

    // 2) Fall-back ambiguous hour [2, 5): opens at FIRST 02:00 CEST (00:00Z), not second 02:00 CET (01:00Z)
    const fallOverlapWin: SendWindowConfig = {
      enabled: true,
      days: [0],
      start_hour: 2,
      end_hour: 5,
      timezone: "Europe/Berlin",
    };
    const sun0130Cest = Date.parse("2026-10-24T23:30:00.000Z"); // Sun 01:30 CEST
    expect(isInsideSendWindow(sun0130Cest, fallOverlapWin)).toBe(false);
    expect(nextWindowOpenIso(sun0130Cest, fallOverlapWin)).toBe("2026-10-25T00:00:00.000Z");
    expect(isInsideSendWindow(Date.parse("2026-10-25T00:30:00.000Z"), fallOverlapWin)).toBe(true); // 02:30 CEST
    expect(isInsideSendWindow(Date.parse("2026-10-25T01:30:00.000Z"), fallOverlapWin)).toBe(true); // 02:30 CET
    expect(isInsideSendWindow(Date.parse("2026-10-25T03:59:59.000Z"), fallOverlapWin)).toBe(true); // 04:59:59 CET
    expect(isInsideSendWindow(Date.parse("2026-10-25T04:00:00.000Z"), fallOverlapWin)).toBe(false); // 05:00 CET

    // Half-hour offset timezone (Asia/Kolkata +05:30) and full-day 0..24 window
    const istWin: SendWindowConfig = { enabled: true, days: [1], start_hour: 9, end_hour: 10, timezone: "Asia/Kolkata" };
    const ist0845 = Date.parse("2026-12-14T03:15:00.000Z");
    expect(isInsideSendWindow(ist0845, istWin)).toBe(false);
    expect(nextWindowOpenIso(ist0845, istWin)).toBe("2026-12-14T03:30:00.000Z");
    expect(nextWindowOpenMs(ist0845, { ...istWin, enabled: false })).toBe(ist0845);
  });

  it("validates scheduled_at bounds, handles due/not-due cron runs, reschedule, cancel, and re-queue", async () => {
    const baseMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    expect(validateScheduledAt(null, baseMs)).toEqual({ ok: true, value: null });
    expect(validateScheduledAt("   ", baseMs)).toEqual({ ok: true, value: null });
    expect(validateScheduledAt("2026-12-14T12:00:00Z", baseMs)).toMatchObject({ ok: false, code: "scheduled_at_in_past" });
    expect(validateScheduledAt("2026-12-14T11:59:59Z", baseMs)).toMatchObject({ ok: false, code: "scheduled_at_in_past" });
    expect(validateScheduledAt("2027-12-14T12:00:01Z", baseMs)).toMatchObject({ ok: false, code: "scheduled_at_too_far" });
    expect(validateScheduledAt("2027-12-14T12:00:00Z", baseMs)).toEqual({
      ok: true,
      value: "2027-12-14T12:00:00.000Z",
    });
    expect(validateScheduledAt("2026-12-20T11:00:00+02:00", baseMs)).toEqual({
      ok: true,
      value: "2026-12-20T09:00:00.000Z",
    });
    for (const bad of ["not-a-date", "2026-02-30T10:00:00Z", "2026-12-20 10:00", 12345]) {
      expect(validateScheduledAt(bad, baseMs)).toMatchObject({ ok: false, code: "invalid_scheduled_at" });
    }

    const ctx = await createClashContext({ withAdmin: true });
    const pid = ctx.fixture.projectA;
    const nowMs = Date.now();
    const pastIso = new Date(nowMs - 60_000).toISOString();
    const tooFarIso = new Date(nowMs + 370 * 86_400_000).toISOString();
    const tDue1 = new Date(nowMs + 2 * 3_600_000).toISOString();
    const tDue2 = new Date(nowMs + 5 * 3_600_000).toISOString();

    // API rejects invalid/past/too-far scheduled_at on create
    expect(
      (await ctx.adminFetch(`/api/admin/projects/${pid}/campaigns`, jsonPost({ subject: "Bad", body_md: "x", scheduled_at: pastIso }))).status,
    ).toBe(400);
    expect(
      (await ctx.adminFetch(`/api/admin/projects/${pid}/campaigns`, jsonPost({ subject: "Far", body_md: "x", scheduled_at: tooFarIso }))).status,
    ).toBe(400);

    // Create draft WITH scheduled_at, then queue with empty body -> preserves draft's scheduled_at
    const draftSchedRes = await ctx.adminFetch(
      `/api/admin/projects/${pid}/campaigns`,
      jsonPost({
        subject: "Draft With Schedule",
        body_md: "Hello",
        category_id: ctx.fixture.sharedCategoryId,
        scheduled_at: tDue1,
      }),
    );
    expect(draftSchedRes.status).toBe(201);
    const { id: draftSchedId } = (await draftSchedRes.json()) as { id: string };
    const qPreserved = await ctx.adminFetch(
      `/api/admin/projects/${pid}/campaigns/${draftSchedId}/queue`,
      jsonPost({}),
    );
    expect(qPreserved.status).toBe(200);
    expect(((await qPreserved.json()) as { scheduled_at: string }).scheduled_at).toBe(tDue1);
    expect((await ctx.adminFetch(`/api/admin/projects/${pid}/campaigns/${draftSchedId}/cancel`, jsonPost({}))).status).toBe(200);

    // Create draft & queue with scheduled_at = tDue1
    const createRes = await ctx.adminFetch(
      `/api/admin/projects/${pid}/campaigns`,
      jsonPost({ subject: "Release 2.0", body_md: "Big update", category_id: ctx.fixture.sharedCategoryId }),
    );
    expect(createRes.status).toBe(201);
    const { id: campId } = (await createRes.json()) as { id: string };

    // Reject invalid scheduled_at on queue
    const badQueue = await ctx.adminFetch(
      `/api/admin/projects/${pid}/campaigns/${campId}/queue`,
      jsonPost({ scheduled_at: pastIso }),
    );
    expect(badQueue.status).toBe(400);
    expect(((await badQueue.json()) as { error: string }).error).toBe("scheduled_at_in_past");

    const queueRes = await ctx.adminFetch(
      `/api/admin/projects/${pid}/campaigns/${campId}/queue`,
      jsonPost({ scheduled_at: tDue1 }),
    );
    expect(queueRes.status).toBe(200);
    const queueJson = (await queueRes.json()) as { ok: boolean; total: number; scheduled_at: string };
    expect(queueJson.total).toBe(1);
    expect(queueJson.scheduled_at).toBe(tDue1);

    // Before due: direct sendBatch defers; cron ignores it; dashboard problems does not mark it stalled
    const earlyBatch = await sendBatch(env, campId, undefined, pid, { nowMs: Date.parse(tDue1) - 10_000 });
    expect(earlyBatch.deferredBySchedule).toBe(true);
    expect(earlyBatch.attempted).toBe(0);
    expect(earlyBatch.status).toBe("queued");

    const earlyCron = await runCron(env, { nowMs: Date.parse(tDue1) - 10_000 });
    expect(earlyCron.outcomes.find((o) => o.campaignId === campId)).toBeUndefined();
    expect(await ctx.scopeA.listOutbox(10)).toHaveLength(0);

    await env.DB.prepare("UPDATE campaigns SET updated_at = ? WHERE project_id = ? AND id = ?")
      .bind(new Date(Date.parse(tDue1) - 14 * 86_400_000).toISOString(), pid, campId)
      .run();
    const problems = await getDashboardProblems(env, { projectId: pid, nowMs: Date.parse(tDue1) - 10_000 });
    expect(problems.stalled_campaigns).toHaveLength(0);

    // Reschedule while queued -> tDue2; editing body fails 409 campaign_locked
    const lockedPatch = await ctx.adminFetch(
      `/api/admin/projects/${pid}/campaigns/${campId}`,
      jsonPatch({ subject: "Cannot edit body", scheduled_at: tDue2 }),
    );
    expect(lockedPatch.status).toBe(409);

    const reschedRes = await ctx.adminFetch(
      `/api/admin/projects/${pid}/campaigns/${campId}`,
      jsonPatch({ scheduled_at: tDue2 }),
    );
    expect(reschedRes.status).toBe(200);
    expect(((await reschedRes.json()) as { campaign: { scheduled_at: string } }).campaign.scheduled_at).toBe(tDue2);

    // Cron at tDue1 + 1s does NOT send because it was rescheduled to tDue2!
    await runCron(env, { nowMs: Date.parse(tDue1) + 1000 });
    expect(await ctx.scopeA.listOutbox(10)).toHaveLength(0);
    expect((await ctx.scopeA.getCampaign(campId))?.status).toBe("queued");

    // Cancel before tDue2: clears scheduled_at, skips recipients, cron at tDue2 + 1s sends nothing
    const cancelRes = await ctx.adminFetch(
      `/api/admin/projects/${pid}/campaigns/${campId}/cancel`,
      jsonPost({}),
    );
    expect(cancelRes.status).toBe(200);
    expect(((await cancelRes.json()) as { stopped: number }).stopped).toBe(1);
    const cancelledRow = await ctx.scopeA.getCampaign(campId);
    expect(cancelledRow?.status).toBe("cancelled");
    expect(cancelledRow?.scheduled_at).toBeNull();

    await runCron(env, { nowMs: Date.parse(tDue2) + 1000 });
    expect(await ctx.scopeA.listOutbox(10)).toHaveLength(0);

    // Re-queue cancelled campaign with tDue2 and reschedule to immediate (null) -> cron picks it up
    expect(
      (await ctx.adminFetch(`/api/admin/projects/${pid}/campaigns/${campId}/queue`, jsonPost({ scheduled_at: tDue2 }))).status,
    ).toBe(200);
    expect(
      (await ctx.adminFetch(`/api/admin/projects/${pid}/campaigns/${campId}`, jsonPatch({ scheduled_at: null }))).status,
    ).toBe(200);

    const dueCron = await runCron(env, { nowMs: Date.parse(tDue1) });
    const outcome = dueCron.outcomes.find((o) => o.campaignId === campId);
    expect(outcome?.sent).toBe(1);
    expect(outcome?.status).toBe("sent");
    expect((await ctx.scopeA.listOutbox(10)).map((m) => m.subject)).toEqual(["Release 2.0"]);

    // Once sent, PATCH scheduled_at fails with 409 campaign_locked
    const afterSentPatch = await ctx.adminFetch(
      `/api/admin/projects/${pid}/campaigns/${campId}`,
      jsonPatch({ scheduled_at: tDue2 }),
    );
    expect(afterSentPatch.status).toBe(409);
  });

  it("defers campaign and sequence cron sends outside send_window without starving open-window projects or breaking idempotency", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    // Next Monday, not a fixed date: rows are stamped with the wall clock, so "now" may never pass it.
    const monday = nextMondayInBerlin();
    const tuesday = new Date(monday.opensAt.getTime() + 86_400_000);
    const closedPid = ctx.fixture.projectA;
    const openPid = ctx.fixture.projectB;

    // Configure closedPid with Europe/Berlin Mon-Fri 09..17; openPid has NO send_window
    expect(
      (await ctx.adminFetch(`/api/admin/projects/${closedPid}`, jsonPatch({ config: { send_window: BERLIN_WEEKDAYS } }))).status,
    ).toBe(200);

    // Seed an extra subscriber on closedPid so we can also test mid-campaign pause at closing boundary
    await ctx.scopeA.createSubscriber({
      id: "sub-extra-a",
      email: "extra-a@example.com",
      name: "Extra A",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: "2026-12-10T10:00:00.000Z",
      consentAt: "2026-12-10T10:00:00.000Z",
      at: "2026-12-10T10:00:00.000Z",
    });

    // Queue 1 campaign on closedPid (scheduled_at already passed, but window closed) and 1 on openPid
    const tEarlyPast = new Date(Date.now() + 60_000).toISOString();
    const closedCamp = (await (
      await ctx.adminFetch(
        `/api/admin/projects/${closedPid}/campaigns`,
        jsonPost({ subject: "Berlin Window Camp", body_md: "Hi", category_id: ctx.fixture.sharedCategoryId }),
      )
    ).json()) as { id: string };
    const openCamp = (await (
      await ctx.adminFetch(
        `/api/admin/projects/${openPid}/campaigns`,
        jsonPost({ subject: "Open Camp", body_md: "Hi", category_id: ctx.fixture.sharedCategoryId }),
      )
    ).json()) as { id: string };
    expect(
      (await ctx.adminFetch(`/api/admin/projects/${closedPid}/campaigns/${closedCamp.id}/queue`, jsonPost({ scheduled_at: tEarlyPast }))).status,
    ).toBe(200);
    expect(
      (await ctx.adminFetch(`/api/admin/projects/${openPid}/campaigns/${openCamp.id}/queue`, jsonPost({}))).status,
    ).toBe(200);

    // Also create active sequences on both projects + enroll subscribers
    // Include an unsubscribed subscriber on closedPid to prove exits still run outside the window!
    await ctx.scopeA.createSubscriber({
      id: "sub-unsub-a",
      email: "unsub-a@example.com",
      name: "Unsub A",
      status: "unsubscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: "2026-12-10T10:00:00.000Z",
    });

    await createValidatedSequence(env, closedPid, {
      id: "seq-win-a",
      name: "Seq A",
      trigger: "confirmed",
      status: "active",
      steps: [{ delay_minutes: 0, category_id: ctx.fixture.sharedCategoryId, subject: "Seq Window A", body_md: "Step 1" }],
    });
    await createValidatedSequence(env, openPid, {
      id: "seq-win-b",
      name: "Seq B",
      trigger: "confirmed",
      status: "active",
      steps: [{ delay_minutes: 0, category_id: ctx.fixture.sharedCategoryId, subject: "Seq Open B", body_md: "Step 1" }],
    });

    const tClosedMs = monday.opensAt.getTime() - 30 * 60_000; // Mon 08:30 in Berlin (opens at 09:00)
    const tClosedIso = new Date(tClosedMs).toISOString();
    await onSubscriberConfirmed(env, closedPid, ctx.fixture.sharedSubscriberId, tClosedIso);
    await onSubscriberConfirmed(env, closedPid, "sub-extra-a", tClosedIso);
    await sequenceScope(env, closedPid).upsertEnrollment({
      sequenceId: "seq-win-a",
      subscriberId: "sub-unsub-a",
      runNumber: 1,
      nextDueAt: tClosedIso,
      startedAt: tClosedIso,
    });
    await onSubscriberConfirmed(env, openPid, ctx.fixture.sharedSubscriberId, tClosedIso);

    // Run cron with tight batch limits (maxCampaigns: 1, maxSequenceEnrollments: 1):
    // closedPid must defer cleanly without starving openPid!
    const tick1 = await runCron(env, {
      nowMs: tClosedMs,
      maxCampaigns: 1,
      maxSequenceEnrollments: 1,
    });

    const closedOutcome = tick1.outcomes.find((o) => o.campaignId === closedCamp.id);
    const openOutcome = tick1.outcomes.find((o) => o.campaignId === openCamp.id);
    expect(closedOutcome?.deferredByWindow).toBe(true);
    expect(closedOutcome?.nextWindowAt).toBe(monday.opensAt.toISOString());
    expect(openOutcome?.sent).toBe(1);
    expect(openOutcome?.status).toBe("sent");

    expect(tick1.sequences.deferredByWindow).toBe(2);
    expect(tick1.sequences.exited).toBe(1);
    expect(tick1.sequences.sent).toBe(1); // openPid sent even with maxSequenceEnrollments: 1!

    expect((await sequenceScope(env, closedPid).getEnrollment("seq-win-a", "sub-unsub-a"))?.status).toBe("exited");
    const enrA1 = await sequenceScope(env, closedPid).getEnrollment("seq-win-a", ctx.fixture.sharedSubscriberId);
    expect(enrA1?.next_due_at).toBe(monday.opensAt.toISOString());
    expect(await ctx.scopeA.listOutbox(20)).toHaveLength(0);
    expect(await ctx.scopeB.listOutbox(20)).toHaveLength(2);

    // Mid-campaign window pause test: send 1 of 2 recipients inside window, close window, verify 2nd waits, then finishes!
    const tOpenMs = monday.opensAt.getTime(); // Mon 09:00 in Berlin (just opened!)
    const partialBatch = await sendBatch(env, closedCamp.id, 1, closedPid, { nowMs: tOpenMs });
    expect(partialBatch.sent).toBe(1);
    expect(partialBatch.status).toBe("sending");
    expect(partialBatch.remaining).toBe(1);

    const tAfterCloseMs = monday.opensAt.getTime() + 8 * 3_600_000; // Mon 17:00 in Berlin (just closed!)
    const deferredMid = await sendBatch(env, closedCamp.id, 10, closedPid, { nowMs: tAfterCloseMs });
    expect(deferredMid.deferredByWindow).toBe(true);
    expect(deferredMid.nextWindowAt).toBe(tuesday.toISOString());
    expect(deferredMid.status).toBe("sending");
    expect(await ctx.scopeA.listOutbox(20)).toHaveLength(1);

    // Next morning (Tue 09:00 in Berlin): remaining campaign recipient + both deferred sequence enrollments deliver!
    const tNextOpenMs = tuesday.getTime();
    const tick2 = await runCron(env, { nowMs: tNextOpenMs });
    const finalCamp = tick2.outcomes.find((o) => o.campaignId === closedCamp.id);
    expect(finalCamp?.sent).toBe(1);
    expect(finalCamp?.status).toBe("sent");
    expect(tick2.sequences.sent).toBe(2);

    // Verify idempotency key for deferred sequence step is preserved cleanly
    const inst = await getInstance(env);
    const expectedKey = buildSequenceIdempotencyKey(
      inst?.id ?? "local",
      closedPid,
      "seq-win-a",
      1,
      ctx.fixture.sharedSubscriberId,
      1,
    );
    const msgRow = await getMessageByIdempotencyKey(env, expectedKey);
    expect(msgRow?.status).toBe("outbox");
    expect(await ctx.scopeA.listOutbox(20)).toHaveLength(4); // 2 campaign + 2 sequence
  });

  it("never defers immediate or transactional sends (confirm, welcome, POST /{p}/v1/send, campaign test) outside send_window", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const pid = ctx.fixture.projectA;
    await seedProjectCategories(env, pid);

    // Pick a weekday guaranteed NOT to be today's UTC day so the window is closed at current Date.now()
    const closedDay = (new Date().getUTCDay() + 2) % 7;
    const closedWindow: SendWindowConfig = {
      enabled: true,
      days: [closedDay],
      start_hour: 9,
      end_hour: 17,
      timezone: "UTC",
    };

    // Enable welcome email + set closed send_window (with app single opt-in for immediate welcome test, website double opt-in for confirm test)
    expect(
      (
        await ctx.adminFetch(
          `/api/admin/projects/${pid}`,
          jsonPatch({
            config: {
              send_window: closedWindow,
              confirmation: { app: "off" },
            },
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (await ctx.adminFetch(`/api/admin/projects/${pid}/categories/welcome`, jsonPatch({ enabled: true }))).status,
    ).toBe(200);

    // 1. Double opt-in signup -> confirmation email sends immediately outside send_window
    const subRes = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost({ email: "immediate@example.com", name: "Imm" }, { "cf-connecting-ip": "198.51.100.77" }),
    );
    expect(subRes.status).toBe(200);
    expect(await subRes.json()).toEqual({ ok: true, next: "check_email" });
    let outbox = await ctx.scopeA.listOutbox(20);
    const confirmEntry = outbox.find((m) => m.to_address === "immediate@example.com" && m.purpose === "confirm");
    expect(confirmEntry).toBeDefined();

    // Confirm link succeeds
    const confirmItem = await ctx.scopeA.getOutboxItem(confirmEntry!.id);
    const confirmLinkMatch = /\/subscribe\/confirm\?t=([^\s"&<]+)/.exec(confirmItem?.text ?? "");
    expect(confirmLinkMatch?.[1]).toBeTruthy();
    const confirmRes = await ctx.fetchDefault(`/p/${pid}/subscribe/confirm`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: decodeURIComponent(confirmLinkMatch![1]!) }).toString(),
    });
    expect(confirmRes.status).toBe(200);

    // 2. Single opt-in authenticated app signup -> welcome email sends immediately outside send_window
    const rawAppKey = "bydel_sk_test_sched_app_single_opt_in";
    await ctx.scopeA.createApiKey({
      id: "k-sched-app",
      label: "App Welcome Key",
      keyPrefix: rawAppKey.slice(0, 16),
      keyHash: await hashApiKey(rawAppKey),
      categories: [],
      permissions: ["subscribers"],
    });
    const appSubRes = await ctx.fetchA(
      "/v1/subscribe",
      jsonPost(
        { email: "welcome-imm@example.com", name: "AppUser", source: "app" },
        { "cf-connecting-ip": "198.51.100.78", authorization: `Bearer ${rawAppKey}` },
      ),
    );
    expect(appSubRes.status).toBe(200);
    expect(await appSubRes.json()).toEqual({ ok: true, next: "done" });
    outbox = await ctx.scopeA.listOutbox(20);
    expect(outbox.some((m) => m.to_address === "welcome-imm@example.com" && m.purpose === "welcome")).toBe(true);

    // 3. Transactional POST /{p}/v1/send sends immediately
    await createValidatedCategory(env, pid, {
      id: "receipts",
      type: "transactional",
      label: "Receipts",
      description: "Order receipts",
      priority: "immediate",
    });
    const tplRes = await upsertValidatedTemplate(env, pid, {
      categoryId: "receipts",
      subject: "Receipt #{{vars.order}}",
      preheader: "Paid",
      bodyMd: "Paid order {{vars.order}}.",
    });
    expect(tplRes.ok).toBe(true);
    const keyRes = await createProjectApiKey(env, pid, {
      label: "Billing",
      categories: ["receipts"],
    });
    expect(keyRes.ok).toBe(true);
    if (!keyRes.ok) return;
    const txRes = await ctx.fetchA("/v1/send", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyRes.key}` },
      body: JSON.stringify({
        category: "receipts",
        to: "buyer@example.com",
        vars: { order: "42" },
      }),
    });
    expect(txRes.status).toBe(200);
    outbox = await ctx.scopeA.listOutbox(20);
    expect(outbox.some((m) => m.to_address === "buyer@example.com" && m.purpose === "receipts")).toBe(true);

    // 4. Campaign test send delivers immediately even while window is closed
    const testRes = await ctx.adminFetch(
      `/api/admin/projects/${pid}/campaigns/${ctx.fixture.sharedCampaignId}/test`,
      jsonPost({ to: "tester@example.com" }),
    );
    expect(testRes.status).toBe(200);
    outbox = await ctx.scopeA.listOutbox(20);
    expect(outbox.some((m) => m.to_address === "tester@example.com" && m.purpose === "test")).toBe(true);
  });

  it("serves Admin UI scripts under strict ADMIN_CSP with send-window and schedule fields and no inline style/script", async () => {
    const [cfgRes, mailRes] = await Promise.all([
      SELF.fetch("https://example.com/admin/screens-config.js"),
      SELF.fetch("https://example.com/admin/screens-mail.js"),
    ]);
    expect(cfgRes.status).toBe(200);
    expect(mailRes.status).toBe(200);

    for (const res of [cfgRes, mailRes]) {
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("style-src 'self'");
      expect(csp).not.toContain("'unsafe-inline'");
    }

    const cfgText = await cfgRes.text();
    const mailText = await mailRes.text();
    for (const id of ["ps-win-enabled", "ps-win-tz", "ps-win-start", "ps-win-end"]) {
      expect(cfgText).toContain(id);
    }
    expect(mailText).toContain("c-scheduled-at");
    expect(mailText).toContain("Save schedule");
    expect(cfgText).not.toMatch(/<script|style\s*=/i);
    expect(mailText).not.toMatch(/<script|style\s*=/i);
  });

  // T20
  it("T20: Problems lists campaigns open over a week with no mail handed over in 7 days, ignores recent handoffs and future schedules", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const pid = ctx.fixture.projectA;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const eightDaysAgo = new Date(nowMs - 8 * 86_400_000).toISOString();
    const yesterday = new Date(nowMs - 86_400_000).toISOString();
    const nextWeek = new Date(nowMs + 7 * 86_400_000).toISOString();

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, queued_at, created_at, updated_at)
         VALUES (?, 'stalled-8d', 'updates', 'Stalled', '', 'Hi', 'all', 'sending', 1, ?, ?, ?)`,
      ).bind(pid, eightDaysAgo, eightDaysAgo, nowIso),
      env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, queued_at, created_at, updated_at)
         VALUES (?, 'active-8d', 'updates', 'Active', '', 'Hi', 'all', 'sending', 1, ?, ?, ?)`,
      ).bind(pid, eightDaysAgo, eightDaysAgo, nowIso),
      env.DB.prepare(
        `INSERT INTO messages (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
           idempotency_key, status, attempts, to_address, to_domain, subject, handed_at, created_at, updated_at)
         VALUES ('m-active-yest', ?, 'updates', 'active-8d', NULL, 'news', 'outbox-default', 'k-active-yest', 'handed', 1, 'ok@example.com', 'example.com', 'Active', ?, ?, ?)`,
      ).bind(pid, yesterday, yesterday, yesterday),
      // First tried eight days ago, went out yesterday.
      env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, queued_at, created_at, updated_at)
         VALUES (?, 'late-8d', 'updates', 'Late', '', 'Hi', 'all', 'sending', 2, ?, ?, ?)`,
      ).bind(pid, eightDaysAgo, eightDaysAgo, nowIso),
      env.DB.prepare(
        `INSERT INTO messages (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
           idempotency_key, status, attempts, to_address, to_domain, subject, handed_at, created_at, updated_at)
         VALUES ('m-late-yest', ?, 'updates', 'late-8d', NULL, 'news', 'outbox-default', 'k-late-yest', 'handed', 300, 'late@example.com', 'example.com', 'Late', ?, ?, ?)`,
      ).bind(pid, yesterday, eightDaysAgo, yesterday),
      env.DB.prepare(
        `INSERT INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, queued_at, scheduled_at, created_at, updated_at)
         VALUES (?, 'future-sched', 'updates', 'Future', '', 'Hi', 'all', 'queued', 1, ?, ?, ?, ?)`,
      ).bind(pid, eightDaysAgo, nextWeek, eightDaysAgo, nowIso),
    ]);

    const probs = await getDashboardProblems(env, { projectId: pid, nowIso });
    const ids = probs.stalled_campaigns.map((s) => s.campaign_id);
    expect(ids).toContain("stalled-8d");
    expect(ids).not.toContain("active-8d");
    expect(ids).not.toContain("late-8d");
    expect(ids).not.toContain("future-sched");
    const stalled = probs.stalled_campaigns.find((s) => s.campaign_id === "stalled-8d");
    expect(stalled).toMatchObject({ open_since: eightDaysAgo, subject: "Stalled" });
    const project = await env.DB.prepare("SELECT name FROM projects WHERE id = ?").bind(pid).first<{ name: string }>();
    expect(stalled?.project_name).toBe(project?.name);
  });
});
