// /docs on the Workers runtime (design 14.8): the static docs site generated from guide/ is public, carries
// the strict docs security headers on every response (from public/_headers on the assets layer, from the
// Worker for everything else), and answers unknown pages with its own 404 page.
import { describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import worker from "../src/index";
import { DOCS_CSP, DOCS_SECURITY_HEADERS } from "../src/security-headers";
import { SETUP_PAGE_JS } from "../src/setup-page.generated";

const ORIGIN = "https://example.com";

function expectDocsHeaders(res: Response, what: string) {
  for (const [name, value] of Object.entries(DOCS_SECURITY_HEADERS)) {
    expect(res.headers.get(name), `${what}: ${name}`).toBe(value);
  }
}

/** Every page linked from the docs sidebar (all guide pages, whatever guide/ holds). */
async function sidebarPages(): Promise<string[]> {
  const html = await (await SELF.fetch(`${ORIGIN}/docs/`)).text();
  const nav = html.slice(html.indexOf('<nav aria-label="Guide pages">'), html.indexOf("</nav>", html.indexOf('<nav aria-label="Guide pages">')));
  return [...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!);
}

describe("/docs on Workers", () => {
  it("serves the landing page publicly with the strict docs headers", async () => {
    const res = await SELF.fetch(`${ORIGIN}/docs/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expectDocsHeaders(res, "/docs/");
    expect(res.headers.get("content-security-policy")).toBe(DOCS_CSP);
    expect(res.headers.get("set-cookie")).toBeNull();
    const html = await res.text();
    expect(html).toContain('<nav aria-label="Guide pages">');
    expect(html).toContain('<link rel="stylesheet" href="/docs/assets/docs.css" />');
  });

  it("redirects /docs to /docs/", async () => {
    const res = await SELF.fetch(`${ORIGIN}/docs`, { redirect: "manual" });
    expect([301, 307, 308]).toContain(res.status);
    expect(new URL(res.headers.get("location")!, ORIGIN).pathname).toBe("/docs/");
    expectDocsHeaders(res, "/docs redirect");
  });

  it("serves every guide page in the sidebar, its images and the docs assets with the docs headers", async () => {
    const pages = await sidebarPages();
    expect(pages[0]).toBe("/docs/");
    for (const href of pages) {
      expect(href).toMatch(/^\/docs\/([a-z0-9-]+\/)?$/);
      const res = await SELF.fetch(`${ORIGIN}${href}`);
      expect(res.status, href).toBe(200);
      expectDocsHeaders(res, href);
      const html = await res.text();
      expect(html).toContain('aria-current="page"');
      for (const m of html.matchAll(/<img src="([^"]+)"/g)) {
        const img = await SELF.fetch(`${ORIGIN}${m[1]}`);
        expect(img.status, m[1]).toBe(200);
        expectDocsHeaders(img, m[1]!);
        await img.arrayBuffer();
      }
      // A page URL without its trailing slash redirects to it.
      if (href !== "/docs/") {
        const bare = await SELF.fetch(`${ORIGIN}${href.slice(0, -1)}`, { redirect: "manual" });
        expect([301, 307, 308], href).toContain(bare.status);
        await bare.arrayBuffer();
      }
    }
    for (const [asset, type] of [
      ["/docs/assets/docs.css", "text/css"],
      ["/docs/assets/docs.js", "javascript"],
      ["/docs/assets/theme.js", "javascript"],
      ["/docs/assets/favicon.svg", "image/svg+xml"],
    ] as const) {
      const res = await SELF.fetch(`${ORIGIN}${asset}`);
      expect(res.status, asset).toBe(200);
      expect(res.headers.get("content-type"), asset).toContain(type);
      expectDocsHeaders(res, asset);
      await res.arrayBuffer();
    }
  });

  it("answers unknown docs pages with the docs 404 page and the docs headers", async () => {
    for (const p of ["/docs/no-such-page/", "/docs/no-such-page", "/docs/assets/nope.css", "/docs/01-install.md"]) {
      const res = await SELF.fetch(`${ORIGIN}${p}`);
      expect(res.status, p).toBe(404);
      expectDocsHeaders(res, p);
      expect(res.headers.get("content-type"), p).toContain("text/html");
      const html = await res.text();
      expect(html, p).toContain("<title>Page not found · Bydel docs</title>");
    }
    const head = await SELF.fetch(`${ORIGIN}/docs/no-such-page/`, { method: "HEAD" });
    expect(head.status).toBe(404);
    expectDocsHeaders(head, "HEAD 404");
  });

  it("refuses methods other than GET and HEAD", async () => {
    const res = await SELF.fetch(`${ORIGIN}/docs/`, { method: "POST", body: "x" });
    expect([404, 405]).toContain(res.status);
    if (res.status === 405) expectDocsHeaders(res, "POST");
    await res.arrayBuffer();
  });

  it("never serves the guide's Markdown sources or path tricks", async () => {
    for (const p of ["/guide/README.md", "/docs/..%2f..%2fpackage.json", "/docs/%2e%2e%2fguide%2fREADME.md", "/docs//assets/docs.css", "/docs/_headers"]) {
      const res = await SELF.fetch(`${ORIGIN}${p}`, { redirect: "manual" });
      expect(res.status, p).not.toBe(200);
      await res.arrayBuffer();
    }
  });

  it("the Worker applies the docs headers itself when it serves /docs (Node runtime, unknown paths)", async () => {
    const calls: string[] = [];
    const assets = {
      async fetch(input: RequestInfo | URL) {
        const url = new URL(input instanceof Request ? input.url : String(input));
        calls.push(url.pathname);
        if (url.pathname === "/docs/guide-page/") {
          return new Response("<!doctype html><title>Guide page</title>", {
            headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src *" },
          });
        }
        if (url.pathname === "/docs/not-found/") {
          return new Response("<!doctype html><title>Page not found · Bydel docs</title>", {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    } as unknown as Fetcher;
    const testEnv = { ...env, ASSETS: assets };
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

    const ok = await worker.fetch(new Request(`${ORIGIN}/docs/guide-page/`), testEnv, ctx);
    expect(ok.status).toBe(200);
    expectDocsHeaders(ok, "worker 200");
    expect(await ok.text()).toContain("Guide page");

    const missing = await worker.fetch(new Request(`${ORIGIN}/docs/gone/`), testEnv, ctx);
    expect(missing.status).toBe(404);
    expectDocsHeaders(missing, "worker 404");
    expect(await missing.text()).toContain("Page not found");
    expect(calls).toEqual(["/docs/guide-page/", "/docs/gone/", "/docs/not-found/"]);

    const post = await worker.fetch(new Request(`${ORIGIN}/docs/guide-page/`, { method: "POST" }), testEnv, ctx);
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
    expectDocsHeaders(post, "worker 405");
  });
});

describe("Docs links in the admin and on the setup page", () => {
  it("the admin rail links to /docs/ in a new tab", async () => {
    const js = await (await SELF.fetch(`${ORIGIN}/admin/admin.js`)).text();
    expect(js).toContain('el("a", { class: "btn btn-ghost btn-sm", href: "/docs/", target: "_blank", rel: "noopener"');
  });

  it("the setup page links to /docs/", () => {
    // /setup is served by the Worker from the embedded bundle (src/setup-page.generated.ts).
    expect(SETUP_PAGE_JS).toContain('el("a", { href: "/docs/", target: "_blank", rel: "noopener"');
  });
});
