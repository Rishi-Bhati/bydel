// Generates the /docs site (public/docs/) from the Markdown user guide in guide/ (design 14.8).
//
// guide/ is the single source: GitHub renders it as it is, and every Bydel deployment serves the same
// pages at /docs. The output is committed and `npm run check` runs this with --check, so public/docs/
// can never drift from guide/, the admin's design tokens or the docs templates in scripts/docs-site/.
//
// The renderer accepts only the guide's Markdown contract (scripts/lib/guide-markdown.mjs) and fails on
// anything else, including links to pages, anchors or repository files that do not exist.
//
// Usage:
//   node scripts/build-docs.mjs            # rewrite public/docs/
//   node scripts/build-docs.mjs --check    # fail if public/docs/ is out of date (npm run check)
//   node scripts/build-docs.mjs --guide <dir> --out <dir>   # build another guide (tests)
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildDocsSite, repositoryUrl } from "./lib/docs-site.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : fallback;
}

const guideDir = arg("--guide", path.join(root, "guide"));
const outDir = arg("--out", path.join(root, "public", "docs"));
const check = process.argv.includes("--check");

const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const repoUrl = repositoryUrl(pkg);
if (!repoUrl) {
  console.error('package.json needs "repository": { "url": "https://github.com/<owner>/<repo>" } for the docs links.');
  process.exit(1);
}

const { files, errors, pages } = buildDocsSite({
  guideDir,
  repoRoot: root,
  repoUrl,
  siteAssetsDir: path.join(root, "scripts", "docs-site"),
  adminDir: path.join(root, "public", "admin"),
});

if (errors.length) {
  console.error(`The guide does not follow the docs content contract (${errors.length} problem${errors.length === 1 ? "" : "s"}):`);
  for (const e of errors) console.error(`  ${e}`);
  console.error("See scripts/lib/guide-markdown.mjs for what guide pages may contain.");
  process.exit(1);
}

function listFiles(dir, prefix = "") {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) out.push(...listFiles(full, rel));
    else out.push(rel);
  }
  return out;
}

const rel = path.relative(root, outDir) || outDir;
if (check) {
  const problems = [];
  const onDisk = new Set(listFiles(outDir));
  for (const [file, content] of files) {
    if (!onDisk.has(file)) {
      problems.push(`missing ${file}`);
      continue;
    }
    const current = readFileSync(path.join(outDir, file));
    const expected = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    if (!current.equals(expected)) problems.push(`changed ${file}`);
  }
  for (const file of onDisk) if (!files.has(file)) problems.push(`extra ${file}`);
  if (problems.length) {
    console.error(`${rel}/ is out of date with guide/ (${problems.slice(0, 10).join(", ")}${problems.length > 10 ? ", ..." : ""}); run \`npm run build:docs\`.`);
    process.exit(1);
  }
  console.log(`${rel}/ is up to date (${pages.length} page${pages.length === 1 ? "" : "s"}).`);
} else {
  // Replace the whole output directory, but never delete a directory that is not a previous docs build.
  const existing = listFiles(outDir);
  if (existing.length && !existing.includes("assets/docs.css")) {
    console.error(`${rel}/ exists and is not a docs build; refusing to replace it.`);
    process.exit(1);
  }
  rmSync(outDir, { recursive: true, force: true });
  for (const [file, content] of files) {
    const target = path.join(outDir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  console.log(`Wrote ${rel}/: ${pages.length} page${pages.length === 1 ? "" : "s"}, ${files.size} files.`);
}
