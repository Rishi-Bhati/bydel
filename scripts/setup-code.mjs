// Print the first-run setup code of a Cloudflare deployment (design 14.3, 17.6).
//
//   npm run setup-code                 local dev instance (.dev.vars, local D1)
//   npm run setup-code -- --remote     deployed instance (.env, remote D1)
//   node scripts/setup-code.mjs --generation 0     offline, without asking D1
//
// SESSION_SECRET comes from the environment, else from .dev.vars (local) or .env (remote). The code only
// exists while no admin password is set. Node/Docker: `node dist-node/server.mjs setup-code` instead.
import path from "node:path";
import { deriveSetupCode, queryPasswordState, readDotenv } from "./lib/setup-code.mjs";

const args = process.argv.slice(2);
const remote = args.includes("--remote");
const genIdx = args.indexOf("--generation");
const offlineGen = genIdx >= 0 ? Number.parseInt(args[genIdx + 1] ?? "", 10) : null;
const envFileIdx = args.indexOf("--env-file");
const envFile = envFileIdx >= 0 ? args[envFileIdx + 1] : remote ? ".env" : ".dev.vars";
const quiet = args.includes("--quiet");

const secret = process.env.SESSION_SECRET?.trim() || readDotenv(envFile).SESSION_SECRET?.trim();
if (!secret) {
  console.error(
    [
      `No SESSION_SECRET in the environment or in ${envFile}, so the setup code cannot be worked out here.`,
      "Either run this with SESSION_SECRET=... set, or open /setup on your instance: it prints the code to the",
      "Worker log (Cloudflare dashboard > Workers & Pages > your Worker > Logs, or `npx wrangler tail`).",
    ].join("\n"),
  );
  process.exit(1);
}

let generation = 0;
if (offlineGen !== null) {
  if (!Number.isFinite(offlineGen) || offlineGen < 0) {
    console.error("--generation needs a whole number (0 for a new instance).");
    process.exit(2);
  }
  generation = offlineGen;
} else {
  const wrangler = path.join("node_modules", ".bin", process.platform === "win32" ? "wrangler.cmd" : "wrangler");
  const persistTo = path.join(process.env.BYDEL_DATA_DIR || ".bydel-data", "wrangler");
  const state = queryPasswordState(remote ? "remote" : "local", { wrangler, persistTo });
  if (!state) {
    console.error(
      "Could not read the instance state from D1 (is the database migrated?). Assuming a new instance (generation 0).",
    );
  } else if (state.claimed) {
    console.log(
      "This instance already has an admin password, so there is no setup code. Sign in with the password, or run " +
        `npm run reset-password:${remote ? "remote" : "local"} to start over.`,
    );
    process.exit(0);
  } else {
    generation = state.generation;
  }
}

const code = deriveSetupCode(secret, generation);
console.log(quiet ? code : `Setup code: ${code}`);
