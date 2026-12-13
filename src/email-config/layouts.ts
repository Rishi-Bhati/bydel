/**
 * Email layouts: placeholder validation, HTML-escaping renderer, built-in plain fallback (11.1, 11.3),
 * and rule 11.4.1 enforcement ({{unsubscribe_url}} + {{footer_address}} for topic/important).
 */
import type { Env } from "../env";
import { now } from "../env";
import { parseProjectConfig } from "../config";
import {
  getProject,
  recordConfigHistory,
  scope,
  type CategoryType,
  type LayoutRow,
} from "../data";
import { checkNonConfigurableOverrides, type SafetyProblem } from "./safety";

const ID_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PLACEHOLDER_RE = /\{\{([^}]*)\}\}/g;

export const ALLOWED_LAYOUT_PLACEHOLDERS = new Set([
  "content",
  "subject",
  "preheader",
  "unsubscribe_url",
  "manage_url",
  "topic_unsubscribe_url",
  "confirm_url",
  "footer_address",
  "test_banner",
  "brand.wordmark",
  "brand.accent",
  "brand.logo_url",
  "brand.site_url",
  "brand.privacy_url",
  "brand.footer_address",
  "subscriber.email",
  "subscriber.name",
  "subscriber.channel",
  "category.id",
  "category.label",
  "category.description",
]);

/** Placeholders whose values are already safe internal HTML when injected into HTML layouts. */
const RAW_HTML_PLACEHOLDERS = new Set(["content", "test_banner"]);

