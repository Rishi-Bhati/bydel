/**
 * Automatic and manual attack mode for public signups (design/17-security.md 17.3, 17.4, task S3).
 *
 * When a project's signup rate jumps far above its baseline (or the operator flips the manual switch),
 * Bydel activates attack mode for that project: every signup (including apps) requires a Turnstile
 * bot check (`403 challenge_required`) until the rate falls back for `cooldown_windows` consecutive
 * completed windows (or the operator turns off the manual switch).
 */
import type { Env } from "./env";
import type { AttackModeConfig, ProjectConfig } from "./config";
import { parseProjectConfig } from "./config";
import {
  cleanupAllSignupRateWindows,
  getProject,
  listActiveAutoAttackProjects,
  scope,
  type ProjectAttackStateRow,
} from "./data";

export const DEFAULT_ATTACK_MODE_CONFIG: AttackModeConfig = {
  enabled: true,
  window_seconds: 60,
  baseline_windows: 15,
  spike_multiplier: 5,
  min_threshold: 20,
  clear_multiplier: 2,
  clear_threshold: 5,
  cooldown_windows: 3,
};

export interface AttackModeStatus {
  projectId: string;
  active: boolean;
  manual: boolean;
  auto: boolean;
  triggeredAt: string | null;
  reason: string | null;
  baselinePerWindow: number;
  lastWindowCount: number;
  quietWindows: number;
  updatedAt: string | null;
}

export function resolveAttackModeConfig(config?: ProjectConfig): AttackModeConfig {
  if (!config?.attack_mode) return { ...DEFAULT_ATTACK_MODE_CONFIG };
  return { ...DEFAULT_ATTACK_MODE_CONFIG, ...config.attack_mode };
}

function toStatus(projectId: string, row: ProjectAttackStateRow | null): AttackModeStatus {
  if (!row) {
    return {
      projectId,
      active: false,
      manual: false,
      auto: false,
      triggeredAt: null,
      reason: null,
      baselinePerWindow: 0,
      lastWindowCount: 0,
      quietWindows: 0,
      updatedAt: null,
    };
  }
  const manual = row.manual_enabled === 1;
  const auto = row.auto_active === 1;
  return {
    projectId,
    active: manual || auto,
    manual,
    auto,
    triggeredAt: row.auto_triggered_at,
    reason: row.auto_reason,
    baselinePerWindow: row.baseline_per_window,
    lastWindowCount: row.last_window_count,
    quietWindows: row.quiet_windows,
    updatedAt: row.updated_at,
  };
}

function windowStartFor(nowMs: number, windowSeconds: number): number {
  const nowSec = Math.floor(nowMs / 1000);
  return Math.floor(nowSec / windowSeconds) * windowSeconds;
}

/**
 * Evaluate (and optionally persist) automatic attack mode transitions for a project at `nowMs`.
 *
 * - When `auto_active` is false: computes rolling baseline over the prior `baseline_windows`
 *   completed windows. Trips when `currentCount >= max(min_threshold, ceil(baseline * spike_multiplier))`.
 *   Freezes `baseline_per_window` on trip so the spike itself cannot inflate the baseline.
 * - When `auto_active` is true: uses the frozen baseline to compute `calmThreshold = max(clear_threshold,
 *   ceil(baseline * clear_multiplier))`. Counts consecutive completed calm windows immediately preceding
 *   the current window (after `auto_triggered_at`'s window). Clears `auto_active` once
 *   `quietWindows >= cooldown_windows` AND `currentCount <= calmThreshold`.
 * - Never clears `manual_enabled`.
 */
