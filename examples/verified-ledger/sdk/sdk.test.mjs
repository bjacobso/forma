import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { FROZEN_G1_HASHES } from "../contract.ts";
import { computeEvidenceHash } from "../fixtures/report/schema.mjs";
import {
  MAX_SESSIONS,
  SESSION_TTL_MS,
  createLedgerInspectionClient,
  getDefaultRecordedReportPath,
} from "./index.mjs";

const FIRST_TUPLE = Object.freeze({
  debitBefore: 1,
  creditBefore: 0,
  amount: 1,
  sameAccount: false,
});

test("session policy constants match frozen G3 contract", () => {
  assert.equal(MAX_SESSIONS, 16);
  assert.equal(SESSION_TTL_MS, 15 * 60 * 1000);
});

test("openReport, selectRevision, inspectLaw, replayCase, and compareRevisions on recorded-run.json", async () => {
  const client = createLedgerInspectionClient();
  const reportPath = getDefaultRecordedReportPath();
  const recordedReport = JSON.parse(readFileSync(reportPath, "utf8"));
  const opened = client.openReport(reportPath);

  assert.equal(opened.ok, true);
  assert.equal(typeof opened.handle, "string");
  assert.ok(opened.handle.length > 0);
  assert.equal(opened.evidenceHash, computeEvidenceHash(recordedReport));
  assert.equal(opened.revisionId, "base");
  assert.equal(opened.sources.transitionHash, FROZEN_G1_HASHES.transitionSha256);
  assert.equal(opened.domain.gridCases, 350);
  assert.ok(Array.isArray(opened.unresolvedAssumptions));
  assert.ok(opened.unresolvedAssumptions.length >= 1);

  const { handle } = opened;

  // selectRevision: base, M1, M2, M3, repaired
  const baseRev = await client.selectRevision(handle, "base");
  assert.equal(baseRev.ok, true);
  assert.equal(baseRev.revisionId, "base");
  assert.equal(baseRev.parentId, null);
  assert.equal(baseRev.sourceSha256, FROZEN_G1_HASHES.transitionSha256);
  assert.deepEqual(baseRev.edits, []);
  assert.equal(baseRev.changedCount, 0);
  assert.equal(baseRev.firstChangedKey, null);

  const m1Rev = await client.selectRevision(handle, "M1");
  assert.equal(m1Rev.ok, true);
  assert.equal(m1Rev.revisionId, "M1");
  assert.equal(m1Rev.parentId, "base");
  assert.equal(m1Rev.edits.length, 1);
  assert.equal(m1Rev.changedCount, 50);
  assert.equal(m1Rev.firstChangedKey, "(1,0,1,false)");

  const repairedRev = await client.selectRevision(handle, "repaired");
  assert.equal(repairedRev.ok, true);
  assert.equal(repairedRev.revisionId, "repaired");
  assert.equal(repairedRev.parentId, "M1");
  assert.equal(repairedRev.sourceSha256, FROZEN_G1_HASHES.transitionSha256);
  assert.equal(repairedRev.edits.length, 1);
  assert.equal(repairedRev.changedCount, 0);
  assert.equal(repairedRev.firstChangedKey, null);

  // inspectLaw: L2-conservation on base (z3-unsat + lean-checked)
  const baseL2 = client.inspectLaw(handle, "L2-conservation", { revisionId: "base" });
  assert.equal(baseL2.ok, true);
  assert.equal(baseL2.revisionId, "base");
  assert.equal(baseL2.evidence.length, 2);
  const baseGrades = baseL2.evidence.map((row) => row.grade).sort();
  assert.deepEqual(baseGrades, ["lean-checked", "z3-unsat"]);
  const baseLeanRow = baseL2.evidence.find((row) => row.grade === "lean-checked");
  assert.ok(Array.isArray(baseLeanRow.axioms));
  assert.ok(baseLeanRow.span && baseLeanRow.span.file === "examples/verified-ledger/laws.lisp");

  // inspectLaw: law group query "L2" and "L1"
  const baseL2Group = client.inspectLaw(handle, "L2", { revisionId: "base" });
  assert.equal(baseL2Group.ok, true);
  assert.equal(baseL2Group.evidence.length, 2);

  const baseL1Group = client.inspectLaw(handle, "L1", { revisionId: "base" });
  assert.equal(baseL1Group.ok, true);
  assert.equal(baseL1Group.evidence.length, 8);

  // inspectLaw: L2-conservation on M1 (replayed-counterexample + unknown)
  const m1L2 = client.inspectLaw(handle, "L2-conservation", { revisionId: "M1" });
  assert.equal(m1L2.ok, true);
  assert.equal(m1L2.revisionId, "M1");
  const m1Ce = m1L2.evidence.find((row) => row.grade === "replayed-counterexample");
  assert.ok(m1Ce, "Expected replayed-counterexample row for M1 L2-conservation");
  assert.equal(m1Ce.revalidated, true);
  assert.deepEqual(m1Ce.model, { a: 1, b: 0, n: 1, s: false });
  const m1Lean = m1L2.evidence.find((row) => row.backend === "lean");
  assert.equal(m1Lean.grade, "unknown");

  // replayCase: (1,0,1,false) on base, M1, and repaired
  const replayBase = await client.replayCase(handle, "base", FIRST_TUPLE);
  assert.equal(replayBase.ok, true);
  assert.equal(replayBase.revisionId, "base");
  assert.equal(replayBase.key, "(1,0,1,false)");
  assert.equal(replayBase.observation.outcome, "Success");
  assert.equal(replayBase.observation.debitAfter, 0);
  assert.equal(replayBase.observation.creditAfter, 1);
  assert.deepEqual(replayBase.observation.postings, [-1, 1]);

  const replayM1 = await client.replayCase(handle, "M1", FIRST_TUPLE);
  assert.equal(replayM1.ok, true);
  assert.equal(replayM1.revisionId, "M1");
  assert.equal(replayM1.key, "(1,0,1,false)");
  assert.equal(replayM1.observation.outcome, "Success");
  assert.equal(replayM1.observation.debitAfter, 0);
  assert.equal(replayM1.observation.creditAfter, 0);
  assert.deepEqual(replayM1.observation.postings, [-1, 0]);

  const replayRepaired = await client.replayCase(handle, "repaired", FIRST_TUPLE);
  assert.equal(replayRepaired.ok, true);
  assert.equal(replayRepaired.revisionId, "repaired");
  assert.equal(replayRepaired.key, "(1,0,1,false)");
  assert.equal(replayRepaired.observation.outcome, "Success");
  assert.equal(replayRepaired.observation.debitAfter, 0);
  assert.equal(replayRepaired.observation.creditAfter, 1);
  assert.deepEqual(replayRepaired.observation.postings, [-1, 1]);

  // compareRevisions: base vs M1 (50 changes), base vs M3 (50 changes, 0 conservation violations), base vs repaired (0 changes)
  const cmpM1 = await client.compareRevisions(handle, "base", "M1");
  assert.equal(cmpM1.ok, true);
  assert.equal(cmpM1.baseRevisionId, "base");
  assert.equal(cmpM1.targetRevisionId, "M1");
  assert.equal(cmpM1.changedCount, 50);
  assert.equal(cmpM1.firstDiff.key, "(1,0,1,false)");
  assert.equal(cmpM1.conservationViolations, 50);

  const cmpM3 = await client.compareRevisions(handle, "base", "M3");
  assert.equal(cmpM3.ok, true);
  assert.equal(cmpM3.changedCount, 50);
  assert.equal(cmpM3.firstDiff.key, "(1,0,1,false)");
  assert.equal(cmpM3.conservationViolations, 0);

  const cmpRepaired = await client.compareRevisions(handle, "base", "repaired");
  assert.equal(cmpRepaired.ok, true);
  assert.equal(cmpRepaired.baseRevisionId, "base");
  assert.equal(cmpRepaired.targetRevisionId, "repaired");
  assert.equal(cmpRepaired.changedCount, 0);
  assert.equal(cmpRepaired.firstDiff, null);
  assert.equal(cmpRepaired.conservationViolations, 0);

  // closeSession
  const closed = client.closeSession(handle);
  assert.equal(closed.ok, true);
});

