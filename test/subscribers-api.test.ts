/**
 * Task I1: server-side subscriber API and API key permissions (design/16-integration.md 16.7).
 */
import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { parseProjectConfig } from "../src/config";
import { addSuppression, getProject, scope, updateProject } from "../src/data";
import { createValidatedCategory } from "../src/email-config";
import { SUBSCRIBERS_API_LIMIT } from "../src/routes/subscribers-api";
import { createProjectApiKey, type ApiKeyPermission } from "../src/send-api";
import { createClashContext, jsonPatch, jsonPost, type ClashContext } from "./clash-helpers";

interface View {
  email: string;
  name: string | null;
  status: string;
  subscribed: boolean;
  topics: string[];
}
interface Answer {
  ok: boolean;
  error?: string;
  next?: string;
  deleted?: boolean;
  subscriber?: View | null;
}

let ctx: ClashContext;
let projectA: string;
let projectB: string;
let keyA: string;
let keyB: string;

async function makeKey(project: string, permissions: ApiKeyPermission[] = ["subscribers"]): Promise<string> {
  const res = await createProjectApiKey(env, project, { label: "Backend", permissions });
  if (!res.ok) throw new Error(JSON.stringify(res.problems));
  return res.key;
}

async function configure(project: string, change: (cfg: ReturnType<typeof parseProjectConfig>) => void) {
  const cfg = parseProjectConfig((await getProject(env, project))!.config);
  change(cfg);
  await updateProject(env, project, { config: JSON.stringify(cfg) });
}
const trustVerified = (project: string) => configure(project, (c) => void (c.confirmation.trust_verified_email = true));

async function call(path: string, body: unknown, opts: { key?: string; project?: string; headers?: Record<string, string> } = {}) {
  const res = await SELF.fetch(
    `https://example.com/p/${opts.project ?? projectA}/v1/subscribers${path}`,
    jsonPost(body, { authorization: `Bearer ${opts.key ?? keyA}`, "cf-connecting-ip": "203.0.113.9", ...opts.headers }),
  );
  return { status: res.status, res, body: (await res.json()) as Answer };
}

const mailTo = async (project: string, to: string) =>
  (
    await env.DB.prepare("SELECT category_id FROM messages WHERE project_id = ? AND to_address = ? ORDER BY created_at")
      .bind(project, to)
      .all<{ category_id: string }>()
  ).results.map((r) => r.category_id);

beforeEach(async () => {
  ctx = await createClashContext({ withAdmin: true });
  projectA = ctx.fixture.projectA;
  projectB = ctx.fixture.projectB;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_limits"),
    env.DB.prepare("DELETE FROM suppressions"),
    env.DB.prepare("DELETE FROM messages"),
    env.DB.prepare("DELETE FROM project_api_keys"),
    env.DB.prepare("UPDATE senders SET check_status = 'ok'"),
  ]);
  for (const p of [projectA, projectB]) {
    for (const id of ["tips", "offers"]) {
      await createValidatedCategory(env, p, { id, type: "topic", label: id, description: id });
    }
  }
  keyA = await makeKey(projectA);
  keyB = await makeKey(projectB);
});

