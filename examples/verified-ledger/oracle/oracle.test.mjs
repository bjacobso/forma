import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  EXPECTED_ORACLE_COUNTS,
  FIRST_CHANGED_TUPLE,
  formatCaseKey,
} from "../contract.ts";
import {
  NAMED_EDGE_CASES,
  UNSEEN_REPAIR_CASE,
  compareObservations,
  computeCorpusDigest,
  enumerateGrid,
  evaluateOracle,
  runOracleSuite,
} from "./index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("Card 1A · Independent oracle", () => {
  describe("enumerateGrid and computeCorpusDigest", () => {
    it("enumerates exactly 350 unique cases in ascending order with rightmost dimension varying fastest", () => {
      const cases = enumerateGrid();
      assert.equal(cases.length, 350);

      const keys = new Set(cases.map((c) => formatCaseKey(c)));
      assert.equal(keys.size, 350);

      // First few tuples verify rightmost dimension (sameAccount) varies fastest
      assert.deepEqual(cases[0], { debitBefore: 0, creditBefore: 0, amount: -1, sameAccount: false });
      assert.deepEqual(cases[1], { debitBefore: 0, creditBefore: 0, amount: -1, sameAccount: true });
      assert.deepEqual(cases[2], { debitBefore: 0, creditBefore: 0, amount: 0, sameAccount: false });
      assert.deepEqual(cases[3], { debitBefore: 0, creditBefore: 0, amount: 0, sameAccount: true });

      // Last tuple
      assert.deepEqual(cases[349], { debitBefore: 4, creditBefore: 4, amount: 5, sameAccount: true });
    });

    it("produces a deterministic sha256 corpus digest that changes if order or content changes", () => {
      const casesA = enumerateGrid();
      const casesB = enumerateGrid();
      const digestA = computeCorpusDigest(casesA);
      const digestB = computeCorpusDigest(casesB);

      assert.match(digestA, /^sha256:[0-9a-f]{64}$/);
      assert.equal(digestA, digestB);

      const swapped = [...casesA];
      [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
      const swappedDigest = computeCorpusDigest(swapped);
      assert.notEqual(swappedDigest, digestA);
    });
  });

  describe("evaluateOracle", () => {
    it("enforces explicit failure precedence: BoundaryDiagnostic > SameAccount > InvalidAmount > InsufficientFunds > Success", () => {
      // Malformed/out-of-domain wins over SameAccount & InvalidAmount
      const boundary = evaluateOracle({ debitBefore: -1, creditBefore: 0, amount: 0, sameAccount: true });
      assert.equal(boundary.outcome, "BoundaryDiagnostic");
      assert.deepEqual(boundary.postings, []);
      assert.deepEqual(boundary.hostCalls, { attemptedPosts: 0, committedPosts: 0, deltas: [] });

      // SameAccount wins over InvalidAmount and InsufficientFunds
      const sameAccount = evaluateOracle({ debitBefore: 0, creditBefore: 0, amount: -1, sameAccount: true });
      assert.equal(sameAccount.outcome, "SameAccount");
      assert.equal(sameAccount.debitAfter, 0);
      assert.equal(sameAccount.creditAfter, 0);
      assert.deepEqual(sameAccount.postings, []);
      assert.deepEqual(sameAccount.hostCalls, { attemptedPosts: 0, committedPosts: 0, deltas: [] });

      // InvalidAmount wins over InsufficientFunds
      const invalidAmount = evaluateOracle({ debitBefore: 0, creditBefore: 5, amount: 0, sameAccount: false });
      assert.equal(invalidAmount.outcome, "InvalidAmount");
      assert.equal(invalidAmount.debitAfter, 0);
      assert.equal(invalidAmount.creditAfter, 5);
      assert.deepEqual(invalidAmount.postings, []);
      assert.deepEqual(invalidAmount.hostCalls, { attemptedPosts: 0, committedPosts: 0, deltas: [] });

      // InsufficientFunds
      const insufficient = evaluateOracle({ debitBefore: 2, creditBefore: 5, amount: 3, sameAccount: false });
      assert.equal(insufficient.outcome, "InsufficientFunds");
      assert.equal(insufficient.debitAfter, 2);
      assert.equal(insufficient.creditAfter, 5);
      assert.deepEqual(insufficient.postings, []);
      assert.deepEqual(insufficient.hostCalls, { attemptedPosts: 0, committedPosts: 0, deltas: [] });

      // Success (including equality n === a)
      const successEq = evaluateOracle({ debitBefore: 1, creditBefore: 0, amount: 1, sameAccount: false });
      assert.equal(successEq.outcome, "Success");
      assert.equal(successEq.debitAfter, 0);
      assert.equal(successEq.creditAfter, 1);
      assert.deepEqual(successEq.postings, [-1, 1]);
      assert.deepEqual(successEq.hostCalls, { attemptedPosts: 1, committedPosts: 1, deltas: [-1, 1] });
    });

    it("implements M1, M2, and M3 variants accurately on (1,0,1,false)", () => {
      const tuple = FIRST_CHANGED_TUPLE;

      const base = evaluateOracle(tuple, { variant: "base" });
      assert.equal(base.outcome, "Success");
      assert.equal(base.debitAfter, 0);
      assert.equal(base.creditAfter, 1);
      assert.deepEqual(base.postings, [-1, 1]);

      const m1 = evaluateOracle(tuple, { variant: "M1" });
      assert.equal(m1.outcome, "Success");
      assert.equal(m1.debitAfter, 0);
      assert.equal(m1.creditAfter, 0);
      assert.deepEqual(m1.postings, [-1, 0]);
      assert.deepEqual(m1.hostCalls, { attemptedPosts: 1, committedPosts: 1, deltas: [-1, 0] });

      const m2 = evaluateOracle(tuple, { variant: "M2" });
      assert.equal(m2.outcome, "InsufficientFunds");
      assert.equal(m2.debitAfter, 1);
      assert.equal(m2.creditAfter, 0);
      assert.deepEqual(m2.postings, []);
      assert.deepEqual(m2.hostCalls, { attemptedPosts: 0, committedPosts: 0, deltas: [] });

      const m3 = evaluateOracle(tuple, { variant: "M3" });
      assert.equal(m3.outcome, "Success");
      assert.equal(m3.debitAfter, 1);
      assert.equal(m3.creditAfter, 0);
      assert.deepEqual(m3.postings, [0, 0]);
      assert.deepEqual(m3.hostCalls, { attemptedPosts: 1, committedPosts: 1, deltas: [0, 0] });
    });

    it("models hostRefuses fault injection on valid transfers without affecting refusals or boundary errors", () => {
      const refused = evaluateOracle(
        { debitBefore: 100, creditBefore: 50, amount: 25, sameAccount: false },
        { hostRefuses: true },
      );
      assert.equal(refused.outcome, "HostRefusal");
      assert.equal(refused.debitAfter, 100);
      assert.equal(refused.creditAfter, 50);
      assert.deepEqual(refused.postings, []);
      assert.deepEqual(refused.hostCalls, { attemptedPosts: 1, committedPosts: 0, deltas: [-25, 25] });

      // Business refusal never attempts a host call even if hostRefuses is true
      const bizRefusal = evaluateOracle(
        { debitBefore: 10, creditBefore: 50, amount: 25, sameAccount: false },
        { hostRefuses: true },
      );
      assert.equal(bizRefusal.outcome, "InsufficientFunds");
      assert.deepEqual(bizRefusal.hostCalls, { attemptedPosts: 0, committedPosts: 0, deltas: [] });
    });

    it("rejects unknown variant names", () => {
      assert.throws(
        () => evaluateOracle({ debitBefore: 1, creditBefore: 0, amount: 1, sameAccount: false }, { variant: "M99" }),
        /Unknown oracle variant/,
      );
    });
  });

  describe("runOracleSuite and Section 3 counts", () => {
    it("matches every expected Section 3 count and first changed tuple independently", () => {
      const suite = runOracleSuite();
      assert.equal(suite.ok, true);
      assert.equal(suite.totalCases, EXPECTED_ORACLE_COUNTS.total);
      assert.equal(suite.counts.Success, EXPECTED_ORACLE_COUNTS.Success);
      assert.equal(suite.counts.SameAccount, EXPECTED_ORACLE_COUNTS.SameAccount);
      assert.equal(suite.counts.InvalidAmount, EXPECTED_ORACLE_COUNTS.InvalidAmount);
      assert.equal(suite.counts.InsufficientFunds, EXPECTED_ORACLE_COUNTS.InsufficientFunds);

      assert.equal(suite.comparisons.baseSelf.changedCount, EXPECTED_ORACLE_COUNTS.baseSelfDiffs);
      assert.equal(suite.comparisons.baseSelf.firstDiff, null);

      const expectedFirstKey = formatCaseKey(FIRST_CHANGED_TUPLE);
      assert.equal(suite.comparisons.M1.changedCount, EXPECTED_ORACLE_COUNTS.M1Changed);
      assert.equal(suite.comparisons.M1.firstDiff.key, expectedFirstKey);

      assert.equal(suite.comparisons.M2.changedCount, EXPECTED_ORACLE_COUNTS.M2Changed);
      assert.equal(suite.comparisons.M2.firstDiff.key, expectedFirstKey);

      assert.equal(suite.comparisons.M3.changedCount, EXPECTED_ORACLE_COUNTS.M3Changed);
      assert.equal(suite.comparisons.M3.firstDiff.key, expectedFirstKey);
      assert.equal(suite.m3ConservationViolations, EXPECTED_ORACLE_COUNTS.M3ConservationViolations);
    });
  });

  describe("NAMED_EDGE_CASES and UNSEEN_REPAIR_CASE", () => {
    it("covers all required named edge cases separately from the 350 grid", () => {
      const byName = new Map(NAMED_EDGE_CASES.map((c) => [c.name, c]));
      const requiredNames = [
        "exact-upper-bounds",
        "credit-to-2000000",
        "over-limit-balance",
        "over-limit-amount-positive",
        "over-limit-amount-negative",
        "fractional-amount",
        "unsafe-integer-amount",
        "invalid-boolean",
        "host-refusal",
      ];
      for (const name of requiredNames) {
        assert.ok(byName.has(name), `Missing required named edge case: ${name}`);
      }

      for (const edge of NAMED_EDGE_CASES) {
        const obs = evaluateOracle(edge.input, edge.options);
        assert.equal(obs.outcome, edge.expectedOutcome, `Edge case ${edge.name} outcome mismatch`);
      }

      const creditMax = evaluateOracle(byName.get("credit-to-2000000").input);
      assert.equal(creditMax.debitAfter, 0);
      assert.equal(creditMax.creditAfter, 2_000_000);
      assert.deepEqual(creditMax.postings, [-1_000_000, 1_000_000]);
    });

    it("provides an unseen valid repair case outside the 350 grid", () => {
      const gridKeys = new Set(enumerateGrid().map((c) => formatCaseKey(c)));
      const unseenKey = formatCaseKey(UNSEEN_REPAIR_CASE.input);
      assert.equal(gridKeys.has(unseenKey), false, "UNSEEN_REPAIR_CASE must be outside the 350 grid");

      const obs = evaluateOracle(UNSEEN_REPAIR_CASE.input);
      assert.equal(obs.outcome, "Success");
      assert.equal(obs.debitAfter, UNSEEN_REPAIR_CASE.input.debitBefore - UNSEEN_REPAIR_CASE.input.amount);
      assert.equal(obs.creditAfter, UNSEEN_REPAIR_CASE.input.creditBefore + UNSEEN_REPAIR_CASE.input.amount);
    });
  });

  describe("negative controls", () => {
    it("detects corrupted observations in outcome, balances, postings order, and hostCalls", () => {
      const cases = enumerateGrid();
      const baseline = cases.map((c) => evaluateOracle(c));

      // 1. Corrupt outcome
      const badOutcome = baseline.map((obs, i) => (i === 10 ? { ...obs, outcome: "SameAccount" } : obs));
      const diffOutcome = compareObservations(baseline, badOutcome);
      assert.equal(diffOutcome.changedCount, 1);
      assert.equal(diffOutcome.firstDiff.index, 10);
      assert.ok(diffOutcome.firstDiff.fields.includes("outcome"));

      // 2. Corrupt posting order on a Success case
      const successIdx = baseline.findIndex((obs) => obs.outcome === "Success");
      assert.ok(successIdx >= 0);
      const badOrder = baseline.map((obs, i) =>
        i === successIdx ? { ...obs, postings: [obs.postings[1], obs.postings[0]] } : obs,
      );
      const diffOrder = compareObservations(baseline, badOrder);
      assert.equal(diffOrder.changedCount, 1);
      assert.equal(diffOrder.firstDiff.index, successIdx);
      assert.ok(diffOrder.firstDiff.fields.includes("postings"));

      // 3. Corrupt hostCalls committedPosts
      const badHost = baseline.map((obs, i) =>
        i === successIdx
          ? { ...obs, hostCalls: { ...obs.hostCalls, committedPosts: 0 } }
          : obs,
      );
      const diffHost = compareObservations(baseline, badHost);
      assert.equal(diffHost.changedCount, 1);
      assert.ok(diffHost.firstDiff.fields.includes("hostCalls"));
    });

    it("contains zero @forma-language, generated artifact, or solver imports inside oracle/", () => {
      const files = readdirSync(__dirname).filter((f) => f.endsWith(".mjs") || f.endsWith(".js") || f.endsWith(".ts"));
      assert.ok(files.includes("index.mjs"));
      const forbiddenPattern =
        /from\s+["'](@forma-language\/|\.\.\/(evaluator|effect|proof|revisions|repair|probes))|import\(["']@forma-language\//;

      for (const file of files) {
        const content = readFileSync(path.join(__dirname, file), "utf8");
        assert.equal(
          forbiddenPattern.test(content),
          false,
          `Forbidden Forma/solver/artifact import detected in oracle/${file}`,
        );
      }
    });
  });
});
