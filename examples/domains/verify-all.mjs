#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

const suites = [
  "examples/domains/01-feature-flags/test.mjs",
  "examples/domains/02-calisthenics-dose/test.mjs",
  "examples/domains/03-order-workflow/test.mjs",
  "examples/domains/04-api-quota-policy/test.mjs",
];

for (const suite of suites) {
  console.log(`\n=== ${suite} ===`);
  const res = spawnSync(process.execPath, ["--test", path.resolve(REPO_ROOT, suite)], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    env: process.env,
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

console.log("\nAll 4 domain ladder tiers PASSED.");