describe("API key permissions", () => {
  it("needs a key with the subscribers permission; nothing else opens the endpoints", async () => {
    const url = `https://example.com/p/${projectA}/v1/subscribers/lookup`;
    expect((await SELF.fetch(url, jsonPost({ email: "a@example.com" }))).status).toBe(401);
    expect((await call("/lookup", { email: "a@example.com" }, { key: "bydel_sk_not_a_real_key_000000" })).body.error).toBe("invalid_api_key");

    await createValidatedCategory(env, projectA, { id: "receipts", type: "transactional", label: "R", description: "R" });
    const sendOnly = await createProjectApiKey(env, projectA, { label: "Send", categories: ["receipts"] });
    if (!sendOnly.ok) throw new Error("key");
    expect(sendOnly.apiKey.permissions).toEqual(["send"]);
    const denied = await call("/lookup", { email: "a@example.com" }, { key: sendOnly.key });
    expect([denied.status, denied.body.error]).toEqual([403, "permission_denied"]);

    // And the other way round: a subscribers key cannot send.
    const send = await SELF.fetch(
      `https://example.com/p/${projectA}/v1/send`,
      jsonPost({ category: "receipts", to: "a@example.com" }, { authorization: `Bearer ${keyA}` }),
    );
    expect(send.status).toBe(403);
    expect(((await send.json()) as Answer).error).toBe("permission_denied");
  });

  it("stops working at once when the key is revoked", async () => {
    await env.DB.prepare("UPDATE project_api_keys SET revoked_at = '2026-12-01' WHERE project_id = ?").bind(projectA).run();
    expect((await call("/lookup", { email: "a@example.com" })).body.error).toBe("api_key_revoked");
  });

  it("creates, changes and validates permissions through the admin API", async () => {
    const base = `/api/admin/projects/${projectA}/send-keys`;
    const made = await ctx.adminFetch(base, jsonPost({ label: "App", permissions: ["subscribers"] }));
    expect(made.status).toBe(201);
    const { api_key } = (await made.json()) as { api_key: { id: string; permissions: string[]; categories: string[] } };
    expect(api_key).toMatchObject({ permissions: ["subscribers"], categories: [] });

    const bad = async (init: RequestInit, path = base) => ((await (await ctx.adminFetch(path, init)).json()) as Answer).error;
    expect(await bad(jsonPost({ label: "x", permissions: [] }))).toBe("permissions_required");
    expect(await bad(jsonPost({ label: "x", permissions: ["admin"] }))).toBe("invalid_permission");
    expect(await bad(jsonPost({ label: "x", permissions: ["subscribers"], categories: ["receipts"] }))).toBe("categories_need_send");
    // Send still needs categories, including when it is added later.
    expect(await bad(jsonPost({ label: "x" }))).toBe("categories_required");
    expect(await bad(jsonPatch({ permissions: ["send", "subscribers"] }), `${base}/${api_key.id}`)).toBe("categories_required");

    await createValidatedCategory(env, projectA, { id: "receipts", type: "transactional", label: "R", description: "R" });
    const both = await ctx.adminFetch(`${base}/${api_key.id}`, jsonPatch({ permissions: ["send", "subscribers"], categories: ["receipts"] }));
    expect(((await both.json()) as { api_key: unknown }).api_key).toMatchObject({ permissions: ["send", "subscribers"], categories: ["receipts"] });
    const dropped = await ctx.adminFetch(`${base}/${api_key.id}`, jsonPatch({ permissions: ["subscribers"] }));
    expect(((await dropped.json()) as { api_key: unknown }).api_key).toMatchObject({ permissions: ["subscribers"], categories: [] });
  });

  it("answers no browser: POST only, no CORS headers even for an allowed website", async () => {
    await configure(projectA, (c) => void (c.cors_origins = ["https://app.example.com"]));
    const url = `https://example.com/p/${projectA}/v1/subscribers`;
    const preflight = await SELF.fetch(url, { method: "OPTIONS", headers: { origin: "https://app.example.com" } });
    expect(preflight.status).toBe(405);
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
    const post = await call("/lookup", { email: "a@example.com" }, { headers: { origin: "https://app.example.com" } });
    expect(post.res.headers.get("access-control-allow-origin")).toBeNull();
    expect((await SELF.fetch(`${url}/lookup`)).status).toBe(405);
    expect((await call("/nope", { email: "a@example.com" })).status).toBe(404);
    expect((await call("/constructor", { email: "a@example.com" })).status).toBe(404);
  });
});

