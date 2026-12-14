// Security monitoring for one project (S5, design/17-security.md 17.3 "Monitoring"): signups and
// confirmations per hour, the confirmation rate against the window before, blocked requests by reason,
// and plain-words anomalies. Counts only: no addresses, IPs or tokens are read or returned.

import { normalizePublicOrigin, type Env } from "./env";
import {
  DEFAULT_PROJECT_ID,
  getInstance,
  getInstanceDefault,
  getMessageByIdempotencyKey,
  listProjects,
  scope,
  type ProjectRow,
  type ProjectScope,
} from "./data";
import { parseProjectConfig } from "./config";
import { getProjectAttackModeStatus } from "./attack-mode";
import { sendImmediateMessage, type PipelineOptions } from "./delivery";
import { esc } from "./http";

export const MONITORING_WINDOWS = [24, 72, 168, 720] as const;
const HOUR_MS = 3_600_000;

/** Public request results that mean "refused before anything was stored", grouped into reasons. */
const BLOCKED_REASONS: Record<string, string> = {
  rate_limited: "rate_limited",
  too_many_requests: "rate_limited",
  challenge_required: "challenge_required",
  honeypot: "honeypot",
  timing_rejected: "timing_rejected",
  origin_not_allowed: "origin_not_allowed",
  disposable_email: "disposable_email",
  signup_closed: "signup_closed",
};

export function blockedReason(result: string): string | null {
  if (Object.hasOwn(BLOCKED_REASONS, result)) return BLOCKED_REASONS[result]!;
  if (result.startsWith("invalid_")) return "invalid_input";
  return null;
}

export interface MonitoringPoint {
  hour: string;
  signups: number;
  confirm_sent: number;
  confirmed: number;
  blocked: number;
}

export interface Anomaly {
  kind: "signup_spike" | "confirmation_drop" | "blocked_share" | "attack_mode";
  level: "warn" | "alert";
  message: string;
}

export interface MonitoringReport {
  hours: number;
  since: string;
  series: MonitoringPoint[];
  totals: { requests: number; signups: number; confirm_sent: number; confirmed: number; blocked: number };
  confirmation_rate: { sent: number; confirmed: number; rate: number | null; previous_rate: number | null };
  blocked_by_reason: { reason: string; count: number }[];
  by_endpoint: { endpoint: string; accepted: number; blocked: number }[];
  anomalies: Anomaly[];
}

const hourKey = (ms: number) => new Date(ms).toISOString().slice(0, 13);

export function normalizeWindow(raw: string | null): number {
  const n = Number.parseInt(raw ?? "", 10);
  return (MONITORING_WINDOWS as readonly number[]).includes(n) ? n : 24;
}

