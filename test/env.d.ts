import type { D1Migration } from "@cloudflare/vitest-plugin";
import type { Env } from "../src/env";

declare module "cloudflare:test" {
  interface ProvidedEnv extends Env {
    TEST_MIGRATIONS: D1Migration[];
    MIGRATION_0001_SQL: string;
    MIGRATION_0002_SQL: string;
  }
}
