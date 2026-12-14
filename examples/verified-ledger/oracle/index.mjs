/**
 * Card 1A · Independent acceptance oracle for examples/verified-ledger.
 *
 * CRITICAL INVARIANT:
 * Zero imports of Forma (@forma-language/*), generated artifacts, candidate
 * functions, or solver code. Pure integer arithmetic, explicitly ordered
 * failure checks, and deep comparison of outcomes, balances, ordered postings,
 * and host calls.
 */

import { createHash } from "node:crypto";
import {
  DOMAIN_BOUNDS,
  EXPECTED_ORACLE_COUNTS,
  FIRST_CHANGED_TUPLE,
  GRID_SPEC,
  REVISION_IDS,
  formatCaseKey,
  validateDomainInput,
} from "../contract.ts";

const VALID_VARIANTS = new Set(REVISION_IDS);

function normalizeZero(n) {
  return n === 0 ? 0 : n;
}

function formatRawKey(raw) {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    return `(${String(raw.debitBefore)},${String(raw.creditBefore)},${String(raw.amount)},${String(raw.sameAccount)})`;
  }
  return `invalid:${String(raw)}`;
}

function arraysEqualOrdered(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) {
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
 * Enumerates a = 0..4, b = 0..4, n = -1..5, s = false,true in ascending order
 * with the rightmost dimension (sameAccount) varying fastest.
 * Yields exactly 350 unique frozen TransferInput objects.
 */
export function enumerateGrid() {
  const cases = [];
  for (const debitBefore of GRID_SPEC.debitBefore) {
    for (const creditBefore of GRID_SPEC.creditBefore) {
      for (const amount of GRID_SPEC.amount) {
        for (const sameAccount of GRID_SPEC.sameAccount) {
          cases.push(
            Object.freeze({
              debitBefore,
              creditBefore,
              amount,
              sameAccount,
            }),
          );
        }
      }
    }
  }
  return cases;
}

/**
 * Computes a deterministic sha256 digest over an ordered corpus of TransferInput tuples.
 */
export function computeCorpusDigest(cases) {
  const canonical = cases.map((c) => ({
    debitBefore: c.debitBefore,
    creditBefore: c.creditBefore,
    amount: c.amount,
    sameAccount: c.sameAccount,
  }));
  const hex = createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
  return `sha256:${hex}`;
}

/**
 * Independent reference evaluator for the single-step balanced transfer.
 *
 * Precedence:
 *   1. Domain validation -> BoundaryDiagnostic
 *   2. sameAccount === true -> SameAccount
 *   3. amount <= 0 -> InvalidAmount
 *   4. amount > debitBefore (or >= for M2) -> InsufficientFunds
 *   5. Otherwise -> Success (or HostRefusal when hostRefuses: true)
 */
export function evaluateOracle(rawInput, options = {}) {
  const { hostRefuses = false, variant = "base" } = options;

  if (!VALID_VARIANTS.has(variant)) {
    throw new Error(
      `Unknown oracle variant "${String(variant)}". Expected one of: ${REVISION_IDS.join(", ")}.`,
    );
  }

  const validation = validateDomainInput(rawInput);
  if (!validation.ok) {
    const isObj = typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput);
    const debitAfter = isObj && typeof rawInput.debitBefore === "number" ? rawInput.debitBefore : null;
    const creditAfter = isObj && typeof rawInput.creditBefore === "number" ? rawInput.creditBefore : null;
    return Object.freeze({
      key: formatRawKey(rawInput),
      input: rawInput,
      outcome: "BoundaryDiagnostic",
      reason: validation.reason,
      debitAfter,
      creditAfter,
      postings: Object.freeze([]),
      hostCalls: Object.freeze({
        attemptedPosts: 0,
        committedPosts: 0,
        deltas: Object.freeze([]),
      }),
    });
  }

  const input = Object.freeze({ ...validation.input });
  const { debitBefore: a, creditBefore: b, amount: n, sameAccount: s } = input;
  const key = formatCaseKey(input);

  const noCalls = Object.freeze({
    attemptedPosts: 0,
    committedPosts: 0,
    deltas: Object.freeze([]),
  });

  // 1. SameAccount
  if (s === true) {
    return Object.freeze({
      key,
      input,
      outcome: "SameAccount",
      debitAfter: a,
      creditAfter: b,
      postings: Object.freeze([]),
      hostCalls: noCalls,
    });
  }

  // 2. InvalidAmount
  if (n <= 0) {
    return Object.freeze({
      key,
      input,
      outcome: "InvalidAmount",
      debitAfter: a,
      creditAfter: b,
      postings: Object.freeze([]),
      hostCalls: noCalls,
    });
  }

  // 3. InsufficientFunds (M2 mutates > to >=)
  const insufficient = variant === "M2" ? n >= a : n > a;
  if (insufficient) {
    return Object.freeze({
      key,
      input,
      outcome: "InsufficientFunds",
      debitAfter: a,
      creditAfter: b,
      postings: Object.freeze([]),
      hostCalls: noCalls,
    });
  }

  // 4. Success arithmetic by variant
  let debitDelta;
  let creditDelta;
  let debitAfter;
  let creditAfter;

  if (variant === "M1") {
    // M1: credit n - 1 instead of n on success
    debitDelta = normalizeZero(-n);
    creditDelta = normalizeZero(n - 1);
    debitAfter = a - n;
    creditAfter = b + (n - 1);
  } else if (variant === "M3") {
    // M3: both posting magnitudes n - 1 on success, guards unchanged
    const moved = n - 1;
    debitDelta = normalizeZero(-moved);
    creditDelta = normalizeZero(moved);
    debitAfter = a - moved;
    creditAfter = b + moved;
  } else {
    // base and M2 (when accepted)
    debitDelta = normalizeZero(-n);
    creditDelta = normalizeZero(n);
    debitAfter = a - n;
    creditAfter = b + n;
  }

  const deltas = Object.freeze([debitDelta, creditDelta]);

  // Separate operational fault injection: HostRefusal
  if (hostRefuses === true) {
    return Object.freeze({
      key,
      input,
      outcome: "HostRefusal",
      debitAfter: a,
      creditAfter: b,
      postings: Object.freeze([]),
      hostCalls: Object.freeze({
        attemptedPosts: 1,
        committedPosts: 0,
        deltas,
      }),
    });
  }

  return Object.freeze({
    key,
    input,
    outcome: "Success",
    debitAfter,
    creditAfter,
    postings: deltas,
    hostCalls: Object.freeze({
      attemptedPosts: 1,
      committedPosts: 1,
      deltas,
    }),
  });
}