export async function buildMonitoringReport(
  db: ProjectScope,
  hours: number,
  opts: { nowMs?: number; attackActive?: boolean } = {},
): Promise<MonitoringReport> {
  const nowMs = opts.nowMs ?? Date.now();
  const currentHourStart = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  const startMs = currentHourStart - (hours - 1) * HOUR_MS;
  const prevStartMs = startMs - hours * HOUR_MS;
  const startHour = hourKey(startMs);

  const [requestRows, confirmRows] = await Promise.all([
    db.listPublicRequestHourly(hourKey(prevStartMs)),
    db.listConfirmationsHourly(new Date(prevStartMs).toISOString()),
  ]);

  const series = new Map<string, MonitoringPoint>();
  for (let i = 0; i < hours; i++) {
    const hour = hourKey(startMs + i * HOUR_MS);
    series.set(hour, { hour, signups: 0, confirm_sent: 0, confirmed: 0, blocked: 0 });
  }

  const totals = { requests: 0, signups: 0, confirm_sent: 0, confirmed: 0, blocked: 0 };
  const prev = { confirm_sent: 0, confirmed: 0 };
  const reasons = new Map<string, number>();
  const endpoints = new Map<string, { accepted: number; blocked: number }>();

  for (const r of requestRows) {
    const isSignup = r.endpoint === "subscribe" && (r.result === "check_email" || r.result === "done");
    const isConfirmSent = r.endpoint === "subscribe" && r.result === "check_email";
    if (r.hour < startHour) {
      if (isConfirmSent) prev.confirm_sent += r.count;
      continue;
    }
    const point = series.get(r.hour);
    if (!point) continue;
    const reason = blockedReason(r.result);
    totals.requests += r.count;
    const ep = endpoints.get(r.endpoint) ?? { accepted: 0, blocked: 0 };
    if (reason) {
      point.blocked += r.count;
      totals.blocked += r.count;
      reasons.set(reason, (reasons.get(reason) ?? 0) + r.count);
      ep.blocked += r.count;
    } else {
      ep.accepted += r.count;
    }
    endpoints.set(r.endpoint, ep);
    if (isSignup) {
      point.signups += r.count;
      totals.signups += r.count;
    }
    if (isConfirmSent) {
      point.confirm_sent += r.count;
      totals.confirm_sent += r.count;
    }
  }
  for (const c of confirmRows) {
    if (c.hour < startHour) {
      prev.confirmed += c.n;
      continue;
    }
    const point = series.get(c.hour);
    if (!point) continue;
    point.confirmed += c.n;
    totals.confirmed += c.n;
  }

  const rate = totals.confirm_sent > 0 ? Math.min(1, totals.confirmed / totals.confirm_sent) : null;
  const previousRate = prev.confirm_sent > 0 ? Math.min(1, prev.confirmed / prev.confirm_sent) : null;
  const points = [...series.values()];

  const anomalies: Anomaly[] = [];
  if (opts.attackActive) {
    anomalies.push({
      kind: "attack_mode",
      level: "alert",
      message: "Attack mode is on: signups without a bot check get a challenge.",
    });
  }
  const last = points[points.length - 1]?.signups ?? 0;
  const avg = points.length > 1 ? points.slice(0, -1).reduce((s, p) => s + p.signups, 0) / (points.length - 1) : 0;
  if (last >= 10 && last > avg * 3) {
    anomalies.push({
      kind: "signup_spike",
      level: "warn",
      message: `Signups this hour (${last}) are more than three times the hourly average (${avg.toFixed(1)}).`,
    });
  }
  if (rate !== null && previousRate !== null && totals.confirm_sent >= 20 && rate < previousRate * 0.5) {
    anomalies.push({
      kind: "confirmation_drop",
      level: "warn",
      message: `Confirmation rate fell to ${Math.round(rate * 100)}% from ${Math.round(previousRate * 100)}% in the window before. A sudden drop often means junk signups.`,
    });
  }
  if (totals.requests >= 20 && totals.blocked / totals.requests > 0.5) {
    anomalies.push({
      kind: "blocked_share",
      level: "warn",
      message: `${Math.round((totals.blocked / totals.requests) * 100)}% of public requests were refused in this window.`,
    });
  }

  return {
    hours,
    since: new Date(startMs).toISOString(),
    series: points,
    totals,
    confirmation_rate: { sent: totals.confirm_sent, confirmed: totals.confirmed, rate, previous_rate: previousRate },
    blocked_by_reason: [...reasons.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
    by_endpoint: [...endpoints.entries()]
      .map(([endpoint, v]) => ({ endpoint, ...v }))
      .sort((a, b) => a.endpoint.localeCompare(b.endpoint)),
    anomalies,
  };
}

export interface DailyDigestResult {
  sent: boolean;
  idempotentHit: boolean;
  skippedReason?: "no_alert_email" | "no_anomalies" | "already_sent";
  day: string;
  projectsAffected: number;
  anomalyCount: number;
  error?: string;
}

export function dailyDigestIdempotencyKey(instanceId: string, day: string): string {
  return `s5-daily-digest:${instanceId}:${day}`;
}

/**
 * S5 daily security summary email (design/17-security.md 17.3 "Monitoring"):
 * Runs from the periodic cron, checks the last 24h anomalies across all active projects,
 * skips silently when no alert address is configured or nothing unusual happened, and sends
 * at most one summary per UTC day using a per-day idempotency key through the delivery pipeline.
 */
export async function sendDailySecurityDigest(
  env: Env,
  opts: PipelineOptions & { nowMs?: number } = {},
): Promise<DailyDigestResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const day = new Date(nowMs).toISOString().slice(0, 10);

  const alertEmail = (await getInstanceDefault(env, "alert_email"))?.trim() ?? "";
  if (!alertEmail) {
    return {
      sent: false,
      idempotentHit: false,
      skippedReason: "no_alert_email",
      day,
      projectsAffected: 0,
      anomalyCount: 0,
    };
  }

  const instance = await getInstance(env);
  const instanceId = instance?.id ?? "local";
  const instName = instance?.name || "Bydel";
  const idempotencyKey = dailyDigestIdempotencyKey(instanceId, day);

  const existing = await getMessageByIdempotencyKey(env, idempotencyKey);
  if (
    existing &&
    (existing.status === "handed" ||
      existing.status === "sent" ||
      existing.status === "delivered" ||
      existing.status === "outbox")
  ) {
    return {
      sent: false,
      idempotentHit: true,
      skippedReason: "already_sent",
      day,
      projectsAffected: 0,
      anomalyCount: 0,
    };
  }

  const projects = (await listProjects(env)).filter((p) => p.status === "active");
  const flagged: { project: ProjectRow; report: MonitoringReport }[] = [];
  let anomalyCount = 0;

  for (const project of projects) {
    const cfg = parseProjectConfig(project.config);
    const attack = await getProjectAttackModeStatus(env, project.id, cfg);
    const report = await buildMonitoringReport(scope(env, project.id), 24, {
      nowMs,
      attackActive: attack.active,
    });
    if (report.anomalies.length > 0) {
      flagged.push({ project, report });
      anomalyCount += report.anomalies.length;
    }
  }

  if (flagged.length === 0) {
    return {
      sent: false,
      idempotentHit: false,
      skippedReason: "no_anomalies",
      day,
      projectsAffected: 0,
      anomalyCount: 0,
    };
  }

  const baseUrl = normalizePublicOrigin(instance?.public_url) ?? "";
  const subject = `[${instName}] Security summary (${day}): ${anomalyCount} ${anomalyCount === 1 ? "notice" : "notices"} across ${flagged.length} ${flagged.length === 1 ? "project" : "projects"}`;

  const textLines: string[] = [
    `Daily security summary for ${instName} (${day} UTC, last 24 hours).`,
    "",
  ];
  const htmlParts: string[] = [
    `<p>Daily security summary for <strong>${esc(instName)}</strong> (${esc(day)} UTC, last 24 hours).</p>`,
  ];

  for (const { project, report } of flagged) {
    const { totals } = report;
    const secUrl = baseUrl ? `${baseUrl}/admin/#/p/${encodeURIComponent(project.id)}/security` : "";
    textLines.push(`${project.name} (${project.id})`);
    textLines.push(
      `  24h counts: ${totals.signups} signups, ${totals.confirmed} confirmed, ${totals.blocked} refused`,
    );
    for (const a of report.anomalies) {
      textLines.push(`  - [${a.level.toUpperCase()}] ${a.message}`);
    }
    if (secUrl) textLines.push(`  Review: ${secUrl}`);
    textLines.push("");

    htmlParts.push(`<h3>${esc(project.name)} <code>(${esc(project.id)})</code></h3>`);
    htmlParts.push(
      `<p>24h counts: ${totals.signups} signups, ${totals.confirmed} confirmed, ${totals.blocked} refused.</p>`,
    );
    htmlParts.push("<ul>");
    for (const a of report.anomalies) {
      htmlParts.push(`<li><strong>${esc(a.level.toUpperCase())}:</strong> ${esc(a.message)}</li>`);
    }
    htmlParts.push("</ul>");
    if (secUrl) {
      htmlParts.push(`<p><a href="${esc(secUrl)}">Open security screen</a></p>`);
    }
  }

  const outcome = await sendImmediateMessage(
    env,
    {
      projectId: DEFAULT_PROJECT_ID,
      categoryId: "confirm",
      to: alertEmail,
      subject,
      html: htmlParts.join("\n"),
      text: textLines.join("\n").trimEnd(),
      idempotencyKey,
    },
    opts,
  );

  return {
    sent: outcome.ok && !outcome.idempotentHit,
    idempotentHit: Boolean(outcome.idempotentHit),
    day,
    projectsAffected: flagged.length,
    anomalyCount,
    ...(outcome.ok ? {} : { error: outcome.error ?? outcome.code ?? "send_failed" }),
  };
}
