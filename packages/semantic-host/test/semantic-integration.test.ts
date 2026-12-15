import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SemanticHost as TsLanguageHost } from "../src/ts-host.js";
import {
  SEMANTIC_COMPARISON_DIGEST_PREFIX,
  SEMANTIC_REPORT_VERSION,
  compareCapturedGraphs,
  type SemanticCase,
  type SemanticObservation,
} from "../src/semantic/index.js";
import {
  EXPENSE_EXPECTED_ROWS,
  EXPENSE_PAIR_EXPECTATIONS,
  createExpenseCases,
  createExpenseCasesWithout,
  loadExpenseGraph,
  type ExpenseRevisionId,
} from "./semantic-fixtures/expense-oracle.js";
import {
  SHIPPING_EXPECTED_CHANGED_CASE_IDS,
  SHIPPING_EXPECTED_ROWS,
  createShippingCases,
  loadShippingGraph,
  type ShippingRevisionId,
} from "./semantic-fixtures/shipping-oracle.js";
import {
  buildFixtureRevision,
  decodeSemanticExpenseObservation,
  decodeSemanticShippingQuote,
  snapshotDirectoryDigests,
  type BuiltCapturedRevision,
} from "./semantic-negative/helpers.js";

const EXPENSE_TRIAL_DIR = resolve(import.meta.dirname, "../../../trials/expense-rules");

const EXPENSE_OBSERVATION: SemanticObservation = {
  moduleId: "observe.lisp",
  exportName: "observe-alice-sample",
};

const SHIPPING_OBSERVATION: SemanticObservation = {
  moduleId: "quote.lisp",
  exportName: "quote-shipping",
};

function buildExpenseRevision(revision: ExpenseRevisionId, handleId = `expense:${revision}`): BuiltCapturedRevision {
  return buildFixtureRevision(handleId, "observe.lisp", loadExpenseGraph(revision), {
    "observe.lisp": [{ specifier: "./policy.lisp", resolvedModuleId: "policy.lisp" }],
  });
}

function buildShippingRevision(
  revision: ShippingRevisionId,
  handleId = `shipping:${revision}`,
): BuiltCapturedRevision {
  return buildFixtureRevision(handleId, "quote.lisp", loadShippingGraph(revision), {
    "quote.lisp": [{ specifier: "./rules.lisp", resolvedModuleId: "rules.lisp" }],
  });
}

function toSemanticCases(
  cases: readonly { readonly id: string; readonly args: SemanticCase["args"] }[],
): readonly SemanticCase[] {
  return cases.map((c) => ({ id: c.id, args: c.args }));
}

