import type { Env } from "./env";
import {
  cleanupAllTurnstileUsedTokens,
  cleanupExpiredInstallSignups,
  cleanupPublicRequestHourly,
  countQueries,
  finalizeProjectPersonErasure,
  listDueAutoUnsubscribeReconfirmCampaigns,
  listDueCampaigns,
  listProjectsWithExpiredPending,
  listProjectsWithOpenCampaigns,
  markCampaignVisited,
  pruneAdminSessions,
  pruneAdminTokens,
  pruneCliAuthCodes,
  pruneCliDeviceCodes,
  pruneLoginAttempts,
  runDashboardRetention,
  scope,
  type PendingCampaignItem,
  type Priority,
} from "./data";
import { TOKEN_REUSE_TTL_SEC } from "./turnstile";
import {
  BUSY_WAIT_MS,
  pollPendingStatuses,
  recoverStaleSending,
  resolveDeliveryTarget,
  sendCampaignBatch,
  type CampaignBatchOutcome,
  type PipelineOptions,
  UnreadableConnectionError,
} from "./delivery";
import { sweepAttackMode } from "./attack-mode";
import { sendDailySecurityDigest, type DailyDigestResult } from "./security-monitoring";
import { parseProjectConfig, type ProjectConfig } from "./config";
import { isInsideSendWindow, nextWindowOpenIso } from "./send-window";
import { SIGNUP_PENDING_MS } from "./install-signups";
import { runSequencesCron, type SequencesCronResult } from "./sequences";

/**
 * Interleave campaigns round-robin by project within each priority tier (`immediate` -> `normal` -> `bulk`).
 * Ensures no single project starves another and `normal` always runs before `bulk` (design section 9.5).
 */
export function orderCampaignsRoundRobin(items: PendingCampaignItem[]): PendingCampaignItem[] {
  const tiers: Priority[] = ["immediate", "normal", "bulk"];
  const ordered: PendingCampaignItem[] = [];

  for (const tier of tiers) {
    const tierItems = items.filter((i) => i.priority === tier);
    if (!tierItems.length) continue;

    const byProject = new Map<string, PendingCampaignItem[]>();
    const projectOrder: string[] = [];
    for (const item of tierItems) {
      let queue = byProject.get(item.project_id);
      if (!queue) {
        queue = [];
        byProject.set(item.project_id, queue);
        projectOrder.push(item.project_id);
      }
      queue.push(item);
    }

    let remaining = tierItems.length;
    while (remaining > 0) {
      for (const pid of projectOrder) {
        const queue = byProject.get(pid);
        if (queue && queue.length > 0) {
          ordered.push(queue.shift()!);
          remaining -= 1;
        }
      }
    }
  }

  return ordered;
}

/** Stop starting new campaign visits above this many D1 queries so later cron steps still have room. */
const MAX_QUERIES_BEFORE_CAMPAIGN = 600;
/**
 * How many campaigns a run visits under one cap whose last places are kept for repeats. The others would get nothing
 * either; those who have repeats of their own are always visited. More than one, so that all of them have their turn.
 */
const MAX_HELD_VISITS = 3;
/** How many waiting campaigns get an early slot each run so uncertain retries cannot expire unseen. */
const WAITING_FIRST = 8;
/** How many fresh campaigns unvisited for over 30 minutes jump ahead so bulk tiers cannot starve forever. */
const OLDEST_FIRST = 4;
/** A visit taking this long with nothing sent blocks other campaigns of the same due kind on that connection for this run. */
const SLOW_VISIT_MS = 60_000;
/** The same for a visit that ends in an error, for example when the service does not say how long its queue is. */
const SLOW_ERROR_MS = 10_000;
/** Age after which an unvisited fresh campaign qualifies for an `OLDEST_FIRST` slot. */
const OLDEST_AFTER_MS = 30 * 60_000;

