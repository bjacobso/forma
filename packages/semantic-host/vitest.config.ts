import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Keep competing CLI processes from exhausting per-case runtime budgets.
    maxWorkers: 2,
    // Comparison suites evaluate both revisions for every case and spawn
    // the CLI; parallel CI jobs and Turbo tasks share the machine, so short
    // timeouts flake without a regression.
    testTimeout: 120_000,
    hookTimeout: 30_000,
  },
});
