import path from "node:path";
import { readFileSync } from "node:fs";
import { configDefaults, defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, "migrations");
  const migrations = await readD1Migrations(migrationsPath);
  const migration0001 = readFileSync(path.join(migrationsPath, "0001_init.sql"), "utf8");
  const migration0002 = readFileSync(path.join(migrationsPath, "0002_multi_project.sql"), "utf8");

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.example.jsonc" },
        miniflare: {
          bindings: {
            SESSION_SECRET: "test-session-secret-0123456789abcdef",
            MANAGE_SECRET: "test-manage-secret-0123456789abcdef",
            MAIL_MODE: "outbox",
            SITE_ORIGIN: "https://example.com",
            ENVIRONMENT: "test",
            TEST_MIGRATIONS: migrations,
            MIGRATION_0001_SQL: migration0001,
            MIGRATION_0002_SQL: migration0002,
          },
        },
      }),
    ],
    test: {
      include: ["test/**/*.test.ts"],
      // *.node.test.ts need Node APIs (fs, child_process) and run in `npm run test:node`.
      exclude: [...configDefaults.exclude, "test/**/*.node.test.ts"],
      // Cap parallel workers: Vitest otherwise defaults to (cpus - 1) workers, and
      // each workerd/Miniflare worker is memory-heavy. On a busy shared machine that
      // makes heavy tests time out (default 5 s) and can exhaust RAM. 4 keeps the
      // suite fast while bounding memory; raise on a larger / dedicated CI machine with
      // VITEST_MAX_WORKERS. The global testTimeout is deliberately left at the
      // default — heavy tests opt in to 30 s individually instead.
      maxWorkers: Number(process.env.VITEST_MAX_WORKERS) || 4,
    },
  };
});
