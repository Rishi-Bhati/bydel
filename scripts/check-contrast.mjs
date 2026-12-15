// WCAG 2.2 contrast check for the design tokens (docs/design/20-visual-design.md, 20.5).
//
// Reads the colour tokens from public/admin/admin.css (dark base, light override) and from the public page
// CSS in src/pages.ts, resolves var() and color-mix(), and checks every pair the UI uses:
//   text  >= 4.5:1  (body text, labels, status words, links)
//   large >= 3:1    (figures 24px and up)
//   ui    >= 3:1    (input borders, focus ring, chart marks: WCAG 1.4.11)
// Run: node scripts/check-contrast.mjs   (exits 1 on any failure)
import { readFileSync } from "node:fs";

function block(css, selector) {
  const i = css.indexOf(selector);
  if (i < 0) throw new Error(`selector not found: ${selector}`);
  const start = css.indexOf("{", i) + 1;
  let depth = 1, j = start;
  while (depth && j < css.length) { if (css[j] === "{") depth++; else if (css[j] === "}") depth--; j++; }
  const out = {};
  for (const m of css.slice(start, j - 1).matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

function hex(v) {
  const h = v.replace("#", "");
  const f = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  return [0, 2, 4].map((k) => parseInt(f.slice(k, k + 2), 16));
}

function resolve(tokens, value, depth = 0) {
  if (depth > 10) throw new Error(`var loop at ${value}`);
  value = value.trim();
  const v = value.match(/^var\(--([\w-]+)\)$/);
  if (v) return resolve(tokens, tokens[v[1]], depth + 1);
  const mix = value.match(/^color-mix\(in srgb,\s*(.+?)\s+(\d+)%,\s*(.+)\)$/);
  if (mix) {
    const a = resolve(tokens, mix[1], depth + 1), b = resolve(tokens, mix[3], depth + 1), p = Number(mix[2]) / 100;
    return a.map((c, k) => Math.round(c * p + b[k] * (1 - p)));
  }
  if (value.startsWith("#")) return hex(value);
  throw new Error(`cannot resolve ${value}`);
}

const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
const MIN = { text: 4.5, large: 3, ui: 3 };

const adminCss = readFileSync("public/admin/admin.css", "utf8");
const dark = block(adminCss, ":root {");
const light = { ...dark, ...block(adminCss, ':root[data-theme="light"] {') };

const pagesSrc = readFileSync("src/pages.ts", "utf8");
const pagesLight = block(pagesSrc, ":root {");
const pagesDark = { ...pagesLight, ...block(pagesSrc, "@media (prefers-color-scheme: dark) {\n  :root {") };

const surfaces = ["bg", "bg-2", "surface", "raised"];
const textTokens = ["ink", "ink-2", "muted", "signal", "ok", "wait", "fail", "beta", "info", "type-topic", "type-important", "type-transactional", "type-system"];

function adminPairs() {
  const pairs = [];
  for (const s of surfaces) for (const t of textTokens) pairs.push([t, s, "text"]);
  pairs.push(["on-ink", "ink", "text"], ["on-signal", "signal", "text"]);
  // Input placeholders sit on the input surface (and bg-2 when the input is disabled).
  pairs.push(["placeholder", "surface", "text"], ["placeholder", "bg-2", "text"]);
  for (const s of ["bg", "surface"]) pairs.push(["control", s, "ui"], ["focus", s, "ui"], ["viz-bar", s, "ui"], ["ok", s, "ui"], ["wait", s, "ui"], ["beta", s, "ui"]);
  pairs.push(["signal", "bg-2", "ui"], ["fail", "surface", "ui"]);
  return pairs;
}

const problems = [];
const rows = [];
function check(theme, tokens, pairs, extra = {}) {
  const all = { ...tokens, ...extra };
  for (const [fg, bg, kind] of pairs) {
    const r = ratio(resolve(all, `var(--${fg})`), resolve(all, `var(--${bg})`));
    rows.push(`${theme.padEnd(14)} ${fg.padEnd(20)} on ${bg.padEnd(16)} ${r.toFixed(2).padStart(6)}  (${kind} >= ${MIN[kind]})`);
    if (r < MIN[kind]) problems.push(rows[rows.length - 1]);
  }
}

check("admin dark", dark, adminPairs());
check("admin light", light, adminPairs());

// Category badges: type colour text on its own 9% tint over each surface.
for (const [theme, tokens] of [["admin dark", dark], ["admin light", light]]) {
  for (const t of ["topic", "important", "transactional", "system"]) {
    for (const s of ["bg", "surface"]) {
      const tint = `color-mix(in srgb, var(--type-${t}) 9%, var(--${s}))`;
      check(theme, tokens, [[`type-${t}`, `tint-${t}-${s}`, "text"]], { [`tint-${t}-${s}`]: tint });
    }
  }
}

const pagePairs = [
  ...["ink", "ink-2", "muted", "signal", "ok", "fail"].map((t) => [t, "surface", "text"]),
  ...["ink", "ink-2", "muted"].map((t) => [t, "bg", "text"]),
  ["on-ink", "ink", "text"],
  ["control", "surface", "ui"],
  ["signal", "surface", "ui"],
];
check("pages light", pagesLight, pagePairs);
check("pages dark", pagesDark, pagePairs);

// Email shell (src/template.ts): fixed light colours, read from its C table.
const tpl = readFileSync("src/template.ts", "utf8");
const C = Object.fromEntries([...tpl.slice(tpl.indexOf("const C = {")).split("};")[0].matchAll(/(\w+):\s*"(#[0-9a-f]{6})"/gi)].map((m) => [m[1], m[2]]));
check("email", C, [["ink", "card", "text"], ["text", "card", "text"], ["muted", "card", "text"], ["signal", "card", "text"], ["card", "ink", "text"]]);

console.log(rows.join("\n"));
if (problems.length) {
  console.error(`\nContrast failed (${problems.length}):\n${problems.join("\n")}`);
  process.exit(1);
}
console.log(`\nContrast passed: ${rows.length} pairs.`);
