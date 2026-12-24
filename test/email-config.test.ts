/**
 * Task H8 tests: Email configuration (docs/design/11-email-config.md).
 * Covers every row of table 11.1 (lookup order + provenance), section 11.2 (category types,
 * built-ins, presets, type-change rules), section 11.3 (layouts, templates, escaping, unknown
 * placeholders), sender checks through adapters, and every rule of section 11.4 (11.4.1–11.4.9).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";
import { clearTestAdapters, registerTestAdapter } from "../src/adapters/registry";
import type { Adapter, Capabilities, CheckResult, Connection, OutgoingMessage, SendResult } from "../src/adapters/types";
import { DEFAULT_PROJECT_CONFIG } from "../src/config";
import {
  addSuppression,
  createProject,
  listConfigHistory,
  scope,
} from "../src/data";
import {
  createValidatedConnection,
  sendCampaignBatch,
  sendImmediateMessage,
} from "../src/delivery";
import { queueCampaign } from "../src/campaigns";
import {
  BUILTIN_PLAIN_LAYOUT,
  BUILTIN_SYSTEM_CATEGORIES,
  CATEGORY_TYPE_RULES,
  checkSenderThroughAdapter,
  createValidatedCategory,
  createValidatedLayout,
  createValidatedSender,
  DEFAULT_CATEGORY_PRESETS,
  deleteValidatedCategory,
  deleteValidatedLayout,
  deleteValidatedSender,
  getImportantComplaintStatus,
  IMPORTANT_WARNING_TEXT,
  renderLayout,
  renderTemplate,
  resolveEmailConfig,
  resumeImportantCategory,
  seedProjectCategories,
  setImportantComplaintThreshold,
  updateValidatedCategory,
  updateValidatedLayout,
  updateValidatedSender,
  upsertValidatedTemplate,
} from "../src/email-config";
import { setupTestDb } from "./helpers";

const BASE_CAPS: Capabilities = {
  replyTo: true,
  customHeaders: true,
  idempotency: true,
  statusLookup: false,
  webhooks: false,
  bounces: true,
  priority: true,
  queueDepth: false,
  batchSize: 1,
  maxMessageBytes: 10 * 1024 * 1024,
};

function makeFakeAdapter(opts: {
  kind: string;
  capabilities?: Partial<Capabilities>;
  onCheckSender?: (conn: Connection, sender: string) => Promise<CheckResult> | CheckResult;
  onSend?: (conn: Connection, msg: OutgoingMessage) => Promise<SendResult> | SendResult;
}): Adapter {
  let seq = 0;
  return {
    kind: opts.kind,
    label: `Fake (${opts.kind})`,
    capabilities: { ...BASE_CAPS, ...(opts.capabilities ?? {}) },
    settingsSchema: [],
    validate: () => [],
    testConnection: async () => ({ ok: true, code: "ok", message: "ok" }),
    checkSender: async (conn, sender) =>
      opts.onCheckSender ? opts.onCheckSender(conn, sender) : { ok: true, code: "ok", message: "verified" },
    send: async (conn, msg) =>
      opts.onSend ? opts.onSend(conn, msg) : { ok: true, remote_id: `${opts.kind}-${++seq}` },
  };
}

async function seedProject(
  projectId: string,
  configOverrides: Partial<typeof DEFAULT_PROJECT_CONFIG> = {},
): Promise<void> {
  const cfg = {
    ...structuredClone(DEFAULT_PROJECT_CONFIG),
    ...configOverrides,
    brand: {
      ...DEFAULT_PROJECT_CONFIG.brand,
      wordmark: `Brand ${projectId}`,
      footer_address: `123 ${projectId} St, Example City`,
      ...(configOverrides.brand ?? {}),
    },
    defaults: {
      ...DEFAULT_PROJECT_CONFIG.defaults,
      ...(configOverrides.defaults ?? {}),
    },
    confirmation: {
      ...DEFAULT_PROJECT_CONFIG.confirmation,
      ...(configOverrides.confirmation ?? {}),
    },
  };
  await createProject(env, { id: projectId, name: `Project ${projectId}`, config: JSON.stringify(cfg) });
}

async function resetExtraTables(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM delivery_events"),
    env.DB.prepare("DELETE FROM message_latency"),
    env.DB.prepare("DELETE FROM message_stats"),
    env.DB.prepare("DELETE FROM messages"),
    env.DB.prepare("DELETE FROM suppressions"),
    env.DB.prepare("DELETE FROM send_counts"),
    env.DB.prepare("DELETE FROM mail_outbox"),
    env.DB.prepare("DELETE FROM config_history"),
    env.DB.prepare("DELETE FROM campaign_recipients WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM campaigns WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM subscriber_topics WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM subscriber_platforms WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM subscriber_installs WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM install_signups WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM install_events WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM public_request_log WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM public_request_hourly WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM blocked_origins WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM page_texts WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM subscribers WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM templates"),
    env.DB.prepare("DELETE FROM categories WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM layouts WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM senders WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM project_hosts WHERE project_id != 'default'"),
    env.DB.prepare("DELETE FROM projects WHERE id != 'default'"),
    env.DB.prepare("DELETE FROM connections WHERE id != 'outbox-default'"),
    env.DB.prepare("UPDATE connections SET is_default = 1, max_per_minute = 60, daily_cap = 500 WHERE id = 'outbox-default'"),
    env.DB.prepare("DELETE FROM instance_defaults WHERE key LIKE 'important_%'"),
    env.DB.prepare("INSERT OR REPLACE INTO instance_defaults (key, value) VALUES ('default_connection_id', 'outbox-default')"),
    env.DB.prepare("INSERT OR REPLACE INTO instance_defaults (key, value) VALUES ('daily_cap', '500')"),
    env.DB.prepare("INSERT OR REPLACE INTO instance_defaults (key, value) VALUES ('confirmation', 'on')"),
  ]);
}

describe("H8 email configuration", () => {
  beforeEach(async () => {
    await setupTestDb();
    await resetExtraTables();
  });

  afterEach(() => {
    clearTestAdapters();
  });

  // =========================================================================
  // Section 11.1: Every row of the lookup order table + provenance
  // =========================================================================

  describe("11.1 lookup order (all 5 rows)", () => {
    it("Row 1 (Sender): category.sender_id -> project.defaults.sender_id -> none (project must have a sender)", async () => {
      await seedProject("p-sender", {
        defaults: { sender_id: "proj-sender", layout_id: "default", connection_id: null },
      });
      const db = scope(env, "p-sender");
      await db.createCategory({ id: "updates", type: "topic", label: "Updates" });

      // Level 5: no sender exists -> value null, source 'none' (no instance default sender)
      const missing = await resolveEmailConfig(env, "p-sender", "updates");
      expect(missing.sender.value).toBeNull();
      expect(missing.sender.source).toBe("none");

      // Real send refuses when project has no sender
      const sendMissing = await sendImmediateMessage(env, {
        projectId: "p-sender",
        categoryId: "confirm",
        to: "alice@example.com",
        subject: "Confirm",
        html: "<p>Confirm</p>",
        text: "Confirm",
      });
      expect(sendMissing.ok).toBe(false);
      expect(sendMissing.code).toBe("sender_missing");

      // Level 4: project default sender
      await db.createSender({
        id: "proj-sender",
        label: "Project Default",
        fromName: "Project",
        fromAddress: "proj@example.com",
      });
      const fromProj = await resolveEmailConfig(env, "p-sender", "updates");
      expect(fromProj.sender.value?.id).toBe("proj-sender");
      expect(fromProj.sender.source).toBe("project");

      // Level 2: category sender overrides project default
      await db.createSender({
        id: "cat-sender",
        label: "Category Sender",
        fromName: "Updates Team",
        fromAddress: "updates@example.com",
      });
      await db.updateCategory("updates", { senderId: "cat-sender" });
      const fromCat = await resolveEmailConfig(env, "p-sender", "updates");
      expect(fromCat.sender.value?.id).toBe("cat-sender");
      expect(fromCat.sender.source).toBe("category");
    });

    it("Row 2 (Reply-to): category.reply_to -> sender.reply_to -> none (and drops when adapter lacks replyTo)", async () => {
      registerTestAdapter(makeFakeAdapter({ kind: "no-replyto", capabilities: { replyTo: false } }));
      await createValidatedConnection(env, {
        id: "conn-no-replyto",
        adapter: "no-replyto",
        label: "No Reply-To",
      });

      await seedProject("p-replyto");
      const db = scope(env, "p-replyto");
      await db.createSender({
        id: "default",
        label: "Default",
        fromName: "Project",
        fromAddress: "news@example.com",
        replyTo: null,
      });
      await db.createCategory({ id: "updates", type: "topic", label: "Updates" });

      // None set
      const noneRes = await resolveEmailConfig(env, "p-replyto", "updates");
      expect(noneRes.replyTo.value).toBeNull();
      expect(noneRes.replyTo.source).toBe("none");
      expect(noneRes.replyTo.effectiveValue).toBeNull();

      // Level 3: sender.reply_to
      await db.updateSender("default", { replyTo: "sender-reply@example.com" });
      const fromSender = await resolveEmailConfig(env, "p-replyto", "updates");
      expect(fromSender.replyTo.value).toBe("sender-reply@example.com");
      expect(fromSender.replyTo.source).toBe("sender");
      expect(fromSender.replyTo.effectiveValue).toBe("sender-reply@example.com");

      // Level 2: category.reply_to overrides sender.reply_to
      await db.updateCategory("updates", { replyTo: "cat-reply@example.com" });
      const fromCat = await resolveEmailConfig(env, "p-replyto", "updates");
      expect(fromCat.replyTo.value).toBe("cat-reply@example.com");
      expect(fromCat.replyTo.source).toBe("category");
      expect(fromCat.replyTo.effectiveValue).toBe("cat-reply@example.com");

      // Capability drop when adapter lacks replyTo
      await db.updateSender("default", { connectionId: "conn-no-replyto" });
      const dropped = await resolveEmailConfig(env, "p-replyto", "updates");
      expect(dropped.replyTo.value).toBe("cat-reply@example.com");
      expect(dropped.replyTo.effectiveValue).toBeNull();
      expect(dropped.replyTo.droppedByCapability).toBe(true);
    });

    it("Row 3 (Connection): sender.connection_id -> project.defaults.connection_id -> instance default", async () => {
      registerTestAdapter(makeFakeAdapter({ kind: "fake-conn" }));
      await createValidatedConnection(env, { id: "conn-proj", adapter: "fake-conn", label: "Project Conn" });
      await createValidatedConnection(env, { id: "conn-sender", adapter: "fake-conn", label: "Sender Conn" });

      // Level 5: instance default
      await seedProject("p-conn-inst", {
        defaults: { sender_id: "default", layout_id: "default", connection_id: null },
      });
      await scope(env, "p-conn-inst").createSender({
        id: "default",
        label: "Default",
        fromName: "Inst",
        fromAddress: "inst@example.com",
      });
      await scope(env, "p-conn-inst").createCategory({ id: "updates", type: "topic", label: "Updates" });
      const fromInst = await resolveEmailConfig(env, "p-conn-inst", "updates");
      expect(fromInst.connection.value.id).toBe("outbox-default");
      expect(fromInst.connection.source).toBe("instance");

      // Level 4: project default connection
      await seedProject("p-conn-proj", {
        defaults: { sender_id: "default", layout_id: "default", connection_id: "conn-proj" },
      });
      const dbProj = scope(env, "p-conn-proj");
      await dbProj.createSender({
        id: "default",
        label: "Default",
        fromName: "Proj",
        fromAddress: "proj@example.com",
      });
      await dbProj.createCategory({ id: "updates", type: "topic", label: "Updates" });
      const fromProj = await resolveEmailConfig(env, "p-conn-proj", "updates");
      expect(fromProj.connection.value.id).toBe("conn-proj");
      expect(fromProj.connection.source).toBe("project");

      // Level 3: sender.connection_id overrides project default
      await dbProj.updateSender("default", { connectionId: "conn-sender" });
      const fromSender = await resolveEmailConfig(env, "p-conn-proj", "updates");
      expect(fromSender.connection.value.id).toBe("conn-sender");
      expect(fromSender.connection.source).toBe("sender");
    });

    it("Row 4 (Route): sender.route -> adapter default (instance)", async () => {
      await seedProject("p-route");
      const db = scope(env, "p-route");
      await db.createSender({
        id: "default",
        label: "Default",
        fromName: "Route",
        fromAddress: "route@example.com",
        route: null,
      });
      await db.createCategory({ id: "updates", type: "topic", label: "Updates" });

      // Level 5: adapter default
      const defRoute = await resolveEmailConfig(env, "p-route", "updates");
      expect(defRoute.route.value).toBeNull();
      expect(defRoute.route.source).toBe("instance");

      // Level 3: sender.route
      await db.updateSender("default", { route: "broadcast-stream" });
      const senderRoute = await resolveEmailConfig(env, "p-route", "updates");
      expect(senderRoute.route.value).toBe("broadcast-stream");
      expect(senderRoute.route.source).toBe("sender");
    });

    it("Row 5 (Layout): campaign.layout_id -> category.layout_id -> project.defaults.layout_id -> built-in plain layout", async () => {
      await seedProject("p-layout", {
        defaults: { sender_id: "default", layout_id: "proj-layout", connection_id: null },
      });
      const db = scope(env, "p-layout");
      await db.createSender({
        id: "default",
        label: "Default",
        fromName: "Layout",
        fromAddress: "layout@example.com",
      });
      await db.createCategory({ id: "updates", type: "topic", label: "Updates" });

      // Level 5: no layout rows exist -> built-in plain layout
      const fromBuiltin = await resolveEmailConfig(env, "p-layout", "updates");
      expect(fromBuiltin.layout.value.id).toBe(BUILTIN_PLAIN_LAYOUT.id);
      expect(fromBuiltin.layout.source).toBe("builtin");

      // Level 4: project default layout
      await db.createLayout({
        id: "proj-layout",
        name: "Project Layout",
        html: "<div data-l='proj'>{{content}}<a href='{{unsubscribe_url}}'>Unsub</a>{{footer_address}}</div>",
        text: "PROJ\n{{content}}\n{{unsubscribe_url}}\n{{footer_address}}",
      });
      const fromProj = await resolveEmailConfig(env, "p-layout", "updates");
      expect(fromProj.layout.value.id).toBe("proj-layout");
      expect(fromProj.layout.source).toBe("project");

      // Level 2: category.layout_id overrides project default
      await db.createLayout({
        id: "cat-layout",
        name: "Category Layout",
        html: "<div data-l='cat'>{{content}}<a href='{{unsubscribe_url}}'>Unsub</a>{{footer_address}}</div>",
        text: "CAT\n{{content}}\n{{unsubscribe_url}}\n{{footer_address}}",
      });
      await db.updateCategory("updates", { layoutId: "cat-layout" });
      const fromCat = await resolveEmailConfig(env, "p-layout", "updates");
      expect(fromCat.layout.value.id).toBe("cat-layout");
      expect(fromCat.layout.source).toBe("category");

      // Level 1: campaign.layout_id overrides category layout
      await db.createLayout({
        id: "camp-layout",
        name: "Campaign Layout",
        html: "<div data-l='camp'>{{content}}<a href='{{unsubscribe_url}}'>Unsub</a>{{footer_address}}</div>",
        text: "CAMP\n{{content}}\n{{unsubscribe_url}}\n{{footer_address}}",
      });
      const fromCamp = await resolveEmailConfig(env, "p-layout", "updates", {
        campaignLayoutId: "camp-layout",
      });
      expect(fromCamp.layout.value.id).toBe("camp-layout");
      expect(fromCamp.layout.source).toBe("campaign");

      // Verify campaign layout is actually rendered in sendCampaignBatch!
      await db.createSubscriber({
        id: "sub-layout-1",
        email: "reader@example.com",
        name: "Reader",
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        confirmedAt: "2026-12-14T00:00:00.000Z",
        at: "2026-12-14T00:00:00.000Z",
      });
      await db.createCampaign({
        id: "camp-layout-1",
        categoryId: "updates",
        layoutId: "camp-layout",
        subject: "Layout Check",
        preview: "",
        bodyMd: "Hello layout world!",
        audience: "all",
        platform: null,
        at: "2026-12-14T00:00:00.000Z",
      });
      await queueCampaign(env, "camp-layout-1", "p-layout");
      const batch = await sendCampaignBatch(env, "p-layout", "camp-layout-1");
      expect(batch.sent).toBe(1);
      const outbox = await db.listOutbox(5);
      const mail = await db.getOutboxItem(outbox[0]!.id);
      expect(mail?.html).toContain("data-l='camp'");
      expect(mail?.text).toContain("CAMP\n");
    });
  });

  // =========================================================================
  // Section 11.2: Category types, built-ins, presets, type-change rules
  // =========================================================================

  describe("11.2 category types, built-ins, presets, and retyping", () => {
    it("seeds all 6 built-in system categories and all 5 default presets with exact types and priorities", async () => {
      expect(Object.keys(CATEGORY_TYPE_RULES).sort()).toEqual(["important", "system", "topic", "transactional"]);
      expect(BUILTIN_SYSTEM_CATEGORIES.map((c) => c.id)).toEqual([
        "confirm",
        "already_subscribed",
        "welcome",
        "preferences_saved",
        "unsubscribed",
        "test",
      ]);
      expect(DEFAULT_CATEGORY_PRESETS.map((p) => [p.label, p.type, p.priority])).toEqual([
        ["Updates", "topic", "normal"],
        ["Promotions", "topic", "bulk"],
        ["Marketing", "topic", "bulk"],
        ["Important", "important", "normal"],
        ["Misc", "topic", "bulk"],
      ]);

      await seedProject("p-presets");
      const seeded = await seedProjectCategories(env, "p-presets", { includeReleasePresets: true });
      const byId = new Map(seeded.map((c) => [c.id, c]));

      expect(byId.get("confirm")?.enabled).toBe(1);
      expect(byId.get("already_subscribed")?.enabled).toBe(1);
      expect(byId.get("welcome")?.enabled).toBe(0);
      expect(byId.get("preferences_saved")?.enabled).toBe(0);
      expect(byId.get("unsubscribed")?.enabled).toBe(0);
      expect(byId.get("test")?.enabled).toBe(1);

      expect(byId.get("updates")).toMatchObject({ type: "topic", priority: "normal", builtin: 0 });
      expect(byId.get("promotions")).toMatchObject({ type: "topic", priority: "bulk", builtin: 0 });
      expect(byId.get("marketing")).toMatchObject({ type: "topic", priority: "bulk", builtin: 0 });
      expect(byId.get("important")).toMatchObject({ type: "important", priority: "normal", builtin: 0 });
      expect(byId.get("misc")).toMatchObject({ type: "topic", priority: "bulk", builtin: 0 });
      expect(byId.get("release")).toMatchObject({ type: "topic", default_audience: "all" });
      expect(byId.get("beta_release")).toMatchObject({ type: "topic", default_audience: "beta" });

      // Built-in system categories cannot be deleted or retyped, but other fields are editable
      const delBuiltin = await deleteValidatedCategory(env, "p-presets", "welcome");
      expect(delBuiltin.ok).toBe(false);
      if (!delBuiltin.ok) expect(delBuiltin.problems[0]?.code).toBe("cannot_delete_builtin");

      const retypeBuiltin = await updateValidatedCategory(env, "p-presets", "welcome", { type: "topic" });
      expect(retypeBuiltin.ok).toBe(false);
      if (!retypeBuiltin.ok) expect(retypeBuiltin.problems[0]?.code).toBe("cannot_retype_builtin");

      const editBuiltin = await updateValidatedCategory(env, "p-presets", "welcome", {
        label: "Welcome aboard",
        enabled: true,
      });
      expect(editBuiltin.ok).toBe(true);
      if (editBuiltin.ok) {
        expect(editBuiltin.category.label).toBe("Welcome aboard");
        expect(editBuiltin.category.enabled).toBe(1);
      }

      // Presets can be renamed, edited, and deleted
      const delPreset = await deleteValidatedCategory(env, "p-presets", "misc");
      expect(delPreset.ok).toBe(true);
    });

    it("requires confirmation with opt-out count when turning topic into important, and blocks transactional retype after sent campaigns", async () => {
      await seedProject("p-retype");
      await seedProjectCategories(env, "p-retype");
      const db = scope(env, "p-retype");

      // Two subscribers opt out of 'updates'
      for (const n of [1, 2]) {
        await db.createSubscriber({
          id: `sub-opt-${n}`,
          email: `opt${n}@example.com`,
          name: null,
          status: "subscribed",
          channel: "stable",
          signupBuildChannel: "website",
          source: "website",
          signupVersion: null,
          confirmHash: null,
          confirmExpiresAt: null,
          at: "2026-12-14T00:00:00.000Z",
        });
        await db.setSubscriberOptedOutTopics(`sub-opt-${n}`, ["updates"], "2026-12-14T00:00:00.000Z");
      }

      // Without confirmTypeChange -> asks for confirmation with exact count and warning
      const unconfirmed = await updateValidatedCategory(env, "p-retype", "updates", { type: "important" });
      expect(unconfirmed.ok).toBe(false);
      if (!unconfirmed.ok) {
        expect(unconfirmed.confirmationRequired).toBe(true);
        expect(unconfirmed.optedOutCount).toBe(2);
        expect(unconfirmed.warning).toBe(IMPORTANT_WARNING_TEXT);
        expect(unconfirmed.problems[0]?.message).toBe("2 people turned this off. They will get it again.");
      }

      // With confirmTypeChange: true -> succeeds and logs config_history
      const confirmed = await updateValidatedCategory(
        env,
        "p-retype",
        "updates",
        { type: "important" },
        { confirmTypeChange: true },
      );
      expect(confirmed.ok).toBe(true);
      if (confirmed.ok) {
        expect(confirmed.category.type).toBe("important");
        expect(confirmed.warning).toBe(IMPORTANT_WARNING_TEXT);
      }
      const hist = await listConfigHistory(env, { projectId: "p-retype", entity: "category" });
      expect(hist.length).toBeGreaterThan(0);

      // Category with sent campaigns cannot become transactional
      await db.createCampaign({
        id: "camp-sent-1",
        categoryId: "updates",
        subject: "Sent",
        preview: "",
        bodyMd: "Body",
        audience: "all",
        platform: null,
        at: "2026-12-14T00:00:00.000Z",
      });
      await db.setCampaignStatus("camp-sent-1", "sent", "2026-12-14T00:01:00.000Z", { sent: 1, failed: 0 });

      const toTx = await updateValidatedCategory(env, "p-retype", "updates", { type: "transactional" });
      expect(toTx.ok).toBe(false);
      if (!toTx.ok) expect(toTx.problems[0]?.code).toBe("cannot_change_type_with_sent_campaigns");
    });
  });

  // =========================================================================
  // Section 11.3: Layouts, templates, escaping, unknown placeholder rejection
  // =========================================================================

  describe("11.3 layouts and templates", () => {
    it("escapes placeholders by default in HTML, rejects unknown placeholders, and renders templates", async () => {
      await seedProject("p-tpl");
      await seedProjectCategories(env, "p-tpl");

      // Unknown placeholder rejected in layout
      const badLayout = await createValidatedLayout(env, "p-tpl", {
        id: "bad-layout",
        name: "Bad",
        html: "<p>{{content}} {{not_a_real_placeholder}}</p>",
        text: "{{content}}",
      });
      expect(badLayout.ok).toBe(false);
      if (!badLayout.ok) expect(badLayout.problems.some((p) => p.code === "unknown_placeholder")).toBe(true);

      // Valid layout escapes HTML in subscriber.name and brand.wordmark
      const goodLayout = await createValidatedLayout(env, "p-tpl", {
        id: "clean",
        name: "Clean",
        html: "<h1>{{brand.wordmark}}</h1><p>Hi {{subscriber.name}}</p>{{content}}<a href='{{unsubscribe_url}}'>Unsub</a>{{footer_address}}",
        text: "{{brand.wordmark}}\nHi {{subscriber.name}}\n{{content}}\n{{unsubscribe_url}}\n{{footer_address}}",
      });
      expect(goodLayout.ok).toBe(true);
      if (goodLayout.ok) {
        const rendered = renderLayout(goodLayout.layout, {
          contentHtml: "<p>Safe body</p>",
          contentText: "Safe body",
          unsubscribeUrl: "https://example.com/unsub?a=1&b=2",
          footerAddress: "123 <Main> St",
          brand: { wordmark: "<script>alert(1)</script>" },
          subscriber: { name: '<b>"Eve"</b>' },
        });
        expect(rendered.html).not.toContain("<script>");
        expect(rendered.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
        expect(rendered.html).toContain("&lt;b&gt;&quot;Eve&quot;&lt;/b&gt;");
        expect(rendered.html).toContain("<p>Safe body</p>");
      }

      // Unknown placeholder rejected in template
      const badTpl = await upsertValidatedTemplate(env, "p-tpl", {
        categoryId: "confirm",
        subject: "Confirm {{evil_var}}",
        bodyMd: "Click {{confirm_url}}",
      });
      expect(badTpl.ok).toBe(false);
      if (!badTpl.ok) expect(badTpl.problems[0]?.code).toBe("unknown_placeholder");

      // Valid template saves and renders
      const goodTpl = await upsertValidatedTemplate(env, "p-tpl", {
        categoryId: "confirm",
        subject: "Confirm {{brand.wordmark}}",
        preheader: "One click for {{subscriber.email}}",
        bodyMd: "Click [here]({{confirm_url}}) to join {{brand.wordmark}}.",
      });
      expect(goodTpl.ok).toBe(true);
      if (goodTpl.ok) {
        const out = renderTemplate(goodTpl.template, {
          confirmUrl: "https://example.com/confirm?t=abc",
          brand: { wordmark: "Acme" },
          subscriber: { email: "bob@example.com" },
        });
        expect(out.subject).toBe("Confirm Acme");
        expect(out.preheader).toBe("One click for bob@example.com");
        expect(out.bodyMd).toContain("https://example.com/confirm?t=abc");
      }

      // Deleting an unused layout succeeds
      const delOk = await deleteValidatedLayout(env, "p-tpl", "clean");
      expect(delOk.ok).toBe(true);
    });
  });

  // =========================================================================
  // Section 11.4: Every single safety rule (11.4.1 through 11.4.9)
  // =========================================================================

  describe("11.4 safety rules (all 9 rules)", () => {
    it("11.4.1: layout used by topic or important category must contain {{unsubscribe_url}} and {{footer_address}}", async () => {
      await seedProject("p-r1");
      await seedProjectCategories(env, "p-r1");
      const db = scope(env, "p-r1");
      await db.createSender({
        id: "default",
        label: "Default",
        fromName: "R1",
        fromAddress: "r1@example.com",
      });

      // Layout without {{unsubscribe_url}} and {{footer_address}} is allowed for transactional/system...
      const minimal = await createValidatedLayout(env, "p-r1", {
        id: "minimal-tx",
        name: "Minimal",
        html: "<div>{{content}}</div>",
        text: "{{content}}",
      });
      expect(minimal.ok).toBe(true);

      // ...but REJECTED when creating or updating a topic or important category
      const badTopic = await createValidatedCategory(env, "p-r1", {
        id: "news",
        type: "topic",
        label: "News",
        layoutId: "minimal-tx",
      });
      expect(badTopic.ok).toBe(false);
      if (!badTopic.ok) {
        expect(badTopic.problems.some((p) => p.code === "layout_missing_required_placeholders")).toBe(true);
      }

      const badImportant = await updateValidatedCategory(env, "p-r1", "important", {
        layoutId: "minimal-tx",
      });
      expect(badImportant.ok).toBe(false);
      if (!badImportant.ok) {
        expect(badImportant.problems.some((p) => p.code === "layout_missing_required_placeholders")).toBe(true);
      }

      // Valid layout assigned to 'updates', then editing it to strip {{footer_address}} is REJECTED
      const goodLayout = await createValidatedLayout(env, "p-r1", {
        id: "list-ok",
        name: "List OK",
        html: "{{content}}<a href='{{unsubscribe_url}}'>Unsub</a>{{footer_address}}",
        text: "{{content}}\n{{unsubscribe_url}}\n{{footer_address}}",
      });
      expect(goodLayout.ok).toBe(true);
      const assignOk = await updateValidatedCategory(env, "p-r1", "updates", { layoutId: "list-ok" });
      expect(assignOk.ok).toBe(true);

      const stripFooter = await updateValidatedLayout(env, "p-r1", "list-ok", {
        html: "{{content}}<a href='{{unsubscribe_url}}'>Unsub</a>",
      });
      expect(stripFooter.ok).toBe(false);
      if (!stripFooter.ok) {
        expect(stripFooter.problems[0]?.code).toBe("layout_missing_required_placeholders");
      }

      // Defense-in-depth: campaign referencing a minimal layout is refused at queue and send time
      await db.createCampaign({
        id: "camp-bad-layout",
        categoryId: "updates",
        layoutId: "minimal-tx",
        subject: "Bad Layout",
        preview: "",
        bodyMd: "Body",
        audience: "all",
        platform: null,
        at: "2026-12-14T00:00:00.000Z",
      });
      await expect(queueCampaign(env, "camp-bad-layout", "p-r1")).rejects.toThrow(
        /layout_missing_required_placeholders/,
      );
      await db.setCampaignStatus("camp-bad-layout", "queued", "2026-12-14T00:00:00.000Z");
      const batch = await sendCampaignBatch(env, "p-r1", "camp-bad-layout");
      expect(batch.refusedCode).toBe("layout_missing_required_placeholders");
    });

    it("11.4.2: topic and important mail always carries List-Unsubscribe + List-Unsubscribe-Post and requires customHeaders", async () => {
      const captured: OutgoingMessage[] = [];
      registerTestAdapter(
        makeFakeAdapter({
          kind: "no-headers",
          capabilities: { customHeaders: false },
          onSend: (_c, m) => {
            captured.push(m);
            return { ok: true, remote_id: "nh-1" };
          },
        }),
      );
      registerTestAdapter(
        makeFakeAdapter({
          kind: "with-headers",
          capabilities: { customHeaders: true },
          onSend: (_c, m) => {
            captured.push(m);
            return { ok: true, remote_id: "wh-1" };
          },
        }),
      );
      await createValidatedConnection(env, { id: "conn-nh", adapter: "no-headers", label: "No Headers" });
      await createValidatedConnection(env, { id: "conn-wh", adapter: "with-headers", label: "With Headers" });

      await seedProject("p-r2");
      await seedProjectCategories(env, "p-r2");
      const db = scope(env, "p-r2");
      await db.createSender({
        id: "default",
        label: "Default",
        fromName: "R2",
        fromAddress: "r2@example.com",
        connectionId: "conn-nh",
      });

      // Refused on connection without customHeaders (both topic and important)
      for (const catId of ["updates", "important"]) {
        const res = await sendImmediateMessage(env, {
          projectId: "p-r2",
          categoryId: catId,
          to: "user@example.com",
          subject: "Hello",
          html: "<p>Hi</p>",
          text: "Hi",
        });
        expect(res.ok).toBe(false);
        expect(res.code).toBe("missing_capability_custom_headers");
      }

      // Allowed on connection with customHeaders, and List-Unsubscribe + List-Unsubscribe-Post are ALWAYS attached
      await db.updateSender("default", { connectionId: "conn-wh" });
      await db.createSubscriber({
        id: "sub-r2-1",
        email: "user@example.com",
        name: null,
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        at: "2026-12-14T00:00:00.000Z",
      });
      const okTopic = await sendImmediateMessage(env, {
        projectId: "p-r2",
        categoryId: "updates",
        to: "user@example.com",
        subject: "Update",
        html: "<p>Update</p>",
        text: "Update",
      });
      expect(okTopic.ok).toBe(true);
      expect(captured[0]?.headers?.["List-Unsubscribe"]).toBeTruthy();
      expect(captured[0]?.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    });

    it("11.4.3: suppressed never mailed; unsubscribed never get topic/important; topic opt-out skips topic; transactional reaches unsubscribed but never suppressed", async () => {
      await seedProject("p-r3");
      await seedProjectCategories(env, "p-r3");
      const db = scope(env, "p-r3");
      await db.createSender({
        id: "default",
        label: "Default",
        fromName: "R3",
        fromAddress: "r3@example.com",
      });
      await createValidatedCategory(env, "p-r3", {
        id: "receipts",
        type: "transactional",
        label: "Receipts",
      });

      // 1. Unsubscribed user
      await db.createSubscriber({
        id: "sub-unsub",
        email: "left@example.com",
        name: "Left",
        status: "unsubscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        at: "2026-12-14T00:00:00.000Z",
      });

      // Unsubscribed never gets topic or important
      const topicToUnsub = await sendImmediateMessage(env, {
        projectId: "p-r3",
        categoryId: "updates",
        to: "left@example.com",
        subject: "News",
        html: "<p>News</p>",
        text: "News",
      });
      expect(topicToUnsub.ok).toBe(false);
      expect(topicToUnsub.code).toBe("unsubscribed");

      const impToUnsub = await sendImmediateMessage(env, {
        projectId: "p-r3",
        categoryId: "important",
        to: "left@example.com",
        subject: "Notice",
        html: "<p>Notice</p>",
        text: "Notice",
      });
      expect(impToUnsub.ok).toBe(false);
      expect(impToUnsub.code).toBe("unsubscribed");

      // Transactional STILL reaches unsubscribed person
      const txToUnsub = await sendImmediateMessage(env, {
        projectId: "p-r3",
        categoryId: "receipts",
        to: "left@example.com",
        subject: "Receipt #1",
        html: "<p>Receipt</p>",
        text: "Receipt",
      });
      expect(txToUnsub.ok).toBe(true);

      // 2. Topic opt-out user
      await db.createSubscriber({
        id: "sub-optout",
        email: "optout@example.com",
        name: "OptOut",
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        at: "2026-12-14T00:00:00.000Z",
      });
      await db.setSubscriberOptedOutTopics("sub-optout", ["updates"], "2026-12-14T00:00:00.000Z");

      const topicToOptOut = await sendImmediateMessage(env, {
        projectId: "p-r3",
        categoryId: "updates",
        to: "optout@example.com",
        subject: "Updates",
        html: "<p>Updates</p>",
        text: "Updates",
      });
      expect(topicToOptOut.ok).toBe(false);
      expect(topicToOptOut.code).toBe("topic_opted_out");

      // Important STILL reaches subscriber who turned off every topic
      const impToOptOut = await sendImmediateMessage(env, {
        projectId: "p-r3",
        categoryId: "important",
        to: "optout@example.com",
        subject: "Security Notice",
        html: "<p>Notice</p>",
        text: "Notice",
      });
      expect(impToOptOut.ok).toBe(true);

      // 3. Globally suppressed address is NEVER mailed — not even transactional or system
      await addSuppression(env, "dead@example.com", "bounce", "p-r3");
      for (const catId of ["updates", "important", "receipts", "confirm"]) {
        const res = await sendImmediateMessage(env, {
          projectId: "p-r3",
          categoryId: catId,
          to: "dead@example.com",
          subject: "Test",
          html: "<p>Test</p>",
          text: "Test",
        });
        expect(res.ok).toBe(false);
        expect(res.code).toBe("suppressed");
      }
    });

    it("11.4.4: system and transactional mail carry only their own message, never promotion or list headers", async () => {
      await seedProject("p-r4");
      await seedProjectCategories(env, "p-r4");
      const db = scope(env, "p-r4");
      await db.createSender({
        id: "default",
        label: "Default",
        fromName: "R4",
        fromAddress: "r4@example.com",
      });
      await createValidatedCategory(env, "p-r4", {
        id: "receipts",
        type: "transactional",
        label: "Receipts",
      });

      // Promotional flag rejected on system and transactional
      const promoSys = await sendImmediateMessage(env, {
        projectId: "p-r4",
        categoryId: "confirm",
        to: "alice@example.com",
        subject: "Confirm",
        html: "<p>Confirm</p>",
        text: "Confirm",
        promotional: true,
      });
      expect(promoSys.ok).toBe(false);
      expect(promoSys.code).toBe("promotion_not_allowed");

      // List-Unsubscribe header rejected on transactional
      const listHdrTx = await sendImmediateMessage(env, {
        projectId: "p-r4",
        categoryId: "receipts",
        to: "alice@example.com",
        subject: "Receipt",
        html: "<p>Receipt</p>",
        text: "Receipt",
        headers: { "List-Unsubscribe": "<mailto:unsubscribe@example.com>" },
      });
      expect(listHdrTx.ok).toBe(false);
      expect(listHdrTx.code).toBe("list_headers_not_allowed");

      // System category cannot be queued as a campaign
      await db.createCampaign({
        id: "camp-sys",
        categoryId: "confirm",
        subject: "Bad",
        preview: "",
        bodyMd: "Body",
        audience: "all",
        platform: null,
        at: "2026-12-14T00:00:00.000Z",
      });
      await expect(queueCampaign(env, "camp-sys", "p-r4")).rejects.toThrow(/system_campaign_forbidden/);
    });

    it("11.4.5: sender must pass adapter check before real sends; editing resets check status", async () => {
      const checkedSenders: string[] = [];
      let allowSender = false;
      registerTestAdapter(
        makeFakeAdapter({
          kind: "verify-adapter",
          onCheckSender: (_conn, addr) => {
            checkedSenders.push(addr);
            return allowSender
              ? { ok: true, code: "ok", message: "domain verified" }
              : { ok: false, code: "sender_not_verified", message: "SPF/DKIM missing" };
          },
        }),
      );
      await createValidatedConnection(env, {
        id: "conn-verify",
        adapter: "verify-adapter",
        label: "Verify Adapter",
      });

      await seedProject("p-r5", {
        defaults: { sender_id: "main", layout_id: "default", connection_id: "conn-verify" },
      });
      await seedProjectCategories(env, "p-r5");

      // Newly created sender starts 'unchecked'
      const created = await createValidatedSender(env, "p-r5", {
        id: "main",
        label: "Main Sender",
        fromName: "R5",
        fromAddress: "sender@example.com",
      });
      expect(created.ok).toBe(true);
      if (created.ok) expect(created.sender.check_status).toBe("unchecked");

      // Real send refused while unchecked
      const blockedUnchecked = await sendImmediateMessage(env, {
        projectId: "p-r5",
        categoryId: "confirm",
        to: "alice@example.com",
        subject: "Confirm",
        html: "<p>Confirm</p>",
        text: "Confirm",
      });
      expect(blockedUnchecked.ok).toBe(false);
      expect(blockedUnchecked.code).toBe("sender_not_checked");

      // Test send (category 'test') is still allowed before check
      const testSend = await sendImmediateMessage(env, {
        projectId: "p-r5",
        categoryId: "test",
        to: "admin@example.com",
        subject: "[TEST] Check",
        html: "<p>Test</p>",
        text: "Test",
      });
      expect(testSend.ok).toBe(true);

      // Run adapter check -> rejected
      const failedCheck = await checkSenderThroughAdapter(env, "p-r5", "main");
      expect(failedCheck.ok).toBe(false);
      expect(failedCheck.sender?.check_status).toBe("rejected");
      expect(failedCheck.sender?.check_detail).toBe("SPF/DKIM missing");
      expect(checkedSenders).toEqual(["sender@example.com"]);

      // Real send refused while rejected
      const blockedRejected = await sendImmediateMessage(env, {
        projectId: "p-r5",
        categoryId: "confirm",
        to: "alice@example.com",
        subject: "Confirm",
        html: "<p>Confirm</p>",
        text: "Confirm",
      });
      expect(blockedRejected.ok).toBe(false);
      expect(blockedRejected.code).toBe("sender_rejected");

      // Now adapter verifies sender -> check passes and real send succeeds
      allowSender = true;
      const passedCheck = await checkSenderThroughAdapter(env, "p-r5", "main");
      expect(passedCheck.ok).toBe(true);
      expect(passedCheck.sender?.check_status).toBe("ok");

      const realSend = await sendImmediateMessage(env, {
        projectId: "p-r5",
        categoryId: "confirm",
        to: "alice@example.com",
        subject: "Confirm",
        html: "<p>Confirm</p>",
        text: "Confirm",
      });
      expect(realSend.ok).toBe(true);

      // Editing fromAddress resets check_status back to 'unchecked'
      const edited = await updateValidatedSender(env, "p-r5", "main", {
        fromAddress: "changed@example.com",
      });
      expect(edited.ok).toBe(true);
      if (edited.ok) expect(edited.sender.check_status).toBe("unchecked");

      const blockedAfterEdit = await sendImmediateMessage(env, {
        projectId: "p-r5",
        categoryId: "confirm",
        to: "alice@example.com",
        subject: "Confirm",
        html: "<p>Confirm</p>",
        text: "Confirm",
      });
      expect(blockedAfterEdit.ok).toBe(false);
      expect(blockedAfterEdit.code).toBe("sender_not_checked");

      // Deleting default sender is refused
      const delDefault = await deleteValidatedSender(env, "p-r5", "main");
      expect(delDefault.ok).toBe(false);
      if (!delDefault.ok) expect(delDefault.problems[0]?.code).toBe("sender_in_use");
    });

    it("11.4.6: tokens, idempotency keys, and project scoping are not configurable", async () => {
      await seedProject("p-r6");
      await seedProjectCategories(env, "p-r6");

      const badSender = await createValidatedSender(env, "p-r6", {
        id: "s1",
        label: "S1",
        fromName: "S1",
        fromAddress: "s1@example.com",
        project_id: "other-project",
      });
      expect(badSender.ok).toBe(false);
      if (!badSender.ok) expect(badSender.problems[0]?.code).toBe("non_configurable_field");

      const badCat = await createValidatedCategory(env, "p-r6", {
        id: "c1",
        type: "topic",
        label: "C1",
        idempotency_prefix: "custom:",
      });
      expect(badCat.ok).toBe(false);
      if (!badCat.ok) expect(badCat.problems[0]?.code).toBe("non_configurable_field");

      const badLayout = await createValidatedLayout(env, "p-r6", {
        id: "l1",
        name: "L1",
        html: "{{content}}",
        text: "{{content}}",
        token_secret: "hack",
      });
      expect(badLayout.ok).toBe(false);
      if (!badLayout.ok) expect(badLayout.problems[0]?.code).toBe("non_configurable_field");

      const badTpl = await upsertValidatedTemplate(env, "p-r6", {
        categoryId: "confirm",
        subject: "Confirm",
        bodyMd: "Hi",
        link_token: "override",
      });
      expect(badTpl.ok).toBe(false);
      if (!badTpl.ok) expect(badTpl.problems[0]?.code).toBe("non_configurable_field");
    });

    it("11.4.7: with confirmation off, unsubscribed/complained must still confirm by email, and suppressed never returns", async () => {
      await seedProject("p-r7", {
        confirmation: {
          default: "off",
          website: "off",
          hosted_page: "off",
          app: "off",
          api: "off",
          attack_fallback: true,
        },
      });
      await seedProjectCategories(env, "p-r7");
      const db = scope(env, "p-r7");
      await db.createSender({
        id: "default",
        label: "Default",
        fromName: "R7",
        fromAddress: "r7@example.com",
      });
      // Enable welcome category to verify single-opt-in welcome delivery too
      await updateValidatedCategory(env, "p-r7", "welcome", { enabled: true });

      // 1. Fresh subscriber -> immediate 'done' + welcome email sent
      const freshRes = await worker.fetch(
        new Request("https://example.com/p/p-r7/v1/subscribe", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "fresh@example.com", source: "app" }),
        }),
        env,
        {} as ExecutionContext,
      );
      expect(freshRes.status).toBe(200);
      expect((await freshRes.json()) as { next: string }).toMatchObject({ ok: true, next: "done" });
      expect((await db.subscriberByEmail("fresh@example.com"))?.status).toBe("subscribed");
      expect((await db.listOutbox(10)).some((m) => m.purpose === "welcome" && m.to_address === "fresh@example.com")).toBe(
        true,
      );

      // 2. Unsubscribed person -> MUST return via confirmation email ('check_email'), stays pending
      await db.createSubscriber({
        id: "sub-left-r7",
        email: "unsub-r7@example.com",
        name: null,
        status: "unsubscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        at: "2026-12-14T00:00:00.000Z",
      });
      const unsubRes = await worker.fetch(
        new Request("https://example.com/p/p-r7/v1/subscribe", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "unsub-r7@example.com", source: "app" }),
        }),
        env,
        {} as ExecutionContext,
      );
      expect(unsubRes.status).toBe(200);
      expect((await unsubRes.json()) as { next: string }).toMatchObject({ ok: true, next: "check_email" });
      expect((await db.subscriberByEmail("unsub-r7@example.com"))?.status).toBe("pending");

      // 3. Globally suppressed person -> never subscribed, no mail sent
      await addSuppression(env, "supp-r7@example.com", "complaint", "p-r7");
      const suppRes = await worker.fetch(
        new Request("https://example.com/p/p-r7/v1/subscribe", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "supp-r7@example.com", source: "app" }),
        }),
        env,
        {} as ExecutionContext,
      );
      expect(suppRes.status).toBe(200);
      expect(await db.subscriberByEmail("supp-r7@example.com")).toBeNull();
      expect((await db.listOutbox(20)).some((m) => m.to_address === "supp-r7@example.com")).toBe(false);
    });

    it("11.4.8: important shows warning, tracks complaint rate separately, pauses above threshold, and resumes when operator resumes", async () => {
      await seedProject("p-r8");
      await seedProjectCategories(env, "p-r8");
      const db = scope(env, "p-r8");
      await db.createSender({
        id: "default",
        label: "Default",
        fromName: "R8",
        fromAddress: "r8@example.com",
      });

      // Creating an important category returns the exact warning text
      const createdImp = await createValidatedCategory(env, "p-r8", {
        id: "security",
        type: "important",
        label: "Security Notices",
      });
      expect(createdImp.ok).toBe(true);
      if (createdImp.ok) expect(createdImp.warning).toBe(IMPORTANT_WARNING_TEXT);

      await db.createSubscriber({
        id: "sub-r8-1",
        email: "alice@example.com",
        name: "Alice",
        status: "subscribed",
        channel: "stable",
        signupBuildChannel: "website",
        source: "website",
        signupVersion: null,
        confirmHash: null,
        confirmExpiresAt: null,
        at: "2026-12-14T00:00:00.000Z",
      });

      // Queueing an important campaign returns the exact warning text
      await db.createCampaign({
        id: "camp-imp-1",
        categoryId: "security",
        subject: "Advisory 1",
        preview: "",
        bodyMd: "Important security notice.",
        audience: "all",
        platform: null,
        at: "2026-12-14T00:00:00.000Z",
      });
      const queued = await queueCampaign(env, "camp-imp-1", "p-r8");
      expect(queued.warning).toBe(IMPORTANT_WARNING_TEXT);

      // Set threshold to 5% (0.05) and insert 1 complained out of 10 messages (10% > 5%) for 'security'
      await setImportantComplaintThreshold(env, 0.05);
      const tBefore = "2026-12-14T01:00:00.000Z";
      for (let i = 0; i < 10; i++) {
        await env.DB.prepare(
          `INSERT INTO messages
             (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
              idempotency_key, status, attempts, created_at, updated_at)
           VALUES (?, 'p-r8', 'security', 'camp-imp-1', 'sub-r8-1', 'default', 'outbox-default', ?, ?, 1, ?, ?)`,
        )
          .bind(
            `msg-r8-${i}`,
            `bydel:test:p-r8:security:${i}`,
            i === 0 ? "complained" : "delivered",
            tBefore,
            tBefore,
          )
          .run();
      }

      const statusPaused = await getImportantComplaintStatus(env, "p-r8", "security");
      expect(statusPaused.sent).toBe(10);
      expect(statusPaused.complained).toBe(1);
      expect(statusPaused.complaintRate).toBeCloseTo(0.1);
      expect(statusPaused.paused).toBe(true);

      // Other categories (e.g. 'updates') are NOT affected by 'security' complaint rate
      const updatesStatus = await getImportantComplaintStatus(env, "p-r8", "updates");
      expect(updatesStatus.paused).toBe(false);

      // Important campaign is paused on send and queue
      const refusedBatch = await sendCampaignBatch(env, "p-r8", "camp-imp-1");
      expect(refusedBatch.refusedCode).toBe("important_complaint_paused");

      await db.createCampaign({
        id: "camp-imp-2",
        categoryId: "security",
        subject: "Advisory 2",
        preview: "",
        bodyMd: "Another notice.",
        audience: "all",
        platform: null,
        at: "2026-12-14T01:05:00.000Z",
      });
      await expect(queueCampaign(env, "camp-imp-2", "p-r8")).rejects.toThrow(/important_complaint_paused/);

      // Operator explicitly resumes -> campaigns can send again
      const resumed = await resumeImportantCategory(env, "p-r8", "security", "2026-12-14T02:00:00.000Z");
      expect(resumed.paused).toBe(false);
      expect(resumed.resumedAt).toBe("2026-12-14T02:00:00.000Z");

      const sentAfterResume = await sendCampaignBatch(env, "p-r8", "camp-imp-1");
      expect(sentAfterResume.refusedCode).toBeUndefined();
      expect(sentAfterResume.sent).toBe(1);
    });

    it("11.4.9: transactional category can never be a campaign and only allows one recipient per call", async () => {
      await seedProject("p-r9");
      await seedProjectCategories(env, "p-r9");
      const db = scope(env, "p-r9");
      await db.createSender({
        id: "default",
        label: "Default",
        fromName: "R9",
        fromAddress: "r9@example.com",
      });
      await createValidatedCategory(env, "p-r9", {
        id: "receipts",
        type: "transactional",
        label: "Receipts",
      });

      // Campaign with transactional category is refused at queue and send time
      await db.createCampaign({
        id: "camp-tx",
        categoryId: "receipts",
        subject: "Not allowed",
        preview: "",
        bodyMd: "Body",
        audience: "all",
        platform: null,
        at: "2026-12-14T00:00:00.000Z",
      });
      await expect(queueCampaign(env, "camp-tx", "p-r9")).rejects.toThrow(/transactional_campaign_forbidden/);

      await db.setCampaignStatus("camp-tx", "queued", "2026-12-14T00:00:00.000Z");
      const refusedBatch = await sendCampaignBatch(env, "p-r9", "camp-tx");
      expect(refusedBatch.refusedCode).toBe("transactional_campaign_forbidden");

      // Multiple recipients in transactional send are refused
      const multi = await sendImmediateMessage(env, {
        projectId: "p-r9",
        categoryId: "receipts",
        to: "a@example.com, b@example.com",
        subject: "Receipt",
        html: "<p>Receipt</p>",
        text: "Receipt",
      });
      expect(multi.ok).toBe(false);
      expect(multi.code).toBe("transactional_single_recipient_only");

      // Single recipient transactional send succeeds
      const single = await sendImmediateMessage(env, {
        projectId: "p-r9",
        categoryId: "receipts",
        to: "a@example.com",
        subject: "Receipt",
        html: "<p>Receipt</p>",
        text: "Receipt",
      });
      expect(single.ok).toBe(true);
    });
  });
});
