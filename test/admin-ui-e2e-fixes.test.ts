import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createClashContext } from "./clash-helpers";

async function readAdminAsset(name: string): Promise<string> {
  const res = await env.ASSETS.fetch(new Request(`https://example.com/admin/${name}`));
  expect(res.status).toBe(200);
  return res.text();
}

describe("Admin UI E2E bug & UX fixes", () => {
  it("never passes a bare null to native replaceChildren in the volume chart (BUG-11 'null' legend)", async () => {
    // Element.replaceChildren(null) renders the text "null"; optional items must be filtered out first.
    const charts = await readAdminAsset("charts.js");
    expect(charts).toContain("legendEl.replaceChildren(...[");
    expect(charts).toContain("readoutEl.replaceChildren(...[");
    expect(charts.match(/\]\.filter\(Boolean\)\)/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it("loads templates list instead of 404ing on /templates/<id> when no custom template exists (BUG-5)", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const listRes = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/templates`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { ok: boolean; rows: unknown[] };
    expect(listBody.ok).toBe(true);
    expect(Array.isArray(listBody.rows)).toBe(true);

    const src = await readAdminAsset("screens-config.js");
    expect(src).toContain('await papi("/templates")');
    expect(src).not.toContain("await papi(`/templates/${id}`)");
  });

  it("guards async button clicks in the shared ui.js el() helper to prevent double-submits (BUG-9)", async () => {
    const src = await readAdminAsset("ui.js");
    expect(src).toContain('if (tag === "button" && evt === "click")');
    expect(src).toContain("if (inFlight || node.disabled) return;");
    expect(src).toContain('node.setAttribute("aria-busy", "true")');
    expect(src).toContain("node.disabled = true");
  });

  it("enriches email dashboard campaigns with subject and project name and labels unknown rows Other (BUG-11)", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const dbA = (await import("../src/data")).scope(env, ctx.fixture.projectA);
    const { sendCampaignBatch } = await import("../src/delivery");
    const nowIso = new Date().toISOString();
    const campId = "camp-bug11-label";
    await dbA.createCampaign({
      id: campId,
      categoryId: ctx.fixture.sharedCategoryId,
      subject: "Alpha Weekly #1",
      preview: "Preview",
      bodyMd: "Hello",
      audience: "all",
      platform: null,
      at: nowIso,
    });
    await dbA.queueCampaignRecipients(campId, "all", null, nowIso);
    await sendCampaignBatch(env, ctx.fixture.projectA, campId);

    const ovRes = await ctx.adminFetch("/api/admin/email/overview?period=24h");
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()) as {
      breakdowns: { by_campaign: { key: string; label?: string; project_id?: string; project_name?: string }[] };
    };
    const row = ov.breakdowns.by_campaign.find((r) => r.key === campId);
    expect(row).toBeDefined();
    expect(row?.label).toBe("Alpha Weekly #1");
    expect(row?.project_id).toBe(ctx.fixture.projectA);
    expect(row?.project_name).toBeTruthy();

    const emailJs = await readAdminAsset("screens-email.js");
    expect(emailJs).toContain('return "Other"');
    expect(emailJs).toContain("campaignOptionLabel(r, true)");
    const chartsJs = await readAdminAsset("charts.js");
    expect(chartsJs).toContain('r.bucket === "null" ? "Other"');
  });

  it("opens admin on last-used project, else default, else first alphabetically (UX-1)", async () => {
    const adminJs = await readAdminAsset("admin.js");
    expect(adminJs).toContain("storedProject()");
    expect(adminJs).toContain('known("default") && "default"');
    expect(adminJs).toContain(".sort((a, b) => a.id.localeCompare(b.id))[0]?.id");
  });

  it("shows 'not checked' for senders that have never been checked (UX-3)", async () => {
    const configJs = await readAdminAsset("screens-config.js");
    expect(configJs).toContain("const senderCheckBadge = (s) => (!s?.checked_at ? CHECK_WORDS.unchecked");
    expect(configJs).toContain("tag(...senderCheckBadge(s))");
  });

  it("explains when welcome mail is sent next to the welcome category (UX-5) and confirms Clear outbox (UX-6)", async () => {
    const configJs = await readAdminAsset("screens-config.js");
    expect(configJs).toContain('c.id === "welcome"');
    expect(configJs).toContain("only in projects that do not ask people to confirm");

    const mailJs = await readAdminAsset("screens-mail.js");
    expect(mailJs).toContain('confirmButton({\n    label: "Clear outbox", prompt: "Remove every captured message?"');
  });

  it("renders active sessions table with revoke and log-out-everywhere controls on Instance → Sign-in (UX-8)", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const res = await ctx.adminFetch("/api/admin/sessions");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; sessions: { jti: string; current: boolean }[] };
    expect(body.ok).toBe(true);
    expect(Array.isArray(body.sessions)).toBe(true);

    // Sessions are instance-wide, so they moved from the project Security screen to Instance → Sign-in.
    const signinJs = await readAdminAsset("screens-signin.js");
    expect(signinJs).toContain('api("/sessions")');
    expect(signinJs).toContain("Active sessions");
    expect(signinJs).toContain("Log out everywhere");
    expect(signinJs).toContain("/sessions/revoke-all");
    expect(signinJs).toContain('api(`/sessions/${encodeURIComponent(s.jti)}`, { method: "DELETE" })');
    const secJs = await readAdminAsset("screens-security.js");
    expect(secJs).not.toContain('api("/sessions")');
  });

  it("hides release-app UI and copy on newsletter projects and shows it when release categories exist (UX-2)", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    // Create a newsletter-preset project (no release / beta_release categories)
    const createRes = await ctx.adminFetch("/api/admin/projects", {
      method: "POST",
      body: JSON.stringify({ id: "news-only", name: "News Only", preset: "newsletter" }),
    });
    expect(createRes.status).toBe(201);

    // Newsletter hosted subscribe page uses neutral copy and hides beta/stable channel selector
    const newsSubRes = await ctx.adminFetch("/p/news-only/subscribe");
    expect(newsSubRes.status).toBe(200);
    const newsHtml = await newsSubRes.text();
    expect(newsHtml).toContain("Get updates and occasional news.");
    expect(newsHtml).not.toContain("Get release notes");
    expect(newsHtml).not.toContain("Stable releases");
    expect(newsHtml).not.toContain("Beta and stable");

    // Adding a release category enables release-app copy and channel selector
    const addCatRes = await ctx.adminFetch("/api/admin/projects/news-only/categories", {
      method: "POST",
      body: JSON.stringify({ id: "release", type: "topic", label: "Release", description: "Stable releases" }),
    });
    expect(addCatRes.status).toBe(201);

    const relSubRes = await ctx.adminFetch("/p/news-only/subscribe");
    expect(relSubRes.status).toBe(200);
    const relHtml = await relSubRes.text();
    expect(relHtml).toContain("Get release notes and occasional news.");
    expect(relHtml).toContain("Stable releases");

    // Admin UI modules gate release-only widgets, placeholders, and presets on hasReleaseCategories
    const coreJs = await readAdminAsset("core.js");
    expect(coreJs).toContain("export function hasReleaseCategories");

    const mailJs = await readAdminAsset("screens-mail.js");
    expect(mailJs).toContain("const releaseMode = hasReleaseCategories(");
    expect(mailJs).toContain('releaseMode ? "Release notes for 1.2" : "Weekly update"');
    expect(mailJs).toContain("The first ones arrive from the signup form or an import.");

    const seqJs = await readAdminAsset("screens-sequences.js");
    expect(seqJs).toContain('p.id !== "beta_onboarding"');

    const configJs = await readAdminAsset("screens-config.js");
    expect(configJs).toContain('releaseMode ? "release-notes" : "weekly-digest"');
  });

  it("gives the newsletter overview its own subtitle and the narrow subscriber filters", async () => {
    const src = await readAdminAsset("screens-mail.js");
    expect(src).toContain('"Subscribers, recent signups and what can still go out today."');
    expect(src).toContain('"Reach, prompt funnel and what can still go out today."');
    expect(src).toContain('class: releaseMode ? "filter-grid" : "filter-grid is-narrow", role: "search"');
  });
});
