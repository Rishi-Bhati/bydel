/**
 * Admin configuration export, import (design/14-self-hosting.md 14.5)
 * and config_history revert (design/13-admin.md).
 * Delegates all database access to src/data/, src/delivery/, and src/email-config/ (rule 5.2).
 */
import type { Env } from "./env";
import { normalizePublicOrigin, now } from "./env";
import { normalizeBareHostname } from "./http";
import { getAdapter } from "./adapters/registry";
import type { ConnectionSettings } from "./adapters/types";
import {
  DEFAULT_PROJECT_CONFIG,
  isValidProjectSlug,
  parseProjectConfig,
  validateProjectConfig,
  type ProjectConfig,
} from "./config";
import {
  createConnection,
  DEFAULT_MAX_PER_MINUTE,
  createProject,
  deleteInstanceDefault,
  getConfigHistoryById,
  getConnection,
  getInstance,
  getInstanceDefaults,
  getProject,
  getProjectHost,
  listConnections,
  listProjectHosts,
  listProjects,
  recordConfigHistory,
  replaceProjectHosts,
  scope,
  setInstanceDefault,
  updateConnection,
  updateInstance,
  updateProject,
  type CategoryRow,
  type LayoutRow,
  type PageTextRow,
  type ProjectStatus,
  type SenderRow,
  type TemplateRow,
} from "./data";
import { maskConnection } from "./delivery";
import { secretsToEnterAgain, stripSecretSettings } from "./delivery/connections";
import { normalizeEmail } from "./data";
import {
  checkNonConfigurableOverrides,
  validateLayoutContent,
  validateTemplateContent,
} from "./email-config";
import { DEFAULT_LANDING_PAGE_SETTINGS, validateLandingPagePatch } from "./home-page";

const ALLOWED_INSTANCE_DEFAULT_KEYS = new Set([
  "daily_cap",
  "immediate_reserve",
  "default_connection_id",
  "fallback_layout",
  "confirmation",
  "important_complaint_threshold",
  "retention_days",
  "alert_email",
  "landing_page",
]);

function validateInstanceDefaultsMap(
  input: Record<string, unknown>,
  prefix: string,
): { problems: ImportProblem[]; sanitized: Record<string, string | null> } {
  const problems: ImportProblem[] = [];
  const sanitized: Record<string, string | null> = {};

  for (const [k, v] of Object.entries(input)) {
    if (!ALLOWED_INSTANCE_DEFAULT_KEYS.has(k)) continue;
    const p = `${prefix}.${k}`;
    if (v === null || v === undefined || (typeof v === "string" && v.trim() === "")) {
      sanitized[k] = null;
      continue;
    }

    switch (k) {
      case "daily_cap": {
        const cap = Number(v);
        if (!Number.isInteger(cap) || cap < 1 || cap > 1_000_000) {
          problems.push({ path: p, code: "invalid_daily_cap", message: "daily_cap must be an integer between 1 and 1,000,000." });
        } else {
          sanitized[k] = String(cap);
        }
        break;
      }
      case "immediate_reserve": {
        const res = Number(v);
        if (!Number.isInteger(res) || res < 0 || res > 100_000) {
          problems.push({ path: p, code: "invalid_immediate_reserve", message: "immediate_reserve must be an integer between 0 and 100,000." });
        } else {
          sanitized[k] = String(res);
        }
        break;
      }
      case "confirmation": {
        const val = String(v).trim();
        if (val !== "on" && val !== "off") {
          problems.push({ path: p, code: "invalid_confirmation", message: 'confirmation must be "on" or "off".' });
        } else {
          sanitized[k] = val;
        }
        break;
      }
      case "important_complaint_threshold": {
        const thr = Number(v);
        if (!Number.isFinite(thr) || thr <= 0 || thr > 1) {
          problems.push({ path: p, code: "invalid_important_complaint_threshold", message: "important_complaint_threshold must be > 0 and <= 1." });
        } else {
          sanitized[k] = String(thr);
        }
        break;
      }
      case "retention_days": {
        const days = Number(v);
        if (!Number.isInteger(days) || days < 1 || days > 3650) {
          problems.push({ path: p, code: "invalid_retention_days", message: "retention_days must be an integer between 1 and 3650." });
        } else {
          sanitized[k] = String(days);
        }
        break;
      }
      case "alert_email": {
        const raw = String(v).trim();
        const email = normalizeEmail(raw);
        if (/[\r\n]/.test(raw) || !email) {
          problems.push({ path: p, code: "invalid_alert_email", message: "alert_email must be a valid email address." });
        } else {
          sanitized[k] = email;
        }
        break;
      }
      case "landing_page": {
        let parsed: unknown = v;
        if (typeof v === "string") {
          try {
            parsed = JSON.parse(v);
          } catch {
            problems.push({ path: p, code: "invalid_landing_page", message: "landing_page must be valid JSON." });
            break;
          }
        }
        const res = validateLandingPagePatch(parsed, DEFAULT_LANDING_PAGE_SETTINGS);
        if (!res.ok) {
          problems.push({ path: p, code: res.code, message: res.message });
        } else {
          sanitized[k] = JSON.stringify(res.value);
        }
        break;
      }
      case "default_connection_id":
      case "fallback_layout": {
        const raw = String(v).trim();
        if (raw.length > 120 || /[\r\n]/.test(raw)) {
          problems.push({ path: p, code: `invalid_${k}`, message: `${k} must be a single line under 120 characters.` });
        } else {
          sanitized[k] = raw;
        }
        break;
      }
    }
  }

  return { problems, sanitized };
}

export interface ExportedConnection {
  id: string;
  adapter: string;
  label: string;
  settings: ConnectionSettings;
  max_per_minute: number;
  daily_cap: number | null;
  queue_high_water: number | null;
  is_default: boolean;
  has_secrets: boolean;
  has_webhook_secret: boolean;
}

