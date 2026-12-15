import { describe, expect, it } from "vitest";
import { SemanticHost as TsLanguageHost } from "../../src/ts-host.js";
import type { ValueProjection } from "@forma-language/host/types";
import {
  EXPENSE_EXPECTED_ROWS,
  EXPENSE_PAIR_EXPECTATIONS,
  buildExpenseCandidateASource,
  buildExpenseCandidateBSource,
  checkExpenseInvariants,
  createExpenseCases,
  createExpenseCasesWithout,
  decodeExpenseObservation,
  diffExpenseRows,
  loadExpenseBasePolicySource,
  loadExpenseGraph,
  loadExpensePolicyTestSource,
  type ExpenseCase,
  type ExpenseObservationRow,
  type ExpenseRevisionId,
  type FixtureSourceModule,
} from "./expense-oracle.js";
import {
  SHIPPING_EXPECTED_CHANGED_CASE_IDS,
  SHIPPING_EXPECTED_ROWS,
  createShippingCases,
  decodeShippingQuote,
  diffShippingRows,
  loadShippingGraph,
  type ShippingCase,
  type ShippingQuoteRow,
  type ShippingRevisionId,
} from "./shipping-oracle.js";

async function checkFixtureGraph(
  modules: readonly FixtureSourceModule[],
  entrySourceId: string,
): Promise<void> {
  const host = new TsLanguageHost();
  const { sessionId } = await host.openSession();
  try {
    const loaded = await host.loadSourceBundle({
      sessionId,
      sources: [...modules],
    });
    expect(loaded.diagnostics).toEqual([]);

    const graph = await host.moduleGraph({
      sessionId,
      sourceId: entrySourceId,
    });
    expect(graph.diagnostics).toEqual([]);

    for (const mod of modules) {
      const checked = await host.typecheck({
        sessionId,
        sourceId: mod.sourceId,
        source: mod.source,
      });
      expect(checked.diagnostics, `typecheck diagnostics for ${mod.sourceId}`).toEqual([]);
    }
  } finally {
    await host.closeSession({ sessionId });
  }
}

async function evaluateExpenseRevision(
  revision: ExpenseRevisionId,
  cases: readonly ExpenseCase[],
): Promise<Readonly<Record<string, ExpenseObservationRow>>> {
  const host = new TsLanguageHost();
  const { sessionId } = await host.openSession();
  try {
    const loaded = await host.loadSourceBundle({
      sessionId,
      sources: [...loadExpenseGraph(revision)],
    });
    expect(loaded.diagnostics).toEqual([]);

    const rows: Record<string, ExpenseObservationRow> = {};
    for (const c of cases) {
      const probeSource = `(import "./observe.lisp" [observe-alice-sample])\n(observe-alice-sample ${c.amount} ${JSON.stringify(c.category)})`;
      const state = await host.checkedRun({
        sessionId,
        sourceId: `probe-${c.id}.lisp`,
        source: probeSource,
        grants: [],
      });
      if (state.status !== "completed") {
        throw new Error(
          `Expected completed checkedRun for ${revision} ${c.id}, got ${state.status}: ${JSON.stringify(state)}`,
        );
      }
      expect(state.hostCalls).toBe(0);
      rows[c.id] = decodeExpenseObservation(state.result.value);
    }
    return rows;
  } finally {
    await host.closeSession({ sessionId });
  }
}

async function runExistingPolicyTests(revision: ExpenseRevisionId): Promise<readonly string[]> {
  const host = new TsLanguageHost();
  const { sessionId } = await host.openSession();
  try {
    const [policyMod] = loadExpenseGraph(revision);
    if (!policyMod) throw new Error("Missing policy module");
    const loaded = await host.loadSource({
      sessionId,
      sourceId: "policy.lisp",
      source: policyMod.source,
    });
    expect(loaded.diagnostics).toEqual([]);

    const state = await host.checkedRun({
      sessionId,
      sourceId: "policy-test.lisp",
      source: loadExpensePolicyTestSource(),
      grants: [],
    });
    if (state.status !== "completed") {
      throw new Error(
        `Expected completed policy-test.lisp for ${revision}, got ${state.status}: ${JSON.stringify(state)}`,
      );
    }
    expect(state.hostCalls).toBe(0);
    const val: ValueProjection = state.result.value;
    if (val.kind !== "vector" && val.kind !== "list") {
      throw new Error(`Expected vector/list of failing case names, got ${val.kind}`);
    }
    return val.items.map((item) => {
      if (item.kind !== "string") {
        throw new Error(`Expected string case name, got ${item.kind}`);
      }
      return item.value;
    });
  } finally {
    await host.closeSession({ sessionId });
  }
}