export async function evaluateProjectAttackMode(
  env: Env,
  projectId: string,
  config?: ProjectConfig,
  nowMs = Date.now(),
): Promise<AttackModeStatus> {
  const cfg = resolveAttackModeConfig(config);
  const db = scope(env, projectId);
  const existing = await db.getAttackState();
  const manualEnabled = existing?.manual_enabled === 1;
  const currentWindow = windowStartFor(nowMs, cfg.window_seconds);

  if (!cfg.enabled) {
    if (existing && existing.auto_active === 1) {
      const updatedAt = new Date(nowMs).toISOString();
      await db.upsertAttackState({
        manualEnabled,
        autoActive: false,
        autoTriggeredAt: null,
        autoReason: null,
        baselinePerWindow: existing.baseline_per_window,
        lastWindowCount: 0,
        quietWindows: 0,
        updatedAt,
      });
      return toStatus(projectId, await db.getAttackState());
    }
    return toStatus(projectId, existing);
  }

  const lookbackWindows = Math.max(cfg.baseline_windows, cfg.cooldown_windows) + 1;
  const sinceWindow = currentWindow - lookbackWindows * cfg.window_seconds;
  const rows = await db.listSignupRateWindows(sinceWindow);
  const counts = new Map<number, number>(rows.map((r) => [r.window_start, r.count]));
  const currentCount = counts.get(currentWindow) ?? 0;

  let autoActive = existing?.auto_active === 1;
  let autoTriggeredAt = existing?.auto_triggered_at ?? null;
  let autoReason = existing?.auto_reason ?? null;
  let baseline = existing?.baseline_per_window ?? 0;
  let quietWindows = existing?.quiet_windows ?? 0;
  let changed = false;

  if (!autoActive) {
    let priorSum = 0;
    for (let i = 1; i <= cfg.baseline_windows; i++) {
      priorSum += counts.get(currentWindow - i * cfg.window_seconds) ?? 0;
    }
    baseline = cfg.baseline_windows > 0 ? priorSum / cfg.baseline_windows : 0;
    const tripThreshold = Math.max(cfg.min_threshold, Math.ceil(baseline * cfg.spike_multiplier));

    if (currentCount >= tripThreshold) {
      autoActive = true;
      autoTriggeredAt = new Date(nowMs).toISOString();
      autoReason = `signup_spike: ${currentCount}/${cfg.window_seconds}s (baseline ${baseline.toFixed(1)}, threshold ${tripThreshold})`;
      quietWindows = 0;
      changed = true;
    } else if (existing && (existing.last_window_count !== currentCount || existing.baseline_per_window !== baseline)) {
      changed = true;
    }
  } else {
    const calmThreshold = Math.max(cfg.clear_threshold, Math.ceil(baseline * cfg.clear_multiplier));
    const triggeredWindow = autoTriggeredAt
      ? windowStartFor(Date.parse(autoTriggeredAt), cfg.window_seconds)
      : currentWindow - cfg.cooldown_windows * cfg.window_seconds;

    let consecutiveQuiet = 0;
    for (let i = 1; i <= cfg.cooldown_windows; i++) {
      const w = currentWindow - i * cfg.window_seconds;
      // Do not count windows before or during the trigger window as post-spike cooldown.
      if (w <= triggeredWindow) break;
      const c = counts.get(w) ?? 0;
      if (c <= calmThreshold) {
        consecutiveQuiet += 1;
      } else {
        break;
      }
    }

    quietWindows = consecutiveQuiet;
    if (consecutiveQuiet >= cfg.cooldown_windows && currentCount <= calmThreshold) {
      autoActive = false;
      autoTriggeredAt = null;
      autoReason = null;
      quietWindows = 0;
      changed = true;
    } else if (
      !existing ||
      existing.quiet_windows !== quietWindows ||
      existing.last_window_count !== currentCount
    ) {
      changed = true;
    }
  }

  if (changed) {
    const updatedAt = new Date(nowMs).toISOString();
    await db.upsertAttackState({
      manualEnabled,
      autoActive,
      autoTriggeredAt,
      autoReason,
      baselinePerWindow: baseline,
      lastWindowCount: currentCount,
      quietWindows,
      updatedAt,
    });
    return {
      projectId,
      active: manualEnabled || autoActive,
      manual: manualEnabled,
      auto: autoActive,
      triggeredAt: autoTriggeredAt,
      reason: autoReason,
      baselinePerWindow: baseline,
      lastWindowCount: currentCount,
      quietWindows,
      updatedAt,
    };
  }

  return toStatus(projectId, existing);
}

