// Creates wrangler.jsonc from wrangler.example.jsonc if it does not exist yet, and makes sure
// an existing wrangler.jsonc has everything this version of Bydel needs.
//
// Currently managed key: assets.run_worker_first = ["/admin", "/admin/*", "/setup", "/setup/*", "/docs", "/docs/*"].
// Without it the assets layer answers /admin/*, /setup/* and /docs/* before the Worker, so /setup
// is a 404 and security headers rely on public/_headers alone (design 14.3, 14.8, 17.6).
// Run `npm run setup:config` after upgrading an existing deployment.
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { ensureRunWorkerFirst, REQUIRED_RUN_WORKER_FIRST } from "./lib/wrangler-config.mjs";

const file = "wrangler.jsonc";
// `--deploy` (npm run deploy, and the Deploy to Cloudflare button): never create wrangler.jsonc. Without one,
// Wrangler uses the committed wrangler.toml, whose D1 id the Deploy button fills in for its own copy.
const deployMode = process.argv.includes("--deploy");

function warnAdded() {
  console.warn(
    [
      "",
      "IMPORTANT: wrangler.jsonc was missing assets.run_worker_first.",
      "The static assets layer answers /admin/* before the Worker, so those responses get their",
      "security headers only from public/_headers, and /setup is reached only through the assets",
      "not-found fallback. It has been added now:",
      `  "run_worker_first": ${JSON.stringify(REQUIRED_RUN_WORKER_FIRST)}`,
      "Existing deployments: commit/deploy the updated wrangler.jsonc (see docs/design/14-self-hosting.md).",
      "",
    ].join("\n"),
  );
}

if (!existsSync(file) && deployMode) {
  if (!existsSync("wrangler.toml")) {
    console.error("No wrangler.jsonc or wrangler.toml. Run ./install.sh (or npm run setup:config) first.");
    process.exit(1);
  }
  console.log("No wrangler.jsonc: deploying with the committed wrangler.toml.");
} else if (!existsSync(file)) {
  copyFileSync("wrangler.example.jsonc", file);
  console.log(
    "Created wrangler.jsonc (gitignored) from wrangler.example.jsonc for local development. " +
      "To deploy your own instance, run ./install.sh: it fills in the database id.",
  );
} else {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    console.error(`Could not read ${file}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  try {
    const result = ensureRunWorkerFirst(text);
    if (result.changed) {
      writeFileSync(file, result.text, "utf8");
      warnAdded();
      console.log("Updated wrangler.jsonc with assets.run_worker_first.");
    } else {
      console.log("wrangler.jsonc already has assets.run_worker_first; leaving it as it is.");
    }
  } catch (err) {
    console.error(
      [
        "",
        `ERROR: ${err instanceof Error ? err.message : String(err)}`,
        "Add this inside the \"assets\" object of wrangler.jsonc before deploying:",
        `  "run_worker_first": ${JSON.stringify(REQUIRED_RUN_WORKER_FIRST)}`,
        "",
      ].join("\n"),
    );
    process.exit(1);
  }
}
