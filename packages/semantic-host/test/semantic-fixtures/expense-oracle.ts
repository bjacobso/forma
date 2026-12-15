import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ValueProjection } from "@forma-language/host/types";

export type ExpenseCategory = "meals" | "travel" | "software" | "equipment";
export type ApprovalRole = "manager" | "finance";
export type ExpenseRevisionId = "base" | "candidate-a" | "candidate-b";

export interface FixtureSourceModule {
  readonly kind: "source";
  readonly sourceId: string;
  readonly source: string;
}

export interface ExpenseCase {
  readonly id: string;
  readonly category: ExpenseCategory;
  readonly amount: number;
  readonly args: readonly [
    { readonly kind: "int"; readonly value: number },
    { readonly kind: "string"; readonly value: ExpenseCategory },
  ];
}

export interface ExpenseObservationRow {
  readonly requiredApprovals: readonly ApprovalRole[];
  readonly bobCanApprove: boolean;
  readonly aliceCanApprove: boolean;
}

export interface ExpenseDiffEntry {
  readonly caseId: string;
  readonly category: ExpenseCategory;
  readonly amount: number;
  readonly left: ExpenseObservationRow;
  readonly right: ExpenseObservationRow;
}

export interface ExpensePairExpectation {
  readonly pair: string;
  readonly left: ExpenseRevisionId;
  readonly right: ExpenseRevisionId;
  readonly expectedChangedCount: number;
  readonly expectedChangedCaseIds: readonly string[];
  readonly expectedMealAmounts: readonly number[];
  readonly directionSummary: string;
}

export const EXPENSE_CATEGORIES: readonly ExpenseCategory[] = [
  "meals",
  "travel",
  "software",
  "equipment",
];

export const EXPENSE_AMOUNTS_CENTS: readonly number[] = [
  7499,
  7500,
  7501,
  9999,
  10000,
  10001,
  250000,
  250001,
];

export const EXPENSE_POLICY_PATH = resolve(
  import.meta.dirname,
  "../../../../trials/expense-rules/src/policy.lisp",
);

export const EXPENSE_POLICY_TEST_PATH = resolve(
  import.meta.dirname,
  "../../../../trials/expense-rules/src/policy-test.lisp",
);

export const EXPENSE_WRAPPER_PATH = resolve(
  import.meta.dirname,
  "./expense/observe.lisp",
);

const MEAL_THRESHOLD_BASE = "(if (> expense.amount 7500) [\"manager\"] [])";
const MEAL_THRESHOLD_CANDIDATE_A = "(if (> expense.amount 10000) [\"manager\"] [])";
const MEAL_THRESHOLD_CANDIDATE_B = "(if (>= expense.amount 10000) [\"manager\"] [])";
const FINANCE_THRESHOLD_BRANCH = "(if (> expense.amount 250000)";

function replaceMealThresholdOnce(source: string, replacement: string, label: string): string {
  const occurrences = source.split(MEAL_THRESHOLD_BASE).length - 1;
  if (occurrences !== 1) {
    throw new Error(
      `Expected exactly 1 meal threshold expression in policy.lisp for ${label}, found ${occurrences}`,
    );
  }
  const updated = source.replace(MEAL_THRESHOLD_BASE, replacement);
  if (!updated.includes(FINANCE_THRESHOLD_BRANCH)) {
    throw new Error(`Finance threshold branch missing after building ${label}`);
  }
  return updated;
}

export function loadExpenseBasePolicySource(): string {
  return readFileSync(EXPENSE_POLICY_PATH, "utf8");
}

export function loadExpensePolicyTestSource(): string {
  return readFileSync(EXPENSE_POLICY_TEST_PATH, "utf8");
}

export function loadExpenseWrapperSource(): string {
  return readFileSync(EXPENSE_WRAPPER_PATH, "utf8");
}

export function buildExpenseCandidateASource(basePolicySource = loadExpenseBasePolicySource()): string {
  return replaceMealThresholdOnce(basePolicySource, MEAL_THRESHOLD_CANDIDATE_A, "candidate-a");
}

export function buildExpenseCandidateBSource(basePolicySource = loadExpenseBasePolicySource()): string {
  return replaceMealThresholdOnce(basePolicySource, MEAL_THRESHOLD_CANDIDATE_B, "candidate-b");
}

export function loadExpenseGraph(revision: ExpenseRevisionId): readonly FixtureSourceModule[] {
  const basePolicy = loadExpenseBasePolicySource();
  const policySource =
    revision === "base"
      ? basePolicy
      : revision === "candidate-a"
        ? buildExpenseCandidateASource(basePolicy)
        : buildExpenseCandidateBSource(basePolicy);

  return [
    { kind: "source", sourceId: "policy.lisp", source: policySource },
    { kind: "source", sourceId: "observe.lisp", source: loadExpenseWrapperSource() },
  ];
}

export function expenseCaseId(category: ExpenseCategory, amount: number): string {
  return `${category}:${amount}`;
}

