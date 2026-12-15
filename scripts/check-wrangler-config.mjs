// Checks the per-deployment wrangler.jsonc for the route config this version of Bydel needs:
// assets.run_worker_first must include /admin, /admin/*, /setup and /setup/*, otherwise the
// assets layer answers those paths before the Worker (design 14.3, 17.6).
//
// Run `npm run setup:config` to add a missing key automatically.
import { existsSync, readFileSync } from "node:fs";
import {
  hasRequiredRunWorkerFirst,
  parseJsonc,
  REQUIRED_RUN_WORKER_FIRST,
} from "./lib/wrangler-config.mjs";

const file = "wrangler.jsonc";
if (!existsSync(file)) {
  console.log("No wrangler.jsonc yet; run `npm run setup:config` to create one.");
  process.exit(0);
}

let config;
try {
  config = parseJsonc(readFileSync(file, "utf8"));
} catch (err) {
  console.error(
    `ERROR: could not parse ${file}: ${err instanceof Error ? err.message : String(err)}. ` +
      `Make sure assets.run_worker_first is ${JSON.stringify(REQUIRED_RUN_WORKER_FIRST)}.`,
  );
  process.exit(1);
}

if (hasRequiredRunWorkerFirst(config)) {
  console.log("wrangler.jsonc has assets.run_worker_first for /admin, /setup and /docs.");
} else {
  console.error(
    [
      "",
      "ERROR: wrangler.jsonc is missing assets.run_worker_first.",
      "/admin/* is answered by the static assets layer before the Worker, so those responses get",
      "their security headers only from public/_headers, and /setup depends on the assets",
      "not-found fallback reaching the Worker.",
      `Run \`npm run setup:config\` to add "run_worker_first": ${JSON.stringify(REQUIRED_RUN_WORKER_FIRST)}.`,
      "",
    ].join("\n"),
  );
  process.exit(1);
}
