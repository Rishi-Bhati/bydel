/**
 * Delivery target resolution (design 11.1 + 7.8):
 * Delegates to `resolveEmailConfig` for the full 5-row lookup order with provenance,
 * and maps it to the delivery pipeline's `ResolvedDeliveryTarget`.
 */
import type { Env } from "../env";
import type { ProjectConfig } from "../config";
import type { Adapter, Priority as AdapterPriority } from "../adapters/types";
import {
  DEFAULT_PROJECT_ID,
  type CategoryType,
  type ConnectionRow,
  type LayoutRow,
  type Priority,
  type SenderRow,
} from "../data";
import {
  resolveEmailConfig,
  type ConfigSource,
  type ResolvedEmailConfig,
} from "../email-config";
import { mailConfig } from "../settings";

export interface ResolvedDeliveryTarget {
  projectId: string;
  projectConfig: ProjectConfig;
  categoryId: string;
  categoryType: CategoryType;
  categoryPriority: Priority;
  adapterPriority: AdapterPriority;
  categoryDailyShare: number | null;
  categoryLabel: string;
  categoryDescription: string;
  senderId: string;
  senderRow: SenderRow | null;
  senderSource: ConfigSource;
  from: string;
  replyTo?: string;
  route?: string;
  connectionRow: ConnectionRow;
  adapter: Adapter;
  layout: Pick<LayoutRow, "id" | "name" | "html" | "text">;
  layoutSource: ConfigSource;
  footerAddress: string;
  /** The project's own unsubscribe address, or null when it has none. */
  unsubscribeMailto: string | null;
  emailConfig: ResolvedEmailConfig;
}

function mapAdapterPriority(p: Priority): AdapterPriority {
  if (p === "immediate") return "high";
  if (p === "bulk") return "bulk";
  return "normal";
}

export async function resolveDeliveryTarget(
  env: Env,
  projectId: string,
  categoryId: string,
  overrides?: { replyTo?: string; connectionId?: string; campaignLayoutId?: string | null },
): Promise<ResolvedDeliveryTarget> {
  const emailConfig = await resolveEmailConfig(env, projectId, categoryId, {
    campaignLayoutId: overrides?.campaignLayoutId ?? null,
    replyToOverride: overrides?.replyTo ?? null,
    connectionIdOverride: overrides?.connectionId ?? null,
  });

  const sender = emailConfig.sender.value;
  let fromName: string;
  let fromAddress: string;
  let resolvedReplyTo: string | undefined = emailConfig.replyTo.effectiveValue ?? undefined;
  let footerAddress: string;

  if (projectId === DEFAULT_PROJECT_ID) {
    const legacy = await mailConfig(env);
    fromName = sender?.from_name || legacy.fromName;
    fromAddress = sender?.from_address || legacy.fromAddress;
    if (!resolvedReplyTo && emailConfig.replyTo.source === "none" && emailConfig.adapter.capabilities.replyTo) {
      resolvedReplyTo = legacy.replyTo ?? undefined;
    }
    footerAddress = legacy.footerAddress;
  } else {
    fromName = sender?.from_name || emailConfig.projectConfig.brand.wordmark || "Bydel";
    fromAddress = sender?.from_address || "";
    footerAddress = emailConfig.projectConfig.brand.footer_address || "Example Ltd, City, Country";
  }

  return {
    projectId,
    projectConfig: emailConfig.projectConfig,
    categoryId,
    categoryType: emailConfig.categoryType,
    categoryPriority: emailConfig.categoryPriority,
    adapterPriority: mapAdapterPriority(emailConfig.categoryPriority),
    categoryDailyShare: emailConfig.category?.daily_share ?? null,
    categoryLabel: emailConfig.category?.label ?? categoryId,
    categoryDescription: emailConfig.category?.description ?? "",
    senderId: sender?.id ?? emailConfig.projectConfig.defaults.sender_id ?? "default",
    senderRow: sender,
    senderSource: emailConfig.sender.source,
    from: fromAddress ? `${fromName} <${fromAddress}>` : "",
    replyTo: resolvedReplyTo,
    route: emailConfig.route.value ?? undefined,
    connectionRow: emailConfig.connection.value,
    adapter: emailConfig.adapter,
    layout: emailConfig.layout.value,
    layoutSource: emailConfig.layout.source,
    footerAddress,
    unsubscribeMailto: emailConfig.projectConfig.unsubscribe_mailto,
    emailConfig,
  };
}