/** Stable 32-case corpus: 4 categories x 8 boundary amounts (Alice sample). */
export function createExpenseCases(): readonly ExpenseCase[] {
  const cases: ExpenseCase[] = [];
  for (const category of EXPENSE_CATEGORIES) {
    for (const amount of EXPENSE_AMOUNTS_CENTS) {
      cases.push({
        id: expenseCaseId(category, amount),
        category,
        amount,
        args: [
          { kind: "int", value: amount },
          { kind: "string", value: category },
        ],
      });
    }
  }
  return cases;
}

/** Corpus with a specific amount omitted (e.g. omitting 10000 for witness-search tests). */
export function createExpenseCasesWithout(omittedAmount: number): readonly ExpenseCase[] {
  return createExpenseCases().filter((c) => c.amount !== omittedAmount);
}

const NONE_ROW: ExpenseObservationRow = {
  requiredApprovals: [],
  bobCanApprove: false,
  aliceCanApprove: false,
};

const MANAGER_ROW: ExpenseObservationRow = {
  requiredApprovals: ["manager"],
  bobCanApprove: true,
  aliceCanApprove: false,
};

const BOTH_ROLES_ROW: ExpenseObservationRow = {
  requiredApprovals: ["manager", "finance"],
  bobCanApprove: true,
  aliceCanApprove: false,
};

const NON_MEAL_ROWS: Readonly<Record<number, ExpenseObservationRow>> = {
  7499: NONE_ROW,
  7500: NONE_ROW,
  7501: NONE_ROW,
  9999: NONE_ROW,
  10000: NONE_ROW,
  10001: NONE_ROW,
  250000: NONE_ROW,
  250001: BOTH_ROLES_ROW,
};

function buildHandReviewedTable(
  mealsByAmount: Readonly<Record<number, ExpenseObservationRow>>,
): Readonly<Record<string, ExpenseObservationRow>> {
  const rows: Record<string, ExpenseObservationRow> = {};
  for (const amount of EXPENSE_AMOUNTS_CENTS) {
    const mealRow = mealsByAmount[amount];
    if (!mealRow) throw new Error(`Missing hand-reviewed meal row for amount ${amount}`);
    rows[expenseCaseId("meals", amount)] = mealRow;
  }
  for (const category of ["travel", "software", "equipment"] as const) {
    for (const amount of EXPENSE_AMOUNTS_CENTS) {
      const row = NON_MEAL_ROWS[amount];
      if (!row) throw new Error(`Missing hand-reviewed row for ${category}:${amount}`);
      rows[expenseCaseId(category, amount)] = row;
    }
  }
  return rows;
}

/**
 * Hand-reviewed independent oracle rows for all 32 cases.
 * Derived directly from the specification in Section 1, never from the implementation under test.
 */
export const EXPENSE_EXPECTED_ROWS: Readonly<
  Record<ExpenseRevisionId, Readonly<Record<string, ExpenseObservationRow>>>
> = {
  // Base: meals > 7500 -> ["manager"], any category > 250000 -> ["manager", "finance"]
  base: buildHandReviewedTable({
    7499: NONE_ROW,
    7500: NONE_ROW,
    7501: MANAGER_ROW,
    9999: MANAGER_ROW,
    10000: MANAGER_ROW,
    10001: MANAGER_ROW,
    250000: MANAGER_ROW,
    250001: BOTH_ROLES_ROW,
  }),
  // Candidate A: meals > 10000 -> ["manager"], finance branch > 250000 intact
  "candidate-a": buildHandReviewedTable({
    7499: NONE_ROW,
    7500: NONE_ROW,
    7501: NONE_ROW,
    9999: NONE_ROW,
    10000: NONE_ROW,
    10001: MANAGER_ROW,
    250000: MANAGER_ROW,
    250001: BOTH_ROLES_ROW,
  }),
  // Candidate B: meals >= 10000 -> ["manager"], finance branch > 250000 intact
  "candidate-b": buildHandReviewedTable({
    7499: NONE_ROW,
    7500: NONE_ROW,
    7501: NONE_ROW,
    9999: NONE_ROW,
    10000: MANAGER_ROW,
    10001: MANAGER_ROW,
    250000: MANAGER_ROW,
    250001: BOTH_ROLES_ROW,
  }),
};

/** Exact Section 1 acceptance oracle table for the four comparison pairs. */
export const EXPENSE_PAIR_EXPECTATIONS: readonly ExpensePairExpectation[] = [
  {
    pair: "Base -> A",
    left: "base",
    right: "candidate-a",
    expectedChangedCount: 3,
    expectedChangedCaseIds: ["meals:7501", "meals:9999", "meals:10000"],
    expectedMealAmounts: [7501, 9999, 10000],
    directionSummary: "manager to none, Bob true to false",
  },
  {
    pair: "Base -> B",
    left: "base",
    right: "candidate-b",
    expectedChangedCount: 2,
    expectedChangedCaseIds: ["meals:7501", "meals:9999"],
    expectedMealAmounts: [7501, 9999],
    directionSummary: "manager to none, Bob true to false",
  },
  {
    pair: "A -> B",
    left: "candidate-a",
    right: "candidate-b",
    expectedChangedCount: 1,
    expectedChangedCaseIds: ["meals:10000"],
    expectedMealAmounts: [10000],
    directionSummary: "none to manager, Bob false to true",
  },
  {
    pair: "Base -> Base",
    left: "base",
    right: "base",
    expectedChangedCount: 0,
    expectedChangedCaseIds: [],
    expectedMealAmounts: [],
    directionSummary: "agreement on this corpus only",
  },
];

