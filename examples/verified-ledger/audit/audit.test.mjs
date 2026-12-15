import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  runEvidenceAudit,
  verifyDigestsAndReport,
  runIndependentZ3Check,
  runIndependentLeanCheck,
  recomputeIndependentCounts,
  inspectArithmeticBoundaries,
} from "./index.mjs";

describe("Card 5B: independent evidence audit", () => {
  it("verifies on-disk source digests, frozen hashes, and recorded-run.json schema & evidenceHash", () => {
    const result = verifyDigestsAndReport({ allowCrossPlatformToolVersions: true });
    assert.equal(result.ok, true, `Digest/report verification failed: ${JSON.stringify(result)}`);
    assert.equal(result.transitionMatchesFrozen, true);
    assert.equal(result.lawsMatchesFrozen, true);
    assert.equal(result.operationMatchesFrozen, true);
    assert.equal(result.oracleIndexMatchesFrozen, true);
    assert.equal(result.evidenceHashMatches, true);
    assert.equal(result.schemaValidation.ok, true);
    assert.equal(typeof result.toolVersions.z3Installed, "string");
    assert.equal(typeof result.toolVersions.z3Recorded, "string");
    assert.equal(typeof result.toolVersions.leanInstalled, "string");
    assert.equal(typeof result.toolVersions.leanRecorded, "string");
  });

  it("independently reconstructs and executes L2-conservation in Z3 for base (unsat) and M1 (sat with concrete model)", () => {
    const z3Result = runIndependentZ3Check();
    assert.equal(z3Result.ok, true, `Independent Z3 check failed: ${JSON.stringify(z3Result)}`);
    assert.equal(z3Result.base.status, "unsat");
    assert.equal(z3Result.m1.status, "sat");
    assert.ok(z3Result.m1.model, "M1 must produce a concrete counterexample model");
    const { a, b, n, s, nextDebit, nextCredit } = z3Result.m1.model;
    assert.equal(s, false);
    assert.ok(n > 0 && n <= a, "M1 counterexample must satisfy transferAllowed");
    assert.notEqual(
      nextDebit + nextCredit,
      a + b,
      "M1 counterexample must violate conservation (debitAfter + creditAfter != debitBefore + creditBefore)",
    );
  });

  it("independently reconstructs and checks L2-conservation in Lean 4 with only standard axioms", () => {
    const leanResult = runIndependentLeanCheck();
    assert.equal(leanResult.ok, true, `Independent Lean check failed: ${JSON.stringify(leanResult)}`);
    assert.equal(leanResult.exitCode, 0);
    assert.equal(leanResult.onlyStandardAxioms, true);
    assert.equal(leanResult.containsSorry, false);
  });

  it("independently recomputes 350-case grid counts and M1/M2/M3 diffs without importing oracle/index.mjs", () => {
    const counts = recomputeIndependentCounts();
    assert.equal(counts.ok, true, `Independent counts failed: ${JSON.stringify(counts)}`);
    assert.equal(counts.total, 350);
    assert.equal(counts.base.Success, 50);
    assert.equal(counts.base.SameAccount, 175);
    assert.equal(counts.base.InvalidAmount, 50);
    assert.equal(counts.base.InsufficientFunds, 75);
    assert.equal(counts.mutants.M1.changedCount, 50);
    assert.equal(counts.mutants.M1.firstChangedKey, "(1,0,1,false)");
    assert.equal(counts.mutants.M2.changedCount, 20);
    assert.equal(counts.mutants.M2.firstChangedKey, "(1,0,1,false)");
    assert.equal(counts.mutants.M3.changedCount, 50);
    assert.equal(counts.mutants.M3.conservationViolations, 0);
    assert.equal(counts.mutants.M3.firstChangedKey, "(1,0,1,false)");
  });

  it("inspects arithmetic boundaries and records falsification attempts without falsifying the headline", () => {
    const boundaries = inspectArithmeticBoundaries();
    assert.equal(boundaries.ok, true);
    assert.equal(boundaries.singleStepMaxCredit, 2_000_000);
    assert.equal(boundaries.withinJsSafeInteger, true);
    assert.equal(boundaries.closedUnderRepeatedTransfers, false);
    assert.equal(boundaries.headlineFalsified, false);
    assert.ok(Array.isArray(boundaries.falsificationAttempts) && boundaries.falsificationAttempts.length >= 4);
  });

  it("runEvidenceAudit() returns complete passing audit payload with explicit claims established and not established", () => {
    const audit = runEvidenceAudit({ allowCrossPlatformToolVersions: true });
    assert.equal(audit.ok, true, `Full evidence audit failed: ${JSON.stringify(audit, null, 2)}`);
    assert.equal(audit.headlineFalsified, false);
    assert.equal(audit.digestsVerified.ok, true);
    assert.equal(audit.independentZ3.ok, true);
    assert.equal(audit.independentLean.ok, true);
    assert.equal(audit.independentCounts.ok, true);
    assert.ok(Array.isArray(audit.claimsEstablished) && audit.claimsEstablished.length >= 4);
    assert.ok(Array.isArray(audit.claimsNotEstablished) && audit.claimsNotEstablished.length >= 5);

    const notEstablishedText = audit.claimsNotEstablished.join(" ").toLowerCase();
    assert.match(notEstablishedText, /translation/);
    assert.match(notEstablishedText, /single-step|repeated/);
    assert.match(notEstablishedText, /durability|concurrency|authorization/);
    assert.match(notEstablishedText, /finite grammar|general synthesis/);
    assert.match(notEstablishedText, /comparative|benchmark/);
  });

  it("negative control: tampering with recorded report fails schema/hash validation", () => {
    const tampered = verifyDigestsAndReport({
      reportTransform: (report) => ({
        ...report,
        m1Summary: { ...report.m1Summary, changedCount: 49 },
      }),
    });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.evidenceHashMatches, false);
  });
});
