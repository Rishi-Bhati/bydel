import { beforeEach, describe, expect, it } from "vitest";
import { firstRunCode } from "./helpers";
import { SELF, env } from "cloudflare:test";
import { DEFAULT_PROJECT_CONFIG } from "../src/config";
import {
  addSuppression,
  createProject,
  getInstance,
  getMessageByIdempotencyKey,
  scope,
  sequenceScope,
  updateProject,
} from "../src/data";
import { seedProjectCategories } from "../src/email-config";
import {
  buildSequenceIdempotencyKey,
  copyPresetToProject,
  createValidatedSequence,
  deleteSequence,
  manualEnrollSubscribers,
  onSubscriberChannelChanged,
  onSubscriberConfirmed,
  onSubscriberPlatformSeen,
  onSubscriberTopicsChanged,
  onSubscriberUnsubscribed,
  pauseSequence,
  resumeSequence,
  runSequencesCron,
} from "../src/sequences";
import { runCron } from "../src/cron";
import { linkToken } from "../src/tokens";
import { setupTestDb } from "./helpers";

const TEST_PASSWORD = "sequences-test-admin-pw-2026";
const ADMIN_COOKIE_RE = /bydel_admin=([^;]+)/;

async function signInAdmin(): Promise<(path: string, init?: RequestInit) => Promise<Response>> {
  let cookie = "";
  const login = async (pw: string) => {
    const res = await SELF.fetch("https://example.com/api/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: pw }),
    });
    const m = ADMIN_COOKIE_RE.exec(res.headers.get("set-cookie") ?? "");
    if (res.ok && m) cookie = `bydel_admin=${m[1]}`;
    return res.ok;
  };
  if (!(await login(TEST_PASSWORD))) {
    const okDefault = await login(await firstRunCode());
    expect(okDefault).toBe(true);
    const ch = await SELF.fetch("https://example.com/api/admin/password", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, "x-bydel-admin": "1" },
      body: JSON.stringify({ current_password: await firstRunCode(), new_password: TEST_PASSWORD }),
    });
    expect(ch.status).toBe(200);
    const m = ADMIN_COOKIE_RE.exec(ch.headers.get("set-cookie") ?? "");
    if (m) cookie = `bydel_admin=${m[1]}`;
  }
  return (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    headers.set("x-bydel-admin", "1");
    return SELF.fetch(`https://example.com${path}`, { ...init, headers });
  };
}

async function seedCleanProject(
  projectId: string,
  configOverrides: Partial<typeof DEFAULT_PROJECT_CONFIG> = {},
): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM messages WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM send_counts"),
    env.DB.prepare("DELETE FROM suppressions"),
    env.DB.prepare("DELETE FROM sequence_pacing WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM sequence_step_stats WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM sequence_enrollments WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM sequence_steps WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM sequences WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM subscriber_topics WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM subscriber_platforms WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM subscriber_installs WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM install_signups WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM install_events WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM public_request_log WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM public_request_hourly WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM config_history WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM mail_outbox WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM subscribers WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM categories WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM layouts WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM senders WHERE project_id = ?").bind(projectId),
    env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(projectId),
  ]);

  const config = {
    ...structuredClone(DEFAULT_PROJECT_CONFIG),
    ...configOverrides,
    defaults: {
      sender_id: "default",
      layout_id: "default",
      connection_id: null,
    },
  };
  await createProject(env, { id: projectId, name: `Project ${projectId}`, status: "active", config: JSON.stringify(config) });
  const db = scope(env, projectId);
  await db.createSender({
    id: "default",
    label: "Default Sender",
    fromName: "Bydel Test",
    fromAddress: "news@example.com",
    replyTo: "reply@example.com",
  });
  await db.recordSenderCheck("default", "ok", "checked in test", "2026-12-10T10:00:00.000Z");
  await db.createLayout({
    id: "default",
    name: "Default",
    html: "{{content}}<p>{{footer_address}}</p><a href=\"{{unsubscribe_url}}\">Unsubscribe</a>",
    text: "{{content}}\n{{footer_address}}\n{{unsubscribe_url}}",
  });
  await seedProjectCategories(env, projectId, "default", "default");
}

async function seedSubscriber(
  projectId: string,
  opts: {
    id: string;
    email: string;
    name?: string;
    status?: "pending" | "subscribed" | "unsubscribed";
    channel?: string;
    consentMethod?: "double_opt_in" | "single_opt_in";
  },
): Promise<void> {
  const at = "2026-12-10T10:00:00.000Z";
  await scope(env, projectId).createSubscriber({
    id: opts.id,
    email: opts.email,
    name: opts.name ?? "Tester",
    status: opts.status ?? "subscribed",
    channel: opts.channel ?? "stable",
    signupBuildChannel: "website",
    source: "website",
    signupVersion: null,
    confirmHash: null,
    confirmExpiresAt: null,
    confirmedAt: (opts.status ?? "subscribed") === "subscribed" ? at : null,
    consentMethod: opts.consentMethod ?? "double_opt_in",
    consentSource: "website",
    consentAt: at,
    at,
  });
}

