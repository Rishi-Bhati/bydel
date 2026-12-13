/**
 * Markdown email templates per category (design/11-email-config.md section 11.3).
 * Rejects unknown placeholders and renders subject, preheader, and Markdown body safely.
 */
import type { Env } from "../env";
import { now } from "../env";
import { LIMITS, recordConfigHistory, scope, type TemplateRow } from "../data";
import { oneLine } from "../markdown";
import { ALLOWED_LAYOUT_PLACEHOLDERS, findUnknownPlaceholders } from "./layouts";
import { checkNonConfigurableOverrides, type SafetyProblem } from "./safety";

const PLACEHOLDER_RE = /\{\{([^}]*)\}\}/g;

export const ALLOWED_TEMPLATE_PLACEHOLDERS = new Set(
  [...ALLOWED_LAYOUT_PLACEHOLDERS].filter((k) => k !== "content" && k !== "test_banner"),
);

export function validateTemplateContent(
  subject: string,
  preheader: string,
  bodyMd: string,
): SafetyProblem[] {
  const problems: SafetyProblem[] = [];

  if (!subject.trim()) {
    problems.push({ code: "subject_required", field: "subject", message: "Template subject is required." });
  } else if (subject.length > LIMITS.subject) {
    problems.push({
      code: "subject_too_long",
      field: "subject",
      message: `Template subject must be at most ${LIMITS.subject} characters.`,
    });
  }

  if (preheader.length > LIMITS.preview) {
    problems.push({
      code: "preheader_too_long",
      field: "preheader",
      message: `Template preheader must be at most ${LIMITS.preview} characters.`,
    });
  }

  if (bodyMd.length > LIMITS.body) {
    problems.push({
      code: "body_too_long",
      field: "body_md",
      message: `Template body must be at most ${LIMITS.body} characters.`,
    });
  }

  for (const unknown of findUnknownPlaceholders(subject, ALLOWED_TEMPLATE_PLACEHOLDERS)) {
    problems.push({
      code: "unknown_placeholder",
      field: "subject",
      message: `Unknown placeholder '{{${unknown}}}' in template subject.`,
    });
  }
  for (const unknown of findUnknownPlaceholders(preheader, ALLOWED_TEMPLATE_PLACEHOLDERS)) {
    problems.push({
      code: "unknown_placeholder",
      field: "preheader",
      message: `Unknown placeholder '{{${unknown}}}' in template preheader.`,
    });
  }
  for (const unknown of findUnknownPlaceholders(bodyMd, ALLOWED_TEMPLATE_PLACEHOLDERS)) {
    problems.push({
      code: "unknown_placeholder",
      field: "body_md",
      message: `Unknown placeholder '{{${unknown}}}' in template body.`,
    });
  }

  return problems;
}

export interface TemplateRenderVars {
  unsubscribeUrl?: string;
  manageUrl?: string;
  topicUnsubscribeUrl?: string;
  confirmUrl?: string;
  footerAddress?: string;
  brand?: {
    wordmark?: string;
    accent?: string;
    logo_url?: string | null;
    site_url?: string;
    privacy_url?: string | null;
    footer_address?: string;
  };
  subscriber?: {
    email?: string;
    name?: string | null;
    channel?: string;
  };
  category?: {
    id?: string;
    label?: string;
    description?: string;
  };
}

function interpolateTemplateText(raw: string, map: Record<string, string>): string {
  return raw.replace(PLACEHOLDER_RE, (_m, rawName: string) => {
    const key = rawName.trim();
    return map[key] ?? "";
  });
}

export function renderTemplate(
  template: Pick<TemplateRow, "subject" | "preheader" | "body_md">,
  vars: TemplateRenderVars,
): { subject: string; preheader: string; bodyMd: string } {
  const problems = validateTemplateContent(template.subject, template.preheader, template.body_md);
  const unknown = problems.find((p) => p.code === "unknown_placeholder");
  if (unknown) {
    throw new Error(`unknown_placeholder:${unknown.message}`);
  }

  const map: Record<string, string> = {
    unsubscribe_url: vars.unsubscribeUrl ?? "",
    manage_url: vars.manageUrl ?? "",
    topic_unsubscribe_url: vars.topicUnsubscribeUrl ?? vars.unsubscribeUrl ?? "",
    confirm_url: vars.confirmUrl ?? "",
    footer_address: vars.footerAddress ?? vars.brand?.footer_address ?? "",
    "brand.wordmark": vars.brand?.wordmark ?? "Bydel",
    "brand.accent": vars.brand?.accent ?? "#3a5aff",
    "brand.logo_url": vars.brand?.logo_url ?? "",
    "brand.site_url": vars.brand?.site_url ?? "https://example.com",
    "brand.privacy_url": vars.brand?.privacy_url ?? "",
    "brand.footer_address": vars.brand?.footer_address ?? vars.footerAddress ?? "",
    "subscriber.email": vars.subscriber?.email ?? "",
    "subscriber.name": vars.subscriber?.name ?? "",
    "subscriber.channel": vars.subscriber?.channel ?? "",
    "category.id": vars.category?.id ?? "",
    "category.label": vars.category?.label ?? "",
    "category.description": vars.category?.description ?? "",
  };

  return {
    subject: oneLine(interpolateTemplateText(template.subject, map), LIMITS.subject),
    preheader: oneLine(interpolateTemplateText(template.preheader, map), LIMITS.preview),
    bodyMd: interpolateTemplateText(template.body_md, map),
  };
}

export interface UpsertTemplateInput {
  categoryId: string;
  subject: string;
  preheader?: string;
  bodyMd: string;
  [key: string]: unknown;
}

export async function upsertValidatedTemplate(
  env: Env,
  projectId: string,
  input: UpsertTemplateInput,
): Promise<{ ok: true; template: TemplateRow } | { ok: false; notFound?: boolean; problems: SafetyProblem[] }> {
  const nonConf = checkNonConfigurableOverrides(input);
  if (nonConf.length) return { ok: false, problems: nonConf };

  const db = scope(env, projectId);
  const category = await db.getCategory(input.categoryId);
  if (!category) {
    return {
      ok: false,
      notFound: true,
      problems: [{ code: "category_not_found", field: "category_id", message: "Category not found." }],
    };
  }

  const subject = oneLine(input.subject, LIMITS.subject);
  const preheader = oneLine(input.preheader ?? "", LIMITS.preview);
  const bodyMd = input.bodyMd;
  const problems = validateTemplateContent(subject, preheader, bodyMd);
  if (problems.length) return { ok: false, problems };

  const before = await db.getTemplate(input.categoryId);
  const at = now();
  const saved = await db.upsertTemplate({
    categoryId: input.categoryId,
    subject,
    preheader,
    bodyMd,
    at,
  });

  await recordConfigHistory(env, {
    projectId,
    entity: "template",
    entityId: input.categoryId,
    before,
    after: saved,
    changedAt: at,
  });
  return { ok: true, template: saved };
}

export async function deleteValidatedTemplate(
  env: Env,
  projectId: string,
  categoryId: string,
): Promise<{ ok: true } | { ok: false; notFound?: boolean }> {
  const db = scope(env, projectId);
  const before = await db.getTemplate(categoryId);
  if (!before) return { ok: false, notFound: true };
  await db.deleteTemplate(categoryId);
  await recordConfigHistory(env, {
    projectId,
    entity: "template",
    entityId: categoryId,
    before,
    after: null,
  });
  return { ok: true };
}
