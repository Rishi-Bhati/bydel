// Creates wrangler.jsonc from wrangler.example.jsonc if it does not exist yet.
// The full installer (install.sh, task H11) will also create the D1 database and fill in its id.
import { copyFileSync, existsSync } from "node:fs";

if (existsSync("wrangler.jsonc")) {
  console.log("wrangler.jsonc already exists; leaving it as it is.");
} else {
  copyFileSync("wrangler.example.jsonc", "wrangler.jsonc");
  console.log("Created wrangler.jsonc from the template. Fill in account_id and database_id before deploying.");
}