/**
 * Deeply compares two ordered arrays of TransferObservation values on:
 * outcome, debitAfter, creditAfter, ordered postings, and hostCalls.
 */
export function compareObservations(baselineObs, candidateObs) {
  if (!Array.isArray(baselineObs) || !Array.isArray(candidateObs)) {
    throw new Error("compareObservations expects two arrays of observations.");
  }
  if (baselineObs.length !== candidateObs.length) {
    throw new Error(
      `Observation length mismatch: baseline has ${baselineObs.length}, candidate has ${candidateObs.length}.`,
    );
  }

  const diffs = [];
  for (let i = 0; i < baselineObs.length; i++) {
    const base = baselineObs[i];
    const cand = candidateObs[i];
    if (base.key !== cand.key) {
      throw new Error(
        `Observation key mismatch at index ${i}: baseline "${base.key}" vs candidate "${cand.key}".`,
      );
    }

    const fields = [];
    if (!Object.is(base.outcome, cand.outcome)) fields.push("outcome");
    if (!Object.is(base.debitAfter, cand.debitAfter)) fields.push("debitAfter");
    if (!Object.is(base.creditAfter, cand.creditAfter)) fields.push("creditAfter");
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
    changedCount: diffs.length,
    firstDiff: diffs.length > 0 ? diffs[0] : null,
    diffs: Object.freeze(diffs),
  });
}

/**
 * Named edge cases outside the 350-case grid, reported separately so the 350
 * denominator stays fixed.
 */
