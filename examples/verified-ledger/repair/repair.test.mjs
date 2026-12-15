import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { FROZEN_G1_HASHES, FROZEN_G2_HASHES, LAW_IDS } from "../contract.ts";
import { evaluateTransfer, evaluateTransferBatch, loadTransitionSource } from "../evaluator/index.mjs";
import { compileAndLoadTransfer } from "../effect/index.mjs";
import { compareInterpreters, compareObservationLists } from "../compare/index.mjs";
import { buildRevision } from "../revisions/index.mjs";
import {
  NAMED_EDGE_CASES,
  UNSEEN_REPAIR_CASE,
  enumerateGrid,
  evaluateOracle,
} from "../oracle/index.mjs";

import {
  REPAIR_GRAMMAR,
  RepairError,
  applyRepairPatch,
  searchM1Repair,
} from "./index.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPAIR_INDEX_PATH = resolve(__dirname, "./index.mjs");

function sha256Digest(text) {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

describe("Card 3B · Ledger repair (M1)", () => {
  const baseTransition = loadTransitionSource();
  const m1 = buildRevision(baseTransition.source, "M1");

  test("negative control: repair/index.mjs has zero imports or references to oracle or transition.lisp", () => {
    const sourceText = readFileSync(REPAIR_INDEX_PATH, "utf8");
    assert.doesNotMatch(sourceText, /\boracle\b/i, "repair/index.mjs must not import or reference oracle");
    assert.doesNotMatch(
      sourceText,
      /transition\.lisp/,
      "repair/index.mjs must not read or reference transition.lisp",
    );
    assert.doesNotMatch(
      sourceText,
      /UNSEEN_REPAIR_CASE/,
      "repair/index.mjs must not reference UNSEEN_REPAIR_CASE",
    );
  });

  test("REPAIR_GRAMMAR defines the M1 credit-delta neighbor grammar", () => {
    assert.equal(REPAIR_GRAMMAR.name, "m1-credit-delta-neighbors/v1");
    assert.equal(REPAIR_GRAMMAR.targetForm, "credit-delta");
    assert.deepEqual([...REPAIR_GRAMMAR.candidates], ["(- n 1)", "n", "(+ n 1)"]);
  });

  test("live Z3 + Lean repair search on M1 chooses n, rejects neighbors, and recovers all 350 grid cases + unseen case + HostRefusal", async () => {
    const result = await searchM1Repair(m1.source);

    assert.equal(result.status, "repaired");
    assert.ok(result.winner, "expected a winning candidate");
    assert.equal(result.winner.expression, "n");
    assert.equal(result.winner.grade, "supported");
    assert.deepEqual(result.winner.refutedLaws, []);
    assert.deepEqual(result.winner.inconclusiveLaws, []);
    assert.equal(result.winner.supportedLaws.length, 8);
    assert.equal(result.winner.crossPathCheck.checked, true);
    assert.equal(result.winner.crossPathCheck.ok, true);
    assert.equal(result.winner.crossPathCheck.crossPathDiffs, 0);

    // Verify all 5 law groups (L1..L5) are represented in supported evidence.
    const supportedGroups = new Set(
      result.winner.evidence
        .filter((e) => e.grade === "z3-unsat" || e.grade === "lean-checked")
        .map((e) => e.lawGroup),
    );
    for (const group of LAW_IDS) {
      assert.ok(supportedGroups.has(group), `expected law group ${group} to be supported`);
    }

    // Verify both neighbors are refuted on L2 and L3 with replayed counterexamples.
    assert.equal(result.candidates.length, 3);
    const minusOne = result.candidates.find((c) => c.expression === "(- n 1)");
    const plusOne = result.candidates.find((c) => c.expression === "(+ n 1)");
    assert.ok(minusOne, "expected (- n 1) candidate");
    assert.ok(plusOne, "expected (+ n 1) candidate");

    for (const broken of [minusOne, plusOne]) {
      assert.equal(broken.grade, "refuted", `expected ${broken.expression} to be refuted`);
      assert.ok(
        broken.refutedLaws.includes("L2-conservation"),
        `expected ${broken.expression} to be refuted on L2-conservation`,
      );
      assert.ok(
        broken.refutedLaws.includes("L3-exact-amounts"),
        `expected ${broken.expression} to be refuted on L3-exact-amounts`,
      );
      assert.ok(
        broken.replayedCounterexamples.length >= 2,
        `expected replayed counterexamples for ${broken.expression}`,
      );
    }

    // Verify patch binding metadata.
    const { patch } = result;
    assert.ok(patch, "expected a proposed patch");
    assert.equal(patch.brokenSourceSha256, m1.sha256);
    assert.equal(patch.lawsSha256, FROZEN_G2_HASHES.lawsSha256);
    assert.equal(patch.grammar.name, REPAIR_GRAMMAR.name);
    assert.equal(patch.targetForm, "credit-delta");
    assert.equal(patch.beforeText, "(- n 1)");
    assert.equal(patch.afterText, "n");
    assert.equal(patch.repairedSourceSha256, result.winner.sha256);
    assert.ok(patch.limits && typeof patch.limits.maxCandidates === "number");
    assert.ok(patch.span && Number.isInteger(patch.span.startOffset) && Number.isInteger(patch.span.endOffset));

    // Apply winning patch ONLY in memory in an isolated trial.
    const repairedSource = applyRepairPatch(m1.source, patch);
    assert.equal(sha256Digest(repairedSource), patch.repairedSourceSha256);

    // Ensure transition.lisp on disk was not modified.
    const transitionAfter = loadTransitionSource();
    assert.equal(`sha256:${transitionAfter.sha256}`, FROZEN_G1_HASHES.transitionSha256);

    // Post-ranking independent verification (ONLY in test, never in repair/index.mjs):
    // 1) All 350 grid cases on both evaluator and generated Effect vs base oracle.
    const grid = enumerateGrid();
    const oracleBaseObs = grid.map((c) => evaluateOracle(c, { variant: "base" }));
    const evalBatch = await evaluateTransferBatch(repairedSource, grid);

    const effectRunner = await compileAndLoadTransfer(repairedSource);
    try {
      const effectBatch = await effectRunner.runBatch(grid);

      const evalVsOracle = compareObservationLists(oracleBaseObs, evalBatch.observations);
      assert.equal(evalVsOracle.changedCount, 0, "repaired evaluator must match base oracle on all 350 grid cases");

      const effectVsOracle = compareObservationLists(oracleBaseObs, effectBatch.observations);
      assert.equal(effectVsOracle.changedCount, 0, "repaired Effect must match base oracle on all 350 grid cases");

      const crossPath = compareInterpreters(evalBatch.observations, effectBatch.observations);
      assert.equal(crossPath.ok, true);
      assert.equal(crossPath.crossPathDiffs, 0);

      // 2) Unseen repair case on both evaluator and generated Effect vs base oracle.
      const oracleUnseen = evaluateOracle(UNSEEN_REPAIR_CASE.input, UNSEEN_REPAIR_CASE.options);
      const evalUnseen = await evaluateTransfer(repairedSource, UNSEEN_REPAIR_CASE.input);
      const effectUnseen = await effectRunner.runTransfer(UNSEEN_REPAIR_CASE.input);

      assert.equal(compareObservationLists([oracleUnseen], [evalUnseen]).changedCount, 0);
      assert.equal(compareObservationLists([oracleUnseen], [effectUnseen]).changedCount, 0);

      // 3) HostRefusal fault injection on generated Effect vs oracle.
      const hostRefusalEdge = NAMED_EDGE_CASES.find((e) => e.name === "host-refusal");
      assert.ok(hostRefusalEdge);
      const oracleHostRefusal = evaluateOracle(hostRefusalEdge.input, hostRefusalEdge.options);
      const effectHostRefusal = await effectRunner.runTransfer(
        hostRefusalEdge.input,
        hostRefusalEdge.options,
      );
      assert.equal(compareObservationLists([oracleHostRefusal], [effectHostRefusal]).changedCount, 0);
      assert.equal(effectHostRefusal.outcome, "HostRefusal");
      assert.equal(effectHostRefusal.hostCalls.attemptedPosts, 1);
      assert.equal(effectHostRefusal.hostCalls.committedPosts, 0);
    } finally {
      effectRunner.dispose();
    }
  });

  test("exhausted-grammar run omitting n returns status exhausted and winner null", async () => {
    const result = await searchM1Repair(m1.source, {
      candidates: ["(- n 1)", "(+ n 1)"],
    });

    assert.equal(result.status, "exhausted");
    assert.equal(result.winner, null);
    assert.equal(result.patch, null);
    assert.equal(result.candidates.length, 2);
    for (const candidate of result.candidates) {
      assert.equal(candidate.grade, "refuted");
    }
  });

  test("unresolved run with missing solver binaries never claims repaired", async () => {
    const bothMissing = await searchM1Repair(m1.source, {
      z3Path: "/nonexistent/z3-missing",
      leanPath: "/nonexistent/lean-missing",
      runEffectCheck: false,
    });

    assert.equal(bothMissing.status, "unresolved");
    assert.equal(bothMissing.winner, null);
    assert.equal(bothMissing.patch, null);
    assert.ok(bothMissing.candidates.every((c) => c.grade === "unresolved"));

    // Even when Z3 is present, missing Lean (when includeLean is true) must stay unresolved.
    const leanMissing = await searchM1Repair(m1.source, {
      leanPath: "/nonexistent/lean-missing",
      runEffectCheck: false,
    });

    assert.equal(leanMissing.status, "unresolved");
    assert.equal(leanMissing.winner, null);
    assert.equal(leanMissing.patch, null);
    const nCandidate = leanMissing.candidates.find((c) => c.expression === "n");
    assert.ok(nCandidate);
    assert.equal(nCandidate.grade, "unresolved");
    assert.ok(nCandidate.inconclusiveLaws.length > 0);
  });

  test("applyRepairPatch rejects stale source, mismatched span text, and tampered patch digest", async () => {
    // Use Z3-only for speed here to get a valid patch quickly.
    const result = await searchM1Repair(m1.source, {
      includeZ3: true,
      includeLean: false,
      runEffectCheck: false,
    });
    assert.equal(result.status, "repaired");
    assert.ok(result.patch);

    // Stale / modified source
    assert.throws(
      () => applyRepairPatch(`${m1.source}\n; stale comment\n`, result.patch),
      (err) => err instanceof RepairError && err.code === "STALE_SOURCE_DIGEST",
    );

    // Mismatched beforeText at span
    assert.throws(
      () => applyRepairPatch(m1.source, { ...result.patch, beforeText: "(- n 2)" }),
      (err) => err instanceof RepairError && err.code === "SPAN_TEXT_MISMATCH",
    );

    // Tampered repairedSourceSha256
    assert.throws(
      () =>
        applyRepairPatch(m1.source, {
          ...result.patch,
          repairedSourceSha256: "sha256:" + "0".repeat(64),
        }),
      (err) => err instanceof RepairError && err.code === "PATCH_DIGEST_MISMATCH",
    );
  });
});
