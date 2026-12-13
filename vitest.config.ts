import path from "node:path";
import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";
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
    },
  };
});
