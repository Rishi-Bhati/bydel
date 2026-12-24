import { SELF, env } from "cloudflare:test";
import { firstRunCode } from "./helpers";
import { expect, it } from "vitest";
import { scope, type ProjectScope } from "../src/data";
import { seedClashProjects, type ClashFixture } from "./helpers";

export interface ClashCaseOptions {
  /** Also seed clashing subscriber/install/campaign/outbox rows in project 'default'. */
  seedDefault?: boolean;
  /** Sign in as admin (changing the default password if needed) so `adminFetch` is authenticated. */
  withAdmin?: boolean;
}

export interface ClashContext {
  fixture: ClashFixture;
  scopeA: ProjectScope;
  scopeB: ProjectScope;
  scopeDefault: ProjectScope;
  fetchA: (subpath: string, init?: RequestInit) => Promise<Response>;
  fetchB: (subpath: string, init?: RequestInit) => Promise<Response>;
  fetchDefault: (path: string, init?: RequestInit) => Promise<Response>;
  fetchHostA: (path: string, init?: RequestInit) => Promise<Response>;
  fetchHostB: (path: string, init?: RequestInit) => Promise<Response>;
  adminFetch: (path: string, init?: RequestInit) => Promise<Response>;
}

const TEST_ADMIN_PASSWORD = "clash-suite-admin-password-2026";
const ADMIN_COOKIE_RE = /bydel_admin=([^;]+)/;

export function jsonPost(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  };
}

export function jsonPatch(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "PATCH",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  };
}

export function jsonPut(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  };
}

export function formPost(fields: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  };
}

async function seedDefaultClashRows(fixture: ClashFixture): Promise<void> {
  const id = "default";
  await env.DB.batch([
    env.DB.prepare("DELETE FROM campaign_recipients WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM campaigns WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM subscriber_topics WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM subscriber_platforms WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM subscriber_installs WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM install_signups WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM install_events WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM mail_outbox WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM project_api_keys WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM project_attack_state WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM signup_rate_windows WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM subscribers WHERE project_id = ?").bind(id),
  ]);

  const db = scope(env, id);
  const at = "2026-12-10T10:00:00.000Z";
  await db.createSubscriber({
    id: fixture.sharedSubscriberId,
    email: fixture.sharedEmail,
    name: "Default Reader",
    status: "subscribed",
    channel: "stable",
    signupBuildChannel: "website",
    source: "website",
    signupVersion: null,
    confirmHash: null,
    confirmExpiresAt: null,
    confirmedAt: at,
    consentAt: at,
    at,
  });
  await db.touchPlatform(fixture.sharedSubscriberId, "linux", "1.0.0", "stable", at);
  await db.linkInstall(fixture.sharedInstallId, fixture.sharedSubscriberId, "linux", "1.0.0", "stable", at);
  await db.createCampaign({
    id: fixture.sharedCampaignId,
    categoryId: fixture.sharedCategoryId,
    subject: "Default Issue 1",
    preview: "Preview for Default",
    bodyMd: "Hello from Default",
    audience: "all",
    platform: null,
    at,
  });
}

async function authenticateAdmin(): Promise<string> {
  await env.DB.prepare(
    "DELETE FROM settings WHERE key IN ('admin_password_hash', 'admin_password_set_at')",
  ).run();

  const loginRes = await SELF.fetch("https://example.com/api/newsletter/admin/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: await firstRunCode() }),
  });
  expect(loginRes.status).toBe(200);
  const loginMatch = ADMIN_COOKIE_RE.exec(loginRes.headers.get("set-cookie") ?? "");
  expect(loginMatch?.[1]).toBeTruthy();

  const changeRes = await SELF.fetch("https://example.com/api/newsletter/admin/password", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `bydel_admin=${loginMatch![1]}`,
      "x-bydel-admin": "1",
    },
    body: JSON.stringify({
      current_password: await firstRunCode(),
      new_password: TEST_ADMIN_PASSWORD,
    }),
  });
  expect(changeRes.status).toBe(200);
  const changeMatch = ADMIN_COOKIE_RE.exec(changeRes.headers.get("set-cookie") ?? "");
  expect(changeMatch?.[1]).toBeTruthy();
  return `bydel_admin=${changeMatch![1]}`;
}

export async function createClashContext(opts: ClashCaseOptions = {}): Promise<ClashContext> {
  const fixture = await seedClashProjects();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_limits"),
    env.DB.prepare("DELETE FROM suppressions"),
    env.DB.prepare("DELETE FROM suppression_hashes"),
    env.DB.prepare("DELETE FROM messages"),
    env.DB.prepare("DELETE FROM send_counts"),
  ]);

  if (opts.seedDefault) {
    await seedDefaultClashRows(fixture);
  }

  const adminCookie = opts.withAdmin ? await authenticateAdmin() : "";

  const fetchWith = (base: string, path: string, init: RequestInit = {}) => {
    const normalized = path.startsWith("/") ? path : `/${path}`;
    return SELF.fetch(`${base}${normalized}`, init);
  };

  return {
    fixture,
    scopeA: scope(env, fixture.projectA),
    scopeB: scope(env, fixture.projectB),
    scopeDefault: scope(env, "default"),
    fetchA: (subpath, init) => fetchWith(`https://example.com/p/${fixture.projectA}`, subpath, init),
    fetchB: (subpath, init) => fetchWith(`https://example.com/p/${fixture.projectB}`, subpath, init),
    fetchDefault: (path, init) => fetchWith("https://example.com", path, init),
    fetchHostA: (path, init) => fetchWith("https://alpha.example.com", path, init),
    fetchHostB: (path, init) => fetchWith("https://beta.example.com", path, init),
    adminFetch: (path, init = {}) => {
      if (!adminCookie) {
        throw new Error("adminFetch requires { withAdmin: true } in clashCase options");
      }
      const headers = new Headers(init.headers);
      headers.set("cookie", adminCookie);
      headers.set("x-bydel-admin", "1");
      if (init.body && !headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
      return fetchWith("https://example.com", path, { ...init, headers });
    },
  };
}

/**
 * Define one clash test case against two clashing projects A and B (and optionally default).
 * Runs `fnA(ctx)` and `fnB(ctx)` against freshly seeded clashing rows, then calls `assert`.
 */
export function clashCase<A = unknown, B = unknown>(
  name: string,
  fnA: (ctx: ClashContext) => Promise<A>,
  fnB: (ctx: ClashContext) => Promise<B>,
  assert: (resultA: A, resultB: B, ctx: ClashContext) => Promise<void> | void,
  opts: ClashCaseOptions = {},
): void {
  it(name, async () => {
    const ctx = await createClashContext(opts);
    const resultA = await fnA(ctx);
    const resultB = await fnB(ctx);
    await assert(resultA, resultB, ctx);
  });
}

/**
 * Shorthand for admin endpoints (acts on default project while alpha and beta-proj hold clashing rows).
 */
export function adminClashCase<A = unknown, B = unknown>(
  name: string,
  fnDefault: (ctx: ClashContext) => Promise<A>,
  fnOther: (ctx: ClashContext) => Promise<B>,
  assert: (resultDefault: A, resultOther: B, ctx: ClashContext) => Promise<void> | void,
): void {
  clashCase(name, fnDefault, fnOther, assert, { seedDefault: true, withAdmin: true });
}