export const NAMED_EDGE_CASES = Object.freeze([
  Object.freeze({
    name: "exact-upper-bounds",
    description: "Exact upper bound transfer (1_000_000, 0, 1_000_000, false)",
    input: Object.freeze({
      debitBefore: DOMAIN_BOUNDS.maxBalance,
      creditBefore: 0,
      amount: DOMAIN_BOUNDS.maxAmount,
      sameAccount: false,
    }),
    options: Object.freeze({}),
    expectedOutcome: "Success",
  }),
  Object.freeze({
    name: "credit-to-2000000",
    description: "Successful single-step credit reaching 2_000_000 (non-closure boundary)",
    input: Object.freeze({
      debitBefore: DOMAIN_BOUNDS.maxBalance,
      creditBefore: DOMAIN_BOUNDS.maxBalance,
      amount: DOMAIN_BOUNDS.maxAmount,
      sameAccount: false,
    }),
    options: Object.freeze({}),
    expectedOutcome: "Success",
  }),
  Object.freeze({
    name: "over-limit-balance",
    description: "Debit balance above maxBalance (1_000_001)",
    input: Object.freeze({
      debitBefore: DOMAIN_BOUNDS.maxBalance + 1,
      creditBefore: 0,
      amount: 1,
      sameAccount: false,
    }),
    options: Object.freeze({}),
    expectedOutcome: "BoundaryDiagnostic",
  }),
  Object.freeze({
    name: "over-limit-amount-positive",
    description: "Amount above maxAmount (1_000_001)",
    input: Object.freeze({
      debitBefore: DOMAIN_BOUNDS.maxBalance,
      creditBefore: 0,
      amount: DOMAIN_BOUNDS.maxAmount + 1,
      sameAccount: false,
    }),
    options: Object.freeze({}),
    expectedOutcome: "BoundaryDiagnostic",
  }),
  Object.freeze({
    name: "over-limit-amount-negative",
    description: "Amount below minAmount (-1_000_001)",
    input: Object.freeze({
      debitBefore: 100,
      creditBefore: 50,
      amount: DOMAIN_BOUNDS.minAmount - 1,
      sameAccount: false,
    }),
    options: Object.freeze({}),
    expectedOutcome: "BoundaryDiagnostic",
  }),
  Object.freeze({
    name: "fractional-amount",
    description: "Fractional amount (1.5) rejected at host boundary",
    input: Object.freeze({
      debitBefore: 100,
      creditBefore: 50,
      amount: 1.5,
      sameAccount: false,
    }),
    options: Object.freeze({}),
    expectedOutcome: "BoundaryDiagnostic",
  }),
  Object.freeze({
    name: "unsafe-integer-amount",
    description: "Unsafe integer (Number.MAX_SAFE_INTEGER + 1) rejected at host boundary",
    input: Object.freeze({
      debitBefore: 100,
      creditBefore: 50,
      amount: Number.MAX_SAFE_INTEGER + 1,
      sameAccount: false,
    }),
    options: Object.freeze({}),
    expectedOutcome: "BoundaryDiagnostic",
  }),
  Object.freeze({
    name: "invalid-boolean",
    description: 'Non-boolean sameAccount ("false") rejected at host boundary',
    input: Object.freeze({
      debitBefore: 100,
      creditBefore: 50,
      amount: 25,
      sameAccount: "false",
    }),
    options: Object.freeze({}),
    expectedOutcome: "BoundaryDiagnostic",
  }),
  Object.freeze({
    name: "host-refusal",
    description: "Valid transfer refused by host fault injection",
    input: Object.freeze({
      debitBefore: 100,
      creditBefore: 50,
      amount: 25,
      sameAccount: false,
    }),
    options: Object.freeze({ hostRefuses: true }),
    expectedOutcome: "HostRefusal",
  }),
]);

/**
 * One unseen valid transfer outside the 350-case grid for repair evaluation
 * after candidate ranking.
 */
export const UNSEEN_REPAIR_CASE = Object.freeze({
  name: "unseen-valid-repair-case",
  description: "Unseen valid transfer outside the 350-case grid for post-ranking repair verification",
  input: Object.freeze({
    debitBefore: 1250,
    creditBefore: 300,
    amount: 425,
    sameAccount: false,
  }),
  options: Object.freeze({}),
  expectedOutcome: "Success",
});

/**
 * Runs the complete independent oracle suite over the 350-case grid, computes
 * all counts independently, and asserts exact agreement with Section 3.
 */
