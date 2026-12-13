/**
 * Mutation check for the H13 clash test suite.
 *
 * For representative scoped queries in `src/data/scope.ts`, replaces the `project_id = ?`
 * filter with an always-true predicate consuming the same bind parameter (`(? IS NOT NULL)`),
 * runs `test/clash.test.ts`, asserts the suite fails on isolation assertions, and restores
 * `src/data/scope.ts` from a temporary backup.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, chmodSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const SCOPE_FILE = path.resolve("src/data/scope.ts");

const MUTATIONS = [
  {
    name: "subscriberByEmail (read)",
    find: `"SELECT * FROM subscribers WHERE project_id = ? AND email = ?"`,
    replace: `"SELECT * FROM subscribers WHERE (? IS NOT NULL) AND email = ?"`,
  },
  {
    name: "listSubscribers / buildSubscriberWhere (list + count)",
    find: `const where: string[] = ["s.project_id = ?"];`,
    replace: `const where: string[] = ["(? IS NOT NULL)"];`,
  },
  {
    name: "unsubscribeSubscriber (update)",
    find: `"UPDATE subscribers SET status = 'unsubscribed', unsubscribed_at = ?, updated_at = ? WHERE project_id = ? AND id = ?"`,
    replace: `"UPDATE subscribers SET status = 'unsubscribed', unsubscribed_at = ?, updated_at = ? WHERE (? IS NOT NULL) AND id = ?"`,
  },
  {
    name: "deleteSubscriber (delete)",
    find: `db.prepare("DELETE FROM subscribers WHERE project_id = ? AND id = ?").bind(projectId, id)`,
    replace: `db.prepare("DELETE FROM subscribers WHERE (? IS NOT NULL) AND id = ?").bind(projectId, id)`,
  },
  {
    name: "getCampaign (campaign read)",
    find: "getCampaign(id: string): Promise<CampaignRow | null> {\n      return one<CampaignRow>(\n        `SELECT ${CAMPAIGN_SELECT} FROM campaigns WHERE project_id = ? AND id = ?`,",
    replace: "getCampaign(id: string): Promise<CampaignRow | null> {\n      return one<CampaignRow>(\n        `SELECT ${CAMPAIGN_SELECT} FROM campaigns WHERE (? IS NOT NULL) AND id = ?`,",
  },
  {
    name: "estimateAudience (count)",
    find: "async estimateAudience(audience: CampaignRow[\"audience\"], platform: string | null): Promise<number> {\n      const where = [\"s.project_id = ?\", \"s.status = 'subscribed'\"];",
    replace: "async estimateAudience(audience: CampaignRow[\"audience\"], platform: string | null): Promise<number> {\n      const where = [\"(? IS NOT NULL)\", \"s.status = 'subscribed'\"];",
  },
  {
    name: "clearOutbox (outbox delete)",
    find: `await run("DELETE FROM mail_outbox WHERE project_id = ?", projectId);`,
    replace: `await run("DELETE FROM mail_outbox WHERE (? IS NOT NULL)", projectId);`,
  },
  {
    name: "listSenders (sender list)",
    find: `return all<SenderRow>("SELECT * FROM senders WHERE project_id = ? ORDER BY id ASC", projectId);`,
    replace: `return all<SenderRow>("SELECT * FROM senders WHERE (? IS NOT NULL) ORDER BY id ASC", projectId);`,
  },
];

function runClashSuite() {
  const res = spawnSync("npx", ["vitest", "run", "test/clash.test.ts"], {
    encoding: "utf8",
    stdio: "pipe",
  });
  return {
    status: res.status ?? 1,
    output: `${res.stdout ?? ""}\n${res.stderr ?? ""}`,
  };
}

const original = readFileSync(SCOPE_FILE, "utf8");
const originalMode = statSync(SCOPE_FILE).mode;
const tempDir = mkdtempSync(path.join(os.tmpdir(), "bydel-clash-mut-"));
const backupFile = path.join(tempDir, "scope.ts.bak");
copyFileSync(SCOPE_FILE, backupFile);

function restore() {
  try {
    writeFileSync(SCOPE_FILE, readFileSync(backupFile, "utf8"), "utf8");
    chmodSync(SCOPE_FILE, originalMode);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    restore();
    process.exit(130);
  });
}

let allCaught = true;
try {
  // Verify every mutation target exists uniquely before mutating.
  for (const m of MUTATIONS) {
    const count = original.split(m.find).length - 1;
    if (count !== 1) {
      throw new Error(`Mutation target "${m.name}" matched ${count} times (expected 1)`);
    }
  }

  for (const m of MUTATIONS) {
    const mutated = original.replace(m.find, m.replace);
    writeFileSync(SCOPE_FILE, mutated, "utf8");
    const result = runClashSuite();
    if (result.status === 0) {
      console.error(`FAIL  [survived]  ${m.name}`);
      allCaught = false;
    } else if (!result.output.includes("AssertionError")) {
      console.error(`FAIL  [non-assertion failure]  ${m.name}\n${result.output.slice(-600)}`);
      allCaught = false;
    } else {
      const failedMatch = /(\d+) failed/.exec(result.output);
      const count = failedMatch ? `${failedMatch[1]} failed` : "failed";
      console.log(`PASS  [caught: ${count}]  ${m.name}`);
    }
  }
} finally {
  restore();
}

// Verify git status for src/data/scope.ts is clean.
const diff = execFileSync("git", ["status", "--porcelain", "--", "src/data/scope.ts"], { encoding: "utf8" }).trim();
if (diff) {
  console.error(`ERROR: src/data/scope.ts was not restored cleanly: ${diff}`);
  process.exit(1);
}

if (!allCaught) {
  console.error("One or more scoping mutations survived the clash suite.");
  process.exit(1);
}
console.log(`All ${MUTATIONS.length} scoping mutations were caught by test/clash.test.ts.`);
