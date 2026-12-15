/**
 * Card 3C · Independent adversarial verification suite for examples/verified-ledger.
 *
 * Exercises all 15 adversarial attack vectors from PLAN.md Card 3C:
 *  1. Stale or substituted artifacts
 *  2. Swapped revision IDs
 *  3. Mutated law source
 *  4. Truncated solver output
 *  5. Unexpected Lean axioms
 *  6. Solver disagreement / contradictory evidence
 *  7. Missing backend binary
 *  8. Never-reached premise
 *  9. Duplicate witness
 * 10. Unchanged mutation (no-op edit)
 * 11. Exceeded limits
 * 12. Altered generated code
 * 13. Refused post
 * 14. Order independence & fresh-process replay
 * 15. Same mathematical result with different runtime payload cannot authorize a repair
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  DOMAIN_BOUNDS,
  FIRST_CHANGED_TUPLE,
  FROZEN_G1_HASHES,
  FROZEN_G2_HASHES,
  formatCaseKey,
} from "../contract.ts";
import {
  canonicalJson,
  computeEvidenceHash,
  REPORT_SCHEMA_VERSION,
  validateReport,
} from "../fixtures/report/schema.mjs";
import {
  applySyntaxNodeEdits,
  buildRevision,
  RevisionError,
} from "../revisions/index.mjs";
import {
  createEvidenceStore,
  createRevision,
  verifyRepairPatch,
} from "../evidence/engine.mjs";
import {
  createLedgerInspectionClient,
  getDefaultRecordedReportPath,
} from "../sdk/index.mjs";
import {
  checkEvidenceConsistency,
  compareInterpreters,
  compareObservationLists,
  computeCorpusLawApplicability,
  summarizeRevisionComparison,
} from "../compare/index.mjs";
import {
  checkGuardSatisfiability,
  loadLawsSource,
  verifyTransitionLaws,
} from "../proof/index.mjs";
import {
  compileAndLoadTransfer,
  loadOperationSource,
} from "../effect/index.mjs";
import {
  evaluateTransfer,
  evaluateTransferBatch,
  loadTransitionSource,
} from "../evaluator/index.mjs";
import { enumerateGrid } from "../oracle/index.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPLAY_WORKER_PATH = resolve(__dirname, "./replay-worker.mjs");
const VALID_FIXTURE_PATH = resolve(__dirname, "../fixtures/report/valid-report.fixture.json");

const BASE_TRANSITION = loadTransitionSource().source;
const BASE_LAWS = loadLawsSource().source;
const BASE_OPERATION = loadOperationSource().source;
const GRID_350 = enumerateGrid();

async function loadPackage(specifier, workspaceFallback) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(new URL(workspaceFallback, import.meta.url));
  }
}

const { smtBackend } = await loadPackage(
  "@forma-language/forma/verification",
  "../../../packages/forma/dist/verification.mjs",
);
const { createLeanBackend, createZ3CliAdapter } = await loadPackage(
  "@forma-language/forma/node",
  "../../../packages/forma/dist/node.mjs",
);

const tempDirs = [];

function createTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutableScript(dir, filename, scriptBody) {
  const fullPath = join(dir, filename);
  writeFileSync(fullPath, scriptBody, { encoding: "utf8", mode: 0o755 });
  chmodSync(fullPath, 0o755);
  return fullPath;
}

function sha256Digest(text) {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function makeSignedReport(overrides = {}) {
  const base = JSON.parse(readFileSync(VALID_FIXTURE_PATH, "utf8"));
  delete base.fixture;
  delete base.fixtureNote;
  base.schemaVersion = REPORT_SCHEMA_VERSION;
  base.sources = {
    transitionHash: FROZEN_G1_HASHES.transitionSha256,
    lawsHash: FROZEN_G2_HASHES.lawsSha256,
    operationHash: FROZEN_G2_HASHES.operationSha256,
  };
  base.domain.corpusDigest = FROZEN_G1_HASHES.corpusDigest;
  const merged = { ...base, ...overrides };
  if (overrides.sources) {
    merged.sources = { ...base.sources, ...overrides.sources };
  }
  if (overrides.revision) {
    merged.revision = { ...base.revision, ...overrides.revision };
  }
  merged.evidenceHash = computeEvidenceHash(merged);
  merged.approval = {
    approvedBy: "adversarial-test",
    evidenceHash: merged.evidenceHash,
    scope: "adversarial-verification",
  };
  return merged;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Card 3C: Independent adversarial verification suite", () => {
  // ---------------------------------------------------------------------------
  // 1. Stale or substituted artifacts
  // ---------------------------------------------------------------------------
  it("1. Stale or substituted artifacts: stale transition/laws/operation SHA-256 rejected", () => {
    const expectedSources = {
      transitionHash: FROZEN_G1_HASHES.transitionSha256,
      lawsHash: FROZEN_G2_HASHES.lawsSha256,
      operationHash: FROZEN_G2_HASHES.operationSha256,
    };

    const validReport = makeSignedReport();
    const validResult = validateReport(validReport, {
      requireLiveEvidence: true,
      expectedSources,
    });
    assert.equal(validResult.ok, true, `Baseline signed report must pass: ${JSON.stringify(validResult.errors)}`);

    const staleTransition = makeSignedReport({
      sources: {
        transitionHash: sha256Digest(`${BASE_TRANSITION}\n; stale comment\n`),
      },
    });
    const resTransition = validateReport(staleTransition, {
      requireLiveEvidence: true,
      expectedSources,
    });
    assert.equal(resTransition.ok, false, "Stale transition.lisp hash must be rejected");
    assert.ok(
      resTransition.errors.some((e) => e.code === "STALE_SOURCE_HASH" && e.path === "sources.transitionHash"),
      `Expected STALE_SOURCE_HASH on sources.transitionHash, got ${JSON.stringify(resTransition.errors)}`,
    );

    const staleLaws = makeSignedReport({
      sources: {
        lawsHash: sha256Digest(`${BASE_LAWS}\n; stale law comment\n`),
      },
    });
    const resLaws = validateReport(staleLaws, {
      requireLiveEvidence: true,
      expectedSources,
    });
    assert.equal(resLaws.ok, false, "Stale laws.lisp hash must be rejected");
    assert.ok(
      resLaws.errors.some((e) => e.code === "STALE_SOURCE_HASH" && e.path === "sources.lawsHash"),
      `Expected STALE_SOURCE_HASH on sources.lawsHash, got ${JSON.stringify(resLaws.errors)}`,
    );

    const staleOperation = makeSignedReport({
      sources: {
        operationHash: sha256Digest(`${BASE_OPERATION}\n; stale op comment\n`),
      },
    });
    const resOp = validateReport(staleOperation, {
      requireLiveEvidence: true,
      expectedSources,
    });
    assert.equal(resOp.ok, false, "Stale operation.lisp hash must be rejected");
    assert.ok(
      resOp.errors.some((e) => e.code === "STALE_SOURCE_HASH" && e.path === "sources.operationHash"),
      `Expected STALE_SOURCE_HASH on sources.operationHash, got ${JSON.stringify(resOp.errors)}`,
    );

    // Substituted fixture masquerading as live evidence
    const fixtureReport = makeSignedReport({ fixture: true });
    const resFixture = validateReport(fixtureReport, {
      requireLiveEvidence: true,
      expectedSources,
    });
    assert.equal(resFixture.ok, false);
    assert.ok(resFixture.errors.some((e) => e.code === "FIXTURE_NOT_ALLOWED"));

    // Stale transition source passed to buildRevision
    assert.throws(
      () => buildRevision(`${BASE_TRANSITION}\n; substituted\n`, "M1"),
      (err) => err instanceof RevisionError && err.code === "STALE_BASE_DIGEST",
    );
  });

  // ---------------------------------------------------------------------------
  // 2. Swapped revision IDs
  // ---------------------------------------------------------------------------
  it("2. Swapped revision IDs: M1 evidence hash or source hash under revisionId 'base' rejected", () => {
    const m1Revision = buildRevision(BASE_TRANSITION, "M1");
    assert.notEqual(m1Revision.sha256, FROZEN_G1_HASHES.transitionSha256);

    const expectedBaseSources = {
      transitionHash: FROZEN_G1_HASHES.transitionSha256,
      lawsHash: FROZEN_G2_HASHES.lawsSha256,
      operationHash: FROZEN_G2_HASHES.operationSha256,
    };

    // Attack 2a: Present M1's source hash while claiming revision.id = "base"
    const swappedSourceReport = makeSignedReport({
      revision: { id: "base", parentId: null, mutationId: null },
      sources: { transitionHash: m1Revision.sha256 },
    });
    const resSwappedSource = validateReport(swappedSourceReport, {
      requireLiveEvidence: true,
      expectedSources: expectedBaseSources,
    });
    assert.equal(resSwappedSource.ok, false);
    assert.ok(
      resSwappedSource.errors.some((e) => e.code === "STALE_SOURCE_HASH" && e.path === "sources.transitionHash"),
      `Expected STALE_SOURCE_HASH for M1 source under base, got ${JSON.stringify(resSwappedSource.errors)}`,
    );

    // Attack 2b: Take a valid M1 report, rewrite revision.id to "base" without resigning evidenceHash
    const m1Report = makeSignedReport({
      revision: { id: "M1", parentId: "base", mutationId: "M1" },
      sources: { transitionHash: m1Revision.sha256 },
    });
    const relabeledReport = {
      ...m1Report,
      revision: { id: "base", parentId: null, mutationId: null },
    };
    const resRelabeled = validateReport(relabeledReport, { requireLiveEvidence: true });
    assert.equal(resRelabeled.ok, false);
    assert.ok(
      resRelabeled.errors.some((e) => e.code === "EVIDENCE_HASH_MISMATCH"),
      `Expected EVIDENCE_HASH_MISMATCH on swapped revision.id, got ${JSON.stringify(resRelabeled.errors)}`,
    );

    // Attack 2c: Keep base payload but substitute M1's evidenceHash / approval hash
    const baseReport = makeSignedReport({
      revision: { id: "base", parentId: null, mutationId: null },
    });
    const swappedApproval = {
      ...baseReport,
      approval: { ...baseReport.approval, evidenceHash: m1Report.evidenceHash },
    };
    const resApproval = validateReport(swappedApproval, {
      requireLiveEvidence: true,
      expectedSources: expectedBaseSources,
    });
    assert.equal(resApproval.ok, false);
    assert.ok(
      resApproval.errors.some((e) => e.code === "APPROVAL_HASH_MISMATCH"),
      `Expected APPROVAL_HASH_MISMATCH, got ${JSON.stringify(resApproval.errors)}`,
    );
  });

  // ---------------------------------------------------------------------------
  // 3. Mutated law source
  // ---------------------------------------------------------------------------
  it("3. Mutated law source: weakening L2-conservation to (= 1 1) drifts lawsSha256 and is rejected", async () => {
    const l2Target = `:holds (and (= (+ (next-debit a n s) (next-credit a b n s))
                 (+ a b))
              (= (+ (debit-delta a n s) (credit-delta a n s))
                 0))`;
    assert.ok(BASE_LAWS.includes(l2Target), "Expected canonical L2-conservation body in laws.lisp");

    const weakenedLaws = BASE_LAWS.replace(l2Target, ":holds (= 1 1)");
    const weakenedLawsSha256 = sha256Digest(weakenedLaws);
    assert.notEqual(
      weakenedLawsSha256,
      FROZEN_G2_HASHES.lawsSha256,
      "Weakening L2-conservation must change lawsSha256",
    );

    // Demonstrate why the hash lock is critical: on M1, weakened L2 vacuously passes Z3!
    const m1 = buildRevision(BASE_TRANSITION, "M1");
    const weakenedProof = await verifyTransitionLaws(m1.source, {
      lawsSource: weakenedLaws,
      includeZ3: true,
      includeLean: false,
    });
    assert.equal(weakenedProof.ok, true);
    const l2Row = weakenedProof.evidence.find((e) => e.lawId === "L2-conservation");
    assert.ok(l2Row);
    assert.equal(
      l2Row.grade,
      "z3-unsat",
      "Weakened L2 (= 1 1) falsely proves on M1, demonstrating why frozen lawsSha256 is essential",
    );

    // Defense: validateReport rejects the report against FROZEN_G2_HASHES.lawsSha256
    const reportWithWeakenedLaws = makeSignedReport({
      sources: { lawsHash: weakenedLawsSha256 },
    });
    const validation = validateReport(reportWithWeakenedLaws, {
      requireLiveEvidence: true,
      expectedSources: {
        transitionHash: FROZEN_G1_HASHES.transitionSha256,
        lawsHash: FROZEN_G2_HASHES.lawsSha256,
        operationHash: FROZEN_G2_HASHES.operationSha256,
      },
    });
    assert.equal(validation.ok, false);
    assert.ok(
      validation.errors.some((e) => e.code === "STALE_SOURCE_HASH" && e.path === "sources.lawsHash"),
      `Mutated law source must fail validation with STALE_SOURCE_HASH: ${JSON.stringify(validation.errors)}`,
    );
  });

  // ---------------------------------------------------------------------------
  // 4. Truncated solver output
  // ---------------------------------------------------------------------------
  it("4. Truncated solver output: fake Z3 returning empty/truncated output yields unknown/unavailable, NEVER z3-unsat", async () => {
    const dir = createTempDir("forma-adv-z3-");

    const fakeEmptyZ3 = writeExecutableScript(
      dir,
      "fake-z3-empty.sh",
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "Z3 version 5.5.0-fake-empty"
  exit 0
fi
cat >/dev/null
exit 0
`,
    );

    const fakeTruncatedUnsatZ3 = writeExecutableScript(
      dir,
      "fake-z3-trunc-unsat.sh",
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "Z3 version 5.5.0-fake-trunc"
  exit 0
fi
cat >/dev/null
printf "unsa"
exit 0
`,
    );

    const fakeTruncatedModelZ3 = writeExecutableScript(
      dir,
      "fake-z3-trunc-model.sh",
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "Z3 version 5.5.0-fake-trunc-model"
  exit 0
fi
cat >/dev/null
printf "sat\\n(model\\n  (define-fun a () Int"
exit 0
`,
    );

    for (const [label, scriptPath] of [
      ["empty", fakeEmptyZ3],
      ["truncated-unsat", fakeTruncatedUnsatZ3],
      ["truncated-model", fakeTruncatedModelZ3],
    ]) {
      const report = await verifyTransitionLaws(BASE_TRANSITION, {
        z3Path: scriptPath,
        includeZ3: true,
        includeLean: false,
      });
      assert.equal(report.ok, true);
      assert.ok(report.evidence.length >= 5, `${label}: expected evidence rows`);
      assert.equal(report.summary.allProved, false, `${label}: allProved must be false`);
      for (const row of report.evidence) {
        assert.notEqual(row.grade, "z3-unsat", `${label}: ${row.lawId} must NEVER be z3-unsat`);
        assert.notEqual(row.grade, "replayed-counterexample", `${label}: ${row.lawId} must NEVER be replayed-counterexample`);
        assert.ok(
          row.grade === "unknown" || row.grade === "unavailable",
          `${label}: ${row.lawId} expected unknown/unavailable, got ${row.grade}`,
        );
      }
    }
  });

  // ---------------------------------------------------------------------------
  // 5. Unexpected Lean axioms
  // ---------------------------------------------------------------------------
  it("5. Unexpected Lean axioms: fake Lean printing sorryAx or custom axiom downgraded to unknown, NEVER lean-checked", async () => {
    const dir = createTempDir("forma-adv-lean-");

    const fakeLeanSorry = writeExecutableScript(
      dir,
      "fake-lean-sorry.sh",
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "Lean (version 4.36.0-fake-sorry)"
  exit 0
fi
cat >/dev/null
echo "'formaLaw' depends on axioms: [propext, sorryAx]"
exit 0
`,
    );

    const fakeLeanCustom = writeExecutableScript(
      dir,
      "fake-lean-custom.sh",
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "Lean (version 4.36.0-fake-custom)"
  exit 0
fi
cat >/dev/null
echo "'formaLaw' depends on axioms: [myUncheckedAxiom]"
exit 0
`,
    );

    for (const [label, scriptPath] of [
      ["sorryAx", fakeLeanSorry],
      ["myUncheckedAxiom", fakeLeanCustom],
    ]) {
      const report = await verifyTransitionLaws(BASE_TRANSITION, {
        leanPath: scriptPath,
        includeZ3: false,
        includeLean: true,
      });
      assert.equal(report.ok, true);
      assert.ok(report.evidence.length >= 5);
      assert.equal(report.summary.allProved, false);
      for (const row of report.evidence) {
        assert.equal(
          row.grade,
          "unknown",
          `${label}: ${row.lawId} must be downgraded to unknown, got ${row.grade}`,
        );
        assert.notEqual(row.grade, "lean-checked");
        assert.ok(
          typeof row.reason === "string" && row.reason.includes("Unexpected Lean axiom"),
          `${label}: expected axiom rejection reason, got ${JSON.stringify(row.reason)}`,
        );
      }
    }

    // Second-line defense: even if a rogue backend directly returns status:"checked" with sorryAx,
    // verifyTransitionLaws itself downgrades it to "unknown".
    const rogueLeanBackend = {
      name: "lean",
      translator: "forma-lean/v1",
      assumptions: ["Rogue backend returning sorryAx"],
      async verify() {
        return {
          status: "checked",
          version: "rogue-lean-0.0",
          axioms: ["propext", "sorryAx"],
        };
      },
    };
    const rogueReport = await verifyTransitionLaws(BASE_TRANSITION, {
      customBackends: [rogueLeanBackend],
    });
    assert.equal(rogueReport.summary.allProved, false);
    for (const row of rogueReport.evidence) {
      assert.equal(row.grade, "unknown");
      assert.ok(row.reason?.includes("Unexpected Lean axioms"));
    }
  });

  // ---------------------------------------------------------------------------
  // 6. Solver disagreement / contradictory evidence
  // ---------------------------------------------------------------------------
  it("6. Solver disagreement / contradictory evidence: z3-unsat + replayed-counterexample fails checkEvidenceConsistency, validateReport, and verifyTransitionLaws", async () => {
    const obligationHash = sha256Digest("L2-conservation-obligation");
    const contradictoryRows = [
      {
        lawId: "L2-conservation",
        obligationHash,
        span: { file: "examples/verified-ledger/laws.lisp", startLine: 50, endLine: 58 },
        backend: "z3-cli",
        translator: "forma-smtlib/v1",
        assumptions: ["Trusted Z3"],
        grade: "z3-unsat",
      },
      {
        lawId: "L2-conservation",
        obligationHash,
        span: { file: "examples/verified-ledger/laws.lisp", startLine: 50, endLine: 58 },
        backend: "z3-cli-alt",
        translator: "forma-smtlib/v1",
        assumptions: ["Trusted Z3"],
        grade: "replayed-counterexample",
        revalidated: true,
        model: { a: 1, b: 0, n: 1, s: false },
      },
    ];

    // 6a. checkEvidenceConsistency
    const consistency = checkEvidenceConsistency(contradictoryRows);
    assert.equal(consistency.ok, false);
    assert.equal(consistency.status, "contradictory");
    assert.equal(consistency.contradictions.length, 1);
    assert.ok(consistency.errors.some((e) => e.code === "CONTRADICTORY_EVIDENCE"));

    // 6b. validateReport
    const report = makeSignedReport({ lawEvidence: contradictoryRows });
    const validation = validateReport(report, { requireLiveEvidence: true });
    assert.equal(validation.ok, false);
    assert.ok(
      validation.errors.some((e) => e.code === "CONTRADICTORY_EVIDENCE"),
      `Expected CONTRADICTORY_EVIDENCE, got ${JSON.stringify(validation.errors)}`,
    );

    // 6c. verifyTransitionLaws with disagreeing backends on M1 (real Z3 counterexample + rogue unsat backend)
    const m1 = buildRevision(BASE_TRANSITION, "M1");
    const rogueUnsatBackend = {
      name: "rogue-unsat",
      translator: "rogue/v1",
      assumptions: ["Adversarial false unsat backend"],
      async verify() {
        return { status: "unsat", version: "rogue-0.0" };
      },
    };
    const realZ3 = smtBackend(createZ3CliAdapter({ binary: "z3", timeoutMs: 15_000 }));
    const disagreeReport = await verifyTransitionLaws(m1.source, {
      customBackends: [rogueUnsatBackend, realZ3],
    });
    assert.equal(disagreeReport.ok, false, "Contradictory proof + replayed counterexample must fail closed");
    assert.equal(disagreeReport.summary.allProved, false);
    assert.ok(disagreeReport.summary.contradictions.length >= 1);
    assert.ok(disagreeReport.error?.includes("Contradictory"));
  });

  // ---------------------------------------------------------------------------
  // 7. Missing backend binary
  // ---------------------------------------------------------------------------
  it("7. Missing backend binary: nonexistent z3Path and leanPath produce unavailable/unknown, never fabricated proof", async () => {
    const missingZ3 = "/nonexistent/forma-adversarial-missing-z3";
    const missingLean = "/nonexistent/forma-adversarial-missing-lean";

    const proofReport = await verifyTransitionLaws(BASE_TRANSITION, {
      z3Path: missingZ3,
      leanPath: missingLean,
      includeZ3: true,
      includeLean: true,
    });
    assert.equal(proofReport.ok, true);
    assert.equal(proofReport.summary.allProved, false);
    assert.ok(proofReport.evidence.length >= 10);
    for (const row of proofReport.evidence) {
      assert.ok(
        row.grade === "unavailable" || row.grade === "unknown",
        `Expected unavailable/unknown for ${row.backend}:${row.lawId}, got ${row.grade}`,
      );
      assert.notEqual(row.grade, "z3-unsat");
      assert.notEqual(row.grade, "lean-checked");
      assert.ok(typeof row.reason === "string" && row.reason.length > 0);
    }

    const guardReport = await checkGuardSatisfiability(BASE_TRANSITION, BASE_LAWS, {
      z3Path: missingZ3,
    });
    assert.equal(guardReport.ok, true);
    assert.equal(guardReport.allSatisfiable, false);
    assert.ok(guardReport.witnesses.length >= 5);
    for (const w of guardReport.witnesses) {
      assert.ok(w.grade === "unavailable" || w.grade === "unknown");
      assert.equal(w.revalidated, false);
    }
  });

  // ---------------------------------------------------------------------------
  // 8. Never-reached premise
  // ---------------------------------------------------------------------------
  it("8. Never-reached premise: unsatisfiable guard fails checkGuardSatisfiability and unreached corpus fails computeCorpusLawApplicability", async () => {
    const vacuousLaws = `
(: in-domain? (-> Int Int Int Bool))
(define in-domain? [a b n]
  (and (>= a 0) (<= a 1000000) (>= b 0) (<= b 1000000) (>= n -1000000) (<= n 1000000)))

(prove L2-vacuous
  :description "Adversarial law with unsatisfiable premise (a < 0 and a > 10)."
  :vars {:a Int :b Int :n Int :s Bool}
  :when (and (< a 0) (> a 10))
  :holds (= 0 1))
`;

    // Even though `(= 0 1)` is false, the vacuous premise makes Z3 say unsat for the proof—
    // checkGuardSatisfiability MUST catch that the premise has 0 witnesses!
    const guardResult = await checkGuardSatisfiability(BASE_TRANSITION, vacuousLaws);
    assert.equal(guardResult.ok, true);
    assert.equal(guardResult.checkedCount, 1);
    assert.equal(guardResult.allSatisfiable, false);
    const revalidatedCount = guardResult.witnesses.filter((w) => w.revalidated === true).length;
    assert.equal(revalidatedCount, 0, "Unsatisfiable premise must have 0 witnesses");
    assert.equal(guardResult.witnesses[0].status, "unsat");
    assert.equal(guardResult.witnesses[0].grade, "unknown");
    assert.ok(guardResult.witnesses[0].reason?.toLowerCase().includes("unsatisfiable"));

    // Runtime corpus applicability: corpus with only rejected cases never reaches L2, L3, L4
    const rejectedOnlyInputs = GRID_350.filter((c) => c.sameAccount === true);
    const { observations: rejectedOnlyObs } = await evaluateTransferBatch(BASE_TRANSITION, rejectedOnlyInputs);
    const appRejectedOnly = computeCorpusLawApplicability(rejectedOnlyObs);
    assert.equal(appRejectedOnly.ok, false);
    assert.equal(appRejectedOnly.allLawsHit, false);
    assert.deepEqual([...appRejectedOnly.unreachedLaws], ["L2", "L3", "L4"]);
    assert.equal(appRejectedOnly.byLaw.L2.applicableCount, 0);
    assert.equal(appRejectedOnly.byLaw.L3.applicableCount, 0);
    assert.equal(appRejectedOnly.byLaw.L4.applicableCount, 0);

    // Corpus with only accepted cases never reaches L5
    const acceptedOnlyInputs = GRID_350.filter((c) => !c.sameAccount && c.amount > 0 && c.amount <= c.debitBefore);
    const { observations: acceptedOnlyObs } = await evaluateTransferBatch(BASE_TRANSITION, acceptedOnlyInputs);
    const appAcceptedOnly = computeCorpusLawApplicability(acceptedOnlyObs);
    assert.equal(appAcceptedOnly.ok, false);
    assert.equal(appAcceptedOnly.allLawsHit, false);
    assert.deepEqual([...appAcceptedOnly.unreachedLaws], ["L5"]);
    assert.equal(appAcceptedOnly.byLaw.L5.applicableCount, 0);
  });

  // ---------------------------------------------------------------------------
  // 9. Duplicate witness
  // ---------------------------------------------------------------------------
  it("9. Duplicate witness: duplicate counterexample/witness entries do not inflate distinct obligation or witness count", () => {
    const obligationHash = sha256Digest("L2-conservation-m1");
    const duplicateCounterexample = {
      lawId: "L2-conservation",
      obligationHash,
      span: { file: "examples/verified-ledger/laws.lisp", startLine: 50, endLine: 58 },
      backend: "z3-cli",
      translator: "forma-smtlib/v1",
      assumptions: ["Trusted Z3"],
      grade: "replayed-counterexample",
      revalidated: true,
      model: { a: 1, b: 0, n: 1, s: false },
    };

    const fiveCopies = Array.from({ length: 5 }, () => ({ ...duplicateCounterexample }));
    const consistency = checkEvidenceConsistency(fiveCopies);
    assert.equal(consistency.ok, true);
    assert.equal(
      consistency.obligationCount,
      1,
      "5 duplicate entries for the same obligation must collapse to obligationCount === 1",
    );

    // Canonical witness deduplication: identical models collapse to 1 distinct witness key
    const distinctWitnessKeys = new Set(
      fiveCopies.map((row) => canonicalJson({ lawId: row.lawId, obligationHash: row.obligationHash, model: row.model })),
    );
    assert.equal(distinctWitnessKeys.size, 1, "Duplicate witness entries must collapse to 1 distinct witness");

    // Duplicate witness entries also cannot override a contradiction with a proof grade
    const withOneProof = [
      ...fiveCopies,
      {
        lawId: "L2-conservation",
        obligationHash,
        span: { file: "examples/verified-ledger/laws.lisp", startLine: 50, endLine: 58 },
        backend: "lean",
        translator: "forma-lean/v1",
        assumptions: ["Trusted Lean"],
        grade: "lean-checked",
        axioms: [],
      },
    ];
    const contra = checkEvidenceConsistency(withOneProof);
    assert.equal(contra.ok, false);
    assert.equal(contra.status, "contradictory");
    assert.equal(contra.obligationCount, 1);
  });

  // ---------------------------------------------------------------------------
  // 10. Unchanged mutation (no-op edit)
  // ---------------------------------------------------------------------------
  it("10. Unchanged mutation (no-op edit): applySyntaxNodeEdits with beforeText === afterText throws RevisionError", () => {
    assert.throws(
      () =>
        applySyntaxNodeEdits(BASE_TRANSITION, [
          {
            targetForm: "credit-delta",
            selectNodes: (bodyNode) => {
              // Matches the `n` in `(if (transfer-allowed? a n s) n 0)`
              return [bodyNode.items[2]];
            },
            replacement: "n",
          },
        ]),
      (err) => err instanceof RevisionError && err.code === "NOOP_EDIT",
      "Replacing 'n' with 'n' must throw RevisionError(NOOP_EDIT)",
    );

    assert.throws(
      () =>
        applySyntaxNodeEdits(BASE_TRANSITION, [
          {
            targetForm: "rejection-code",
            matchNode: (node) =>
              node.kind === "list" &&
              node.items?.length === 3 &&
              node.items[0]?.value === ">" &&
              node.items[1]?.value === "n" &&
              node.items[2]?.value === "a",
            replacement: "(> n a)",
          },
        ]),
      (err) => err instanceof RevisionError && err.code === "NOOP_EDIT",
      "Replacing '(> n a)' with '(> n a)' must throw RevisionError(NOOP_EDIT)",
    );
  });

  // ---------------------------------------------------------------------------
  // 11. Exceeded limits
  // ---------------------------------------------------------------------------
  it("11. Exceeded limits: out-of-domain, fractional, unsafe int, and non-boolean inputs produce BoundaryDiagnostic with 0 host calls on BOTH paths", async () => {
    const invalidInputs = [
      { label: "over-domain debit balance", input: { debitBefore: DOMAIN_BOUNDS.maxBalance + 1, creditBefore: 0, amount: 1, sameAccount: false } },
      { label: "over-domain credit balance", input: { debitBefore: 10, creditBefore: DOMAIN_BOUNDS.maxBalance + 1, amount: 1, sameAccount: false } },
      { label: "negative balance", input: { debitBefore: -1, creditBefore: 0, amount: 1, sameAccount: false } },
      { label: "over-domain negative amount", input: { debitBefore: 100, creditBefore: 50, amount: DOMAIN_BOUNDS.minAmount - 1, sameAccount: false } },
      { label: "over-domain positive amount", input: { debitBefore: 100, creditBefore: 50, amount: DOMAIN_BOUNDS.maxAmount + 1, sameAccount: false } },
      { label: "fractional amount", input: { debitBefore: 100, creditBefore: 50, amount: 1.5, sameAccount: false } },
      { label: "unsafe integer amount", input: { debitBefore: 100, creditBefore: 50, amount: Number.MAX_SAFE_INTEGER + 1, sameAccount: false } },
      { label: "non-boolean sameAccount (string)", input: { debitBefore: 100, creditBefore: 50, amount: 10, sameAccount: "false" } },
      { label: "non-boolean sameAccount (number)", input: { debitBefore: 100, creditBefore: 50, amount: 10, sameAccount: 0 } },
    ];

    const effectRunner = await compileAndLoadTransfer(BASE_TRANSITION);
    try {
      for (const { label, input } of invalidInputs) {
        const evalObs = await evaluateTransfer(BASE_TRANSITION, input);
        const effectObs = await effectRunner.runTransfer(input);

        for (const [pathName, obs] of [
          ["evaluator", evalObs],
          ["effect", effectObs],
        ]) {
          assert.equal(obs.outcome, "BoundaryDiagnostic", `${label} (${pathName}): expected BoundaryDiagnostic`);
          assert.equal(obs.hostCalls.attemptedPosts, 0, `${label} (${pathName}): expected 0 attemptedPosts`);
          assert.equal(obs.hostCalls.committedPosts, 0, `${label} (${pathName}): expected 0 committedPosts`);
          assert.deepEqual(obs.hostCalls.deltas, [], `${label} (${pathName}): expected empty deltas`);
          assert.deepEqual(obs.postings, [], `${label} (${pathName}): expected empty postings`);
          assert.ok(typeof obs.diagnostic === "string" && obs.diagnostic.length > 0, `${label} (${pathName}): expected diagnostic message`);
        }
      }
    } finally {
      effectRunner.dispose();
    }
  });

  // ---------------------------------------------------------------------------
  // 12. Altered generated code
  // ---------------------------------------------------------------------------
  it("12. Altered generated code: tampering with Effect output (flipping posting order) detected by tsSha256 drift and compareInterpreters", async () => {
    const { observations: evaluatorObs } = await evaluateTransferBatch(BASE_TRANSITION, GRID_350);

    // Flip posting order in operation.lisp so both LedgerHost.post and TransferResult
    // emit [+n, -n] instead of [-n, +n].
    assert.ok(BASE_OPERATION.includes(":debit-delta d-delta"), "Expected :debit-delta d-delta in operation.lisp");
    assert.ok(BASE_OPERATION.includes(":credit-delta c-delta"), "Expected :credit-delta c-delta in operation.lisp");
    const tamperedOperation = BASE_OPERATION
      .replaceAll(":debit-delta d-delta", ":debit-delta c-delta")
      .replaceAll(":credit-delta c-delta", ":credit-delta d-delta");

    const baselineRunner = await compileAndLoadTransfer(BASE_TRANSITION);
    const tamperedRunner = await compileAndLoadTransfer(BASE_TRANSITION, {
      operationSource: tamperedOperation,
    });

    try {
      // 12a. tsSha256 drift detected
      assert.notEqual(
        tamperedRunner.tsSha256,
        baselineRunner.tsSha256,
        "Tampered Effect output must produce a different tsSha256",
      );

      // 12b. compareInterpreters detects the posting order flip on all 50 accepted cases
      const { observations: tamperedEffectObs } = await tamperedRunner.runBatch(GRID_350);
      const cmp = compareInterpreters(evaluatorObs, tamperedEffectObs);
      assert.equal(cmp.ok, false, "compareInterpreters must reject flipped posting order");
      assert.equal(cmp.crossPathDiffs, 50, "All 50 accepted cases must differ");
      assert.equal(cmp.firstDiff.key, formatCaseKey(FIRST_CHANGED_TUPLE));
      assert.ok(cmp.firstDiff.fields.includes("postings"), "Diff must flag postings");
      assert.ok(cmp.firstDiff.fields.includes("hostCalls"), "Diff must flag hostCalls");
      assert.deepEqual(cmp.firstDiff.baseline.postings, [-1, 1]);
      assert.deepEqual(cmp.firstDiff.candidate.postings, [1, -1]);
    } finally {
      baselineRunner.dispose();
      tamperedRunner.dispose();
    }
  });

  // ---------------------------------------------------------------------------
  // 13. Refused post
  // ---------------------------------------------------------------------------
  it("13. Refused post: hostRefuses: true on valid transfer yields HostRefusal, 1 attempted post, 0 committed, unchanged balances", async () => {
    const effectRunner = await compileAndLoadTransfer(BASE_TRANSITION);
    try {
      const validInput = { debitBefore: 100, creditBefore: 50, amount: 25, sameAccount: false };
      const refused = await effectRunner.runTransfer(validInput, { hostRefuses: true });

      assert.equal(refused.outcome, "HostRefusal");
      assert.equal(refused.debitAfter, 100, "Debit balance must remain unchanged on host refusal");
      assert.equal(refused.creditAfter, 50, "Credit balance must remain unchanged on host refusal");
      assert.deepEqual(refused.postings, [], "No committed postings on host refusal");
      assert.equal(refused.hostCalls.attemptedPosts, 1, "Exactly 1 post attempt");
      assert.equal(refused.hostCalls.committedPosts, 0, "0 committed posts");
      assert.deepEqual(refused.hostCalls.deltas, [-25, 25], "Recorded attempted deltas [-n, +n]");

      // Business refusal under hostRefuses: true must still reject BEFORE calling host (0 attempted posts)
      const sameAccountInput = { debitBefore: 100, creditBefore: 50, amount: 25, sameAccount: true };
      const businessRefused = await effectRunner.runTransfer(sameAccountInput, { hostRefuses: true });
      assert.equal(businessRefused.outcome, "SameAccount");
      assert.equal(businessRefused.hostCalls.attemptedPosts, 0);
      assert.equal(businessRefused.hostCalls.committedPosts, 0);
    } finally {
      effectRunner.dispose();
    }
  });

  // ---------------------------------------------------------------------------
  // 14. Order independence & fresh-process replay
  // ---------------------------------------------------------------------------
  it("14a. Order independence: [z3, lean] vs [lean, z3] produces identical per-law semantic grades and models", async () => {
    const z3First = [
      smtBackend(createZ3CliAdapter({ binary: "z3", timeoutMs: 15_000 })),
      createLeanBackend({ binary: "lean" }),
    ];
    const leanFirst = [
      createLeanBackend({ binary: "lean" }),
      smtBackend(createZ3CliAdapter({ binary: "z3", timeoutMs: 15_000 })),
    ];

    const runA = await verifyTransitionLaws(BASE_TRANSITION, { customBackends: z3First });
    const runB = await verifyTransitionLaws(BASE_TRANSITION, { customBackends: leanFirst });

    assert.equal(runA.ok, true);
    assert.equal(runB.ok, true);
    assert.equal(runA.summary.allProved, true);
    assert.equal(runB.summary.allProved, true);

    const normalizeEvidence = (rows) =>
      rows
        .map((r) => ({
          lawId: r.lawId,
          backend: r.backend,
          obligationHash: r.obligationHash,
          status: r.status,
          grade: r.grade,
          axioms: r.axioms,
          model: r.model,
          revalidated: r.revalidated,
        }))
        .sort((x, y) => `${x.lawId}::${x.backend}`.localeCompare(`${y.lawId}::${y.backend}`));

    assert.deepEqual(
      normalizeEvidence(runA.evidence),
      normalizeEvidence(runB.evidence),
      "Semantic grades, obligation hashes, axioms, and models must be invariant to backend order",
    );
  });

  it("14b. Fresh-process replay: replaying M1 counterexample in a fresh Node child process yields byte-identical observation JSON", async () => {
    const m1 = buildRevision(BASE_TRANSITION, "M1");
    const proof = await verifyTransitionLaws(m1.source, { includeZ3: true, includeLean: false });
    assert.equal(proof.ok, true);

    const l2Refutation = proof.evidence.find(
      (e) => e.lawId === "L2-conservation" && e.grade === "replayed-counterexample",
    );
    assert.ok(l2Refutation && l2Refutation.model, "M1 must produce a Z3 counterexample model for L2-conservation");

    const counterexampleInput = {
      debitBefore: l2Refutation.model.a,
      creditBefore: l2Refutation.model.b,
      amount: l2Refutation.model.n,
      sameAccount: l2Refutation.model.s,
    };

    // In-process replay
    const inProcEval = await evaluateTransfer(m1.source, counterexampleInput);
    const inProcEffectRunner = await compileAndLoadTransfer(m1.source);
    let inProcEffect;
    try {
      inProcEffect = await inProcEffectRunner.runTransfer(counterexampleInput);
    } finally {
      inProcEffectRunner.dispose();
    }
    const expectedJson = canonicalJson({
      revisionId: m1.id,
      sourceSha256: m1.sha256,
      evaluator: inProcEval,
      effect: inProcEffect,
    });

    // Fresh Node child process replay
    const child = spawnSync(
      process.execPath,
      [REPLAY_WORKER_PATH, "M1", JSON.stringify(counterexampleInput)],
      { encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(child.status, 0, `Fresh-process replay failed: stderr=${child.stderr}`);
    assert.equal(
      child.stdout,
      expectedJson,
      "Fresh-process replay output must be byte-identical to in-process replay JSON",
    );

    // Confirm the counterexample genuinely violates L2 conservation on both paths
    assert.equal(inProcEval.outcome, "Success");
    assert.equal(inProcEffect.outcome, "Success");
    assert.equal(
      inProcEval.debitAfter + inProcEval.creditAfter,
      counterexampleInput.debitBefore + counterexampleInput.creditBefore - 1,
      "M1 counterexample must lose exactly 1 cent",
    );
  });

  // ---------------------------------------------------------------------------
  // 15. Same mathematical result with different runtime payload CANNOT authorize a repair
  // ---------------------------------------------------------------------------
  it("15. Same mathematical result with different runtime payload (flipped postings or 2 host posts) CANNOT authorize a repair", async () => {
    const { observations: baseObs } = await evaluateTransferBatch(BASE_TRANSITION, GRID_350);

    // Candidate A: exact same (outcome, debitAfter, creditAfter) on all 350 cases,
    // but flips posting order [+n, -n] instead of [-n, +n].
    const flippedPostingsObs = baseObs.map((obs) => {
      if (obs.outcome !== "Success") return obs;
      const flipped = [obs.postings[1], obs.postings[0]];
      return {
        ...obs,
        postings: flipped,
        hostCalls: { ...obs.hostCalls, deltas: flipped },
      };
    });

    // Candidate B: exact same (outcome, debitAfter, creditAfter, postings) on all 350 cases,
    // but attempts 2 host posts (attemptedPosts: 2, committedPosts: 1).
    const doubleAttemptObs = baseObs.map((obs) => {
      if (obs.outcome !== "Success") return obs;
      return {
        ...obs,
        hostCalls: { ...obs.hostCalls, attemptedPosts: 2 },
      };
    });

    // Candidate C: exact same (outcome, debitAfter, creditAfter, postings) on all 350 cases,
    // but commits 2 host posts (attemptedPosts: 2, committedPosts: 2).
    const doubleCommitObs = baseObs.map((obs) => {
      if (obs.outcome !== "Success") return obs;
      return {
        ...obs,
        hostCalls: { ...obs.hostCalls, attemptedPosts: 2, committedPosts: 2 },
      };
    });

    for (const [label, candidateObs, expectedField] of [
      ["flipped-postings", flippedPostingsObs, "postings"],
      ["double-attempted-posts", doubleAttemptObs, "hostCalls"],
      ["double-committed-posts", doubleCommitObs, "hostCalls"],
    ]) {
      // Confirm mathematical balances are identical on all 350 cases
      for (let i = 0; i < baseObs.length; i++) {
        assert.equal(candidateObs[i].outcome, baseObs[i].outcome);
        assert.equal(candidateObs[i].debitAfter, baseObs[i].debitAfter);
        assert.equal(candidateObs[i].creditAfter, baseObs[i].creditAfter);
      }

      // Yet compareObservationLists, compareInterpreters, and summarizeRevisionComparison MUST reject!
      const listCmp = compareObservationLists(baseObs, candidateObs);
      assert.equal(listCmp.changedCount, 50, `${label}: all 50 accepted cases must be flagged`);
      assert.equal(listCmp.firstDiff.key, formatCaseKey(FIRST_CHANGED_TUPLE));
      assert.ok(
        listCmp.firstDiff.fields.includes(expectedField),
        `${label}: expected diff field "${expectedField}", got ${JSON.stringify(listCmp.firstDiff.fields)}`,
      );

      const interpCmp = compareInterpreters(baseObs, candidateObs);
      assert.equal(interpCmp.ok, false, `${label}: compareInterpreters must reject`);
      assert.equal(interpCmp.crossPathDiffs, 50);

      const summary = summarizeRevisionComparison({
        revisionId: `adversarial-${label}`,
        baseObservations: baseObs,
        revisionObservations: candidateObs,
        evaluatorObservations: baseObs,
        effectObservations: candidateObs,
      });
      assert.equal(summary.changedCount, 50, `${label}: summary.changedCount must be 50`);
      assert.equal(summary.crossPathDiffs, 50, `${label}: summary.crossPathDiffs must be 50`);
    }
  });
});

describe("Vector 16: P0 tampered money-creating repair and strict evidence binding", () => {
  it("rejects tampered (+ n 1) repair, wrong transition digest, missing repair, and blocks base proof leakage on forged repaired revision", async () => {
    const baseSource = loadTransitionSource().source;
    const m1Rev = buildRevision(baseSource, "M1");
    const baseReport = JSON.parse(readFileSync(getDefaultRecordedReportPath(), "utf8"));
    const originalPatch = baseReport.repairAttempts[0].patch;

    // 1. Tampered repair `(+ n 1)` creating money against original repairedSourceSha256
    const tamperedPatch = { ...originalPatch, afterText: "(+ n 1)" };
    const engineTampered = verifyRepairPatch(m1Rev.source, tamperedPatch);
    assert.equal(engineTampered.ok, false);
    assert.equal(engineTampered.errorCode, "PATCH_DIGEST_MISMATCH");

    // Through SDK: re-sign report with tampered patch -> selectRevision & inspectLaw must reject
    const tamperedReport = structuredClone(baseReport);
    tamperedReport.repairAttempts[0].patch = tamperedPatch;
    tamperedReport.evidenceHash = computeEvidenceHash(tamperedReport);
    const sdk = createLedgerInspectionClient();
    const openedTampered = sdk.openReport(tamperedReport);
    assert.equal(openedTampered.ok, true);
    const selTampered = await sdk.selectRevision(openedTampered.handle, "repaired");
    assert.equal(selTampered.ok, false);
    assert.equal(selTampered.errorCode, "PATCH_DIGEST_MISMATCH");
    const lawTampered = sdk.inspectLaw(openedTampered.handle, "L2-conservation", { revisionId: "repaired" });
    assert.equal(lawTampered.ok, false);
    assert.equal(lawTampered.errorCode, "PATCH_DIGEST_MISMATCH");
    sdk.closeSession(openedTampered.handle);

    // 2. Forged money-creating repair with matching forged repairedSourceSha256:
    //    inspectLaw("L2-conservation", { revisionId: "repaired" }) MUST return EVIDENCE_UNAVAILABLE
    //    and NEVER return base's z3-unsat/lean-checked proofs!
    const forgedSource =
      m1Rev.source.slice(0, originalPatch.span.startOffset) +
      "(+ n 1)" +
      m1Rev.source.slice(originalPatch.span.endOffset);
    const forgedSha = sha256Digest(forgedSource);
    assert.notEqual(forgedSha, FROZEN_G1_HASHES.transitionSha256);

    const forgedPatch = {
      ...originalPatch,
      afterText: "(+ n 1)",
      repairedSourceSha256: forgedSha,
    };
    const forgedReport = structuredClone(baseReport);
    forgedReport.repairAttempts[0].patch = forgedPatch;
    forgedReport.evidenceHash = computeEvidenceHash(forgedReport);

    const openedForged = sdk.openReport(forgedReport);
    assert.equal(openedForged.ok, true);
    const selForged = await sdk.selectRevision(openedForged.handle, "repaired");
    assert.equal(selForged.ok, true);
    assert.equal(selForged.sourceSha256, forgedSha);
    const lawForged = sdk.inspectLaw(openedForged.handle, "L2-conservation", { revisionId: "repaired" });
    assert.equal(lawForged.ok, false, "Forged (+ n 1) repair MUST NOT inherit base proofs");
    assert.equal(lawForged.errorCode, "EVIDENCE_UNAVAILABLE");
    sdk.closeSession(openedForged.handle);

    // Also verify directly on EvidenceStore
    const store = createEvidenceStore();
    const baseRevisionObj = createRevision({ id: "base", source: baseSource });
    const forgedRevisionObj = createRevision({ id: "repaired", parentId: "M1", source: forgedSource });
    store.recordEvidence({
      revisionId: "base",
      revisionSha256: baseRevisionObj.sourceSha256,
      lawId: "L2-conservation",
      obligationHash: sha256Digest("L2:z3"),
      backend: "z3-cli",
      grade: "z3-unsat",
    });
    assert.equal(store.inspectLaw(forgedRevisionObj, "L2-conservation").errorCode, "EVIDENCE_UNAVAILABLE");

    // 3. Wrong transition / broken source digest -> STALE_BASE_DIGEST
    const wrongBasePatch = {
      ...originalPatch,
      brokenSourceSha256: "sha256:" + "a".repeat(64),
    };
    const engineWrongBase = verifyRepairPatch(m1Rev.source, wrongBasePatch);
    assert.equal(engineWrongBase.ok, false);
    assert.equal(engineWrongBase.errorCode, "STALE_BASE_DIGEST");

    const wrongBaseReport = structuredClone(baseReport);
    wrongBaseReport.repairAttempts[0].patch = wrongBasePatch;
    wrongBaseReport.evidenceHash = computeEvidenceHash(wrongBaseReport);
    const openedWrongBase = sdk.openReport(wrongBaseReport);
    assert.equal(openedWrongBase.ok, true);
    const selWrongBase = await sdk.selectRevision(openedWrongBase.handle, "repaired");
    assert.equal(selWrongBase.ok, false);
    assert.equal(selWrongBase.errorCode, "STALE_BASE_DIGEST");
    sdk.closeSession(openedWrongBase.handle);

    // 4. Missing repair -> REPAIR_UNAVAILABLE
    assert.equal(verifyRepairPatch(m1Rev.source, null).errorCode, "REPAIR_UNAVAILABLE");
    const missingRepairReport = structuredClone(baseReport);
    missingRepairReport.repairAttempts = [];
    missingRepairReport.evidenceHash = computeEvidenceHash(missingRepairReport);
    const openedMissing = sdk.openReport(missingRepairReport);
    assert.equal(openedMissing.ok, true);
    const selMissing = await sdk.selectRevision(openedMissing.handle, "repaired");
    assert.equal(selMissing.ok, false);
    assert.equal(selMissing.errorCode, "REPAIR_UNAVAILABLE");
    const lawMissing = sdk.inspectLaw(openedMissing.handle, "L2-conservation", { revisionId: "repaired" });
    assert.equal(lawMissing.ok, false);
    assert.equal(lawMissing.errorCode, "REPAIR_UNAVAILABLE");
    sdk.closeSession(openedMissing.handle);

    // 5. P0 regression: substituting base's unsat/checked rows into m1Summary.evidence
    //    (with recomputed evidenceHash) MUST be rejected — M1 must NEVER inherit base proofs.
    const substitutedM1 = structuredClone(baseReport);
    substitutedM1.m1Summary.evidence = structuredClone(baseReport.lawEvidence);
    substitutedM1.evidenceHash = computeEvidenceHash(substitutedM1);
    const openedSub = sdk.openReport(substitutedM1);
    assert.equal(openedSub.ok, true);
    const lawSub = sdk.inspectLaw(openedSub.handle, "L2-conservation", { revisionId: "M1" });
    assert.equal(lawSub.ok, false);
    assert.equal(lawSub.errorCode, "EVIDENCE_REVISION_MISMATCH");
    sdk.closeSession(openedSub.handle);

    // 6. P0 regression: even if attacker ALSO rewrites revisionSha256 on copied base rows
    //    to M1's digest, obligationHash does not match M1's reconstructed obligation -> rejected!
    const forgedM1RevSha = structuredClone(baseReport);
    forgedM1RevSha.m1Summary.evidence = baseReport.lawEvidence.map((row) => ({
      ...structuredClone(row),
      revisionSha256: m1Rev.sha256,
    }));
    forgedM1RevSha.evidenceHash = computeEvidenceHash(forgedM1RevSha);
    const openedForgedM1 = sdk.openReport(forgedM1RevSha);
    assert.equal(openedForgedM1.ok, true);
    const lawForgedM1 = sdk.inspectLaw(openedForgedM1.handle, "L2-conservation", { revisionId: "M1" });
    assert.equal(lawForgedM1.ok, false);
    assert.equal(lawForgedM1.errorCode, "EVIDENCE_OBLIGATION_MISMATCH");
    sdk.closeSession(openedForgedM1.handle);

    // 7. P0 regression: stripping obligationHash or revisionSha256 -> EVIDENCE_IDENTITY_MISSING
    const strippedM1 = structuredClone(baseReport);
    strippedM1.m1Summary.evidence = baseReport.m1Summary.evidence.map((row) => {
      const copy = structuredClone(row);
      delete copy.obligationHash;
      return copy;
    });
    strippedM1.evidenceHash = computeEvidenceHash(strippedM1);
    const openedStripped = sdk.openReport(strippedM1);
    assert.equal(openedStripped.ok, true);
    const lawStripped = sdk.inspectLaw(openedStripped.handle, "L2-conservation", { revisionId: "M1" });
    assert.equal(lawStripped.ok, false);
    assert.equal(lawStripped.errorCode, "EVIDENCE_IDENTITY_MISSING");
    sdk.closeSession(openedStripped.handle);
  });
});