async function evaluateShippingRevision(
  revision: ShippingRevisionId,
  cases: readonly ShippingCase[],
): Promise<Readonly<Record<string, ShippingQuoteRow>>> {
  const host = new TsLanguageHost();
  const { sessionId } = await host.openSession();
  try {
    const loaded = await host.loadSourceBundle({
      sessionId,
      sources: [...loadShippingGraph(revision)],
    });
    expect(loaded.diagnostics).toEqual([]);

    const rows: Record<string, ShippingQuoteRow> = {};
    for (const c of cases) {
      const probeSource = `(import "./quote.lisp" [quote-shipping])\n(quote-shipping ${c.subtotalCents} ${JSON.stringify(c.tier)})`;
      const state = await host.checkedRun({
        sessionId,
        sourceId: `probe-${c.id}.lisp`,
        source: probeSource,
        grants: [],
      });
      if (state.status !== "completed") {
        throw new Error(
          `Expected completed checkedRun for shipping ${revision} ${c.id}, got ${state.status}: ${JSON.stringify(state)}`,
        );
      }
      expect(state.hostCalls).toBe(0);
      rows[c.id] = decodeShippingQuote(state.result.value);
    }
    return rows;
  } finally {
    await host.closeSession({ sessionId });
  }
}

describe("Card 0C independent oracle fixtures", () => {
  describe("expense policy fixture graphs and Forma checker", () => {
    it("keeps candidate edits scoped to the meal comparison with the finance branch intact", () => {
      const base = loadExpenseBasePolicySource();
      const candA = buildExpenseCandidateASource(base);
      const candB = buildExpenseCandidateBSource(base);

      expect(base).toContain("(if (> expense.amount 7500) [\"manager\"] [])");
      expect(base).toContain("(if (> expense.amount 250000)");
      expect(candA).toContain("(if (> expense.amount 10000) [\"manager\"] [])");
      expect(candA).toContain("(if (> expense.amount 250000)");
      expect(candB).toContain("(if (>= expense.amount 10000) [\"manager\"] [])");
      expect(candB).toContain("(if (> expense.amount 250000)");
      expect(candA).not.toBe(base);
      expect(candB).not.toBe(base);
      expect(candA).not.toBe(candB);
    });

    it("typechecks all expense fixture modules (base, candidate-a, candidate-b) with zero diagnostics", async () => {
      await checkFixtureGraph(loadExpenseGraph("base"), "observe.lisp");
      await checkFixtureGraph(loadExpenseGraph("candidate-a"), "observe.lisp");
      await checkFixtureGraph(loadExpenseGraph("candidate-b"), "observe.lisp");
    });

    it("produces a stable 32-case corpus crossing 4 categories x 8 boundary amounts", () => {
      const cases = createExpenseCases();
      expect(cases).toHaveLength(32);
      const ids = new Set(cases.map((c) => c.id));
      expect(ids.size).toBe(32);
      expect(cases[0]?.id).toBe("meals:7499");
      expect(cases[cases.length - 1]?.id).toBe("equipment:250001");
    });
  });

  describe("Section 1 acceptance oracle (32-case evaluation, pairwise diffs, and invariants)", () => {
    it("matches hand-reviewed expected rows and exact pair counts (3, 2, 1, 0) against real Forma evaluation", async () => {
      const cases = createExpenseCases();
      const actualByRevision: Record<ExpenseRevisionId, Readonly<Record<string, ExpenseObservationRow>>> = {
        base: await evaluateExpenseRevision("base", cases),
        "candidate-a": await evaluateExpenseRevision("candidate-a", cases),
        "candidate-b": await evaluateExpenseRevision("candidate-b", cases),
      };

      for (const revision of ["base", "candidate-a", "candidate-b"] as const) {
        expect(actualByRevision[revision]).toEqual(EXPENSE_EXPECTED_ROWS[revision]);
      }

      for (const expected of EXPENSE_PAIR_EXPECTATIONS) {
        const diffs = diffExpenseRows(
          cases,
          actualByRevision[expected.left],
          actualByRevision[expected.right],
        );
        expect(diffs.length, `${expected.pair} changed count`).toBe(expected.expectedChangedCount);
        expect(diffs.map((d) => d.caseId), `${expected.pair} changed case IDs`).toEqual(
          expected.expectedChangedCaseIds,
        );
        expect(diffs.map((d) => d.amount), `${expected.pair} meal amounts`).toEqual(
          expected.expectedMealAmounts,
        );
      }

      // Check exact direction of A -> B at meals:10000
      const abDiffs = diffExpenseRows(
        cases,
        actualByRevision["candidate-a"],
        actualByRevision["candidate-b"],
      );
      expect(abDiffs).toEqual([
        {
          caseId: "meals:10000",
          category: "meals",
          amount: 10000,
          left: { requiredApprovals: [], bobCanApprove: false, aliceCanApprove: false },
          right: { requiredApprovals: ["manager"], bobCanApprove: true, aliceCanApprove: false },
        },
      ]);
    });

    it("enforces all Section 1 invariants and detects the affected 7501 requirement in policy-test.lisp", async () => {
      const cases = createExpenseCases();
      const baseReport = checkExpenseInvariants(cases, EXPENSE_EXPECTED_ROWS.base);
      const candAReport = checkExpenseInvariants(cases, EXPENSE_EXPECTED_ROWS["candidate-a"]);
      const candBReport = checkExpenseInvariants(cases, EXPENSE_EXPECTED_ROWS["candidate-b"]);

      for (const report of [baseReport, candAReport, candBReport]) {
        expect(report.aliceNeverSelfApproves).toBe(true);
        expect(report.bothRolesAbove250000).toBe(true);
        expect(report.noFinanceAt250000).toBe(true);
        expect(report.violations).toEqual([]);
      }
      expect(baseReport.existing7501MealMatchesBase).toBe(true);
      expect(candAReport.existing7501MealMatchesBase).toBe(false);
      expect(candBReport.existing7501MealMatchesBase).toBe(false);

      // Run the real trials/expense-rules/src/policy-test.lisp unmodified against all three revisions
      expect(await runExistingPolicyTests("base")).toEqual([]);
      expect(await runExistingPolicyTests("candidate-a")).toEqual([
        "meal over threshold",
        "other manager allowed",
      ]);
      expect(await runExistingPolicyTests("candidate-b")).toEqual([
        "meal over threshold",
        "other manager allowed",
      ]);
    });

    it("catches the wrong inequality (> vs >= at 10000) when evaluating against the oracle", async () => {
      const cases = createExpenseCases();
      const actualA = await evaluateExpenseRevision("candidate-a", cases);
      const actualB = await evaluateExpenseRevision("candidate-b", cases);

      // Submitting Candidate B (>= 10000) where Candidate A (> 10000) is expected fails on meals:10000
      const bAgainstExpectedA = diffExpenseRows(cases, EXPENSE_EXPECTED_ROWS["candidate-a"], actualB);
      expect(bAgainstExpectedA).toHaveLength(1);
      expect(bAgainstExpectedA[0]).toEqual({
        caseId: "meals:10000",
        category: "meals",
        amount: 10000,
        left: { requiredApprovals: [], bobCanApprove: false, aliceCanApprove: false },
        right: { requiredApprovals: ["manager"], bobCanApprove: true, aliceCanApprove: false },
      });

      // Submitting Candidate A (> 10000) where Candidate B (>= 10000) is expected fails on meals:10000
      const aAgainstExpectedB = diffExpenseRows(cases, EXPENSE_EXPECTED_ROWS["candidate-b"], actualA);
      expect(aAgainstExpectedB).toHaveLength(1);
      expect(aAgainstExpectedB[0]).toEqual({
        caseId: "meals:10000",
        category: "meals",
        amount: 10000,
        left: { requiredApprovals: ["manager"], bobCanApprove: true, aliceCanApprove: false },
        right: { requiredApprovals: [], bobCanApprove: false, aliceCanApprove: false },
      });

      // Omitting 10000 from the supplied corpus hides the A vs B discrepancy (Section 1 step 7)
      const without10000 = createExpenseCasesWithout(10000);
      expect(without10000).toHaveLength(28);
      expect(diffExpenseRows(without10000, actualA, actualB)).toEqual([]);
    });
  });

  describe("second domain fixture (shipping: changed imported helper without touching entry module)", () => {
    it("typechecks both shipping revisions and keeps quote.lisp byte-for-byte identical", async () => {
      const baseGraph = loadShippingGraph("base");
      const raisedGraph = loadShippingGraph("raised-threshold");

      const baseQuote = baseGraph.find((m) => m.sourceId === "quote.lisp")?.source;
      const raisedQuote = raisedGraph.find((m) => m.sourceId === "quote.lisp")?.source;
      const baseRules = baseGraph.find((m) => m.sourceId === "rules.lisp")?.source;
      const raisedRules = raisedGraph.find((m) => m.sourceId === "rules.lisp")?.source;

      expect(baseQuote).toBeDefined();
      expect(raisedQuote).toBe(baseQuote);
      expect(raisedRules).not.toBe(baseRules);

      await checkFixtureGraph(baseGraph, "quote.lisp");
      await checkFixtureGraph(raisedGraph, "quote.lisp");
    });

    it("detects behavior changes propagated through the untouched entry module quote.lisp", async () => {
      const cases = createShippingCases();
      expect(cases).toHaveLength(10);

      const baseActual = await evaluateShippingRevision("base", cases);
      const raisedActual = await evaluateShippingRevision("raised-threshold", cases);

      expect(baseActual).toEqual(SHIPPING_EXPECTED_ROWS.base);
      expect(raisedActual).toEqual(SHIPPING_EXPECTED_ROWS["raised-threshold"]);

      const diffs = diffShippingRows(cases, baseActual, raisedActual);
      expect(diffs.map((d) => d.caseId)).toEqual(SHIPPING_EXPECTED_CHANGED_CASE_IDS);
      expect(diffs).toEqual([
        {
          caseId: "standard:5000",
          tier: "standard",
          subtotalCents: 5000,
          left: { freeShipping: true, shippingCents: 0, totalCents: 5000 },
          right: { freeShipping: false, shippingCents: 500, totalCents: 5500 },
        },
        {
          caseId: "standard:7499",
          tier: "standard",
          subtotalCents: 7499,
          left: { freeShipping: true, shippingCents: 0, totalCents: 7499 },
          right: { freeShipping: false, shippingCents: 500, totalCents: 7999 },
        },
      ]);
    });
  });
});