describe("Q1 & Q3: Sequences engine and presets", () => {
  const PID = "seq-proj";

  beforeEach(async () => {
    await setupTestDb();
    await seedCleanProject(PID);
  });

  it("enrolls once per trigger (confirmed, channel_changed, topic_on, platform_seen, manual) and respects allow_reentry", async () => {
    const at = new Date(Date.now()).toISOString(); // real clock: some writes use the wall clock, so a fixed date breaks once it has passed
    const step = {
      delay_minutes: 0,
      category_id: "updates",
      subject: "Hello from sequence",
      body_md: "Step 1 body.",
    };

    const sConfirmed = await createValidatedSequence(env, PID, {
      id: "on-confirm",
      name: "On Confirm",
      trigger: "confirmed",
      status: "active",
      steps: [step],
    });
    expect(sConfirmed.ok).toBe(true);

    const sChannel = await createValidatedSequence(env, PID, {
      id: "on-beta",
      name: "On Beta",
      trigger: "channel_changed",
      trigger_filter: { channel: "beta" },
      status: "active",
      steps: [step],
    });
    expect(sChannel.ok).toBe(true);

    const sTopic = await createValidatedSequence(env, PID, {
      id: "on-promo",
      name: "On Promo",
      trigger: "topic_on",
      trigger_filter: { topic: "promotions" },
      status: "active",
      steps: [step],
    });
    expect(sTopic.ok).toBe(true);

    const sPlatform = await createValidatedSequence(env, PID, {
      id: "on-android",
      name: "On Android",
      trigger: "platform_seen",
      trigger_filter: { platform: "android" },
      status: "active",
      steps: [step],
    });
    expect(sPlatform.ok).toBe(true);

    const sManual = await createValidatedSequence(env, PID, {
      id: "on-manual",
      name: "On Manual",
      trigger: "manual",
      allow_reentry: true,
      status: "active",
      steps: [step],
    });
    expect(sManual.ok).toBe(true);

    await seedSubscriber(PID, { id: "sub-1", email: "alice@example.com", channel: "stable" });

    // 1. confirmed enrolls once; repeated call does NOT duplicate
    expect(await onSubscriberConfirmed(env, PID, "sub-1", at)).toBe(1);
    expect(await onSubscriberConfirmed(env, PID, "sub-1", at)).toBe(0);

    // 2. channel_changed: non-matching channel does not enroll; beta enrolls once
    expect((await onSubscriberChannelChanged(env, PID, "sub-1", "beta", "stable", at)).enrolled).toBe(0);
    expect((await onSubscriberChannelChanged(env, PID, "sub-1", "stable", "beta", at)).enrolled).toBe(1);
    expect((await onSubscriberChannelChanged(env, PID, "sub-1", "stable", "beta", at)).enrolled).toBe(0);

    // 3. topic_on: unrelated topic ignored; matching topic enrolls once
    expect(await onSubscriberTopicsChanged(env, PID, "sub-1", ["misc"], at)).toBe(0);
    expect(await onSubscriberTopicsChanged(env, PID, "sub-1", ["promotions"], at)).toBe(1);
    expect(await onSubscriberTopicsChanged(env, PID, "sub-1", ["promotions"], at)).toBe(0);

    // 4. platform_seen: isNewPlatform=false ignored; isNewPlatform=true enrolls once
    expect(await onSubscriberPlatformSeen(env, PID, "sub-1", "android", false, at)).toBe(0);
    expect(await onSubscriberPlatformSeen(env, PID, "sub-1", "linux", true, at)).toBe(0);
    expect(await onSubscriberPlatformSeen(env, PID, "sub-1", "android", true, at)).toBe(1);
    expect(await onSubscriberPlatformSeen(env, PID, "sub-1", "android", true, at)).toBe(0);

    // 5. manual enroll + re-entry test (allow_reentry=true vs false)
    const m1 = await manualEnrollSubscribers(env, PID, "on-manual", { subscriberIds: ["sub-1"] }, at);
    expect(m1.ok && m1.enrolled).toBe(1);

    // Disable pacing so all 5 sequences finish on the same tick
    const projDb = scope(env, PID);
    const cfg = { ...structuredClone(DEFAULT_PROJECT_CONFIG), sequences: { daily_cap_per_subscriber: 0 } };
    await updateProject(env, PID, { config: JSON.stringify(cfg) });

    const cronRes = await runSequencesCron(env, { nowMs: Date.parse(at) + 1000 });
    expect(cronRes.sent).toBe(5);
    expect(cronRes.finished).toBe(5);

    // on-confirm has allow_reentry=false -> cannot re-enter after finishing
    expect(await onSubscriberConfirmed(env, PID, "sub-1", at)).toBe(0);

    // on-manual has allow_reentry=true -> CAN re-enter with run_number=2 and send again
    const m2 = await manualEnrollSubscribers(env, PID, "on-manual", { subscriberIds: ["sub-1"] }, at);
    expect(m2.ok && m2.enrolled).toBe(1);
    const enr = await sequenceScope(env, PID).getEnrollment("on-manual", "sub-1");
    expect(enr?.run_number).toBe(2);

    const cronRes2 = await runSequencesCron(env, { nowMs: Date.parse(at) + 2000 });
    expect(cronRes2.sent).toBe(1);
    expect(cronRes2.finished).toBe(1);

    const outbox = await projDb.listOutbox(20);
    expect(outbox.length).toBe(6);
  });

  it("triggers platform_seen via /v1/status only on first sighting and topic_on/channel_changed via /manage", async () => {
    await createValidatedSequence(env, PID, {
      id: "seq-plat",
      name: "Linux Welcome",
      trigger: "platform_seen",
      trigger_filter: { platform: "linux" },
      status: "active",
      steps: [{ delay_minutes: 0, category_id: "updates", subject: "Linux tip", body_md: "Hi Linux user." }],
    });
    await createValidatedSequence(env, PID, {
      id: "seq-topic",
      name: "Promo On",
      trigger: "topic_on",
      trigger_filter: { topic: "promotions" },
      status: "active",
      steps: [{ delay_minutes: 0, category_id: "promotions", subject: "Promo enabled", body_md: "Welcome to promos." }],
    });

    const pubSubId = "33333333-3333-4333-8333-333333333333";
    await seedSubscriber(PID, { id: pubSubId, email: "pub@example.com", channel: "stable" });
    const db = scope(env, PID);
    await db.linkInstall("inst-pub-1234", pubSubId, null, null, null, "2026-12-10T10:00:00.000Z");
    await db.setSubscriberOptedOutTopics(pubSubId, ["promotions"], "2026-12-10T10:00:00.000Z");

    // 1. /p/:pid/v1/status with new platform 'linux' triggers enrollment
    const st1 = await SELF.fetch(`https://example.com/p/${PID}/v1/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ install_id: "inst-pub-1234", platform: "linux", version: "1.0.0" }),
    });
    expect(st1.status).toBe(200);
    const platEnr = await sequenceScope(env, PID).getEnrollment("seq-plat", pubSubId);
    expect(platEnr?.status).toBe("active");

    // 2. /p/:pid/manage turning 'promotions' back ON triggers topic_on
    const manageTok = await linkToken(env, pubSubId, "manage", PID);
    const mRes = await SELF.fetch(`https://example.com/p/${PID}/manage`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: manageTok, name: "Pub", channel: "stable", topics: "promotions" }).toString(),
    });
    expect(mRes.status).toBe(200);
    const topicEnr = await sequenceScope(env, PID).getEnrollment("seq-topic", pubSubId);
    expect(topicEnr?.status).toBe("active");
  });

  it("evaluates step conditions, skips failing steps, and stops on unsubscribe, suppression, and exit_channels", async () => {
    const t0 = Date.now(); // real clock: some writes use the wall clock, so a fixed date breaks once it has passed
    const t0Iso = new Date(t0).toISOString();

    await createValidatedSequence(env, PID, {
      id: "cond-seq",
      name: "Conditional Sequence",
      trigger: "confirmed",
      exit_channels: ["stable"],
      status: "active",
      steps: [
        {
          delay_minutes: 0,
          category_id: "updates",
          subject: "Step 1 (needs android)",
          body_md: "Android only.",
          conditions: { platform: "android" },
        },
        {
          delay_minutes: 0,
          category_id: "updates",
          subject: "Step 2 (beta)",
          body_md: "Beta content.",
          conditions: { channel: "beta" },
        },
        {
          delay_minutes: 60,
          category_id: "updates",
          subject: "Step 3 (follow-up)",
          body_md: "Follow-up content.",
        },
      ],
    });

    await seedSubscriber(PID, { id: "sub-a", email: "a@example.com", channel: "beta" });
    await seedSubscriber(PID, { id: "sub-b", email: "b@example.com", channel: "beta" });
    await seedSubscriber(PID, { id: "sub-c", email: "c@example.com", channel: "beta" });

    await onSubscriberConfirmed(env, PID, "sub-a", t0Iso);
    await onSubscriberConfirmed(env, PID, "sub-b", t0Iso);
    await onSubscriberConfirmed(env, PID, "sub-c", t0Iso);

    // Run cron at t0: step 1 fails condition (no android platform) -> skipped, step 2 sends!
    const r1 = await runSequencesCron(env, { nowMs: t0 });
    expect(r1.skipped).toBe(3);
    expect(r1.sent).toBe(3);

    const stats = await sequenceScope(env, PID).listSequenceStepStats("cond-seq");
    expect(stats.find((s) => s.position === 1)?.skipped_count).toBe(3);
    expect(stats.find((s) => s.position === 2)?.sent_count).toBe(3);

    // Now test the 3 exits BEFORE step 3 becomes due:
    // - sub-a unsubscribes
    await scope(env, PID).unsubscribeSubscriber("sub-a", new Date(t0 + 10_000).toISOString());
    await onSubscriberUnsubscribed(env, PID, "sub-a", new Date(t0 + 10_000).toISOString());
    // - sub-b gets suppressed globally
    await addSuppression(env, "b@example.com", "bounce", PID);
    // - sub-c switches to 'stable' (excluded by exit_channels)
    await scope(env, PID).updateSubscriberPreferences("sub-c", "Tester", "stable", new Date(t0 + 10_000).toISOString());
    await onSubscriberChannelChanged(env, PID, "sub-c", "beta", "stable", new Date(t0 + 10_000).toISOString());

    const enrA = await sequenceScope(env, PID).getEnrollment("cond-seq", "sub-a");
    const enrB = await sequenceScope(env, PID).getEnrollment("cond-seq", "sub-b");
    const enrC = await sequenceScope(env, PID).getEnrollment("cond-seq", "sub-c");
    expect(enrA?.status).toBe("exited");
    expect(enrA?.end_reason).toBe("unsubscribed");
    expect(enrB?.status).toBe("exited");
    expect(enrB?.end_reason).toBe("suppressed");
    expect(enrC?.status).toBe("exited");
    expect(enrC?.end_reason).toBe("channel_changed");

    // Unsubscribe after step 2 is tracked in per-step stats
    const statsAfter = await sequenceScope(env, PID).listSequenceStepStats("cond-seq");
    expect(statsAfter.find((s) => s.position === 2)?.unsubscribed_count).toBe(1);

    // Advance 2 hours: NO step 3 emails are sent!
    const r2 = await runSequencesCron(env, { nowMs: t0 + 2 * 3600_000 });
    expect(r2.sent).toBe(0);
    expect(r2.processed).toBe(0);
  });

  it("enforces per-person daily pacing cap and moves deferred steps to the next UTC day", async () => {
    // Anchor to today (UTC) at 10:00 on the real clock so same-day / next-day
    // offsets below stay meaningful whenever the suite runs.
    const dayStartMs = Math.floor(Date.now() / 86_400_000) * 86_400_000;
    const day1Ms = dayStartMs + 10 * 3_600_000;
    const day1Iso = new Date(day1Ms).toISOString();

    await createValidatedSequence(env, PID, {
      id: "seq-one",
      name: "Sequence One",
      trigger: "confirmed",
      status: "active",
      steps: [{ delay_minutes: 0, category_id: "updates", subject: "Seq 1", body_md: "From seq 1" }],
    });
    await createValidatedSequence(env, PID, {
      id: "seq-two",
      name: "Sequence Two",
      trigger: "confirmed",
      status: "active",
      steps: [{ delay_minutes: 0, category_id: "updates", subject: "Seq 2", body_md: "From seq 2" }],
    });

    await seedSubscriber(PID, { id: "sub-pace", email: "pace@example.com" });
    expect(await onSubscriberConfirmed(env, PID, "sub-pace", day1Iso)).toBe(2);

    // Default daily cap is 1 per person per day per project
    const rDay1 = await runSequencesCron(env, { nowMs: day1Ms });
    expect(rDay1.sent).toBe(1);
    expect(rDay1.deferredByPacing).toBe(1);

    // Same day later (23:00Z): still capped, nothing sent
    const rSameDayLate = await runSequencesCron(env, { nowMs: dayStartMs + 23 * 3_600_000 });
    expect(rSameDayLate.sent).toBe(0);

    // Next UTC day (00:00:00Z): second sequence sends!
    const rDay2 = await runSequencesCron(env, { nowMs: dayStartMs + 86_400_000 });
    expect(rDay2.sent).toBe(1);
    expect(rDay2.finished).toBe(1);

    const outbox = await scope(env, PID).listOutbox(10);
    expect(outbox.length).toBe(2);
  });

  it("handles pause, resume (recomputing due times from pause length), and delete (finish vs stop)", async () => {
    const t0 = Date.now(); // real clock: some writes use the wall clock, so a fixed date breaks once it has passed
    await createValidatedSequence(env, PID, {
      id: "seq-pause",
      name: "Pause Test",
      trigger: "confirmed",
      status: "active",
      steps: [
        { delay_minutes: 60, category_id: "updates", subject: "Step 1", body_md: "Wait 1h" },
        { delay_minutes: 60, category_id: "updates", subject: "Step 2", body_md: "Wait another 1h" },
      ],
    });
    await seedSubscriber(PID, { id: "sub-p", email: "pause@example.com" });
    await onSubscriberConfirmed(env, PID, "sub-p", new Date(t0).toISOString());

    // Pause at t0 + 30m (originally due at t0 + 60m)
    const pRes = await pauseSequence(env, PID, "seq-pause", new Date(t0 + 30 * 60_000).toISOString());
    expect(pRes.ok && pRes.pausedEnrollments).toBe(1);

    // At t0 + 90m (still paused): nothing sent
    const rWhilePaused = await runSequencesCron(env, { nowMs: t0 + 90 * 60_000 });
    expect(rWhilePaused.sent).toBe(0);

    // Resume at t0 + 150m (paused for 120m -> new due time is t0 + 60m + 120m = t0 + 180m)
    const resRes = await resumeSequence(env, PID, "seq-pause", new Date(t0 + 150 * 60_000).toISOString());
    expect(resRes.ok && resRes.resumedEnrollments).toBe(1);
    const enrAfterResume = await sequenceScope(env, PID).getEnrollment("seq-pause", "sub-p");
    expect(enrAfterResume?.next_due_at).toBe(new Date(t0 + 180 * 60_000).toISOString());

    // At t0 + 170m: not due yet
    expect((await runSequencesCron(env, { nowMs: t0 + 170 * 60_000 })).sent).toBe(0);
    // At t0 + 180m: step 1 sends!
    expect((await runSequencesCron(env, { nowMs: t0 + 180 * 60_000 })).sent).toBe(1);

    // Delete with mode="finish": existing enrollment finishes step 2, but new subscriber cannot enroll
    const delFinish = await deleteSequence(env, PID, "seq-pause", "finish", new Date(t0 + 181 * 60_000).toISOString());
    expect(delFinish.ok && delFinish.sequence.status).toBe("archived");

    await seedSubscriber(PID, { id: "sub-p2", email: "pause2@example.com" });
    expect(await onSubscriberConfirmed(env, PID, "sub-p2", new Date(t0 + 182 * 60_000).toISOString())).toBe(0);

    // Two days on (always a later UTC day than step 1) so daily pacing doesn't defer step 2: sub-p finishes step 2!
    const rFinish = await runSequencesCron(env, { nowMs: t0 + 48 * 3600_000 });
    expect(rFinish.sent).toBe(1);
    expect(rFinish.finished).toBe(1);

    // Now test delete with mode="stop"
    await createValidatedSequence(env, PID, {
      id: "seq-stop",
      name: "Stop Test",
      trigger: "confirmed",
      status: "active",
      steps: [{ delay_minutes: 0, category_id: "updates", subject: "Never sent", body_md: "Body" }],
    });
    await onSubscriberConfirmed(env, PID, "sub-p2", new Date(t0).toISOString());
    const delStop = await deleteSequence(env, PID, "seq-stop", "stop", new Date(t0 + 1000).toISOString());
    expect(delStop.ok && delStop.stoppedEnrollments).toBe(1);
    const stoppedEnr = await sequenceScope(env, PID).getEnrollment("seq-stop", "sub-p2");
    expect(stoppedEnr?.status).toBe("exited");
    expect(stoppedEnr?.end_reason).toBe("sequence_deleted");
    expect((await runSequencesCron(env, { nowMs: t0 + 5000 })).sent).toBe(0);
  });

  it("crash/retry: never sends twice on crash after adapter.send() or crash before enrollment advance", async () => {
    const t0 = Date.now(); // real clock: some writes use the wall clock, so a fixed date breaks once it has passed
    await createValidatedSequence(env, PID, {
      id: "seq-crash",
      name: "Crash Test",
      trigger: "confirmed",
      status: "active",
      steps: [{ delay_minutes: 0, category_id: "updates", subject: "Crash Safe", body_md: "Only once." }],
    });

    // Case 1: Crash AFTER sendImmediateMessage succeeds, BEFORE enrollment row advances
    await seedSubscriber(PID, { id: "sub-c1", email: "c1@example.com" });
    await onSubscriberConfirmed(env, PID, "sub-c1", new Date(t0).toISOString());

    await expect(
      runSequencesCron(env, { nowMs: t0, simulateCrashBeforeAdvance: true }),
    ).rejects.toThrow("simulated_crash_before_advance");

    // Verify 1 outbox email was written and enrollment is still at current_step=0
    expect((await scope(env, PID).listOutbox(10)).length).toBe(1);
    expect((await sequenceScope(env, PID).getEnrollment("seq-crash", "sub-c1"))?.current_step).toBe(0);

    // Verify exact idempotency key format (19.3)
    const inst = await getInstance(env);
    const expectedKey = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-crash", 1, "sub-c1");
    expect(expectedKey).toBe(`bydel:${inst?.id ?? "local"}:${PID}:seq:seq-crash:1:sub-c1`);
    const msgRow = await getMessageByIdempotencyKey(env, expectedKey);
    expect(msgRow?.status).toBe("outbox");

    // Retry cron: hits idempotency key, sends NOTHING twice, finishes enrollment!
    const retry1 = await runSequencesCron(env, { nowMs: t0 + 60_000 });
    expect(retry1.sent).toBe(0);
    expect(retry1.idempotentHits).toBe(1);
    expect(retry1.finished).toBe(1);
    expect((await scope(env, PID).listOutbox(10)).length).toBe(1);

    // Case 2: Crash AFTER adapter.send() and BEFORE finishMessageSend (7.6 sending -> unknown recovery)
    await seedSubscriber(PID, { id: "sub-c2", email: "c2@example.com" });
    await onSubscriberConfirmed(env, PID, "sub-c2", new Date(t0).toISOString());

    await expect(
      runSequencesCron(env, { nowMs: t0, simulateCrashAfterSend: true }),
    ).rejects.toThrow("simulated_crash_after_send");

    const key2 = buildSequenceIdempotencyKey(inst?.id ?? "local", PID, "seq-crash", 1, "sub-c2");
    expect((await getMessageByIdempotencyKey(env, key2))?.status).toBe("sending");

    // Full runCron with staleMs: 0 recovers 'sending' -> 'unknown'; since outbox supports idempotency,
    // retry completes cleanly with the same idempotency_key (1 outbox entry for sub-c2, never 2).
    const fullCron = await runCron(env, { staleMs: 0, nowMs: Date.now() + 10 * 60_000 });
    expect(fullCron.recoveredUnknown).toBeGreaterThanOrEqual(1);
    expect((await getMessageByIdempotencyKey(env, key2))?.status).toBe("outbox");
    expect(fullCron.sequences.sent).toBe(1);
    expect((await sequenceScope(env, PID).getEnrollment("seq-crash", "sub-c2"))?.status).toBe("finished");
    const outboxAfter = await scope(env, PID).listOutbox(10);
    expect(outboxAfter.filter((m) => m.to_address === "c1@example.com").length).toBe(1);
    expect(outboxAfter.filter((m) => m.to_address === "c2@example.com").length).toBe(1);
  });

  it("bounds cron batches with maxEnrollments and interleaves projects round-robin", async () => {
    const PID2 = "seq-proj-2";
    await seedCleanProject(PID2);
    const t0 = Date.now(); // real clock: some writes use the wall clock, so a fixed date breaks once it has passed
    const t0Iso = new Date(t0).toISOString();

    for (const pid of [PID, PID2]) {
      await createValidatedSequence(env, pid, {
        id: "batch-seq",
        name: "Batch",
        trigger: "confirmed",
        status: "active",
        steps: [{ delay_minutes: 0, category_id: "updates", subject: "Bounded", body_md: "Hello." }],
      });
      for (let i = 1; i <= 5; i++) {
        await seedSubscriber(pid, { id: `sub-${i}`, email: `u${i}@example.com` });
        await onSubscriberConfirmed(env, pid, `sub-${i}`, t0Iso);
      }
    }

    // 10 total due enrollments across 2 projects; bound batch to 4 -> 2 per project
    const tick1 = await runSequencesCron(env, { nowMs: t0, maxEnrollments: 4 });
    expect(tick1.processed).toBe(4);
    expect(tick1.sent).toBe(4);
    expect((await scope(env, PID).listOutbox(20)).length).toBe(2);
    expect((await scope(env, PID2).listOutbox(20)).length).toBe(2);

    // Next tick bounded to 6 finishes the remaining 6
    const tick2 = await runSequencesCron(env, { nowMs: t0, maxEnrollments: 6 });
    expect(tick2.processed).toBe(6);
    expect(tick2.sent).toBe(6);
  });

  it("Q3 presets: a new project can copy each preset (welcome, beta_onboarding, reconfirm) and run it", async () => {
    const adminFetch = await signInAdmin();
    const listRes = await adminFetch(`/api/admin/projects/${PID}/sequences/presets`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { ok: boolean; presets: { id: string }[] };
    expect(listBody.presets.map((p) => p.id)).toEqual(["welcome", "beta_onboarding", "reconfirm"]);

    const t0 = Date.now(); // real clock: some writes use the wall clock, so a fixed date breaks once it has passed
    const t0Iso = new Date(t0).toISOString();

    // 1. Copy & run welcome preset via Admin API
    const copyWelcome = await adminFetch(`/api/admin/projects/${PID}/sequences/presets/welcome/copy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "active" }),
    });
    expect(copyWelcome.status).toBe(201);
    const welcomeJson = (await copyWelcome.json()) as { sequence: { id: string }; steps: unknown[] };
    expect(welcomeJson.steps.length).toBe(4);

    // Also test outbox test-run on welcome sequence
    const testRunRes = await adminFetch(
      `/api/admin/projects/${PID}/sequences/${welcomeJson.sequence.id}/test-run`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: "preview@example.com" }),
      },
    );
    expect(testRunRes.status).toBe(200);
    const testRunJson = (await testRunRes.json()) as { ok: boolean; sent: number };
    expect(testRunJson.sent).toBe(4);
    await scope(env, PID).clearOutbox();

    // 2. Copy beta_onboarding preset
    const copyBeta = await copyPresetToProject(env, PID, "beta_onboarding", { status: "active" });
    expect(copyBeta.ok).toBe(true);

    // 3. Copy reconfirm preset
    const copyReconfirm = await copyPresetToProject(env, PID, "reconfirm", { status: "active" });
    expect(copyReconfirm.ok).toBe(true);

    // Run all 3 presets with real subscribers
    await seedSubscriber(PID, { id: "s-wel", email: "wel@example.com", channel: "stable" });
    await onSubscriberConfirmed(env, PID, "s-wel", t0Iso);

    await seedSubscriber(PID, { id: "s-beta", email: "beta@example.com", channel: "beta" });
    await onSubscriberChannelChanged(env, PID, "s-beta", "stable", "beta", t0Iso);

    await seedSubscriber(PID, {
      id: "s-rec",
      email: "rec@example.com",
      channel: "stable",
      consentMethod: "single_opt_in",
    });
    const recEnroll = await adminFetch(`/api/admin/projects/${PID}/sequences/reconfirm/enrollments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ filter: { consent_method: "single_opt_in" } }),
    });
    expect(recEnroll.status).toBe(200);
    expect(((await recEnroll.json()) as { enrolled: number }).enrolled).toBe(1);

    const runRes = await runSequencesCron(env, { nowMs: Date.now() + 1000 });
    expect(runRes.sent).toBe(3);

    const outbox = await scope(env, PID).listOutbox(10);
    const recipients = outbox.map((o) => o.to_address).sort();
    expect(recipients).toEqual(["beta@example.com", "rec@example.com", "wel@example.com"]);
  });

  it("Q2 admin helpers: step preview, ordered test-run outbox inspection, and enrollment search filter", async () => {
    const adminFetch = await signInAdmin();
    await copyPresetToProject(env, PID, "welcome", { id: "q2-welcome", status: "active" });

    // 1. Step preview renders HTML, plain text, and resolved delivery metadata
    const prevRes = await adminFetch(`/api/admin/projects/${PID}/sequences/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        category_id: "updates",
        subject: "Day 2 tip",
        preheader: "One small shortcut",
        body_md: "Use **keyboard shortcuts** every day.",
      }),
    });
    expect(prevRes.status).toBe(200);
    const prevJson = (await prevRes.json()) as {
      ok: boolean;
      subject: string;
      preheader: string;
      html: string;
      text: string;
      resolved: { sender: { value: { from_address: string } | null }; layout: { value: { id: string } } };
    };
    expect(prevJson.subject).toBe("Day 2 tip");
    expect(prevJson.preheader).toBe("One small shortcut");
    expect(prevJson.html).toContain("Hi Alex,");
    expect(prevJson.html).toContain("<strong>keyboard shortcuts</strong>");
    expect(prevJson.text).toContain("keyboard shortcuts");
    expect(prevJson.resolved.sender.value?.from_address).toBe("news@example.com");
    expect(prevJson.resolved.layout.value.id).toBe("default");

    // Rejects unknown or non-topic/important categories
    const badCat = await adminFetch(`/api/admin/projects/${PID}/sequences/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ category_id: "confirm", subject: "Nope", body_md: "Nope" }),
    });
    expect(badCat.status).toBe(400);

    // 2. Test-run delivers all 4 steps in strict order and each outbox item is readable via /outbox/:id
    await scope(env, PID).clearOutbox();
    const trRes = await adminFetch(`/api/admin/projects/${PID}/sequences/q2-welcome/test-run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: "q2-check@example.com" }),
    });
    expect(trRes.status).toBe(200);
    const trJson = (await trRes.json()) as {
      ok: boolean;
      sent: number;
      outbox_ids: string[];
      items: { id: string; position: number; subject: string; created_at: string }[];
    };
    expect(trJson.sent).toBe(4);
    expect(trJson.outbox_ids).toHaveLength(4);
    expect(trJson.items.map((x) => x.position)).toEqual([1, 2, 3, 4]);
    expect(trJson.items.map((x) => x.subject.startsWith(`[Step ${x.position}]`))).toEqual([true, true, true, true]);
    for (let i = 1; i < trJson.items.length; i += 1) {
      expect(Date.parse(trJson.items[i]!.created_at)).toBeGreaterThan(Date.parse(trJson.items[i - 1]!.created_at));
    }

    // Verify Outbox GET endpoint reads seq-test-* items cleanly
    for (const item of trJson.items) {
      const obRes = await adminFetch(`/api/admin/projects/${PID}/outbox/${item.id}`);
      expect(obRes.status).toBe(200);
      const obJson = (await obRes.json()) as { ok: boolean; subject: string; html: string };
      expect(obJson.subject).toBe(item.subject);
      expect(obJson.html).toContain("Hi Test Subscriber,");
    }

    // 3. Enrollment search query filter
    await seedSubscriber(PID, { id: "sub-q1", email: "alpha.person@example.com", name: "Alpha Person" });
    await seedSubscriber(PID, { id: "sub-q2", email: "beta.person@example.com", name: "Beta Person" });
    await onSubscriberConfirmed(env, PID, "sub-q1", "2026-12-14T10:00:00.000Z");
    await onSubscriberConfirmed(env, PID, "sub-q2", "2026-12-14T10:00:00.000Z");

    const enrAll = await adminFetch(`/api/admin/projects/${PID}/sequences/q2-welcome/enrollments`);
    expect(((await enrAll.json()) as { total: number }).total).toBe(2);

    const enrQuery = await adminFetch(`/api/admin/projects/${PID}/sequences/q2-welcome/enrollments?query=alpha`);
    const enrQueryJson = (await enrQuery.json()) as { total: number; rows: { email: string }[] };
    expect(enrQueryJson.total).toBe(1);
    expect(enrQueryJson.rows[0]?.email).toBe("alpha.person@example.com");

    // 4. Reserved sequence IDs ('new', 'presets', 'preview') cannot collide with routes
    for (const reservedId of ["new", "presets", "preview"]) {
      const badIdRes = await adminFetch(`/api/admin/projects/${PID}/sequences`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: reservedId, name: "Reserved", trigger: "manual", steps: [] }),
      });
      expect(badIdRes.status).toBe(400);
    }

    // 5. Sequence stats include per-step enrolled/active/completed/exited counts immediately after enrollment (BUG-10)
    const detailRes = await adminFetch(`/api/admin/projects/${PID}/sequences/q2-welcome`);
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      stats: { position: number; enrolled: number; active: number; completed: number; exited: number; sent_count: number }[];
    };
    expect(detailJson.stats.length).toBeGreaterThanOrEqual(1);
    const step1 = detailJson.stats.find((s) => s.position === 1)!;
    expect(step1.enrolled).toBe(2);
    expect(step1.active).toBe(2);
    expect(step1.completed).toBe(0);
    expect(step1.exited).toBe(0);

    // Exiting one enrollment moves them from active to exited on step 1
    await adminFetch(`/api/admin/projects/${PID}/sequences/q2-welcome/enrollments/sub-q1`, { method: "DELETE" });
    const afterExit = (await (await adminFetch(`/api/admin/projects/${PID}/sequences/q2-welcome`)).json()) as {
      stats: { position: number; enrolled: number; active: number; completed: number; exited: number }[];
    };
    const step1After = afterExit.stats.find((s) => s.position === 1)!;
    expect(step1After.enrolled).toBe(2);
    expect(step1After.active).toBe(1);
    expect(step1After.exited).toBe(1);
  });
});
