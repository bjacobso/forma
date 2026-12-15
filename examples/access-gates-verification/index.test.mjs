import assert from "node:assert/strict";
import test from "node:test";
import { runAccessGatesVerificationDemo } from "./index.mjs";

test("access-gates-verification proves finite gate, refutes naive negation under :three-valued, and flags vacuous check", async () => {
  const { gatesReport } = await runAccessGatesVerificationDemo();

  assert.equal(gatesReport.evidence.length, 3);
  const byName = Object.fromEntries(
    gatesReport.evidence.map((ev) => [ev.name, ev]),
  );

  // 1. Proven gate
  const proven = byName["viewers-blocked-in-prod"];
  assert.equal(proven.verdict, "proven");
  assert.deepEqual(proven.bounds, []);
  assert.ok(
    proven.assumptions.includes("Missing-fact semantics: :three-valued."),
  );

  // 2. Refuted gate under :three-valued with exact witness and Markdown span
  const refuted = byName["deployers-without-mfa-blocked-in-prod"];
  assert.equal(refuted.verdict, "refuted");
  assert.equal(refuted.answer.status, "counterexample");
  assert.equal(refuted.answer.revalidated, true);
  assert.equal(refuted.answer.witness.revalidated, true);
  assert.deepEqual(refuted.answer.witness.assignments, {
    "req.env": "prod",
    "req.identity.role": "deployer",
    "req.identity.mfa_verified": { $absent: true },
  });
  assert.equal(refuted.answer.witness.span.sourceId, "gates.md");
  assert.equal(refuted.answer.witness.span.startLine, 30);
  assert.equal(refuted.answer.witness.span.startColumn, 1);
  assert.ok(
    refuted.assumptions.includes("Missing-fact semantics: :three-valued."),
  );

  // 3. Vacuous gate check
  const vacuous = byName["contradictory-env-gate"];
  assert.equal(vacuous.vacuous, true);
  assert.equal(vacuous.contradictoryAssumptions, true);
  assert.ok(
    gatesReport.diagnostics.some((d) => d.code === "symbolic/vacuous-guarantee"),
  );
});

test("access-gates-verification reports unknown without intBounds and bounded with finite Int window", async () => {
  const { unboundedBudgetReport, boundedBudgetReport } =
    await runAccessGatesVerificationDemo();

  assert.equal(unboundedBudgetReport.diagnostics.length, 0);
  assert.equal(unboundedBudgetReport.evidence.length, 1);
  assert.equal(unboundedBudgetReport.evidence[0].verdict, "unknown");

  assert.equal(boundedBudgetReport.diagnostics.length, 0);
  assert.equal(boundedBudgetReport.evidence.length, 1);
  assert.equal(boundedBudgetReport.evidence[0].verdict, "bounded");
  assert.ok(boundedBudgetReport.evidence[0].bounds.length > 0);
  assert.equal(boundedBudgetReport.evidence[0].bounds[0].kind, "int-window");
});
