/**
 * Project Send API and per-project API key management (design/12-send-api.md, rule 11.4.9).
 *
 * - Per-project API keys are randomly generated (`bydel_sk_...`), SHA-256 hashed at rest and
 *   labelled. Each lists its permissions: `send` (only for an explicit list of `transactional`
 *   categories) and `subscribers` (the server-side endpoints in `routes/subscribers-api.ts`).
 * - `POST /{p}/v1/send` authenticates a project key, refuses `topic`, `important`, and `system`
 *   categories (rule 11.4.9), renders the category's template + resolved layout with `vars`,
 *   and sends one email to one recipient through `sendImmediateMessage`.
 */
import type { Env } from "./env";
import { now, uuid } from "./env";
import {
  getInstance,
  normalizeEmail,
  recordConfigHistory,
  scope,
  type ProjectApiKeyRow,
} from "./data";
import type { ResolvedProject } from "./resolve";
import { sendImmediateMessage } from "./delivery";
import {
  checkTransactionalSingleRecipient,
  renderLayout,
  renderTemplate,
  resolveEmailConfig,
} from "./email-config";
import { fail, json, JSON_BODY_CONTENT_MAX_BYTES, readJson } from "./http";
import { oneLine, renderText } from "./markdown";
import { mailConfig } from "./settings";
import { checkRateLimit, checkRateLimitStatus, clearRateLimit } from "./ratelimit";

const SEND_AUTH_FAIL_LIMIT = 30;
const SEND_AUTH_FAIL_WINDOW_SECONDS = 600;

const KEY_PREFIX = "bydel_sk_";
const MAX_LABEL_LEN = 100;
const MAX_CATEGORIES_PER_KEY = 100;
const MAX_IDEMPOTENCY_KEY_LEN = 128;
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,128}$/;
const VAR_KEY_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/;
const MAX_VARS_COUNT = 50;
const MAX_VAR_VALUE_LEN = 4000;
const MAX_VARS_DEPTH = 3;

/** What a project API key may do. A key without `send` lists no categories. */
export const API_KEY_PERMISSIONS = ["send", "subscribers"] as const;
export type ApiKeyPermission = (typeof API_KEY_PERMISSIONS)[number];

const enc = new TextEncoder();

export interface ProjectApiKeyView {
  id: string;
  project_id: string;
  label: string;
  key_prefix: string;
  permissions: ApiKeyPermission[];
  categories: string[];
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  active: boolean;
}

export interface ApiKeyProblem {
  code: string;
  field?: string;
  message: string;
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function timingSafeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export function generateRawApiKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `${KEY_PREFIX}${b64url(bytes)}`;
}

export async function hashApiKey(rawKey: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(rawKey));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function parseKeyCategories(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
    }
  } catch {
    // ignore malformed JSON
  }
  return [];
}

export function parseKeyPermissions(raw: string): ApiKeyPermission[] {
  const listed = new Set(parseKeyCategories(raw));
  return API_KEY_PERMISSIONS.filter((p) => listed.has(p));
}

export function keyHasPermission(row: ProjectApiKeyRow, permission: ApiKeyPermission): boolean {
  return parseKeyPermissions(row.permissions).includes(permission);
}

function validateKeyPermissions(
  raw: unknown,
): { ok: true; permissions: ApiKeyPermission[] } | { ok: false; problems: ApiKeyProblem[] } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      ok: false,
      problems: [
        {
          code: "permissions_required",
          field: "permissions",
          message: "List at least one permission: send or subscribers.",
        },
      ],
    };
  }
  if (raw.some((p) => !(API_KEY_PERMISSIONS as readonly unknown[]).includes(p))) {
    return {
      ok: false,
      problems: [
        {
          code: "invalid_permission",
          field: "permissions",
          message: "Permissions may only be send and subscribers.",
        },
      ],
    };
  }
  return { ok: true, permissions: API_KEY_PERMISSIONS.filter((p) => raw.includes(p)) };
}