/**
 * The order of visits for one cron run: waiting campaigns, longest unvisited first (`early`), then fresh ones unvisited
 * for over 30 min, then all fresh round-robin by priority and project (oldest `queued_at` first), then the other waiting
 * ones. `places` says how many early and oldest ones still get a turn; the caller counts down. A campaign it passes over
 * at no cost leaves the place to the next one and comes again later in the order.
 */
export function* planCampaignVisits(
  due: PendingCampaignItem[],
  nowIso: string,
  places: { early: number; oldest: number },
): Generator<{ item: PendingCampaignItem; turn: "early" | "oldest" | null }> {
  const byVisitOrder = (a: PendingCampaignItem, b: PendingCampaignItem) =>
    (a.updated_at ?? "").localeCompare(b.updated_at ?? "") ||
    (a.queued_at ?? "").localeCompare(b.queued_at ?? "") ||
    a.id.localeCompare(b.id);
  const waiting = due.filter((item) => item.due === "waiting").sort(byVisitOrder);
  const byPriority = orderCampaignsRoundRobin(
    due
      .filter((item) => item.due === "fresh")
      .sort((a, b) => (a.queued_at ?? "").localeCompare(b.queued_at ?? "") || a.id.localeCompare(b.id)),
  );
  const since = new Date(Date.parse(nowIso) - OLDEST_AFTER_MS).toISOString();
  const oldest = byPriority.filter((item) => (item.updated_at ?? "") < since).sort(byVisitOrder);
  const planned = new Set<PendingCampaignItem>();
  for (const [turn, items] of [["early", waiting], ["oldest", oldest]] as const) {
    for (const item of items) {
      const left = places[turn];
      if (left <= 0) break;
      yield { item, turn };
      if (places[turn] < left) planned.add(item);
    }
  }
  for (const item of [...byPriority, ...waiting]) if (!planned.has(item)) yield { item, turn: null };
}

export interface CronRunResult {
  recoveredUnknown: number;
  deletedPending: number;
  outcomes: CampaignBatchOutcome[];
  sequences: SequencesCronResult;
  polled: number;
  pollUpdated: number;
  attackModeChecked: number;
  attackModeCleared: number;
  reconfirmFinalized: number;
  reconfirmUnsubscribed: number;
  retentionMessagesDeleted: number;
  retentionEventsDeleted: number;
  retentionOutboxDeleted: number;
  securityDigest: DailyDigestResult;
}

/**
 * Cron worker tick:
 * 1. Recover stale `sending` messages to `unknown` (7.6 guard).
 * 2. Delete pending subscribers unconfirmed after 7 days (17.2).
 * 3. Advance queued/sending campaigns round-robin across projects, `normal` before `bulk`,
 *    respecting each connection's `max_per_minute`, `queue_high_water`, and daily caps.
 * 4. Advance due sequence enrollments in bounded batches, sharing per-connection rate budgets (19.3).
 * 5. Poll `status()` for recent `handed` messages on adapters with statusLookup and no webhooks (7.7).
 */
async function isolateCronStep<T>(label: string, fallback: T, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    console.error(`cron: ${label} failed`, error);
    return fallback;
  }
}

const EMPTY_SEQUENCES_RESULT: SequencesCronResult = {
  processed: 0,
  sent: 0,
  idempotentHits: 0,
  skipped: 0,
  exited: 0,
  finished: 0,
  deferredByPacing: 0,
  deferredByWindow: 0,
  deferredByLimit: 0,
  errors: 0,
};

