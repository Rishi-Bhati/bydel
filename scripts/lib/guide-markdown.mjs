// A strict Markdown renderer for the user guide (guide/*.md -> /docs, design 14.8).
//
// It supports exactly the subset the guide's content contract allows, renders it the way GitHub does,
// and reports everything else as an error so `npm run build:docs` fails loudly instead of publishing a
// page that reads differently on GitHub and on /docs:
//
//   blocks:  one `# Title` (first line), `##`-`####` headings, paragraphs, fenced code blocks (``` or ~~~,
//            optional language tag), nested ordered and unordered lists, GitHub pipe tables, blockquotes,
//            horizontal rules
//   inline:  **bold**, *italic* / _italic_, `code`, [links](target), ![images](images/x.png), <https://autolinks>,
//            bare https:// URLs, backslash escapes, hard line breaks (two trailing spaces or a backslash)
//
// Safety does not depend on the error list: the output is safe even for input that produced errors.
// Raw HTML is always escaped, and an href is only ever http(s), mailto, a #fragment or a URL returned
// by the caller's resolveLink. Anything else is rendered as plain text.
//
// No dependencies, so the generator runs with plain `node` and the output is reproducible.

/** Escape text for HTML element content and double-quoted attribute values. */
export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * GitHub's heading anchor algorithm (github-slugger): lowercase, drop everything that is not a letter,
 * mark, number, connector punctuation (`_`), hyphen or space, then turn spaces into hyphens.
 */
export function githubSlug(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
    .replace(/ /g, "-");
}

/** Assigns unique ids the way GitHub does: the second "Setup" heading becomes "setup-1", and so on. */
export class Slugger {
  constructor() {
    this.seen = new Map();
  }
  slug(text) {
    const base = githubSlug(text);
    let candidate = base;
    let n = this.seen.get(base) ?? 0;
    if (this.seen.has(base)) {
      do {
        n += 1;
        candidate = `${base}-${n}`;
      } while (this.seen.has(candidate));
      this.seen.set(base, n);
    }
    if (!this.seen.has(candidate)) this.seen.set(candidate, 0);
    return candidate;
  }
}

const ASCII_PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const RE_FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const RE_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RE_HEADING_NO_SPACE = /^ {0,3}#{1,6}[^#\s]/;
const RE_HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const RE_SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const RE_QUOTE = /^ {0,3}>/;
const RE_ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+|$)(.*)$/;
const RE_TABLE_DELIM = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const RE_REF_DEF = /^ {0,3}\[[^\]]+\]:/;
const RE_HTML_BLOCK = /^ {0,3}<(?:\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$)|!--|![A-Za-z]|\?)/;
const RAW_HTML_ERROR = "raw HTML is not supported (it is escaped on /docs but rendered by GitHub); use `code` or plain text";
const RE_ALERT = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i;

function isBlank(line) {
  return /^[ \t]*$/.test(line);
}

function indentOf(line) {
  let n = 0;
  for (const ch of line) {
    if (ch === " ") n += 1;
    else if (ch === "\t") n += 4 - (n % 4);
    else break;
  }
  return n;
}

/** Remove up to `n` columns of leading indentation (tabs count to the next multiple of 4). */
function stripIndent(line, n) {
  let col = 0;
  let i = 0;
  while (i < line.length && col < n) {
    if (line[i] === " ") col += 1;
    else if (line[i] === "\t") col += 4 - (col % 4);
    else break;
    i += 1;
  }
  return " ".repeat(Math.max(0, col - n)) + line.slice(i);
}

