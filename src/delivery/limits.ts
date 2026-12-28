/**
 * Daily caps and immediate reserve enforcement via `send_counts` (design section 9.6).
 * Reads all applicable scopes in a single D1 query.
 */
import type { Env } from "../env";
import { getInstanceDefaults, getSendCountsForDay, type Priority, type UncertainMails } from "../data";

export interface SendQuotaResult {
  allowed: number;
  cappedBy: "instance" | "immediate_reserve" | "connection" | "project" | "category" | null;
  instanceDailyCap: number;
  immediateReserve: number;
  sentTotal: number;
  /** What each cap leaves today. No cap: `Infinity`. */
  rooms: { instance: number; connection: number; project: number; category: number };
}

/**
 * How much of the day is left for mails that can wait. Mails that may have arrived have to be repeated within 23 hours, so
 * their places are kept under every cap they share with this campaign. `uncertain` are those of one connection only: a
 * service that is down must not hold up the campaigns of another. A batch too big for the rest of the day keeps nothing.
 * Nor does another campaign that already gave up on such mails: its next ones would take the places day after day.
 * `usedUpBy` is the widest cap with nothing left (`connection` also for the whole instance).
 */
export function roomBesideRepeats(
  rooms: SendQuotaResult["rooms"],
  uncertain: UncertainMails[],
  campaign: { projectId: string; categoryId: string; campaignId: string },
): { room: number; usedUpBy: "connection" | "project" | "category" | null } {
  const left = { ...rooms };
  for (const { project_id, category_id, campaign_id, batch, n, gave_up } of uncertain) {
    const sameProject = project_id === campaign.projectId;
    if (gave_up && !(sameProject && campaign_id === campaign.campaignId)) continue;
    const shared = [
      "instance",
      "connection",
      ...(sameProject ? ["project"] : []),
      ...(sameProject && category_id === campaign.categoryId ? ["category"] : []),
    ] as (keyof typeof left)[];
    for (const cap of shared) {
      if (n <= left[cap]) left[cap] -= n;
      else if (!batch) left[cap] = 0;
    }
  }
  const usedUpBy =
    left.instance <= 0 || left.connection <= 0 ? "connection" : left.project <= 0 ? "project" : left.category <= 0 ? "category" : null;
  return { room: Math.min(...Object.values(left)), usedUpBy };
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

  const rooms = { instance: instanceRoom, connection: Infinity, project: Infinity, category: Infinity };
  let allowed = instanceRoom;
  let cappedBy: SendQuotaResult["cappedBy"] = null;
  if (allowed === 0) {
    cappedBy = rawInstanceRoom > 0 && reserveNeeded > 0 ? "immediate_reserve" : "instance";
  }

  if (input.connectionDailyCap != null && input.connectionDailyCap >= 0) {
    const connRoom = Math.max(0, input.connectionDailyCap - sentConn);
    rooms.connection = connRoom;
    if (connRoom < allowed) {
      allowed = connRoom;
      if (allowed === 0) cappedBy = "connection";
    }
  }

  if (input.projectDailyShare != null && input.projectDailyShare >= 0) {
    const projectRoom = Math.max(0, input.projectDailyShare - sentProject);
    rooms.project = projectRoom;
    if (projectRoom < allowed) {
      allowed = projectRoom;
      if (allowed === 0) cappedBy = "project";
    }
  }

  if (input.categoryDailyShare != null && input.categoryDailyShare >= 0) {
    const categoryRoom = Math.max(0, input.categoryDailyShare - sentCategory);
    rooms.category = categoryRoom;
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
    rooms,
  };
}
