/**
 * Email categories, category types, built-in system categories, and presets (design 11.2, 11.4).
 *
 * Category types: `topic`, `important`, `transactional`, `system`.
 * Built-in system categories (not deletable, every field editable):
 *   confirm, already_subscribed, welcome (off), preferences_saved (off), unsubscribed (off), test.
 * Default presets for a new project:
 *   Updates (topic, normal), Promotions (topic, bulk), Marketing (topic, bulk),
 *   Important (important, normal), Misc (topic, bulk).
 */
import type { Env } from "../env";
import { parseProjectConfig } from "../config";
import {
  getProject,
  normalizeEmail,
  recordConfigHistory,
  scope,
  type CategoryRow,
  type CategoryType,
  type Priority,
} from "../data";
import { oneLine } from "../markdown";
import { BUILTIN_PLAIN_LAYOUT, validateLayoutForCategoryType } from "./layouts";
import {
  checkNonConfigurableOverrides,
  IMPORTANT_WARNING_TEXT,
  type SafetyProblem,
} from "./safety";

const ID_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VALID_TYPES = new Set<CategoryType>(["system", "topic", "important", "transactional"]);
const VALID_PRIORITIES = new Set<Priority>(["immediate", "normal", "bulk"]);

export interface CategoryTypeRule {
  type: CategoryType;
  canOptOutIndividually: boolean;
  requiresListUnsubscribe: boolean;
  allowsCampaigns: boolean;
  allowsTransactionalApi: boolean;
  sentBy: "campaigns" | "project_api" | "bydel";
  warningText?: string;
}

export const CATEGORY_TYPE_RULES: Record<CategoryType, CategoryTypeRule> = {
  topic: {
    type: "topic",
    canOptOutIndividually: true,
    requiresListUnsubscribe: true,
    allowsCampaigns: true,
    allowsTransactionalApi: false,
    sentBy: "campaigns",
  },
  important: {
    type: "important",
    canOptOutIndividually: false,
    requiresListUnsubscribe: true,
    allowsCampaigns: true,
    allowsTransactionalApi: false,
    sentBy: "campaigns",
    warningText: IMPORTANT_WARNING_TEXT,
  },
  transactional: {
    type: "transactional",
    canOptOutIndividually: false,
    requiresListUnsubscribe: false,
    allowsCampaigns: false,
    allowsTransactionalApi: true,
    sentBy: "project_api",
  },
  system: {
    type: "system",
    canOptOutIndividually: false,
    requiresListUnsubscribe: false,
    allowsCampaigns: false,
    allowsTransactionalApi: false,
    sentBy: "bydel",
  },
};

export interface CategoryPresetSpec {
  id: string;
  type: CategoryType;
  label: string;
  description: string;
  enabled: boolean;
  defaultAudience: string | null;
  priority: Priority;
  builtin: boolean;
}

/** Built-in system categories per project (11.2: not deletable, every field editable). */
export const BUILTIN_SYSTEM_CATEGORIES: readonly CategoryPresetSpec[] = [
  {
    id: "confirm",
    type: "system",
    label: "Confirmation",
    description: "Double opt-in confirmation email",
    enabled: true,
    defaultAudience: null,
    priority: "immediate",
    builtin: true,
  },
  {
    id: "already_subscribed",
    type: "system",
    label: "Already subscribed",
    description: "Sent when an active subscriber signs up again",
    enabled: true,
    defaultAudience: null,
    priority: "immediate",
    builtin: true,
  },
  {
    id: "welcome",
    type: "system",
    label: "Welcome",
    description: "Welcome email after subscribing",
    enabled: false,
    defaultAudience: null,
    priority: "immediate",
    builtin: true,
  },
  {
    id: "preferences_saved",
    type: "system",
    label: "Preferences saved",
    description: "Confirmation after changing preferences",
    enabled: false,
    defaultAudience: null,
    priority: "immediate",
    builtin: true,
  },
  {
    id: "unsubscribed",
    type: "system",
    label: "Unsubscribed",
    description: "Confirmation after unsubscribing",
    enabled: false,
    defaultAudience: null,
    priority: "immediate",
    builtin: true,
  },
  {
    id: "test",
    type: "system",
    label: "Test",
    description: "Test emails sent from the admin",
    enabled: true,
    defaultAudience: null,
    priority: "immediate",
    builtin: true,
  },
] as const;