export interface ExportedProject {
  id: string;
  name: string;
  status: ProjectStatus;
  config: ProjectConfig;
  hosts: { host: string; is_primary: boolean }[];
  senders: Array<{
    id: string;
    label: string;
    from_name: string;
    from_address: string;
    reply_to: string | null;
    connection_id: string | null;
    route: string | null;
  }>;
  layouts: Array<{
    id: string;
    name: string;
    html: string;
    text: string;
  }>;
  categories: Array<{
    id: string;
    type: CategoryRow["type"];
    label: string;
    description: string;
    enabled: boolean;
    sender_id: string | null;
    reply_to: string | null;
    layout_id: string | null;
    default_audience: string | null;
    daily_share: number | null;
    priority: CategoryRow["priority"];
    builtin: boolean;
  }>;
  templates: Array<{
    category_id: string;
    subject: string;
    preheader: string;
    body_md: string;
  }>;
  page_texts: Array<{
    page: string;
    key: string;
    value: string;
  }>;
}

export interface ConfigExportBundle {
  format: "bydel-config-v1";
  exported_at: string;
  schema_version: number;
  instance?: {
    name: string;
    public_url: string;
  };
  instance_defaults?: Record<string, string>;
  connections?: ExportedConnection[];
  projects: ExportedProject[];
}

