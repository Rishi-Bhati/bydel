// Repo rules that keep Herald safe to publish and its projects apart.
//
// 1. Only src/data/ may use the D1 binding (env.DB). Everything else goes through the scoped data layer.
// 2. No operator data in the repo: no Cloudflare account ids, real D1 database ids, concrete workers.dev
//    hosts or local machine paths.
// 3. No names from the operator's deny list. The list is never committed: it comes from the gitignored file
//    .operator-denylist and/or the OPERATOR_DENYLIST environment variable (one term per line or comma
//    separated). Forks without a list skip this rule.
//
// Temporary exceptions live in scripts/rules-allowlist.json, each tied to the task that removes it.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const allow = JSON.parse(readFileSync("scripts/rules-allowlist.json", "utf8"));
const envDbAllowed = new Set(Object.keys(allow.envDbOutsideDataLayer ?? {}));

const listed = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
  encoding: "utf8",
})
  .split("\0")
  .filter(Boolean)
  .filter((f) => existsSync(f));

const binary = /\.(woff2?|ttf|otf|png|jpe?g|gif|ico|webp|pdf|zip)$/i;
const textFiles = listed.filter((f) => !binary.test(f));

const SELF = "scripts/check-repo-rules.mjs";
const problems = [];
const report = (file, line, rule, text) =>
  problems.push(`${file}:${line}  [${rule}]  ${text.trim().slice(0, 140)}`);

const operatorPatterns = [
  { rule: "account-id", re: /account_id"?\s*[:=]\s*"[0-9a-f]{32}"/i },
  {
    rule: "database-id",
    re: /database_id"?\s*[:=]\s*"(?!00000000-0000-0000-0000-000000000000)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/i,
  },
  { rule: "workers-dev-host", re: /\b[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\b/i },
  { rule: "local-path", re: /(\/home\/[a-z_][a-z0-9_-]*\/|\/run\/media\/|\/Users\/[A-Za-z][^/\s]*\/|[A-Z]:\\Users\\)/ },
];

function denyTerms() {
  const raw = [
    existsSync(".operator-denylist") ? readFileSync(".operator-denylist", "utf8") : "",
    process.env.OPERATOR_DENYLIST ?? "",
  ].join("\n");
  return [...new Set(raw.split(/[\n,]/).map((t) => t.trim().toLowerCase()).filter((t) => t && !t.startsWith("#")))];
}
const deny = denyTerms();
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const denyRe = deny.length ? new RegExp(`(${deny.map(escape).join("|")})`, "i") : null;

for (const file of textFiles) {
  if (file === SELF) continue;
  const lines = readFileSync(file, "utf8").split("\n");
  lines.forEach((text, i) => {
    const line = i + 1;
    if (file.startsWith("src/") && !file.startsWith("src/data/") && /\benv\.DB\b/.test(text) && !envDbAllowed.has(file)) {
      report(file, line, "env-db-outside-data-layer", text);
    }
    for (const { rule, re } of operatorPatterns) {
      if (re.test(text)) report(file, line, rule, text);
    }
    if (denyRe && denyRe.test(text)) report(file, line, "operator-denylist", "(matched a deny-list term)");
  });
}

// Allowlist entries must still be needed, so the list shrinks as tasks land.
for (const file of envDbAllowed) {
  if (!existsSync(file) || !/\benv\.DB\b/.test(readFileSync(file, "utf8"))) {
    problems.push(`scripts/rules-allowlist.json  [stale-allowlist]  ${file} no longer uses env.DB; remove it from the list`);
  }
}

if (problems.length) {
  console.error(`Repo rules failed (${problems.length}):\n` + problems.join("\n"));
  process.exit(1);
}
console.log(
  `Repo rules passed: ${textFiles.length} files checked` +
    (deny.length ? `, ${deny.length} deny-list terms` : ", no deny list (skipped that rule)") +
    ".",
);