/** Standard presets for a new project (11.2 table). */
export const DEFAULT_CATEGORY_PRESETS: readonly CategoryPresetSpec[] = [
  {
    id: "updates",
    type: "topic",
    label: "Updates",
    description: "Product updates and news",
    enabled: true,
    defaultAudience: "all",
    priority: "normal",
    builtin: false,
  },
  {
    id: "promotions",
    type: "topic",
    label: "Promotions",
    description: "Offers and promotions",
    enabled: true,
    defaultAudience: "all",
    priority: "bulk",
    builtin: false,
  },
  {
    id: "marketing",
    type: "topic",
    label: "Marketing",
    description: "Marketing campaigns and announcements",
    enabled: true,
    defaultAudience: "all",
    priority: "bulk",
    builtin: false,
  },
  {
    id: "important",
    type: "important",
    label: "Important",
    description: "Security advisories, terms or privacy changes, and critical notices",
    enabled: true,
    defaultAudience: "all",
    priority: "normal",
    builtin: false,
  },
  {
    id: "misc",
    type: "topic",
    label: "Misc",
    description: "Occasional notes and miscellaneous updates",
    enabled: true,
    defaultAudience: "all",
    priority: "bulk",
    builtin: false,
  },
] as const;

/** Optional release presets for projects with releases (11.2). */
export const RELEASE_CATEGORY_PRESETS: readonly CategoryPresetSpec[] = [
  {
    id: "release",
    type: "topic",
    label: "Release",
    description: "New stable releases",
    enabled: true,
    defaultAudience: "all",
    priority: "normal",
    builtin: false,
  },
  {
    id: "beta_release",
    type: "topic",
    label: "Beta release",
    description: "Beta releases for testers",
    enabled: true,
    defaultAudience: "beta",
    priority: "normal",
    builtin: false,
  },
] as const;

const RELEASE_CATEGORY_ID_SET = new Set(RELEASE_CATEGORY_PRESETS.map((c) => c.id));

/** True when a project has at least one release category (`release` or `beta_release`). */
export function hasReleaseCategories(categories: readonly { id: string }[]): boolean {
  return categories.some((c) => RELEASE_CATEGORY_ID_SET.has(c.id));
}

/**
 * Seed a project's built-in system categories and chosen presets (idempotent: skips existing ids).
 */
export async function seedProjectCategories(
  env: Env,
  projectId: string,
  opts: {
    presetIds?: string[];
    includeReleasePresets?: boolean;
  } = {},
): Promise<CategoryRow[]> {
  const db = scope(env, projectId);
  const existing = new Set((await db.listCategories()).map((c) => c.id));

  const presetsToSeed: CategoryPresetSpec[] = [...BUILTIN_SYSTEM_CATEGORIES];
  const chosenPresets = opts.presetIds
    ? DEFAULT_CATEGORY_PRESETS.filter((p) => opts.presetIds!.includes(p.id))
    : [...DEFAULT_CATEGORY_PRESETS];
  presetsToSeed.push(...chosenPresets);
  if (opts.includeReleasePresets) {
    presetsToSeed.push(...RELEASE_CATEGORY_PRESETS);
  }

  for (const spec of presetsToSeed) {
    if (existing.has(spec.id)) continue;
    await db.createCategory({
      id: spec.id,
      type: spec.type,
      label: spec.label,
      description: spec.description,
      enabled: spec.enabled,
      defaultAudience: spec.defaultAudience,
      priority: spec.priority,
      builtin: spec.builtin,
    });
  }

  return db.listCategories();
}

