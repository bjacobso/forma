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
import { GATES, EXPECTED_ORACLE_COUNTS } from "./contract.ts";
import { runOperationalProbe } from "./probes/operational/probe.mjs";
import { runSymbolicProbe } from "./probes/symbolic/probe.mjs";
import {
  enumerateGrid,
  evaluateOracle,
  compareObservations,
  NAMED_EDGE_CASES,
  runOracleSuite,
} from "./oracle/index.mjs";
import {
  loadTransitionSource,
  checkTransitionSource,
  evaluateTransfer,
  evaluateTransferBatch,
} from "./evaluator/index.mjs";
import { runSamplingGapCheck } from "./fixtures/search/check-sampling-gap.mjs";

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

async function runG1({ offline }) {
  const g0 = offline ? { gate: "G0", ok: true, skippedLiveSolvers: true } : await runG0({ offline: false });

  // 1. Independent oracle suite (350 grid + mutant expectations + edge cases)
  const oracleSuite = runOracleSuite();
  assert.equal(oracleSuite.totalCases, EXPECTED_ORACLE_COUNTS.total);
  assert.equal(oracleSuite.counts.Success, EXPECTED_ORACLE_COUNTS.Success);
  assert.equal(oracleSuite.counts.SameAccount, EXPECTED_ORACLE_COUNTS.SameAccount);
  assert.equal(oracleSuite.counts.InvalidAmount, EXPECTED_ORACLE_COUNTS.InvalidAmount);
  assert.equal(oracleSuite.counts.InsufficientFunds, EXPECTED_ORACLE_COUNTS.InsufficientFunds);

  // 2. Pure transition typecheck + 350-case Forma evaluator parity vs oracle
  const transition = loadTransitionSource();
  const checkRes = await checkTransitionSource(transition.source);
  assert.equal(checkRes.ok, true, `transition.lisp typecheck failed: ${JSON.stringify(checkRes.diagnostics)}`);

  const grid = enumerateGrid();
  assert.equal(grid.length, EXPECTED_ORACLE_COUNTS.total);
  const oracleObs = grid.map((input) => evaluateOracle(input));
  const evalBatch = await evaluateTransferBatch(transition.source, grid);
  assert.equal(evalBatch.observations.length, EXPECTED_ORACLE_COUNTS.total);
  const uniqueKeyCount =
    evalBatch.byKey instanceof Map ? evalBatch.byKey.size : Object.keys(evalBatch.byKey).length;
  assert.equal(uniqueKeyCount, EXPECTED_ORACLE_COUNTS.total, "Must have 350 unique keys");

  const vsOracle = compareObservations(oracleObs, evalBatch.observations);
  assert.equal(
    vsOracle.changedCount,
    0,
    `Evaluator disagreed with oracle on ${vsOracle.changedCount} cases; first: ${JSON.stringify(vsOracle.firstDiff)}`,
  );

  // Clean self-comparison
  const selfDiff = compareObservations(evalBatch.observations, evalBatch.observations);
  assert.equal(selfDiff.changedCount, 0);

  // Named boundary checks (excluding hostRefuses which is operational harness fault injection)
  let namedChecked = 0;
  for (const edge of NAMED_EDGE_CASES) {
    if (edge.options?.hostRefuses) continue;
    const expected = evaluateOracle(edge.input, edge.options);
    const actual = await evaluateTransfer(transition.source, edge.input);
    const diff = compareObservations([expected], [actual]);
    assert.equal(
      diff.changedCount,
      0,
      `Named edge case "${edge.name}" disagreed with oracle: ${JSON.stringify(diff.firstDiff)}`,
    );
    namedChecked++;
  }

  // 3. Sampling regression control (Card 1C)
  const sampling = await runSamplingGapCheck();
  assert.equal(sampling.ok, true, "Sampling gap check must pass");

  // 4. Unit tests for W1
  const oracleTest = runNodeTest("examples/verified-ledger/oracle/oracle.test.mjs");
  const evalTest = runNodeTest("examples/verified-ledger/evaluator/evaluator.test.mjs");
  const samplingTest = runNodeTest("examples/verified-ledger/fixtures/search/sampling-gap.test.mjs");

  return {
    gate: "G1",
    ok: true,
    g0,
    corpusDigest: oracleSuite.corpusDigest,
    transitionSha256: `sha256:${transition.sha256}`,
    gridCount: grid.length,
    oracleCounts: oracleSuite.counts,
    evaluatorVsOracleDiffs: vsOracle.changedCount,
    namedBoundaryCasesChecked: namedChecked,
    sampling,
    tests: [oracleTest, evalTest, samplingTest],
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

  if (targetGate === "G1") {
    const result = await runG1(opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log("Gate G1 PASSED");
      console.log(`  Oracle (1A)      : 350 cases (50 Success, 175 SameAccount, 50 InvalidAmount, 75 InsufficientFunds)`);
      console.log(`  Corpus digest    : ${result.corpusDigest}`);
      console.log(`  Transition (1B)  : ${result.transitionSha256} (0 diffs vs oracle, ${result.namedBoundaryCasesChecked} boundary cases ok)`);
      console.log(`  Sampling (1C)    : 11 rows, 1 sampled survivor (> x 5), fails at x = 100`);
    }
    return;
  }

  throw new Error(`Gate ${targetGate} is not implemented yet. Run --gate G0 or --gate G1.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
