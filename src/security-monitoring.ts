// Security monitoring for one project (S5, design/17-security.md 17.3 "Monitoring"): signups and
// confirmations per hour, the confirmation rate against the window before, blocked requests by reason,
// and plain-words anomalies. Counts only: no addresses, IPs or tokens are read or returned.

import type { ProjectScope } from "./data";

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
  if (BLOCKED_REASONS[result]) return BLOCKED_REASONS[result]!;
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