/** Built-in plain layout (table 11.1 row 5 instance fallback). */
export const BUILTIN_PLAIN_LAYOUT: Omit<LayoutRow, "project_id" | "updated_at"> = {
  id: "__builtin_plain__",
  name: "Built-in plain layout",
  html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>{{subject}}</title></head>
<body style="margin:0;padding:24px;background:#f3f3f1;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;color:#2b2d31;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">{{preheader}}</div>
<div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e7e6e2;border-radius:8px;padding:28px 32px;">
<div style="font-size:18px;font-weight:600;color:#141518;border-bottom:1px solid #e7e6e2;padding-bottom:14px;margin-bottom:20px;">{{brand.wordmark}}</div>
{{test_banner}}
<div>{{content}}</div>
<div style="border-top:1px solid #e7e6e2;margin-top:24px;padding-top:14px;font-size:12.5px;line-height:1.6;color:#64686f;">
<a href="{{manage_url}}" style="color:#c2187a;">Manage preferences</a> &middot; <a href="{{unsubscribe_url}}" style="color:#c2187a;">Unsubscribe</a><br />
{{footer_address}}
</div>
</div>
</body></html>`,
  text: `{{brand.wordmark}}

{{content}}

—
Manage preferences: {{manage_url}}
Unsubscribe: {{unsubscribe_url}}
{{footer_address}}`,
};

/** Built-in clean system/transactional layout (no list unsubscribe links; rule 11.4.4). */
export const BUILTIN_SYSTEM_LAYOUT: Omit<LayoutRow, "project_id" | "updated_at"> = {
  id: "__builtin_system__",
  name: "Built-in system layout",
  html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>{{subject}}</title></head>
<body style="margin:0;padding:24px;background:#f3f3f1;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;color:#2b2d31;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">{{preheader}}</div>
<div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e7e6e2;border-radius:8px;padding:28px 32px;">
<div style="font-size:18px;font-weight:600;color:#141518;border-bottom:1px solid #e7e6e2;padding-bottom:14px;margin-bottom:20px;">{{brand.wordmark}}</div>
{{test_banner}}
<div>{{content}}</div>
<div style="border-top:1px solid #e7e6e2;margin-top:24px;padding-top:14px;font-size:12.5px;line-height:1.6;color:#64686f;">
{{footer_address}}
</div>
</div>
</body></html>`,
  text: `{{brand.wordmark}}

{{content}}

—
{{footer_address}}`,
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Extract all placeholder names inside {{...}} tokens (trimmed). */
export function extractPlaceholders(input: string): string[] {
  const found: string[] = [];
  let match: RegExpExecArray | null;
  PLACEHOLDER_RE.lastIndex = 0;
  while ((match = PLACEHOLDER_RE.exec(input)) !== null) {
    found.push((match[1] ?? "").trim());
  }
  return found;
}

/** Validate placeholders in any string against an allowlist. */
export function findUnknownPlaceholders(input: string, allowlist: Set<string>): string[] {
  const unknown: string[] = [];
  for (const name of extractPlaceholders(input)) {
    if (!name || !allowlist.has(name)) {
      if (!unknown.includes(name || "(empty)")) unknown.push(name || "(empty)");
    }
  }
  return unknown;
}

export function validateLayoutContent(
  html: string,
  text: string,
  opts: { requireUnsubscribeAndFooter?: boolean } = {},
): SafetyProblem[] {
  const problems: SafetyProblem[] = [];

  if (!html.trim()) {
    problems.push({ code: "html_required", field: "html", message: "Layout HTML must not be empty." });
  }
  if (!text.trim()) {
    problems.push({ code: "text_required", field: "text", message: "Layout plain text must not be empty." });
  }

  for (const unknown of findUnknownPlaceholders(html, ALLOWED_LAYOUT_PLACEHOLDERS)) {
    problems.push({
      code: "unknown_placeholder",
      field: "html",
      message: `Unknown placeholder '{{${unknown}}}' in HTML layout (section 11.3).`,
    });
  }
  for (const unknown of findUnknownPlaceholders(text, ALLOWED_LAYOUT_PLACEHOLDERS)) {
    problems.push({
      code: "unknown_placeholder",
      field: "text",
      message: `Unknown placeholder '{{${unknown}}}' in text layout (section 11.3).`,
    });
  }

  const htmlTokens = new Set(extractPlaceholders(html));
  const textTokens = new Set(extractPlaceholders(text));

  if (html.trim() && !htmlTokens.has("content")) {
    problems.push({
      code: "missing_content_placeholder",
      field: "html",
      message: "HTML layout must contain {{content}}.",
    });
  }
  if (text.trim() && !textTokens.has("content")) {
    problems.push({
      code: "missing_content_placeholder",
      field: "text",
      message: "Text layout must contain {{content}}.",
    });
  }

  // Rule 11.4.1: topic and important layouts MUST contain {{unsubscribe_url}} and {{footer_address}}.
  if (opts.requireUnsubscribeAndFooter) {
    if (!htmlTokens.has("unsubscribe_url") || !textTokens.has("unsubscribe_url")) {
      problems.push({
        code: "layout_missing_required_placeholders",
        field: !htmlTokens.has("unsubscribe_url") ? "html" : "text",
        message:
          "Layouts used by topic or important categories must contain {{unsubscribe_url}} in both HTML and text (rule 11.4.1).",
      });
    }
    if (!htmlTokens.has("footer_address") || !textTokens.has("footer_address")) {
      problems.push({
        code: "layout_missing_required_placeholders",
        field: !htmlTokens.has("footer_address") ? "html" : "text",
        message:
          "Layouts used by topic or important categories must contain {{footer_address}} in both HTML and text (rule 11.4.1).",
      });
    }
  }

  return problems;
}

/** Rule 11.4.1 check for a layout against a specific category type. */
export function validateLayoutForCategoryType(
  layout: Pick<LayoutRow, "html" | "text">,
  categoryType: CategoryType,
): SafetyProblem[] {
  const requiresUnsub = categoryType === "topic" || categoryType === "important";
  return validateLayoutContent(layout.html, layout.text, {
    requireUnsubscribeAndFooter: requiresUnsub,
  });
}

export interface LayoutRenderVars {
  contentHtml: string;
  contentText: string;
  subject?: string;
  preheader?: string;
  unsubscribeUrl?: string;
  manageUrl?: string;
  topicUnsubscribeUrl?: string;
  confirmUrl?: string;
  footerAddress: string;
  testBannerHtml?: string;
  testBannerText?: string;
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

function buildVarMap(vars: LayoutRenderVars, mode: "html" | "text"): Record<string, string> {
  return {
    content: mode === "html" ? vars.contentHtml : vars.contentText,
    subject: vars.subject ?? "",
    preheader: vars.preheader ?? "",
    unsubscribe_url: vars.unsubscribeUrl ?? "",
    manage_url: vars.manageUrl ?? "",
    topic_unsubscribe_url: vars.topicUnsubscribeUrl ?? vars.unsubscribeUrl ?? "",
    confirm_url: vars.confirmUrl ?? "",
    footer_address: vars.footerAddress,
    test_banner: mode === "html" ? (vars.testBannerHtml ?? "") : (vars.testBannerText ?? ""),
    "brand.wordmark": vars.brand?.wordmark ?? "Bydel",
    "brand.accent": vars.brand?.accent ?? "#3a5aff",
    "brand.logo_url": vars.brand?.logo_url ?? "",
    "brand.site_url": vars.brand?.site_url ?? "https://example.com",
    "brand.privacy_url": vars.brand?.privacy_url ?? "",
    "brand.footer_address": vars.brand?.footer_address ?? vars.footerAddress,
    "subscriber.email": vars.subscriber?.email ?? "",
    "subscriber.name": vars.subscriber?.name ?? "",
    "subscriber.channel": vars.subscriber?.channel ?? "",
    "category.id": vars.category?.id ?? "",
    "category.label": vars.category?.label ?? "",
    "category.description": vars.category?.description ?? "",
  };
}

/**
 * Render an HTML + text layout with placeholder substitution.
 * Escapes all values by default in HTML (except already-sanitized `content` and `test_banner`).
 * Throws if an unknown placeholder is encountered.
 */
export function renderLayout(
  layout: Pick<LayoutRow, "html" | "text">,
  vars: LayoutRenderVars,
): { html: string; text: string } {
  const unknownHtml = findUnknownPlaceholders(layout.html, ALLOWED_LAYOUT_PLACEHOLDERS);
  const unknownText = findUnknownPlaceholders(layout.text, ALLOWED_LAYOUT_PLACEHOLDERS);
  if (unknownHtml.length || unknownText.length) {
    throw new Error(`unknown_placeholder:${[...unknownHtml, ...unknownText].join(",")}`);
  }

  const htmlMap = buildVarMap(vars, "html");
  const textMap = buildVarMap(vars, "text");

  const html = layout.html.replace(PLACEHOLDER_RE, (_m, rawName: string) => {
    const key = rawName.trim();
    const val = htmlMap[key] ?? "";
    return RAW_HTML_PLACEHOLDERS.has(key) ? val : escapeHtml(val);
  });

  const text = layout.text.replace(PLACEHOLDER_RE, (_m, rawName: string) => {
    const key = rawName.trim();
    return textMap[key] ?? "";
  });

  return { html, text };
}

export interface CreateLayoutInput {
  id: string;
  name: string;
  html: string;
  text: string;
  requireUnsubscribeAndFooter?: boolean;
  [key: string]: unknown;
}

export async function createValidatedLayout(
  env: Env,
  projectId: string,
  input: CreateLayoutInput,
): Promise<{ ok: true; layout: LayoutRow } | { ok: false; problems: SafetyProblem[] }> {
  const problems: SafetyProblem[] = [...checkNonConfigurableOverrides(input)];
  if (!ID_SLUG_RE.test(input.id)) {
    problems.push({ code: "invalid_id", field: "id", message: "Layout id must be a valid slug." });
  }
  if (!input.name.trim() || input.name.trim().length > 100) {
    problems.push({ code: "invalid_name", field: "name", message: "Layout name must be 1-100 characters." });
  }
  problems.push(
    ...validateLayoutContent(input.html, input.text, {
      requireUnsubscribeAndFooter: input.requireUnsubscribeAndFooter,
    }),
  );
  if (problems.length) return { ok: false, problems };

  const db = scope(env, projectId);
  if (await db.getLayout(input.id)) {
    return {
      ok: false,
      problems: [{ code: "already_exists", field: "id", message: `Layout '${input.id}' already exists.` }],
    };
  }

  const at = now();
  await db.createLayout({
    id: input.id,
    name: input.name.trim(),
    html: input.html,
    text: input.text,
    at,
  });
  const created = (await db.getLayout(input.id))!;
  await recordConfigHistory(env, {
    projectId,
    entity: "layout",
    entityId: created.id,
    before: null,
    after: created,
    changedAt: at,
  });
  return { ok: true, layout: created };
}

export async function updateValidatedLayout(
  env: Env,
  projectId: string,
  id: string,
  patch: { name?: string; html?: string; text?: string; [key: string]: unknown },
): Promise<{ ok: true; layout: LayoutRow } | { ok: false; notFound?: boolean; problems: SafetyProblem[] }> {
  const nonConf = checkNonConfigurableOverrides(patch);
  if (nonConf.length) return { ok: false, problems: nonConf };

  const db = scope(env, projectId);
  const existing = await db.getLayout(id);
  if (!existing) {
    return {
      ok: false,
      notFound: true,
      problems: [{ code: "not_found", field: "id", message: "Layout not found." }],
    };
  }

  const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
  const nextHtml = patch.html !== undefined ? patch.html : existing.html;
  const nextText = patch.text !== undefined ? patch.text : existing.text;

  // Check if any topic or important category uses this layout directly or inherits it as project default.
  const [projectRow, categories] = await Promise.all([getProject(env, projectId), db.listCategories()]);
  const projectConfig = parseProjectConfig(projectRow?.config ?? "{}");
  const isProjectDefault = projectConfig.defaults.layout_id === id;
  const usedByListCategory = categories.some(
    (c) =>
      (c.type === "topic" || c.type === "important") &&
      (c.layout_id === id || (c.layout_id === null && isProjectDefault)),
  );

  const problems: SafetyProblem[] = [];
  if (!nextName || nextName.length > 100) {
    problems.push({ code: "invalid_name", field: "name", message: "Layout name must be 1-100 characters." });
  }
  problems.push(
    ...validateLayoutContent(nextHtml, nextText, {
      requireUnsubscribeAndFooter: usedByListCategory,
    }),
  );
  if (problems.length) return { ok: false, problems };

  const at = now();
  const updated = (await db.updateLayout(id, {
    name: nextName,
    html: nextHtml,
    text: nextText,
    at,
  }))!;

  await recordConfigHistory(env, {
    projectId,
    entity: "layout",
    entityId: id,
    before: existing,
    after: updated,
    changedAt: at,
  });
  return { ok: true, layout: updated };
}

export async function deleteValidatedLayout(
  env: Env,
  projectId: string,
  id: string,
): Promise<{ ok: true } | { ok: false; notFound?: boolean; problems: SafetyProblem[] }> {
  const db = scope(env, projectId);
  const existing = await db.getLayout(id);
  if (!existing) {
    return {
      ok: false,
      notFound: true,
      problems: [{ code: "not_found", field: "id", message: "Layout not found." }],
    };
  }

  const [projectRow, categories] = await Promise.all([getProject(env, projectId), db.listCategories()]);
  const projectConfig = parseProjectConfig(projectRow?.config ?? "{}");
  if (projectConfig.defaults.layout_id === id) {
    return {
      ok: false,
      problems: [{ code: "layout_in_use", field: "id", message: "Cannot delete the project's default layout." }],
    };
  }
  const referencing = categories.find((c) => c.layout_id === id);
  if (referencing) {
    return {
      ok: false,
      problems: [
        {
          code: "layout_in_use",
          field: "id",
          message: `Layout is in use by category '${referencing.id}'.`,
        },
      ],
    };
  }

  await db.deleteLayout(id);
  await recordConfigHistory(env, {
    projectId,
    entity: "layout",
    entityId: id,
    before: existing,
    after: null,
  });
  return { ok: true };
}