export async function runCron(
  realEnv: Env,
  givenOpts: PipelineOptions & {
    staleMs?: number;
    maxCampaigns?: number;
    maxSequenceEnrollments?: number;
    nowMs?: number;
    simulateCrashBeforeAdvance?: boolean;
  } = {},
): Promise<CronRunResult> {
  const { env, used } = countQueries(realEnv);
  const run = { queries: used, callsUsedUp: false };
  const opts = { ...givenOpts, run };
  // 1. Stale sending recovery (7.6)
  const { recovered } = await isolateCronStep("stale sending recovery", { recovered: [] as unknown[] }, () =>
    recoverStaleSending(env, { staleMs: opts.staleMs, nowMs: opts.nowMs }),
  );

  // 2. Pending subscriber clean-up after 7 days without confirmation (17.2)
  const effectiveNowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(effectiveNowMs).toISOString();
  let deletedPending = 0;
  const projectsWithExpired = await isolateCronStep("list expired pending projects", [] as string[], () =>
    listProjectsWithExpiredPending(env, nowIso),
  );
  for (const projectId of projectsWithExpired) {
    try {
      // Erase everything the project stored about each expired signup, then its suppression row
      // (security audit 4, F1).
      const erased = await scope(env, projectId).cleanupExpiredPending(nowIso);
      await finalizeProjectPersonErasure(env, projectId, erased);
      deletedPending += erased.length;
    } catch (error) {
      console.error("cron: expired pending cleanup failed", projectId, error);
    }
  }

  await isolateCronStep("expired install sign-ups", undefined, () =>
    cleanupExpiredInstallSignups(env, new Date(effectiveNowMs - SIGNUP_PENDING_MS).toISOString()),
  );

  // 3. Campaign batches: skip projects with closed send windows, visit only due campaigns in planned order.
  const maxCampaigns = Math.min(Math.max(opts.maxCampaigns ?? 50, 1), 200);
  const outcomes: CampaignBatchOutcome[] = [];
  const projects = await isolateCronStep("list projects with campaigns", [], () => listProjectsWithOpenCampaigns(env));
  const closed = new Map<string, ProjectConfig>();
  for (const project of projects) {
    const cfg = parseProjectConfig(project.config);
    if (cfg.send_window?.enabled && !isInsideSendWindow(effectiveNowMs, cfg.send_window)) closed.set(project.id, cfg);
  }
  const busySince = new Date(effectiveNowMs - BUSY_WAIT_MS).toISOString();
  const list = (onlyClosed: boolean) =>
    isolateCronStep("list pending campaigns", [] as PendingCampaignItem[], () =>
      listDueCampaigns(env, { nowIso, busySince, closedProjects: [...closed.keys()], onlyClosed, limit: onlyClosed ? 50 : 500 }),
    );
  for (const item of closed.size ? await list(true) : []) {
    const cfg = closed.get(item.project_id)!;
    outcomes.push({
      campaignId: item.id,
      projectId: item.project_id,
      connectionId: cfg.defaults.connection_id ?? "",
      attempted: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
      remaining: Math.max(0, (item.total ?? 0) - (item.sent_count ?? 0) - (item.failed_count ?? 0)),
      status: item.status ?? "queued",
      cappedByDailyLimit: false,
      deferredByWindow: true,
      nextWindowAt: nextWindowOpenIso(effectiveNowMs, cfg.send_window!),
    });
  }
  const due = projects.length > closed.size ? await list(false) : [];
  const usedPerConnection = new Map<string, number>();
  const targets = new Map<string, { id: string; pace: number }>();
  const hasFresh = due.some((item) => item.due === "fresh");
  const blocked = new Set<string>();
  // Newsletters whose places are kept for repeats, by the cap they share: how many this run visited, and who has repeats.
  const held = new Map<string, { visits: number; owners: Set<string> }>();
  const places = { early: WAITING_FIRST, oldest: OLDEST_FIRST };
  // Passed over after a look-up. They had their turn; without a mark they would keep the first places run after run.
  const passed = new Map<string, string[]>();
  let visits = 0;

  for (const { item, turn } of planCampaignVisits(due, nowIso, places)) {
    if (visits >= maxCampaigns || run.callsUsedUp || run.queries() > MAX_QUERIES_BEFORE_CAMPAIGN) break;
    const key = `${item.project_id}/${item.category_id}`;
    if (blocked.has(key)) continue;
    let startedMs = 0;
    let slow = "";
    let conn = targets.get(key);
    const lookedUp = !conn;
    if (turn && lookedUp) places[turn] -= 1;
    const passOver = () => {
      if (turn && lookedUp) passed.set(item.project_id, [...(passed.get(item.project_id) ?? []), item.id]);
    };
    try {
      if (!conn) {
        const { connectionRow } = await resolveDeliveryTarget(env, item.project_id, item.category_id);
        conn = { id: connectionRow.id, pace: connectionRow.max_per_minute };
        targets.set(key, conn);
      }
      const lane = `${key}/${item.layout_id ?? ""}`;
      slow = `${conn.id}/${item.due}`;
      if ([lane, conn.id, slow].some((name) => blocked.has(name))) {
        passOver();
        continue;
      }
      const shares = `${conn.id}/${item.priority}`;
      const heldNames = { connection: shares, project: `${shares}/${item.project_id}`, category: `${shares}/${key}` };
      const isHeld = (name: string) => {
        const seen = held.get(name);
        return seen && seen.visits >= MAX_HELD_VISITS && !seen.owners.has(`${item.project_id}/${item.id}`);
      };
      if (Object.values(heldNames).some(isHeld)) {
        passOver();
        continue;
      }
      const alreadyUsed = usedPerConnection.get(conn.id) ?? 0;
      const room = (turn === "early" && hasFresh ? Math.max(1, Math.floor(conn.pace / 2)) : conn.pace) - alreadyUsed;
      if (room <= 0) continue;

      visits += 1;
      if (turn && !lookedUp) places[turn] -= 1;
      await markCampaignVisited(env, item.project_id, [item.id], nowIso);
      startedMs = Date.now();
      const outcome = await sendCampaignBatch(env, item.project_id, item.id, { ...opts, maxForConnection: room });
      if (outcome.heldForRepeats) {
        const name = heldNames[outcome.heldForRepeats.by];
        held.set(name, { visits: (held.get(name)?.visits ?? 0) + 1, owners: new Set(outcome.heldForRepeats.owners) });
      } else if (outcome.refusedCode || outcome.cappedByDailyLimit) blocked.add(lane);
      if (outcome.deferredByQueueDepth) blocked.add(conn.id);
      if (!outcome.sent && Date.now() - startedMs > SLOW_VISIT_MS) blocked.add(slow);
      outcomes.push(outcome);
      if (outcome.attempted > 0) usedPerConnection.set(conn.id, alreadyUsed + outcome.attempted);
    } catch (error) {
      console.error("cron: campaign batch failed", item.project_id, item.id, error);
      if (error instanceof UnreadableConnectionError) blocked.add(error.connectionId);
      if (!startedMs) {
        // The adapter of this category is gone: its campaigns must not cost a look-up each. Any other error, for example of
        // the database, may pass and is about this campaign alone. None of them may keep an early place for good.
        const gone = error instanceof Error && error.message.startsWith("unknown_adapter:");
        if (gone) blocked.add(key);
        const same = gone
          ? due.filter((other) => other.project_id === item.project_id && other.category_id === item.category_id)
          : [item];
        await markCampaignVisited(env, item.project_id, same.map((other) => other.id), nowIso).catch(() => undefined);
      } else if (Date.now() - startedMs > SLOW_ERROR_MS) {
        blocked.add(slow);
      }
    }
  }
  // Just before those visited in this run, so that they are not behind them the next time.
  const passedAt = new Date(effectiveNowMs - 1).toISOString();
  for (const [projectId, ids] of passed) {
    await isolateCronStep("mark passed over campaigns", undefined, () => markCampaignVisited(env, projectId, ids, passedAt));
  }

  // 3b. Advance due sequence enrollments in bounded batches, sharing connection per-minute budgets (19.3)
  const sequences = await isolateCronStep("sequences", { ...EMPTY_SEQUENCES_RESULT }, () =>
    runSequencesCron(env, {
      ...opts,
      maxEnrollments: opts.maxSequenceEnrollments,
      usedPerConnection,
    }),
  );

  // 4. Poll status() for adapters with statusLookup and no webhooks (7.7)
  const poll = await isolateCronStep("status poll", { polled: 0, updated: 0 }, () =>
    pollPendingStatuses(env, { fetch: opts.fetch }),
  );

  // 5. Re-evaluate active automatic attack-mode projects and prune old windows & used Turnstile tokens (17.3, S2/S3)
  const attackSweep = await isolateCronStep("attack mode sweep", { checked: 0, cleared: 0 }, () =>
    sweepAttackMode(env),
  );
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  await isolateCronStep("turnstile token cleanup", undefined, () =>
    cleanupAllTurnstileUsedTokens(env, nowSec - TOKEN_REUSE_TTL_SEC).then(() => undefined),
  );
  // S5 monitoring rollup keeps 90 days of hourly counts.
  await isolateCronStep("public request hourly cleanup", undefined, () =>
    cleanupPublicRequestHourly(env, new Date(nowSec * 1000 - 90 * 86_400_000).toISOString().slice(0, 13)).then(
      () => undefined,
    ),
  );

  // 6. Auto-finalize due re-confirm campaigns (11.5, S6)
  let reconfirmFinalized = 0;
  let reconfirmUnsubscribed = 0;
  const dueReconfirms = await isolateCronStep("list due reconfirm campaigns", [], () =>
    listDueAutoUnsubscribeReconfirmCampaigns(env, nowIso),
  );
  for (const rc of dueReconfirms) {
    try {
      const res = await scope(env, rc.project_id).finalizeReconfirmCampaign(rc.id, nowIso);
      reconfirmFinalized += 1;
      reconfirmUnsubscribed += res.unsubscribed;
    } catch (error) {
      console.error("cron: reconfirm finalize failed", rc.project_id, rc.id, error);
    }
  }

  // 7. Dashboard retention: delete old messages/events in batches, keep rollups (21.9, H17)
  const retention = await isolateCronStep(
    "dashboard retention",
    { retention_days: 0, cutoff: nowIso, messages_deleted: 0, events_deleted: 0, outbox_deleted: 0 },
    () => runDashboardRetention(env, { nowIso }),
  );

  // 8. Prune stale admin sessions, tokens, CLI auth/device codes, and login lockout buckets (S4, 22.1/22.2)
  await isolateCronStep("prune admin sessions", undefined, () =>
    pruneAdminSessions(env, nowSec - 7 * 86_400).then(() => undefined),
  );
  await isolateCronStep("prune admin tokens", undefined, () =>
    pruneAdminTokens(env, nowSec - 30 * 86_400).then(() => undefined),
  );
  await isolateCronStep("prune CLI auth codes", undefined, () =>
    pruneCliAuthCodes(env, nowSec - 3600).then(() => undefined),
  );
  await isolateCronStep("prune CLI device codes", undefined, () =>
    pruneCliDeviceCodes(env, nowSec - 3600).then(() => undefined),
  );
  await isolateCronStep("prune login attempts", undefined, () =>
    pruneLoginAttempts(env, nowSec - 86_400).then(() => undefined),
  );

  // 9. S5 daily security summary email when anomalies exist (at most once per UTC day via idempotency key)
  let securityDigest: DailyDigestResult;
  try {
    securityDigest = await sendDailySecurityDigest(env, opts);
  } catch (error) {
    console.error("cron: daily security digest failed", error);
    securityDigest = {
      sent: false,
      idempotentHit: false,
      day: nowIso.slice(0, 10),
      projectsAffected: 0,
      anomalyCount: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  return {
    retentionMessagesDeleted: retention.messages_deleted,
    retentionEventsDeleted: retention.events_deleted,
    retentionOutboxDeleted: retention.outbox_deleted,
    recoveredUnknown: recovered.length,
    deletedPending,
    outcomes,
    sequences,
    polled: poll.polled,
    pollUpdated: poll.updated,
    attackModeChecked: attackSweep.checked,
    attackModeCleared: attackSweep.cleared,
    reconfirmFinalized,
    reconfirmUnsubscribed,
    securityDigest,
  };
}