export function runOracleSuite() {
  const cases = enumerateGrid();
  const uniqueKeys = new Set(cases.map((c) => formatCaseKey(c)));
  if (cases.length !== EXPECTED_ORACLE_COUNTS.total || uniqueKeys.size !== EXPECTED_ORACLE_COUNTS.total) {
    throw new Error(
      `Oracle grid size/uniqueness violation: length=${cases.length}, unique=${uniqueKeys.size}, expected=${EXPECTED_ORACLE_COUNTS.total}`,
    );
  }

  const corpusDigest = computeCorpusDigest(cases);

  const baseObs = cases.map((c) => evaluateOracle(c, { variant: "base" }));
  const m1Obs = cases.map((c) => evaluateOracle(c, { variant: "M1" }));
  const m2Obs = cases.map((c) => evaluateOracle(c, { variant: "M2" }));
  const m3Obs = cases.map((c) => evaluateOracle(c, { variant: "M3" }));

  const counts = {
    Success: 0,
    SameAccount: 0,
    InvalidAmount: 0,
    InsufficientFunds: 0,
  };
  for (const obs of baseObs) {
    if (!(obs.outcome in counts)) {
      throw new Error(`Unexpected baseline outcome "${obs.outcome}" for ${obs.key}`);
    }
    counts[obs.outcome] += 1;
  }

  const baseSelf = compareObservations(baseObs, baseObs);
  const diffM1 = compareObservations(baseObs, m1Obs);
  const diffM2 = compareObservations(baseObs, m2Obs);
  const diffM3 = compareObservations(baseObs, m3Obs);

  let m3ConservationViolations = 0;
  for (const obs of m3Obs) {
    if (obs.outcome === "Success") {
      const initialSum = obs.input.debitBefore + obs.input.creditBefore;
      const finalSum = obs.debitAfter + obs.creditAfter;
      const postingSum = obs.postings.reduce((acc, d) => acc + d, 0);
      if (finalSum !== initialSum || postingSum !== 0) {
        m3ConservationViolations += 1;
      }
    }
  }

  // Strictly verify computed counts against Section 3 (contract.ts)
  const checks = [
    ["Success", counts.Success, EXPECTED_ORACLE_COUNTS.Success],
    ["SameAccount", counts.SameAccount, EXPECTED_ORACLE_COUNTS.SameAccount],
    ["InvalidAmount", counts.InvalidAmount, EXPECTED_ORACLE_COUNTS.InvalidAmount],
    ["InsufficientFunds", counts.InsufficientFunds, EXPECTED_ORACLE_COUNTS.InsufficientFunds],
    ["baseSelfDiffs", baseSelf.changedCount, EXPECTED_ORACLE_COUNTS.baseSelfDiffs],
    ["M1Changed", diffM1.changedCount, EXPECTED_ORACLE_COUNTS.M1Changed],
    ["M2Changed", diffM2.changedCount, EXPECTED_ORACLE_COUNTS.M2Changed],
    ["M3Changed", diffM3.changedCount, EXPECTED_ORACLE_COUNTS.M3Changed],
    ["M3ConservationViolations", m3ConservationViolations, EXPECTED_ORACLE_COUNTS.M3ConservationViolations],
  ];
  for (const [label, actual, expected] of checks) {
    if (actual !== expected) {
      throw new Error(`Oracle Section 3 count mismatch for ${label}: actual=${actual}, expected=${expected}`);
    }
  }

  const expectedFirstKey = formatCaseKey(FIRST_CHANGED_TUPLE);
  for (const [label, diff] of [
    ["M1", diffM1],
    ["M2", diffM2],
    ["M3", diffM3],
  ]) {
    if (!diff.firstDiff || diff.firstDiff.key !== expectedFirstKey) {
      throw new Error(
        `Oracle first changed tuple mismatch for ${label}: actual=${diff.firstDiff?.key ?? "null"}, expected=${expectedFirstKey}`,
      );
    }
  }

  const namedEdgeCases = NAMED_EDGE_CASES.map((edge) => {
    const observation = evaluateOracle(edge.input, edge.options);
    if (observation.outcome !== edge.expectedOutcome) {
      throw new Error(
        `Named edge case "${edge.name}" mismatch: actual=${observation.outcome}, expected=${edge.expectedOutcome}`,
      );
    }
    return Object.freeze({
      name: edge.name,
      description: edge.description,
      expectedOutcome: edge.expectedOutcome,
      observation,
    });
  });

  const unseenRepairObservation = evaluateOracle(UNSEEN_REPAIR_CASE.input, UNSEEN_REPAIR_CASE.options);

  return Object.freeze({
    ok: true,
    totalCases: cases.length,
    corpusDigest,
    counts: Object.freeze(counts),
    m3ConservationViolations,
    comparisons: Object.freeze({
      baseSelf,
      M1: diffM1,
      M2: diffM2,
      M3: diffM3,
    }),
    namedEdgeCases: Object.freeze(namedEdgeCases),
    unseenRepairCase: Object.freeze({
      ...UNSEEN_REPAIR_CASE,
      observation: unseenRepairObservation,
    }),
    observations: Object.freeze({
      base: Object.freeze(baseObs),
      M1: Object.freeze(m1Obs),
      M2: Object.freeze(m2Obs),
      M3: Object.freeze(m3Obs),
    }),
  });
}
