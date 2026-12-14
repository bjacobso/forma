import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EXPECTED_ORACLE_COUNTS,
  FIRST_CHANGED_TUPLE,
  formatCaseKey,
} from "../contract.ts";
import { evaluateTransferBatch, loadTransitionSource } from "../evaluator/index.mjs";
import { enumerateGrid } from "../oracle/index.mjs";
import { buildAllRevisions } from "../revisions/index.mjs";
import {
  checkEvidenceConsistency,
  compareInterpreters,
  compareObservationLists,
  computeCorpusLawApplicability,
  summarizeRevisionComparison,
} from "./index.mjs";

const { source: BASE_SOURCE } = loadTransitionSource();
const EXPECTED_FIRST_KEY = formatCaseKey(FIRST_CHANGED_TUPLE);

function cloneObs(obs, overrides = {}) {
  return {
    ...obs,
    postings: [...obs.postings],
    hostCalls: {
      ...obs.hostCalls,
      deltas: [...obs.hostCalls.deltas],
    },
    ...overrides,
  };
}

describe("compare (Card 2C) — observation comparison, applicability, and evidence consistency", () => {
  it("compareObservationLists reports exact Section 3 diffs for base, M1, M2, M3", async () => {
    const grid = enumerateGrid();
    const revisions = buildAllRevisions(BASE_SOURCE);
    const baseEval = await evaluateTransferBatch(revisions.base.source, grid);
    const m1Eval = await evaluateTransferBatch(revisions.M1.source, grid);
    const m2Eval = await evaluateTransferBatch(revisions.M2.source, grid);
    const m3Eval = await evaluateTransferBatch(revisions.M3.source, grid);

    const selfCmp = compareObservationLists(baseEval.observations, baseEval.observations);
    assert.equal(selfCmp.total, 350);
    assert.equal(selfCmp.changedCount, 0);
    assert.equal(selfCmp.firstDiff, null);
    assert.deepEqual(selfCmp.diffs, []);

    const m1Cmp = compareObservationLists(baseEval.observations, m1Eval.observations);
    assert.equal(m1Cmp.total, 350);
    assert.equal(m1Cmp.changedCount, EXPECTED_ORACLE_COUNTS.M1Changed);
    assert.equal(m1Cmp.firstDiff.key, EXPECTED_FIRST_KEY);
    assert.ok(m1Cmp.firstDiff.fields.includes("creditAfter"));
    assert.ok(m1Cmp.firstDiff.fields.includes("postings"));
    assert.ok(m1Cmp.firstDiff.fields.includes("hostCalls"));

    const m2Cmp = compareObservationLists(baseEval.observations, m2Eval.observations);
    assert.equal(m2Cmp.changedCount, EXPECTED_ORACLE_COUNTS.M2Changed);
    assert.equal(m2Cmp.firstDiff.key, EXPECTED_FIRST_KEY);
    assert.ok(m2Cmp.firstDiff.fields.includes("outcome"));

    const m3Cmp = compareObservationLists(baseEval.observations, m3Eval.observations);
    assert.equal(m3Cmp.changedCount, EXPECTED_ORACLE_COUNTS.M3Changed);
    assert.equal(m3Cmp.firstDiff.key, EXPECTED_FIRST_KEY);
    assert.ok(m3Cmp.firstDiff.fields.includes("debitAfter"));
    assert.ok(m3Cmp.firstDiff.fields.includes("creditAfter"));
    assert.ok(m3Cmp.firstDiff.fields.includes("postings"));
  });

  it("compareInterpreters verifies 0 diffs on parity and detects subtle cross-path discrepancies", async () => {
    const grid = enumerateGrid();
    const baseEval = await evaluateTransferBatch(BASE_SOURCE, grid);
    const evaluatorObs = baseEval.observations;
    const effectObsParity = evaluatorObs.map((obs) => cloneObs(obs));

    const parity = compareInterpreters(evaluatorObs, effectObsParity);
    assert.equal(parity.ok, true);
    assert.equal(parity.total, 350);
    assert.equal(parity.crossPathDiffs, 0);
    assert.equal(parity.firstDiff, null);

    // 1. Flipped posting order [+n, -n] vs [-n, +n]
    const firstSuccessIdx = evaluatorObs.findIndex((o) => o.outcome === "Success");
    const flippedPostings = evaluatorObs.map((obs, idx) =>
      idx === firstSuccessIdx
        ? cloneObs(obs, {
            postings: [obs.postings[1], obs.postings[0]],
            hostCalls: {
              ...obs.hostCalls,
              deltas: [obs.hostCalls.deltas[1], obs.hostCalls.deltas[0]],
            },
          })
        : cloneObs(obs),
    );
    const flippedRes = compareInterpreters(evaluatorObs, flippedPostings);
    assert.equal(flippedRes.ok, false);
    assert.equal(flippedRes.crossPathDiffs, 1);
    assert.equal(flippedRes.firstDiff.key, evaluatorObs[firstSuccessIdx].key);
    assert.ok(flippedRes.firstDiff.fields.includes("postings"));
    assert.ok(flippedRes.firstDiff.fields.includes("hostCalls"));

    // 2. Different hostCalls.attemptedPosts
    const diffHostCalls = evaluatorObs.map((obs, idx) =>
      idx === firstSuccessIdx
        ? cloneObs(obs, {
            hostCalls: {
              ...obs.hostCalls,
              attemptedPosts: 2,
            },
          })
        : cloneObs(obs),
    );
    const hostCallsRes = compareInterpreters(evaluatorObs, diffHostCalls);
    assert.equal(hostCallsRes.ok, false);
    assert.equal(hostCallsRes.crossPathDiffs, 1);
    assert.deepEqual(hostCallsRes.firstDiff.fields, ["hostCalls"]);

    // 3. Different failure tag on a rejected case
    const firstRejectedIdx = evaluatorObs.findIndex((o) => o.outcome === "SameAccount");
    const diffFailureTag = evaluatorObs.map((obs, idx) =>
      idx === firstRejectedIdx
        ? cloneObs(obs, { outcome: "InvalidAmount" })
        : cloneObs(obs),
    );
    const failureTagRes = compareInterpreters(evaluatorObs, diffFailureTag);
    assert.equal(failureTagRes.ok, false);
    assert.equal(failureTagRes.crossPathDiffs, 1);
    assert.deepEqual(failureTagRes.firstDiff.fields, ["outcome"]);
  });

  it("computeCorpusLawApplicability computes exact L1-L5 counts and rejects unreached laws", async () => {
    const grid = enumerateGrid();
    const baseEval = await evaluateTransferBatch(BASE_SOURCE, grid);
    const app = computeCorpusLawApplicability(baseEval.observations);

    assert.equal(app.ok, true);
    assert.equal(app.allLawsHit, true);
    assert.deepEqual(app.unreachedLaws, []);
    assert.equal(app.totalCases, 350);
    assert.equal(app.byLaw.L1.applicableCount, 350);
    assert.equal(app.byLaw.L2.applicableCount, 50);
    assert.equal(app.byLaw.L3.applicableCount, 50);
    assert.equal(app.byLaw.L4.applicableCount, 50);
    assert.equal(app.byLaw.L5.applicableCount, 300);

    // Degenerate corpus with 0 accepted cases must fail the runtime-hit requirement
    const rejectedOnly = baseEval.observations.filter((o) => o.outcome !== "Success");
    const unreachedAccepted = computeCorpusLawApplicability(rejectedOnly);
    assert.equal(unreachedAccepted.ok, false);
    assert.equal(unreachedAccepted.allLawsHit, false);
    assert.deepEqual(unreachedAccepted.unreachedLaws, ["L2", "L3", "L4"]);

    // Degenerate corpus with 0 rejected cases must flag L5 as unreached
    const acceptedOnly = baseEval.observations.filter((o) => o.outcome === "Success");
    const unreachedRejected = computeCorpusLawApplicability(acceptedOnly);
    assert.equal(unreachedRejected.ok, false);
    assert.deepEqual(unreachedRejected.unreachedLaws, ["L5"]);
  });

  it("checkEvidenceConsistency rejects contradictory proof + replayed-counterexample and empty evidence", () => {
    const obligationHash = "sha256:" + "a".repeat(64);

    // Consistent proof from both Z3 and Lean
    const consistent = checkEvidenceConsistency([
      { lawId: "L2", obligationHash, backend: "z3", grade: "z3-unsat" },
      { lawId: "L2", obligationHash, backend: "lean", grade: "lean-checked" },
    ]);
    assert.equal(consistent.ok, true);
    assert.equal(consistent.status, "consistent");
    assert.deepEqual(consistent.contradictions, []);

    // Contradictory: z3-unsat + replayed-counterexample on same obligation
    const contradictoryZ3 = checkEvidenceConsistency([
      { lawId: "L2", obligationHash, backend: "z3", grade: "z3-unsat" },
      { lawId: "L2", obligationHash, backend: "evaluator", grade: "replayed-counterexample" },
    ]);
    assert.equal(contradictoryZ3.ok, false);
    assert.equal(contradictoryZ3.status, "contradictory");
    assert.equal(contradictoryZ3.contradictions.length, 1);
    assert.equal(contradictoryZ3.errors[0].code, "CONTRADICTORY_EVIDENCE");

    // Contradictory: lean-checked + replayed-counterexample on same obligation
    const contradictoryLean = checkEvidenceConsistency([
      { lawId: "L2", obligationHash, backend: "lean", grade: "lean-checked" },
      { lawId: "L2", obligationHash, backend: "evaluator", grade: "replayed-counterexample" },
    ]);
    assert.equal(contradictoryLean.ok, false);
    assert.equal(contradictoryLean.status, "contradictory");
    assert.equal(contradictoryLean.errors[0].code, "CONTRADICTORY_EVIDENCE");

    // Empty evidence is rejected
    const empty = checkEvidenceConsistency([]);
    assert.equal(empty.ok, false);
    assert.equal(empty.errors[0].code, "EMPTY_EVIDENCE");
  });

  it("summarizeRevisionComparison produces normalized comparison summaries", async () => {
    const grid = enumerateGrid();
    const revisions = buildAllRevisions(BASE_SOURCE);
    const baseEval = await evaluateTransferBatch(revisions.base.source, grid);
    const m1Eval = await evaluateTransferBatch(revisions.M1.source, grid);
    const m3Eval = await evaluateTransferBatch(revisions.M3.source, grid);

    const obligationHash = "sha256:" + "b".repeat(64);
    const m1Summary = summarizeRevisionComparison({
      revisionId: "M1",
      baseObservations: baseEval.observations,
      revisionObservations: m1Eval.observations,
      evaluatorObservations: m1Eval.observations,
      effectObservations: m1Eval.observations.map((o) => cloneObs(o)),
      lawEvidence: [
        { lawId: "L2", obligationHash, backend: "z3", grade: "replayed-counterexample" },
      ],
    });

    assert.equal(m1Summary.revisionId, "M1");
    assert.equal(m1Summary.total, 350);
    assert.equal(m1Summary.changedCount, 50);
    assert.equal(m1Summary.firstDiff.key, EXPECTED_FIRST_KEY);
    assert.equal(m1Summary.crossPathDiffs, 0);
    assert.equal(m1Summary.lawApplicability.ok, true);
    assert.equal(m1Summary.lawApplicability.byLaw.L1.applicableCount, 350);
    assert.equal(m1Summary.lawApplicability.byLaw.L2.applicableCount, 50);
    assert.equal(m1Summary.lawApplicability.byLaw.L5.applicableCount, 300);
    assert.equal(m1Summary.evidenceStatus.ok, true);
    assert.equal(m1Summary.conservationViolations, 50);

    const m3Summary = summarizeRevisionComparison({
      revisionId: "M3",
      baseObservations: baseEval.observations,
      revisionObservations: m3Eval.observations,
      evaluatorObservations: m3Eval.observations,
      effectObservations: m3Eval.observations.map((o) => cloneObs(o)),
      lawEvidence: [
        { lawId: "L2", obligationHash, backend: "z3", grade: "z3-unsat" },
        { lawId: "L3", obligationHash: "sha256:" + "c".repeat(64), backend: "z3", grade: "replayed-counterexample" },
      ],
    });
    assert.equal(m3Summary.changedCount, 50);
    assert.equal(m3Summary.conservationViolations, 0);
    assert.equal(m3Summary.evidenceStatus.ok, true);

    // Contradictory evidence surfaces in summarizeRevisionComparison
    const contradictorySummary = summarizeRevisionComparison({
      revisionId: "M1",
      baseObservations: baseEval.observations,
      revisionObservations: m1Eval.observations,
      lawEvidence: [
        { lawId: "L2", obligationHash, backend: "z3", grade: "z3-unsat" },
        { lawId: "L2", obligationHash, backend: "evaluator", grade: "replayed-counterexample" },
      ],
    });
    assert.equal(contradictorySummary.evidenceStatus.ok, false);
    assert.equal(contradictorySummary.evidenceStatus.status, "contradictory");
  });

  it("compareObservationLists rejects mismatched lengths and misaligned keys", async () => {
    const grid = enumerateGrid();
    const baseEval = await evaluateTransferBatch(BASE_SOURCE, grid.slice(0, 4));

    assert.throws(
      () => compareObservationLists(baseEval.observations, baseEval.observations.slice(0, 3)),
      (err) => err && err.code === "OBSERVATION_LENGTH_MISMATCH",
    );

    const swapped = [
      baseEval.observations[1],
      baseEval.observations[0],
      baseEval.observations[2],
      baseEval.observations[3],
    ];
    assert.throws(
      () => compareObservationLists(baseEval.observations, swapped),
      (err) => err && err.code === "OBSERVATION_KEY_MISMATCH",
    );
  });
});
