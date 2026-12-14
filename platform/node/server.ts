// CLI entrypoint for running Bydel natively on Node.js + SQLite (design 14.6).
//
// Environment variables:
//   HOST               Bind address (default: 0.0.0.0)
//   PORT               HTTP listen port (default: 8787)
//   BYDEL_DB_PATH      Path to SQLite database file (default: /data/bydel.sqlite)
//   BYDEL_MIGRATIONS_DIR  Path to SQL migrations directory (default: ./migrations)
//   BYDEL_PUBLIC_DIR   Path to static assets directory (default: ./public)
//   TRUST_PROXY        "true" or "1" when behind a reverse proxy setting X-Forwarded-*
//   SESSION_SECRET     Required: signs admin session cookies (32+ random bytes)
//   MANAGE_SECRET      Required: signs subscriber manage/unsubscribe links
//   SECRETS_KEY        Recommended: 32-byte key encrypting delivery secrets at rest
//   SITE_ORIGIN        Public origin used in links inside emails and pages
//   BYDEL_ALLOW_PRIVATE_HOSTS  Optional comma-separated hostnames allowed to resolve to
//                      private/loopback addresses (e.g. a LAN SMTP relay or a Docker
//                      service such as "unsent"); off by default. The Worker runtime never
//                      needs it; Cloudflare service bindings (UNSENT_URL) stay trusted.
//   UNSENT_URL         Optional: trusted internal Unsent URL (e.g. http://unsent:8787)
//                      attached as the `UNSENT` binding (mirrors Cloudflare Service Bindings).

import { startNodeServer } from "./http";

async function main(): Promise<void> {
  const running = await startNodeServer();
  console.log(
    `Bydel (Node) listening on http://${running.host}:${running.port} ` +
      `(migrations applied: ${running.migrations.applied.length}, ` +
      `skipped: ${running.migrations.skipped.length})`,
  );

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