/** Categories belong to the `send` permission: required with it, refused without it. */
async function validateCategoriesForPermissions(
  env: Env,
  projectId: string,
  permissions: ApiKeyPermission[],
  rawCategories: unknown,
): Promise<{ ok: true; categories: string[] } | { ok: false; problems: ApiKeyProblem[] }> {
  if (permissions.includes("send")) return validateKeyCategories(env, projectId, rawCategories);
  const empty = rawCategories === undefined || rawCategories === null || (Array.isArray(rawCategories) && !rawCategories.length);
  if (empty) return { ok: true, categories: [] };
  return {
    ok: false,
    problems: [
      {
        code: "categories_need_send",
        field: "categories",
        message: "Categories only apply to keys with the send permission.",
      },
    ],
  };
}

export function toApiKeyView(row: ProjectApiKeyRow): ProjectApiKeyView {
  return {
    id: row.id,
    project_id: row.project_id,
    label: row.label,
    key_prefix: row.key_prefix,
    permissions: parseKeyPermissions(row.permissions),
    categories: parseKeyCategories(row.categories),
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
    active: row.revoked_at === null,
  };
}

async function validateKeyCategories(
  env: Env,
  projectId: string,
  rawCategories: unknown,
): Promise<{ ok: true; categories: string[] } | { ok: false; problems: ApiKeyProblem[] }> {
  if (!Array.isArray(rawCategories) || rawCategories.length === 0) {
    return {
      ok: false,
      problems: [
        {
          code: "categories_required",
          field: "categories",
          message: "At least one transactional category must be listed for an API key.",
        },
      ],
    };
  }
  if (rawCategories.length > MAX_CATEGORIES_PER_KEY) {
    return {
      ok: false,
      problems: [
        {
          code: "too_many_categories",
          field: "categories",
          message: `At most ${MAX_CATEGORIES_PER_KEY} categories can be assigned to one API key.`,
        },
      ],
    };
  }

  const db = scope(env, projectId);
  const seen = new Set<string>();
  const categories: string[] = [];
  const problems: ApiKeyProblem[] = [];

  for (const item of rawCategories) {
    if (typeof item !== "string" || !item.trim()) {
      problems.push({
        code: "invalid_category",
        field: "categories",
        message: "Every category entry must be a non-empty string.",
      });
      continue;
    }
    const id = item.trim();
    if (seen.has(id)) continue;
    seen.add(id);

    const cat = await db.getCategory(id);
    if (!cat) {
      problems.push({
        code: "category_not_found",
        field: "categories",
        message: `Category '${id}' does not exist in project '${projectId}'.`,
      });
      continue;
    }
    if (cat.type !== "transactional") {
      problems.push({
        code: "category_not_transactional",
        field: "categories",
        message: `Category '${id}' has type '${cat.type}'; API keys may only list transactional categories (rule 11.4.9).`,
      });
      continue;
    }
    categories.push(id);
  }

  if (problems.length) return { ok: false, problems };
  return { ok: true, categories };
}

export async function listProjectApiKeys(env: Env, projectId: string): Promise<ProjectApiKeyView[]> {
  const rows = await scope(env, projectId).listApiKeys();
  return rows.map(toApiKeyView);
}

export async function getProjectApiKey(
  env: Env,
  projectId: string,
  keyId: string,
): Promise<ProjectApiKeyView | null> {
  const row = await scope(env, projectId).getApiKey(keyId);
  return row ? toApiKeyView(row) : null;
}

export async function createProjectApiKey(
  env: Env,
  projectId: string,
  input: { label: unknown; categories?: unknown; permissions?: unknown },
): Promise<
  | { ok: true; apiKey: ProjectApiKeyView; key: string }
  | { ok: false; problems: ApiKeyProblem[] }