/** Split a table row into raw cell strings on unescaped pipes; `\|` becomes `|` (GFM). */
function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") {
      cur += "|";
      i += 1;
    } else if (s[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += s[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

/**
 * Render one guide page.
 *
 * @param {string} source  Markdown text.
 * @param {object} [options]
 * @param {(href: string, ctx: {line: number}) => {href: string, external?: boolean} | {error: string}} [options.resolveLink]
 *   Maps a relative link target (anything that is not http(s), mailto or a #fragment) to a URL, or reports
 *   it as an error. Without it every relative link is an error.
 * @param {(src: string, ctx: {line: number}) => {src: string} | {error: string}} [options.resolveImage]
 *   Maps an image path to a URL, or reports it as an error. Without it every image is an error.
 * @param {(id: string) => boolean} [options.hasLocalAnchor] Checked after rendering for `#fragment` links.
 * @returns {{ title: string, titleHtml: string, summary: string, bodyHtml: string,
 *   headings: {level: number, id: string, text: string, html: string}[], anchors: string[],
 *   localLinks: {id: string, line: number}[], errors: {line: number, message: string}[] }}
 */
export function renderGuidePage(source, options = {}) {
  const errors = [];
  const lines = String(source).replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
  const ctx = {
    errors,
    error(line, message) {
      if (!errors.some((e) => e.line === line && e.message === message)) errors.push({ line, message });
    },
    resolveLink: options.resolveLink,
    resolveImage: options.resolveImage,
    slugger: new Slugger(),
    headings: [],
    localLinks: [],
    lastHeadingLevel: 1,
  };

  // The page must open with exactly one `# Title`, then a summary paragraph.
  let start = 0;
  while (start < lines.length && isBlank(lines[start])) start += 1;
  let title = "";
  let titleHtml = "";
  let titleId = "";
  const h1 = start < lines.length ? RE_HEADING.exec(lines[start]) : null;
  if (!h1 || h1[1].length !== 1 || !(h1[2] ?? "").trim()) {
    ctx.error(start + 1, "a guide page must start with one `# Title` line");
  } else {
    const parsed = renderInline(h1[2].trim(), ctx, start + 1);
    title = parsed.text;
    titleHtml = parsed.html;
    titleId = ctx.slugger.slug(parsed.text);
    start += 1;
  }

  const blocks = parseBlocks(lines.slice(start), start + 1, ctx, { topLevel: true });
  const nodes = blocks.nodes;
  const firstContent = nodes[0];
  let summary = "";
  if (!firstContent || firstContent.type !== "p") {
    ctx.error(start + 1, "the `# Title` must be followed by a summary paragraph");
  } else {
    firstContent.lead = true;
    summary = firstContent.text.replace(/\s+/g, " ").trim();
  }

  const bodyHtml = nodes.map((n) => renderNode(n, false)).join("\n");
  const anchors = [titleId, ...ctx.headings.map((h) => h.id)].filter(Boolean);
  for (const link of ctx.localLinks) {
    const ok = options.hasLocalAnchor ? options.hasLocalAnchor(link.id) : anchors.includes(link.id);
    if (!ok) ctx.error(link.line, `link to #${link.id}: no heading on this page has that anchor`);
  }
  errors.sort((a, b) => a.line - b.line);
  return {
    title,
    titleHtml,
    titleId,
    summary,
    bodyHtml,
    headings: ctx.headings,
    anchors,
    localLinks: ctx.localLinks,
    errors,
  };
}

// --- Block parsing ---------------------------------------------------------------------------------

/** Does this line start a block that interrupts a paragraph? */
function interruptsParagraph(line) {
  if (RE_FENCE.test(line) || RE_QUOTE.test(line) || RE_HR.test(line)) return true;
  if (RE_HEADING.test(line)) return true;
  if (RE_HTML_BLOCK.test(line)) return true;
  const item = RE_ITEM.exec(line);
  if (item && item[4].trim() !== "") {
    // GFM: an ordered list interrupts a paragraph only when it starts at 1.
    if (/^\d/.test(item[2])) return /^1[.)]$/.test(item[2]);
    return true;
  }
  return false;
}

function isTableStart(lines, i) {
  if (i + 1 >= lines.length) return false;
  const head = lines[i];
  const delim = lines[i + 1];
  if (!head.includes("|") || !RE_TABLE_DELIM.test(delim) || !delim.includes("-")) return false;
  if (indentOf(head) > 3) return false;
  return splitRow(head).length === splitRow(delim).length;
}

/**
 * Parse a run of lines into block nodes. `firstLine` is the 1-based source line of lines[0] (for errors).
 * Returns the nodes and whether any two consecutive blocks were separated by a blank line (for loose lists).
 */
function parseBlocks(lines, firstLine, ctx, { topLevel = false } = {}) {
  const nodes = [];
  let i = 0;
  let blankBetween = false;
  let sawBlank = false;
  const lineNo = (k) => firstLine + k;
  const push = (node) => {
    if (sawBlank && nodes.length > 0) blankBetween = true;
    sawBlank = false;
    nodes.push(node);
  };

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      sawBlank = true;
      i += 1;
      continue;
    }

    // Fenced code block.
    const fence = RE_FENCE.exec(line);
    if (fence && !(fence[2][0] === "`" && fence[3].includes("`"))) {
      const indent = fence[1].length;
      const marker = fence[2];
      const info = fence[3].trim();
      if (info && !/^[A-Za-z0-9_+.#-]+$/.test(info)) {
        ctx.error(lineNo(i), `code fence info must be a single language tag, got "${info}"`);
      }
      const body = [];
      let j = i + 1;
      let closed = false;
      while (j < lines.length) {
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[j]);
        if (close && close[1][0] === marker[0] && close[1].length >= marker.length) {
          closed = true;
          break;
        }
        body.push(stripIndent(lines[j], indent));
        j += 1;
      }
      if (!closed) ctx.error(lineNo(i), "code fence is never closed");
      push({ type: "code", lang: /^[A-Za-z0-9_+.#-]+$/.test(info) ? info : "", text: body.join("\n") });
      i = closed ? j + 1 : j;
      continue;
    }

    if (indentOf(line) >= 4) {
      ctx.error(lineNo(i), "indented code blocks are not supported; use a fenced code block with a language tag");
      // Render it as a code block anyway, so the output stays readable.
      const body = [];
      let j = i;
      while (j < lines.length && (isBlank(lines[j]) || indentOf(lines[j]) >= 4)) {
        body.push(stripIndent(lines[j], 4));
        j += 1;
      }
      while (body.length && isBlank(body[body.length - 1])) body.pop();
      push({ type: "code", lang: "", text: body.join("\n") });
      i = j;
      continue;
    }

    // Heading.
    const heading = RE_HEADING.exec(line);
    if (heading) {
      const level = heading[1].length;
      const raw = (heading[2] ?? "").trim();
      if (level === 1) ctx.error(lineNo(i), "only the first line may be a `# Title`; use `##` for sections");
      else if (level > 4) ctx.error(lineNo(i), `h${level} headings are not supported; use ## to ####`);
      if (!raw) ctx.error(lineNo(i), "empty heading");
      if (topLevel && level > ctx.lastHeadingLevel + 1 && level <= 4) {
        ctx.error(lineNo(i), `heading level jumps from h${ctx.lastHeadingLevel} to h${level}; do not skip levels`);
      }
      if (!topLevel) ctx.error(lineNo(i), "headings inside lists or blockquotes are not supported");
      const shown = Math.min(Math.max(level, 2), 4);
      if (topLevel) ctx.lastHeadingLevel = shown;
      const parsed = renderInline(raw, ctx, lineNo(i));
      const id = ctx.slugger.slug(parsed.text);
      const node = { type: "heading", level: shown, id, html: parsed.html, text: parsed.text };
      ctx.headings.push({ level: shown, id, text: parsed.text, html: parsed.html });
      push(node);
      i += 1;
      continue;
    }
    if (RE_HEADING_NO_SPACE.test(line)) {
      ctx.error(lineNo(i), "a heading needs a space after the #");
    }

    // Horizontal rule.
    if (RE_HR.test(line)) {
      push({ type: "hr" });
      i += 1;
      continue;
    }

    // Blockquote (with lazy paragraph continuation, as on GitHub).
    if (RE_QUOTE.test(line)) {
      const inner = [];
      const start = i;
      while (i < lines.length && !isBlank(lines[i])) {
        if (RE_QUOTE.test(lines[i])) {
          inner.push(lines[i].replace(/^ {0,3}> ?/, ""));
        } else if (interruptsParagraph(lines[i])) {
          break;
        } else {
          inner.push(lines[i]);
        }
        i += 1;
      }
      // A blank line followed by more `>` lines continues the quote.
      while (i + 1 < lines.length && isBlank(lines[i]) && RE_QUOTE.test(lines[i + 1])) {
        inner.push("");
        i += 1;
        while (i < lines.length && RE_QUOTE.test(lines[i])) {
          inner.push(lines[i].replace(/^ {0,3}> ?/, ""));
          i += 1;
        }
      }
      if (inner[0] !== undefined && RE_ALERT.test(inner[0].trim())) {
        ctx.error(lineNo(start), "GitHub alert blocks (> [!NOTE]) are not supported; use a plain blockquote");
      }
      const parsed = parseBlocks(inner, lineNo(start), ctx);
      push({ type: "quote", children: parsed.nodes });
      continue;
    }

    // List.
    const item = RE_ITEM.exec(line);
    if (item) {
      const list = parseList(lines, i, firstLine, ctx);
      push(list.node);
      i = list.next;
      continue;
    }

    // Table.
    if (isTableStart(lines, i)) {
      const header = splitRow(lines[i]);
      const aligns = splitRow(lines[i + 1]).map((d) => {
        const left = d.startsWith(":");
        const right = d.endsWith(":");
        return left && right ? "center" : right ? "right" : left ? "left" : "";
      });
      const start = i;
      i += 2;
      const rows = [];
      while (i < lines.length && !isBlank(lines[i]) && !interruptsParagraph(lines[i])) {
        rows.push({ cells: splitRow(lines[i]), line: lineNo(i) });
        i += 1;
      }
      push({
        type: "table",
        aligns,
        header: header.map((c) => renderInline(c, ctx, lineNo(start)).html),
        rows: rows.map((r) =>
          header.map((_, k) => (r.cells[k] === undefined ? "" : renderInline(r.cells[k], ctx, r.line).html)),
        ),
      });
      continue;
    }

    if (RE_REF_DEF.test(line)) {
      ctx.error(lineNo(i), "reference-style link definitions are not supported; use inline [text](target) links");
    }
    if (RE_HTML_BLOCK.test(line)) {
      ctx.error(lineNo(i), RAW_HTML_ERROR);
    }

    // Paragraph.
    const start = i;
    const para = [line];
    i += 1;
    while (i < lines.length && !isBlank(lines[i])) {
      if (RE_SETEXT.test(lines[i])) {
        ctx.error(
          lineNo(i),
          "a line of --- or === under text makes a setext heading on GitHub; use ## headings, " +
            "or put a blank line before a horizontal rule",
        );
        i += 1;
        break;
      }
      if (interruptsParagraph(lines[i]) || isTableStart(lines, i)) break;
      para.push(lines[i]);
      i += 1;
    }
    const parsed = renderInline(para.map((l) => l.replace(/^[ \t]+/, "")).join("\n"), ctx, lineNo(start));
    push({ type: "p", html: parsed.html, text: parsed.text });
  }
  return { nodes, blankBetween };
}

function parseList(lines, i, firstLine, ctx) {
  const first = RE_ITEM.exec(lines[i]);
  const ordered = /^\d/.test(first[2]);
  const delim = ordered ? first[2].slice(-1) : first[2];
  const startNum = ordered ? Number.parseInt(first[2], 10) : 1;
  const items = [];
  let loose = false;
  let blankBeforeItem = false;

  while (i < lines.length) {
    const m = RE_ITEM.exec(lines[i]);
    const sameList = m && /^\d/.test(m[2]) === ordered && (ordered ? m[2].slice(-1) : m[2]) === delim;
    if (!sameList) {
      // Give the blank line back so the caller sees the gap between this list and what follows.
      if (blankBeforeItem) i -= 1;
      break;
    }
    if (blankBeforeItem) loose = true;

    const markerIndent = m[1].length;
    const spaces = m[3].length;
    const contentIndent = markerIndent + m[2].length + (spaces === 0 || spaces > 4 ? 1 : spaces);
    const itemLines = [m[3].length > 4 ? m[3].slice(1) + m[4] : m[4]];
    const itemStart = i;
    i += 1;
    let lastBlank = m[4].trim() === "";
    let inFence = RE_FENCE.test(m[4]) ? RE_FENCE.exec(m[4])[2] : null;
    while (i < lines.length) {
      const l = lines[i];
      if (isBlank(l)) {
        itemLines.push("");
        lastBlank = true;
        i += 1;
        continue;
      }
      if (indentOf(l) >= contentIndent) {
        const stripped = stripIndent(l, contentIndent);
        const f = /^ {0,3}(`{3,}|~{3,})/.exec(stripped);
        if (f) {
          if (!inFence) inFence = f[1];
          else if (f[1][0] === inFence[0] && f[1].length >= inFence.length) inFence = null;
        }
        itemLines.push(stripped);
        lastBlank = false;
        i += 1;
        continue;
      }
      // Lazy continuation of a paragraph inside the item.
      if (!lastBlank && !inFence && !interruptsParagraph(l) && !RE_ITEM.test(l)) {
        itemLines.push(l.replace(/^[ \t]+/, ""));
        i += 1;
        continue;
      }
      break;
    }
    // Trailing blank lines belong between items, not inside the last one.
    let trailing = 0;
    while (itemLines.length > 1 && isBlank(itemLines[itemLines.length - 1])) {
      itemLines.pop();
      trailing += 1;
    }
    blankBeforeItem = trailing > 0;

    if (/^\[[ xX]\]([ \t]|$)/.test(itemLines[0])) {
      ctx.error(firstLine + itemStart, "task list items (- [ ]) are not supported");
    }
    const parsed = parseBlocks(itemLines, firstLine + itemStart, ctx);
    if (parsed.blankBetween) loose = true;
    items.push(parsed.nodes);
  }
  if (i >= lines.length && blankBeforeItem) i = lines.length;
  return { node: { type: ordered ? "ol" : "ul", start: startNum, loose, items }, next: i };
}

// --- Block rendering -------------------------------------------------------------------------------

function renderNode(node, tight) {
  switch (node.type) {
    case "p":
      if (tight) return node.html;
      return node.lead ? `<p class="lead">${node.html}</p>` : `<p>${node.html}</p>`;
    case "heading":
      return (
        `<h${node.level} id="${escapeHtml(node.id)}">` +
        `<a class="heading-anchor" href="#${escapeHtml(node.id)}" aria-hidden="true" tabindex="-1">#</a>` +
        `${node.html}</h${node.level}>`
      );
    case "hr":
      return "<hr />";
    case "code": {
      const lang = node.lang ? escapeHtml(node.lang) : "";
      const label = lang ? `<span class="code-lang">${lang}</span>` : "";
      const cls = lang ? ` class="language-${lang}"` : "";
      return (
        `<div class="code-block">${label}` +
        `<pre tabindex="0"><code${cls}>${escapeHtml(node.text)}${node.text ? "\n" : ""}</code></pre></div>`
      );
    }
    case "quote":
      return `<blockquote>\n${node.children.map((c) => renderNode(c, false)).join("\n")}\n</blockquote>`;
    case "ul":
    case "ol": {
      const tag = node.type;
      const start = tag === "ol" && node.start !== 1 ? ` start="${node.start}"` : "";
      const items = node.items
        .map((children) => {
          const inner = children.map((c) => renderNode(c, !node.loose)).join(node.loose ? "\n" : "\n");
          return `<li>${inner}</li>`;
        })
        .join("\n");
      return `<${tag}${start}>\n${items}\n</${tag}>`;
    }
    case "table": {
      const cls = (k) => (node.aligns[k] ? ` class="align-${node.aligns[k]}"` : "");
      const head = node.header.map((h, k) => `<th scope="col"${cls(k)}>${h}</th>`).join("");
      const body = node.rows
        .map((row) => `<tr>${row.map((c, k) => `<td${cls(k)}>${c}</td>`).join("")}</tr>`)
        .join("\n");
      return (
        `<div class="table-wrap" tabindex="0" role="region" aria-label="Table">` +
        `<table>\n<thead><tr>${head}</tr></thead>\n<tbody>\n${body}\n</tbody>\n</table></div>`
      );
    }
    default:
      throw new Error(`unknown node ${node.type}`);
  }
}

// --- Inline parsing --------------------------------------------------------------------------------

function isSafeExternal(href) {
  return /^https?:\/\/[^\s/?#]+/i.test(href) || /^mailto:[^\s]+$/i.test(href);
}

/** Make an external URL safe to put in an attribute: encode the characters that must never appear raw. */
function encodeUrl(href) {
  return href.replace(/[\s"'<>`]/g, (c) => encodeURIComponent(c));
}

/** Find the index of the `]` that closes the `[` at `open`, honouring escapes, code spans and nesting. */
function findCloseBracket(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "`") {
      const run = /^`+/.exec(s.slice(i))[0];
      const close = s.indexOf(run, i + run.length);
      if (close !== -1) i = close + run.length - 1;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Parse `(destination)` after a link label; returns {dest, end} or null. Titles are not supported. */
function parseDestination(s, at, ctx, line) {
  if (s[at] !== "(") return null;
  let depth = 0;
  let i = at;
  for (; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) break;
    }
    if (ch === "\n") return null;
  }
  if (i >= s.length) return null;
  let dest = s.slice(at + 1, i).trim();
  if (dest.startsWith("<") && dest.endsWith(">")) dest = dest.slice(1, -1);
  if (/\s/.test(dest)) {
    ctx.error(line, `link target "${dest}" contains spaces or a title; titles are not supported`);
  }
  return { dest: dest.replace(/\\([!-/:-@[-`{-~])/g, "$1"), end: i + 1 };
}

/** Is the delimiter run at [i, i+len) left- or right-flanking (CommonMark, simplified)? */
function flanking(s, i, len) {
  const before = i === 0 ? " " : s[i - 1];
  const after = i + len >= s.length ? " " : s[i + len];
  const ws = (c) => /\s/u.test(c);
  const punct = (c) => /[\p{P}\p{S}]/u.test(c);
  const left = !ws(after) && (!punct(after) || ws(before) || punct(before));
  const right = !ws(before) && (!punct(before) || ws(after) || punct(after));
  return { left, right, before, after };
}

function canOpen(s, i, len, ch) {
  const f = flanking(s, i, len);
  if (ch === "_") return f.left && (!f.right || /[\p{P}\p{S}]/u.test(f.before));
  return f.left;
}

function canClose(s, i, len, ch) {
  const f = flanking(s, i, len);
  if (ch === "_") return f.right && (!f.left || /[\p{P}\p{S}]/u.test(f.after));
  return f.right;
}

/** Find a closing delimiter run of exactly `len` of `ch` after `from`, skipping code spans and escapes. */
function findCloser(s, from, ch, len) {
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") {
      i += 1;
      continue;
    }
    if (c === "`") {
      const run = /^`+/.exec(s.slice(i))[0];
      const close = s.indexOf(run, i + run.length);
      if (close !== -1) i = close + run.length - 1;
      else i += run.length - 1;
      continue;
    }
    if (c === "[") {
      const close = findCloseBracket(s, i);
      if (close !== -1 && s[close + 1] === "(") {
        // Do not let emphasis close inside a link's target.
        const end = s.indexOf(")", close);
        if (end !== -1) {
          const label = s.slice(i + 1, close);
          const inLabel = findCloser(label, 0, ch, len);
          if (inLabel !== -1) return i + 1 + inLabel;
          i = end;
          continue;
        }
      }
    }
    if (c === ch) {
      let run = 0;
      while (s[i + run] === ch) run += 1;
      if (run >= len && canClose(s, i, run, ch)) {
        // Use the last `len` characters of a longer run (so ***x*** closes as em(strong)).
        return i + run - len;
      }
      i += run - 1;
    }
  }
  return -1;
}

/**
 * Render inline Markdown. Returns `{ html, text }`, where text is the plain text (used for heading slugs,
 * titles and summaries).
 */
export function renderInline(s, ctx, line, inLink = false) {
  let html = "";
  let text = "";
  let i = 0;
  let plain = "";
  const flush = () => {
    if (plain) {
      html += escapeHtml(plain);
      text += plain;
      plain = "";
    }
  };
  const emit = (part) => {
    flush();
    html += part.html;
    text += part.text;
  };

  while (i < s.length) {
    const ch = s[i];

    // Backslash escapes and hard line breaks.
    if (ch === "\\") {
      const next = s[i + 1];
      if (next === "\n") {
        emit({ html: "<br />\n", text: "\n" });
        i += 2;
        continue;
      }
      if (next !== undefined && ASCII_PUNCT.test(next)) {
        plain += next;
        i += 2;
        continue;
      }
      plain += ch;
      i += 1;
      continue;
    }
    if (ch === "\n") {
      if (/ {2,}$/.test(plain)) {
        plain = plain.replace(/ +$/, "");
        emit({ html: "<br />\n", text: "\n" });
      } else {
        plain = plain.replace(/ +$/, "");
        plain += "\n";
      }
      i += 1;
      continue;
    }

    // Code span.
    if (ch === "`") {
      const run = /^`+/.exec(s.slice(i))[0];
      let close = -1;
      for (let k = i + run.length; k < s.length; ) {
        const at = s.indexOf(run, k);
        if (at === -1) break;
        if (s[at + run.length] !== "`" && s[at - 1] !== "`") {
          close = at;
          break;
        }
        k = at + 1;
        while (s[k] === "`") k += 1;
      }
      if (close === -1) {
        plain += run;
        i += run.length;
        continue;
      }
      let code = s.slice(i + run.length, close).replace(/\n/g, " ");
      if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
      emit({ html: `<code>${escapeHtml(code)}</code>`, text: code });
      i = close + run.length;
      continue;
    }

    // Image or link.
    if (ch === "!" && s[i + 1] === "[") {
      const close = findCloseBracket(s, i + 1);
      const dest = close !== -1 ? parseDestination(s, close + 1, ctx, line) : null;
      if (dest) {
        const alt = renderInline(s.slice(i + 2, close), ctx, line).text.replace(/\s+/g, " ").trim();
        if (!alt) ctx.error(line, `image "${dest.dest}" needs alt text: ![what it shows](${dest.dest})`);
        const resolved = ctx.resolveImage
          ? ctx.resolveImage(dest.dest, { line })
          : { error: "images are not available here" };
        if ("error" in resolved) {
          ctx.error(line, `image "${dest.dest}": ${resolved.error}`);
          emit({ html: escapeHtml(alt), text: alt });
        } else {
          emit({
            html: `<img src="${escapeHtml(resolved.src)}" alt="${escapeHtml(alt)}" loading="lazy" />`,
            text: alt,
          });
        }
        i = dest.end;
        continue;
      }
    }
    if (ch === "[") {
      if (s[i + 1] === "^") ctx.error(line, "footnotes are not supported");
      const close = findCloseBracket(s, i);
      const dest = close !== -1 ? parseDestination(s, close + 1, ctx, line) : null;
      if (dest) {
        const label = renderInline(s.slice(i + 1, close), ctx, line, true);
        emit(renderLink(dest.dest, label, ctx, line));
        i = dest.end;
        continue;
      }
      if (close !== -1 && s[close + 1] === "[") {
        ctx.error(line, "reference-style links ([text][ref]) are not supported; use [text](target)");
      }
      plain += ch;
      i += 1;
      continue;
    }

    // Autolinks and raw HTML.
    if (ch === "<") {
      const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(s.slice(i));
      if (auto && !inLink) {
        emit(renderLink(auto[1], { html: escapeHtml(auto[1]), text: auto[1] }, ctx, line));
        i += auto[0].length;
        continue;
      }
      const mail = /^<([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)>/.exec(s.slice(i));
      if (mail && !inLink) {
        emit(renderLink(`mailto:${mail[1]}`, { html: escapeHtml(mail[1]), text: mail[1] }, ctx, line));
        i += mail[0].length;
        continue;
      }
      if (/^<(?:\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$)|!--|![A-Za-z]|\?)/.test(s.slice(i))) {
        ctx.error(line, RAW_HTML_ERROR);
      }
      plain += ch;
      i += 1;
      continue;
    }

    // Character references (GitHub decodes them; we do not).
    if (ch === "&" && /^&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/.test(s.slice(i))) {
      ctx.error(line, "HTML character references (&amp;, &#169;) are not supported; type the character itself");
    }

    // Strikethrough is a GitHub extension we do not render.
    if (ch === "~" && s[i + 1] === "~") {
      ctx.error(line, "strikethrough (~~text~~) is not supported");
    }

    // Bare URL autolinks (GitHub extension).
    if (!inLink && (ch === "h" || ch === "H") && /^https?:\/\//i.test(s.slice(i)) && (i === 0 || /[\s(*_]/.test(s[i - 1]))) {
      let url = /^https?:\/\/[^\s<]+/i.exec(s.slice(i))[0];
      // Trailing punctuation is not part of the URL; an unmatched closing paren is not either.
      for (;;) {
        if (/[?!.,:*_~'";]$/.test(url)) url = url.slice(0, -1);
        else if (url.endsWith(")") && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) {
          url = url.slice(0, -1);
        } else break;
      }
      emit(renderLink(url, { html: escapeHtml(url), text: url }, ctx, line));
      i += url.length;
      continue;
    }

    // Emphasis and strong emphasis.
    if (ch === "*" || ch === "_") {
      let run = 0;
      while (s[i + run] === ch) run += 1;
      if (canOpen(s, i, run, ch)) {
        const tryLen = run >= 3 ? [3, 2, 1] : run === 2 ? [2, 1] : [1];
        let done = false;
        for (const len of tryLen) {
          const start = i + run - len;
          const close = findCloser(s, start + len, ch, len);
          if (close === -1 || close === start + len) continue;
          const inner = renderInline(s.slice(start + len, close), ctx, line, inLink);
          plain += ch.repeat(run - len);
          let part;
          if (len === 3) part = { html: `<em><strong>${inner.html}</strong></em>`, text: inner.text };
          else if (len === 2) part = { html: `<strong>${inner.html}</strong>`, text: inner.text };
          else part = { html: `<em>${inner.html}</em>`, text: inner.text };
          emit(part);
          i = close + len;
          done = true;
          break;
        }
        if (done) continue;
      }
      plain += ch.repeat(run);
      i += run;
      continue;
    }

    plain += ch;
    i += 1;
  }
  flush();
  return { html, text };
}

/** Render a link to `href` with an already-rendered label. Unsafe or unknown targets become plain text. */
function renderLink(href, label, ctx, line) {
  const asText = { html: label.html, text: label.text };
  if (href.startsWith("#")) {
    const id = href.slice(1);
    if (!id || !/^[\p{L}\p{M}\p{N}\p{Pc}-]+$/u.test(id)) {
      ctx.error(line, `link "${href}" is not a valid heading anchor`);
      return asText;
    }
    ctx.localLinks.push({ id, line });
    return { html: `<a href="#${escapeHtml(id)}">${label.html}</a>`, text: label.text };
  }
  if (/^https?:/i.test(href) || /^mailto:/i.test(href)) {
    if (!isSafeExternal(href)) {
      ctx.error(line, `link "${href}" is not a valid URL`);
      return asText;
    }
    return {
      html: `<a href="${escapeHtml(encodeUrl(href))}" rel="noopener noreferrer">${label.html}</a>`,
      text: label.text,
    };
  }
  // Any other scheme (javascript:, data:, vbscript:, file:, ...) or protocol-relative URL is refused.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(href) || href.startsWith("//") || /[\u0000-\u001f]/.test(href)) {
    ctx.error(line, `link "${href}" is not allowed: only http(s), mailto, #anchors and relative links`);
    return asText;
  }
  const resolved = ctx.resolveLink ? ctx.resolveLink(href, { line }) : { error: "relative links are not available here" };
  if ("error" in resolved) {
    ctx.error(line, `link "${href}": ${resolved.error}`);
    return asText;
  }
  const rel = resolved.external ? ' rel="noopener noreferrer"' : "";
  return { html: `<a href="${escapeHtml(encodeUrl(resolved.href))}"${rel}>${label.html}</a>`, text: label.text };
}