describe("Card 1C black-box semantic comparison integration", () => {
  describe("Section 1 expense-rules acceptance oracle (all 4 pairs, zero mocks)", () => {
    const expenseCases = toSemanticCases(createExpenseCases());
    const revisions: Record<ExpenseRevisionId, BuiltCapturedRevision> = {
      base: buildExpenseRevision("base"),
      "candidate-a": buildExpenseRevision("candidate-a"),
      "candidate-b": buildExpenseRevision("candidate-b"),
    };

    for (const pair of EXPENSE_PAIR_EXPECTATIONS) {
      it(`compares ${pair.pair} with exact count (${pair.expectedChangedCount}/32), case IDs, and direction`, async () => {
        const host = new TsLanguageHost();
        const result = await compareCapturedGraphs(
          {
            left: revisions[pair.left],
            right: revisions[pair.right],
            observation: EXPENSE_OBSERVATION,
            cases: expenseCases,
          },
          { host },
        );

        expect(result.ok, `Expected ok comparison for ${pair.pair}`).toBe(true);
        if (!result.ok) return;

        const { report } = result;
        expect(report.version).toBe(SEMANTIC_REPORT_VERSION);
        expect(report.comparisonDigest.startsWith(SEMANTIC_COMPARISON_DIGEST_PREFIX)).toBe(true);
        expect(report.scope).toBe("supplied");
        expect(report.status).toBe("complete");
        expect(report.total).toBe(32);
        expect(report.unavailable).toBe(0);
        expect(report.changed).toBe(pair.expectedChangedCount);
        expect(report.equal).toBe(32 - pair.expectedChangedCount);
        expect(report.equal + report.changed + report.unavailable).toBe(report.total);
        expect(report.truncated).toBe(false);
        expect(report.coverageNote.trim().length).toBeGreaterThan(0);

        // Exact changed case IDs in deterministic corpus order
        expect(report.witnesses.map((w) => w.caseId)).toEqual(pair.expectedChangedCaseIds);

        // Exact direction of every difference against the independent Section 1 oracle
        for (const witness of report.witnesses) {
          expect(witness.left.kind, `${pair.pair} ${witness.caseId} left outcome`).toBe("value");
          expect(witness.right.kind, `${pair.pair} ${witness.caseId} right outcome`).toBe("value");
          if (witness.left.kind !== "value" || witness.right.kind !== "value") continue;

          const leftRow = decodeSemanticExpenseObservation(witness.left.value);
          const rightRow = decodeSemanticExpenseObservation(witness.right.value);

          expect(leftRow).toEqual(EXPENSE_EXPECTED_ROWS[pair.left][witness.caseId]);
          expect(rightRow).toEqual(EXPENSE_EXPECTED_ROWS[pair.right][witness.caseId]);
          expect(leftRow.aliceCanApprove).toBe(false);
          expect(rightRow.aliceCanApprove).toBe(false);

          if (pair.left === "base" && (pair.right === "candidate-a" || pair.right === "candidate-b")) {
            // Base -> A and Base -> B: manager to none, Bob true to false
            expect(leftRow.requiredApprovals).toEqual(["manager"]);
            expect(rightRow.requiredApprovals).toEqual([]);
            expect(leftRow.bobCanApprove).toBe(true);
            expect(rightRow.bobCanApprove).toBe(false);
          } else if (pair.left === "candidate-a" && pair.right === "candidate-b") {
            // A -> B: none to manager, Bob false to true
            expect(witness.caseId).toBe("meals:10000");
            expect(leftRow.requiredApprovals).toEqual([]);
            expect(rightRow.requiredApprovals).toEqual(["manager"]);
            expect(leftRow.bobCanApprove).toBe(false);
            expect(rightRow.bobCanApprove).toBe(true);
          }
        }
      });
    }

    it("preserves full changed count when maxWitnesses truncates the preview", async () => {
      const host = new TsLanguageHost();
      const result = await compareCapturedGraphs(
        {
          left: revisions.base,
          right: revisions["candidate-a"],
          observation: EXPENSE_OBSERVATION,
          cases: expenseCases,
          limits: { maxWitnesses: 1 },
        },
        { host },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.report.status).toBe("complete");
      expect(result.report.total).toBe(32);
      expect(result.report.equal).toBe(29);
      expect(result.report.changed).toBe(3);
      expect(result.report.unavailable).toBe(0);
      expect(result.report.truncated).toBe(true);
      expect(result.report.witnesses).toHaveLength(1);
      expect(result.report.witnesses[0]?.caseId).toBe("meals:7501");
    });

    it("honestly reports narrower coverage when 10000 is omitted from the supplied corpus (Section 1 step 7)", async () => {
      const host = new TsLanguageHost();
      const narrowedCases = toSemanticCases(createExpenseCasesWithout(10000));
      expect(narrowedCases).toHaveLength(28);

      const result = await compareCapturedGraphs(
        {
          left: revisions["candidate-a"],
          right: revisions["candidate-b"],
          observation: EXPENSE_OBSERVATION,
          cases: narrowedCases,
        },
        { host },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.report.status).toBe("complete");
      expect(result.report.scope).toBe("supplied");
      expect(result.report.total).toBe(28);
      expect(result.report.equal).toBe(28);
      expect(result.report.changed).toBe(0);
      expect(result.report.unavailable).toBe(0);
      expect(result.report.witnesses).toEqual([]);
      expect(result.report.coverageNote.trim().length).toBeGreaterThan(0);
    });

    it("produces deterministic comparisonDigest independent of opaque handle IDs and sensitive to side order", async () => {
      const host = new TsLanguageHost();
      const a1 = buildExpenseRevision("candidate-a", "session-1:a");
      const b1 = buildExpenseRevision("candidate-b", "session-1:b");
      const a2 = buildExpenseRevision("candidate-a", "session-2:a");
      const b2 = buildExpenseRevision("candidate-b", "session-2:b");

      const ab1 = await compareCapturedGraphs(
        { left: a1, right: b1, observation: EXPENSE_OBSERVATION, cases: expenseCases },
        { host },
      );
      const ab2 = await compareCapturedGraphs(
        { left: a2, right: b2, observation: EXPENSE_OBSERVATION, cases: expenseCases },
        { host },
      );
      const ba = await compareCapturedGraphs(
        { left: b1, right: a1, observation: EXPENSE_OBSERVATION, cases: expenseCases },
        { host },
      );

      expect(ab1.ok && ab2.ok && ba.ok).toBe(true);
      if (!ab1.ok || !ab2.ok || !ba.ok) return;

      expect(ab1.report.comparisonDigest).toBe(ab2.report.comparisonDigest);
      expect(ab1.report.comparisonDigest).not.toBe(ba.report.comparisonDigest);

      expect(ba.report.changed).toBe(1);
      expect(ba.report.witnesses.map((w) => w.caseId)).toEqual(["meals:10000"]);
      const swappedWitness = ba.report.witnesses[0]!;
      expect(swappedWitness.left.kind).toBe("value");
      expect(swappedWitness.right.kind).toBe("value");
      if (swappedWitness.left.kind === "value" && swappedWitness.right.kind === "value") {
        expect(decodeSemanticExpenseObservation(swappedWitness.left.value)).toEqual(
          EXPENSE_EXPECTED_ROWS["candidate-b"]["meals:10000"],
        );
        expect(decodeSemanticExpenseObservation(swappedWitness.right.value)).toEqual(
          EXPENSE_EXPECTED_ROWS["candidate-a"]["meals:10000"],
        );
      }
    });
  });

  describe("second domain (shipping fixture: changed imported helper, untouched entry module)", () => {
    it("detects exact 2/10 changes propagated through untouched quote.lisp", async () => {
      const base = buildShippingRevision("base");
      const raised = buildShippingRevision("raised-threshold");

      // Confirm quote.lisp is byte-for-byte untouched while rules.lisp changed
      const baseQuote = base.graph.modules.find((m) => m.moduleId === "quote.lisp");
      const raisedQuote = raised.graph.modules.find((m) => m.moduleId === "quote.lisp");
      const baseRules = base.graph.modules.find((m) => m.moduleId === "rules.lisp");
      const raisedRules = raised.graph.modules.find((m) => m.moduleId === "rules.lisp");

      expect(baseQuote?.source).toBeDefined();
      expect(raisedQuote?.source).toBe(baseQuote?.source);
      expect(raisedQuote?.sourceDigest).toBe(baseQuote?.sourceDigest);
      expect(raisedRules?.sourceDigest).not.toBe(baseRules?.sourceDigest);
      expect(raised.handle.graphDigest).not.toBe(base.handle.graphDigest);

      const cases = toSemanticCases(createShippingCases());
      expect(cases).toHaveLength(10);

      const host = new TsLanguageHost();
      const result = await compareCapturedGraphs(
        {
          left: base,
          right: raised,
          observation: SHIPPING_OBSERVATION,
          cases,
        },
        { host },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const { report } = result;
      expect(report.status).toBe("complete");
      expect(report.total).toBe(10);
      expect(report.equal).toBe(8);
      expect(report.changed).toBe(2);
      expect(report.unavailable).toBe(0);
      expect(report.truncated).toBe(false);
      expect(report.witnesses.map((w) => w.caseId)).toEqual(SHIPPING_EXPECTED_CHANGED_CASE_IDS);

      for (const witness of report.witnesses) {
        expect(witness.left.kind).toBe("value");
        expect(witness.right.kind).toBe("value");
        if (witness.left.kind !== "value" || witness.right.kind !== "value") continue;

        const leftRow = decodeSemanticShippingQuote(witness.left.value);
        const rightRow = decodeSemanticShippingQuote(witness.right.value);
        expect(leftRow).toEqual(SHIPPING_EXPECTED_ROWS.base[witness.caseId]);
        expect(rightRow).toEqual(SHIPPING_EXPECTED_ROWS["raised-threshold"][witness.caseId]);
        expect(leftRow.freeShipping).toBe(true);
        expect(rightRow.freeShipping).toBe(false);
        expect(leftRow.shippingCents).toBe(0);
        expect(rightRow.shippingCents).toBe(500);
        expect(rightRow.totalCents - leftRow.totalCents).toBe(500);
      }
    });
  });

  describe("isolation invariants (zero disk mutation and zero branch/default-store mutation)", () => {
    it("leaves trials/expense-rules/ on disk and TsLanguageHost default store completely untouched", async () => {
      const diskBefore = snapshotDirectoryDigests(EXPENSE_TRIAL_DIR);
      const host = new TsLanguageHost();
      const branchesBefore = await host.listBranches();
      const snapshotBefore = await host.getSnapshot({ branch: "main" });

      const expenseCases = toSemanticCases(createExpenseCases());
      const base = buildExpenseRevision("base");
      const candA = buildExpenseRevision("candidate-a");
      const candB = buildExpenseRevision("candidate-b");

      const r1 = await compareCapturedGraphs(
        { left: base, right: candA, observation: EXPENSE_OBSERVATION, cases: expenseCases },
        { host },
      );
      const r2 = await compareCapturedGraphs(
        { left: candA, right: candB, observation: EXPENSE_OBSERVATION, cases: expenseCases },
        { host },
      );
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);

      const diskAfter = snapshotDirectoryDigests(EXPENSE_TRIAL_DIR);
      const branchesAfter = await host.listBranches();
      const snapshotAfter = await host.getSnapshot({ branch: "main" });

      expect(diskAfter).toEqual(diskBefore);
      expect(branchesAfter).toEqual(branchesBefore);
      expect(snapshotAfter).toEqual(snapshotBefore);
    });
  });
});
