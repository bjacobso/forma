/**
 * Card 2C · Observation comparison, corpus law applicability, and evidence
 * consistency checks for examples/verified-ledger.
 */

import { DOMAIN_BOUNDS, LAW_IDS } from "../contract.ts";
import {
  EVIDENCE_GRADES,
  INCONCLUSIVE_GRADES,
  PROOF_GRADES,
} from "../fixtures/report/schema.mjs";

const REJECTED_OUTCOMES = new Set(["SameAccount", "InvalidAmount", "InsufficientFunds"]);

export class CompareError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "CompareError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

function normalizeZero(n) {
  return Object.is(n, -0) ? 0 : n;
}

function numbersEqual(a, b) {
  return Object.is(normalizeZero(a), normalizeZero(b));
}

function arraysEqualOrdered(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (!numbersEqual(a[i], b[i])) {
      return false;
    }
  }
  return true;
}

function hostCallsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    Object.is(a.attemptedPosts, b.attemptedPosts) &&
    Object.is(a.committedPosts, b.committedPosts) &&
    arraysEqualOrdered(a.deltas, b.deltas)
  );
}

/**
 * Compares two aligned arrays of normalized TransferObservation objects across
 * every normalized field: outcome, debitAfter, creditAfter, ordered postings,
 * and hostCalls.
 */
export function compareObservationLists(baselineObs, candidateObs) {
  if (!Array.isArray(baselineObs) || !Array.isArray(candidateObs)) {
    throw new CompareError(
      "INVALID_OBSERVATION_LIST",
      "compareObservationLists expects two arrays of observations.",
    );
  }
  if (baselineObs.length !== candidateObs.length) {
    throw new CompareError(
      "OBSERVATION_LENGTH_MISMATCH",
      `Observation length mismatch: baseline has ${baselineObs.length}, candidate has ${candidateObs.length}.`,
      { baselineLength: baselineObs.length, candidateLength: candidateObs.length },
    );
  }

  const diffs = [];
  for (let i = 0; i < baselineObs.length; i++) {
    const base = baselineObs[i];
    const cand = candidateObs[i];
    if (!base || !cand || base.key !== cand.key) {
      throw new CompareError(
        "OBSERVATION_KEY_MISMATCH",
        `Observation key mismatch at index ${i}: baseline "${base?.key}" vs candidate "${cand?.key}".`,
        { index: i, baselineKey: base?.key, candidateKey: cand?.key },
      );
    }

    const fields = [];
    if (!Object.is(base.outcome, cand.outcome)) fields.push("outcome");
    if (!numbersEqual(base.debitAfter, cand.debitAfter)) fields.push("debitAfter");
    if (!numbersEqual(base.creditAfter, cand.creditAfter)) fields.push("creditAfter");
    if (!arraysEqualOrdered(base.postings, cand.postings)) fields.push("postings");
    if (!hostCallsEqual(base.hostCalls, cand.hostCalls)) fields.push("hostCalls");

    if (fields.length > 0) {
      diffs.push(
        Object.freeze({
          index: i,
          key: base.key,
          input: base.input,
          fields: Object.freeze(fields),
          baseline: base,
          candidate: cand,
        }),
      );
    }
  }

  return Object.freeze({
    total: baselineObs.length,
    changedCount: diffs.length,
    firstDiff: diffs.length > 0 ? diffs[0] : null,
    diffs: Object.freeze(diffs),
  });
}

/**
 * Verifies 0 cross-path differences between Forma evaluator observations and
 * generated Effect TypeScript observations supplied by the integration runner.
 */
export function compareInterpreters(evaluatorObs, effectObs) {
  const cmp = compareObservationLists(evaluatorObs, effectObs);
  return Object.freeze({
    ok: cmp.changedCount === 0,
    total: cmp.total,
    crossPathDiffs: cmp.changedCount,
    firstDiff: cmp.firstDiff,
    diffs: cmp.diffs,
  });
}

/**
 * Computes exact per-law applicability counts on the corpus for L1-L5 and
 * verifies that every law has at least 1 runtime hit.
 *
 * On the canonical 350-case baseline corpus:
 *   L1: 350 (all admitted-domain cases)
 *   L2:  50 (accepted cases — conservation & zero-sum postings)
 *   L3:  50 (accepted cases — exact amount deltas)
 *   L4:  50 (accepted cases — single-step balance bounds)
 *   L5: 300 (rejected cases — balance preservation)
 */