> {
  const problems: ApiKeyProblem[] = [];
  const label = typeof input.label === "string" ? oneLine(input.label, MAX_LABEL_LEN) : "";
  if (!label) {
    problems.push({
      code: "label_required",
      field: "label",
      message: "API key label is required.",
    });
  }

  // Keys made before permissions existed, and callers that do not name any, are send-only.
  const permCheck = validateKeyPermissions(input.permissions ?? ["send"]);
  if (!permCheck.ok) return { ok: false, problems: [...problems, ...permCheck.problems] };

  const catCheck = await validateCategoriesForPermissions(env, projectId, permCheck.permissions, input.categories);
  if (!catCheck.ok) {
    problems.push(...catCheck.problems);
  }
  if (problems.length || !catCheck.ok) {
    return { ok: false, problems };
  }

  const id = uuid();
  const rawKey = generateRawApiKey();
  const keyPrefix = rawKey.slice(0, 16);
  const keyHash = await hashApiKey(rawKey);
  const at = now();

  const db = scope(env, projectId);
  await db.createApiKey({
    id,
    label,
    keyPrefix,
    keyHash,
    categories: catCheck.categories,
    permissions: permCheck.permissions,
    at,
  });

  const created = (await db.getApiKey(id))!;
  const view = toApiKeyView(created);
  await recordConfigHistory(env, {
    projectId,
    entity: "api_key",
    entityId: id,
    before: null,
    after: view,
    changedAt: at,
  });

  return { ok: true, apiKey: view, key: rawKey };
}

export async function updateProjectApiKey(
  env: Env,
  projectId: string,
  keyId: string,
  patch: { label?: unknown; categories?: unknown; permissions?: unknown },
): Promise<
  | { ok: true; apiKey: ProjectApiKeyView }
  | { ok: false; notFound?: boolean; revoked?: boolean; problems: ApiKeyProblem[] }
> {
  const db = scope(env, projectId);
  const existing = await db.getApiKey(keyId);
  if (!existing) {
    return {
      ok: false,
      notFound: true,
      problems: [{ code: "not_found", field: "id", message: "API key not found." }],
    };
  }
  if (existing.revoked_at !== null) {
    return {
      ok: false,
      revoked: true,
      problems: [{ code: "key_revoked", field: "id", message: "Revoked API keys cannot be modified." }],
    };
  }

  const problems: ApiKeyProblem[] = [];
  const nextPatch: { label?: string; categories?: string[]; permissions?: string[] } = {};

  if (patch.label !== undefined) {
    const label = typeof patch.label === "string" ? oneLine(patch.label, MAX_LABEL_LEN) : "";
    if (!label) {
      problems.push({ code: "label_required", field: "label", message: "API key label must not be empty." });
    } else {
      nextPatch.label = label;
    }
  }

  if (patch.permissions !== undefined || patch.categories !== undefined) {
    const permCheck =
      patch.permissions !== undefined
        ? validateKeyPermissions(patch.permissions)
        : { ok: true as const, permissions: parseKeyPermissions(existing.permissions) };
    if (!permCheck.ok) {
      problems.push(...permCheck.problems);
    } else {
      // Dropping `send` drops its categories; adding it needs some.
      const keepsSend = permCheck.permissions.includes("send");
      const rawCategories =
        patch.categories !== undefined ? patch.categories : keepsSend ? parseKeyCategories(existing.categories) : [];
      const catCheck = await validateCategoriesForPermissions(env, projectId, permCheck.permissions, rawCategories);
      if (!catCheck.ok) {
        problems.push(...catCheck.problems);
      } else {
        nextPatch.categories = catCheck.categories;
        nextPatch.permissions = permCheck.permissions;
      }
    }
  }

  if (problems.length) return { ok: false, problems };
  if (nextPatch.label === undefined && nextPatch.categories === undefined) {
    return {
      ok: false,
      problems: [{ code: "nothing_to_update", message: "Provide label, permissions or categories to update." }],
    };
  }

  const updated = (await db.updateApiKey(keyId, nextPatch))!;
  const view = toApiKeyView(updated);
  await recordConfigHistory(env, {
    projectId,
    entity: "api_key",
    entityId: keyId,
    before: toApiKeyView(existing),
    after: view,
  });

  return { ok: true, apiKey: view };
}

