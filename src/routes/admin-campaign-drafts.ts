/**
 * Product-updates hook: an approved release post becomes a draft campaign (design/22-cli-and-agents.md 22.5).
 *
 * Only creates drafts. Queueing, batching, test sends and cancellation stay on the admin-scoped campaign
 * routes, so a draft-scoped token can never send mail through this endpoint.
 */
import type { Env } from "../env";
import { now, uuid } from "../env";
import { LIMITS, getProject, scope, type CampaignRow, type CategoryType } from "../data";
import { IMPORTANT_WARNING_TEXT, checkCampaignCategoryAllowed } from "../email-config";
import { fail, json, readJson, str } from "../http";
import type { AdminPrincipal } from "../admin-scopes";
import { htmlToMarkdown } from "../campaign-drafts";

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0;
  } catch {
    return false;
  }
}

function draftResponse(campaign: CampaignRow, created: boolean, categoryType: CategoryType): Response {
  return json(
    {
      ok: true,
      created,
      id: campaign.id,
      campaign,
      ...(categoryType === "important" ? { warning: IMPORTANT_WARNING_TEXT } : {}),
    },
    created ? 201 : 200,
  );
}

export async function handleCampaignDraftAdmin(
  request: Request,
  env: Env,
  principal: AdminPrincipal,
  rest: string,
  method: string,
): Promise<Response | null> {
  if (rest !== "/campaign-drafts") return null;
  if (method !== "POST") return fail("method_not_allowed", 405);

  const body = await readJson(request);
  if (!body) return fail("invalid_body");

  const projectId = str(body.project, 32);
  if (!projectId) return fail("project_required");
  if (principal.projectId !== null && principal.projectId !== projectId) {
    return fail("project_forbidden", 403, {
      allowed_project: principal.projectId,
      requested_project: projectId,
    });
  }

  const project = await getProject(env, projectId);
  if (!project) return fail("unknown_project", 404);

  const db = scope(env, projectId);

  const categoryId = str(body.category ?? body.category_id, 64) || "updates";
  const category = await db.getCategory(categoryId);
  if (!category) return fail("category_not_found", 400);
  const catErr = checkCampaignCategoryAllowed(category.type);
  if (catErr) return fail(catErr.code, 400, { message: catErr.message });

  let layoutId: string | null = null;
  if (body.layout_id !== undefined && body.layout_id !== null && body.layout_id !== "") {
    const lid = str(body.layout_id, 64);
    if (!(await db.getLayout(lid))) return fail("layout_not_found", 400);
    layoutId = lid;
  }

  const subject = str(body.subject, LIMITS.subject).replace(/[\r\n]+/g, " ");
  if (!subject) return fail("subject_required");

  const markdown =
    typeof body.markdown === "string" ? body.markdown : typeof body.body_md === "string" ? body.body_md : "";
  const html = typeof body.html === "string" ? body.html : typeof body.body_html === "string" ? body.body_html : "";
  if (markdown && html) {
    return fail("invalid_body", 400, { detail: "Send markdown or html, not both." });
  }
  const bodyMd = str(markdown || (html ? htmlToMarkdown(html) : ""), LIMITS.body);
  if (!bodyMd) return fail("body_required");

  const preview = str(body.preview, LIMITS.preview).replace(/[\r\n]+/g, " ");
  const audience = ["all", "stable", "beta"].includes(str(body.audience, 20))
    ? (str(body.audience, 20) as CampaignRow["audience"])
    : "all";
  const platform = ["linux", "windows", "android", "website"].includes(str(body.platform, 20))
    ? str(body.platform, 20)
    : null;

  const sourceUrl = str(body.source_url, 2048) || null;
  if (sourceUrl && !isHttpUrl(sourceUrl)) return fail("invalid_source_url", 400);

  const rawKey = typeof body.idempotency_key === "string" ? body.idempotency_key.trim() : "";
  if (body.idempotency_key !== undefined && body.idempotency_key !== null && typeof body.idempotency_key !== "string") {
    return fail("invalid_idempotency_key", 400);
  }
  if (rawKey && !IDEMPOTENCY_KEY_RE.test(rawKey)) return fail("invalid_idempotency_key", 400);
  const idempotencyKey = rawKey || null;

  if (idempotencyKey) {
    const existing = await db.getCampaignByIdempotencyKey(idempotencyKey);
    if (existing) return draftResponse(existing, false, category.type);
  }

  const id = uuid();
  try {
    await db.createCampaign({
      id,
      categoryId,
      layoutId,
      subject,
      preview,
      bodyMd,
      audience,
      platform,
      sourceUrl,
      idempotencyKey,
      at: now(),
    });
  } catch (error) {
    // A concurrent retry may have inserted the same key first; return that draft instead.
    if (idempotencyKey) {
      const existing = await db.getCampaignByIdempotencyKey(idempotencyKey);
      if (existing) return draftResponse(existing, false, category.type);
    }
    throw error;
  }

  const campaign = await db.getCampaign(id);
  if (!campaign) return fail("draft_failed", 500);
  return draftResponse(campaign, true, category.type);
}
