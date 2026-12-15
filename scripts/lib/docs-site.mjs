// Builds the static /docs site from the Markdown user guide (design 14.8).
//
//   guide/README.md        -> /docs/              (landing page)
//   guide/NN-slug.md       -> /docs/slug/         (NN orders the sidebar; it is not part of the URL)
//   guide/images/<file>    -> /docs/images/<file>
//   (generated)            -> /docs/not-found/    (the page the Worker answers unknown /docs paths with)
//   (generated)            -> /docs/assets/       (docs.css, docs.js, theme.js, favicon.svg)
//
// buildDocsSite() is pure apart from reading its inputs: it returns every output file and every error, and
// the caller (scripts/build-docs.mjs) writes them or compares them with what is committed.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { escapeHtml, renderGuidePage } from "./guide-markdown.mjs";

const PAGE_FILE = /^(\d{2})-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;
const IMAGE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(png|jpe?g|gif|webp|avif)$/i;
const RESERVED_SLUGS = new Set(["assets", "images", "not-found"]);
const TOKENS_START = "/* --- 1. Fonts";
const TOKENS_END = "/* --- 3. Base";

/** "https://github.com/o/r" from package.json's repository field ("git+https://github.com/o/r.git" etc.). */
export function repositoryUrl(pkg) {
  const raw = typeof pkg?.repository === "string" ? pkg.repository : pkg?.repository?.url;
  if (typeof raw !== "string") return null;
  const m = /^(?:git\+)?(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(raw.trim());
  return m ? m[1] : null;
}

/** The admin's design tokens and @font-face rules (sections 1 and 2 of public/admin/admin.css). */
export function extractAdminTokens(adminCss) {
  const start = adminCss.indexOf(TOKENS_START);
  const end = adminCss.indexOf(TOKENS_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`admin.css no longer has the "${TOKENS_START}" and "${TOKENS_END}" section markers`);
  }
  return adminCss.slice(start, end).trimEnd() + "\n";
}

function listGuide(guideDir, errors) {
  const pages = [];
  const images = [];
  if (!existsSync(guideDir)) {
    errors.push(`${guideDir}: the guide directory does not exist`);
    return { pages, images };
  }
  for (const name of readdirSync(guideDir).sort()) {
    if (name.startsWith(".")) continue;
    const full = path.join(guideDir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (name !== "images") {
        errors.push(`guide/${name}/: only guide/images/ may be a directory`);
        continue;
      }
      for (const img of readdirSync(full).sort()) {
        if (img.startsWith(".")) continue;
        if (!IMAGE_FILE.test(img) || !statSync(path.join(full, img)).isFile()) {
          errors.push(`guide/images/${img}: images must be .png, .jpg, .gif, .webp or .avif files named [A-Za-z0-9._-]`);
          continue;
        }
        images.push(img);
      }
      continue;
    }
    if (name === "README.md") {
      pages.push({ file: name, order: -1, slug: "", url: "/docs/" });
      continue;
    }
    const m = PAGE_FILE.exec(name);
    if (!m) {
      errors.push(`guide/${name}: guide pages are README.md or NN-slug.md (two digits, lowercase slug)`);
      continue;
    }
    if (RESERVED_SLUGS.has(m[2])) {
      errors.push(`guide/${name}: "${m[2]}" is reserved for the docs site itself; choose another slug`);
      continue;
    }
    pages.push({ file: name, order: Number(m[1]), slug: m[2], url: `/docs/${m[2]}/` });
  }
  if (!pages.some((p) => p.file === "README.md")) errors.push("guide/README.md is missing (it is the /docs landing page)");
  pages.sort((a, b) => a.order - b.order || a.file.localeCompare(b.file));
  const seenSlug = new Map();
  const seenOrder = new Map();
  for (const p of pages) {
    if (p.order >= 0 && seenOrder.has(p.order)) {
      errors.push(`guide/${p.file}: number ${String(p.order).padStart(2, "0")} is also used by guide/${seenOrder.get(p.order)}`);
    }
    seenOrder.set(p.order, p.file);
    if (seenSlug.has(p.slug)) errors.push(`guide/${p.file}: slug "${p.slug}" is also used by guide/${seenSlug.get(p.slug)}`);
    seenSlug.set(p.slug, p.file);
  }
  return { pages, images };
}

