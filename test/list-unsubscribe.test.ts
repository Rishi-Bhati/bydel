/**
 * What `List-Unsubscribe` offers (rule 11.4.2), in every place that builds it: campaigns, sequences and
 * single sends. A project without an unsubscribe address must not send an example address instead, and
 * one-click (`List-Unsubscribe-Post`) needs a web link to post to.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { exportConfig, importConfig } from "../src/admin-config-io";
import { DEFAULT_PROJECT_CONFIG, parseProjectConfig, validateProjectConfig } from "../src/config";
import { addSuppression, createProject, getProject, scope, updateProject } from "../src/data";
import { sendCampaignBatch, sendImmediateMessage } from "../src/delivery";
import { seedProjectCategories } from "../src/email-config";
import { createValidatedSequence, onSubscriberConfirmed, runSequencesCron, testRunSequence } from "../src/sequences";
import { setupTestDb } from "./helpers";

const AT = "2026-12-10T10:00:00.000Z";
const ONE_CLICK = "List-Unsubscribe=One-Click";
const PLACEHOLDER = "unsubscribe@example.com";
let projectId = "";
let n = 0;

/** A project as stored in the database, with the address exactly as given and one subscriber. */
async function seedProject(unsubscribeMailto: unknown): Promise<void> {
  projectId = `unsub-${++n}`;
  const config = {
    ...structuredClone(DEFAULT_PROJECT_CONFIG),
    defaults: { sender_id: "default", layout_id: "default", connection_id: null },
    unsubscribe_mailto: unsubscribeMailto,
  };
  await createProject(env, { id: projectId, name: "Harbour", status: "active", config: JSON.stringify(config) });
  const db = scope(env, projectId);
  await db.createSender({ id: "default", label: "Default", fromName: "Harbour", fromAddress: "news@example.com" });
  await db.recordSenderCheck("default", "ok", "checked in test", AT);
  await db.createLayout({
    id: "default",
    name: "Default",
    html: '{{content}}<p>{{footer_address}}</p><a href="{{unsubscribe_url}}">Unsubscribe</a>',
    text: "{{content}}\n{{footer_address}}\n{{unsubscribe_url}}",
  });
  await seedProjectCategories(env, projectId, "default", "default");
  await db.createSubscriber({
    id: "reader",
    email: "reader@example.com",
    name: null,
    status: "subscribed",
    channel: "stable",
    signupBuildChannel: "website",
    source: "website",
    signupVersion: null,
    confirmHash: null,
    confirmExpiresAt: null,
    confirmedAt: AT,
    at: AT,
  });
}

/** Unsubscribe headers of the only stored mail, with the signed token taken out of the link. */
async function sentHeaders(): Promise<Record<string, string>> {
  const db = scope(env, projectId);
  const mails = await db.listOutbox(10);
  expect(mails).toHaveLength(1);
  const headers = JSON.parse((await db.getOutboxItem(mails[0]!.id))!.headers) as Record<string, string>;
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v.replace(/\?t=[^>]+/, "?t=TOKEN")]));
}

async function sendSingle(to: string, subscriberId?: string, categoryId = "updates") {
  return sendImmediateMessage(env, { projectId, categoryId, to, subject: "Hi", html: "<p>Hi</p>", text: "Hi", subscriberId });
}

const PLACES: Record<string, () => Promise<void>> = {
  "a campaign": async () => {
    const db = scope(env, projectId);
    await db.createCampaign({
      id: `camp-${projectId}`,
      categoryId: "updates",
      subject: "Issue 1",
      preview: "",
      bodyMd: "Hello",
      audience: "all",
      platform: null,
      at: AT,
    });
    await db.queueCampaignRecipients(`camp-${projectId}`, "all", null, AT);
    expect((await sendCampaignBatch(env, projectId, `camp-${projectId}`)).sent).toBe(1);
  },
  "a sequence step": async () => {
    await seedSequence();
    expect(await onSubscriberConfirmed(env, projectId, "reader", new Date().toISOString())).toBe(1);
    expect((await runSequencesCron(env, { nowMs: Date.now() + 1000 })).sent).toBe(1);
  },
  "a sequence test run": async () => {
    await seedSequence();
    expect((await testRunSequence(env, projectId, "welcome-tour", "reader@example.com")).ok).toBe(true);
  },
  "a single send to a subscriber": async () => {
    expect((await sendSingle("reader@example.com", "reader")).ok).toBe(true);
  },
  "a single send that only has a subscriber's address": async () => {
    expect((await sendSingle("Reader@example.com", undefined, "important")).ok).toBe(true);
  },
};

async function seedSequence(): Promise<void> {
  const created = await createValidatedSequence(env, projectId, {
    id: "welcome-tour",
    name: "Welcome tour",
    trigger: "confirmed",
    status: "active",
    steps: [{ delay_minutes: 0, category_id: "updates", subject: "Step 1", body_md: "Hello" }],
  });
  expect(created.ok).toBe(true);
}

