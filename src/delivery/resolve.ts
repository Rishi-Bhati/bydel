/**
 * Delivery target resolution (design 11.1 + 7.8):
 * Resolves sender, reply-to, connection, adapter, route, priority, and project config.
 */
import type { Env } from "../env";
import { parseProjectConfig, type ProjectConfig } from "../config";
import { getAdapter } from "../adapters/registry";
import type { Adapter, Priority as AdapterPriority } from "../adapters/types";
import {
  DEFAULT_PROJECT_ID,
  getProject,
  scope,
  type CategoryRow,
  type CategoryType,
  type ConnectionRow,
  type Priority,
  type SenderRow,
} from "../data";
import { mailConfig } from "../settings";
import { resolveConnectionRow } from "./connections";

export interface ResolvedDeliveryTarget {
  projectId: string;
  projectConfig: ProjectConfig;
  categoryId: string;
  categoryType: CategoryType;
  categoryPriority: Priority;
  adapterPriority: AdapterPriority;
  categoryDailyShare: number | null;
  senderId: string;
  from: string;
  replyTo?: string;
  route?: string;
  connectionRow: ConnectionRow;
  adapter: Adapter;
  footerAddress: string;
  unsubscribeMailto: string;
}

function mapAdapterPriority(p: Priority): AdapterPriority {
  if (p === "immediate") return "high";
  if (p === "bulk") return "bulk";
  return "normal";
}

function inferCategoryType(categoryId: string): CategoryType {
  if (
    categoryId === "confirm" ||
    categoryId === "already_subscribed" ||
    categoryId === "welcome" ||
    categoryId === "preferences_saved" ||
    categoryId === "unsubscribed" ||
    categoryId === "test"
  ) {
    return "system";
  }
  return "topic";
}

function inferPriority(type: CategoryType): Priority {
  return type === "system" || type === "transactional" ? "immediate" : "normal";
}

export async function resolveDeliveryTarget(
  env: Env,
  projectId: string,
  categoryId: string,
  overrides?: { replyTo?: string; connectionId?: string },
): Promise<ResolvedDeliveryTarget> {
  const projectRow = await getProject(env, projectId);
  const projectConfig = parseProjectConfig(projectRow?.config ?? "{}");
  const db = scope(env, projectId);

  const category: CategoryRow | null = await db.getCategory(categoryId);
  const categoryType: CategoryType = category?.type ?? inferCategoryType(categoryId);
  const categoryPriority: Priority = category?.priority ?? inferPriority(categoryType);

  // 11.1 Sender: category.sender_id -> project defaults.sender_id -> 'default'
  const senderId = category?.sender_id ?? projectConfig.defaults.sender_id ?? "default";
  const sender: SenderRow | null = await db.getSender(senderId);

  let fromName: string;
  let fromAddress: string;
  let resolvedReplyTo: string | undefined;
  let footerAddress: string;

  if (projectId === DEFAULT_PROJECT_ID) {
    const legacy = await mailConfig(env);
    fromName = sender?.from_name || legacy.fromName;
    fromAddress = sender?.from_address || legacy.fromAddress;
    // 11.1 Reply-to: override -> category.reply_to -> sender.reply_to -> legacy replyTo
    resolvedReplyTo =
      overrides?.replyTo ??
      category?.reply_to ??
      sender?.reply_to ??
      legacy.replyTo ??
      undefined;
    footerAddress = legacy.footerAddress;
  } else {
    fromName = sender?.from_name || projectConfig.brand.wordmark || "Bydel";
    fromAddress = sender?.from_address || "news@example.com";
    resolvedReplyTo = overrides?.replyTo ?? category?.reply_to ?? sender?.reply_to ?? undefined;
    footerAddress = projectConfig.brand.footer_address || "Example Ltd, City, Country";
  }

  // 7.8 Connection: override -> sender.connection_id -> project.defaults.connection_id -> instance default
  const connectionRow = await resolveConnectionRow(env, {
    senderConnectionId: overrides?.connectionId ?? sender?.connection_id ?? null,
    projectConnectionId: projectConfig.defaults.connection_id ?? null,
  });

  const adapter = getAdapter(connectionRow.adapter);
  if (!adapter) {
    throw new Error(`unknown_adapter:${connectionRow.adapter}`);
  }

  // 7.3: if adapter lacks replyTo capability, drop reply-to cleanly.
  const effectiveReplyTo = adapter.capabilities.replyTo ? resolvedReplyTo : undefined;

  return {
    projectId,
    projectConfig,
    categoryId,
    categoryType,
    categoryPriority,
    adapterPriority: mapAdapterPriority(categoryPriority),
    categoryDailyShare: category?.daily_share ?? null,
    senderId: sender?.id ?? senderId,
    from: `${fromName} <${fromAddress}>`,
    replyTo: effectiveReplyTo,
    route: sender?.route ?? undefined,
    connectionRow,
    adapter,
    footerAddress,
    unsubscribeMailto: projectConfig.unsubscribe_mailto || "unsubscribe@example.com",
  };
}