/**
 * Build the docs site.
 *
 * @param {object} opts
 * @param {string} opts.guideDir    Directory holding README.md, NN-slug.md and images/.
 * @param {string} opts.repoRoot    Repository root; links to files outside guide/ are checked against it.
 * @param {string} opts.repoUrl     https://github.com/<owner>/<repo>
 * @param {string} [opts.branch]    Branch that "view on GitHub" links point at (default "main").
 * @param {string} opts.siteAssetsDir Directory with docs.css and docs.js (scripts/docs-site).
 * @param {string} opts.adminDir    public/admin (admin.css tokens, theme.js and favicon.svg are reused).
 * @param {string} [opts.guidePath] Where the guide lives in the repository (default "guide").
 * @returns {{ files: Map<string, string | Buffer>, errors: string[], pages: object[] }}
 */
export function buildDocsSite(opts) {
  const branch = opts.branch ?? "main";
  const guidePath = opts.guidePath ?? "guide";
  const errors = [];
  const files = new Map();
  const { pages, images } = listGuide(opts.guideDir, errors);
  const byFile = new Map(pages.map((p) => [p.file, p]));
  const imageSet = new Set(images);

  for (const p of pages) p.source = readFileSync(path.join(opts.guideDir, p.file), "utf8");

  const resolvers = (page, anchorsByFile, strict) => ({
    resolveLink(href) {
      if (href.startsWith("/")) return { error: "use a relative link (it must work on GitHub too)" };
      if (/[?\\]/.test(href)) return { error: "query strings and backslashes are not supported in links" };
      const hash = href.indexOf("#");
      const target = hash === -1 ? href : href.slice(0, hash);
      const frag = hash === -1 ? "" : href.slice(hash + 1);
      const repoPath = path.posix.normalize(`${guidePath}/${target}`).replace(/(.)\/$/, "$1");
      if (repoPath === ".." || repoPath.startsWith("../")) return { error: "points outside the repository" };
      const inGuide = repoPath === guidePath || repoPath.startsWith(`${guidePath}/`);
      if (inGuide) {
        const rel = repoPath === guidePath ? "" : repoPath.slice(guidePath.length + 1);
        const file = rel === "" ? "README.md" : rel;
        const linked = byFile.get(file);
        if (linked) {
          if (frag && strict && !(anchorsByFile.get(file) ?? []).includes(frag)) {
            return { error: `guide/${file} has no heading with the anchor #${frag}` };
          }
          return { href: linked.url + (frag ? `#${frag}` : "") };
        }
        if (rel.startsWith("images/") && imageSet.has(rel.slice(7)) && !frag) {
          return { href: `/docs/images/${rel.slice(7)}` };
        }
        return { error: `guide/${rel} is not a guide page or image` };
      }
      // A file elsewhere in the repository: not served by /docs, so link to it on GitHub.
      const full = path.join(opts.repoRoot, repoPath);
      if (!existsSync(full)) return { error: `${repoPath} does not exist in the repository` };
      const kind = statSync(full).isDirectory() ? "tree" : "blob";
      const encoded = repoPath.split("/").map(encodeURIComponent).join("/");
      return { href: `${opts.repoUrl}/${kind}/${branch}/${encoded}${frag ? `#${frag}` : ""}`, external: true };
    },
    resolveImage(src) {
      const repoPath = path.posix.normalize(`${guidePath}/${src}`);
      const prefix = `${guidePath}/images/`;
      if (!repoPath.startsWith(prefix) || repoPath.slice(prefix.length).includes("/")) {
        return { error: "images must live in guide/images/ and be linked as images/<file>" };
      }
      const name = repoPath.slice(prefix.length);
      if (!imageSet.has(name)) return { error: `guide/images/${name} does not exist` };
      return { src: `/docs/images/${name}` };
    },
  });

  // Pass 1: every page's heading anchors, so cross-page #anchor links can be checked in pass 2.
  const anchorsByFile = new Map();
  for (const p of pages) {
    const first = renderGuidePage(p.source, resolvers(p, anchorsByFile, false));
    anchorsByFile.set(p.file, first.anchors);
  }
  // Pass 2: the real render.
  for (const p of pages) {
    const out = renderGuidePage(p.source, resolvers(p, anchorsByFile, true));
    for (const e of out.errors) errors.push(`${guidePath}/${p.file}:${e.line}: ${e.message}`);
    Object.assign(p, {
      title: out.title,
      titleHtml: out.titleHtml,
      titleId: out.titleId,
      summary: out.summary,
      bodyHtml: out.bodyHtml,
      headings: out.headings,
    });
  }

  // Assets.
  const adminCss = readFileSync(path.join(opts.adminDir, "admin.css"), "utf8");
  let tokens = "";
  try {
    tokens = extractAdminTokens(adminCss);
  } catch (e) {
    errors.push(e.message);
  }
  const docsCss = readFileSync(path.join(opts.siteAssetsDir, "docs.css"), "utf8");
  files.set(
    "assets/docs.css",
    "/* Generated by scripts/build-docs.mjs: the admin's fonts and tokens (public/admin/admin.css),\n" +
      " * then scripts/docs-site/docs.css. Do not edit by hand. */\n\n" +
      tokens +
      "\n" +
      docsCss,
  );
  files.set("assets/docs.js", readFileSync(path.join(opts.siteAssetsDir, "docs.js"), "utf8"));
  files.set("assets/theme.js", readFileSync(path.join(opts.adminDir, "theme.js"), "utf8"));
  files.set("assets/favicon.svg", readFileSync(path.join(opts.adminDir, "favicon.svg"), "utf8"));
  for (const img of images) files.set(`images/${img}`, readFileSync(path.join(opts.guideDir, "images", img)));

  // Pages.
  const site = { pages, repoUrl: opts.repoUrl, branch, guidePath };
  pages.forEach((p, k) => {
    const html = renderLayout(site, {
      page: p,
      prev: pages[k - 1] ?? null,
      next: pages[k + 1] ?? null,
    });
    files.set(p.slug ? `${p.slug}/index.html` : "index.html", html);
  });
  files.set(
    "not-found/index.html",
    renderLayout(site, {
      page: {
        file: null,
        url: null,
        title: "Page not found",
        titleHtml: "Page not found",
        titleId: "page-not-found",
        summary: "There is no guide page at this address.",
        bodyHtml:
          '<p class="lead">There is no guide page at this address. It may have moved when the guide was reorganised.</p>\n' +
          '<p><a href="/docs/">Go to the start of the guide</a>, or pick a page from the list.</p>',
        headings: [],
      },
      prev: null,
      next: null,
    }),
  );

  return { files, errors, pages };
}

// --- Layout ----------------------------------------------------------------------------------------

const BLIP =
  '<svg class="wordmark-blip" viewBox="0 0 30 14" aria-hidden="true" focusable="false">' +
  '<path d="M1 8h7l2.2-5.5 3.6 10 2.6-7 1.6 2.5h4.5" /><circle cx="25.5" cy="8" r="1.9" /></svg>';

function pageNumber(p) {
  return p.order >= 0 ? String(p.order).padStart(2, "0") : "";
}

function renderLayout(site, { page, prev, next }) {
  const e = escapeHtml;
  const isNotFound = page.file === null;
  const docTitle = `${page.title || "Untitled"} · Bydel docs`;
  const nav = site.pages
    .map((p) => {
      const current = p === page ? ' aria-current="page"' : "";
      const num = pageNumber(p);
      return (
        `<li><a href="${e(p.url)}"${current}>` +
        `<span class="nav-num" aria-hidden="true">${num || "&#8226;"}</span>` +
        `<span class="nav-label">${e(p.title || p.file)}</span></a></li>`
      );
    })
    .join("\n");

  const tocItems = page.headings.filter((h) => h.level === 2);
  const toc =
    tocItems.length >= 2
      ? `<nav class="toc" aria-labelledby="toc-label">\n<p class="toc-label" id="toc-label">On this page</p>\n<ol>\n` +
        tocItems.map((h) => `<li><a href="#${e(h.id)}">${e(h.text)}</a></li>`).join("\n") +
        `\n</ol>\n</nav>`
      : "";

  const pager =
    prev || next
      ? `<nav class="pager" aria-label="Previous and next page">\n` +
        (prev
          ? `<a class="pager-link is-prev" href="${e(prev.url)}" rel="prev"><span class="pager-dir">Previous</span><span class="pager-title">${e(prev.title)}</span></a>\n`
          : '<span class="pager-gap"></span>\n') +
        (next
          ? `<a class="pager-link is-next" href="${e(next.url)}" rel="next"><span class="pager-dir">Next</span><span class="pager-title">${e(next.title)}</span></a>\n`
          : "") +
        `</nav>`
      : "";

  const sourceUrl = page.file ? `${site.repoUrl}/blob/${site.branch}/${site.guidePath}/${page.file}` : null;
  const eyebrow = isNotFound ? "404" : page.order >= 0 ? `Guide · ${pageNumber(page)}` : "Guide";
  const current = isNotFound ? "Pages" : page.title;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<meta name="referrer" content="no-referrer" />
<meta name="color-scheme" content="dark light" />
<meta name="description" content="${e(page.summary)}" />
<title>${e(docTitle)}</title>
<link rel="icon" type="image/svg+xml" href="/docs/assets/favicon.svg" />
<link rel="preload" href="/fonts/schibsted-grotesk.woff2" as="font" type="font/woff2" crossorigin />
<link rel="preload" href="/fonts/funnel-display.woff2" as="font" type="font/woff2" crossorigin />
<script src="/docs/assets/theme.js"></script>
<link rel="stylesheet" href="/docs/assets/docs.css" />
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
<header class="site-header">
<a class="wordmark" href="/docs/" aria-label="Bydel docs, start of the guide"><span>bydel</span>${BLIP}<span class="wordmark-sub">docs</span></a>
<nav class="site-links" aria-label="Project">
<a href="${e(site.repoUrl)}" rel="noopener noreferrer">GitHub</a>
</nav>
</header>
<div class="shell">
<details class="sidebar" id="docs-nav" open>
<summary><span class="sidebar-caption">Guide</span><span class="sidebar-current">${e(current)}</span></summary>
<nav aria-label="Guide pages">
<ol class="nav-list">
${nav}
</ol>
</nav>
</details>
<script src="/docs/assets/docs.js"></script>
<main id="main" tabindex="-1">
<header class="page-head">
<p class="eyebrow">${e(eyebrow)}</p>
<h1 id="${e(page.titleId)}">${page.titleHtml}</h1>
</header>
${toc}
<div class="prose">
${page.bodyHtml}
</div>
${pager}
${sourceUrl ? `<p class="page-source"><a href="${e(sourceUrl)}" rel="noopener noreferrer">View this page on GitHub</a></p>` : ""}
</main>
</div>
<footer class="site-footer">
<p>Bydel is open source under the AGPL-3.0. This guide is <a href="${e(`${site.repoUrl}/tree/${site.branch}/${site.guidePath}`)}" rel="noopener noreferrer">${e(site.guidePath)}/ in the repository</a>, so it reads the same on GitHub.</p>
</footer>
</body>
</html>
`;
}