export function computeCorpusLawApplicability(observations) {
  if (!Array.isArray(observations)) {
    throw new CompareError(
      "INVALID_OBSERVATION_LIST",
      "computeCorpusLawApplicability expects an array of observations.",
    );
  }

  const acc = {};
  for (const lawId of LAW_IDS) {
    acc[lawId] = {
      lawId,
      applicableCount: 0,
      satisfiedCount: 0,
      violatedCount: 0,
      firstViolationKey: null,
    };
  }

  function record(lawId, satisfied, key) {
    const entry = acc[lawId];
    entry.applicableCount += 1;
    if (satisfied) {
      entry.satisfiedCount += 1;
    } else {
      entry.violatedCount += 1;
      if (entry.firstViolationKey === null) {
        entry.firstViolationKey = key;
      }
    }
  }

  for (const obs of observations) {
    if (!obs || !obs.input || obs.outcome === "BoundaryDiagnostic") {
      continue;
    }
    const { debitBefore: a, creditBefore: b, amount: n, sameAccount: s } = obs.input;
    const isSuccess = obs.outcome === "Success";
    const isRejected = REJECTED_OUTCOMES.has(obs.outcome);

    // L1: Success iff distinct accounts and 0 < n <= a
    const expectedSuccess = s === false && n > 0 && n <= a;
    record("L1", isSuccess === expectedSuccess, obs.key);

    if (isSuccess) {
      const initialSum = a + b;
      const finalSum = obs.debitAfter + obs.creditAfter;
      const postingSum = Array.isArray(obs.postings)
        ? obs.postings.reduce((sum, d) => sum + d, 0)
        : Number.NaN;

      // L2: On success, final sum equals initial sum and postings sum to zero
      record("L2", finalSum === initialSum && postingSum === 0, obs.key);

      // L3: On success, debit decreases by n, credit increases by n, postings === [-n, +n]
      const exactDeltas =
        obs.debitAfter === a - n &&
        obs.creditAfter === b + n &&
        Array.isArray(obs.postings) &&
        obs.postings.length === 2 &&
        numbersEqual(obs.postings[0], -n) &&
        numbersEqual(obs.postings[1], n);
      record("L3", exactDeltas, obs.key);

      // L4: On success, both balances are nonnegative and within single-step bounds
      const inRange =
        obs.debitAfter >= DOMAIN_BOUNDS.minBalance &&
        obs.debitAfter <= DOMAIN_BOUNDS.maxSingleStepBalance &&
        obs.creditAfter >= DOMAIN_BOUNDS.minBalance &&
        obs.creditAfter <= DOMAIN_BOUNDS.maxSingleStepBalance;
      record("L4", inRange, obs.key);
    }

    if (isRejected) {
      // L5: Rejection preserves both balances
      record("L5", obs.debitAfter === a && obs.creditAfter === b, obs.key);
    }
  }

  const byLaw = {};
  const unreachedLaws = [];
  for (const lawId of LAW_IDS) {
    const entry = acc[lawId];
    if (entry.applicableCount < 1) {
      unreachedLaws.push(lawId);
    }
    byLaw[lawId] = Object.freeze({
      ...entry,
      reached: entry.applicableCount >= 1,
    });
  }

  const allLawsHit = unreachedLaws.length === 0;
  return Object.freeze({
    ok: observations.length > 0 && allLawsHit,
    totalCases: observations.length,
    allLawsHit,
    unreachedLaws: Object.freeze(unreachedLaws),
    byLaw: Object.freeze(byLaw),
  });
}

/**
 * Validates that law evidence is non-empty, uses recognized grades, and never
 * contains both a proof grade (z3-unsat / lean-checked) and a
 * replayed-counterexample for the same obligation.
 */
