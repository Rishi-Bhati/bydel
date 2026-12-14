/**
 * Markdown email templates per category (design/11-email-config.md section 11.3).
 * Rejects unknown placeholders and renders subject, preheader, and Markdown body safely.
 */
import type { Env } from "../env";
import { now } from "../env";
import { LIMITS, recordConfigHistory, scope, type TemplateRow } from "../data";
import { oneLine, renderMarkdown } from "../markdown";
import { ALLOWED_LAYOUT_PLACEHOLDERS, findUnknownPlaceholders } from "./layouts";
import { checkNonConfigurableOverrides, type SafetyProblem } from "./safety";

const PLACEHOLDER_RE = /\{\{([^}]*)\}\}/g;
const VAR_PLACEHOLDER_RE = /^vars\.[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/;

export const ALLOWED_TEMPLATE_PLACEHOLDERS = new Set(
  [...ALLOWED_LAYOUT_PLACEHOLDERS].filter((k) => k !== "content" && k !== "test_banner"),
);

function findUnknownTemplatePlaceholders(input: string, allowVars: boolean): string[] {
  const unknown = findUnknownPlaceholders(input, ALLOWED_TEMPLATE_PLACEHOLDERS);
  if (!allowVars) return unknown;
  return unknown.filter((name) => !VAR_PLACEHOLDER_RE.test(name));
}

export function validateTemplateContent(
  subject: string,
  preheader: string,
  bodyMd: string,
  opts: { allowVars?: boolean } = {},
): SafetyProblem[] {
  const allowVars = Boolean(opts.allowVars);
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

  for (const unknown of findUnknownTemplatePlaceholders(subject, allowVars)) {
    problems.push({
      code: "unknown_placeholder",
      field: "subject",
      message: `Unknown placeholder '{{${unknown}}}' in template subject.`,
    });
  }
  for (const unknown of findUnknownTemplatePlaceholders(preheader, allowVars)) {
    problems.push({
      code: "unknown_placeholder",
      field: "preheader",
      message: `Unknown placeholder '{{${unknown}}}' in template preheader.`,
    });
  }
  for (const unknown of findUnknownTemplatePlaceholders(bodyMd, allowVars)) {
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
  /** Custom variables for transactional templates (`{{vars.<key>}}`). */
  vars?: Record<string, string>;
}

function escapeHtmlValue(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isUntrustedPlaceholder(key: string): boolean {
  return key.startsWith("subscriber.") || key.startsWith("vars.");
}

function interpolateTemplateText(raw: string, map: Record<string, string>): string {
  return raw.replace(PLACEHOLDER_RE, (_m, rawName: string) => {
    const key = rawName.trim();
    return map[key] ?? "";
  });
}

function renderTemplateMarkdownHtml(bodyMd: string, map: Record<string, string>): string {
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const sentinels: string[] = [];

  // 1. Explicit Markdown link URL slots `]({{key}})`: allow URL substitution (including
  //    transactional `{{vars.*}}` links like `[Reset]({{vars.reset_url}})`) while encoding
  //    `)` and whitespace so untrusted values cannot break out into arbitrary Markdown.
  const withLinkUrls = bodyMd.replace(/\]\(\s*\{\{([^}]*)\}\}\s*\)/g, (_m, rawName: string) => {
    const key = rawName.trim();
    const val = (map[key] ?? "").replace(/\)/g, "%29").replace(/\s+/g, "%20");
    return `](${val})`;
  });

  // 2. Replace untrusted placeholders (`subscriber.*`, `vars.*`) with inert alphanumeric
  //    sentinels before Markdown parsing so user/API values cannot inject links, headings,
  //    lists, or formatting into rendered HTML emails.
  const mdWithSentinels = withLinkUrls.replace(PLACEHOLDER_RE, (_m, rawName: string) => {
    const key = rawName.trim();
    const val = map[key] ?? "";
    if (!isUntrustedPlaceholder(key)) return val;
    const idx = sentinels.length;
    sentinels.push(escapeHtmlValue(val).replace(/\r\n?|\n/g, "<br />"));
    return `BYDELPH${nonce}X${idx}X`;
  });

  const rendered = renderMarkdown(mdWithSentinels);
  if (!sentinels.length) return rendered;
  const sentinelRe = new RegExp(`BYDELPH${nonce}X(\\d+)X`, "g");
  return rendered.replace(sentinelRe, (_m, idx: string) => sentinels[Number(idx)] ?? "");
}

export function renderTemplate(
  template: Pick<TemplateRow, "subject" | "preheader" | "body_md">,
  vars: TemplateRenderVars,
  opts: { allowVars?: boolean } = {},
): { subject: string; preheader: string; bodyMd: string; bodyHtml: string } {
  const allowVars = Boolean(opts.allowVars || vars.vars);
  const problems = validateTemplateContent(template.subject, template.preheader, template.body_md, { allowVars });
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

  if (vars.vars) {
    for (const [k, v] of Object.entries(vars.vars)) {
      map[`vars.${k}`] = v;
    }
  }

  return {
    subject: oneLine(interpolateTemplateText(template.subject, map), LIMITS.subject),
    preheader: oneLine(interpolateTemplateText(template.preheader, map), LIMITS.preview),
    bodyMd: interpolateTemplateText(template.body_md, map),
    bodyHtml: renderTemplateMarkdownHtml(template.body_md, map),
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
  const problems = validateTemplateContent(subject, preheader, bodyMd, {
    allowVars: category.type === "transactional",
  });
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