describe("subscribe", () => {
  it("sends a confirmation email by default, even when the app says the address is verified", async () => {
    const r = await call("", { email: "New@Example.com", name: "Sam", topics: ["tips"], email_verified: true, consent_version: "signup-2026-12" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ next: "check_email", subscriber: { email: "new@example.com", name: "Sam", status: "pending", subscribed: false } });
    expect(r.body.subscriber!.topics).toContain("tips");
    expect(r.body.subscriber!.topics).not.toContain("offers");
    expect(await mailTo(projectA, "new@example.com")).toEqual(["confirm"]);
    const row = (await ctx.scopeA.subscriberByEmail("new@example.com"))!;
    expect(row).toMatchObject({ consent_method: "double_opt_in", consent_source: "api", consent_at: null, consent_text_version: "signup-2026-12", source: "api" });
  });

  it("subscribes a verified address at once when the project trusts the app, and only then", async () => {
    await trustVerified(projectA);
    const unverified = await call("", { email: "unverified@example.com" });
    expect(unverified.body.next).toBe("check_email");
    const verified = await call("", { email: "verified@example.com", email_verified: true });
    expect(verified.body).toMatchObject({ next: "done", subscriber: { status: "subscribed", subscribed: true } });
    expect(await mailTo(projectA, "verified@example.com")).not.toContain("confirm");
    const row = (await ctx.scopeA.subscriberByEmail("verified@example.com"))!;
    expect(row.consent_method).toBe("single_opt_in");
    expect(row.consent_at).toBeTruthy();
    expect((await call("", { email: "x@example.com", email_verified: "true" })).body.error).toBe("invalid_email_verified");
  });

  it("never brings back someone who left without a new confirmation, in one step or two", async () => {
    await trustVerified(projectA);
    const email = "left@example.com";
    await call("", { email, email_verified: true });
    expect((await call("/unsubscribe", { email })).body.subscriber!.status).toBe("unsubscribed");
    for (let i = 0; i < 2; i++) {
      const again = await call("", { email, email_verified: true });
      expect(again.body.next).toBe("check_email");
      expect(again.body.subscriber!.subscribed).toBe(false);
    }
    expect((await mailTo(projectA, email)).filter((c) => c === "confirm")).toHaveLength(1);
  });

  it("keeps topics declined by someone who still has to confirm, and switches none back on", async () => {
    const at = "2026-12-01T00:00:00.000Z";
    for (const state of ["new", "pending", "unsubscribed"] as const) {
      const email = `declined-${state}@example.com`;
      if (state !== "new") {
        await call("", { email });
        const row = (await ctx.scopeA.subscriberByEmail(email))!;
        if (state === "unsubscribed") await ctx.scopeA.unsubscribeSubscriber(row.id, at);
      }
      expect((await call("", { email, topics: ["tips"] })).body.subscriber!.topics).not.toContain("offers");
      const again = await call("", { email, topics: ["tips", "offers"] });
      expect(again.body.subscriber!.topics, state).toContain("tips");
      expect(again.body.subscriber!.topics, state).not.toContain("offers");
    }
  });

  it("saves a new subscriber and their declined topics together or not at all", async () => {
    const id = crypto.randomUUID();
    const input = {
      id, email: "whole@example.com", name: null, channel: "stable", signupBuildChannel: "unknown", source: "api",
      signupVersion: null, confirmHash: null, confirmExpiresAt: null, optedOutTopics: ["not-a-topic"], at: "2026-12-01T00:00:00.000Z",
    } as const;
    await expect(ctx.scopeA.createSubscriber({ ...input, optedOutTopics: [...input.optedOutTopics] })).rejects.toThrow();
    expect(await ctx.scopeA.subscriberById(id)).toBeNull();
  });

  it("leaves an existing subscriber alone unless the address is verified, then only adds topics", async () => {
    await trustVerified(projectA);
    const email = "member@example.com";
    await call("", { email, email_verified: true, topics: ["tips"] });
    const stranger = await call("", { email, name: "Mallory", topics: ["offers"] });
    expect(stranger.body).toMatchObject({ next: "done", subscriber: { name: null } });
    expect(stranger.body.subscriber!.topics).not.toContain("offers");
    const owner = await call("", { email, name: "Sam", topics: ["offers"], email_verified: true });
    expect(owner.body.subscriber!.name).toBe("Sam");
    expect(owner.body.subscriber!.topics).toEqual(expect.arrayContaining(["tips", "offers"]));
    expect(await mailTo(projectA, email)).not.toContain("already_subscribed");
  });

  it("refuses suppressed addresses and bad input", async () => {
    await addSuppression(env, "bounced@example.com", "bounce");
    expect((await call("", { email: "bounced@example.com" })).body.error).toBe("suppressed");
    const errors: [unknown, string][] = [
      [{}, "invalid_email"],
      [{ email: ["a@example.com"] }, "invalid_email"],
      [{ email: "a@example.com", name: "x\r\nBcc: y" }, "invalid_name"],
      [{ email: "a@example.com", topics: ["nope"] }, "invalid_topics"],
      [{ email: "a@example.com", channel: "nope" }, "invalid_channel"],
      [{ email: "a@example.com", source: "no spaces" }, "invalid_source"],
      [{ email: "a@example.com", consent_version: "<b>" }, "invalid_consent_version"],
    ];
    for (const [body, error] of errors) {
      const r = await call("", body);
      expect([r.status, r.body.error]).toEqual([400, error]);
    }
    expect(await ctx.scopeA.subscriberByEmail("a@example.com")).toBeNull();
  });

  it("works past the public form limits: closed signup, bot check, attack mode and many users on one IP", async () => {
    await configure(projectA, (c) => {
      c.public_signup = false;
      c.turnstile = { ...(c.turnstile ?? { site_key: null, allowed_hostnames: [] }), mode: "always" } as typeof c.turnstile;
    });
    for (let i = 0; i < 25; i++) {
      expect((await call("", { email: `user${i}@example.com` })).status).toBe(200);
    }
  }, 30_000);

  it("has its own limit per key", async () => {
    await call("/lookup", { email: "a@example.com" });
    await env.DB.prepare("UPDATE rate_limits SET count = ? WHERE count = 1").bind(SUBSCRIBERS_API_LIMIT).run();
    const r = await call("/lookup", { email: "a@example.com" });
    expect(r.status).toBe(429);
    expect(Number(r.res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("two calls at once for one new address make one subscriber", async () => {
    await trustVerified(projectA);
    const rs = await Promise.all([1, 2, 3].map(() => call("", { email: "race@example.com", email_verified: true })));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM subscribers WHERE project_id = ? AND email = 'race@example.com'").bind(projectA).first<{ n: number }>();
    expect(n!.n).toBe(1);
  });
});

describe("lookup, update, unsubscribe, change-email, delete", () => {
  beforeEach(async () => {
    await trustVerified(projectA);
    await call("", { email: "sam@example.com", name: "Sam", topics: ["tips"], email_verified: true });
  });

  it("answers null for an address that is not on the list", async () => {
    expect((await call("/lookup", { email: "nobody@example.com" })).body).toEqual({ ok: true, subscriber: null });
    expect((await call("/unsubscribe", { email: "nobody@example.com" })).body).toEqual({ ok: true, subscriber: null });
    expect((await call("/delete", { email: "nobody@example.com" })).body).toEqual({ ok: true, deleted: false });
    expect((await call("/update", { email: "nobody@example.com", name: "x" })).status).toBe(404);
  });

  it("replaces topics and changes only what was sent", async () => {
    const r = await call("/update", { email: "sam@example.com", topics: ["offers"] });
    expect(r.body.subscriber).toMatchObject({ name: "Sam", topics: ["offers"] });
    expect((await call("/update", { email: "sam@example.com", name: null })).body.subscriber).toMatchObject({ name: null, topics: ["offers"] });
    expect((await call("/update", { email: "sam@example.com" })).body.error).toBe("nothing_to_update");
    expect((await call("/update", { email: "sam@example.com", status: "subscribed" })).body.error).toBe("nothing_to_update");
  });

  it("keeps an opt-out from a topic that is disabled at the time", async () => {
    await env.DB.prepare("UPDATE categories SET enabled = 0 WHERE project_id = ? AND id = 'offers'").bind(projectA).run();
    await call("/update", { email: "sam@example.com", topics: ["tips"] });
    await env.DB.prepare("UPDATE categories SET enabled = 1 WHERE project_id = ? AND id = 'offers'").bind(projectA).run();
    expect((await call("/lookup", { email: "sam@example.com" })).body.subscriber!.topics).not.toContain("offers");
  });

  it("moves a subscription to a verified new address and erases the old one", async () => {
    const before = (await ctx.scopeA.subscriberByEmail("sam@example.com"))!;
    const move = { email: "sam@example.com", new_email: "sam.new@example.com" };
    expect((await call("/change-email", move)).body.error).toBe("verified_email_required");
    const r = await call("/change-email", { ...move, email_verified: true });
    expect(r.body.subscriber).toMatchObject({ email: "sam.new@example.com", name: "Sam", subscribed: true });
    expect(r.body.subscriber!.topics).not.toContain("offers");
    expect(await ctx.scopeA.subscriberByEmail("sam@example.com")).toBeNull();
    // Links in old mail carry the old id, so they must not reach the new row.
    expect((await ctx.scopeA.subscriberByEmail("sam.new@example.com"))!.id).not.toBe(before.id);
  });

  it("does not move onto an address that is taken, suppressed or invalid, or move someone who left", async () => {
    await call("", { email: "other@example.com", email_verified: true });
    await addSuppression(env, "dead@example.com", "bounce");
    const move = async (new_email: string) =>
      (await call("/change-email", { email: "sam@example.com", new_email, email_verified: true })).body.error;
    expect(await move("other@example.com")).toBe("subscriber_exists");
    expect(await move("dead@example.com")).toBe("suppressed");
    expect(await move("nope")).toBe("invalid_new_email");
    await call("/unsubscribe", { email: "sam@example.com" });
    expect(await move("fresh@example.com")).toBe("not_subscribed");
    expect(await move("sam@example.com")).toBe("not_subscribed");
    expect(await ctx.scopeA.subscriberByEmail("fresh@example.com")).toBeNull();
  });

  it("an unsubscribe that lands during a move wins, and nothing is copied", async () => {
    const sam = (await ctx.scopeA.subscriberByEmail("sam@example.com"))!;
    await call("/unsubscribe", { email: "sam@example.com" });
    // What change-email runs after it has read the row as subscribed.
    const moved = await ctx.scopeA.moveSubscribedToEmail({
      oldId: sam.id, newId: crypto.randomUUID(), newEmail: "late@example.com", consentSource: "api", at: new Date().toISOString(),
    });
    expect(moved).toBe(false);
    expect(await ctx.scopeA.subscriberByEmail("late@example.com")).toBeNull();
    expect((await ctx.scopeA.subscriberByEmail("sam@example.com"))!.status).toBe("unsubscribed");
  });

  it("two moves at once leave one subscriber, not two", async () => {
    const rs = await Promise.all(
      ["one", "two", "three"].map((n) => call("/change-email", { email: "sam@example.com", new_email: `${n}@example.com`, email_verified: true })),
    );
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    const left = await env.DB.prepare("SELECT email FROM subscribers WHERE project_id = ? AND email IN ('sam@example.com','one@example.com','two@example.com','three@example.com')").bind(projectA).all();
    expect(left.results).toHaveLength(1);
  });

  it("a taken address leaves the old subscription as it was", async () => {
    const sam = (await ctx.scopeA.subscriberByEmail("sam@example.com"))!;
    await call("", { email: "other@example.com", email_verified: true });
    await expect(ctx.scopeA.moveSubscribedToEmail({
      oldId: sam.id, newId: crypto.randomUUID(), newEmail: "other@example.com", consentSource: "api", at: new Date().toISOString(),
    })).rejects.toThrow();
    expect((await ctx.scopeA.subscriberByEmail("sam@example.com"))!.status).toBe("subscribed");
  });

  it("refuses a blank channel instead of resetting it", async () => {
    for (const channel of ["", "   ", 5]) {
      expect((await call("/update", { email: "sam@example.com", channel })).body.error).toBe("invalid_channel");
    }
  });

  it("deletes everything the project holds about the person", async () => {
    expect((await call("/delete", { email: "sam@example.com" })).body).toEqual({ ok: true, deleted: true });
    expect(await ctx.scopeA.subscriberByEmail("sam@example.com")).toBeNull();
    expect(await mailTo(projectA, "sam@example.com")).toEqual([]);
  });

  it("shows calls in the live check without the address", async () => {
    await call("/lookup", { email: "sam@example.com" });
    const rows = (await env.DB.prepare("SELECT * FROM public_request_log WHERE project_id = ?").bind(projectA).all()).results;
    expect(rows.some((r) => r.endpoint === "subscribers/lookup" && r.result === "ok")).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("sam@example.com");
  });
});

describe("clash: two projects, same email, same ids", () => {
  it("a key opens only its own project", async () => {
    for (const path of ["", "/lookup", "/update", "/unsubscribe", "/change-email", "/delete"]) {
      const r = await call(path, { email: ctx.fixture.sharedEmail, new_email: "n@example.com", name: "x", email_verified: true }, { key: keyB, project: projectA });
      expect([path, r.status, r.body.error]).toEqual([path, 401, "invalid_api_key"]);
    }
  });

  it("every write in one project leaves the same person in the other untouched", async () => {
    await trustVerified(projectA);
    const email = ctx.fixture.sharedEmail;
    const before = JSON.stringify([await ctx.scopeB.subscriberByEmail(email), await ctx.scopeB.listSubscriberOptedOutTopics(ctx.fixture.sharedSubscriberId)]);
    expect((await call("", { email, topics: ["tips"], email_verified: true })).status).toBe(200);
    expect((await call("/update", { email, name: "Changed in A", topics: ["offers"] })).status).toBe(200);
    expect((await call("/change-email", { email, new_email: "moved@example.com", email_verified: true })).status).toBe(200);
    expect((await call("/unsubscribe", { email: "moved@example.com" })).status).toBe(200);
    expect((await call("/delete", { email: "moved@example.com" })).status).toBe(200);
    const after = JSON.stringify([await ctx.scopeB.subscriberByEmail(email), await ctx.scopeB.listSubscriberOptedOutTopics(ctx.fixture.sharedSubscriberId)]);
    expect(after).toBe(before);
    expect(await scope(env, projectB).subscriberByEmail("moved@example.com")).toBeNull();
  });
});

it("only an admin-scope change can turn on trust for verified addresses", async () => {
  const r = await ctx.adminFetch(`/api/admin/projects/${projectA}`, jsonPatch({ config: { confirmation: { trust_verified_email: true } } }));
  expect(r.status).toBe(200);
  const cfg = parseProjectConfig((await getProject(env, projectA))!.config);
  expect(cfg.confirmation).toMatchObject({ trust_verified_email: true, attack_fallback: true });
  const { projectPatchRequiresAdmin } = await import("../src/admin-scopes");
  expect(projectPatchRequiresAdmin({ config: { confirmation: { trust_verified_email: true } } })).toBe(true);
});
