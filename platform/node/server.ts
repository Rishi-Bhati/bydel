// CLI entrypoint for running Bydel natively on Node.js + SQLite (design 14.6).
//
//   node dist-node/server.mjs                  start the server
//   node dist-node/server.mjs setup-code       print the first-run setup code (if no admin password is set)
//   node dist-node/server.mjs reset-password   forget the admin password and print a fresh setup code
//
// With Docker: `docker exec <container> node dist-node/server.mjs setup-code`.
//
// Environment variables:
//   HOST               Bind address (default: 0.0.0.0)
//   PORT               HTTP listen port (default: 8787)
//   BYDEL_DB_PATH      Path to SQLite database file (default: /data/bydel.sqlite)
//   BYDEL_MIGRATIONS_DIR  Path to SQL migrations directory (default: ./migrations)
//   BYDEL_PUBLIC_DIR   Path to static assets directory (default: ./public)
//   BYDEL_SECRETS_FILE Where generated secrets are kept (default: bydel-secrets.json next to the database)
//   TRUST_PROXY        "true" or "1" when behind a reverse proxy setting X-Forwarded-*
//   SESSION_SECRET     Signs admin session cookies (32+ random bytes). Generated on first start if unset.
//   MANAGE_SECRET      Signs subscriber manage/unsubscribe links. Generated on first start if unset.
//   SECRETS_KEY        32-byte key encrypting delivery secrets at rest. Generated on first start if unset.
//   SITE_ORIGIN        Public origin used in links inside emails and pages
//   BYDEL_ALLOW_PRIVATE_HOSTS  Optional comma-separated hostnames allowed to resolve to
//                      private/loopback addresses (e.g. a LAN SMTP relay or a Docker
//                      service such as "unsent"); off by default. The Worker runtime never
//                      needs it; Cloudflare service bindings (UNSENT_URL) stay trusted.
//   UNSENT_URL         Optional: trusted internal Unsent URL (e.g. http://unsent:8787)
//                      attached as the `UNSENT` binding (mirrors Cloudflare Service Bindings).

import path from "node:path";
import { startNodeServer } from "./http";
import { applyMigrations, openSqliteDatabase } from "./d1";
import { resolveNodeSecrets } from "./secrets";
import { adminPasswordState } from "../../src/auth";
import { clearAdminPassword } from "../../src/data/admin-auth";
import { deriveSetupCode } from "../../src/setup-code";
import type { Env } from "../../src/env";

function setupBanner(code: string, origin: string): string {
  const rule = "=".repeat(72);
  const base = origin.replace(/\/+$/, "");
  return [
    "",
    rule,
    "  Bydel first-run setup",
    `  Setup code: ${code}`,
    `  Open ${base}/setup, sign in with this code and choose your admin password.`,
    "  The code stops working once a password is set.",
    `  Docs: ${base}/docs`,
    rule,
    "",
  ].join("\n");
}

async function adminCommand(command: "setup-code" | "reset-password"): Promise<void> {
  const dbPath = process.env.BYDEL_DB_PATH ?? "/data/bydel.sqlite";
  const migrationsDir = path.resolve(process.env.BYDEL_MIGRATIONS_DIR ?? "migrations");
  const db = openSqliteDatabase(dbPath);
  try {
    applyMigrations(db, migrationsDir);
    const secrets = resolveNodeSecrets(process.env, dbPath);
    const env = { DB: db, SESSION_SECRET: secrets.env.SESSION_SECRET ?? "" } as unknown as Env;
    if (command === "reset-password") {
      await clearAdminPassword(env);
      console.log("The admin password was removed. Sign in at /setup with the new setup code below.");
    }
    const state = await adminPasswordState(env);
    if (!state.isDefault) {
      console.log(
        "This instance already has an admin password, so it has no setup code. Sign in with the password, " +
          "or run `reset-password` to start over.",
      );
      return;
    }
    console.log(`Setup code: ${await deriveSetupCode(env.SESSION_SECRET, state.generation)}`);
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === "setup-code" || command === "reset-password") {
    await adminCommand(command);
    return;
  }
  if (command && command !== "serve") {
    throw new Error(`Unknown command "${command}". Use serve, setup-code or reset-password.`);
  }

  const running = await startNodeServer();
  console.log(
    `Bydel (Node) listening on http://${running.host}:${running.port} ` +
      `(migrations applied: ${running.migrations.applied.length}, ` +
      `skipped: ${running.migrations.skipped.length})`,
  );
  if (running.secrets.generated.length > 0) {
    console.log(
      `Generated ${running.secrets.generated.join(", ")} and saved them to ${running.secrets.file} (mode 0600). ` +
        "Keep this file with your backups: without it, sessions end and saved delivery credentials cannot be read.",
    );
  }
  if (running.setupCode) {
    const displayHost = running.host === "0.0.0.0" || running.host === "::" ? "127.0.0.1" : running.host;
    const origin = process.env.SITE_ORIGIN?.trim() || `http://${displayHost}:${running.port}`;
    console.log(setupBanner(running.setupCode, origin));
  }

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down...`);
    running
      .close()
      .then(() => process.exit(0))
      .catch((err) => {
        console.error("Shutdown error:", err);
        process.exit(1);
      });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("Failed to start Bydel:", err instanceof Error ? err.message : err);
  process.exit(1);
});
