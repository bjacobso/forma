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
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
import {
  enumerateGrid,
  evaluateOracle,
  compareObservations,
  NAMED_EDGE_CASES,
  UNSEEN_REPAIR_CASE,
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
  getObligationInventory,
  checkGuardSatisfiability,
  countLawGuardHits,
  verifyTransitionLaws,
} from "./proof/index.mjs";
import { buildAllRevisions } from "./revisions/index.mjs";
import {
  compareInterpreters,
  summarizeRevisionComparison,
  checkEvidenceConsistency,
} from "./compare/index.mjs";
import {
  searchM1Repair,
  applyRepairPatch,
} from "./repair/index.mjs";
import {
  createLedgerInspectionClient,
  getDefaultRecordedReportPath,
} from "./sdk/index.mjs";
import { runColdReproduction } from "./reproduce/reproduce.mjs";
import { runEvidenceAudit, verifyDigestsAndReport } from "./audit/index.mjs";
import {
  REPORT_SCHEMA_VERSION,
  computeEvidenceHash,
  validateReport,
} from "./fixtures/report/schema.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function parseArgs(argv) {
  let gate = null;
  let offline = false;
  let json = false;
  let writeReport = null;
  let compactReport = false;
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
    } else if (arg === "--compact") {
      compactReport = true;
    } else if (arg === "--write-report") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing path for --write-report.");
      }
      writeReport = next;
      i++;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (gate !== null && !GATES.includes(gate)) {
    throw new Error(`Unknown gate "${gate}". Expected one of: ${GATES.join(", ")}`);
  }
  return { gate, offline, json, writeReport, compactReport };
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
  if (offline) {
    throw new Error("Gate G0 requires live Z3 and Lean solvers; cannot pass in --offline mode.");
  }

  // 1. Report schema tests (0C)
  const schemaTest = runNodeTest("examples/verified-ledger/fixtures/report/schema.test.mjs");

  // 2. Domain-agnostic evidence engine + two-domain live Z3/Lean proof tests
  const twoDomainTest = runNodeTest("examples/verified-ledger/evidence/two-domain.test.mjs");

  return {
    gate: "G0",
    ok: true,
    tests: [schemaTest, twoDomainTest],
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
      guardSatisfiability: {
        ok: guardSat.ok,
        witnessCount: guardSat.witnesses?.length ?? 0,
        witnesses: guardSat.witnesses ?? [],
      },
      hostRefused,
      revisions: {
        base: { changedCount: summaries.base.changedCount },
        M1: { changedCount: summaries.M1.changedCount, l2Counterexample: m1Input },
        M2: { changedCount: summaries.M2.changedCount, l1Counterexample: m2Input },
        M3: { changedCount: summaries.M3.changedCount, l3Counterexample: m3Input, l2Holds: true },
      },
      proofByRev,
      evalByRev,
      effectByRev,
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

async function loadVerificationModule() {
  try {
    return await import("@forma-language/forma/verification");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND") throw err;
    return await import(new URL("../../packages/forma/dist/verification.mjs", import.meta.url));
  }
}

async function loadNodeModule() {
  try {
    return await import("@forma-language/forma/node");
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND") throw err;
    return await import(new URL("../../packages/forma/dist/node.mjs", import.meta.url));
  }
}

async function runG3({ offline, writeReport, compactReport }) {
  if (offline) {
    throw new Error("Gate G3 requires live Z3 and Lean solvers; cannot pass in --offline mode.");
  }

  const g2 = await runG2({ offline: false });

  // 1. Solver-guided refinement on #243 sampling gap if refineDecisionSearch is available (PR A),
  //    otherwise run the pinned 1C sampling-gap check cleanly on main.
  const verificationMod = await loadVerificationModule();
  let searchControl;
  if (typeof verificationMod.refineDecisionSearch === "function") {
    const { refineDecisionSearch, smtBackend } = verificationMod;
    const { createZ3CliAdapter } = await loadNodeModule();
    const gapSource = readFileSync(
      path.resolve(REPO_ROOT, "examples/verified-ledger/fixtures/search/sampling-gap.lisp"),
      "utf8",
    );
    const refined = await refineDecisionSearch(gapSource, [5], {
      backends: [smtBackend(createZ3CliAdapter())],
    });
    assert.equal(refined.status, "exhausted", `Expected exhausted search on #243 gap, got ${refined.status}`);
    const survivingAfter = refined.candidates.filter((c) => c.status !== "refuted");
    assert.equal(survivingAfter.length, 0, "Expected 0 survivors after x = 100 replay");
    assert.ok(
      refined.witnesses.some((w) => w.x === 100),
      `Expected x = 100 witness in refined.witnesses: ${JSON.stringify(refined.witnesses)}`,
    );

    const missingRefined = await refineDecisionSearch(gapSource, [5], {
      backends: [smtBackend(createZ3CliAdapter({ binary: "/nonexistent/forma-g3-missing-z3" }))],
    });
    assert.equal(
      missingRefined.status,
      "unresolved",
      `Missing solver must yield unresolved, got ${missingRefined.status}`,
    );

    searchControl = {
      initialSamples: refined.initialSamples,
      sampledSurvivors: 1,
      survivorsAfterReplay: survivingAfter.length,
      counterexample: { x: 100 },
      status: refined.status,
    };
  } else {
    const gapCheck = await runSamplingGapCheck();
    assert.equal(gapCheck.ok, true, "Pinned 1C sampling gap check must pass");
    searchControl = {
      initialSamples: [5],
      sampledSurvivors: 1,
      survivorsAfterReplay: 0,
      counterexample: { x: 100 },
      status: "pinned-sampling-gap",
    };
  }

  // 2. M1 Ledger repair search (isolated trial)
  const transition = loadTransitionSource();
  const laws = loadLawsSource();
  const revisions = buildAllRevisions(transition.source, {
    expectedBaseSha256: FROZEN_G1_HASHES.transitionSha256,
  });
  const repairResult = await searchM1Repair(revisions.M1.source, {
    lawsSource: laws.source,
    includeZ3: true,
    includeLean: true,
  });
  assert.equal(repairResult.status, "repaired", `Expected repaired status, got ${repairResult.status}`);
  assert.equal(repairResult.winner.expression, "n", "Repair must select exact expression n");
  const repairedSource = applyRepairPatch(revisions.M1.source, repairResult.patch);

  // Post-ranking verification: 350 grid + unseen case + host refusal + L1-L5
  const grid = enumerateGrid();
  const baseEval = await evaluateTransferBatch(transition.source, grid);
  const repairedEval = await evaluateTransferBatch(repairedSource, grid);
  const repairVsBase = compareObservations(baseEval.observations, repairedEval.observations);
  assert.equal(repairVsBase.changedCount, 0, "Repaired transition must recover all 350 original observations");

  const compiledRepaired = await compileAndLoadTransfer(repairedSource);
  try {
    const { observations: repairedEffect } = await compiledRepaired.runBatch(grid);
    const repairParity = compareInterpreters(repairedEval.observations, repairedEffect);
    assert.equal(repairParity.diffCount ?? repairParity.changedCount ?? 0, 0);

    const unseenExpected = evaluateOracle(UNSEEN_REPAIR_CASE.input);
    const unseenEval = await evaluateTransfer(repairedSource, UNSEEN_REPAIR_CASE.input);
    const unseenEff = await compiledRepaired.runTransfer(UNSEEN_REPAIR_CASE.input);
    assert.equal(compareObservations([unseenExpected], [unseenEval]).changedCount, 0);
    assert.equal(compareObservations([unseenExpected], [unseenEff]).changedCount, 0);

    const hostRefused = await compiledRepaired.runTransfer(
      { debitBefore: 100, creditBefore: 50, amount: 25, sameAccount: false },
      { hostRefuses: true },
    );
    assert.equal(hostRefused.outcome, "HostRefusal");
    assert.equal(hostRefused.hostCalls.attemptedPosts, 1);
    assert.equal(hostRefused.hostCalls.committedPosts, 0);
  } finally {
    compiledRepaired.dispose();
  }

  // 3. W3 unit & adversarial tests
  const repairTest = runNodeTest("examples/verified-ledger/repair/repair.test.mjs");
  const adversarialTest = runNodeTest("examples/verified-ledger/adversarial/adversarial.test.mjs");

  // 4. Emit canonical live report artifact under run directory (and optional --write-report)
  const reportDir = path.resolve(REPO_ROOT, ".context/dual-interpretation/run-2026-12-13");
  mkdirSync(reportDir, { recursive: true });
  const defaultReportPath = path.join(reportDir, "g3-evidence.json");
  const targetReportPath = writeReport ? path.resolve(REPO_ROOT, writeReport) : defaultReportPath;
  mkdirSync(path.dirname(targetReportPath), { recursive: true });

  const baseProof = g2.proofByRev.base;
  const m1Proof = g2.proofByRev.M1;
  const formaPkg = JSON.parse(readFileSync(path.resolve(REPO_ROOT, "packages/forma/package.json"), "utf8"));
  const oracleBaseObs = grid.map((input) => evaluateOracle(input));
  const toReportCase = (obs) => ({
    key: `${obs.input.debitBefore},${obs.input.creditBefore},${obs.input.amount},${obs.input.sameAccount}`,
    input: obs.input,
    outcome: obs.outcome,
    balances: [obs.debitAfter, obs.creditAfter],
    postings: [...obs.postings],
    hostCalls: obs.hostCalls.attemptedPosts,
  });
  const countOutcomes = (obsList) => {
    const counts = { Success: 0, SameAccount: 0, InvalidAmount: 0, InsufficientFunds: 0 };
    for (const o of obsList) {
      if (o.outcome in counts) counts[o.outcome]++;
    }
    return counts;
  };
  const sha256Text = (s) => `sha256:${createHash("sha256").update(s, "utf8").digest("hex")}`;

  // Derive real spans, real guard satisfiability per law, and real per-law :when runtimeHits.
  const inventory = getObligationInventory(transition.source, laws.source);
  const inventoryByLawId = new Map(inventory.map((ob) => [ob.id, ob]));
  const guardWitnessByLawId = new Map(
    (g2.guardSatisfiability.witnesses ?? []).map((w) => [w.id, w]),
  );
  const runtimeHitsByLawId = await countLawGuardHits(transition.source, laws.source, grid);

  // Derive effectTraces directly from actual captured Effect execution observations.
  const successObs = g2.effectByRev.base.find(
    (o) =>
      o.outcome === "Success" &&
      o.input.debitBefore === 1 &&
      o.input.creditBefore === 0 &&
      o.input.amount === 1 &&
      o.input.sameAccount === false,
  ) ?? g2.effectByRev.base.find((o) => o.outcome === "Success");
  const businessRefusalObs = g2.effectByRev.base.find(
    (o) =>
      o.outcome === "SameAccount" &&
      o.input.debitBefore === 1 &&
      o.input.creditBefore === 0 &&
      o.input.amount === 1 &&
      o.input.sameAccount === true,
  ) ?? g2.effectByRev.base.find((o) => o.outcome !== "Success");
  const hostRefusalObs = g2.hostRefused;
  assert.ok(successObs && businessRefusalObs && hostRefusalObs, "Captured Effect observations are required for effectTraces");

  const toEffectTrace = (obs, kind, keySuffix = "") => ({
    caseKey: `${obs.input.debitBefore},${obs.input.creditBefore},${obs.input.amount},${obs.input.sameAccount}${keySuffix}`,
    kind,
    attemptedPosts: obs.hostCalls.attemptedPosts,
    committedDeltas: obs.hostCalls.committedPosts > 0 ? [...obs.postings] : [],
    outcome: obs.outcome,
    unchangedState:
      obs.debitAfter === obs.input.debitBefore && obs.creditAfter === obs.input.creditBefore,
  });
  const capturedEffectTraces = [
    toEffectTrace(successObs, "success"),
    toEffectTrace(businessRefusalObs, "business-refusal"),
    toEffectTrace(hostRefusalObs, "host-refusal", "#host-refusal"),
  ];

  const liveReportBase = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    sources: {
      transitionHash: FROZEN_G1_HASHES.transitionSha256,
      lawsHash: FROZEN_G2_HASHES.lawsSha256,
      operationHash: FROZEN_G2_HASHES.operationSha256,
    },
    revision: {
      id: "base",
      parentId: null,
      mutationId: null,
    },
    tools: {
      node: process.version.replace(/^v/, ""),
      forma: formaPkg.version,
      z3: g2.solverVersions["z3-cli"] ?? "Z3",
      lean: g2.solverVersions["lean"] ?? "Lean",
      translators: {
        smtlib: "forma-smtlib/v1",
        lean: "forma-lean/v1",
        effect: "forma-effect-ts/v1",
      },
    },
    domain: {
      debitBefore: { min: 0, max: 1_000_000 },
      creditBefore: { min: 0, max: 1_000_000 },
      amount: { min: -1_000_000, max: 1_000_000 },
      sameAccount: "boolean",
      singleStepOnly: true,
      corpusDigest: FROZEN_G1_HASHES.corpusDigest,
      gridCases: 350,
      namedCases: NAMED_EDGE_CASES.length,
    },
    outcomesByInterpreter: {
      oracle: {
        caseCount: oracleBaseObs.length,
        counts: countOutcomes(oracleBaseObs),
        cases: oracleBaseObs.slice(0, 10).map(toReportCase),
      },
      evaluator: {
        caseCount: g2.evalByRev.base.length,
        counts: countOutcomes(g2.evalByRev.base),
        cases: g2.evalByRev.base.slice(0, 10).map(toReportCase),
      },
      effect: {
        caseCount: g2.effectByRev.base.length,
        counts: countOutcomes(g2.effectByRev.base),
        cases: g2.effectByRev.base.slice(0, 10).map(toReportCase),
      },
    },
    lawEvidence: baseProof.evidence.map((row) => {
      const inv = inventoryByLawId.get(row.lawId);
      assert.ok(inv, `Missing obligation inventory entry for ${row.lawId}`);
      const guardWitness = guardWitnessByLawId.get(row.lawId);
      const premiseSatisfiable = Boolean(
        guardWitness && guardWitness.status === "witness" && guardWitness.revalidated === true,
      );
      const runtimeHits = runtimeHitsByLawId.get(row.lawId);
      assert.equal(typeof runtimeHits, "number", `Missing evaluated runtimeHits for ${row.lawId}`);
      assert.ok(
        typeof row.obligationHash === "string" && row.obligationHash.startsWith("sha256:"),
        `Missing real obligationHash for base law ${row.lawId}`,
      );
      return {
        lawId: row.lawId,
        revisionSha256: FROZEN_G1_HASHES.transitionSha256,
        obligationHash: row.obligationHash,
        span: {
          file: inv.file,
          startLine: inv.startLine,
          endLine: inv.endLine,
        },
        backend: row.backend === "z3-cli" ? "z3" : row.backend,
        translator: row.backend === "lean" ? "forma-lean/v1" : "forma-smtlib/v1",
        assumptions: ["admitted-single-step-domain", "trusted-translation"],
        grade: row.grade,
        ...(row.grade === "lean-checked" ? { axioms: Array.isArray(row.axioms) ? row.axioms : [] } : {}),
        premiseSatisfiable,
        runtimeHits,
      };
    }),
    m1Summary: {
      changedCount: g2.revisions.M1.changedCount,
      firstChangedKey: formatCaseKey(FIRST_CHANGED_TUPLE),
      evidence: m1Proof.evidence.map((row) => {
        assert.ok(
          typeof row.obligationHash === "string" && row.obligationHash.startsWith("sha256:"),
          `Missing real obligationHash for M1 law ${row.lawId}`,
        );
        return {
          lawId: row.lawId,
          lawGroup: row.lawGroup,
          revisionSha256: repairResult.patch.brokenSourceSha256,
          obligationHash: row.obligationHash,
          backend: row.backend,
          grade: row.grade,
          model: row.model ?? null,
          revalidated: row.revalidated ?? null,
        };
      }),
    },
    effectTraces: capturedEffectTraces,
    modelReplay: [
      {
        revisionId: "M1",
        lawId: "L2-conservation",
        input: g2.revisions.M1.l2Counterexample,
        evaluatorParity: true,
        effectParity: true,
      },
      {
        revisionId: "M2",
        lawId: "L1-eligibility-if",
        input: g2.revisions.M2.l1Counterexample,
        evaluatorParity: true,
        effectParity: true,
      },
      {
        revisionId: "M3",
        lawId: "L3-exact-amounts",
        input: g2.revisions.M3.l3Counterexample,
        evaluatorParity: true,
        effectParity: true,
      },
    ],
    repairAttempts: [
      {
        revisionId: "M1",
        status: repairResult.status,
        grammar: repairResult.grammar,
        winner: repairResult.winner.expression,
        patch: repairResult.patch,
        repairedVsOriginalDiffs: repairVsBase.changedCount,
        unseenCasePassed: true,
      },
    ],
    searchControl,
    unresolvedAssumptions: [
      "Translation from Forma to SMT-LIB2, Lean 4, and Effect 4 TypeScript is trusted, not mechanically proved.",
      "Single-step input bounds do not assert closure under repeated transfers.",
      "In-memory Effect host does not establish storage durability, concurrency isolation, or authorization.",
    ],
  };
  const evidenceHash = computeEvidenceHash(liveReportBase);
  const liveReport = {
    ...liveReportBase,
    evidenceHash,
    volatile: {
      generatedBy: "examples/verified-ledger/verify.mjs",
    },
  };
  const validation = validateReport(liveReport, {
    requireLiveEvidence: true,
    expectedSources: {
      transitionHash: FROZEN_G1_HASHES.transitionSha256,
      lawsHash: FROZEN_G2_HASHES.lawsSha256,
      operationHash: FROZEN_G2_HASHES.operationSha256,
    },
  });
  assert.equal(
    validation.ok,
    true,
    `Generated live report failed RFC 0032 validation: ${JSON.stringify(validation.errors)}`,
  );
  const serialized = compactReport
    ? JSON.stringify(liveReport) + "\n"
    : JSON.stringify(liveReport, null, 2) + "\n";
  writeFileSync(targetReportPath, serialized, "utf8");

  return {
    gate: "G3",
    ok: true,
    g2,
    evidenceHash,
    reportPath: path.relative(REPO_ROOT, targetReportPath),
    reportFullPath: targetReportPath,
    repair: {
      status: repairResult.status,
      winner: repairResult.winner.expression,
      diffsFromOriginal: repairVsBase.changedCount,
    },
    searchControl: {
      sampledSurvivors: searchControl.sampledSurvivors,
      survivorsAfterReplay: searchControl.survivorsAfterReplay,
      counterexampleX: searchControl.counterexample.x,
      status: searchControl.status,
    },
    tests: [repairTest, adversarialTest],
  };
}

