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
import {
  GATES,
  EXPECTED_ORACLE_COUNTS,
  FIRST_CHANGED_TUPLE,
  FROZEN_G1_HASHES,
  FROZEN_G2_HASHES,
  formatCaseKey,
} from "./contract.ts";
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
import {
  loadOperationSource,
  compileAndLoadTransfer,
  checkCapabilities,
} from "./effect/index.mjs";
import {
  loadLawsSource,
  checkGuardSatisfiability,
  verifyTransitionLaws,
} from "./proof/index.mjs";
import { buildAllRevisions } from "./revisions/index.mjs";
import {
  compareInterpreters,
  summarizeRevisionComparison,
  checkEvidenceConsistency,
} from "./compare/index.mjs";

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

function modelToTransferInput(model) {
  return {
    debitBefore: model.a ?? model.debitBefore,
    creditBefore: model.b ?? model.creditBefore,
    amount: model.n ?? model.amount,
    sameAccount: model.s ?? model.sameAccount,
  };
}

async function runG2({ offline }) {
  if (offline) {
    throw new Error("Gate G2 requires live Z3 and Lean solvers; cannot pass in --offline mode.");
  }

  const g1 = await runG1({ offline: false });

  const transition = loadTransitionSource();
  const laws = loadLawsSource();
  const operation = loadOperationSource();
  assert.equal(`sha256:${transition.sha256}`, FROZEN_G1_HASHES.transitionSha256, "transition.lisp digest drift");
  assert.equal(`sha256:${laws.sha256}`, FROZEN_G2_HASHES.lawsSha256, "laws.lisp digest drift");
  assert.equal(`sha256:${operation.sha256}`, FROZEN_G2_HASHES.operationSha256, "operation.lisp digest drift");

  const grid = enumerateGrid();
  const revisions = buildAllRevisions(transition.source, {
    expectedBaseSha256: FROZEN_G1_HASHES.transitionSha256,
  });

  const revIds = ["base", "M1", "M2", "M3"];
  const evalByRev = {};
  const effectByRev = {};
  const compiledByRev = {};
  const proofByRev = {};

  let totalEvaluatorObs = 0;
  let totalEffectObs = 0;
  let totalCrossPathDiffs = 0;

  try {
    // 1. Run both execution paths across all 4 revisions x 350 cases = 1,400 observations per path
    for (const id of revIds) {
      const rev = revisions[id];
      const evalBatch = await evaluateTransferBatch(rev.source, grid);
      const compiled = await compileAndLoadTransfer(rev.source);
      compiledByRev[id] = compiled;
      const { observations: effectObs } = await compiled.runBatch(grid);

      assert.equal(evalBatch.observations.length, EXPECTED_ORACLE_COUNTS.total);
      assert.equal(effectObs.length, EXPECTED_ORACLE_COUNTS.total);
      totalEvaluatorObs += evalBatch.observations.length;
      totalEffectObs += effectObs.length;

      const parity = compareInterpreters(evalBatch.observations, effectObs);
      totalCrossPathDiffs += parity.diffCount ?? parity.changedCount ?? 0;
      assert.equal(
        parity.diffCount ?? parity.changedCount ?? 0,
        0,
        `Cross-path parity failed on ${id}: ${JSON.stringify(parity.firstDiff)}`,
      );

      evalByRev[id] = evalBatch.observations;
      effectByRev[id] = effectObs;
    }

    assert.equal(totalEvaluatorObs, 1400, "Expected 1,400 evaluator observations (4 x 350)");
    assert.equal(totalEffectObs, 1400, "Expected 1,400 Effect observations (4 x 350)");
    assert.equal(totalCrossPathDiffs, 0, "Expected 0 cross-path differences across 1,400 observations");

    // 2. Live Z3 + Lean proofs on base, M1, M2, M3 + guard satisfiability on base
    const guardSat = await checkGuardSatisfiability(transition.source, laws.source);
    assert.equal(guardSat.ok, true, "All guarded premises on baseline must be satisfiable and replayed");

    for (const id of revIds) {
      const proof = await verifyTransitionLaws(revisions[id].source, {
        lawsSource: laws.source,
        includeZ3: true,
        includeLean: true,
      });
      assert.equal(proof.ok, true, `verifyTransitionLaws failed on ${id}: ${proof.error ?? ""}`);
      const consistency = checkEvidenceConsistency(proof.evidence);
      assert.equal(consistency.ok, true, `Contradictory evidence on ${id}`);
      proofByRev[id] = proof;
    }

    // Baseline: every obligation must be z3-unsat AND lean-checked
    for (const row of proofByRev.base.evidence) {
      if (row.backend === "z3-cli") {
        assert.equal(row.grade, "z3-unsat", `Baseline ${row.lawId} expected z3-unsat, got ${row.grade}`);
      } else if (row.backend === "lean") {
        assert.equal(row.grade, "lean-checked", `Baseline ${row.lawId} expected lean-checked, got ${row.grade}`);
      }
    }

    // M1/L2 refuted by Z3 + replayed on BOTH paths
    const m1L2 = proofByRev.M1.evidence.find((e) => e.lawGroup === "L2" && e.backend === "z3-cli");
    assert.equal(m1L2?.grade, "replayed-counterexample", "M1/L2 must be refuted by Z3");
    const m1Input = modelToTransferInput(m1L2.model);
    const m1EvalReplay = await evaluateTransfer(revisions.M1.source, m1Input);
    const m1EffReplay = await compiledByRev.M1.runTransfer(m1Input);
    assert.equal(compareObservations([m1EvalReplay], [m1EffReplay]).changedCount, 0);
    assert.notEqual(
      m1EvalReplay.debitAfter + m1EvalReplay.creditAfter,
      m1Input.debitBefore + m1Input.creditBefore,
      "M1/L2 replayed model must violate conservation",
    );

    // M2/L1 refuted by Z3 + replayed on BOTH paths
    const m2L1 = proofByRev.M2.evidence.find(
      (e) => e.lawGroup === "L1" && e.backend === "z3-cli" && e.grade === "replayed-counterexample",
    );
    assert.ok(m2L1, "M2/L1 must be refuted by Z3");
    const m2Input = modelToTransferInput(m2L1.model);
    const m2EvalReplay = await evaluateTransfer(revisions.M2.source, m2Input);
    const m2EffReplay = await compiledByRev.M2.runTransfer(m2Input);
    assert.equal(compareObservations([m2EvalReplay], [m2EffReplay]).changedCount, 0);
    assert.equal(m2EvalReplay.outcome, "InsufficientFunds", "M2/L1 counterexample must reject an eligible transfer");

    // M3/L3 refuted by Z3 + replayed on BOTH paths, while M3/L2 conservation STANDS
    const m3L3 = proofByRev.M3.evidence.find((e) => e.lawGroup === "L3" && e.backend === "z3-cli");
    assert.equal(m3L3?.grade, "replayed-counterexample", "M3/L3 must be refuted by Z3");
    const m3Input = modelToTransferInput(m3L3.model);
    const m3EvalReplay = await evaluateTransfer(revisions.M3.source, m3Input);
    const m3EffReplay = await compiledByRev.M3.runTransfer(m3Input);
    assert.equal(compareObservations([m3EvalReplay], [m3EffReplay]).changedCount, 0);
    assert.notEqual(m3EvalReplay.creditAfter, m3Input.creditBefore + m3Input.amount, "M3/L3 must move wrong amount");
    const m3L2Z3 = proofByRev.M3.evidence.find((e) => e.lawGroup === "L2" && e.backend === "z3-cli");
    const m3L2Lean = proofByRev.M3.evidence.find((e) => e.lawGroup === "L2" && e.backend === "lean");
    assert.equal(m3L2Z3?.grade, "z3-unsat", "M3/L2 conservation must hold in Z3");
    assert.equal(m3L2Lean?.grade, "lean-checked", "M3/L2 conservation must hold in Lean");

    // 3. Revision comparison summaries & exact Section 3 counts
    const expectedFirstKey = formatCaseKey(FIRST_CHANGED_TUPLE);
    const summaries = {};
    for (const id of revIds) {
      summaries[id] = summarizeRevisionComparison({
        revisionId: id,
        baseObservations: evalByRev.base,
        revisionObservations: evalByRev[id],
        evaluatorObservations: evalByRev[id],
        effectObservations: effectByRev[id],
        lawEvidence: proofByRev[id].evidence,
      });
    }
    assert.equal(summaries.base.changedCount, 0);
    assert.equal(summaries.M1.changedCount, EXPECTED_ORACLE_COUNTS.M1Changed);
    assert.equal(summaries.M2.changedCount, EXPECTED_ORACLE_COUNTS.M2Changed);
    assert.equal(summaries.M3.changedCount, EXPECTED_ORACLE_COUNTS.M3Changed);
    assert.equal(summaries.M1.firstDiff.key, expectedFirstKey);
    assert.equal(summaries.M2.firstDiff.key, expectedFirstKey);
    assert.equal(summaries.M3.firstDiff.key, expectedFirstKey);

    // 4. Separate runtime checks: capability analysis + host refusal + boundary diagnostics
    const caps = checkCapabilities(transition.source, operation.source);
    assert.equal(caps.ok, true, "Capability check (allowed vs disallowed) must pass");

    const hostRefused = await compiledByRev.base.runTransfer(
      { debitBefore: 100, creditBefore: 50, amount: 25, sameAccount: false },
      { hostRefuses: true },
    );
    assert.equal(hostRefused.outcome, "HostRefusal");
    assert.equal(hostRefused.debitAfter, 100);
    assert.equal(hostRefused.creditAfter, 50);
    assert.equal(hostRefused.hostCalls.attemptedPosts, 1);
    assert.equal(hostRefused.hostCalls.committedPosts, 0);

    // 5. W2 unit tests
    const effectTest = runNodeTest("examples/verified-ledger/effect/effect.test.mjs");
    const proofTest = runNodeTest("examples/verified-ledger/proof/proof.test.mjs");
    const revisionsTest = runNodeTest("examples/verified-ledger/revisions/revisions.test.mjs");
    const compareTest = runNodeTest("examples/verified-ledger/compare/compare.test.mjs");

    return {
      gate: "G2",
      ok: true,
      g1,
      observationsPerPath: totalEvaluatorObs,
      crossPathDiffs: totalCrossPathDiffs,
      solverVersions: proofByRev.base.solverVersions,
      guardSatisfiability: { ok: guardSat.ok, witnessCount: guardSat.witnesses?.length ?? 0 },
      revisions: {
        base: { changedCount: summaries.base.changedCount },
        M1: { changedCount: summaries.M1.changedCount, l2Counterexample: m1Input },
        M2: { changedCount: summaries.M2.changedCount, l1Counterexample: m2Input },
        M3: { changedCount: summaries.M3.changedCount, l3Counterexample: m3Input, l2Holds: true },
      },
      tests: [effectTest, proofTest, revisionsTest, compareTest],
    };
  } finally {
    for (const compiled of Object.values(compiledByRev)) {
      if (compiled && typeof compiled.dispose === "function") {
        compiled.dispose();
      }
    }
  }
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

  if (targetGate === "G2") {
    const result = await runG2(opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log("Gate G2 PASSED");
      console.log(`  Baseline        350 cases    50 accepted    300 rejected`);
      console.log(`  Runtime parity  ${result.crossPathDiffs} differences across 4 revisions x 350 cases (${result.observationsPerPath}/path)`);
      console.log(`  M1 lost cent    ${result.revisions.M1.changedCount} changes   conservation refuted and replayed`);
      console.log(`  M2 equality     ${result.revisions.M2.changedCount} changes   eligibility refuted and replayed`);
      console.log(`  M3 wrong amount ${result.revisions.M3.changedCount} changes   conservation holds, exact amount refuted`);
    }
    return;
  }

  throw new Error(`Gate ${targetGate} is not implemented yet. Run --gate G0, G1, or G2.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