export async function revokeProjectApiKey(
  env: Env,
  projectId: string,
  keyId: string,
): Promise<{ ok: true; apiKey: ProjectApiKeyView } | { ok: false; notFound: true }> {
  const db = scope(env, projectId);
  const existing = await db.getApiKey(keyId);
  if (!existing) return { ok: false, notFound: true };

  const at = now();
  const updated = (await db.revokeApiKey(keyId, at))!;
  const view = toApiKeyView(updated);
  await recordConfigHistory(env, {
    projectId,
    entity: "api_key",
    entityId: keyId,
    before: toApiKeyView(existing),
    after: view,
    changedAt: at,
  });
  return { ok: true, apiKey: view };
}

export async function deleteProjectApiKey(
  env: Env,
  projectId: string,
  keyId: string,
): Promise<boolean> {
  const db = scope(env, projectId);
  const existing = await db.getApiKey(keyId);
  if (!existing) return false;

  const deleted = await db.deleteApiKey(keyId);
  if (deleted) {
    await recordConfigHistory(env, {
      projectId,
      entity: "api_key",
      entityId: keyId,
      before: toApiKeyView(existing),
      after: null,
    });
  }
  return deleted;
}

// ---------------------------------------------------------------------------
// POST /{p}/v1/send
// ---------------------------------------------------------------------------

function extractBearerKey(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) {
      const token = match[1].trim();
      if (token.length >= 16 && token.length <= 256) return token;
    }
    return null;
  }
  const alt = request.headers.get("x-api-key")?.trim();
  if (alt && alt.length >= 16 && alt.length <= 256) return alt;
  return null;
}

export async function authenticateSendApiKey(
  env: Env,
  projectId: string,
  request: Request,
): Promise<{ ok: true; keyRow: ProjectApiKeyRow } | { ok: false; error: string }> {
  const rawKey = extractBearerKey(request);
  if (!rawKey) return { ok: false, error: "unauthorized" };

  const keyHash = await hashApiKey(rawKey);
  const keyRow = await scope(env, projectId).findApiKeyByHash(keyHash);
  if (!keyRow || !timingSafeEqual(keyRow.key_hash, keyHash)) {
    return { ok: false, error: "invalid_api_key" };
  }
  if (keyRow.revoked_at !== null) {
    return { ok: false, error: "api_key_revoked" };
  }
  return { ok: true, keyRow };
}

function flattenVars(
  raw: unknown,
): { ok: true; vars: Record<string, string> } | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, vars: {} };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "vars must be a JSON object." };
  }

  const out: Record<string, string> = {};
  let count = 0;

  const walk = (obj: Record<string, unknown>, prefix: string, depth: number): string | null => {
    for (const [k, v] of Object.entries(obj)) {
      const fullKey = prefix ? `${prefix}.${k}` : k;
      if (!VAR_KEY_RE.test(fullKey)) {
        return `Invalid variable name '${fullKey}'.`;
      }
      if (v === null || v === undefined) {
        count += 1;
        if (count > MAX_VARS_COUNT) return `At most ${MAX_VARS_COUNT} vars are allowed.`;
        out[fullKey] = "";
      } else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        count += 1;
        if (count > MAX_VARS_COUNT) return `At most ${MAX_VARS_COUNT} vars are allowed.`;
        const strVal = String(v);
        if (strVal.length > MAX_VAR_VALUE_LEN) {
          return `Variable '${fullKey}' exceeds maximum length (${MAX_VAR_VALUE_LEN}).`;
        }
        out[fullKey] = strVal;
      } else if (typeof v === "object" && !Array.isArray(v)) {
        if (depth >= MAX_VARS_DEPTH) {
          return `Variable '${fullKey}' exceeds maximum nesting depth.`;
        }
        const err = walk(v as Record<string, unknown>, fullKey, depth + 1);
        if (err) return err;
      } else {
        return `Variable '${fullKey}' must be a string, number, boolean, null, or nested object.`;
      }
    }
    return null;
  };

  const err = walk(raw as Record<string, unknown>, "", 1);
  if (err) return { ok: false, message: err };
  return { ok: true, vars: out };
}

