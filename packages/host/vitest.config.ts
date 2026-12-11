import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Several suites compile TypeScript, bootstrap large preludes, or spawn
    // the CLI; parallel CI jobs and Turbo tasks share the machine, so short
    // timeouts flake without a regression.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
