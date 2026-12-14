/**
 * Per-project send windows (design/07-delivery.md 9.1).
 * Evaluates local wall-clock time in a named IANA time zone using Intl.DateTimeFormat
 * and computes the exact UTC opening instant across DST transitions.
 */

export interface SendWindowConfig {
  enabled: boolean;
  /** Days of week in local time zone: 0 = Sunday .. 6 = Saturday. */
  days: number[];
  /** Inclusive local start hour (0..23). */
  start_hour: number;
  /** Exclusive local end hour (1..24, strictly greater than start_hour). */
  end_hour: number;
  /** Named IANA time zone (e.g. "Europe/Berlin", "UTC"). */
  timezone: string;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

const WEEKDAY_SHORT: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const IANA_ZONE_RE = /^(?:UTC|[A-Za-z_]+\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*)$/;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    });
    if (formatterCache.size > 128) formatterCache.clear();
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

/** Validate that `raw` is a named IANA time zone accepted by Intl.DateTimeFormat (or "UTC"). */
export function isValidIanaTimeZone(raw: string): boolean {
  const tz = raw.trim();
  if (!tz || tz.length > 100 || !IANA_ZONE_RE.test(tz)) return false;
  try {
    getFormatter(tz);
    return true;
  } catch {
    return false;
  }
}

export function getZonedParts(ms: number, timeZone: string): ZonedParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let weekday = 0;

  for (const p of parts) {
    if (p.type === "year") year = Number.parseInt(p.value, 10);
    else if (p.type === "month") month = Number.parseInt(p.value, 10);
    else if (p.type === "day") day = Number.parseInt(p.value, 10);
    else if (p.type === "hour") hour = Number.parseInt(p.value, 10) % 24;
    else if (p.type === "minute") minute = Number.parseInt(p.value, 10);
    else if (p.type === "second") second = Number.parseInt(p.value, 10);
    else if (p.type === "weekday") weekday = Object.hasOwn(WEEKDAY_SHORT, p.value) ? WEEKDAY_SHORT[p.value]! : 0;
  }

  return { year, month, day, hour, minute, second, weekday };
}

function tzOffsetMs(utcMs: number, timeZone: string): number {
  const p = getZonedParts(utcMs, timeZone);
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
  const baseSecMs = Math.floor(utcMs / 1000) * 1000;
  return wallAsUtc - baseSecMs;
}

/** Return true if `ms` falls inside the project's send window (or if no enabled window is configured). */
export function isInsideSendWindow(ms: number, window: SendWindowConfig | null | undefined): boolean {
  if (!window || !window.enabled) return true;
  if (!window.days.length || window.start_hour >= window.end_hour) return false;
  const p = getZonedParts(ms, window.timezone);
  return window.days.includes(p.weekday) && p.hour >= window.start_hour && p.hour < window.end_hour;
}

/**
 * Compute the next UTC millisecond at or after `nowMs` when `window` opens.
 * Returns `nowMs` immediately if `window` is disabled or currently open.
 */
export function nextWindowOpenMs(nowMs: number, window: SendWindowConfig | null | undefined): number {
  if (!window || !window.enabled) return nowMs;
  if (isInsideSendWindow(nowMs, window)) return nowMs;
  if (!window.days.length || window.start_hour >= window.end_hour) return nowMs;

  const base = getZonedParts(nowMs, window.timezone);

  for (let dayOffset = 0; dayOffset <= 14; dayOffset++) {
    const guessMs = Date.UTC(base.year, base.month - 1, base.day + dayOffset, window.start_hour, 0, 0, 0);
    const o1 = tzOffsetMs(guessMs, window.timezone);
    const t1 = guessMs - o1;
    const o2 = tzOffsetMs(t1, window.timezone);
    const t2 = guessMs - o2;

    // Check candidate instants around DST spring-forward / fall-back / 15-min / 30-min transitions.
    const candidateSet = new Set<number>();
    for (const anchor of [t1, t2]) {
      for (const delta of [
        -7_200_000,
        -3_600_000,
        -2_700_000,
        -1_800_000,
        -900_000,
        0,
        900_000,
        1_800_000,
        2_700_000,
        3_600_000,
        7_200_000,
      ]) {
        candidateSet.add(anchor + delta);
      }
    }
    const candidates = [...candidateSet].sort((a, b) => a - b);

    for (const cand of candidates) {
      if (cand > nowMs && isInsideSendWindow(cand, window)) {
        return cand;
      }
    }
  }

  return nowMs;
}

export function nextWindowOpenIso(nowMs: number, window: SendWindowConfig | null | undefined): string {
  return new Date(nextWindowOpenMs(nowMs, window)).toISOString();
}
