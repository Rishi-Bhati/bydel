import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["platform/node/**/*.test.ts"],
  },
});