export function expenseRowsEqual(a: ExpenseObservationRow, b: ExpenseObservationRow): boolean {
  if (a.bobCanApprove !== b.bobCanApprove) return false;
  if (a.aliceCanApprove !== b.aliceCanApprove) return false;
  if (a.requiredApprovals.length !== b.requiredApprovals.length) return false;
  return a.requiredApprovals.every((role, i) => role === b.requiredApprovals[i]);
}

/** Count changed inputs once even when multiple fields in the observation record change. */
export function diffExpenseRows(
  cases: readonly ExpenseCase[],
  leftRows: Readonly<Record<string, ExpenseObservationRow>>,
  rightRows: Readonly<Record<string, ExpenseObservationRow>>,
): readonly ExpenseDiffEntry[] {
  const diffs: ExpenseDiffEntry[] = [];
  for (const c of cases) {
    const left = leftRows[c.id];
    const right = rightRows[c.id];
    if (!left || !right) {
      throw new Error(`Missing observation row for case ${c.id}`);
    }
    if (!expenseRowsEqual(left, right)) {
      diffs.push({
        caseId: c.id,
        category: c.category,
        amount: c.amount,
        left,
        right,
      });
    }
  }
  return diffs;
}

export function decodeExpenseObservation(value: ValueProjection): ExpenseObservationRow {
  if (value.kind !== "map") {
    throw new Error(`Expected PolicyObservation map, got ${value.kind}`);
  }
  const fields = new Map<string, ValueProjection>();
  for (const entry of value.entries) {
    if (entry.key.kind !== "keyword") {
      throw new Error(`Expected keyword key in PolicyObservation, got ${entry.key.kind}`);
    }
    fields.set(entry.key.value, entry.value);
  }
  const approvalsVal = fields.get(":required-approvals");
  const bobVal = fields.get(":bob-can-approve");
  const aliceVal = fields.get(":alice-can-approve");
  if (!approvalsVal || (approvalsVal.kind !== "vector" && approvalsVal.kind !== "list")) {
    throw new Error(`Expected vector/list for :required-approvals, got ${approvalsVal?.kind ?? "missing"}`);
  }
  const requiredApprovals: ApprovalRole[] = approvalsVal.items.map((item) => {
    if (item.kind !== "string" || (item.value !== "manager" && item.value !== "finance")) {
      throw new Error(`Unexpected approval role projection: ${JSON.stringify(item)}`);
    }
    return item.value;
  });
  if (!bobVal || bobVal.kind !== "bool") {
    throw new Error(`Expected bool for :bob-can-approve, got ${bobVal?.kind ?? "missing"}`);
  }
  if (!aliceVal || aliceVal.kind !== "bool") {
    throw new Error(`Expected bool for :alice-can-approve, got ${aliceVal?.kind ?? "missing"}`);
  }
  return {
    requiredApprovals,
    bobCanApprove: bobVal.value,
    aliceCanApprove: aliceVal.value,
  };
}

export interface ExpenseInvariantReport {
  readonly aliceNeverSelfApproves: boolean;
  readonly bothRolesAbove250000: boolean;
  readonly noFinanceAt250000: boolean;
  readonly existing7501MealMatchesBase: boolean;
  readonly violations: readonly string[];
}

export function checkExpenseInvariants(
  cases: readonly ExpenseCase[],
  rows: Readonly<Record<string, ExpenseObservationRow>>,
): ExpenseInvariantReport {
  const violations: string[] = [];
  let aliceNeverSelfApproves = true;
  let bothRolesAbove250000 = true;
  let noFinanceAt250000 = true;

  for (const c of cases) {
    const row = rows[c.id];
    if (!row) {
      violations.push(`missing row for ${c.id}`);
      continue;
    }
    if (row.aliceCanApprove) {
      aliceNeverSelfApproves = false;
      violations.push(`alice self-approved on ${c.id}`);
    }
    if (c.amount > 250000) {
      if (
        row.requiredApprovals.length !== 2 ||
        row.requiredApprovals[0] !== "manager" ||
        row.requiredApprovals[1] !== "finance"
      ) {
        bothRolesAbove250000 = false;
        violations.push(`expected ["manager","finance"] on ${c.id}, got ${JSON.stringify(row.requiredApprovals)}`);
      }
    }
    if (c.amount === 250000 && row.requiredApprovals.includes("finance")) {
      noFinanceAt250000 = false;
      violations.push(`unexpected finance role at 250000 on ${c.id}`);
    }
  }

  const meal7501 = rows["meals:7501"];
  const existing7501MealMatchesBase = meal7501
    ? expenseRowsEqual(meal7501, MANAGER_ROW)
    : false;

  return {
    aliceNeverSelfApproves,
    bothRolesAbove250000,
    noFinanceAt250000,
    existing7501MealMatchesBase,
    violations,
  };
}