export interface CreateCategoryInput {
  id: string;
  type: CategoryType;
  label: string;
  description?: string;
  enabled?: boolean;
  senderId?: string | null;
  replyTo?: string | null;
  layoutId?: string | null;
  defaultAudience?: string | null;
  dailyShare?: number | null;
  priority?: Priority;
  [key: string]: unknown;
}

export interface UpdateCategoryInput {
  type?: CategoryType;
  label?: string;
  description?: string;
  enabled?: boolean;
  senderId?: string | null;
  replyTo?: string | null;
  layoutId?: string | null;
  defaultAudience?: string | null;
  dailyShare?: number | null;
  priority?: Priority;
  [key: string]: unknown;
}

export async function createValidatedCategory(
  env: Env,
  projectId: string,
  input: CreateCategoryInput,
): Promise<
  | { ok: true; category: CategoryRow; warning?: string }
  | { ok: false; problems: SafetyProblem[] }
> {
  const problems: SafetyProblem[] = [...checkNonConfigurableOverrides(input)];

  if (!ID_SLUG_RE.test(input.id)) {
    problems.push({ code: "invalid_id", field: "id", message: "Category id must be a valid slug." });
  }
  if (!VALID_TYPES.has(input.type)) {
    problems.push({ code: "invalid_type", field: "type", message: "Category type must be topic, important, transactional, or system." });
  } else if (input.type === "system") {
    problems.push({
      code: "system_category_builtin_only",
      field: "type",
      message: "Custom categories cannot have type 'system'; system categories are built-in per project.",
    });
  }

  const label = oneLine(input.label, 100);
  if (!label) {
    problems.push({ code: "invalid_label", field: "label", message: "Category label is required." });
  }

  const description = (input.description ?? "").trim().slice(0, 400);
  const priority: Priority =
    input.priority ?? (input.type === "transactional" ? "immediate" : "normal");
  if (!VALID_PRIORITIES.has(priority)) {
    problems.push({ code: "invalid_priority", field: "priority", message: "Priority must be immediate, normal, or bulk." });
  }

  let replyTo: string | null = null;
  if (input.replyTo !== undefined && input.replyTo !== null && input.replyTo !== "") {
    replyTo = normalizeEmail(input.replyTo);
    if (!replyTo) {
      problems.push({ code: "invalid_reply_to", field: "reply_to", message: "Reply-to must be a valid email or null." });
    }
  }

  let dailyShare: number | null = null;
  if (input.dailyShare !== undefined && input.dailyShare !== null) {
    if (!Number.isInteger(input.dailyShare) || input.dailyShare < 1 || input.dailyShare > 100_000) {
      problems.push({
        code: "invalid_daily_share",
        field: "daily_share",
        message: "daily_share must be an integer between 1 and 100000, or null.",
      });
    } else {
      dailyShare = input.dailyShare;
    }
  }

  const db = scope(env, projectId);
  if (await db.getCategory(input.id)) {
    problems.push({ code: "already_exists", field: "id", message: `Category '${input.id}' already exists.` });
  }

  const senderId = input.senderId && input.senderId.trim() ? input.senderId.trim() : null;
  if (senderId && !(await db.getSender(senderId))) {
    problems.push({
      code: "sender_not_found",
      field: "sender_id",
      message: `Sender '${senderId}' does not exist in this project.`,
    });
  }

  const layoutId = input.layoutId && input.layoutId.trim() ? input.layoutId.trim() : null;
  if (layoutId) {
    const layout = await db.getLayout(layoutId);
    if (!layout) {
      problems.push({
        code: "layout_not_found",
        field: "layout_id",
        message: `Layout '${layoutId}' does not exist in this project.`,
      });
    } else if (VALID_TYPES.has(input.type)) {
      problems.push(...validateLayoutForCategoryType(layout, input.type));
    }
  } else if (input.type === "topic" || input.type === "important") {
    // Validate inherited project default layout against rule 11.4.1 if present.
    const projectRow = await getProject(env, projectId);
    const projectConfig = parseProjectConfig(projectRow?.config ?? "{}");
    const defaultLayout = projectConfig.defaults.layout_id
      ? await db.getLayout(projectConfig.defaults.layout_id)
      : null;
    problems.push(...validateLayoutForCategoryType(defaultLayout ?? BUILTIN_PLAIN_LAYOUT, input.type));
  }

  if (problems.length) return { ok: false, problems };

  await db.createCategory({
    id: input.id,
    type: input.type,
    label,
    description,
    enabled: input.enabled ?? true,
    senderId,
    replyTo,
    layoutId,
    defaultAudience: input.defaultAudience ?? (input.type === "topic" || input.type === "important" ? "all" : null),
    dailyShare,
    priority,
    builtin: false,
  });

  const created = (await db.getCategory(input.id))!;
  await recordConfigHistory(env, {
    projectId,
    entity: "category",
    entityId: created.id,
    before: null,
    after: created,
  });

  return {
    ok: true,
    category: created,
    ...(created.type === "important" ? { warning: IMPORTANT_WARNING_TEXT } : {}),
  };
}

