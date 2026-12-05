import assert from "node:assert/strict";
import test from "node:test";
import { runSymbolicPolicyDemo } from "./index.mjs";

test("symbolic onboarding policy proves invariants, finds witness, and runs at runtime", async () => {
  const { report, runtimeChecks } = await runSymbolicPolicyDemo();

  assert.equal(report.ok, true);
  assert.equal(report.diagnostics.length, 0);
  assert.equal(report.results.length, 3);

  const byName = Object.fromEntries(report.results.map((r) => [r.name, r]));
  assert.equal(byName["review-required-blocks-completion"].verdict, "valid");
  assert.equal(byName["reviewed-employee-can-complete"].verdict, "valid");
  assert.equal(byName["find-blocked-employee"].verdict, "witness");
  assert.equal(byName["find-blocked-employee"].revalidated, true);
  assert.equal(
    byName["find-blocked-employee"].formatted,
    "(witness find-blocked-employee {:emp {:review-required? true :review-done? false}})",
  );

  assert.deepEqual(runtimeChecks, {
    pendingReview: false,
    completedReview: true,
    noReviewNeeded: true,
  });
});
