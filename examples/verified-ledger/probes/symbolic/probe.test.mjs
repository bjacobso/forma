import assert from "node:assert/strict";
import test from "node:test";
import { runSymbolicProbe } from "./probe.mjs";

test("Card 0B symbolic proof feasibility probe", async () => {
  const result = await runSymbolicProbe();
  assert.equal(result.ok, true);
  assert.match(result.solverVersions.z3, /^Z3 version /);
  assert.match(result.solverVersions.lean, /^Lean \(version /);

  // Correct transfer: both obligations proven by both Z3 and Lean
  assert.deepEqual(
    result.correct.evidence.map((e) => [e.name, e.backend, e.answer.status]),
    [
      ["transfer-conservation", "z3-cli", "unsat"],
      ["transfer-conservation", "lean", "checked"],
      ["transfer-nonnegative", "z3-cli", "unsat"],
      ["transfer-nonnegative", "lean", "checked"],
    ],
  );

  // One-cent defect: conservation refuted + revalidated by Z3, inconclusive in Lean;
  // nonnegativity still proven by both
  assert.deepEqual(
    result.defect.evidence.map((e) => [e.name, e.backend, e.answer.status]),
    [
      ["transfer-conservation", "z3-cli", "counterexample"],
      ["transfer-conservation", "lean", "unknown"],
      ["transfer-nonnegative", "z3-cli", "unsat"],
      ["transfer-nonnegative", "lean", "checked"],
    ],
  );

  // Independent evaluator replay confirms 1-cent loss on the Z3 counterexample
  assert.equal(result.defect.evaluatorReplay.defect.eligible, true);
  assert.equal(result.defect.evaluatorReplay.defect.conserved, false);
  assert.equal(
    result.defect.evaluatorReplay.defect.sumBefore -
      result.defect.evaluatorReplay.defect.sumAfter,
    1,
  );
  assert.equal(result.defect.evaluatorReplay.baseline.conserved, true);

  // Absent-binary path fails closed as unknown with reasons
  assert.equal(result.absentBinary.evidence.length, 4);
  for (const row of result.absentBinary.evidence) {
    assert.equal(row.status, "unknown");
    assert.ok(row.reason.length > 0);
  }

  // Empirical fragment probes
  assert.equal(result.fragmentProbes.discardedHmDiagnostic.elaborateOk, true);
  assert.equal(result.fragmentProbes.letBinding.leanEmitted, true);
  assert.equal(result.fragmentProbes.closedRecord.leanEmitted, true);
  assert.equal(result.fragmentProbes.keywordUnion.smtEmitted, true);
  assert.equal(result.fragmentProbes.keywordUnion.leanEmitted, false);
  assert.equal(result.fragmentProbes.nonNullaryTagged.elaborateOk, false);
  assert.equal(result.fragmentProbes.vectorLiteral.elaborateOk, false);
  assert.equal(result.fragmentProbes.multiplication.smtEmitted, true);
  assert.equal(result.fragmentProbes.multiplication.leanEmitted, false);
  assert.equal(result.fragmentProbes.solveQuery.smtEmitted, true);
  assert.equal(result.fragmentProbes.solveQuery.leanEmitted, false);
});
