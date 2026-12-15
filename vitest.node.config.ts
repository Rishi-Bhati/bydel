import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["platform/node/**/*.test.ts", "test/**/*.node.test.ts"],
    // Same worker cap as vitest.config.ts: bound parallelism on busy shared machines.
    maxWorkers: Number(process.env.VITEST_MAX_WORKERS) || 4,
  },
});
