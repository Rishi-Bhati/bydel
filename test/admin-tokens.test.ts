import { beforeEach, describe, expect, it } from "vitest";
import { firstRunCode } from "./helpers";
import { SELF, env } from "cloudflare:test";
import { ADMIN_HEADER } from "../src/http";
import { sha256Hex } from "../src/auth";
import { seedClashProjects, type ClashFixture } from "./helpers";

const PASSWORD = "correct-horse-battery-staple-42";

function extractCookie(res: Response): string {
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function bootstrapAdminCookie(): Promise<string> {
  const login = await SELF.fetch("https://example.com/api/admin/login", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.10" },
    body: JSON.stringify({ password: await firstRunCode() }),
  });
  expect(login.status).toBe(200);
  const firstCookie = extractCookie(login);
  const changed = await SELF.fetch("https://example.com/api/admin/password", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: firstCookie,
      [ADMIN_HEADER]: "1",
      "cf-connecting-ip": "198.51.100.10",
    },
    body: JSON.stringify({ current_password: await firstRunCode(), new_password: PASSWORD }),
  });
  expect(changed.status).toBe(200);
  return extractCookie(changed);
}

async function createToken(
  cookie: string,
  body: { label: string; scope?: string; project_id?: string | null; expires_in?: number | null },
): Promise<{ token: string; record: { id: string; prefix: string; label: string; scope: string; project_id: string | null; expires_at: number | null } }> {
  const res = await SELF.fetch("https://example.com/api/admin/tokens", {
    method: "POST",
    headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as {
    token: string;
    record: { id: string; prefix: string; label: string; scope: string; project_id: string | null; expires_at: number | null };
  };
}

function bearerFetch(
  token: string,
  path: string,
  opts: { method?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  // Deliberately NO X-Bydel-Admin CSRF header and NO cookie!
  return SELF.fetch(`https://example.com${path}`, {
    method: opts.method ?? "GET",
    headers,
    body,
  });
}

describe("22.1 Scoped Admin API tokens", () => {
  let cookie: string;
  let fx: ClashFixture;

  beforeEach(async () => {
    fx = await seedClashProjects();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM settings WHERE substr(key, 1, 6) = 'admin_'"),
      env.DB.prepare("DELETE FROM admin_sessions"),
      env.DB.prepare("DELETE FROM admin_tokens"),
      env.DB.prepare("DELETE FROM admin_login_attempts"),
      env.DB.prepare("DELETE FROM rate_limits"),
    ]);
    cookie = await bootstrapAdminCookie();
  });

  it("stores only SHA-256 digest, authenticates via Bearer without CSRF header, updates last_used_at, and revokes cleanly", async () => {
    const created = await createToken(cookie, {
      label: "CI draft bot",
      scope: "draft",
      expires_in: 3600,
    });
    expect(created.token.startsWith("bydel_at_")).toBe(true);
    expect(created.record.prefix).toBe(created.token.slice(0, 16));
    expect(created.record.scope).toBe("draft");

    // Verify DB stores SHA-256 digest only, never plaintext
    const row = await env.DB.prepare("SELECT token_hash, prefix, last_used_at FROM admin_tokens WHERE id = ?")
      .bind(created.record.id)
      .first<{ token_hash: string; prefix: string; last_used_at: number | null }>();
    expect(row).toBeTruthy();
    expect(row!.token_hash).toBe(await sha256Hex(created.token));
    expect(row!.token_hash).not.toBe(created.token);
    expect(row!.last_used_at).toBeNull();

    // List tokens never exposes hash or plaintext
    const listRes = await SELF.fetch("https://example.com/api/admin/tokens", {
      headers: { cookie },
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(created.token);
    expect(listText).not.toContain(row!.token_hash);

    // Bearer auth works on GET /whoami and POST write without X-Bydel-Admin CSRF header
    const whoRes = await bearerFetch(created.token, "/api/admin/whoami");
    expect(whoRes.status).toBe(200);
    const who = (await whoRes.json()) as {
      ok: boolean;
      auth: string;
      scope: string;
      project_id: string | null;
      label: string;
      prefix: string;
      instance: { schema_version: number };
    };
    expect(who.auth).toBe("token");
    expect(who.scope).toBe("draft");
    expect(who.project_id).toBeNull();
    expect(who.label).toBe("CI draft bot");
    expect(who.instance.schema_version).toBe(21);

    const draftRes = await bearerFetch(created.token, `/api/admin/projects/${fx.projectA}/campaigns`, {
      method: "POST",
      body: { subject: "Draft via Bearer", body_md: "Hello", category_id: fx.sharedCategoryId },
    });
    expect(draftRes.status).toBe(201);

    // last_used_at was updated
    const afterUse = await env.DB.prepare("SELECT last_used_at FROM admin_tokens WHERE id = ?")
      .bind(created.record.id)
      .first<{ last_used_at: number | null }>();
    expect(afterUse?.last_used_at).toBeGreaterThan(0);

    // Revoke token -> subsequent calls rejected with 401 token_revoked
    const revokeRes = await SELF.fetch(`https://example.com/api/admin/tokens/${created.record.id}`, {
      method: "DELETE",
      headers: { cookie, [ADMIN_HEADER]: "1" },
    });
    expect(revokeRes.status).toBe(200);

    const deniedAfterRevoke = await bearerFetch(created.token, "/api/admin/whoami");
    expect(deniedAfterRevoke.status).toBe(401);
    expect(await deniedAfterRevoke.json()).toEqual({ ok: false, error: "token_revoked" });
  });

  it("rejects expired tokens, malformed tokens, and supports self-revoke via POST /logout", async () => {
    const created = await createToken(cookie, { label: "Short-lived", scope: "read", expires_in: 60 });
    // Force expires_at into the past
    await env.DB.prepare("UPDATE admin_tokens SET expires_at = ? WHERE id = ?")
      .bind(Math.floor(Date.now() / 1000) - 10, created.record.id)
      .run();

    const expiredRes = await bearerFetch(created.token, "/api/admin/whoami");
    expect(expiredRes.status).toBe(401);
    expect(await expiredRes.json()).toEqual({ ok: false, error: "token_expired" });

    const badRes = await bearerFetch("bydel_at_invalid_short", "/api/admin/whoami");
    expect(badRes.status).toBe(401);
    expect(await badRes.json()).toEqual({ ok: false, error: "invalid_token" });

    // Self-revoke via POST /api/admin/logout even for a read-scoped token
    const readTok = await createToken(cookie, { label: "Read self-logout", scope: "read" });
    const logoutRes = await bearerFetch(readTok.token, "/api/admin/logout", { method: "POST" });
    expect(logoutRes.status).toBe(200);
    const afterLogout = await bearerFetch(readTok.token, "/api/admin/whoami");
    expect(afterLogout.status).toBe(401);
    expect(await afterLogout.json()).toEqual({ ok: false, error: "token_revoked" });
  });

  it("revokes all active tokens on password change and on logout-all", async () => {
    const t1 = await createToken(cookie, { label: "Before logout-all", scope: "admin" });
    expect((await bearerFetch(t1.token, "/api/admin/whoami")).status).toBe(200);

    const logoutAll = await SELF.fetch("https://example.com/api/admin/logout-all", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ keep_current: true }),
    });
    expect(logoutAll.status).toBe(200);
    const logoutAllBody = (await logoutAll.json()) as { ok: boolean; revoked_tokens: number };
    expect(logoutAllBody.revoked_tokens).toBeGreaterThanOrEqual(1);
    cookie = extractCookie(logoutAll);

    expect((await bearerFetch(t1.token, "/api/admin/whoami")).status).toBe(401);

    // Mint another token, then change admin password -> token is revoked
    const t2 = await createToken(cookie, { label: "Before password change", scope: "admin" });
    expect((await bearerFetch(t2.token, "/api/admin/whoami")).status).toBe(200);

    const pwRes = await SELF.fetch("https://example.com/api/admin/password", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ current_password: PASSWORD, new_password: "another-strong-password-99" }),
    });
    expect(pwRes.status).toBe(200);
    expect((await bearerFetch(t2.token, "/api/admin/whoami")).status).toBe(401);
  });

  it("enforces read / draft / admin scopes across every admin route (table-driven)", async () => {
    const readTok = (await createToken(cookie, { label: "Read", scope: "read" })).token;
    const draftTok = (await createToken(cookie, { label: "Draft", scope: "draft" })).token;
    const adminTok = (await createToken(cookie, { label: "Admin", scope: "admin" })).token;
    const projATok = (await createToken(cookie, { label: "ProjA Admin", scope: "admin", project_id: fx.projectA })).token;

    const pA = fx.projectA;
    const pB = fx.projectB;
    const cId = fx.sharedCampaignId;
    const subId = fx.sharedSubscriberId;

    interface RouteCase {
      name: string;
      method: string;
      path: string;
      body?: unknown;
      /** Minimum scope required to NOT receive 403 insufficient_scope. */
      minScope: "read" | "draft" | "admin";
      /** Whether a token restricted to projectA is allowed (true) or must get 403 project_forbidden (false). */
      allowProjA: boolean;
    }

    const cases: RouteCase[] = [
      // Instance & global reads
      { name: "GET /whoami", method: "GET", path: "/api/admin/whoami", minScope: "read", allowProjA: true },
      { name: "GET /instance", method: "GET", path: "/api/admin/instance", minScope: "read", allowProjA: false },
      { name: "PATCH /instance", method: "PATCH", path: "/api/admin/instance", body: { name: "Bydel" }, minScope: "admin", allowProjA: false },
      { name: "GET /adapters", method: "GET", path: "/api/admin/adapters", minScope: "read", allowProjA: true },
      { name: "GET /projects", method: "GET", path: "/api/admin/projects", minScope: "read", allowProjA: true },
      { name: "POST /projects", method: "POST", path: "/api/admin/projects", body: { id: "temp-p", name: "Temp" }, minScope: "admin", allowProjA: false },
      { name: "GET /projects/overview", method: "GET", path: "/api/admin/projects/overview", minScope: "read", allowProjA: false },
      { name: "GET /connections", method: "GET", path: "/api/admin/connections", minScope: "read", allowProjA: false },
      { name: "POST /connections", method: "POST", path: "/api/admin/connections", body: { id: "c1", adapter: "outbox", label: "O" }, minScope: "admin", allowProjA: false },
      { name: "GET /suppressions", method: "GET", path: "/api/admin/suppressions", minScope: "read", allowProjA: false },
      { name: "POST /suppressions", method: "POST", path: "/api/admin/suppressions", body: { email: "s@example.com", reason: "manual" }, minScope: "admin", allowProjA: false },
      { name: "DELETE /suppressions/:email", method: "DELETE", path: "/api/admin/suppressions/s%40example.com", minScope: "admin", allowProjA: false },
      { name: "GET /history", method: "GET", path: "/api/admin/history", minScope: "read", allowProjA: false },
      { name: "POST /history/1/revert", method: "POST", path: "/api/admin/history/1/revert", minScope: "admin", allowProjA: false },
      { name: "GET /config/export (all)", method: "GET", path: "/api/admin/config/export", minScope: "read", allowProjA: false },
      { name: "GET /config/export?project=alpha", method: "GET", path: `/api/admin/config/export?project=${pA}`, minScope: "read", allowProjA: true },
      { name: "GET /config/export?project=beta", method: "GET", path: `/api/admin/config/export?project=${pB}`, minScope: "read", allowProjA: false },
      { name: "POST /config/import dry_run:true", method: "POST", path: "/api/admin/config/import", body: { version: 1, dry_run: true }, minScope: "draft", allowProjA: false },
      { name: "POST /config/import dry_run:false", method: "POST", path: "/api/admin/config/import", body: { version: 1, dry_run: false }, minScope: "admin", allowProjA: false },
      { name: "GET /settings", method: "GET", path: "/api/admin/settings", minScope: "read", allowProjA: false },
      { name: "PUT /settings", method: "PUT", path: "/api/admin/settings", body: {}, minScope: "admin", allowProjA: false },
      { name: "GET /tokens", method: "GET", path: "/api/admin/tokens", minScope: "admin", allowProjA: false },
      { name: "GET /sessions", method: "GET", path: "/api/admin/sessions", minScope: "admin", allowProjA: false },
      { name: "GET /security/admin", method: "GET", path: "/api/admin/security/admin", minScope: "admin", allowProjA: false },
      { name: "GET /security/totp", method: "GET", path: "/api/admin/security/totp", minScope: "admin", allowProjA: false },
      { name: "GET /security/disposable-domains", method: "GET", path: "/api/admin/security/disposable-domains", minScope: "read", allowProjA: false },
      { name: "POST /security/disposable-domains", method: "POST", path: "/api/admin/security/disposable-domains", body: { domains: ["junk.example.com"] }, minScope: "admin", allowProjA: false },
      // Email dashboard
      { name: "GET /email/overview", method: "GET", path: "/api/admin/email/overview", minScope: "read", allowProjA: true },
      { name: "GET /email/problems?project=beta", method: "GET", path: `/api/admin/email/problems?project=${pB}`, minScope: "read", allowProjA: false },
      { name: "POST /email/messages/x/resend", method: "POST", path: "/api/admin/email/messages/missing-id/resend", body: {}, minScope: "admin", allowProjA: true },
      // Project A routes
      { name: "GET /projects/A", method: "GET", path: `/api/admin/projects/${pA}`, minScope: "read", allowProjA: true },
      { name: "PATCH /projects/A (name)", method: "PATCH", path: `/api/admin/projects/${pA}`, body: { name: "Alpha Renamed" }, minScope: "draft", allowProjA: true },
      { name: "PATCH /projects/A (archive)", method: "PATCH", path: `/api/admin/projects/${pA}`, body: { status: "archived" }, minScope: "admin", allowProjA: true },
      { name: "PATCH /projects/A (disable confirmation)", method: "PATCH", path: `/api/admin/projects/${pA}`, body: { config: { confirmation: { default: "off" } } }, minScope: "admin", allowProjA: true },
      { name: "DELETE /projects/A", method: "DELETE", path: `/api/admin/projects/${pA}`, minScope: "admin", allowProjA: true },
      { name: "GET /projects/A/overview", method: "GET", path: `/api/admin/projects/${pA}/overview`, minScope: "read", allowProjA: true },
      { name: "GET /projects/A/subscribers", method: "GET", path: `/api/admin/projects/${pA}/subscribers`, minScope: "read", allowProjA: true },
      { name: "DELETE /projects/A/subscribers/:id", method: "DELETE", path: `/api/admin/projects/${pA}/subscribers/${subId}`, minScope: "admin", allowProjA: true },
      { name: "GET /projects/A/senders", method: "GET", path: `/api/admin/projects/${pA}/senders`, minScope: "read", allowProjA: true },
      { name: "PATCH /projects/A/senders/:id", method: "PATCH", path: `/api/admin/projects/${pA}/senders/${fx.sharedSenderId}`, body: { label: "Updated" }, minScope: "draft", allowProjA: true },
      { name: "DELETE /projects/A/senders/:id", method: "DELETE", path: `/api/admin/projects/${pA}/senders/nonexistent`, minScope: "admin", allowProjA: true },
      { name: "GET /projects/A/categories", method: "GET", path: `/api/admin/projects/${pA}/categories`, minScope: "read", allowProjA: true },
      { name: "PATCH /projects/A/categories/:id", method: "PATCH", path: `/api/admin/projects/${pA}/categories/${fx.sharedCategoryId}`, body: { label: "Updates 2" }, minScope: "draft", allowProjA: true },
      { name: "DELETE /projects/A/categories/:id", method: "DELETE", path: `/api/admin/projects/${pA}/categories/nonexistent`, minScope: "admin", allowProjA: true },
      { name: "GET /projects/A/layouts", method: "GET", path: `/api/admin/projects/${pA}/layouts`, minScope: "read", allowProjA: true },
      { name: "POST /projects/A/layouts/:id/preview", method: "POST", path: `/api/admin/projects/${pA}/layouts/default/preview`, body: {}, minScope: "draft", allowProjA: true },
      { name: "DELETE /projects/A/layouts/:id", method: "DELETE", path: `/api/admin/projects/${pA}/layouts/nonexistent`, minScope: "admin", allowProjA: true },
      { name: "GET /projects/A/templates", method: "GET", path: `/api/admin/projects/${pA}/templates`, minScope: "read", allowProjA: true },
      { name: "POST /projects/A/templates/:id/preview", method: "POST", path: `/api/admin/projects/${pA}/templates/${fx.sharedCategoryId}/preview`, body: {}, minScope: "draft", allowProjA: true },
      { name: "GET /projects/A/pages", method: "GET", path: `/api/admin/projects/${pA}/pages`, minScope: "read", allowProjA: true },
      { name: "GET /projects/A/campaigns", method: "GET", path: `/api/admin/projects/${pA}/campaigns`, minScope: "read", allowProjA: true },
      { name: "PATCH /projects/A/campaigns/:id", method: "PATCH", path: `/api/admin/projects/${pA}/campaigns/${cId}`, body: { subject: "Edited" }, minScope: "draft", allowProjA: true },
      { name: "POST /projects/A/campaigns/:id/preview", method: "POST", path: `/api/admin/projects/${pA}/campaigns/${cId}/preview`, body: {}, minScope: "draft", allowProjA: true },
      { name: "POST /projects/A/campaigns/:id/test", method: "POST", path: `/api/admin/projects/${pA}/campaigns/${cId}/test`, body: { to: "test@example.com" }, minScope: "draft", allowProjA: true },
      { name: "POST /projects/A/campaigns/:id/queue", method: "POST", path: `/api/admin/projects/${pA}/campaigns/${cId}/queue`, minScope: "admin", allowProjA: true },
      { name: "POST /projects/A/campaigns/:id/cancel", method: "POST", path: `/api/admin/projects/${pA}/campaigns/${cId}/cancel`, minScope: "admin", allowProjA: true },
      { name: "DELETE /projects/A/campaigns/:id", method: "DELETE", path: `/api/admin/projects/${pA}/campaigns/${cId}`, minScope: "admin", allowProjA: true },
      { name: "POST /campaign-drafts (project A)", method: "POST", path: "/api/admin/campaign-drafts", body: { project: pA, subject: "Hook draft A", markdown: "Body" }, minScope: "draft", allowProjA: true },
      { name: "POST /campaign-drafts (project B)", method: "POST", path: "/api/admin/campaign-drafts", body: { project: pB, subject: "Hook draft B", markdown: "Body" }, minScope: "draft", allowProjA: false },
      { name: "GET /projects/A/sequences", method: "GET", path: `/api/admin/projects/${pA}/sequences`, minScope: "read", allowProjA: true },
      { name: "POST /projects/A/sequences/preview", method: "POST", path: `/api/admin/projects/${pA}/sequences/preview`, body: { category_id: fx.sharedCategoryId, subject: "Preview" }, minScope: "draft", allowProjA: true },
      { name: "POST /projects/A/sequences (draft)", method: "POST", path: `/api/admin/projects/${pA}/sequences`, body: { name: "Welcome", trigger: "signup", status: "draft", steps: [] }, minScope: "draft", allowProjA: true },
      { name: "POST /projects/A/sequences (active)", method: "POST", path: `/api/admin/projects/${pA}/sequences`, body: { name: "ActiveSeq", trigger: "signup", status: "active", steps: [] }, minScope: "admin", allowProjA: true },
      { name: "POST /projects/A/sequences/:id/activate", method: "POST", path: `/api/admin/projects/${pA}/sequences/nonexistent/activate`, minScope: "admin", allowProjA: true },
      { name: "GET /projects/A/outbox", method: "GET", path: `/api/admin/projects/${pA}/outbox`, minScope: "read", allowProjA: true },
      { name: "DELETE /projects/A/outbox", method: "DELETE", path: `/api/admin/projects/${pA}/outbox`, minScope: "admin", allowProjA: true },
      { name: "GET /projects/A/security/monitoring", method: "GET", path: `/api/admin/projects/${pA}/security/monitoring`, minScope: "read", allowProjA: true },
      { name: "PUT /projects/A/security/attack-mode", method: "PUT", path: `/api/admin/projects/${pA}/security/attack-mode`, body: { manual: false }, minScope: "admin", allowProjA: true },
      // Project B routes: must be forbidden for projATok
      { name: "GET /projects/B", method: "GET", path: `/api/admin/projects/${pB}`, minScope: "read", allowProjA: false },
      { name: "PATCH /projects/B", method: "PATCH", path: `/api/admin/projects/${pB}`, body: { name: "Hacked" }, minScope: "draft", allowProjA: false },
      { name: "GET /projects/B/campaigns", method: "GET", path: `/api/admin/projects/${pB}/campaigns`, minScope: "read", allowProjA: false },
    ];

    const rank = { read: 1, draft: 2, admin: 3 } as const;

    for (const tc of cases) {
      // Test read, draft, admin tokens
      for (const [scopeName, tok] of [
        ["read", readTok],
        ["draft", draftTok],
        ["admin", adminTok],
      ] as const) {
        const res = await bearerFetch(tok, tc.path, { method: tc.method, body: tc.body });
        if (rank[scopeName] < rank[tc.minScope]) {
          expect(res.status, `${tc.name} with ${scopeName}`).toBe(403);
          const json = (await res.json()) as { error: string };
          expect(json.error, `${tc.name} with ${scopeName}`).toBe("insufficient_scope");
        } else {
          if (res.status === 403) {
            const json = (await res.json()) as { error: string };
            expect(json.error, `${tc.name} with ${scopeName} should not fail scope`).not.toBe("insufficient_scope");
          }
        }
      }

      // Test projectA-restricted admin token
      const projRes = await bearerFetch(projATok, tc.path, { method: tc.method, body: tc.body });
      if (!tc.allowProjA) {
        expect(projRes.status, `${tc.name} with projATok`).toBe(403);
        const json = (await projRes.json()) as { error: string };
        expect(json.error, `${tc.name} with projATok`).toBe("project_forbidden");
      } else {
        if (projRes.status === 403) {
          const json = (await projRes.json()) as { error: string };
          expect(json.error, `${tc.name} with projATok should not fail project`).not.toBe("project_forbidden");
        }
      }
    }
  });

  it("clash: project-A restricted token cannot read, list, or mutate project-B even with identical emails and IDs", async () => {
    const tokA = (
      await createToken(cookie, { label: "Alpha only", scope: "admin", project_id: fx.projectA })
    ).token;

    // GET /projects returns ONLY alpha, never beta-proj
    const listRes = await bearerFetch(tokA, "/api/admin/projects");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { rows: { id: string }[] };
    expect(listBody.rows.map((r) => r.id)).toEqual([fx.projectA]);

    // Reading project B's subscriber, campaign, sender, category, or overview -> 403 project_forbidden
    for (const path of [
      `/api/admin/projects/${fx.projectB}`,
      `/api/admin/projects/${fx.projectB}/overview`,
      `/api/admin/projects/${fx.projectB}/subscribers`,
      `/api/admin/projects/${fx.projectB}/campaigns/${fx.sharedCampaignId}`,
      `/api/admin/projects/${fx.projectB}/senders/${fx.sharedSenderId}`,
      `/api/admin/projects/${fx.projectB}/categories/${fx.sharedCategoryId}`,
      `/api/admin/projects/${fx.projectB}/email/overview`,
      `/api/admin/email/overview?project=${fx.projectB}`,
      `/api/admin/config/export?project=${fx.projectB}`,
    ]) {
      const r = await bearerFetch(tokA, path);
      expect(r.status, path).toBe(403);
      expect(((await r.json()) as { error: string }).error).toBe("project_forbidden");
    }

    // Mutating project B's shared campaign or subscriber -> 403 project_forbidden
    const patchB = await bearerFetch(tokA, `/api/admin/projects/${fx.projectB}/campaigns/${fx.sharedCampaignId}`, {
      method: "PATCH",
      body: { subject: "Tampered B" },
    });
    expect(patchB.status).toBe(403);

    const delSubB = await bearerFetch(
      tokA,
      `/api/admin/projects/${fx.projectB}/subscribers/${fx.sharedSubscriberId}`,
      { method: "DELETE" },
    );
    expect(delSubB.status).toBe(403);

    // Verify project A operations work and project B's identical IDs remain untouched
    const patchA = await bearerFetch(tokA, `/api/admin/projects/${fx.projectA}/campaigns/${fx.sharedCampaignId}`, {
      method: "PATCH",
      body: { subject: "Updated A Only" },
    });
    expect(patchA.status).toBe(200);

    const checkB = await SELF.fetch(
      `https://example.com/api/admin/projects/${fx.projectB}/campaigns/${fx.sharedCampaignId}`,
      { headers: { cookie } },
    );
    expect(checkB.status).toBe(200);
    const campB = (await checkB.json()) as { campaign: { subject: string } };
    expect(campB.campaign.subject).toBe("Beta Project Issue 1");
  });

  it("enforces admin scope for scheduling and rescheduling queued campaigns, while allowing draft send_window config edits", async () => {
    const readTok = (await createToken(cookie, { label: "Read", scope: "read" })).token;
    const draftTok = (await createToken(cookie, { label: "Draft", scope: "draft" })).token;
    const adminTok = (await createToken(cookie, { label: "Admin", scope: "admin" })).token;
    const projATok = (await createToken(cookie, { label: "ProjA Admin", scope: "admin", project_id: fx.projectA })).token;

    const future1 = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const future2 = new Date(Date.now() + 4 * 3_600_000).toISOString();

    // draft token can update project send_window; read token cannot
    const winRead = await bearerFetch(readTok, `/api/admin/projects/${fx.projectA}`, {
      method: "PATCH",
      body: { config: { send_window: { enabled: true, days: [1, 2, 3, 4, 5], start_hour: 9, end_hour: 17, timezone: "Europe/Berlin" } } },
    });
    expect(winRead.status).toBe(403);
    const winDraft = await bearerFetch(draftTok, `/api/admin/projects/${fx.projectA}`, {
      method: "PATCH",
      body: { config: { send_window: { enabled: true, days: [1, 2, 3, 4, 5], start_hour: 9, end_hour: 17, timezone: "Europe/Berlin" } } },
    });
    expect(winDraft.status).toBe(200);

    // draft token can create/edit a draft with scheduled_at (not queued yet)
    const createDraft = await bearerFetch(draftTok, `/api/admin/projects/${fx.projectA}/campaigns`, {
      method: "POST",
      body: { subject: "Scheduled Draft", body_md: "Hello", category_id: fx.sharedCategoryId, scheduled_at: future1 },
    });
    expect(createDraft.status).toBe(201);
    const { id: campId } = (await createDraft.json()) as { id: string };

    // draft token CANNOT queue (schedule a real send) -> 403 insufficient_scope
    const queueByDraft = await bearerFetch(draftTok, `/api/admin/projects/${fx.projectA}/campaigns/${campId}/queue`, {
      method: "POST",
      body: { scheduled_at: future1 },
    });
    expect(queueByDraft.status).toBe(403);
    expect(((await queueByDraft.json()) as { error: string }).error).toBe("insufficient_scope");

    // admin token queues the scheduled campaign -> 200
    const queueByAdmin = await bearerFetch(adminTok, `/api/admin/projects/${fx.projectA}/campaigns/${campId}/queue`, {
      method: "POST",
      body: { scheduled_at: future1 },
    });
    expect(queueByAdmin.status).toBe(200);

    // draft token CANNOT reschedule or clear scheduled_at on a queued campaign -> 403 insufficient_scope
    for (const body of [{ scheduled_at: future2 }, { scheduled_at: null }]) {
      const reschedByDraft = await bearerFetch(draftTok, `/api/admin/projects/${fx.projectA}/campaigns/${campId}`, {
        method: "PATCH",
        body,
      });
      expect(reschedByDraft.status).toBe(403);
      expect(((await reschedByDraft.json()) as { error: string }).error).toBe("insufficient_scope");
    }

    // Legacy default-project queued campaign reschedule is also blocked for draft tokens
    const defDraft = await bearerFetch(draftTok, "/api/admin/campaigns", {
      method: "POST",
      body: { subject: "Legacy Scheduled", body_md: "Hi", scheduled_at: future1 },
    });
    expect(defDraft.status).toBe(201);
    const { id: defCampId } = (await defDraft.json()) as { id: string };
    // The default project has no subscribers here, so the empty audience is confirmed with allow_empty.
    expect((await bearerFetch(adminTok, `/api/admin/campaigns/${defCampId}/queue`, { method: "POST", body: { scheduled_at: future1, allow_empty: true } })).status).toBe(200);
    const legacyDraftResched = await bearerFetch(draftTok, `/api/admin/campaigns/${defCampId}`, {
      method: "PATCH",
      body: { scheduled_at: null },
    });
    expect(legacyDraftResched.status).toBe(403);
    expect(((await legacyDraftResched.json()) as { error: string }).error).toBe("insufficient_scope");

    // projectA-restricted admin token CANNOT reschedule/cancel projectB's queued campaign -> 403 project_forbidden
    expect((await bearerFetch(adminTok, `/api/admin/projects/${fx.projectB}/campaigns/${fx.sharedCampaignId}/queue`, { method: "POST", body: { scheduled_at: future1 } })).status).toBe(200);
    expect((await bearerFetch(projATok, `/api/admin/projects/${fx.projectB}/campaigns/${fx.sharedCampaignId}`, { method: "PATCH", body: { scheduled_at: future2 } })).status).toBe(403);
    expect((await bearerFetch(projATok, `/api/admin/projects/${fx.projectB}/campaigns/${fx.sharedCampaignId}/cancel`, { method: "POST", body: {} })).status).toBe(403);

    // admin token CAN reschedule, clear, and cancel projectA's queued campaign
    const reschedByAdmin = await bearerFetch(adminTok, `/api/admin/projects/${fx.projectA}/campaigns/${campId}`, {
      method: "PATCH",
      body: { scheduled_at: future2 },
    });
    expect(reschedByAdmin.status).toBe(200);
    expect(((await reschedByAdmin.json()) as { campaign: { scheduled_at: string } }).campaign.scheduled_at).toBe(future2);

    const clearByAdmin = await bearerFetch(adminTok, `/api/admin/projects/${fx.projectA}/campaigns/${campId}`, {
      method: "PATCH",
      body: { scheduled_at: null },
    });
    expect(clearByAdmin.status).toBe(200);
    expect(((await clearByAdmin.json()) as { campaign: { scheduled_at: string | null } }).campaign.scheduled_at).toBeNull();

    const cancelByAdmin = await bearerFetch(adminTok, `/api/admin/projects/${fx.projectA}/campaigns/${campId}/cancel`, {
      method: "POST",
      body: {},
    });
    expect(cancelByAdmin.status).toBe(200);
  });

  it("clash: project-restricted admin token cannot override target project via body.project_id on api-keys, turnstile, or attack-mode", async () => {
    const tokA = (
      await createToken(cookie, { label: "Alpha Admin", scope: "admin", project_id: fx.projectA })
    ).token;

    // Seed identical transactional category IDs on both projects
    for (const pid of [fx.projectA, fx.projectB]) {
      const catRes = await SELF.fetch(`https://example.com/api/admin/projects/${pid}/categories`, {
        method: "POST",
        headers: { cookie, "x-bydel-admin": "1", "content-type": "application/json" },
        body: JSON.stringify({ id: "receipts", label: "Receipts", type: "transactional" }),
      });
      expect(catRes.status).toBe(201);
    }

    // Seed a real Send API key on project B so PATCH/revoke target a real key ID
    const createBKeyRes = await SELF.fetch(`https://example.com/api/admin/api-keys?project=${fx.projectB}`, {
      method: "POST",
      headers: { cookie, "x-bydel-admin": "1", "content-type": "application/json" },
      body: JSON.stringify({ label: "Beta key", categories: ["receipts"] }),
    });
    expect(createBKeyRes.status).toBe(201);
    const betaKeyId = ((await createBKeyRes.json()) as { api_key: { id: string } }).api_key.id;

    // Attempt to reach project B via body.project_id while passing ?project=alpha
    const attempts: Array<{ name: string; method: string; path: string; body: Record<string, unknown> }> = [
      {
        name: "POST /api-keys body.project_id override",
        method: "POST",
        path: `/api/admin/api-keys?project=${fx.projectA}`,
        body: { project_id: fx.projectB, label: "Escalated", categories: ["receipts"] },
      },
      {
        name: "PATCH /api-keys/:id body.project_id override",
        method: "PATCH",
        path: `/api/admin/api-keys/${betaKeyId}?project=${fx.projectA}`,
        body: { project_id: fx.projectB, label: "Hijacked" },
      },
      {
        name: "POST /api-keys/:id/revoke body.project_id override",
        method: "POST",
        path: `/api/admin/api-keys/${betaKeyId}/revoke?project=${fx.projectA}`,
        body: { project_id: fx.projectB },
      },
      {
        name: "PUT /security/turnstile body.project_id override",
        method: "PUT",
        path: `/api/admin/security/turnstile?project=${fx.projectA}`,
        body: { project_id: fx.projectB, mode: "off" },
      },
      {
        name: "PUT /security/attack-mode body.project_id override",
        method: "PUT",
        path: `/api/admin/security/attack-mode?project=${fx.projectA}`,
        body: { project_id: fx.projectB, manual: true },
      },
    ];

    for (const tc of attempts) {
      const res = await bearerFetch(tokA, tc.path, { method: tc.method, body: tc.body });
      expect(res.status, tc.name).toBe(403);
      const data = (await res.json()) as { error: string };
      expect(data.error, tc.name).toBe("project_forbidden");
    }

    // Verify project A operations with the same token still succeed
    const createAKey = await bearerFetch(tokA, `/api/admin/api-keys?project=${fx.projectA}`, {
      method: "POST",
      body: { project_id: fx.projectA, label: "Alpha key", categories: ["receipts"] },
    });
    expect(createAKey.status).toBe(201);

    const attackA = await bearerFetch(tokA, `/api/admin/security/attack-mode?project=${fx.projectA}`, {
      method: "PUT",
      body: { project_id: fx.projectA, manual: false },
    });
    expect(attackA.status).toBe(200);
  });

  it("blocks draft tokens from editing active or paused sequences while allowing draft sequence edits", async () => {
    const draftTok = (await createToken(cookie, { label: "Draft Seq", scope: "draft" })).token;
    const adminTok = (await createToken(cookie, { label: "Admin Seq", scope: "admin" })).token;

    // Draft token can create a draft sequence
    const createRes = await bearerFetch(draftTok, `/api/admin/projects/${fx.projectA}/sequences`, {
      method: "POST",
      body: {
        id: "welcome-flow",
        name: "Welcome Flow",
        trigger: "confirmed",
        status: "draft",
        steps: [
          {
            delay_minutes: 0,
            category_id: fx.sharedCategoryId,
            subject: "Welcome",
            body_md: "Hello there",
          },
        ],
      },
    });
    expect(createRes.status).toBe(201);

    // Draft token can PATCH while status is draft
    const patchDraft = await bearerFetch(draftTok, `/api/admin/projects/${fx.projectA}/sequences/welcome-flow`, {
      method: "PATCH",
      body: { name: "Welcome Flow v2" },
    });
    expect(patchDraft.status).toBe(200);

    // Draft token cannot activate
    const activateByDraft = await bearerFetch(
      draftTok,
      `/api/admin/projects/${fx.projectA}/sequences/welcome-flow/activate`,
      { method: "POST" },
    );
    expect(activateByDraft.status).toBe(403);
    expect(((await activateByDraft.json()) as { error: string }).error).toBe("insufficient_scope");

    // Admin activates sequence
    const activateByAdmin = await bearerFetch(
      adminTok,
      `/api/admin/projects/${fx.projectA}/sequences/welcome-flow/activate`,
      { method: "POST" },
    );
    expect(activateByAdmin.status).toBe(200);

    // Draft token CANNOT PATCH an active sequence
    const patchActiveByDraft = await bearerFetch(
      draftTok,
      `/api/admin/projects/${fx.projectA}/sequences/welcome-flow`,
      {
        method: "PATCH",
        body: {
          steps: [
            {
              delay_minutes: 0,
              category_id: fx.sharedCategoryId,
              subject: "Hijacked",
              body_md: "Attacker body",
            },
          ],
        },
      },
    );
    expect(patchActiveByDraft.status).toBe(403);
    expect(((await patchActiveByDraft.json()) as { error: string }).error).toBe("insufficient_scope");

    // Admin pauses sequence -> draft token still CANNOT PATCH a paused sequence
    const pauseByAdmin = await bearerFetch(
      adminTok,
      `/api/admin/projects/${fx.projectA}/sequences/welcome-flow/pause`,
      { method: "POST" },
    );
    expect(pauseByAdmin.status).toBe(200);

    const patchPausedByDraft = await bearerFetch(
      draftTok,
      `/api/admin/projects/${fx.projectA}/sequences/welcome-flow`,
      { method: "PATCH", body: { name: "Tampered while paused" } },
    );
    expect(patchPausedByDraft.status).toBe(403);
    expect(((await patchPausedByDraft.json()) as { error: string }).error).toBe("insufficient_scope");

    // Admin CAN PATCH a non-draft sequence
    const patchByAdmin = await bearerFetch(
      adminTok,
      `/api/admin/projects/${fx.projectA}/sequences/welcome-flow`,
      { method: "PATCH", body: { name: "Admin Updated" } },
    );
    expect(patchByAdmin.status).toBe(200);
  });

  it("blocks draft tokens from creating projects or modifying project security, confirmation, or turnstile settings", async () => {
    const draftTok = (await createToken(cookie, { label: "Draft Proj", scope: "draft" })).token;
    const adminTok = (await createToken(cookie, { label: "Admin Proj", scope: "admin" })).token;

    // Draft token cannot create a project
    const createByDraft = await bearerFetch(draftTok, "/api/admin/projects", {
      method: "POST",
      body: {
        id: "draft-created",
        name: "Should Fail",
        config: { confirmation: { default: "off" }, turnstile: { mode: "off" } },
      },
    });
    expect(createByDraft.status).toBe(403);
    expect(((await createByDraft.json()) as { error: string }).error).toBe("insufficient_scope");

    // Draft token cannot modify turnstile, confirmation (including inherit), security, or rate_limits
    for (const patchBody of [
      { config: { turnstile: { mode: "off" } } },
      { config: { confirmation: { default: "inherit" } } },
      { config: { confirmation: { default: "off", attack_fallback: false } } },
      { config: { security: { block_disposable_domains: false } } },
      { config: { rate_limits: { subscribe_per_ip_10m: 999 } } },
    ]) {
      const res = await bearerFetch(draftTok, `/api/admin/projects/${fx.projectA}`, {
        method: "PATCH",
        body: patchBody,
      });
      expect(res.status, JSON.stringify(patchBody)).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("insufficient_scope");
    }

    // Draft token can still edit non-security project fields (e.g. name)
    const renameByDraft = await bearerFetch(draftTok, `/api/admin/projects/${fx.projectA}`, {
      method: "PATCH",
      body: { name: "Alpha Safe Edit" },
    });
    expect(renameByDraft.status).toBe(200);

    // Admin token can create a project and update turnstile/confirmation settings
    const createByAdmin = await bearerFetch(adminTok, "/api/admin/projects", {
      method: "POST",
      body: { id: "admin-created", name: "Admin Project" },
    });
    expect(createByAdmin.status).toBe(201);

    const turnstileByAdmin = await bearerFetch(adminTok, `/api/admin/projects/${fx.projectA}`, {
      method: "PATCH",
      body: { config: { turnstile: { mode: "suspicious" } } },
    });
    expect(turnstileByAdmin.status).toBe(200);
  });
});
