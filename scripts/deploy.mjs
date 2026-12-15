// `npm run deploy`: apply D1 migrations, then deploy the Worker (migrations first, so new code never runs
// against an old schema). Also the deploy command of the Deploy to Cloudflare button (Workers Builds).
//
// On the very first deploy from the committed wrangler.toml the D1 database may not exist yet (it has a
// name but no id, and Wrangler creates it on deploy). Then this deploys first, which provisions the
// database, and applies the migrations right after.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const local = path.join("node_modules", ".bin", process.platform === "win32" ? "wrangler.cmd" : "wrangler");
const wrangler = existsSync(local) ? local : "wrangler";

function run(args, { capture = false } = {}) {
  const res = spawnSync(wrangler, args, {
    stdio: capture ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"],
    encoding: "utf8",
  });
  if (capture) {
    process.stdout.write(res.stdout ?? "");
    process.stderr.write(res.stderr ?? "");
  }
  return { ok: res.status === 0, output: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

const migrateArgs = ["d1", "migrations", "apply", "DB", "--remote"];
const first = run(migrateArgs, { capture: true });
if (first.ok) {
  if (!run(["deploy"]).ok) process.exit(1);
  process.exit(0);
}

if (!/couldn't find|not found|does not exist/i.test(first.output)) {
  console.error("[bydel] Applying D1 migrations failed; not deploying.");
  process.exit(1);
}

console.log("[bydel] The D1 database does not exist yet: deploying first (Wrangler creates it), then migrating.");
if (!run(["deploy"]).ok) process.exit(1);
if (!run(migrateArgs).ok) {
  console.error("[bydel] Deployed, but applying D1 migrations failed. Run `npm run migrate:remote` now.");
  process.exit(1);
}