beforeEach(async () => {
  await setupTestDb();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM send_counts"),
    env.DB.prepare("DELETE FROM sequence_enrollments"),
  ]);
});

describe.each(Object.entries(PLACES))("List-Unsubscribe on %s", (_place, send) => {
  const link = () => `<https://example.com/p/${projectId}/subscribe/unsubscribe?t=TOKEN>`;

  it("offers the person's link and the project's address", async () => {
    await seedProject("leave@example.com");
    await send();
    expect(await sentHeaders()).toEqual({
      "List-Unsubscribe": `${link()}, <mailto:leave@example.com>`,
      "List-Unsubscribe-Post": ONE_CLICK,
    });
  });

  it.each([
    ["is null", null],
    ["is empty", ""],
    ["was never set", undefined],
    ["is the stored example", PLACEHOLDER],
    ["is the stored example in capitals", "Unsubscribe@Example.com"],
  ])("offers only the link when the address %s", async (_what, stored) => {
    await seedProject(stored);
    await send();
    expect(await sentHeaders()).toEqual({ "List-Unsubscribe": link(), "List-Unsubscribe-Post": ONE_CLICK });
  });
});

describe("a single send to someone who is not a subscriber", () => {
  it("offers the project's address, without one-click", async () => {
    await seedProject("leave@example.com");
    expect((await sendSingle("stranger@example.com")).ok).toBe(true);
    expect(await sentHeaders()).toEqual({ "List-Unsubscribe": "<mailto:leave@example.com>" });
  });

  it.each([[null], [PLACEHOLDER]])("is refused when the address is %s, because they could not unsubscribe", async (stored) => {
    await seedProject(stored);
    for (const category of ["updates", "important"]) {
      expect(await sendSingle("stranger@example.com", undefined, category)).toMatchObject({
        ok: false,
        code: "no_unsubscribe_target",
      });
    }
    expect(await scope(env, projectId).listOutbox(10)).toEqual([]);
  });

  it("does not affect system mail, which has no such headers", async () => {
    await seedProject(null);
    expect((await sendSingle("stranger@example.com", undefined, "test")).ok).toBe(true);
    expect(await sentHeaders()).toEqual({});
  });

  it("still reports a suppressed address as such", async () => {
    await seedProject(null);
    await addSuppression(env, "gone@example.com", "manual", AT);
    expect(await sendSingle("gone@example.com")).toMatchObject({ ok: false, code: "suppressed" });
  });
});

it("never adds one-click to a header that has no web link", async () => {
  await seedProject("leave@example.com");
  const res = await sendImmediateMessage(env, {
    projectId,
    categoryId: "updates",
    to: "reader@example.com",
    subject: "Hi",
    html: "<p>Hi</p>",
    text: "Hi",
    headers: { "list-unsubscribe": "<mailto:other@example.com>", "List-Unsubscribe-Post": ONE_CLICK },
  });
  expect(res.ok).toBe(true);
  expect(await sentHeaders()).toEqual({ "List-Unsubscribe": "<mailto:other@example.com>" });
});

describe("the unsubscribe address in project config", () => {
  it("starts empty and reads the stored example as empty", async () => {
    expect(DEFAULT_PROJECT_CONFIG.unsubscribe_mailto).toBeNull();
    expect(validateProjectConfig({ unsubscribe_mailto: PLACEHOLDER })).toMatchObject({
      ok: true,
      value: { unsubscribe_mailto: null },
    });
    expect(validateProjectConfig({ unsubscribe_mailto: "Leave@example.com" })).toMatchObject({
      ok: true,
      value: { unsubscribe_mailto: "leave@example.com" },
    });
    // Migration 0002 gives the first project of every instance the example address.
    expect(parseProjectConfig((await getProject(env, "default"))!.config).unsubscribe_mailto).toBeNull();
  });

  it("goes through export and import as none, also from an older export", async () => {
    await seedProject(PLACEHOLDER);
    const bundle = (await exportConfig(env, { projectId }))!;
    expect(bundle.projects[0]!.config.unsubscribe_mailto).toBeNull();

    for (const exported of [null, PLACEHOLDER]) {
      await updateProject(env, projectId, {
        config: JSON.stringify({ ...bundle.projects[0]!.config, unsubscribe_mailto: "leave@example.com" }),
      });
      const older = structuredClone(bundle) as unknown as { projects: { config: Record<string, unknown> }[] };
      older.projects[0]!.config.unsubscribe_mailto = exported;
      expect(await importConfig(env, older, { dryRun: false })).toMatchObject({ ok: true });
      expect(JSON.parse((await getProject(env, projectId))!.config).unsubscribe_mailto).toBeNull();
    }
  });
});