/**
 * Authenticate a project API key and check one permission. Failed attempts share one per-IP budget
 * across every key-authenticated endpoint, so trying them in turn gains nothing.
 */
export async function requireApiKey(
  request: Request,
  env: Env,
  projectId: string,
  permission: ApiKeyPermission,
): Promise<{ ok: true; keyRow: ProjectApiKeyRow } | { ok: false; response: Response }> {
  const authFailAction = `${projectId}:send_auth_fail`;
  const preStatus = await checkRateLimitStatus(
    env,
    request,
    authFailAction,
    SEND_AUTH_FAIL_LIMIT,
    SEND_AUTH_FAIL_WINDOW_SECONDS,
  );
  if (!preStatus.allowed) {
    return { ok: false, response: rateLimited(preStatus.retryAfter) };
  }

  const auth = await authenticateSendApiKey(env, projectId, request);
  if (!auth.ok) {
    const rl = await checkRateLimit(
      env,
      request,
      authFailAction,
      SEND_AUTH_FAIL_LIMIT,
      SEND_AUTH_FAIL_WINDOW_SECONDS,
    );
    if (!rl.allowed) {
      return { ok: false, response: rateLimited(rl.retryAfter) };
    }
    return { ok: false, response: fail(auth.error, 401) };
  }
  await clearRateLimit(env, request, authFailAction, SEND_AUTH_FAIL_WINDOW_SECONDS);

  if (!keyHasPermission(auth.keyRow, permission)) {
    return {
      ok: false,
      response: fail("permission_denied", 403, {
        message: `This API key does not have the '${permission}' permission.`,
      }),
    };
  }
  return { ok: true, keyRow: auth.keyRow };
}

function rateLimited(retryAfter: number): Response {
  return json({ ok: false, error: "rate_limited", retry_after: retryAfter }, 429, {
    "retry-after": String(retryAfter),
  });
}