function safeJsonParse(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function exportConfig(
  env: Env,
  opts: { projectId?: string } = {},
): Promise<ConfigExportBundle | null> {
  const instance = await getInstance(env);
  const schemaVersion = instance?.schema_version ?? 0;

  const projectRows = opts.projectId
    ? (() => getProject(env, opts.projectId).then((p) => (p ? [p] : [])))()
    : listProjects(env);
  const rows = await projectRows;
  if (opts.projectId && rows.length === 0) return null;

  const projects: ExportedProject[] = [];
  for (const p of rows) {
    const db = scope(env, p.id);
    const [hosts, senders, layouts, categories, templates, pageTexts] = await Promise.all([
      listProjectHosts(env, p.id),
      db.listSenders(),
      db.listLayouts(),
      db.listCategories(),
      db.listTemplates(),
      db.listPageTexts(),
    ]);
    projects.push({
      id: p.id,
      name: p.name,
      status: p.status,
      config: parseProjectConfig(p.config),
      hosts: hosts.map((h) => ({ host: h.host, is_primary: h.is_primary === 1 })),
      senders: senders.map((s) => ({
        id: s.id,
        label: s.label,
        from_name: s.from_name,
        from_address: s.from_address,
        reply_to: s.reply_to,
        connection_id: s.connection_id,
        route: s.route,
      })),
      layouts: layouts.map((l) => ({
        id: l.id,
        name: l.name,
        html: l.html,
        text: l.text,
      })),
      categories: categories.map((c) => ({
        id: c.id,
        type: c.type,
        label: c.label,
        description: c.description,
        enabled: c.enabled === 1,
        sender_id: c.sender_id,
        reply_to: c.reply_to,
        layout_id: c.layout_id,
        default_audience: c.default_audience,
        daily_share: c.daily_share,
        priority: c.priority,
        builtin: c.builtin === 1,
      })),
      templates: templates.map((t) => ({
        category_id: t.category_id,
        subject: t.subject,
        preheader: t.preheader,
        body_md: t.body_md,
      })),
      page_texts: pageTexts.map((pt) => ({
        page: pt.page,
        key: pt.key,
        value: pt.value,
      })),
    });
  }

  if (opts.projectId) {
    return {
      format: "bydel-config-v1",
      exported_at: now(),
      schema_version: schemaVersion,
      projects,
    };
  }

  const [defaults, connRows] = await Promise.all([getInstanceDefaults(env), listConnections(env)]);
  const connections: ExportedConnection[] = connRows.map((c) => {
    const parsedSettings = safeJsonParse(c.settings);
    const rawSettingsObj =
      parsedSettings && typeof parsedSettings === "object" && !Array.isArray(parsedSettings)
        ? (parsedSettings as ConnectionSettings)
        : {};
    const settingsObj = stripSecretSettings(getAdapter(c.adapter), rawSettingsObj);
    return {
      id: c.id,
      adapter: c.adapter,
      label: c.label,
      settings: settingsObj,
      max_per_minute: c.max_per_minute,
      daily_cap: c.daily_cap,
      queue_high_water: c.queue_high_water,
      is_default: c.is_default === 1,
      has_secrets: Boolean(c.secrets_enc),
      has_webhook_secret: Boolean(c.webhook_secret_enc),
    };
  });

  return {
    format: "bydel-config-v1",
    exported_at: now(),
    schema_version: schemaVersion,
    instance: instance ? { name: instance.name, public_url: instance.public_url } : undefined,
    instance_defaults: defaults,
    connections,
    projects,
  };
}

export interface ImportProblem {
  path: string;
  code: string;
  message: string;
}

export interface ImportSummary {
  dry_run: boolean;
  instance_updated: boolean;
  connections_imported: number;
  connections_needing_secrets: string[];
  projects_imported: string[];
  senders_imported: number;
  layouts_imported: number;
  categories_imported: number;
  templates_imported: number;
  page_texts_imported: number;
}

const VALID_PROJECT_STATUSES = new Set<ProjectStatus>(["active", "paused", "archived"]);
const VALID_CAT_TYPES = new Set<CategoryRow["type"]>(["system", "topic", "important", "transactional"]);
const VALID_PRIORITIES = new Set<CategoryRow["priority"]>(["immediate", "normal", "bulk"]);
const CONN_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export async function importConfig(
  env: Env,
  raw: unknown,
  opts: { dryRun?: boolean } = {},
): Promise<{ ok: true; summary: ImportSummary } | { ok: false; problems: ImportProblem[] }> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, problems: [{ path: "$", code: "invalid_payload", message: "Config payload must be an object." }] };
  }
  const bundle = raw as Record<string, unknown>;
  const problems: ImportProblem[] = [];

  if (bundle.format !== undefined && bundle.format !== "bydel-config-v1") {
    problems.push({ path: "format", code: "unsupported_format", message: "Expected format 'bydel-config-v1'." });
  }

  let normalizedInstancePublicUrl: string | undefined;
  if (bundle.instance && typeof bundle.instance === "object" && !Array.isArray(bundle.instance)) {
    const inst = bundle.instance as Record<string, unknown>;
    if (typeof inst.public_url === "string") {
      const trimmed = inst.public_url.trim().slice(0, 300);
      if (trimmed) {
        const norm = normalizePublicOrigin(trimmed);
        if (!norm) {
          problems.push({
            path: "instance.public_url",
            code: "invalid_public_url",
            message: "public_url must be a bare http(s) origin with no credentials, path, query, or fragment.",
          });
        } else {
          normalizedInstancePublicUrl = norm;
        }
      } else {
        normalizedInstancePublicUrl = "";
      }
    }
  }

  // Validate connections
  const connectionsIn = Array.isArray(bundle.connections) ? bundle.connections : [];
  for (let i = 0; i < connectionsIn.length; i++) {
    const c = connectionsIn[i] as Record<string, unknown>;
    const p = `connections[${i}]`;
    if (!c || typeof c !== "object") {
      problems.push({ path: p, code: "invalid_connection", message: "Connection entry must be an object." });
      continue;
    }
    const id = typeof c.id === "string" ? c.id.trim() : "";
    if (!CONN_ID_RE.test(id)) {
      problems.push({ path: `${p}.id`, code: "invalid_connection_id", message: "Invalid connection id." });
    }
    const adapterKind = typeof c.adapter === "string" ? c.adapter.trim() : "";
    const adapter = getAdapter(adapterKind);
    if (!adapter) {
      problems.push({ path: `${p}.adapter`, code: "unknown_adapter", message: `Unknown adapter '${adapterKind}'.` });
    } else {
      const settingsObj =
        c.settings && typeof c.settings === "object" && !Array.isArray(c.settings)
          ? (c.settings as ConnectionSettings)
          : {};
      if ((env.ENVIRONMENT ?? "").trim().toLowerCase() === "production" && settingsObj.allow_http_dev === true) {
        problems.push({
          path: `${p}.settings.allow_http_dev`,
          code: "forbidden_in_production",
          message: "allow_http_dev is only permitted in non-production environments.",
        });
      }
      const secretKeys = new Set(adapter.settingsSchema.filter((f) => f.secret).map((f) => f.key));
      for (const prob of adapter.validate(settingsObj, {})) {
        if (secretKeys.has(prob.field)) continue;
        problems.push({ path: `${p}.settings.${prob.field}`, code: prob.code, message: prob.message });
      }
      const existing = CONN_ID_RE.test(id) ? await getConnection(env, id) : null;
      if (existing) {
        for (const prob of await secretsToEnterAgain(env, existing, settingsObj)) {
          problems.push({
            path: `${p}.settings`,
            code: prob.code,
            message: `${prob.message} An import cannot carry it: change connection "${id}" in the admin first, then import.`,
          });
        }
      }
    }
  }

  // Validate projects
  const projectsIn = Array.isArray(bundle.projects) ? bundle.projects : [];
  const seenProjectIds = new Set<string>();
  const claimedHosts = new Map<string, string>();
  const validatedProjects: Array<{
    id: string;
    name: string;
    status: ProjectStatus;
    config: ProjectConfig;
    hosts: { host: string; isPrimary: boolean }[];
    senders: Array<Record<string, unknown>>;
    layouts: Array<Record<string, unknown>>;
    categories: Array<Record<string, unknown>>;
    templates: Array<Record<string, unknown>>;
    pageTexts: Array<Record<string, unknown>>;
  }> = [];

  for (let i = 0; i < projectsIn.length; i++) {
    const pr = projectsIn[i] as Record<string, unknown>;
    const p = `projects[${i}]`;
    if (!pr || typeof pr !== "object") {
      problems.push({ path: p, code: "invalid_project", message: "Project entry must be an object." });
      continue;
    }
    const id = typeof pr.id === "string" ? pr.id.trim() : "";
    if (!isValidProjectSlug(id)) {
      problems.push({ path: `${p}.id`, code: "invalid_project_slug", message: "Invalid project slug." });
      continue;
    }
    if (seenProjectIds.has(id)) {
      problems.push({ path: `${p}.id`, code: "duplicate_project", message: `Duplicate project '${id}' in import.` });
      continue;
    }
    seenProjectIds.add(id);

    const name = typeof pr.name === "string" && pr.name.trim() ? pr.name.trim().slice(0, 120) : id;
    const status = (typeof pr.status === "string" ? pr.status : "active") as ProjectStatus;
    if (!VALID_PROJECT_STATUSES.has(status)) {
      problems.push({ path: `${p}.status`, code: "invalid_status", message: "Project status must be active, paused, or archived." });
    }

    const nonConf = checkNonConfigurableOverrides(pr);
    for (const nc of nonConf) {
      problems.push({ path: `${p}.${nc.field}`, code: nc.code, message: nc.message });
    }

    const cfgResult = validateProjectConfig(pr.config ?? DEFAULT_PROJECT_CONFIG);
    if (!cfgResult.ok) {
      for (const err of cfgResult.errors) {
        problems.push({ path: `${p}.config.${err.path}`, code: "invalid_config", message: err.message });
      }
      continue;
    }

    const hostsRaw = Array.isArray(pr.hosts) ? pr.hosts : [];
    const hosts: { host: string; isPrimary: boolean }[] = [];
    const seenProjectHosts = new Set<string>();
    for (const hr of hostsRaw) {
      const rawHost =
        typeof hr === "string"
          ? hr
          : hr && typeof hr === "object"
            ? (hr as Record<string, unknown>).host
            : null;
      const hostStr = normalizeBareHostname(rawHost);
      if (!hostStr) {
        problems.push({
          path: `${p}.hosts`,
          code: "invalid_host",
          message: `Invalid host '${String(rawHost ?? "")}'. Must be a bare DNS hostname.`,
        });
        continue;
      }
      if (seenProjectHosts.has(hostStr)) {
        problems.push({
          path: `${p}.hosts`,
          code: "duplicate_host",
          message: `Host '${hostStr}' is listed more than once for project '${id}'.`,
        });
        continue;
      }
      const existingClaim = claimedHosts.get(hostStr);
      if (existingClaim && existingClaim !== id) {
        problems.push({
          path: `${p}.hosts`,
          code: "host_taken",
          message: `Host '${hostStr}' is already claimed by project '${existingClaim}'.`,
        });
        continue;
      }
      const dbHost = await getProjectHost(env, hostStr);
      if (dbHost && dbHost.project_id !== id && !seenProjectIds.has(dbHost.project_id)) {
        problems.push({
          path: `${p}.hosts`,
          code: "host_taken",
          message: `Host '${hostStr}' is already bound to project '${dbHost.project_id}'.`,
        });
        continue;
      }
      seenProjectHosts.add(hostStr);
      claimedHosts.set(hostStr, id);
      hosts.push({
        host: hostStr,
        isPrimary: Boolean(hr && typeof hr === "object" && (hr as Record<string, unknown>).is_primary),
      });
    }

    const categories = Array.isArray(pr.categories) ? (pr.categories as Array<Record<string, unknown>>) : [];
    const categoryTypes = new Map<string, string>();
    const layoutsNeedingUnsub = new Set<string>();
    for (let j = 0; j < categories.length; j++) {
      const cat = categories[j]!;
      const cid = typeof cat.id === "string" ? cat.id.trim() : "";
      if (!SLUG_RE.test(cid)) {
        problems.push({ path: `${p}.categories[${j}].id`, code: "invalid_id", message: "Invalid category id." });
      }
      if (!VALID_CAT_TYPES.has(cat.type as CategoryRow["type"])) {
        problems.push({ path: `${p}.categories[${j}].type`, code: "invalid_type", message: "Invalid category type." });
      } else if (cid) {
        categoryTypes.set(cid, cat.type as string);
        if (cat.type === "topic" || cat.type === "important") {
          const lid = typeof cat.layout_id === "string" ? cat.layout_id.trim() : "";
          if (lid) layoutsNeedingUnsub.add(lid);
        }
      }
      if (cat.priority !== undefined && !VALID_PRIORITIES.has(cat.priority as CategoryRow["priority"])) {
        problems.push({ path: `${p}.categories[${j}].priority`, code: "invalid_priority", message: "Invalid priority." });
      }
      if (cat.reply_to !== undefined && cat.reply_to !== null) {
        if (
          typeof cat.reply_to !== "string" ||
          /[\r\n]/.test(cat.reply_to) ||
          (cat.reply_to.trim() !== "" && !normalizeEmail(cat.reply_to))
        ) {
          problems.push({
            path: `${p}.categories[${j}].reply_to`,
            code: "invalid_reply_to",
            message: "Category reply_to must be a valid email address without line breaks.",
          });
        }
      }
    }

    const layouts = Array.isArray(pr.layouts) ? (pr.layouts as Array<Record<string, unknown>>) : [];
    for (let j = 0; j < layouts.length; j++) {
      const l = layouts[j]!;
      const lid = typeof l.id === "string" ? l.id.trim() : "";
      if (!SLUG_RE.test(lid)) {
        problems.push({ path: `${p}.layouts[${j}].id`, code: "invalid_id", message: "Invalid layout id." });
      }
      const lProbs = validateLayoutContent(String(l.html ?? ""), String(l.text ?? ""), {
        requireUnsubscribeAndFooter: layoutsNeedingUnsub.has(lid),
      });
      for (const lp of lProbs) {
        problems.push({ path: `${p}.layouts[${j}].${lp.field}`, code: lp.code, message: lp.message });
      }
    }

    const templates = Array.isArray(pr.templates) ? (pr.templates as Array<Record<string, unknown>>) : [];
    for (let j = 0; j < templates.length; j++) {
      const t = templates[j]!;
      const catId = typeof t.category_id === "string" ? t.category_id.trim() : "";
      const allowVars = categoryTypes.get(catId) === "transactional";
      const tProbs = validateTemplateContent(
        String(t.subject ?? ""),
        String(t.preheader ?? ""),
        String(t.body_md ?? ""),
        { allowVars },
      );
      for (const tp of tProbs) {
        problems.push({ path: `${p}.templates[${j}].${tp.field}`, code: tp.code, message: tp.message });
      }
    }

    const senders = Array.isArray(pr.senders) ? (pr.senders as Array<Record<string, unknown>>) : [];
    for (let j = 0; j < senders.length; j++) {
      const s = senders[j]!;
      const sid = typeof s.id === "string" ? s.id.trim() : "";
      if (!SLUG_RE.test(sid)) {
        problems.push({ path: `${p}.senders[${j}].id`, code: "invalid_id", message: "Invalid sender id." });
      }
      const rawAddr = typeof s.from_address === "string" ? s.from_address : "";
      if (/[\r\n]/.test(rawAddr) || !normalizeEmail(rawAddr)) {
        problems.push({
          path: `${p}.senders[${j}].from_address`,
          code: "invalid_from_address",
          message: "Sender from_address must be a valid email address without line breaks.",
        });
      }
      const rawFromName = typeof s.from_name === "string" ? s.from_name : "";
      if (/[\r\n]/.test(rawFromName)) {
        problems.push({
          path: `${p}.senders[${j}].from_name`,
          code: "invalid_from_name",
          message: "Sender from_name must not contain line breaks.",
        });
      }
      if (s.reply_to !== undefined && s.reply_to !== null) {
        if (
          typeof s.reply_to !== "string" ||
          /[\r\n]/.test(s.reply_to) ||
          (s.reply_to.trim() !== "" && !normalizeEmail(s.reply_to))
        ) {
          problems.push({
            path: `${p}.senders[${j}].reply_to`,
            code: "invalid_reply_to",
            message: "Sender reply_to must be a valid email address without line breaks.",
          });
        }
      }
    }

    const pageTexts = Array.isArray(pr.page_texts) ? (pr.page_texts as Array<Record<string, unknown>>) : [];

    validatedProjects.push({
      id,
      name,
      status,
      config: cfgResult.value,
      hosts,
      senders,
      layouts,
      categories,
      templates,
      pageTexts,
    });
  }

  let sanitizedInstanceDefaults: Record<string, string | null> | null = null;
  if (bundle.instance_defaults !== undefined) {
    if (
      !bundle.instance_defaults ||
      typeof bundle.instance_defaults !== "object" ||
      Array.isArray(bundle.instance_defaults)
    ) {
      problems.push({
        path: "instance_defaults",
        code: "invalid_instance_defaults",
        message: "instance_defaults must be an object.",
      });
    } else {
      const defCheck = validateInstanceDefaultsMap(
        bundle.instance_defaults as Record<string, unknown>,
        "instance_defaults",
      );
      problems.push(...defCheck.problems);
      sanitizedInstanceDefaults = defCheck.sanitized;
    }
  }

  if (problems.length) return { ok: false, problems };

  const summary: ImportSummary = {
    dry_run: Boolean(opts.dryRun),
    instance_updated: false,
    connections_imported: 0,
    connections_needing_secrets: [],
    projects_imported: [],
    senders_imported: 0,
    layouts_imported: 0,
    categories_imported: 0,
    templates_imported: 0,
    page_texts_imported: 0,
  };

  if (opts.dryRun) {
    summary.instance_updated = Boolean(bundle.instance || bundle.instance_defaults);
    summary.connections_imported = connectionsIn.length;
    for (const rawConn of connectionsIn as Array<Record<string, unknown>>) {
      const id = String(rawConn.id);
      const adapter = getAdapter(String(rawConn.adapter));
      const existing = await getConnection(env, id);
      const needsSecrets = Boolean(
        adapter && adapter.settingsSchema.some((f) => f.secret && f.required) && !existing?.secrets_enc,
      );
      if (needsSecrets) summary.connections_needing_secrets.push(id);
    }
    for (const vp of validatedProjects) {
      summary.projects_imported.push(vp.id);
      summary.senders_imported += vp.senders.length;
      summary.layouts_imported += vp.layouts.length;
      summary.categories_imported += vp.categories.length;
      summary.templates_imported += vp.templates.length;
      summary.page_texts_imported += vp.pageTexts.length;
    }
    return { ok: true, summary };
  }

  const at = now();

  // Apply instance metadata
  if (bundle.instance && typeof bundle.instance === "object" && !Array.isArray(bundle.instance)) {
    const inst = bundle.instance as Record<string, unknown>;
    await updateInstance(env, {
      name: typeof inst.name === "string" && inst.name.trim() ? inst.name.trim().slice(0, 120) : undefined,
      public_url: normalizedInstancePublicUrl,
    });
    summary.instance_updated = true;
  }

  // Apply connections (NEVER overwrite existing secrets; mark connections needing secrets)
  for (const rawConn of connectionsIn as Array<Record<string, unknown>>) {
    const id = String(rawConn.id).trim();
    const adapterKind = String(rawConn.adapter).trim();
    const adapter = getAdapter(adapterKind)!;
    const label = typeof rawConn.label === "string" && rawConn.label.trim() ? rawConn.label.trim().slice(0, 120) : id;
    const rawSettingsObj =
      rawConn.settings && typeof rawConn.settings === "object" && !Array.isArray(rawConn.settings)
        ? (rawConn.settings as ConnectionSettings)
        : {};
    // Strip any schema-secret keys so secrets cannot be smuggled into plaintext connection settings.
    const settingsObj = stripSecretSettings(adapter, rawSettingsObj);
    const maxPerMinute =
      typeof rawConn.max_per_minute === "number" && rawConn.max_per_minute > 0
        ? Math.floor(rawConn.max_per_minute)
        : undefined;
    const dailyCap =
      typeof rawConn.daily_cap === "number" && rawConn.daily_cap > 0 ? Math.floor(rawConn.daily_cap) : null;
    const queueHighWater =
      typeof rawConn.queue_high_water === "number" && rawConn.queue_high_water > 0
        ? Math.floor(rawConn.queue_high_water)
        : null;
    const isDefault = Boolean(rawConn.is_default);

    const existing = await getConnection(env, id);
    if (existing) {
      await updateConnection(env, id, {
        label,
        settings: JSON.stringify(settingsObj),
        maxPerMinute,
        dailyCap,
        queueHighWater,
        isDefault,
      });
      if (adapter.settingsSchema.some((f) => f.secret && f.required) && !existing.secrets_enc) {
        summary.connections_needing_secrets.push(id);
      }
    } else {
      await createConnection(env, {
        id,
        adapter: adapterKind,
        label,
        settings: JSON.stringify(settingsObj),
        secretsEnc: null,
        maxPerMinute: maxPerMinute ?? DEFAULT_MAX_PER_MINUTE,
        dailyCap,
        queueHighWater,
        webhookSecretEnc: null,
        status: "unchecked",
        isDefault,
      });
      if (adapter.settingsSchema.some((f) => f.secret && f.required)) {
        summary.connections_needing_secrets.push(id);
      }
    }
    summary.connections_imported++;
  }

  // Apply validated instance_defaults
  if (sanitizedInstanceDefaults) {
    for (const [k, v] of Object.entries(sanitizedInstanceDefaults)) {
      if (v === null) {
        await deleteInstanceDefault(env, k);
      } else {
        await setInstanceDefault(env, k, v);
      }
    }
    summary.instance_updated = true;
  }

  // Apply projects & their scoped entities
  for (const vp of validatedProjects) {
    const existing = await getProject(env, vp.id);
    if (existing) {
      await updateProject(env, vp.id, {
        name: vp.name,
        status: vp.status,
        config: JSON.stringify(vp.config),
      });
    } else {
      await createProject(env, {
        id: vp.id,
        name: vp.name,
        status: vp.status,
        config: JSON.stringify(vp.config),
      });
    }
    if (vp.hosts.length > 0 || existing) {
      await replaceProjectHosts(env, vp.id, vp.hosts);
    }

    const db = scope(env, vp.id);

    for (const s of vp.senders) {
      const sid = String(s.id).trim();
      const exists = await db.getSender(sid);
      const payload = {
        label: String(s.label ?? sid).slice(0, 100),
        fromName: String(s.from_name ?? "").slice(0, 100),
        fromAddress: String(s.from_address ?? "").trim().toLowerCase(),
        replyTo: typeof s.reply_to === "string" && s.reply_to.trim() ? s.reply_to.trim().toLowerCase() : null,
        connectionId: typeof s.connection_id === "string" && s.connection_id.trim() ? s.connection_id.trim() : null,
        route: typeof s.route === "string" && s.route.trim() ? s.route.trim() : null,
      };
      if (exists) {
        await db.updateSender(sid, payload);
      } else {
        await db.createSender({ id: sid, ...payload });
      }
      summary.senders_imported++;
    }

    // Ensure project defaults.sender_id points at an existing sender or is empty (B2).
    const sendersAfterImport = await db.listSenders();
    const senderIdsAfter = new Set(sendersAfterImport.map((s) => s.id));
    if (vp.config.defaults.sender_id && !senderIdsAfter.has(vp.config.defaults.sender_id)) {
      vp.config.defaults.sender_id = sendersAfterImport[0]?.id ?? "";
      await updateProject(env, vp.id, { config: JSON.stringify(vp.config) });
    } else if (!vp.config.defaults.sender_id && sendersAfterImport.length > 0) {
      vp.config.defaults.sender_id = sendersAfterImport[0]!.id;
      await updateProject(env, vp.id, { config: JSON.stringify(vp.config) });
    }

    for (const l of vp.layouts) {
      const lid = String(l.id).trim();
      const exists = await db.getLayout(lid);
      if (exists) {
        await db.updateLayout(lid, {
          name: String(l.name ?? lid).slice(0, 100),
          html: String(l.html ?? ""),
          text: String(l.text ?? ""),
          at,
        });
      } else {
        await db.createLayout({
          id: lid,
          name: String(l.name ?? lid).slice(0, 100),
          html: String(l.html ?? ""),
          text: String(l.text ?? ""),
          at,
        });
      }
      summary.layouts_imported++;
    }

    for (const c of vp.categories) {
      const cid = String(c.id).trim();
      const exists = await db.getCategory(cid);
      const payload = {
        type: c.type as CategoryRow["type"],
        label: String(c.label ?? cid).slice(0, 100),
        description: String(c.description ?? "").slice(0, 400),
        enabled: c.enabled === undefined ? true : Boolean(c.enabled),
        senderId: typeof c.sender_id === "string" && c.sender_id.trim() ? c.sender_id.trim() : null,
        replyTo: typeof c.reply_to === "string" && c.reply_to.trim() ? c.reply_to.trim().toLowerCase() : null,
        layoutId: typeof c.layout_id === "string" && c.layout_id.trim() ? c.layout_id.trim() : null,
        defaultAudience:
          typeof c.default_audience === "string" && c.default_audience.trim() ? c.default_audience.trim() : null,
        dailyShare: typeof c.daily_share === "number" ? Math.floor(c.daily_share) : null,
        priority: (c.priority as CategoryRow["priority"]) ?? "normal",
        builtin: Boolean(c.builtin),
      };
      if (exists) {
        await db.updateCategory(cid, payload);
      } else {
        await db.createCategory({ id: cid, ...payload });
      }
      summary.categories_imported++;
    }

    for (const t of vp.templates) {
      const cid = String(t.category_id ?? "").trim();
      if (!cid || !(await db.getCategory(cid))) continue;
      await db.upsertTemplate({
        categoryId: cid,
        subject: String(t.subject ?? ""),
        preheader: String(t.preheader ?? ""),
        bodyMd: String(t.body_md ?? ""),
        at,
      });
      summary.templates_imported++;
    }

    for (const pt of vp.pageTexts) {
      const page = String(pt.page ?? "").trim();
      const key = String(pt.key ?? "").trim();
      if (!page || !key) continue;
      await db.setPageText(page, key, String(pt.value ?? ""));
      summary.page_texts_imported++;
    }

    summary.projects_imported.push(vp.id);
  }

  await recordConfigHistory(env, {
    projectId: null,
    entity: "config_import",
    entityId: "import",
    before: null,
    after: summary,
    changedAt: at,
  });

  return { ok: true, summary };
}