async function runG4({ offline, writeReport, compactReport }) {
  const g3 = offline
    ? { gate: "G3", ok: true, skippedLiveSolvers: true, reportFullPath: null }
    : await runG3({ offline: false, writeReport, compactReport });

  const expectedSources = {
    transitionHash: FROZEN_G1_HASHES.transitionSha256,
    lawsHash: FROZEN_G2_HASHES.lawsSha256,
    operationHash: FROZEN_G2_HASHES.operationSha256,
  };

  // 1. SDK read-only client check against the FRESH live G3 report artifact (not a stale fixture)
  const liveReportPath = g3.reportFullPath ?? getDefaultRecordedReportPath();
  const sdk = createLedgerInspectionClient();
  const opened = sdk.openReport(liveReportPath, {
    requireLiveEvidence: true,
    expectedSources,
  });
  assert.equal(opened.ok, true, `SDK openReport on fresh G3 report failed: ${JSON.stringify(opened)}`);
  const h = opened.handle;
  try {
    const revBase = await sdk.selectRevision(h, "base");
    const revM1 = await sdk.selectRevision(h, "M1");
    const revRepaired = await sdk.selectRevision(h, "repaired");
    assert.equal(revBase.ok, true);
    assert.equal(revM1.ok, true);
    assert.equal(revRepaired.ok, true);

    const replayBase = await sdk.replayCase(h, "base", FIRST_CHANGED_TUPLE);
    const replayM1 = await sdk.replayCase(h, "M1", FIRST_CHANGED_TUPLE);
    const replayRep = await sdk.replayCase(h, "repaired", FIRST_CHANGED_TUPLE);
    assert.equal(replayBase.observation.creditAfter, 1);
    assert.equal(replayM1.observation.creditAfter, 0);
    assert.equal(replayRep.observation.creditAfter, 1);

    const cmpM1 = await sdk.compareRevisions(h, "base", "M1");
    const cmpRep = await sdk.compareRevisions(h, "base", "repaired");
    assert.equal(cmpM1.changedCount, EXPECTED_ORACLE_COUNTS.M1Changed);
    assert.equal(cmpRep.changedCount, 0);

    const lawM1 = sdk.inspectLaw(h, "L2-conservation", { revisionId: "M1" });
    assert.equal(lawM1.ok, true);
    assert.ok(lawM1.evidence.some((e) => e.grade === "replayed-counterexample"));
  } finally {
    sdk.closeSession(h);
  }

  // 2. Separate backward-compatibility check on committed recorded-run.json fixture
  const fixturePath = getDefaultRecordedReportPath();
  if (path.resolve(fixturePath) !== path.resolve(liveReportPath)) {
    const compatOpened = sdk.openReport(fixturePath, {
      requireLiveEvidence: true,
      expectedSources,
    });
    assert.equal(compatOpened.ok, true, `Committed fixture backward-compat check failed: ${JSON.stringify(compatOpened)}`);
    sdk.closeSession(compatOpened.handle);
  }

  // 3. SDK & generic two-domain evidence engine tests
  const sdkTest = runNodeTest("examples/verified-ledger/sdk/sdk.test.mjs");
  const twoDomainTest = runNodeTest("examples/verified-ledger/evidence/two-domain.test.mjs");

  return {
    gate: "G4",
    ok: true,
    g3,
    reportFullPath: liveReportPath,
    reportPath: path.relative(REPO_ROOT, liveReportPath),
    evidenceHash: opened.evidenceHash,
    tests: [sdkTest, twoDomainTest],
  };
}