test("rejects stale expectedSources and tampered evidenceHash", () => {
  const client = createLedgerInspectionClient();
  const report = JSON.parse(readFileSync(getDefaultRecordedReportPath(), "utf8"));

  const stale = client.openReport(report, {
    expectedSources: {
      transitionHash: "sha256:" + "0".repeat(64),
    },
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.errorCode, "STALE_SOURCE_HASH");
  assert.ok(Array.isArray(stale.errors) && stale.errors.length > 0);

  const tampered = structuredClone(report);
  tampered.evidenceHash = "sha256:" + "f".repeat(64);
  const rejectedHash = client.openReport(tampered);
  assert.equal(rejectedHash.ok, false);
  assert.equal(rejectedHash.errorCode, "EVIDENCE_HASH_MISMATCH");
  assert.ok(Array.isArray(rejectedHash.errors) && rejectedHash.errors.length > 0);
});

test("rejects unknown handle, closed handle, expired handle, and unknown revision", async () => {
  let currentTime = 1_700_000_000_000;
  const client = createLedgerInspectionClient({ now: () => currentTime });

  // Unknown handle
  const unknownSelect = await client.selectRevision("nonexistent-handle", "base");
  assert.equal(unknownSelect.ok, false);
  assert.equal(unknownSelect.errorCode, "STALE_SESSION");

  const unknownInspect = client.inspectLaw("nonexistent-handle", "L2");
  assert.equal(unknownInspect.ok, false);
  assert.equal(unknownInspect.errorCode, "STALE_SESSION");

  const unknownReplay = await client.replayCase("nonexistent-handle", "base", FIRST_TUPLE);
  assert.equal(unknownReplay.ok, false);
  assert.equal(unknownReplay.errorCode, "STALE_SESSION");

  const unknownCompare = await client.compareRevisions("nonexistent-handle", "base", "M1");
  assert.equal(unknownCompare.ok, false);
  assert.equal(unknownCompare.errorCode, "STALE_SESSION");

  // Open a valid session, test unknown revision, then close it
  const opened = client.openReport(getDefaultRecordedReportPath());
  assert.equal(opened.ok, true);

  const badRev = await client.selectRevision(opened.handle, "M99");
  assert.equal(badRev.ok, false);
  assert.equal(badRev.errorCode, "UNKNOWN_REVISION");

  const badReplayRev = await client.replayCase(opened.handle, "M99", FIRST_TUPLE);
  assert.equal(badReplayRev.ok, false);
  assert.equal(badReplayRev.errorCode, "UNKNOWN_REVISION");

  const badCompareRev = await client.compareRevisions(opened.handle, "base", "M99");
  assert.equal(badCompareRev.ok, false);
  assert.equal(badCompareRev.errorCode, "UNKNOWN_REVISION");

  assert.equal(client.closeSession(opened.handle).ok, true);

  // Closed handle returns STALE_SESSION
  assert.equal((await client.selectRevision(opened.handle, "base")).errorCode, "STALE_SESSION");
  assert.equal(client.inspectLaw(opened.handle, "L2").errorCode, "STALE_SESSION");
  assert.equal((await client.replayCase(opened.handle, "base", FIRST_TUPLE)).errorCode, "STALE_SESSION");
  assert.equal((await client.compareRevisions(opened.handle, "base", "M1")).errorCode, "STALE_SESSION");
  assert.equal(client.closeSession(opened.handle).errorCode, "STALE_SESSION");

  // TTL expiration returns STALE_SESSION
  const expiring = client.openReport(getDefaultRecordedReportPath());
  assert.equal(expiring.ok, true);
  currentTime += SESSION_TTL_MS + 1;
  const expiredResult = client.inspectLaw(expiring.handle, "L2");
  assert.equal(expiredResult.ok, false);
  assert.equal(expiredResult.errorCode, "STALE_SESSION");
});

test("enforces MAX_SESSIONS limit and frees slots on closeSession", () => {
  const client = createLedgerInspectionClient();
  const report = JSON.parse(readFileSync(getDefaultRecordedReportPath(), "utf8"));
  const handles = [];

  for (let i = 0; i < MAX_SESSIONS; i++) {
    const res = client.openReport(report);
    assert.equal(res.ok, true, `Expected session ${i + 1} of ${MAX_SESSIONS} to open`);
    handles.push(res.handle);
  }

  const overflow = client.openReport(report);
  assert.equal(overflow.ok, false);
  assert.equal(overflow.errorCode, "SESSION_LIMIT_EXCEEDED");

  // Closing one session frees a slot
  assert.equal(client.closeSession(handles[0]).ok, true);
  const reopened = client.openReport(report);
  assert.equal(reopened.ok, true);
  handles[0] = reopened.handle;

  for (const h of handles) {
    assert.equal(client.closeSession(h).ok, true);
  }
});