export type RevertResult =
  | { ok: true; reverted_id: number; entity: string; entity_id: string; project_id: string | null }
  | { ok: false; code: string; status: number; message?: string };

export async function revertConfigHistoryEntry(
  env: Env,
  entryId: number,
  opts: { expectedProjectId?: string } = {},
): Promise<RevertResult> {
  const entry = await getConfigHistoryById(env, entryId);
  if (!entry) return { ok: false, code: "not_found", status: 404 };
  if (opts.expectedProjectId !== undefined && entry.project_id !== opts.expectedProjectId) {
    return { ok: false, code: "not_found", status: 404 };
  }

  const before = safeJsonParse(entry.before_json);
  const at = now();

  switch (entry.entity) {
    case "project": {
      if (!before || typeof before !== "object") {
        return { ok: false, code: "cannot_revert_creation", status: 409 };
      }
      const b = before as Record<string, unknown>;
      const current = await getProject(env, entry.entity_id);
      if (!current) return { ok: false, code: "entity_not_found", status: 404 };
      const configStr =
        typeof b.config === "string"
          ? b.config
          : b.config && typeof b.config === "object"
            ? JSON.stringify(b.config)
            : current.config;
      const cfgCheck = validateProjectConfig(safeJsonParse(configStr));
      if (!cfgCheck.ok) {
        return { ok: false, code: "invalid_revert_state", status: 400 };
      }
      const updated = await updateProject(env, entry.entity_id, {
        name: typeof b.name === "string" ? b.name : current.name,
        status: (typeof b.status === "string" ? b.status : current.status) as ProjectStatus,
        config: JSON.stringify(cfgCheck.value),
      });
      await recordConfigHistory(env, {
        projectId: entry.project_id,
        entity: "project",
        entityId: entry.entity_id,
        before: current,
        after: updated,
        changedAt: at,
      });
      return { ok: true, reverted_id: entry.id, entity: entry.entity, entity_id: entry.entity_id, project_id: entry.project_id };
    }

    case "sender": {
      if (!entry.project_id) return { ok: false, code: "invalid_history_entry", status: 400 };
      const db = scope(env, entry.project_id);
      const current = await db.getSender(entry.entity_id);
      if (!before) {
        if (!current) return { ok: false, code: "entity_not_found", status: 404 };
        await db.deleteSender(entry.entity_id);
        await recordConfigHistory(env, {
          projectId: entry.project_id,
          entity: "sender",
          entityId: entry.entity_id,
          before: current,
          after: null,
          changedAt: at,
        });
      } else {
        const b = before as SenderRow;
        const fromAddr = typeof b.from_address === "string" ? b.from_address : "";
        if (/[\r\n]/.test(fromAddr) || !normalizeEmail(fromAddr)) {
          return { ok: false, code: "invalid_from_address", status: 400 };
        }
        if (typeof b.from_name === "string" && /[\r\n]/.test(b.from_name)) {
          return { ok: false, code: "invalid_from_name", status: 400 };
        }
        if (b.reply_to && (/[\r\n]/.test(b.reply_to) || !normalizeEmail(b.reply_to))) {
          return { ok: false, code: "invalid_reply_to", status: 400 };
        }
        if (current) {
          await db.updateSender(entry.entity_id, {
            label: b.label,
            fromName: b.from_name,
            fromAddress: b.from_address,
            replyTo: b.reply_to,
            connectionId: b.connection_id,
            route: b.route,
          });
        } else {
          await db.createSender({
            id: entry.entity_id,
            label: b.label,
            fromName: b.from_name,
            fromAddress: b.from_address,
            replyTo: b.reply_to,
            connectionId: b.connection_id,
            route: b.route,
          });
        }
        const after = await db.getSender(entry.entity_id);
        await recordConfigHistory(env, {
          projectId: entry.project_id,
          entity: "sender",
          entityId: entry.entity_id,
          before: current,
          after,
          changedAt: at,
        });
      }
      return { ok: true, reverted_id: entry.id, entity: entry.entity, entity_id: entry.entity_id, project_id: entry.project_id };
    }

    case "category": {
      if (!entry.project_id) return { ok: false, code: "invalid_history_entry", status: 400 };
      const db = scope(env, entry.project_id);
      const current = await db.getCategory(entry.entity_id);
      if (!before) {
        if (!current) return { ok: false, code: "entity_not_found", status: 404 };
        if (current.builtin === 1) return { ok: false, code: "cannot_delete_builtin", status: 409 };
        await db.deleteCategory(entry.entity_id);
        await recordConfigHistory(env, {
          projectId: entry.project_id,
          entity: "category",
          entityId: entry.entity_id,
          before: current,
          after: null,
          changedAt: at,
        });
      } else {
        const b = before as CategoryRow;
        if (!VALID_CAT_TYPES.has(b.type)) {
          return { ok: false, code: "invalid_category_type", status: 400 };
        }
        if (b.priority && !VALID_PRIORITIES.has(b.priority)) {
          return { ok: false, code: "invalid_priority", status: 400 };
        }
        if (b.reply_to && (/[\r\n]/.test(b.reply_to) || !normalizeEmail(b.reply_to))) {
          return { ok: false, code: "invalid_reply_to", status: 400 };
        }
        if (current) {
          await db.updateCategory(entry.entity_id, {
            type: b.type,
            label: b.label,
            description: b.description,
            enabled: b.enabled === 1,
            senderId: b.sender_id,
            replyTo: b.reply_to,
            layoutId: b.layout_id,
            defaultAudience: b.default_audience,
            dailyShare: b.daily_share,
            priority: b.priority,
          });
        } else {
          await db.createCategory({
            id: entry.entity_id,
            type: b.type,
            label: b.label,
            description: b.description,
            enabled: b.enabled === 1,
            senderId: b.sender_id,
            replyTo: b.reply_to,
            layoutId: b.layout_id,
            defaultAudience: b.default_audience,
            dailyShare: b.daily_share,
            priority: b.priority,
            builtin: b.builtin === 1,
          });
        }
        const after = await db.getCategory(entry.entity_id);
        await recordConfigHistory(env, {
          projectId: entry.project_id,
          entity: "category",
          entityId: entry.entity_id,
          before: current,
          after,
          changedAt: at,
        });
      }
      return { ok: true, reverted_id: entry.id, entity: entry.entity, entity_id: entry.entity_id, project_id: entry.project_id };
    }

    case "layout": {
      if (!entry.project_id) return { ok: false, code: "invalid_history_entry", status: 400 };
      const db = scope(env, entry.project_id);
      const current = await db.getLayout(entry.entity_id);
      if (!before) {
        if (!current) return { ok: false, code: "entity_not_found", status: 404 };
        await db.deleteLayout(entry.entity_id);
        await recordConfigHistory(env, {
          projectId: entry.project_id,
          entity: "layout",
          entityId: entry.entity_id,
          before: current,
          after: null,
          changedAt: at,
        });
      } else {
        const b = before as LayoutRow;
        const cats = await db.listCategories();
        const needsUnsub = cats.some(
          (c) => (c.type === "topic" || c.type === "important") && (c.layout_id === entry.entity_id || (!c.layout_id && entry.entity_id === "default")),
        );
        const lProbs = validateLayoutContent(String(b.html ?? ""), String(b.text ?? ""), {
          requireUnsubscribeAndFooter: needsUnsub,
        });
        if (lProbs.length > 0) {
          return { ok: false, code: lProbs[0]!.code, status: 400 };
        }
        if (current) {
          await db.updateLayout(entry.entity_id, { name: b.name, html: b.html, text: b.text, at });
        } else {
          await db.createLayout({ id: entry.entity_id, name: b.name, html: b.html, text: b.text, at });
        }
        const after = await db.getLayout(entry.entity_id);
        await recordConfigHistory(env, {
          projectId: entry.project_id,
          entity: "layout",
          entityId: entry.entity_id,
          before: current,
          after,
          changedAt: at,
        });
      }
      return { ok: true, reverted_id: entry.id, entity: entry.entity, entity_id: entry.entity_id, project_id: entry.project_id };
    }

    case "template": {
      if (!entry.project_id) return { ok: false, code: "invalid_history_entry", status: 400 };
      const db = scope(env, entry.project_id);
      const current = await db.getTemplate(entry.entity_id);
      if (!before) {
        if (!current) return { ok: false, code: "entity_not_found", status: 404 };
        await db.deleteTemplate(entry.entity_id);
        await recordConfigHistory(env, {
          projectId: entry.project_id,
          entity: "template",
          entityId: entry.entity_id,
          before: current,
          after: null,
          changedAt: at,
        });
      } else {
        const b = before as TemplateRow;
        const cat = await db.getCategory(entry.entity_id);
        const tProbs = validateTemplateContent(
          String(b.subject ?? ""),
          String(b.preheader ?? ""),
          String(b.body_md ?? ""),
          { allowVars: cat?.type === "transactional" },
        );
        if (tProbs.length > 0) {
          return { ok: false, code: tProbs[0]!.code, status: 400 };
        }
        const after = await db.upsertTemplate({
          categoryId: entry.entity_id,
          subject: b.subject,
          preheader: b.preheader,
          bodyMd: b.body_md,
          at,
        });
        await recordConfigHistory(env, {
          projectId: entry.project_id,
          entity: "template",
          entityId: entry.entity_id,
          before: current,
          after,
          changedAt: at,
        });
      }
      return { ok: true, reverted_id: entry.id, entity: entry.entity, entity_id: entry.entity_id, project_id: entry.project_id };
    }

    case "page_text": {
      if (!entry.project_id) return { ok: false, code: "invalid_history_entry", status: 400 };
      const db = scope(env, entry.project_id);
      const [page, key] = entry.entity_id.split(":");
      if (!page || !key) return { ok: false, code: "invalid_history_entry", status: 400 };
      const currentRows = await db.listPageTexts();
      const current = currentRows.find((r) => r.page === page && r.key === key) ?? null;
      if (!before) {
        await db.deletePageText(page, key);
        await recordConfigHistory(env, {
          projectId: entry.project_id,
          entity: "page_text",
          entityId: entry.entity_id,
          before: current,
          after: null,
          changedAt: at,
        });
      } else {
        const b = before as PageTextRow;
        await db.setPageText(page, key, b.value);
        await recordConfigHistory(env, {
          projectId: entry.project_id,
          entity: "page_text",
          entityId: entry.entity_id,
          before: current,
          after: { project_id: entry.project_id, page, key, value: b.value },
          changedAt: at,
        });
      }
      return { ok: true, reverted_id: entry.id, entity: entry.entity, entity_id: entry.entity_id, project_id: entry.project_id };
    }

    case "instance": {
      if (!before || typeof before !== "object") {
        return { ok: false, code: "cannot_revert_creation", status: 409 };
      }
      const b = before as Record<string, unknown>;
      const currentInst = await getInstance(env);
      const currentDefaults = await getInstanceDefaults(env);
      const bInst = (b.instance ?? b) as Record<string, unknown>;
      let revertedPublicUrl: string | undefined;
      if (typeof bInst.public_url === "string") {
        const trimmed = bInst.public_url.trim().slice(0, 300);
        if (trimmed) {
          const norm = normalizePublicOrigin(trimmed);
          if (!norm) {
            return { ok: false, code: "invalid_public_url", status: 400 };
          }
          revertedPublicUrl = norm;
        } else {
          revertedPublicUrl = "";
        }
      }
      let nextDefaultsSanitized: Record<string, string | null> | null = null;
      if (b.defaults !== undefined) {
        if (!b.defaults || typeof b.defaults !== "object" || Array.isArray(b.defaults)) {
          return { ok: false, code: "invalid_instance_defaults", status: 400 };
        }
        const defCheck = validateInstanceDefaultsMap(b.defaults as Record<string, unknown>, "defaults");
        if (defCheck.problems.length > 0) {
          return { ok: false, code: defCheck.problems[0]!.code, status: 400 };
        }
        nextDefaultsSanitized = defCheck.sanitized;
      }
      await updateInstance(env, {
        name: typeof bInst.name === "string" ? bInst.name.trim().slice(0, 120) : undefined,
        public_url: revertedPublicUrl,
      });
      if (nextDefaultsSanitized) {
        for (const k of Object.keys(currentDefaults)) {
          if (!(k in nextDefaultsSanitized)) await deleteInstanceDefault(env, k);
        }
        for (const [k, v] of Object.entries(nextDefaultsSanitized)) {
          if (v === null) await deleteInstanceDefault(env, k);
          else await setInstanceDefault(env, k, v);
        }
      }
      const afterInst = await getInstance(env);
      const afterDefaults = await getInstanceDefaults(env);
      await recordConfigHistory(env, {
        projectId: null,
        entity: "instance",
        entityId: entry.entity_id,
        before: { instance: currentInst, defaults: currentDefaults },
        after: { instance: afterInst, defaults: afterDefaults },
        changedAt: at,
      });
      return { ok: true, reverted_id: entry.id, entity: entry.entity, entity_id: entry.entity_id, project_id: null };
    }

    case "connection": {
      if (!before || typeof before !== "object") {
        return { ok: false, code: "cannot_revert_creation", status: 409 };
      }
      const current = await getConnection(env, entry.entity_id);
      if (!current) return { ok: false, code: "entity_not_found", status: 404 };
      const b = before as Record<string, unknown>;
      const adapter = getAdapter(current.adapter);
      if (adapter && b.settings && typeof b.settings === "object" && !Array.isArray(b.settings)) {
        const settingsObj = b.settings as ConnectionSettings;
        if ((env.ENVIRONMENT ?? "").trim().toLowerCase() === "production" && settingsObj.allow_http_dev === true) {
          return { ok: false, code: "invalid_revert_state", status: 400 };
        }
        const secretKeys = new Set(adapter.settingsSchema.filter((f) => f.secret).map((f) => f.key));
        const nonSecretProblems = adapter.validate(settingsObj, {}).filter((p) => !secretKeys.has(p.field));
        if (nonSecretProblems.length > 0) {
          return { ok: false, code: "invalid_revert_state", status: 400 };
        }
      }
      if (b.settings && typeof b.settings === "object" && !Array.isArray(b.settings)) {
        const [again] = await secretsToEnterAgain(env, current, b.settings as ConnectionSettings);
        if (again) {
          return {
            ok: false,
            code: again.code,
            status: 409,
            message: `${again.message} Change the connection itself instead of reverting.`,
          };
        }
      }
      const beforeMasked = await maskConnection(env, current);
      const updated = await updateConnection(env, entry.entity_id, {
        label: typeof b.label === "string" ? b.label : current.label,
        settings: b.settings !== undefined ? JSON.stringify(b.settings) : current.settings,
        maxPerMinute: typeof b.max_per_minute === "number" ? b.max_per_minute : current.max_per_minute,
        dailyCap: b.daily_cap === null || typeof b.daily_cap === "number" ? (b.daily_cap as number | null) : current.daily_cap,
        queueHighWater:
          b.queue_high_water === null || typeof b.queue_high_water === "number"
            ? (b.queue_high_water as number | null)
            : current.queue_high_water,
        isDefault: typeof b.is_default === "boolean" ? b.is_default : current.is_default === 1,
      });
      const afterMasked = updated ? await maskConnection(env, updated) : null;
      await recordConfigHistory(env, {
        projectId: null,
        entity: "connection",
        entityId: entry.entity_id,
        before: beforeMasked,
        after: afterMasked,
        changedAt: at,
      });
      return { ok: true, reverted_id: entry.id, entity: entry.entity, entity_id: entry.entity_id, project_id: null };
    }

    default:
      return { ok: false, code: "revert_not_supported", status: 400 };
  }
}
