/**
 * Two-domain architectural proof & P0 strict evidence-binding tests.
 *
 * Proves that BOTH:
 *   1. verified-ledger (examples/verified-ledger/transition.lisp + laws.lisp)
 *   2. api-quota-policy (inline pure Forma rate-limiter policy + laws)
 * validate through the exact same domain-agnostic `evidence/engine.mjs`
 * with ZERO changes to `packages/host/` or the compiler, and that
 * evidence is strictly bound to (revisionSha256, obligationHash, backend).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createEvidenceStore,
  createRevision,
  sha256Digest,
  verifyDomainRevision,
  verifyRepairPatch,
} from "./engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LEDGER_ROOT = path.resolve(__dirname, "..");

const API_QUOTA_POLICY_SOURCE = `; Pure scalar API rate-limiter and tenant quota policy.
(: deny-code (-> Int Int Int Bool Int))
(define deny-code [remaining burstLimit cost suspended]
  (if suspended
    1
    (if (<= cost 0)
      2
      (if (> cost burstLimit)
        3
        (if (> cost remaining)
          4
          0)))))

(: request-allowed? (-> Int Int Int Bool Bool))
(define request-allowed? [remaining burstLimit cost suspended]
  (= (deny-code remaining burstLimit cost suspended) 0))

(: next-remaining (-> Int Int Int Bool Int))
(define next-remaining [remaining burstLimit cost suspended]
  (if (request-allowed? remaining burstLimit cost suspended)
    (- remaining cost)
    remaining))
`;

const API_QUOTA_LAWS_SOURCE = `; Symbolic safety laws for the API rate-limiter and tenant quota policy.
(: in-domain? (-> Int Int Int Bool))
(define in-domain? [remaining burstLimit cost]
  (and (>= remaining 0)
       (<= remaining 100000)
       (>= burstLimit 0)
       (<= burstLimit 10000)
       (>= cost -10000)
       (<= cost 10000)))

(prove quota-nonnegative
  :description "An admitted request never drives remaining tenant quota below zero."
  :vars {:remaining Int :burstLimit Int :cost Int :suspended Bool}
  :when (and (in-domain? remaining burstLimit cost)
             (request-allowed? remaining burstLimit cost suspended))
  :holds (>= (next-remaining remaining burstLimit cost suspended) 0))

(prove quota-exact-deduction
  :description "An admitted request deducts exactly cost from remaining quota."
  :vars {:remaining Int :burstLimit Int :cost Int :suspended Bool}
  :when (and (in-domain? remaining burstLimit cost)
             (request-allowed? remaining burstLimit cost suspended))
  :holds (= (next-remaining remaining burstLimit cost suspended)
            (- remaining cost)))

(prove burst-cap-enforced
  :description "No admitted request can exceed the configured per-request burst limit."
  :vars {:remaining Int :burstLimit Int :cost Int :suspended Bool}
  :when (and (in-domain? remaining burstLimit cost)
             (request-allowed? remaining burstLimit cost suspended))
  :holds (<= cost burstLimit))

(prove denial-preserves-quota
  :description "A denied request leaves remaining tenant quota completely unchanged."
  :vars {:remaining Int :burstLimit Int :cost Int :suspended Bool}
  :when (and (in-domain? remaining burstLimit cost)
             (not (request-allowed? remaining burstLimit cost suspended)))
  :holds (= (next-remaining remaining burstLimit cost suspended) remaining))
`;

test("two-domain proof: verified-ledger and api-quota-policy both validate via generic evidence/engine.mjs", async () => {
  const store = createEvidenceStore();

  // Domain 1: verified-ledger
  const ledgerSource = readFileSync(path.join(LEDGER_ROOT, "transition.lisp"), "utf8");
  const ledgerLaws = readFileSync(path.join(LEDGER_ROOT, "laws.lisp"), "utf8");
  const ledgerBase = createRevision({ id: "ledger-base", source: ledgerSource });
  const ledgerM1Source = ledgerSource.replace("(if (transfer-allowed? a n s) n 0)", "(if (transfer-allowed? a n s) (- n 1) 0)");
  assert.notEqual(ledgerM1Source, ledgerSource, "M1 mutation must modify transition.lisp");
  const ledgerM1 = createRevision({ id: "ledger-M1", parentId: "ledger-base", source: ledgerM1Source });

  const ledgerBaseRes = await verifyDomainRevision({
    revision: ledgerBase,
    lawsSource: ledgerLaws,
    lawsFile: "examples/verified-ledger/laws.lisp",
    includeZ3: true,
    includeLean: true,
    store,
  });
  assert.equal(ledgerBaseRes.ok, true);
  assert.equal(ledgerBaseRes.evidence.length, 16, "8 laws x 2 backends");
  for (const row of ledgerBaseRes.evidence) {
    assert.equal(row.revisionSha256, ledgerBase.sourceSha256);
    assert.ok(row.span.startLine >= 20, `Expected real line number, got ${row.span.startLine}`);
    if (row.backend === "z3-cli") assert.equal(row.grade, "z3-unsat");
    if (row.backend === "lean") assert.equal(row.grade, "lean-checked");
  }

  const ledgerM1Res = await verifyDomainRevision({
    revision: ledgerM1,
    lawsSource: ledgerLaws,
    lawsFile: "examples/verified-ledger/laws.lisp",
    includeZ3: true,
    includeLean: false,
    store,
  });
  assert.equal(ledgerM1Res.ok, true);
  const m1L2 = store.inspectLaw(ledgerM1, "L2-conservation");
  assert.equal(m1L2.ok, true);
  assert.equal(m1L2.evidence[0].grade, "replayed-counterexample");

  // Domain 2: api-quota-policy (completely different domain, same generic engine)
  const quotaBase = createRevision({ id: "quota-base", source: API_QUOTA_POLICY_SOURCE });
  const quotaBuggySource = API_QUOTA_POLICY_SOURCE.replace("(- remaining cost)", "(- remaining (+ cost 1))");
  assert.notEqual(quotaBuggySource, API_QUOTA_POLICY_SOURCE);
  const quotaBuggy = createRevision({ id: "quota-buggy", parentId: "quota-base", source: quotaBuggySource });

  const quotaBaseRes = await verifyDomainRevision({
    revision: quotaBase,
    lawsSource: API_QUOTA_LAWS_SOURCE,
    lawsFile: "api-quota-policy/laws.lisp",
    includeZ3: true,
    includeLean: true,
    store,
  });
  assert.equal(quotaBaseRes.ok, true);
  assert.equal(quotaBaseRes.evidence.length, 8, "4 laws x 2 backends");
  for (const row of quotaBaseRes.evidence) {
    assert.equal(row.revisionSha256, quotaBase.sourceSha256);
    assert.ok(row.span.startLine >= 10, `Expected real line number, got ${row.span.startLine}`);
    if (row.backend === "z3-cli") assert.equal(row.grade, "z3-unsat");
    if (row.backend === "lean") assert.equal(row.grade, "lean-checked");
  }

  const quotaBuggyRes = await verifyDomainRevision({
    revision: quotaBuggy,
    lawsSource: API_QUOTA_LAWS_SOURCE,
    lawsFile: "api-quota-policy/laws.lisp",
    includeZ3: true,
    includeLean: false,
    store,
  });
  assert.equal(quotaBuggyRes.ok, true);
  const quotaRefuted = store.inspectLaw(quotaBuggy, "quota-exact-deduction");
  assert.equal(quotaRefuted.ok, true);
  assert.equal(quotaRefuted.evidence[0].grade, "replayed-counterexample");

  // Cross-domain isolation: inspecting ledger law on quota revision returns UNKNOWN_LAW
  const crossLaw = store.inspectLaw(quotaBase, "L2-conservation");
  assert.equal(crossLaw.ok, false);
  assert.equal(crossLaw.errorCode, "UNKNOWN_LAW");
});

test("P0 strict evidence binding: tampered money-creating repair NEVER inherits base proofs", () => {
  const store = createEvidenceStore();
  const baseSource = readFileSync(path.join(LEDGER_ROOT, "transition.lisp"), "utf8");
  const m1Source = baseSource.replace("(if (transfer-allowed? a n s) n 0)", "(if (transfer-allowed? a n s) (- n 1) 0)");
  const tamperedMoneyCreator = baseSource.replace("(if (transfer-allowed? a n s) n 0)", "(if (transfer-allowed? a n s) (+ n 1) 0)");

  const baseRev = createRevision({ id: "base", source: baseSource });
  const tamperedRev = createRevision({ id: "repaired", parentId: "M1", source: tamperedMoneyCreator });
  assert.notEqual(baseRev.sourceSha256, tamperedRev.sourceSha256);

  // Record strong proofs ONLY for baseRev
  store.recordEvidence({
    revisionId: "base",
    revisionSha256: baseRev.sourceSha256,
    lawId: "L2-conservation",
    obligationHash: sha256Digest("base:L2-conservation:z3"),
    backend: "z3-cli",
    grade: "z3-unsat",
  });
  store.recordEvidence({
    revisionId: "base",
    revisionSha256: baseRev.sourceSha256,
    lawId: "L2-conservation",
    obligationHash: sha256Digest("base:L2-conservation:lean"),
    backend: "lean",
    grade: "lean-checked",
  });

  // Base lookup succeeds
  const baseLookup = store.inspectLaw(baseRev, "L2-conservation");
  assert.equal(baseLookup.ok, true);
  assert.equal(baseLookup.evidence.length, 2);

  // Tampered "repaired" revision MUST return EVIDENCE_UNAVAILABLE (never base's proofs!)
  const tamperedLookup = store.inspectLaw(tamperedRev, "L2-conservation");
  assert.equal(tamperedLookup.ok, false);
  assert.equal(tamperedLookup.errorCode, "EVIDENCE_UNAVAILABLE");

  // Patch validation rejects tampered afterText, wrong broken digest, wrong span, missing patch
  const beforeText = "(- n 1)";
  const startOffset = m1Source.indexOf(beforeText);
  const endOffset = startOffset + beforeText.length;
  const validPatch = {
    brokenSourceSha256: sha256Digest(m1Source),
    repairedSourceSha256: sha256Digest(baseSource),
    beforeText,
    afterText: "n",
    span: { startOffset, endOffset },
  };

  // Valid patch succeeds
  const okRes = verifyRepairPatch(m1Source, validPatch);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.repairedSourceSha256, baseRev.sourceSha256);

  // Attack 1: Tampered afterText "(+ n 1)" creating money while keeping original repairedSourceSha256
  const tamperedRes = verifyRepairPatch(m1Source, { ...validPatch, afterText: "(+ n 1)" });
  assert.equal(tamperedRes.ok, false);
  assert.equal(tamperedRes.errorCode, "PATCH_DIGEST_MISMATCH");

  // Attack 2: Wrong transition / broken source digest
  const staleRes = verifyRepairPatch(baseSource, validPatch);
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.errorCode, "STALE_BASE_DIGEST");

  // Attack 3: Missing repair patch
  const missingRes = verifyRepairPatch(m1Source, null);
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.errorCode, "REPAIR_UNAVAILABLE");

  // Attack 4: Tampered beforeText / span mismatch
  const spanRes = verifyRepairPatch(m1Source, { ...validPatch, beforeText: "(- n 2)" });
  assert.equal(spanRes.ok, false);
  assert.equal(spanRes.errorCode, "PATCH_SPAN_MISMATCH");
});
