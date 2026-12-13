/**
 * Daily caps and immediate reserve enforcement via `send_counts` (design section 9.6).
 * Reads all applicable scopes in a single D1 query.
 */
import type { Env } from "../env";
import { getInstanceDefaults, getSendCountsForDay, type Priority } from "../data";

export interface SendQuotaResult {
  allowed: number;
  cappedBy: "instance" | "immediate_reserve" | "connection" | "project" | "category" | null;
  instanceDailyCap: number;
  immediateReserve: number;
  sentTotal: number;
}

export async function computeSendQuota(
  env: Env,
  input: {
    projectId: string;
    categoryId: string;
    connectionId: string;
    priority: Priority;
    connectionDailyCap: number | null;
    projectDailyShare: number | null;
    categoryDailyShare: number | null;
    day?: string;
  },
): Promise<SendQuotaResult> {
  const day = input.day ?? new Date().toISOString().slice(0, 10);
  const defaults = await getInstanceDefaults(env);

  const parsedCap = Number.parseInt(defaults.daily_cap ?? env.DAILY_SEND_LIMIT ?? "90", 10);
  const instanceDailyCap = Number.isFinite(parsedCap) && parsedCap > 0 ? parsedCap : 90;

  const parsedReserve = Number.parseInt(defaults.immediate_reserve ?? "20", 10);
  const immediateReserve = Number.isFinite(parsedReserve) && parsedReserve >= 0
    ? Math.min(parsedReserve, instanceDailyCap)
    : Math.min(20, instanceDailyCap);

  const connScope = `conn:${input.connectionId}`;
  const catScope = `${input.projectId}:${input.categoryId}`;
  const counts = await getSendCountsForDay(env, day, [
    "*",
    "*:immediate",
    connScope,
    input.projectId,
    catScope,
  ]);

  const sentTotal = counts.get("*") ?? 0;
  const sentImmediate = counts.get("*:immediate") ?? 0;
  const sentConn = counts.get(connScope) ?? 0;
  const sentProject = counts.get(input.projectId) ?? 0;
  const sentCategory = counts.get(catScope) ?? 0;

  // Immediate mail can use up to the full instance daily cap (including the reserved slice).
  // Non-immediate mail leaves at least `max(0, immediateReserve - sentImmediate)` slots for immediate mail.
  const rawInstanceRoom = Math.max(0, instanceDailyCap - sentTotal);
  const reserveNeeded = input.priority === "immediate" ? 0 : Math.max(0, immediateReserve - sentImmediate);
  const instanceRoom = Math.max(0, rawInstanceRoom - reserveNeeded);

  let allowed = instanceRoom;
  let cappedBy: SendQuotaResult["cappedBy"] = null;
  if (allowed === 0) {
    cappedBy = rawInstanceRoom > 0 && reserveNeeded > 0 ? "immediate_reserve" : "instance";
  }

  if (input.connectionDailyCap != null && input.connectionDailyCap >= 0) {
    const connRoom = Math.max(0, input.connectionDailyCap - sentConn);
    if (connRoom < allowed) {
      allowed = connRoom;
      if (allowed === 0) cappedBy = "connection";
    }
  }

  if (input.projectDailyShare != null && input.projectDailyShare >= 0) {
    const projectRoom = Math.max(0, input.projectDailyShare - sentProject);
    if (projectRoom < allowed) {
      allowed = projectRoom;
      if (allowed === 0) cappedBy = "project";
    }
  }

  if (input.categoryDailyShare != null && input.categoryDailyShare >= 0) {
    const categoryRoom = Math.max(0, input.categoryDailyShare - sentCategory);
    if (categoryRoom < allowed) {
      allowed = categoryRoom;
      if (allowed === 0) cappedBy = "category";
    }
  }

  return {
    allowed,
    cappedBy,
    instanceDailyCap,
    immediateReserve,
    sentTotal,
  };
}
