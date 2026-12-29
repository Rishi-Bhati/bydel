/**
 * Sender management and sender verification through delivery adapters (design 11.1, 11.4.5).
 * New senders start as `unchecked`, editing address/connection/route resets check status,
 * and `checkSenderThroughAdapter` calls `adapter.checkSender(conn, fromAddress)` and stores the result.
 */
import type { Env } from "../env";
import { now } from "../env";
import { parseProjectConfig } from "../config";
import { getAdapter } from "../adapters/registry";
import type { CheckResult } from "../adapters/types";
import {
  getConnection,
  getProject,
  normalizeEmail,
  recordConfigHistory,
  scope,
  updateProject,
  type SenderRow,
} from "../data";
import { loadRuntimeConnection, resolveConnectionRow } from "../delivery/connections";
import { oneLine } from "../markdown";
import { checkNonConfigurableOverrides, type SafetyProblem } from "./safety";

const ID_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface CreateSenderInput {
  id: string;
  label: string;
  fromName: string;
  fromAddress: string;
  replyTo?: string | null;
  connectionId?: string | null;
  route?: string | null;
  [key: string]: unknown;
}

export interface UpdateSenderInput {
  label?: string;
  fromName?: string;
  fromAddress?: string;
  replyTo?: string | null;
  connectionId?: string | null;
  route?: string | null;
  [key: string]: unknown;
}

export async function createValidatedSender(
  env: Env,
  projectId: string,
  input: CreateSenderInput,
): Promise<{ ok: true; sender: SenderRow } | { ok: false; problems: SafetyProblem[] }> {
  const problems: SafetyProblem[] = [...checkNonConfigurableOverrides(input)];

  if (!ID_SLUG_RE.test(input.id)) {
    problems.push({ code: "invalid_id", field: "id", message: "Sender id must be a valid slug." });
  }
  const label = oneLine(input.label, 100);
  if (!label) {
    problems.push({ code: "invalid_label", field: "label", message: "Sender label is required." });
  }
  const fromName = oneLine(input.fromName, 100);
  if (!fromName) {
    problems.push({ code: "invalid_from_name", field: "from_name", message: "From name is required." });
  }
  const fromAddress = normalizeEmail(input.fromAddress);
  if (!fromAddress) {
    problems.push({ code: "invalid_from_address", field: "from_address", message: "From address must be a valid email." });
  }

  let replyTo: string | null = null;
  if (input.replyTo !== undefined && input.replyTo !== null && input.replyTo !== "") {
    replyTo = normalizeEmail(input.replyTo);
    if (!replyTo) {
      problems.push({ code: "invalid_reply_to", field: "reply_to", message: "Reply-to must be a valid email or null." });
    }
  }

  const connectionId = input.connectionId && input.connectionId.trim() ? input.connectionId.trim() : null;
  if (connectionId) {
    const conn = await getConnection(env, connectionId);
    if (!conn) {
      problems.push({
        code: "connection_not_found",
        field: "connection_id",
        message: `Connection '${connectionId}' does not exist.`,
      });
    }
  }

  const route = input.route && input.route.trim() ? oneLine(input.route, 120) : null;

  if (problems.length) return { ok: false, problems };

  const db = scope(env, projectId);
  if (await db.getSender(input.id)) {
    return {
      ok: false,
      problems: [{ code: "already_exists", field: "id", message: `Sender '${input.id}' already exists.` }],
    };
  }

  // Rule 11.4.5: newly created senders start 'unchecked' and must pass checkSender before real sends.
  await db.createSender({
    id: input.id,
    label,
    fromName,
    fromAddress: fromAddress!,
    replyTo,
    connectionId,
    route,
    checkStatus: "unchecked",
    checkDetail: null,
    checkedAt: null,
  });

  const created = (await db.getSender(input.id))!;

  // If the project has no valid default sender yet, make this newly added sender the default (B2).
  const proj = await getProject(env, projectId);
  if (proj) {
    const cfg = parseProjectConfig(proj.config);
    const currentDefault = cfg.defaults.sender_id ? await db.getSender(cfg.defaults.sender_id) : null;
    if (!currentDefault) {
      cfg.defaults.sender_id = created.id;
      await updateProject(env, projectId, { config: JSON.stringify(cfg) });
    }
  }

  await recordConfigHistory(env, {
    projectId,
    entity: "sender",
    entityId: created.id,
    before: null,
    after: created,
  });
  return { ok: true, sender: created };
}

