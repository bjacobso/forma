#!/usr/bin/env node
/**
 * Coordinator-owned acceptance runner for examples/verified-ledger.
 *
 * Usage:
 *   node examples/verified-ledger/verify.mjs --gate G0
 *   node examples/verified-ledger/verify.mjs --gate G1
 *   ...
 *
 * Rejects unknown flags, unknown gates, missing suites, and empty evidence.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GATES } from "./contract.ts";
import { runOperationalProbe } from "./probes/operational/probe.mjs";
import { runSymbolicProbe } from "./probes/symbolic/probe.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function parseArgs(argv) {
  let gate = null;
  let offline = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--gate") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --gate. Expected one of: " + GATES.join(", "));
      }
      gate = next;
      i++;
    } else if (arg === "--offline") {
      offline = true;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (gate !== null && !GATES.includes(gate)) {
    throw new Error(`Unknown gate "${gate}". Expected one of: ${GATES.join(", ")}`);
  }
  return { gate, offline, json };
}

function runNodeTest(relPath) {
  const fullPath = path.resolve(REPO_ROOT, relPath);
  const res = spawnSync(process.execPath, ["--test", fullPath], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: process.env,
  });
  if (res.status !== 0) {
    throw new Error(
      `Test suite failed (${relPath}, exit ${res.status}):\n${res.stdout ?? ""}\n${res.stderr ?? ""}`,
    );
  }
  return { path: relPath, exitCode: res.status };
}

async function runG0({ offline }) {
  const artifactsDir = path.resolve(REPO_ROOT, ".context/dual-interpretation/g0-artifacts");
  mkdirSync(artifactsDir, { recursive: true });

  // 1. Operational probe (evaluator + generated Effect 4 TS + constant edit propagation)
  const opResult = await runOperationalProbe({ artifactsDir });
  assert.equal(opResult.ok, true, "Operational probe (0A) must pass");

  // 2. Symbolic probe (Z3 + Lean + counterexample replay + absent binary path)
  if (offline) {
    throw new Error("Gate G0 requires live Z3 and Lean solvers; cannot pass in --offline mode.");
  }
  const symResult = await runSymbolicProbe();
  assert.equal(symResult.ok, true, "Symbolic probe (0B) must pass");

  // 3. Report schema tests (0C)
  const schemaTest = runNodeTest("examples/verified-ledger/fixtures/report/schema.test.mjs");

  // 4. Probe unit tests
  const opTest = runNodeTest("examples/verified-ledger/probes/operational/probe.test.mjs");
  const symTest = runNodeTest("examples/verified-ledger/probes/symbolic/probe.test.mjs");

  return {
    gate: "G0",
    ok: true,
    operational: {
      ok: opResult.ok,
      sharedSourceSha256: opResult.sharedSourceSha256 ?? null,
    },
    symbolic: {
      ok: symResult.ok,
      solvers: symResult.solvers ?? null,
    },
    tests: [schemaTest, opTest, symTest],
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const targetGate = opts.gate ?? "G3";

  if (targetGate === "G0") {
    const result = await runG0(opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log("Gate G0 PASSED");
      console.log("  Operational probe (0A): ok (evaluator + generated Effect TS + constant edit)");
      console.log("  Symbolic probe    (0B): ok (live Z3 + Lean + counterexample replay + absent binary)");
      console.log("  Report schema     (0C): ok (schema.test.mjs + probe tests)");
    }
    return;
  }

  throw new Error(`Gate ${targetGate} is not implemented yet. Run --gate G0 first.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
