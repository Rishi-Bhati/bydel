/**
 * Email configuration lookup order (design/11-email-config.md section 11.1):
 *
 * | Setting    | 1. Campaign | 2. Category | 3. Sender       | 4. Project defaults   | 5. Instance defaults       |
 * | Sender     | —           | sender_id   | —               | defaults.sender_id    | none (must have a sender)  |
 * | Reply-to   | —           | reply_to    | reply_to        | —                     | —                          |
 * | Connection | —           | —           | connection_id   | defaults.connection_id| default connection         |
 * | Route      | —           | —           | route           | —                     | adapter default            |
 * | Layout     | layout_id   | layout_id   | —               | defaults.layout_id    | built-in plain layout      |
 *
 * Returns each resolved value AND where it came from (`source`), so the category screen
 * and delivery pipeline share one exact resolution truth.
 */
import type { Env } from "../env";
import { parseProjectConfig, type ProjectConfig } from "../config";
import { getAdapter } from "../adapters/registry";
import type { Adapter } from "../adapters/types";
import {
  getConnection,
  getProject,
  scope,
  type CategoryRow,
  type CategoryType,
  type ConnectionRow,
  type LayoutRow,
  type Priority,
  type SenderRow,
} from "../data";
import { resolveConnectionRow } from "../delivery/connections";
import { BUILTIN_PLAIN_LAYOUT, BUILTIN_SYSTEM_LAYOUT } from "./layouts";

export type ConfigSource =
  | "override"
  | "campaign"
  | "category"
  | "sender"
  | "project"
  | "instance"
  | "builtin"
  | "none";

export interface ResolvedValue<T> {
  value: T;
  source: ConfigSource;
}