async function runG5({ offline, writeReport, compactReport }) {
  if (offline) {
    throw new Error("Gate G5 requires live native solvers, cold reproduction, and independent audit; cannot pass in --offline mode.");
  }
  const g4 = await runG4({ offline: false, writeReport, compactReport });

  // 1. Cold reproduction deterministic control + packed consumer check (5A)
  const cold = await runColdReproduction();
  assert.equal(cold.ok, true, "Cold reproduction (5A) must pass");
  assert.equal(cold.kind, "deterministic-control");
  assert.equal(cold.comparativeClaims, false);

  // 2. Independent Z3/Lean/counts evidence audit (5B) against the FRESH G3 artifact
  const audit = await runEvidenceAudit({ reportPath: g4.reportFullPath });
  assert.equal(audit.ok, true, "Independent evidence audit (5B) on fresh G3 artifact must pass");
  assert.equal(audit.headlineFalsified, false, "Headline must not be falsified");

  // 3. Separate backward-compatibility digest check on committed recorded-run.json fixture
  const fixturePath = getDefaultRecordedReportPath();
  if (path.resolve(fixturePath) !== path.resolve(g4.reportFullPath)) {
    const fixtureAudit = verifyDigestsAndReport({
      reportPath: fixturePath,
      allowCrossPlatformToolVersions: true,
    });
    assert.equal(fixtureAudit.ok, true, "Committed recorded-run.json backward-compat audit must pass");
  }

  // 4. W5 unit tests
  const reproduceTest = runNodeTest("examples/verified-ledger/reproduce/reproduce.test.mjs");
  const auditTest = runNodeTest("examples/verified-ledger/audit/audit.test.mjs");

  return {
    gate: "G5",
    ok: true,
    g4,
    cold: { ok: cold.ok, kind: cold.kind, comparativeClaims: cold.comparativeClaims },
    audit: {
      ok: audit.ok,
      reportPath: g4.reportPath,
      headlineFalsified: audit.headlineFalsified,
      claimsEstablished: audit.claimsEstablished,
      claimsNotEstablished: audit.claimsNotEstablished,
    },
    tests: [reproduceTest, auditTest],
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
      console.log("  Report schema     (0C): ok (schema.test.mjs)");
      console.log("  Evidence engine   (P0): ok (two-domain live Z3 + Lean + strict binding)");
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

  if (targetGate === "G3") {
    const result = await runG3(opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log("Baseline        350 cases    50 accepted    300 rejected");
      console.log(`Runtime parity  ${result.g2.crossPathDiffs} differences across 4 revisions × 350 cases`);
      console.log(`M1 lost cent    ${result.g2.revisions.M1.changedCount} changes   conservation refuted and replayed`);
      console.log(`M2 equality     ${result.g2.revisions.M2.changedCount} changes   eligibility refuted and replayed`);
      console.log(`M3 wrong amount ${result.g2.revisions.M3.changedCount} changes   conservation holds, exact amount refuted`);
      console.log(`Repair          ${result.repair.diffsFromOriginal} differences from the original on 350 cases`);
      console.log(`Search control  ${result.searchControl.sampledSurvivors} sampled survivor, ${result.searchControl.survivorsAfterReplay} after replay at x = ${result.searchControl.counterexampleX}`);
      console.log(`Solvers         z3=${result.g2.solverVersions["z3-cli"] ?? "unknown"} | lean=${result.g2.solverVersions["lean"] ?? "unknown"}`);
      console.log(`Evidence        ${result.reportPath} (${result.evidenceHash})`);
    }
    return;
  }

  if (targetGate === "G4") {
    const result = await runG4(opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log("Gate G4 PASSED");
      console.log(`  Evidence hash   : ${result.evidenceHash} (${result.reportPath})`);
      console.log("  SDK & Engine    : fresh G3 handoff + two-domain evidence engine verified");
    }
    return;
  }

  if (targetGate === "G5") {
    const result = await runG5(opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log("Gate G5 PASSED");
      console.log(`  Evidence hash   : ${result.g4.evidenceHash}`);
      console.log(`  Cold control    : ${result.cold.kind} (ok, comparativeClaims=${result.cold.comparativeClaims})`);
      console.log(`  Evidence audit  : ok (headlineFalsified=${result.audit.headlineFalsified}, independent Z3+Lean+counts verified)`);
      console.log("  Not established : " + result.audit.claimsNotEstablished.length + " documented limits");
    }
    return;
  }

  throw new Error(`Unknown gate ${targetGate}.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