/**
 * Record one signup attempt for `projectId` and re-evaluate automatic attack mode.
 * Returns the updated attack mode status (including manual + automatic flags).
 */
export async function recordSignupAndEvaluateAttackMode(
  env: Env,
  projectId: string,
  config?: ProjectConfig,
  nowMs = Date.now(),
): Promise<AttackModeStatus> {
  const cfg = resolveAttackModeConfig(config);
  const db = scope(env, projectId);
  const currentWindow = windowStartFor(nowMs, cfg.window_seconds);

  await db.recordSignupRateHit(currentWindow);

  // Opportunistic cleanup of old windows (> 24h)
  if (Math.random() < 0.02) {
    // The next one does it again: a failure here must not fail the request.
    await db.cleanupSignupRateWindows(currentWindow - 86_400).catch(() => undefined);
  }

  return evaluateProjectAttackMode(env, projectId, config, nowMs);
}

/** Read the current attack mode status for a project, evaluating any automatic clear if active. */
export async function getProjectAttackModeStatus(
  env: Env,
  projectId: string,
  config?: ProjectConfig,
  nowMs = Date.now(),
): Promise<AttackModeStatus> {
  const db = scope(env, projectId);
  const existing = await db.getAttackState();
  if (existing?.auto_active === 1) {
    return evaluateProjectAttackMode(env, projectId, config, nowMs);
  }
  return toStatus(projectId, existing);
}

/** Operator manual toggle for attack mode on a project (with optional `resetAuto`). */
export async function setManualAttackMode(
  env: Env,
  projectId: string,
  manualEnabled: boolean,
  opts: { resetAuto?: boolean; nowMs?: number } = {},
): Promise<AttackModeStatus> {
  const db = scope(env, projectId);
  const existing = await db.getAttackState();
  const nowMs = opts.nowMs ?? Date.now();
  const updatedAt = new Date(nowMs).toISOString();

  const autoActive = opts.resetAuto ? false : existing?.auto_active === 1;
  const autoTriggeredAt = autoActive ? (existing?.auto_triggered_at ?? null) : null;
  const autoReason = autoActive ? (existing?.auto_reason ?? null) : null;
  const quietWindows = autoActive ? (existing?.quiet_windows ?? 0) : 0;

  await db.upsertAttackState({
    manualEnabled,
    autoActive,
    autoTriggeredAt,
    autoReason,
    baselinePerWindow: existing?.baseline_per_window ?? 0,
    lastWindowCount: existing?.last_window_count ?? 0,
    quietWindows,
    updatedAt,
  });

  return {
    projectId,
    active: manualEnabled || autoActive,
    manual: manualEnabled,
    auto: autoActive,
    triggeredAt: autoTriggeredAt,
    reason: autoReason,
    baselinePerWindow: existing?.baseline_per_window ?? 0,
    lastWindowCount: existing?.last_window_count ?? 0,
    quietWindows,
    updatedAt,
  };
}

/** Cron hook: re-evaluate all projects currently in automatic attack mode and prune old windows. */
export async function sweepAttackMode(
  env: Env,
  nowMs = Date.now(),
): Promise<{ checked: number; cleared: number }> {
  const activeIds = await listActiveAutoAttackProjects(env);
  let cleared = 0;

  for (const projectId of activeIds) {
    const project = await getProject(env, projectId);
    const config = project ? parseProjectConfig(project.config) : undefined;
    const status = await evaluateProjectAttackMode(env, projectId, config, nowMs);
    if (!status.auto) cleared += 1;
  }

  const cutoffSec = Math.floor(nowMs / 1000) - 86_400;
  await cleanupAllSignupRateWindows(env, cutoffSec);

  return { checked: activeIds.length, cleared };
}