export async function handleProjectSend(
  request: Request,
  env: Env,
  resolved: ResolvedProject,
): Promise<Response> {
  const projectId = resolved.project.id;
  const auth = await requireApiKey(request, env, projectId, "send");
  if (!auth.ok) return auth.response;

  const body = await readJson(request, JSON_BODY_CONTENT_MAX_BYTES);
  if (!body) {
    return fail("invalid_body", 400);
  }

  // 1. Validate category
  if (typeof body.category !== "string" || !body.category.trim()) {
    return fail("invalid_category", 400);
  }
  const categoryId = body.category.trim();

  const db = scope(env, projectId);
  const category = await db.getCategory(categoryId);
  if (!category) {
    return fail("category_not_found", 404);
  }

  // Rule 11.4.9 & design/12-send-api.md: refuse topic, important, and system categories.
  if (category.type === "topic" || category.type === "important") {
    return fail("category_not_transactional", 403, {
      message: `Category '${categoryId}' has type '${category.type}'. Topic and important categories go to lists through campaigns (rule 11.4.9).`,
    });
  }
  if (category.type !== "transactional") {
    return fail("category_not_transactional", 403, {
      message: `Category '${categoryId}' has type '${category.type}' and cannot be sent through the project send API.`,
    });
  }
  if (category.enabled !== 1) {
    return fail("category_disabled", 403);
  }

  // Enforce per-key category allowlist
  const allowedCategories = parseKeyCategories(auth.keyRow.categories);
  if (!allowedCategories.includes(categoryId)) {
    return fail("category_not_allowed", 403);
  }

  // 2. Validate single recipient `to` (rule 11.4.9)
  if (Array.isArray(body.to)) {
    return fail("transactional_single_recipient_only", 400);
  }
  if (typeof body.to !== "string") {
    return fail("invalid_email", 400);
  }
  const singleErr = checkTransactionalSingleRecipient(body.to);
  if (singleErr) {
    return fail(singleErr.code, 400, { message: singleErr.message });
  }
  const to = normalizeEmail(body.to);
  if (!to) {
    return fail("invalid_email", 400);
  }

  // 3. Validate vars
  const varsCheck = flattenVars(body.vars);
  if (!varsCheck.ok) {
    return fail("invalid_vars", 400, { message: varsCheck.message });
  }

  // 4. Validate optional caller idempotency_key and scope it to (instance, project, category)
  let scopedIdempotencyKey: string | undefined;
  if (body.idempotency_key !== undefined && body.idempotency_key !== null && body.idempotency_key !== "") {
    if (
      typeof body.idempotency_key !== "string" ||
      body.idempotency_key.length > MAX_IDEMPOTENCY_KEY_LEN ||
      !IDEMPOTENCY_KEY_RE.test(body.idempotency_key)
    ) {
      return fail("invalid_idempotency_key", 400);
    }
    const instance = await getInstance(env);
    const instanceId = instance?.id ?? "local";
    scopedIdempotencyKey = `bydel:${instanceId}:${projectId}:${categoryId}:send:${body.idempotency_key}`;
  }

  // 5. Load template and resolve email config (sender, reply-to, connection, route, layout)
  const template = await db.getTemplate(categoryId);
  if (!template) {
    return fail("template_not_configured", 400, {
      message: `No template is configured for transactional category '${categoryId}'.`,
    });
  }

  const emailCfg = await resolveEmailConfig(env, projectId, categoryId);
  const footerAddress = resolved.config.brand.footer_address || (await mailConfig(env)).footerAddress;

  const tpl = renderTemplate(
    template,
    {
      footerAddress,
      brand: resolved.config.brand,
      subscriber: { email: to },
      category: {
        id: category.id,
        label: category.label,
        description: category.description,
      },
      vars: varsCheck.vars,
    },
    { allowVars: true },
  );

  const laid = renderLayout(emailCfg.layout.value, {
    contentHtml: tpl.bodyHtml,
    contentText: renderText(tpl.bodyMd),
    subject: tpl.subject,
    preheader: tpl.preheader,
    footerAddress,
    brand: resolved.config.brand,
    subscriber: { email: to },
    category: {
      id: category.id,
      label: category.label,
      description: category.description,
    },
  });

  // 6. Send through the immediate path
  const outcome = await sendImmediateMessage(env, {
    projectId,
    categoryId,
    to,
    subject: tpl.subject,
    html: laid.html,
    text: laid.text,
    idempotencyKey: scopedIdempotencyKey,
  });

  await db.touchApiKeyLastUsed(auth.keyRow.id, now());

  if (outcome.ok) {
    return json({
      ok: true,
      message_id: outcome.messageId ?? null,
      status: outcome.status ?? "handed",
      idempotent: Boolean(outcome.idempotentHit),
    });
  }

  if (outcome.suppressed || outcome.code === "suppressed") {
    return fail("suppressed", 422, { message: outcome.error });
  }
  if (outcome.code === "daily_limit_reached") {
    return fail("daily_limit_reached", 429, { message: outcome.error });
  }
  if (outcome.code === "in_flight" || outcome.code === "unknown_not_resent") {
    return fail(outcome.code, 409, { message: outcome.error });
  }
  if (
    outcome.code === "sender_missing" ||
    outcome.code === "sender_not_checked" ||
    outcome.code === "sender_rejected" ||
    outcome.code === "message_too_large"
  ) {
    return fail(outcome.code, 422, { message: outcome.error });
  }

  return fail(outcome.code ?? "send_failed", 502, { message: outcome.error });
}