export async function updateValidatedSender(
  env: Env,
  projectId: string,
  id: string,
  patch: UpdateSenderInput,
): Promise<{ ok: true; sender: SenderRow } | { ok: false; notFound?: boolean; problems: SafetyProblem[] }> {
  const nonConf = checkNonConfigurableOverrides(patch);
  if (nonConf.length) return { ok: false, problems: nonConf };

  const db = scope(env, projectId);
  const existing = await db.getSender(id);
  if (!existing) {
    return {
      ok: false,
      notFound: true,
      problems: [{ code: "not_found", field: "id", message: "Sender not found." }],
    };
  }

  const problems: SafetyProblem[] = [];
  const nextLabel = patch.label !== undefined ? oneLine(patch.label, 100) : existing.label;
  if (!nextLabel) {
    problems.push({ code: "invalid_label", field: "label", message: "Sender label is required." });
  }
  const nextFromName = patch.fromName !== undefined ? oneLine(patch.fromName, 100) : existing.from_name;
  if (!nextFromName) {
    problems.push({ code: "invalid_from_name", field: "from_name", message: "From name is required." });
  }

  let nextFromAddress = existing.from_address;
  if (patch.fromAddress !== undefined) {
    const norm = normalizeEmail(patch.fromAddress);
    if (!norm) {
      problems.push({ code: "invalid_from_address", field: "from_address", message: "From address must be a valid email." });
    } else {
      nextFromAddress = norm;
    }
  }

  let nextReplyTo = existing.reply_to;
  if (patch.replyTo !== undefined) {
    if (patch.replyTo === null || patch.replyTo === "") {
      nextReplyTo = null;
    } else {
      const norm = normalizeEmail(patch.replyTo);
      if (!norm) {
        problems.push({ code: "invalid_reply_to", field: "reply_to", message: "Reply-to must be a valid email or null." });
      } else {
        nextReplyTo = norm;
      }
    }
  }

  let nextConnectionId = existing.connection_id;
  if (patch.connectionId !== undefined) {
    if (patch.connectionId === null || patch.connectionId === "") {
      nextConnectionId = null;
    } else {
      const conn = await getConnection(env, patch.connectionId.trim());
      if (!conn) {
        problems.push({
          code: "connection_not_found",
          field: "connection_id",
          message: `Connection '${patch.connectionId}' does not exist.`,
        });
      } else {
        nextConnectionId = conn.id;
      }
    }
  }

  let nextRoute = existing.route;
  if (patch.route !== undefined) {
    nextRoute = patch.route === null || patch.route === "" ? null : oneLine(patch.route, 120);
  }

  if (problems.length) return { ok: false, problems };

  // Reset check status if from_address, connection_id, or route changed (rule 11.4.5).
  const resetCheck =
    nextFromAddress !== existing.from_address ||
    nextConnectionId !== existing.connection_id ||
    nextRoute !== existing.route;

  const updated = (await db.updateSender(id, {
    label: nextLabel,
    fromName: nextFromName,
    fromAddress: nextFromAddress,
    replyTo: nextReplyTo,
    connectionId: nextConnectionId,
    route: nextRoute,
    resetCheck,
  }))!;

  await recordConfigHistory(env, {
    projectId,
    entity: "sender",
    entityId: id,
    before: existing,
    after: updated,
  });
  return { ok: true, sender: updated };
}

export async function deleteValidatedSender(
  env: Env,
  projectId: string,
  id: string,
): Promise<{ ok: true } | { ok: false; notFound?: boolean; problems: SafetyProblem[] }> {
  const db = scope(env, projectId);
  const existing = await db.getSender(id);
  if (!existing) {
    return {
      ok: false,
      notFound: true,
      problems: [{ code: "not_found", field: "id", message: "Sender not found." }],
    };
  }

  const [projectRow, categories] = await Promise.all([getProject(env, projectId), db.listCategories()]);
  const projectConfig = parseProjectConfig(projectRow?.config ?? "{}");
  if (projectConfig.defaults.sender_id === id) {
    return {
      ok: false,
      problems: [{ code: "sender_in_use", field: "id", message: "Cannot delete the project's default sender." }],
    };
  }
  const referencing = categories.find((c) => c.sender_id === id);
  if (referencing) {
    return {
      ok: false,
      problems: [
        {
          code: "sender_in_use",
          field: "id",
          message: `Sender is in use by category '${referencing.id}'.`,
        },
      ],
    };
  }

  await db.deleteSender(id);
  await recordConfigHistory(env, {
    projectId,
    entity: "sender",
    entityId: id,
    before: existing,
    after: null,
  });
  return { ok: true };
}

export interface SenderCheckOutcome {
  ok: boolean;
  notFound?: boolean;
  sender?: SenderRow;
  check: CheckResult;
  connectionId?: string;
  adapterKind?: string;
}

/**
 * Run `adapter.checkSender(conn, sender.from_address)` using the resolved connection
 * (sender.connection_id -> project.defaults.connection_id -> instance default) and persist the result.
 */
export async function checkSenderThroughAdapter(
  env: Env,
  projectId: string,
  senderId: string,
  opts: { fetch?: typeof fetch } = {},
): Promise<SenderCheckOutcome> {
  const db = scope(env, projectId);
  const sender = await db.getSender(senderId);
  if (!sender) {
    return {
      ok: false,
      notFound: true,
      check: { ok: false, code: "not_found", message: "Sender not found." },
    };
  }

  const projectRow = await getProject(env, projectId);
  const projectConfig = parseProjectConfig(projectRow?.config ?? "{}");
  const connectionRow = await resolveConnectionRow(env, {
    senderConnectionId: sender.connection_id,
    projectConnectionId: projectConfig.defaults.connection_id,
  });

  const adapter = getAdapter(connectionRow.adapter);
  if (!adapter) {
    const check: CheckResult = {
      ok: false,
      code: "unknown_adapter",
      message: `Unknown adapter: ${connectionRow.adapter}`,
    };
    const updated = (await db.recordSenderCheck(senderId, "rejected", check.message, now()))!;
    return { ok: false, sender: updated, check, connectionId: connectionRow.id };
  }

  const runtimeConn = await loadRuntimeConnection(env, connectionRow, { fetch: opts.fetch });
  let check: CheckResult;
  try {
    check = await adapter.checkSender(runtimeConn, sender.from_address, { route: sender.route });
  } catch (err) {
    check = {
      ok: false,
      code: "adapter_error",
      message: err instanceof Error ? err.message : "checkSender threw",
    };
  }

  const checkedAt = now();
  const updated = (await db.recordSenderCheck(
    senderId,
    check.ok ? "ok" : "rejected",
    check.message,
    checkedAt,
  ))!;

  return {
    ok: check.ok,
    sender: updated,
    check,
    connectionId: connectionRow.id,
    adapterKind: adapter.kind,
  };
}
