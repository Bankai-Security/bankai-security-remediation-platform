import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./vitest.setup.ts"],
    include: ["src/modules/schrift/dynamic/runner.component.test.ts"],
    testTimeout: 600_000,
    hookTimeout: 120_000,
  },
});