export interface ResolvedEmailConfig {
  projectId: string;
  projectConfig: ProjectConfig;
  categoryId: string;
  category: CategoryRow | null;
  categoryType: CategoryType;
  categoryPriority: Priority;
  sender: ResolvedValue<SenderRow | null>;
  replyTo: ResolvedValue<string | null> & {
    effectiveValue: string | null;
    droppedByCapability: boolean;
  };
  connection: ResolvedValue<ConnectionRow>;
  adapter: Adapter;
  route: ResolvedValue<string | null>;
  layout: ResolvedValue<Pick<LayoutRow, "id" | "name" | "html" | "text">>;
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

export interface ResolveEmailConfigOptions {
  campaignLayoutId?: string | null;
  replyToOverride?: string | null;
  connectionIdOverride?: string | null;
}

export async function resolveEmailConfig(
  env: Env,
  projectId: string,
  categoryId: string,
  opts: ResolveEmailConfigOptions = {},
): Promise<ResolvedEmailConfig> {
  const projectRow = await getProject(env, projectId);
  const projectConfig = parseProjectConfig(projectRow?.config ?? "{}");
  const db = scope(env, projectId);

  const category = await db.getCategory(categoryId);
  const categoryType: CategoryType = category?.type ?? inferCategoryType(categoryId);
  const categoryPriority: Priority = category?.priority ?? inferPriority(categoryType);

  // --- Row 1: Sender (category.sender_id -> project.defaults.sender_id -> none) ---
  let senderRow: SenderRow | null = null;
  let senderSource: ConfigSource = "none";

  if (category?.sender_id) {
    senderRow = await db.getSender(category.sender_id);
    if (senderRow) senderSource = "category";
  }
  if (!senderRow && projectConfig.defaults.sender_id) {
    senderRow = await db.getSender(projectConfig.defaults.sender_id);
    if (senderRow) senderSource = "project";
  }

  // --- Row 3: Connection (override -> sender.connection_id -> project.defaults.connection_id -> instance default) ---
  let connectionSource: ConfigSource = "instance";
  let connectionRow: ConnectionRow | null = null;

  if (opts.connectionIdOverride) {
    const conn = await getConnection(env, opts.connectionIdOverride);
    if (conn) {
      connectionRow = conn;
      connectionSource = "override";
    }
  }
  if (!connectionRow && senderRow?.connection_id) {
    const conn = await getConnection(env, senderRow.connection_id);
    if (conn) {
      connectionRow = conn;
      connectionSource = "sender";
    }
  }
  if (!connectionRow && projectConfig.defaults.connection_id) {
    const conn = await getConnection(env, projectConfig.defaults.connection_id);
    if (conn) {
      connectionRow = conn;
      connectionSource = "project";
    }
  }
  if (!connectionRow) {
    connectionRow = await resolveConnectionRow(env, {});
    connectionSource = "instance";
  }

  const adapter = getAdapter(connectionRow.adapter);
  if (!adapter) {
    throw new Error(`unknown_adapter:${connectionRow.adapter}`);
  }

  // --- Row 2: Reply-to (override -> category.reply_to -> sender.reply_to -> none) ---
  let replyToValue: string | null = null;
  let replyToSource: ConfigSource = "none";
  if (opts.replyToOverride && opts.replyToOverride.trim()) {
    replyToValue = opts.replyToOverride.trim();
    replyToSource = "override";
  } else if (category?.reply_to && category.reply_to.trim()) {
    replyToValue = category.reply_to.trim();
    replyToSource = "category";
  } else if (senderRow?.reply_to && senderRow.reply_to.trim()) {
    replyToValue = senderRow.reply_to.trim();
    replyToSource = "sender";
  }

  const droppedByCapability = Boolean(replyToValue) && !adapter.capabilities.replyTo;
  const effectiveReplyTo = droppedByCapability ? null : replyToValue;

  // --- Row 4: Route (sender.route -> adapter default) ---
  const routeValue = senderRow?.route && senderRow.route.trim() ? senderRow.route.trim() : null;
  const routeSource: ConfigSource = routeValue ? "sender" : "instance";

  // --- Row 5: Layout (campaign.layout_id -> category.layout_id -> project.defaults.layout_id -> built-in plain layout) ---
  let layoutValue: Pick<LayoutRow, "id" | "name" | "html" | "text"> | null = null;
  let layoutSource: ConfigSource = "builtin";

  if (opts.campaignLayoutId) {
    const row = await db.getLayout(opts.campaignLayoutId);
    if (row) {
      layoutValue = row;
      layoutSource = "campaign";
    }
  }
  if (!layoutValue && category?.layout_id) {
    const row = await db.getLayout(category.layout_id);
    if (row) {
      layoutValue = row;
      layoutSource = "category";
    }
  }
  if (!layoutValue && projectConfig.defaults.layout_id) {
    const row = await db.getLayout(projectConfig.defaults.layout_id);
    if (row) {
      layoutValue = row;
      layoutSource = "project";
    }
  }
  if (!layoutValue) {
    layoutValue =
      categoryType === "system" || categoryType === "transactional"
        ? BUILTIN_SYSTEM_LAYOUT
        : BUILTIN_PLAIN_LAYOUT;
    layoutSource = "builtin";
  }

  return {
    projectId,
    projectConfig,
    categoryId,
    category,
    categoryType,
    categoryPriority,
    sender: { value: senderRow, source: senderSource },
    replyTo: {
      value: replyToValue,
      source: replyToSource,
      effectiveValue: effectiveReplyTo,
      droppedByCapability,
    },
    connection: { value: connectionRow, source: connectionSource },
    adapter,
    route: { value: routeValue, source: routeSource },
    layout: { value: layoutValue, source: layoutSource },
  };
}

/** Serialize resolved email config with provenance for admin API preview responses. */
export function summarizeResolvedConfig(resolved: ResolvedEmailConfig) {
  return {
    category_id: resolved.categoryId,
    category_type: resolved.categoryType,
    priority: resolved.categoryPriority,
    sender: {
      value: resolved.sender.value
        ? {
            id: resolved.sender.value.id,
            label: resolved.sender.value.label,
            from_name: resolved.sender.value.from_name,
            from_address: resolved.sender.value.from_address,
            check_status: resolved.sender.value.check_status,
          }
        : null,
      source: resolved.sender.source,
    },
    reply_to: {
      value: resolved.replyTo.value,
      effective_value: resolved.replyTo.effectiveValue,
      source: resolved.replyTo.source,
      dropped_by_capability: resolved.replyTo.droppedByCapability,
    },
    connection: {
      value: {
        id: resolved.connection.value.id,
        adapter: resolved.connection.value.adapter,
        label: resolved.connection.value.label,
        capabilities: resolved.adapter.capabilities,
      },
      source: resolved.connection.source,
    },
    route: resolved.route,
    layout: {
      value: { id: resolved.layout.value.id, name: resolved.layout.value.name },
      source: resolved.layout.source,
    },
  };
}