export function checkEvidenceConsistency(lawEvidence) {
  const errors = [];
  const contradictions = [];

  if (!Array.isArray(lawEvidence) || lawEvidence.length === 0) {
    errors.push(
      Object.freeze({
        code: "EMPTY_EVIDENCE",
        message: "lawEvidence must be a non-empty array; empty evidence never passes.",
      }),
    );
    return Object.freeze({
      ok: false,
      status: "empty",
      errors: Object.freeze(errors),
      contradictions: Object.freeze(contradictions),
      obligationCount: 0,
    });
  }

  const gradesByObligation = new Map();
  let hasInconclusive = false;
  let hasProof = false;
  let hasCounterexample = false;

  for (let i = 0; i < lawEvidence.length; i++) {
    const row = lawEvidence[i];
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      errors.push(
        Object.freeze({
          code: "INVALID_LAW_EVIDENCE",
          message: `lawEvidence[${i}] must be an object.`,
        }),
      );
      continue;
    }
    if (typeof row.lawId !== "string" || row.lawId.length === 0) {
      errors.push(
        Object.freeze({
          code: "INVALID_LAW_EVIDENCE",
          message: `lawEvidence[${i}].lawId must be a non-empty string.`,
        }),
      );
      continue;
    }
    if (!EVIDENCE_GRADES.includes(row.grade)) {
      errors.push(
        Object.freeze({
          code: "UNKNOWN_EVIDENCE_GRADE",
          message: `Unrecognized evidence grade ${JSON.stringify(row.grade)} at lawEvidence[${i}].`,
        }),
      );
      continue;
    }

    if (PROOF_GRADES.includes(row.grade)) hasProof = true;
    if (INCONCLUSIVE_GRADES.includes(row.grade)) hasInconclusive = true;
    if (row.grade === "replayed-counterexample") hasCounterexample = true;

    const obligationId = row.obligationHash ?? row.obligationId ?? "default";
    const obligationKey = `${row.lawId}::${obligationId}`;
    if (!gradesByObligation.has(obligationKey)) {
      gradesByObligation.set(obligationKey, new Set());
    }
    gradesByObligation.get(obligationKey).add(row.grade);
  }

  for (const [obligationKey, grades] of gradesByObligation.entries()) {
    const proofGrades = PROOF_GRADES.filter((g) => grades.has(g));
    const hasReplayedCounterexample = grades.has("replayed-counterexample");
    if (proofGrades.length > 0 && hasReplayedCounterexample) {
      const contradiction = Object.freeze({
        obligationKey,
        proofGrades: Object.freeze(proofGrades),
        counterexampleGrade: "replayed-counterexample",
      });
      contradictions.push(contradiction);
      errors.push(
        Object.freeze({
          code: "CONTRADICTORY_EVIDENCE",
          message: `Contradictory proof (${proofGrades.join(", ")}) and replayed-counterexample for obligation ${obligationKey}.`,
          obligationKey,
        }),
      );
    }
  }

  const ok = errors.length === 0;
  let status = "consistent";
  if (contradictions.length > 0) {
    status = "contradictory";
  } else if (!ok) {
    status = "invalid";
  }

  return Object.freeze({
    ok,
    status,
    hasProof,
    hasCounterexample,
    hasInconclusive,
    obligationCount: gradesByObligation.size,
    errors: Object.freeze(errors),
    contradictions: Object.freeze(contradictions),
  });
}

/**
 * Produces a normalized, deterministic comparison summary for a revision,
 * combining baseline diffs, cross-path interpreter parity, corpus law
 * applicability, conservation violations, and evidence consistency status.
 */
export function summarizeRevisionComparison({
  revisionId,
  baseObservations,
  revisionObservations,
  evaluatorObservations,
  effectObservations,
  lawEvidence,
}) {
  const candidateObs = revisionObservations ?? evaluatorObservations;
  const baselineDiff = compareObservationLists(baseObservations, candidateObs);

  const interpreterComparison =
    evaluatorObservations !== undefined && effectObservations !== undefined
      ? compareInterpreters(evaluatorObservations, effectObservations)
      : null;

  const lawApplicability = computeCorpusLawApplicability(candidateObs);
  const conservationViolations = lawApplicability.byLaw.L2.violatedCount;

  const evidenceStatus =
    lawEvidence !== undefined
      ? checkEvidenceConsistency(lawEvidence)
      : Object.freeze({
          ok: true,
          status: "not-provided",
          hasProof: false,
          hasCounterexample: false,
          hasInconclusive: false,
          obligationCount: 0,
          errors: Object.freeze([]),
          contradictions: Object.freeze([]),
        });

  return Object.freeze({
    revisionId,
    total: baselineDiff.total,
    changedCount: baselineDiff.changedCount,
    firstDiff: baselineDiff.firstDiff,
    diffs: baselineDiff.diffs,
    conservationViolations,
    crossPathDiffs: interpreterComparison ? interpreterComparison.crossPathDiffs : 0,
    interpreterComparison,
    lawApplicability,
    evidenceStatus,
  });
}
