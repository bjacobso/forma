import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EXPECTED_ORACLE_COUNTS,
  FIRST_CHANGED_TUPLE,
  FROZEN_G1_HASHES,
  REVISION_IDS,
  formatCaseKey,
} from "../contract.ts";
import {
  checkTransitionSource,
  evaluateTransferBatch,
  loadTransitionSource,
} from "../evaluator/index.mjs";
import { enumerateGrid } from "../oracle/index.mjs";
import {
  MUTANT_SPECS,
  applySyntaxNodeEdits,
  buildAllRevisions,
  buildRevision,
} from "./index.mjs";

const { source: BASE_SOURCE } = loadTransitionSource();
const EXPECTED_FIRST_KEY = formatCaseKey(FIRST_CHANGED_TUPLE);

describe("revisions (Card 2C) — validated syntax-node mutations", () => {
  it("exports MUTANT_SPECS for M1, M2, and M3", () => {
    assert.ok(MUTANT_SPECS.M1);
    assert.ok(MUTANT_SPECS.M2);
    assert.ok(MUTANT_SPECS.M3);
    assert.equal(MUTANT_SPECS.M1.id, "M1");
    assert.equal(MUTANT_SPECS.M2.id, "M2");
    assert.equal(MUTANT_SPECS.M3.id, "M3");
    assert.equal(MUTANT_SPECS.M1.edits.length, 1);
    assert.equal(MUTANT_SPECS.M2.edits.length, 1);
    assert.equal(MUTANT_SPECS.M3.edits.length, 2);
  });

  it("builds base, M1, M2, M3 with validated AST spans and frozen digests", () => {
    const all = buildAllRevisions(BASE_SOURCE);
    assert.deepEqual(Object.keys(all), [...REVISION_IDS]);

    // Base revision
    assert.equal(all.base.id, "base");
    assert.equal(all.base.parentId, null);
    assert.equal(all.base.baseSha256, FROZEN_G1_HASHES.transitionSha256);
    assert.equal(all.base.sha256, FROZEN_G1_HASHES.transitionSha256);
    assert.equal(all.base.source, BASE_SOURCE);
    assert.deepEqual(all.base.edits, []);

    // M1: lost cent in credit-delta
    assert.equal(all.M1.id, "M1");
    assert.equal(all.M1.parentId, "base");
    assert.equal(all.M1.baseSha256, FROZEN_G1_HASHES.transitionSha256);
    assert.notEqual(all.M1.sha256, all.base.sha256);
    assert.match(all.M1.sha256, /^sha256:[0-9a-f]{64}$/);
    assert.equal(all.M1.edits.length, 1);
    assert.equal(all.M1.edits[0].targetForm, "credit-delta");
    assert.equal(all.M1.edits[0].beforeText, "n");
    assert.equal(all.M1.edits[0].afterText, "(- n 1)");
    assert.equal(
      BASE_SOURCE.slice(all.M1.edits[0].span.startOffset, all.M1.edits[0].span.endOffset),
      "n",
    );

    // M2: equality boundary in rejection-code
    assert.equal(all.M2.id, "M2");
    assert.equal(all.M2.parentId, "base");
    assert.equal(all.M2.edits.length, 1);
    assert.equal(all.M2.edits[0].targetForm, "rejection-code");
    assert.equal(all.M2.edits[0].beforeText, "(> n a)");
    assert.equal(all.M2.edits[0].afterText, "(>= n a)");
    assert.equal(
      BASE_SOURCE.slice(all.M2.edits[0].span.startOffset, all.M2.edits[0].span.endOffset),
      "(> n a)",
    );

    // M3: wrong amount, conserved (debit-delta + credit-delta)
    assert.equal(all.M3.id, "M3");
    assert.equal(all.M3.parentId, "base");
    assert.equal(all.M3.edits.length, 2);
    const m3ByForm = Object.fromEntries(all.M3.edits.map((e) => [e.targetForm, e]));
    assert.equal(m3ByForm["debit-delta"].beforeText, "(- 0 n)");
    assert.equal(m3ByForm["debit-delta"].afterText, "(- 0 (- n 1))");
    assert.equal(
      BASE_SOURCE.slice(
        m3ByForm["debit-delta"].span.startOffset,
        m3ByForm["debit-delta"].span.endOffset,
      ),
      "(- 0 n)",
    );
    assert.equal(m3ByForm["credit-delta"].beforeText, "n");
    assert.equal(m3ByForm["credit-delta"].afterText, "(- n 1)");
    assert.equal(
      BASE_SOURCE.slice(
        m3ByForm["credit-delta"].span.startOffset,
        m3ByForm["credit-delta"].span.endOffset,
      ),
      "n",
    );

    // Every mutant must typecheck cleanly in Forma
    for (const id of REVISION_IDS) {
      const checked = checkTransitionSource(all[id].source, { sourceId: `${id}.lisp` });
      assert.equal(checked.ok, true, `${id} failed typecheck: ${JSON.stringify(checked.diagnostics)}`);
    }

    // All revision sha256 digests are distinct
    const digests = new Set(REVISION_IDS.map((id) => all[id].sha256));
    assert.equal(digests.size, REVISION_IDS.length);
  });

  it("enforces immutability: no mutation leaks to base or sibling revisions", () => {
    const originalCopy = String(BASE_SOURCE);
    const all = buildAllRevisions(BASE_SOURCE);

    assert.equal(BASE_SOURCE, originalCopy);
    assert.equal(all.base.source, originalCopy);
    assert.ok(Object.isFrozen(all));
    for (const id of REVISION_IDS) {
      assert.ok(Object.isFrozen(all[id]));
      assert.ok(Object.isFrozen(all[id].edits));
      for (const edit of all[id].edits) {
        assert.ok(Object.isFrozen(edit));
        assert.ok(Object.isFrozen(edit.span));
      }
    }

    // M1 must not alter debit-delta or rejection-code
    assert.ok(all.M1.source.includes("(if (> n a)"));
    assert.ok(all.M1.source.includes("(if (transfer-allowed? a n s) (- 0 n) 0)"));

    // M2 must not alter debit-delta or credit-delta
    assert.ok(all.M2.source.includes("(if (transfer-allowed? a n s) (- 0 n) 0)"));
    assert.ok(all.M2.source.includes("(if (transfer-allowed? a n s) n 0)"));

    // M3 must not alter rejection-code
    assert.ok(all.M3.source.includes("(if (> n a)"));
  });

  it("produces exact Section 3 changed counts via evaluateTransferBatch", async () => {
    const grid = enumerateGrid();
    const all = buildAllRevisions(BASE_SOURCE);
    const restored = buildRevision(BASE_SOURCE, "base");

    const baseEval = await evaluateTransferBatch(all.base.source, grid);
    const restoredEval = await evaluateTransferBatch(restored.source, grid);
    const m1Eval = await evaluateTransferBatch(all.M1.source, grid);
    const m2Eval = await evaluateTransferBatch(all.M2.source, grid);
    const m3Eval = await evaluateTransferBatch(all.M3.source, grid);

    function diffSummary(a, b) {
      const diffs = [];
      for (let i = 0; i < a.length; i++) {
        const x = a[i];
        const y = b[i];
        if (
          x.outcome !== y.outcome ||
          x.debitAfter !== y.debitAfter ||
          x.creditAfter !== y.creditAfter ||
          JSON.stringify(x.postings) !== JSON.stringify(y.postings) ||
          JSON.stringify(x.hostCalls) !== JSON.stringify(y.hostCalls)
        ) {
          diffs.push({ key: x.key, base: x, cand: y });
        }
      }
      return diffs;
    }

    // base vs base and restored vs base: 0 changed
    assert.equal(diffSummary(baseEval.observations, baseEval.observations).length, EXPECTED_ORACLE_COUNTS.baseSelfDiffs);
    assert.equal(diffSummary(baseEval.observations, restoredEval.observations).length, EXPECTED_ORACLE_COUNTS.restoredDiffs);

    // M1: 50 changed, first tuple (1,0,1,false) -> base (0,1), M1 (0,0)
    const m1Diffs = diffSummary(baseEval.observations, m1Eval.observations);
    assert.equal(m1Diffs.length, EXPECTED_ORACLE_COUNTS.M1Changed);
    assert.equal(m1Diffs[0].key, EXPECTED_FIRST_KEY);
    assert.equal(m1Diffs[0].base.debitAfter, 0);
    assert.equal(m1Diffs[0].base.creditAfter, 1);
    assert.equal(m1Diffs[0].cand.debitAfter, 0);
    assert.equal(m1Diffs[0].cand.creditAfter, 0);

    // M2: 20 changed, first tuple (1,0,1,false) -> InsufficientFunds
    const m2Diffs = diffSummary(baseEval.observations, m2Eval.observations);
    assert.equal(m2Diffs.length, EXPECTED_ORACLE_COUNTS.M2Changed);
    assert.equal(m2Diffs[0].key, EXPECTED_FIRST_KEY);
    assert.equal(m2Diffs[0].cand.outcome, "InsufficientFunds");

    // M3: 50 changed, 0 conservation violations, first tuple (1,0,1,false) -> (1,0) with [0, 0]
    const m3Diffs = diffSummary(baseEval.observations, m3Eval.observations);
    assert.equal(m3Diffs.length, EXPECTED_ORACLE_COUNTS.M3Changed);
    assert.equal(m3Diffs[0].key, EXPECTED_FIRST_KEY);
    assert.equal(m3Diffs[0].cand.debitAfter, 1);
    assert.equal(m3Diffs[0].cand.creditAfter, 0);
    assert.deepEqual(m3Diffs[0].cand.postings, [0, 0]);

    let m3ConservationViolations = 0;
    for (const obs of m3Eval.observations) {
      if (obs.outcome === "Success") {
        const initSum = obs.input.debitBefore + obs.input.creditBefore;
        const finalSum = obs.debitAfter + obs.creditAfter;
        const postingSum = obs.postings.reduce((acc, d) => acc + d, 0);
        if (initSum !== finalSum || postingSum !== 0) {
          m3ConservationViolations++;
        }
      }
    }
    assert.equal(m3ConservationViolations, EXPECTED_ORACLE_COUNTS.M3ConservationViolations);
  });

  it("rejects stale base digest with coded error STALE_BASE_DIGEST", () => {
    const modifiedSource = `${BASE_SOURCE}\n; extra comment`;
    assert.throws(
      () => buildRevision(modifiedSource, "M1"),
      (err) => err && err.code === "STALE_BASE_DIGEST",
    );
    assert.throws(
      () =>
        buildRevision(BASE_SOURCE, "M1", {
          expectedBaseSha256: "sha256:" + "0".repeat(64),
        }),
      (err) => err && err.code === "STALE_BASE_DIGEST",
    );
  });

  it("rejects unknown revision ID with coded error UNKNOWN_REVISION_ID", () => {
    assert.throws(
      () => buildRevision(BASE_SOURCE, "M99"),
      (err) => err && err.code === "UNKNOWN_REVISION_ID",
    );
  });

  it("rejects missing target node with coded error MISSING_TARGET_NODE", () => {
    const alreadyMutatedM2 = buildRevision(BASE_SOURCE, "M2").source;
    assert.throws(
      () => buildRevision(alreadyMutatedM2, "M2", { expectedBaseSha256: null }),
      (err) => err && err.code === "MISSING_TARGET_NODE",
    );

    const withoutCreditDelta = BASE_SOURCE.replace(
      "(: credit-delta (-> Int Int Bool Int))\n(define credit-delta [a n s]\n  (if (transfer-allowed? a n s) n 0))",
      "",
    );
    assert.throws(
      () => buildRevision(withoutCreditDelta, "M1", { expectedBaseSha256: null }),
      (err) => err && err.code === "MISSING_TARGET_NODE",
    );
  });

  it("rejects ambiguous target node (>1 match) with coded error AMBIGUOUS_TARGET_NODE", () => {
    const duplicateDefine = `${BASE_SOURCE}\n(define rejection-code [a n s] (if (> n a) 3 0))\n`;
    assert.throws(
      () => buildRevision(duplicateDefine, "M2", { expectedBaseSha256: null }),
      (err) => err && err.code === "AMBIGUOUS_TARGET_NODE",
    );

    const duplicateTargetInBody = BASE_SOURCE.replace(
      "(if (> n a)\n        3\n        0)",
      "(if (> n a)\n        (if (> n a) 3 3)\n        0)",
    );
    assert.throws(
      () => buildRevision(duplicateTargetInBody, "M2", { expectedBaseSha256: null }),
      (err) => err && err.code === "AMBIGUOUS_TARGET_NODE",
    );
  });

  it("rejects no-op edit with coded error NOOP_EDIT", () => {
    assert.throws(
      () =>
        applySyntaxNodeEdits(
          BASE_SOURCE,
          [
            {
              targetForm: "rejection-code",
              matchNode: (node) =>
                node.kind === "list" &&
                node.items.length === 3 &&
                node.items[0].kind === "symbol" &&
                node.items[0].value === ">" &&
                node.items[1].kind === "symbol" &&
                node.items[1].value === "n" &&
                node.items[2].kind === "symbol" &&
                node.items[2].value === "a",
              replacement: "(> n a)",
            },
          ],
          { expectedBaseSha256: null },
        ),
      (err) => err && err.code === "NOOP_EDIT",
    );
  });

  it("rejects malformed syntax in base source with coded error PARSE_FAILED", () => {
    assert.throws(
      () => buildRevision("(define broken [a", "M1", { expectedBaseSha256: null }),
      (err) => err && err.code === "PARSE_FAILED",
    );
  });
});