export type UpdateCategoryResult =
  | { ok: true; category: CategoryRow; warning?: string }
  | {
      ok: false;
      notFound?: boolean;
      confirmationRequired?: boolean;
      optedOutCount?: number;
      warning?: string;
      problems: SafetyProblem[];
    };

export async function updateValidatedCategory(
  env: Env,
  projectId: string,
  id: string,
  patch: UpdateCategoryInput,
  opts: { confirmTypeChange?: boolean } = {},
): Promise<UpdateCategoryResult> {
  const nonConf = checkNonConfigurableOverrides(patch);
  if (nonConf.length) return { ok: false, problems: nonConf };

  const db = scope(env, projectId);
  const existing = await db.getCategory(id);
  if (!existing) {
    return {
      ok: false,
      notFound: true,
      problems: [{ code: "not_found", field: "id", message: "Category not found." }],
    };
  }

  const problems: SafetyProblem[] = [];
  const nextType: CategoryType = patch.type ?? existing.type;

  if (!VALID_TYPES.has(nextType)) {
    problems.push({ code: "invalid_type", field: "type", message: "Invalid category type." });
  } else if (nextType !== existing.type) {
    if (existing.builtin === 1) {
      problems.push({
        code: "cannot_retype_builtin",
        field: "type",
        message: "Built-in system categories cannot change type.",
      });
    } else if (nextType === "system") {
      problems.push({
        code: "cannot_retype_to_system",
        field: "type",
        message: "Categories cannot be changed to type 'system'.",
      });
    } else if (
      (existing.type === "transactional" || nextType === "transactional") &&
      (await db.hasSentCampaignsForCategory(id))
    ) {
      // Section 11.2: a category with sent campaigns cannot become transactional, or the other way round.
      problems.push({
        code: "cannot_change_type_with_sent_campaigns",
        field: "type",
        message: "A category with sent campaigns cannot become transactional or vice versa (section 11.2).",
      });
    }
  }

  // Section 11.2 + rule 11.4.8: turning a `topic` into `important` asks for confirmation
  // and says how many people had turned it off ("N people turned this off. They will get it again.").
  if (
    problems.length === 0 &&
    existing.type === "topic" &&
    nextType === "important" &&
    !opts.confirmTypeChange
  ) {
    const optedOutCount = await db.countTopicOptOuts(id);
    const msg = `${optedOutCount} people turned this off. They will get it again.`;
    return {
      ok: false,
      confirmationRequired: true,
      optedOutCount,
      warning: IMPORTANT_WARNING_TEXT,
      problems: [
        {
          code: "confirmation_required",
          field: "type",
          message: msg,
        },
      ],
    };
  }

  const nextLabel = patch.label !== undefined ? oneLine(patch.label, 100) : existing.label;
  if (!nextLabel) {
    problems.push({ code: "invalid_label", field: "label", message: "Category label is required." });
  }

  const nextDescription =
    patch.description !== undefined ? patch.description.trim().slice(0, 400) : existing.description;

  const nextPriority = patch.priority ?? existing.priority;
  if (!VALID_PRIORITIES.has(nextPriority)) {
    problems.push({ code: "invalid_priority", field: "priority", message: "Invalid priority." });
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

  let nextSenderId = existing.sender_id;
  if (patch.senderId !== undefined) {
    if (patch.senderId === null || patch.senderId === "") {
      nextSenderId = null;
    } else if (!(await db.getSender(patch.senderId.trim()))) {
      problems.push({
        code: "sender_not_found",
        field: "sender_id",
        message: `Sender '${patch.senderId}' does not exist in this project.`,
      });
    } else {
      nextSenderId = patch.senderId.trim();
    }
  }

  let nextLayoutId = existing.layout_id;
  if (patch.layoutId !== undefined) {
    if (patch.layoutId === null || patch.layoutId === "") {
      nextLayoutId = null;
    } else {
      const layout = await db.getLayout(patch.layoutId.trim());
      if (!layout) {
        problems.push({
          code: "layout_not_found",
          field: "layout_id",
          message: `Layout '${patch.layoutId}' does not exist in this project.`,
        });
      } else {
        nextLayoutId = layout.id;
      }
    }
  }

  // Rule 11.4.1: validate effective layout if nextType is topic or important.
  if (nextType === "topic" || nextType === "important") {
    let effectiveLayout = nextLayoutId ? await db.getLayout(nextLayoutId) : null;
    if (!effectiveLayout && !nextLayoutId) {
      const projectRow = await getProject(env, projectId);
      const projectConfig = parseProjectConfig(projectRow?.config ?? "{}");
      effectiveLayout = projectConfig.defaults.layout_id
        ? await db.getLayout(projectConfig.defaults.layout_id)
        : null;
    }
    problems.push(...validateLayoutForCategoryType(effectiveLayout ?? BUILTIN_PLAIN_LAYOUT, nextType));
  }

  let nextDailyShare = existing.daily_share;
  if (patch.dailyShare !== undefined) {
    if (patch.dailyShare === null) {
      nextDailyShare = null;
    } else if (!Number.isInteger(patch.dailyShare) || patch.dailyShare < 1 || patch.dailyShare > 100_000) {
      problems.push({
        code: "invalid_daily_share",
        field: "daily_share",
        message: "daily_share must be an integer between 1 and 100000, or null.",
      });
    } else {
      nextDailyShare = patch.dailyShare;
    }
  }

  if (problems.length) return { ok: false, problems };

  const updated = (await db.updateCategory(id, {
    type: nextType,
    label: nextLabel,
    description: nextDescription,
    enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled === 1,
    senderId: nextSenderId,
    replyTo: nextReplyTo,
    layoutId: nextLayoutId,
    defaultAudience: patch.defaultAudience !== undefined ? patch.defaultAudience : existing.default_audience,
    dailyShare: nextDailyShare,
    priority: nextPriority,
  }))!;

  await recordConfigHistory(env, {
    projectId,
    entity: "category",
    entityId: id,
    before: existing,
    after: updated,
  });

  return {
    ok: true,
    category: updated,
    ...(nextType === "important" ? { warning: IMPORTANT_WARNING_TEXT } : {}),
  };
}

export async function deleteValidatedCategory(
  env: Env,
  projectId: string,
  id: string,
): Promise<{ ok: true } | { ok: false; notFound?: boolean; problems: SafetyProblem[] }> {
  const db = scope(env, projectId);
  const existing = await db.getCategory(id);
  if (!existing) {
    return {
      ok: false,
      notFound: true,
      problems: [{ code: "not_found", field: "id", message: "Category not found." }],
    };
  }
  if (existing.builtin === 1) {
    return {
      ok: false,
      problems: [
        {
          code: "cannot_delete_builtin",
          field: "id",
          message: `Built-in system category '${id}' cannot be deleted (section 11.2).`,
        },
      ],
    };
  }

  await db.deleteCategory(id);
  await recordConfigHistory(env, {
    projectId,
    entity: "category",
    entityId: id,
    before: existing,
    after: null,
  });
  return { ok: true };
}
