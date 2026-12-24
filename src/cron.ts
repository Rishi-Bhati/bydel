import type { Env } from "./env";
import {
  cleanupAllTurnstileUsedTokens,
  cleanupExpiredInstallSignups,
  cleanupPublicRequestHourly,
  finalizeProjectPersonErasure,
  listDueAutoUnsubscribeReconfirmCampaigns,
  listPendingCampaignsPrioritized,
  listProjectsWithExpiredPending,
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
  pollPendingStatuses,
  recoverStaleSending,
  resolveDeliveryTarget,
  sendCampaignBatch,
  type CampaignBatchOutcome,
  type PipelineOptions,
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
  env: Env,
  opts: PipelineOptions & {
    staleMs?: number;
    maxCampaigns?: number;
    maxSequenceEnrollments?: number;
    nowMs?: number;
    simulateCrashBeforeAdvance?: boolean;
  } = {},
): Promise<CronRunResult> {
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

  // 3. Campaign batches: normal before bulk, round-robin over projects (respecting scheduled_at & send windows)
  const maxCampaigns = Math.min(Math.max(opts.maxCampaigns ?? 50, 1), 200);
  const fetchLimit = Math.min(Math.max(maxCampaigns * 4, maxCampaigns), 200);
  const pending = await isolateCronStep("list pending campaigns", [] as PendingCampaignItem[], () =>
    listPendingCampaignsPrioritized(env, fetchLimit, nowIso),
  );

  const projectConfigCache = new Map<string, ProjectConfig | null>();
  const outcomes: CampaignBatchOutcome[] = [];
  const openCampaigns: PendingCampaignItem[] = [];

  for (const item of pending) {
    let cfg = projectConfigCache.get(item.project_id);
    if (cfg === undefined) {
      cfg = item.project_config ? parseProjectConfig(item.project_config) : null;
      projectConfigCache.set(item.project_id, cfg);
    }
    const sendWindow = cfg?.send_window;
    if (sendWindow?.enabled && !isInsideSendWindow(effectiveNowMs, sendWindow)) {
      outcomes.push({
        campaignId: item.id,
        projectId: item.project_id,
        connectionId: cfg?.defaults.connection_id ?? "",
        attempted: 0,
        sent: 0,
        failed: 0,
        skipped: 0,
        remaining: Math.max(0, (item.total ?? 0) - (item.sent_count ?? 0) - (item.failed_count ?? 0)),
        status: item.status ?? "queued",
        cappedByDailyLimit: false,
        deferredByWindow: true,
        nextWindowAt: nextWindowOpenIso(effectiveNowMs, sendWindow),
      });
      continue;
    }
    openCampaigns.push(item);
  }

  const scheduled = orderCampaignsRoundRobin(openCampaigns).slice(0, maxCampaigns);

  const usedPerConnection = new Map<string, number>();
  const connMaxPerMinute = new Map<string, number>();

  for (const item of scheduled) {
    try {
      const target = await resolveDeliveryTarget(env, item.project_id, item.category_id);
      const connId = target.connectionRow.id;
      const maxPerMin = target.connectionRow.max_per_minute;
      connMaxPerMinute.set(connId, maxPerMin);
      const alreadyUsed = usedPerConnection.get(connId) ?? 0;
      const remainingBudget = Math.max(0, maxPerMin - alreadyUsed);
      if (remainingBudget <= 0) continue;

      const outcome = await sendCampaignBatch(env, item.project_id, item.id, {
        ...opts,
        maxForConnection: remainingBudget,
      });
      outcomes.push(outcome);

      if (outcome.attempted > 0) {
        usedPerConnection.set(connId, alreadyUsed + outcome.attempted);
      }
    } catch (error) {
      console.error("cron: campaign batch failed", item.project_id, item.id, error);
    }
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
