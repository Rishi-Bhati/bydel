import { beforeEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { ADMIN_HEADER } from "../src/http";
import { DEFAULT_ADMIN_PASSWORD } from "../src/auth";
import { scope } from "../src/data";
import { seedClashProjects, type ClashFixture } from "./helpers";

const PASSWORD = "product-updates-test-password-42";

function extractCookie(res: Response): string {
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function bootstrapAdminCookie(): Promise<string> {
  const login = await SELF.fetch("https://example.com/api/admin/login", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.20" },
    body: JSON.stringify({ password: DEFAULT_ADMIN_PASSWORD }),
  });
  expect(login.status).toBe(200);
  const firstCookie = extractCookie(login);
  const changed = await SELF.fetch("https://example.com/api/admin/password", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: firstCookie,
      [ADMIN_HEADER]: "1",
      "cf-connecting-ip": "198.51.100.20",
    },
    body: JSON.stringify({ current_password: DEFAULT_ADMIN_PASSWORD, new_password: PASSWORD }),
  });
  expect(changed.status).toBe(200);
  return extractCookie(changed);
}

async function createToken(
  cookie: string,
  body: { label: string; scope?: string; project_id?: string | null; expires_in?: number | null },
): Promise<string> {
  const res = await SELF.fetch("https://example.com/api/admin/tokens", {
    method: "POST",
    headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { token: string }).token;
}

function bearerFetch(token: string, path: string, opts: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  return SELF.fetch(`https://example.com${path}`, { method: opts.method ?? "GET", headers, body });
}

function cookieFetch(cookie: string, path: string, opts: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = { cookie, [ADMIN_HEADER]: "1" };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  return SELF.fetch(`https://example.com${path}`, { method: opts.method ?? "GET", headers, body });
}

describe("22.5 product-updates hook: release post to draft campaign", () => {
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

  it("creates a Markdown draft with a source URL and returns the same draft for a repeated idempotency key", async () => {
    const token = await createToken(cookie, { label: "Release posts", scope: "draft" });
    const payload = {
      project: fx.projectA,
      category: "updates",
      subject: "What's new in 1.2",
      markdown: "## Faster sync\n\nA **big** release.",
      source_url: "https://example.com/blog/release-1.2",
      idempotency_key: "v1.2.0",
    };

    const first = await bearerFetch(token, "/api/admin/campaign-drafts", { method: "POST", body: payload });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as {
      ok: boolean;
      created: boolean;
      id: string;
      campaign: {
        id: string;
        project_id: string;
        status: string;
        subject: string;
        body_md: string;
        category_id: string;
        source_url: string | null;
        idempotency_key: string | null;
      };
    };
    expect(firstBody.ok).toBe(true);
    expect(firstBody.created).toBe(true);
    expect(firstBody.campaign.status).toBe("draft");
    expect(firstBody.campaign.project_id).toBe(fx.projectA);
    expect(firstBody.campaign.subject).toBe("What's new in 1.2");
    expect(firstBody.campaign.body_md).toBe("## Faster sync\n\nA **big** release.");
    expect(firstBody.campaign.category_id).toBe("updates");
    expect(firstBody.campaign.source_url).toBe("https://example.com/blog/release-1.2");
    expect(firstBody.campaign.idempotency_key).toBe("v1.2.0");

    const stored = await scope(env, fx.projectA).getCampaign(firstBody.id);
    expect(stored?.status).toBe("draft");
    expect(stored?.source_url).toBe("https://example.com/blog/release-1.2");
    expect(stored?.idempotency_key).toBe("v1.2.0");

    const replay = await bearerFetch(token, "/api/admin/campaign-drafts", { method: "POST", body: payload });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as { created: boolean; id: string };
    expect(replayBody.created).toBe(false);
    expect(replayBody.id).toBe(firstBody.id);

    const rows = await scope(env, fx.projectA).listCampaigns(100);
    expect(rows.filter((row) => row.idempotency_key === "v1.2.0")).toHaveLength(1);
  });

  it("converts an HTML post to Markdown and refuses ambiguous or empty bodies", async () => {
    const token = await createToken(cookie, { label: "HTML release posts", scope: "draft" });
    const html = "<h2>Fixes</h2><p>A <strong>faster</strong> sync.</p><ul><li>One</li><li>Two</li></ul>";

    const created = await bearerFetch(token, "/api/admin/campaign-drafts", {
      method: "POST",
      body: { project: fx.projectA, subject: "Fixes", html, idempotency_key: "v1.2.1-html" },
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as { campaign: { body_md: string } };
    expect(body.campaign.body_md).toBe("## Fixes\n\nA **faster** sync.\n\n- One\n- Two");

    const both = await bearerFetch(token, "/api/admin/campaign-drafts", {
      method: "POST",
      body: { project: fx.projectA, subject: "Both", markdown: "md", html: "<p>html</p>" },
    });
    expect(both.status).toBe(400);
    expect(((await both.json()) as { error: string }).error).toBe("invalid_body");

    const empty = await bearerFetch(token, "/api/admin/campaign-drafts", {
      method: "POST",
      body: { project: fx.projectA, subject: "Empty" },
    });
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { error: string }).error).toBe("body_required");
  });

  it("returns the existing draft even after an admin edit (same idempotency key)", async () => {
    const token = await createToken(cookie, { label: "Release posts", scope: "draft" });
    const payload = {
      project: fx.projectA,
      subject: "Release 2.0",
      markdown: "Notes",
      idempotency_key: "v2.0.0",
    };
    const created = await bearerFetch(token, "/api/admin/campaign-drafts", { method: "POST", body: payload });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    const edited = await cookieFetch(cookie, `/api/admin/projects/${fx.projectA}/campaigns/${id}`, {
      method: "PATCH",
      body: { subject: "Release 2.0 (edited)" },
    });
    expect(edited.status).toBe(200);

    const replay = await bearerFetch(token, "/api/admin/campaign-drafts", { method: "POST", body: payload });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as { created: boolean; id: string; campaign: { subject: string } };
    expect(replayBody.created).toBe(false);
    expect(replayBody.id).toBe(id);
    expect(replayBody.campaign.subject).toBe("Release 2.0 (edited)");
  });

  it("lets a draft token create a draft but never queue or send it, and refuses read tokens", async () => {
    const draftToken = await createToken(cookie, { label: "Draft only", scope: "draft" });
    const readToken = await createToken(cookie, { label: "Read only", scope: "read" });

    const created = await bearerFetch(draftToken, "/api/admin/campaign-drafts", {
      method: "POST",
      body: { project: fx.projectA, subject: "Draft only", markdown: "Body", idempotency_key: "draft-only" },
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    const queue = await bearerFetch(draftToken, `/api/admin/projects/${fx.projectA}/campaigns/${id}/queue`, {
      method: "POST",
    });
    expect(queue.status).toBe(403);
    expect(((await queue.json()) as { error: string }).error).toBe("insufficient_scope");
    expect((await scope(env, fx.projectA).getCampaign(id))?.status).toBe("draft");

    const readDenied = await bearerFetch(readToken, "/api/admin/campaign-drafts", {
      method: "POST",
      body: { project: fx.projectA, subject: "Read cannot draft", markdown: "Body" },
    });
    expect(readDenied.status).toBe(403);
    expect(((await readDenied.json()) as { error: string }).error).toBe("insufficient_scope");
  });

  it("clash: a project-restricted token cannot draft into another project, and keys are per project", async () => {
    const tokenA = await createToken(cookie, {
      label: "Alpha release posts",
      scope: "draft",
      project_id: fx.projectA,
    });
    const key = "shared-release-key";

    const denied = await bearerFetch(tokenA, "/api/admin/campaign-drafts", {
      method: "POST",
      body: { project: fx.projectB, subject: "Beta leak", markdown: "Body", idempotency_key: key },
    });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: string }).error).toBe("project_forbidden");
    expect(await scope(env, fx.projectB).getCampaignByIdempotencyKey(key)).toBeNull();

    const alpha = await bearerFetch(tokenA, "/api/admin/campaign-drafts", {
      method: "POST",
      body: { project: fx.projectA, subject: "Alpha release", markdown: "Alpha body", idempotency_key: key },
    });
    expect(alpha.status).toBe(201);
    const alphaId = ((await alpha.json()) as { id: string }).id;

    // The same key in the other project is a different draft, not a clash.
    const beta = await cookieFetch(cookie, "/api/admin/campaign-drafts", {
      method: "POST",
      body: { project: fx.projectB, subject: "Beta release", markdown: "Beta body", idempotency_key: key },
    });
    expect(beta.status).toBe(201);
    const betaId = ((await beta.json()) as { id: string }).id;
    expect(betaId).not.toBe(alphaId);

    const alphaDraft = await scope(env, fx.projectA).getCampaignByIdempotencyKey(key);
    const betaDraft = await scope(env, fx.projectB).getCampaignByIdempotencyKey(key);
    expect(alphaDraft?.id).toBe(alphaId);
    expect(alphaDraft?.subject).toBe("Alpha release");
    expect(betaDraft?.id).toBe(betaId);
    expect(betaDraft?.subject).toBe("Beta release");
  });

  it("rejects unknown projects, bad fields, and transactional categories", async () => {
    const token = await createToken(cookie, { label: "Validation", scope: "draft" });

    const unknown = await bearerFetch(token, "/api/admin/campaign-drafts", {
      method: "POST",
      body: { project: "not-a-project", subject: "S", markdown: "B" },
    });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: string }).error).toBe("unknown_project");

    for (const [body, error] of [
      [{ project: fx.projectA, markdown: "B" }, "subject_required"],
      [{ project: fx.projectA, subject: "S", markdown: "B", source_url: "javascript:alert(1)" }, "invalid_source_url"],
      [{ project: fx.projectA, subject: "S", markdown: "B", idempotency_key: "two words" }, "invalid_idempotency_key"],
    ] as const) {
      const res = await bearerFetch(token, "/api/admin/campaign-drafts", { method: "POST", body });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(error);
    }

    await scope(env, fx.projectA).createCategory({
      id: "digest",
      type: "transactional",
      label: "Digest",
      senderId: fx.sharedSenderId,
      layoutId: "default",
      defaultAudience: "all",
    });
    const transactional = await bearerFetch(token, "/api/admin/campaign-drafts", {
      method: "POST",
      body: { project: fx.projectA, category: "digest", subject: "S", markdown: "B" },
    });
    expect(transactional.status).toBe(400);
    expect(((await transactional.json()) as { error: string }).error).toBe("transactional_campaign_forbidden");
  });
});
