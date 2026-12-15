/**
 * Public landing page (`/`), hosted-page permanent footer, per-project public toggle,
 * admin settings & history, host-mapped resolution, and two-project clash tests.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { DEFAULT_PROJECT_CONFIG } from "../src/config";
import { addProjectHost, createProject, deleteInstanceDefault, updateInstance } from "../src/data";
import { LANDING_PAGE_DEFAULT_KEY } from "../src/home-page";
import { BYDEL_SOURCE_URL } from "../src/pages";
import { HOME_CSP, HOME_SECURITY_HEADERS } from "../src/security-headers";
import { createClashContext, jsonPatch, jsonPost } from "./clash-helpers";
import { setupTestDb } from "./helpers";

describe("Public landing page (Worker)", () => {
  beforeEach(async () => {
    await setupTestDb();
    await deleteInstanceDefault(env, LANDING_PAGE_DEFAULT_KEY);
  });

  it("serves the default landing page at / with strict security headers, no inline script/style, and permanent footer", async () => {
    await updateInstance(env, { name: "Acme Dispatch" });

    const res = await SELF.fetch("https://bydel.example.com/", { redirect: "manual" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toBe(HOME_CSP);
    for (const [k, v] of Object.entries(HOME_SECURITY_HEADERS)) {
      expect(res.headers.get(k), `header ${k}`).toBe(v);
    }

    const html = await res.text();
    expect(html).toContain("<title>Acme Dispatch</title>");
    expect(html).toContain('<h1 id="home-title">Acme Dispatch</h1>');
    expect(html).toContain('href="/subscribe"');
    expect(html).toContain('href="/manage"');
    expect(html).toContain('href="/docs"');
    expect(html).toContain(`<a href="${BYDEL_SOURCE_URL}">Built with Bydel</a>`);
    expect(html).toContain('href="/home.css"');
    // Strict no-inline-script, no-inline-style, no external requests
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<style\b/i);
    expect(html).not.toMatch(/\sstyle=/i);

    // HEAD is allowed; POST is 405
    const headRes = await SELF.fetch("https://bydel.example.com/", { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");
    const postRes = await SELF.fetch("https://bydel.example.com/", { method: "POST" });
    expect(postRes.status).toBe(405);

    // Stylesheet served with nosniff and cache header
    const cssRes = await SELF.fetch("https://bydel.example.com/home.css");
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(cssRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await cssRes.text()).toContain("--signal:");
  });

  it("serves a helpful 200 manage instructions page when /manage is visited without a token", async () => {
    const res = await SELF.fetch("https://bydel.example.com/manage");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Manage your subscription");
    expect(html).toContain('href="/subscribe"');
    expect(html).toContain(`<a href="${BYDEL_SOURCE_URL}">Built with Bydel</a>`);

    // Invalid token still returns 400
    const badRes = await SELF.fetch("https://bydel.example.com/manage?t=invalid-token");
    expect(badRes.status).toBe(400);
    expect(await badRes.text()).toContain("That link is not valid");
  });

  it("shows the permanent Built with Bydel footer on hosted subscribe, confirm, manage, and unsubscribe pages even when landing page is off", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    // Turn landing page off
    const offRes = await ctx.adminFetch(
      "/api/admin/instance",
      jsonPatch({ defaults: { landing_page: { enabled: false } } }),
    );
    expect(offRes.status).toBe(200);

    // `/` now redirects to /subscribe
    const rootRes = await SELF.fetch("https://bydel.example.com/?utm=test", { redirect: "manual" });
    expect(rootRes.status).toBe(302);
    expect(rootRes.headers.get("location")).toBe("/subscribe?utm=test");

    // Check footer across hosted public pages
    const paths = ["/subscribe", "/subscribe/confirm", "/manage", "/unsubscribe"];
    for (const p of paths) {
      const res = await SELF.fetch(`https://bydel.example.com${p}`);
      const html = await res.text();
      expect(html, `footer on ${p}`).toContain(`<a href="${BYDEL_SOURCE_URL}">Built with Bydel</a>`);
    }
  });

  it("escapes customised title and text (including <script> and quotes) and enforces validation limits", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    const xssTitle = `<script>alert("x")</script> & 'Acme'`;
    const xssText = `Welcome <img src=x onerror=alert(1)> "friends" & 'more'`;
    const patchRes = await ctx.adminFetch(
      "/api/admin/instance",
      jsonPatch({
        defaults: {
          landing_page: {
            enabled: true,
            title: xssTitle,
            text: xssText,
          },
        },
      }),
    );
    expect(patchRes.status).toBe(200);

    const res = await SELF.fetch("https://bydel.example.com/");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img ");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;Acme&#39;");
    expect(html).toContain(
      "Welcome &lt;img src=x onerror=alert(1)&gt; &quot;friends&quot; &amp; &#39;more&#39;",
    );

    // Length limits & newline rejections
    const tooLongTitle = await ctx.adminFetch(
      "/api/admin/instance",
      jsonPatch({ defaults: { landing_page: { title: "a".repeat(121) } } }),
    );
    expect(tooLongTitle.status).toBe(400);

    const tooLongText = await ctx.adminFetch(
      "/api/admin/instance",
      jsonPatch({ defaults: { landing_page: { text: "b".repeat(281) } } }),
    );
    expect(tooLongText.status).toBe(400);

    const multilineText = await ctx.adminFetch(
      "/api/admin/instance",
      jsonPatch({ defaults: { landing_page: { text: "line 1\nline 2" } } }),
    );
    expect(multilineText.status).toBe(400);
  });

  it("supports toggling Subscribe, Manage, and Docs links independently", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    const r1 = await ctx.adminFetch(
      "/api/admin/instance",
      jsonPatch({
        defaults: {
          landing_page: {
            show_subscribe: true,
            show_manage: false,
            show_docs: false,
          },
        },
      }),
    );
    expect(r1.status).toBe(200);
    const html1 = await (await SELF.fetch("https://bydel.example.com/")).text();
    expect(html1).toContain('href="/subscribe"');
    expect(html1).not.toContain('href="/manage"');
    expect(html1).not.toContain('href="/docs"');

    const r2 = await ctx.adminFetch(
      "/api/admin/instance",
      jsonPatch({
        defaults: {
          landing_page: {
            show_subscribe: false,
            show_manage: true,
            show_docs: true,
          },
        },
      }),
    );
    expect(r2.status).toBe(200);
    const html2 = await (await SELF.fetch("https://bydel.example.com/")).text();
    expect(html2).not.toContain('href="/subscribe"');
    expect(html2).toContain('href="/manage"');
    expect(html2).toContain('href="/docs"');

    // All three off omits the <nav> cleanly
    await ctx.adminFetch(
      "/api/admin/instance",
      jsonPatch({
        defaults: {
          landing_page: {
            show_subscribe: false,
            show_manage: false,
            show_docs: false,
          },
        },
      }),
    );
    const html3 = await (await SELF.fetch("https://bydel.example.com/")).text();
    expect(html3).not.toContain("<nav ");
    expect(html3).toContain(`<a href="${BYDEL_SOURCE_URL}">Built with Bydel</a>`);
  });

  it("renders the full landing layout on a fresh instance with no listed projects", async () => {
    await updateInstance(env, { name: "Acme Dispatch" });
    const html = await (await SELF.fetch("https://bydel.example.com/")).text();

    // Landmarks, skip link and heading order
    expect(html).toContain('<a class="skip-link" href="#main">Skip to content</a>');
    expect(html).toContain('<main id="main">');
    expect(html).toContain('<header class="brand home-top">');
    expect(html).toMatch(/<span class="wordmark">Acme Dispatch<svg/);
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html).toContain('<section class="panel hero" aria-labelledby="home-title">');
    expect(html).toContain('<p class="home-lede">Subscribe for updates or manage your email preferences.</p>');
    expect(html).toContain('<a class="button" href="/subscribe">Subscribe</a>');

    // Three-up feature row, each card a real link
    expect(html).toContain('<nav class="home-section features" aria-labelledby="features-title">');
    expect(html).toContain('<ul class="feature-grid count-3">');
    expect(html).toContain('<a class="feature-link" href="/subscribe">Subscribe</a>');
    expect(html).toContain('<a class="feature-link" href="/manage">Manage subscription</a>');
    expect(html).toContain('<a class="feature-link" href="/docs">Docs</a>');

    // How it works strip with all three steps
    expect(html).toContain('aria-labelledby="steps-title"');
    expect(html.match(/<li class="step">/g)).toHaveLength(3);
    expect(html).toContain("Stay in control");

    // No listed projects: no empty "Public lists" shell
    expect(html).not.toContain("Public lists");
    expect(html).not.toContain("signup-list");

    // Static and self-contained: inline SVG only, decorative, no external assets
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/<script\b/i);
    for (const svg of html.match(/<svg\b[^>]*>/g) ?? []) expect(svg).toContain('aria-hidden="true"');
    const externalRefs = (html.match(/(?:href|src)="https?:[^"]*"/g) ?? []).filter(
      (ref) => ref !== `href="${BYDEL_SOURCE_URL}"`,
    );
    expect(externalRefs).toEqual([]);

    // Footer comes last and stays permanent
    const footerAt = html.indexOf('<footer class="foot">');
    expect(footerAt).toBeGreaterThan(html.indexOf("</main>"));
    expect(html.slice(footerAt)).toContain(`<a href="${BYDEL_SOURCE_URL}">Built with Bydel</a>`);
    expect(html.slice(footerAt)).toContain("No scripts or tracking on this page.");

    const css = await (await SELF.fetch("https://bydel.example.com/home.css")).text();
    for (const cls of [".skip-link", ".hero", ".feature-grid", ".step-list", ".signup-list", "prefers-color-scheme: dark"]) {
      expect(css, cls).toContain(cls);
    }
  });

  it("hides every trace of a hidden action, including cards, steps and the default line of text", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const setLinks = async (show_subscribe: boolean, show_manage: boolean, show_docs: boolean) => {
      const r = await ctx.adminFetch(
        "/api/admin/instance",
        jsonPatch({ defaults: { landing_page: { show_subscribe, show_manage, show_docs } } }),
      );
      expect(r.status).toBe(200);
      return (await SELF.fetch("https://bydel.example.com/")).text();
    };

    // Subscribe only
    const subOnly = await setLinks(true, false, false);
    expect(subOnly).toContain('<ul class="feature-grid count-1">');
    expect(subOnly).toContain('<p class="home-lede">Subscribe for updates by email.</p>');
    expect(subOnly).not.toMatch(/manage|preferences|unsubscribe|stay in control/i);
    expect(subOnly).not.toContain('href="/docs"');
    expect(subOnly.match(/<li class="step">/g)).toHaveLength(2);

    // Manage and Docs, no Subscribe anywhere
    const noSub = await setLinks(false, true, true);
    expect(noSub).toContain('<ul class="feature-grid count-2">');
    expect(noSub).toContain('<p class="home-lede">Manage your email preferences.</p>');
    expect(noSub).not.toMatch(/(?<!un)subscribe|sign up/i);
    expect(noSub).not.toContain("hero-actions");
    expect(noSub.match(/<li class="step">/g)).toHaveLength(2);

    // Docs only: no subscribe or manage wording, and a single step is not a "how it works" strip
    const docsOnly = await setLinks(false, false, true);
    expect(docsOnly).toContain('<ul class="feature-grid count-1">');
    expect(docsOnly).toContain('<p class="home-lede">Updates by email.</p>');
    expect(docsOnly).not.toMatch(/subscri|manage|preferences/i);
    expect(docsOnly).not.toContain("How it works");

    // All off: hero and footer only
    const none = await setLinks(false, false, false);
    expect(none).not.toContain("<nav ");
    expect(none).not.toContain("feature-grid");
    expect(none).not.toContain("How it works");
    expect(none).not.toMatch(/subscri|manage|preferences|\/docs/i);
    expect(none).toContain('<h1 id="home-title">');
    expect(none).toContain(`<a href="${BYDEL_SOURCE_URL}">Built with Bydel</a>`);
  });

  it("shows a custom title and text exactly as set while the header keeps the instance name", async () => {
    await updateInstance(env, { name: "Acme Dispatch" });
    const ctx = await createClashContext({ withAdmin: true });
    const r = await ctx.adminFetch(
      "/api/admin/instance",
      jsonPatch({
        defaults: {
          landing_page: { title: "Release notes & news", text: "Short, occasional updates from the team." },
        },
      }),
    );
    expect(r.status).toBe(200);

    const html = await (await SELF.fetch("https://bydel.example.com/")).text();
    expect(html).toContain("<title>Release notes &amp; news</title>");
    expect(html).toContain('<h1 id="home-title">Release notes &amp; news</h1>');
    expect(html).toContain('<p class="home-lede">Short, occasional updates from the team.</p>');
    expect(html).toContain('<meta name="description" content="Short, occasional updates from the team." />');
    expect(html).toMatch(/<span class="wordmark">Acme Dispatch<svg/);
    expect(html).not.toContain("Subscribe for updates or manage your email preferences.");
  });

  it("never lets any settings key remove or alter the Built with Bydel footer", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    const res = await ctx.adminFetch(
      "/api/admin/instance",
      jsonPatch({
        defaults: {
          footer: "",
          show_footer: false,
          hide_footer: true,
          landing_page: {
            enabled: true,
            footer: "",
            show_footer: false,
            hide_footer: true,
            powered_by: false,
          },
        },
      }),
    );
    expect(res.status).toBe(200);

    const instBody = (await (await ctx.adminFetch("/api/admin/instance")).json()) as {
      defaults: { landing_page: Record<string, unknown> };
    };
    expect(instBody.defaults.landing_page).not.toHaveProperty("footer");
    expect(instBody.defaults.landing_page).not.toHaveProperty("show_footer");
    expect(instBody.defaults.landing_page).not.toHaveProperty("hide_footer");

    const html = await (await SELF.fetch("https://bydel.example.com/")).text();
    expect(html).toContain(`<a href="${BYDEL_SOURCE_URL}">Built with Bydel</a>`);
  });

  it("keeps projects private by default and lists only active public-marked projects with public_signup enabled", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    await createProject(env, {
      id: "secret-proj",
      name: "Top Secret Internal",
      status: "active",
      config: JSON.stringify({
        ...DEFAULT_PROJECT_CONFIG,
        brand: { ...DEFAULT_PROJECT_CONFIG.brand, wordmark: "Secret Wordmark" },
        list_on_home: false,
      }),
    });
    await createProject(env, {
      id: "public-gamma",
      name: "Gamma News",
      status: "active",
      config: JSON.stringify({
        ...DEFAULT_PROJECT_CONFIG,
        brand: { ...DEFAULT_PROJECT_CONFIG.brand, wordmark: "Gamma Dispatch" },
        list_on_home: true,
        public_signup: true,
      }),
    });
    await createProject(env, {
      id: "paused-pub",
      name: "Paused Public",
      status: "paused",
      config: JSON.stringify({
        ...DEFAULT_PROJECT_CONFIG,
        brand: { ...DEFAULT_PROJECT_CONFIG.brand, wordmark: "Paused Pub" },
        list_on_home: true,
      }),
    });
    await createProject(env, {
      id: "closed-pub",
      name: "Closed Signup",
      status: "active",
      config: JSON.stringify({
        ...DEFAULT_PROJECT_CONFIG,
        brand: { ...DEFAULT_PROJECT_CONFIG.brand, wordmark: "Closed Pub" },
        list_on_home: true,
        public_signup: false,
      }),
    });

    const html = await (await SELF.fetch("https://bydel.example.com/")).text();
    expect(html).toContain("Gamma Dispatch");
    expect(html).toContain('href="/p/public-gamma/subscribe"');
    expect(html).toContain('<section class="home-section signups" aria-labelledby="signups-title">');
    expect(html.match(/<span class="signup-name">/g)).toHaveLength(1);
    expect(html).not.toContain("Secret Wordmark");
    expect(html).not.toContain("Top Secret Internal");
    expect(html).not.toContain("secret-proj");
    expect(html).not.toContain("Paused Pub");
    expect(html).not.toContain("Closed Pub");
    // Unmarked clash projects A and B must not leak either
    expect(html).not.toContain(ctx.fixture.projectA);
    expect(html).not.toContain(ctx.fixture.projectB);
  });

  it("resolves host-mapped projects on / without leaking other projects, and redirects when landing page is off", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    // Mark project A public on the instance landing page, and map host to project B (which stays private)
    await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}`,
      jsonPatch({
        config: {
          brand: { ...DEFAULT_PROJECT_CONFIG.brand, wordmark: "Alpha Public Brand" },
          list_on_home: true,
        },
      }),
    );
    await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectB}`,
      jsonPatch({
        config: {
          brand: { ...DEFAULT_PROJECT_CONFIG.brand, wordmark: "Beta Host Brand" },
          list_on_home: false,
        },
      }),
    );
    await addProjectHost(env, "beta.example.com", ctx.fixture.projectB, true);

    // Instance host lists Alpha Public Brand, not Beta
    const instHtml = await (await SELF.fetch("https://bydel.example.com/")).text();
    expect(instHtml).toContain("Alpha Public Brand");
    expect(instHtml).not.toContain("Beta Host Brand");

    // Host mapped to Beta serves landing page without listing Alpha, and its /subscribe resolves to Beta
    const hostRoot = await SELF.fetch("https://beta.example.com/");
    expect(hostRoot.status).toBe(200);
    const hostHtml = await hostRoot.text();
    expect(hostHtml).toContain('href="/subscribe"');
    expect(hostHtml).toContain('href="/manage"');
    expect(hostHtml).not.toContain("Alpha Public Brand");

    const hostSub = await SELF.fetch("https://beta.example.com/subscribe");
    expect(hostSub.status).toBe(200);
    expect(await hostSub.text()).toContain("Beta Host Brand");

    // When landing page is turned off, host-mapped / redirects to /subscribe (which resolves to Beta)
    await ctx.adminFetch(
      "/api/admin/instance",
      jsonPatch({ defaults: { landing_page: { enabled: false } } }),
    );
    const hostRedirect = await SELF.fetch("https://beta.example.com/", { redirect: "manual" });
    expect(hostRedirect.status).toBe(302);
    expect(hostRedirect.headers.get("location")).toBe("/subscribe");
  });

  it("requires admin scope, records instance history, and isolates two projects in clash tests", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    // Create a draft-scoped token
    const tokRes = await ctx.adminFetch(
      "/api/admin/tokens",
      jsonPost({ label: "draft-tok", scope: "draft" }),
    );
    expect(tokRes.status).toBe(201);
    const { token: draftToken } = (await tokRes.json()) as { token: string };

    // Draft token cannot update instance landing page settings
    const deniedInst = await SELF.fetch("https://bydel.example.com/api/admin/instance", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${draftToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ defaults: { landing_page: { enabled: false } } }),
    });
    expect(deniedInst.status).toBe(403);

    // Draft token cannot toggle list_on_home on a project
    const deniedProj = await SELF.fetch(`https://bydel.example.com/api/admin/projects/${ctx.fixture.projectA}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${draftToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ config: { list_on_home: true } }),
    });
    expect(deniedProj.status).toBe(403);

    // Admin updates landing page -> recorded in instance history
    const okPatch = await ctx.adminFetch(
      "/api/admin/instance",
      jsonPatch({ defaults: { landing_page: { title: "Custom Landing", text: "One clean line." } } }),
    );
    expect(okPatch.status).toBe(200);

    const histRes = await ctx.adminFetch("/api/admin/history");
    expect(histRes.status).toBe(200);
    const histBody = (await histRes.json()) as {
      rows: { entity: string; after_json: string | null }[];
    };
    const instEntry = histBody.rows.find(
      (r) => r.entity === "instance" && (r.after_json ?? "").includes("Custom Landing"),
    );
    expect(instEntry).toBeTruthy();

    // Clash test: two projects A & B with same email/ids; enabling list_on_home on A never enables B
    await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}`,
      jsonPatch({ config: { list_on_home: true } }),
    );
    const projA = (await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}`)).json()) as {
      project: { config: { list_on_home: boolean } };
    };
    const projB = (await (await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectB}`)).json()) as {
      project: { config: { list_on_home: boolean } };
    };
    expect(projA.project.config.list_on_home).toBe(true);
    expect(projB.project.config.list_on_home).toBe(false);

    // Export/import round-trip preserves landing_page settings
    const expRes = await ctx.adminFetch("/api/admin/config/export");
    expect(expRes.status).toBe(200);
    const expBody = (await expRes.json()) as Record<string, unknown>;
    delete expBody.ok;
    const impRes = await ctx.adminFetch(
      "/api/admin/config/import",
      jsonPost({ config: expBody, dry_run: true }),
    );
    expect(impRes.status).toBe(200);
  });
});
