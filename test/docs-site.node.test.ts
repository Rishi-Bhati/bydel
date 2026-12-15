// The /docs site generator (design 14.8): the strict guide Markdown renderer, the site builder over the
// fixture guide in test/fixtures/guide/, and the build/--check CLI. Runs in `npm run test:node`.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { githubSlug, renderGuidePage, Slugger } from "../scripts/lib/guide-markdown.mjs";
import { buildDocsSite, extractAdminTokens, repositoryUrl } from "../scripts/lib/docs-site.mjs";

const ROOT = path.resolve(".");
const FIXTURE = path.join(ROOT, "test", "fixtures", "guide");
const REPO_URL = "https://github.com/example/bydel";
const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "bydel-docs-site-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

type Site = { files: Map<string, string | Buffer>; errors: string[]; pages: Array<{ file: string; url: string }> };

function build(guideDir: string): Site {
  return buildDocsSite({
    guideDir,
    repoRoot: ROOT,
    repoUrl: REPO_URL,
    siteAssetsDir: path.join(ROOT, "scripts", "docs-site"),
    adminDir: path.join(ROOT, "public", "admin"),
  });
}

/** A copy of the fixture guide with some files replaced, for error cases. */
function guideWith(files: Record<string, string | null>): string {
  const dir = mkdtempSync(path.join(tmpRoot, "guide-"));
  cpSync(FIXTURE, dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    if (content === null) rmSync(target, { recursive: true, force: true });
    else {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  }
  return dir;
}

function page(site: Site, file: string): string {
  const html = site.files.get(file);
  if (typeof html !== "string") throw new Error(`no ${file} in the build`);
  return html;
}

function render(md: string, options: Record<string, unknown> = {}) {
  return renderGuidePage(md, options) as {
    title: string;
    summary: string;
    bodyHtml: string;
    anchors: string[];
    headings: Array<{ level: number; id: string; text: string }>;
    errors: Array<{ line: number; message: string }>;
  };
}

describe("guide Markdown renderer: safety", () => {
  it("escapes raw HTML everywhere and reports it", () => {
    const r = render(
      [
        "# Title <img src=x onerror=alert(1)>",
        "",
        "Summary <script>alert(1)</script> and <b onclick=x>bold</b>.",
        "",
        '<div onclick="alert(1)">block</div>',
        "",
        "<!-- comment -->",
        "",
        "| a | b |",
        "| - | - |",
        "| <iframe src=x> | `<script>` |",
        "",
        "```html",
        '<script>alert("x")</script>',
        "```",
      ].join("\n"),
    );
    expect(r.bodyHtml).not.toMatch(/<(script|img|iframe|b)\b|<div onclick/i);
    expect(r.bodyHtml).not.toContain("<!--");
    expect(r.bodyHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(r.bodyHtml).toContain("&lt;div onclick=&quot;alert(1)&quot;&gt;block&lt;/div&gt;");
    expect(r.bodyHtml).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(r.errors.filter((e) => e.message.startsWith("raw HTML")).map((e) => e.line)).toEqual([1, 3, 5, 7, 11]);
  });

  it("renders javascript:, data:, vbscript: and protocol-relative links as plain text and reports them", () => {
    const targets = [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "javascript&#58;alert(1)",
      " javascript:alert(1)",
      "<javascript:alert(1)>",
      "data:text/html;base64,PHNjcmlwdD4=",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "//evil.example/x",
      "/absolute/path",
    ];
    const md = ["# T", "", "Summary.", "", ...targets.map((t, k) => `[link${k}](${t})`)].join("\n\n");
    const r = render(md, { resolveLink: (href: string) => (href.startsWith("/") ? { error: "absolute" } : { error: "unknown" }) });
    expect(r.bodyHtml).not.toMatch(/href="(?!#)/);
    for (let k = 0; k < targets.length; k++) expect(r.bodyHtml).toContain(`link${k}`);
    expect(r.errors.length).toBeGreaterThanOrEqual(targets.length);
  });

  it("allows only http(s), mailto and #anchor hrefs without a resolver, and escapes attribute values", () => {
    const r = render(
      [
        "# T",
        "",
        "Summary.",
        "",
        '[a](https://example.com/?q="x"&y=<z>) [b](mailto:help@example.com) [c](#t) <https://example.com/auto> https://example.com/bare.',
      ].join("\n"),
    );
    expect(r.errors).toEqual([]);
    expect(r.bodyHtml).toContain('<a href="https://example.com/?q=%22x%22&amp;y=%3Cz%3E" rel="noopener noreferrer">a</a>');
    expect(r.bodyHtml).toContain('<a href="mailto:help@example.com" rel="noopener noreferrer">b</a>');
    expect(r.bodyHtml).toContain('<a href="#t">c</a>');
    expect(r.bodyHtml).toContain('<a href="https://example.com/auto" rel="noopener noreferrer">https://example.com/auto</a>');
    expect(r.bodyHtml).toContain('<a href="https://example.com/bare" rel="noopener noreferrer">https://example.com/bare</a>.');
  });

  it("refuses images that are not local files in images/", () => {
    const r = render("# T\n\nSummary.\n\n![remote](https://example.com/x.png) ![](images/x.png)", {
      resolveImage: (src: string) => (src.startsWith("images/") ? { src: `/docs/${src}` } : { error: "not local" }),
    });
    expect(r.bodyHtml).not.toContain("https://example.com/x.png");
    expect(r.errors.map((e) => e.message).join("\n")).toMatch(/not local[\s\S]*needs alt text/);
  });
});

describe("guide Markdown renderer: GitHub-compatible anchors", () => {
  it.each([
    ["Install", "install"],
    ["Headings with punctuation: `code`, (brackets) & more!", "headings-with-punctuation-code-brackets--more"],
    ["C++ & C#", "c--c"],
    ["snake_case_name and kebab-case", "snake_case_name-and-kebab-case"],
    ["Über Straße", "über-straße"],
    ["Emoji 🚀 here", "emoji--here"],
    ["What's new in v1.2?", "whats-new-in-v12"],
    ["  Leading and trailing  ", "--leading-and-trailing--"],
  ])("%s -> #%s", (text, slug) => {
    expect(githubSlug(text)).toBe(slug);
  });

  it("numbers duplicate headings like GitHub", () => {
    const s = new Slugger();
    expect(["Steps", "Steps", "Steps", "Steps 1", "Steps"].map((t) => s.slug(t))).toEqual([
      "steps",
      "steps-1",
      "steps-2",
      "steps-1-1",
      "steps-3",
    ]);
  });

  it("uses the heading's text, not its Markdown, for the anchor", () => {
    const r = render("# Page\n\nSummary.\n\n## Use **bold** `code` and [links](#page)\n");
    expect(r.headings[0]!.id).toBe("use-bold-code-and-links");
    expect(r.anchors).toEqual(["page", "use-bold-code-and-links"]);
  });
});

describe("guide Markdown renderer: content contract", () => {
  it("reports every construct outside the contract with its line", () => {
    const md = [
      "# Title", // 1
      "", // 2
      "Summary.", // 3
      "", // 4
      "##### Too deep", // 5
      "", // 6
      "Setext", // 7
      "------", // 8
      "", // 9
      "    indented code", // 10
      "", // 11
      "- [ ] task", // 12
      "", // 13
      "[ref]: https://example.com", // 14
      "", // 15
      "~~gone~~ &copy; [x][ref] [^1]", // 16
      "", // 17
      "> [!NOTE]", // 18
      "> alert", // 19
      "", // 20
      "#No space", // 21
      "", // 22
      "# Second title", // 23
      "", // 24
      "```", // 25
      "never closed", // 26
    ].join("\n");
    const lines = render(md).errors.map((e) => `${e.line}: ${e.message.split(/[;(]/)[0]!.trim()}`);
    expect(lines).toEqual([
      "5: h5 headings are not supported",
      "8: a line of --- or === under text makes a setext heading on GitHub",
      "10: indented code blocks are not supported",
      "12: task list items",
      "14: reference-style link definitions are not supported",
      "16: strikethrough",
      "16: HTML character references",
      "16: reference-style links",
      "16: footnotes are not supported",
      "18: GitHub alert blocks",
      "21: a heading needs a space after the #",
      "23: only the first line may be a `# Title`",
      "25: code fence is never closed",
    ]);
  });

  it("requires a # Title and a summary paragraph, and no skipped heading levels", () => {
    expect(render("Just text.").errors.map((e) => e.message)).toContain("a guide page must start with one `# Title` line");
    expect(render("# T\n\n## Section\n").errors.map((e) => e.message)).toContain(
      "the `# Title` must be followed by a summary paragraph",
    );
    expect(render("# T\n\nSummary.\n\n### Skips h2\n").errors[0]!.message).toMatch(/jumps from h1 to h3/);
  });

  it("renders emphasis like GitHub, including intraword underscores", () => {
    const r = render("# T\n\nSummary.\n\nsnake_case_word, **bold**, __bold__, *em*, _em_, ***both***, 5 * 3 * 2, `*not em*`\n");
    expect(r.errors).toEqual([]);
    expect(r.bodyHtml).toContain(
      "<p>snake_case_word, <strong>bold</strong>, <strong>bold</strong>, <em>em</em>, <em>em</em>, " +
        "<em><strong>both</strong></em>, 5 * 3 * 2, <code>*not em*</code></p>",
    );
  });
});

describe("docs site built from the fixture guide", () => {
  const site = build(FIXTURE);

  it("builds without errors into one directory per page plus assets, images and the 404 page", () => {
    expect(site.errors).toEqual([]);
    expect([...site.files.keys()].sort()).toEqual([
      "assets/docs.css",
      "assets/docs.js",
      "assets/favicon.svg",
      "assets/theme.js",
      "getting-started/index.html",
      "images/flow.png",
      "index.html",
      "not-found/index.html",
      "reference/index.html",
    ]);
    expect(site.pages.map((p) => [p.file, p.url])).toEqual([
      ["README.md", "/docs/"],
      ["01-getting-started.md", "/docs/getting-started/"],
      ["02-reference.md", "/docs/reference/"],
    ]);
    expect(site.files.get("images/flow.png")).toEqual(readFileSync(path.join(FIXTURE, "images", "flow.png")));
  });

  it("rewrites guide links to /docs URLs and other repository links to GitHub", () => {
    const home = page(site, "index.html");
    expect(home).toContain('<a href="/docs/getting-started/">Getting started</a>');
    expect(home).toContain('<a href="/docs/reference/#limits">Reference</a>');
    expect(home).toContain(`<a href="${REPO_URL}/blob/main/clients/README.md" rel="noopener noreferrer">clients readme</a>`);
    expect(home).toContain(`<a href="${REPO_URL}/tree/main/clients/cli" rel="noopener noreferrer">CLI source</a>`);
    const ref = page(site, "reference/index.html");
    expect(ref).toContain('<a href="/docs/getting-started/#install">Getting started</a>');
    expect(ref).toContain('<a href="/docs/">guide home</a>');
    const start = page(site, "getting-started/index.html");
    expect(start).toContain('<a href="#install">the install step</a>');
    expect(start).toContain('<img src="/docs/images/flow.png" alt="The subscribe flow from form to inbox" loading="lazy" />');
  });

  it("gives headings GitHub's anchor ids, duplicates included", () => {
    const start = page(site, "getting-started/index.html");
    expect(start).toContain('<h2 id="steps">');
    expect(start).toContain('<h2 id="steps-1">');
    const ref = page(site, "reference/index.html");
    expect(ref).toContain('<h4 id="headings-with-punctuation-code-brackets--more">');
    expect(ref).toContain('<h1 id="reference">Reference</h1>');
  });

  it("renders tables with alignment classes and escaped pipes", () => {
    const ref = page(site, "reference/index.html");
    expect(ref).toContain(
      '<thead><tr><th scope="col" class="align-left">Setting</th><th scope="col" class="align-right">Default</th>' +
        '<th scope="col" class="align-center">Notes</th></tr></thead>',
    );
    expect(ref).toContain('<td class="align-center">Per day, | escaped pipe</td>');
    expect(ref).toContain('<td class="align-left">Batch size</td><td class="align-right">50</td><td class="align-center"></td>');
    expect(ref).toContain('<div class="table-wrap" tabindex="0" role="region" aria-label="Table">');
  });

  it("renders nested ordered and unordered lists, loose and tight", () => {
    const start = page(site, "getting-started/index.html");
    expect(start).toContain(
      [
        "<ol>",
        "<li><p>Create a project.</p>",
        "<ul>",
        "<li>Pick a <em>slug</em>.</li>",
        "<li>Choose a sender:",
        "<ol>",
        "<li>a verified domain, or</li>",
        "<li>the <code>outbox</code> transport for testing.</li>",
        "</ol></li>",
        "</ul></li>",
        "<li><p>Add a connection.</p>",
        "<p>It can be changed later.</p></li>",
        "<li><p>Send a test email.</p></li>",
        "</ol>",
        "<ul>",
        "<li>A bullet list</li>",
        "<li>with <strong>bold <code>code</code></strong> inside</li>",
        "</ul>",
      ].join("\n"),
    );
  });

  it("renders fenced code blocks with a language label, blockquotes, rules and hard breaks", () => {
    const start = page(site, "getting-started/index.html");
    expect(start).toContain(
      '<div class="code-block"><span class="code-lang">bash</span><pre tabindex="0"><code class="language-bash">npm install\nnpm run dev -- --port 8787\n</code></pre></div>',
    );
    expect(start).toContain("<blockquote>\n<p>Tip: keep the outbox transport until DNS is verified.</p>\n<p>A second paragraph in the quote.</p>\n</blockquote>");
    expect(start).toContain("<hr />");
    expect(start).toContain("explains each step.<br />\nThis line follows a hard break.");
  });

  it("lays out every page with landmarks, a skip link, the page list, contents, pager and source link", () => {
    const start = page(site, "getting-started/index.html");
    expect(start).toContain('<a class="skip-link" href="#main">Skip to content</a>');
    expect(start).toContain('<main id="main" tabindex="-1">');
    expect(start).toContain('<nav aria-label="Guide pages">');
    expect(start).toContain('<a href="/docs/getting-started/" aria-current="page">');
    expect(start.match(/aria-current="page"/g)).toHaveLength(1);
    expect(start).toContain('<nav class="toc" aria-labelledby="toc-label">');
    expect(start).toContain('<li><a href="#install">Install</a></li>');
    expect(start).toContain('<li><a href="#steps-1">Steps</a></li>');
    expect(start).toContain('<a class="pager-link is-prev" href="/docs/" rel="prev">');
    expect(start).toContain('<a class="pager-link is-next" href="/docs/reference/" rel="next">');
    expect(start).toContain(`<a href="${REPO_URL}/blob/main/guide/01-getting-started.md" rel="noopener noreferrer">View this page on GitHub</a>`);
    expect(start).toContain("<title>Getting started · Bydel docs</title>");
    expect(start).toContain('<meta name="description" content="Install Bydel, run the setup page, and send a first email." />');
    expect(start).toContain('<p class="lead">Install Bydel, run the <strong>setup page</strong>, and send a <em>first</em> email.</p>');
    // One h1 per page, then h2 and lower inside the prose.
    expect(start.match(/<h1\b/g)).toHaveLength(1);
    const notFound = page(site, "not-found/index.html");
    expect(notFound).toContain("<title>Page not found · Bydel docs</title>");
    expect(notFound).not.toContain('aria-current="page"');
  });

  it("is CSP-compatible: no inline scripts, inline styles or event handlers; only local assets", () => {
    for (const [file, content] of site.files) {
      if (!file.endsWith(".html")) continue;
      const html = String(content);
      expect(html, file).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/i);
      expect(html, file).not.toMatch(/<style\b|\sstyle=|\son[a-z]+=/i);
      for (const m of html.matchAll(/<(?:script|link|img)\b[^>]*\s(?:src|href)="([^"]+)"/g)) {
        expect(m[1], file).toMatch(/^\/(docs|fonts)\//);
      }
    }
  });

  it("reuses the admin's fonts and colour tokens and its theme script", () => {
    const css = String(site.files.get("assets/docs.css"));
    const adminCss = readFileSync(path.join(ROOT, "public", "admin", "admin.css"), "utf8");
    expect(css).toContain(extractAdminTokens(adminCss));
    expect(css).toContain('@font-face {\n  font-family: "Funnel Display"');
    expect(css).toContain(':root[data-theme="light"]');
    expect(site.files.get("assets/theme.js")).toBe(readFileSync(path.join(ROOT, "public", "admin", "theme.js"), "utf8"));
  });
});

describe("docs site build errors", () => {
  const cases: Array<[string, Record<string, string | null>, RegExp]> = [
    ["a missing README", { "README.md": null }, /guide\/README\.md is missing/],
    ["a badly named page", { "3-bad.md": "# Bad\n\nSummary.\n" }, /guide\/3-bad\.md: guide pages are README\.md or NN-slug\.md/],
    ["a reserved slug", { "05-assets.md": "# Assets\n\nSummary.\n" }, /"assets" is reserved/],
    ["a duplicate number", { "01-other.md": "# Other\n\nSummary.\n" }, /number 01 is also used/],
    ["an unexpected directory", { "drafts/x.md": "# X\n\nY.\n" }, /only guide\/images\/ may be a directory/],
    ["an SVG image", { "images/x.svg": "<svg/>" }, /guide\/images\/x\.svg: images must be/],
    [
      "a link to a missing page",
      { "02-reference.md": "# Reference\n\nSee [nothing](03-nothing.md).\n" },
      /guide\/02-reference\.md:3: link "03-nothing\.md": guide\/03-nothing\.md is not a guide page or image/,
    ],
    [
      "a link to a missing anchor on another page",
      { "02-reference.md": "# Reference\n\nSee [x](01-getting-started.md#nope).\n" },
      /guide\/01-getting-started\.md has no heading with the anchor #nope/,
    ],
    [
      "a link to a missing repository file",
      { "02-reference.md": "# Reference\n\nSee [x](../no-such-file.md).\n" },
      /no-such-file\.md does not exist in the repository/,
    ],
    [
      "a link outside the repository",
      { "02-reference.md": "# Reference\n\nSee [x](../../outside.md).\n" },
      /points outside the repository/,
    ],
    [
      "a missing image",
      { "02-reference.md": "# Reference\n\nSummary.\n\n![Missing](images/missing.png)\n" },
      /guide\/images\/missing\.png does not exist/,
    ],
    [
      "an image outside images/",
      { "02-reference.md": "# Reference\n\nSummary.\n\n![Readme](README.md)\n" },
      /images must live in guide\/images\//,
    ],
  ];
  it.each(cases)("fails on %s", (_name, files, pattern) => {
    const result = build(guideWith(files));
    expect(result.errors.join("\n")).toMatch(pattern);
  });
});

describe("build-docs.mjs CLI and the freshness check", () => {
  const script = path.join(ROOT, "scripts", "build-docs.mjs");
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: ROOT, encoding: "utf8" });

  it("reads the GitHub repository URL from package.json", () => {
    expect(repositoryUrl({ repository: { url: "git+https://github.com/o/r.git" } })).toBe("https://github.com/o/r");
    expect(repositoryUrl({ repository: "https://github.com/o/r" })).toBe("https://github.com/o/r");
    expect(repositoryUrl({ repository: "https://evil.example/o/r" })).toBeNull();
    expect(repositoryUrl({})).toBeNull();
  });

  it("the committed public/docs/ matches guide/ (npm run check)", () => {
    const res = run("--check");
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
  });

  it("writes a build, then --check passes, and fails after any change, extra or missing file", () => {
    const out = path.join(tmpRoot, "out");
    expect(run("--guide", FIXTURE, "--out", out).status).toBe(0);
    expect(run("--guide", FIXTURE, "--out", out, "--check").status).toBe(0);

    writeFileSync(path.join(out, "reference", "index.html"), "stale");
    let res = run("--guide", FIXTURE, "--out", out, "--check");
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/out of date.*changed reference\/index\.html.*npm run build:docs/);

    expect(run("--guide", FIXTURE, "--out", out).status).toBe(0);
    writeFileSync(path.join(out, "extra.html"), "x");
    res = run("--guide", FIXTURE, "--out", out, "--check");
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/extra extra\.html/);

    expect(run("--guide", FIXTURE, "--out", out).status).toBe(0);
    rmSync(path.join(out, "images", "flow.png"));
    res = run("--guide", FIXTURE, "--out", out, "--check");
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/missing images\/flow\.png/);
  });

  it("fails loudly, with file and line, on a guide outside the contract and writes nothing", () => {
    const guide = guideWith({ "02-reference.md": "# Reference\n\nSummary <b>bold</b> and [x](javascript:alert(1)).\n" });
    const out = path.join(tmpRoot, "out-bad");
    const res = run("--guide", guide, "--out", out);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("guide/02-reference.md:3: raw HTML is not supported");
    expect(res.stderr).toContain('guide/02-reference.md:3: link "javascript:alert(1)" is not allowed');
    expect(() => readFileSync(path.join(out, "index.html"))).toThrow();
  });

  it("refuses to replace an output directory that is not a docs build", () => {
    const out = path.join(tmpRoot, "not-docs");
    mkdirSync(out);
    writeFileSync(path.join(out, "keep.txt"), "important");
    const res = run("--guide", FIXTURE, "--out", out);
    expect(res.status).toBe(1);
    expect(readFileSync(path.join(out, "keep.txt"), "utf8")).toBe("important");
  });
});
