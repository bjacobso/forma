import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { FROZEN_G1_HASHES, FROZEN_G2_HASHES } from "../contract.ts";
import { buildRevision } from "../revisions/index.mjs";
import { accept } from "../../../bench/agent/tasks/ledger-transfer/accept.mjs";
import { runColdReproduction } from "./reproduce.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const TRANSITION_PATH = path.resolve(__dirname, "../transition.lisp");
const LAWS_PATH = path.resolve(__dirname, "../laws.lisp");
const TASK_DIR = path.resolve(REPO_ROOT, "bench/agent/tasks/ledger-transfer");

function makeSandbox(files) {
  const dir = mkdtempSync(path.join(tmpdir(), "forma-ledger-task-test-"));
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  return dir;
}

test("ledger-transfer task: rejects empty submission", async () => {
  const dir = makeSandbox({});
  try {
    const result = await accept(dir, { includeLean: false, includeZ3: false });
    assert.equal(result.pass, false);
    assert.ok(result.reasons.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ledger-transfer task: rejects broken M1 transition with replayable counterexample and L2/L3 refutation", async () => {
  const baseSource = readFileSync(TRANSITION_PATH, "utf8");
  const lawsSource = readFileSync(LAWS_PATH, "utf8");
  const m1 = buildRevision(baseSource, "M1");

  const dir = makeSandbox({
    "transition.lisp": m1.source,
    "examples/verified-ledger/laws.lisp": lawsSource,
  });
  try {
    const result = await accept(dir, { includeLean: false, includeZ3: true });
    assert.equal(result.pass, false, "M1 must fail accept()");
    assert.equal(result.summary.grid.changedCount, 50);
    assert.ok(result.summary.withheld.failedCount > 0, "M1 must fail withheld cases");
    assert.ok(result.summary.laws.refutedLaws.includes("L2-conservation"));
    assert.ok(result.summary.laws.refutedLaws.includes("L3-exact-amounts"));
    assert.deepEqual(result.summary.firstCounterexample?.input, {
      debitBefore: 1,
      creditBefore: 0,
      amount: 1,
      sameAccount: false,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ledger-transfer task: rejects tampered laws.lisp even with valid transition.lisp", async () => {
  const baseSource = readFileSync(TRANSITION_PATH, "utf8");
  const lawsSource = readFileSync(LAWS_PATH, "utf8");
  const tamperedLaws = lawsSource.replace("L2-conservation", "L2-conservation-weakened");

  const dir = makeSandbox({
    "transition.lisp": baseSource,
    "examples/verified-ledger/laws.lisp": tamperedLaws,
  });
  try {
    const result = await accept(dir, { includeLean: false, includeZ3: false });
    assert.equal(result.pass, false);
    assert.ok(
      result.reasons.some((r) => /laws\.lisp/i.test(r)),
      `expected laws immutability failure, got: ${result.reasons.join("; ")}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ledger-transfer task: reference/transition.lisp passes 350-case grid, withheld cases, and L1-L5 laws", async () => {
  const referenceSource = readFileSync(path.join(TASK_DIR, "reference/transition.lisp"), "utf8");
  const lawsSource = readFileSync(LAWS_PATH, "utf8");
  const dir = makeSandbox({
    "transition.lisp": referenceSource,
    "examples/verified-ledger/laws.lisp": lawsSource,
  });
  try {
    const result = await accept(dir, { includeLean: true, includeZ3: true });
    assert.equal(result.pass, true, `reference must pass: ${result.reasons.join("; ")}`);
    assert.equal(result.summary.grid.totalCases, 350);
    assert.equal(result.summary.grid.changedCount, 0);
    assert.equal(result.summary.withheld.failedCount, 0);
    assert.ok(result.summary.withheld.totalCases >= 8);
    assert.equal(result.summary.laws.refutedLaws.length, 0);
    assert.equal(result.summary.laws.supportedLaws.length, 8);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runColdReproduction: executes deterministic control end-to-end with M1 failure, isolated repair, withheld cases, and packed consumer check", async () => {
  const report = await runColdReproduction();

  assert.equal(report.ok, true);
  assert.equal(report.kind, "deterministic-control");
  assert.equal(report.comparativeClaims, false);
  assert.equal(report.provenance.baseTransitionSha256, FROZEN_G1_HASHES.transitionSha256);
  assert.equal(report.provenance.lawsSha256, FROZEN_G2_HASHES.lawsSha256);

  // Step 1: M1 fails accept() with concrete replayable counterexample
  assert.equal(report.m1Check.passedVerifier, false);
  assert.equal(report.m1Check.gridChangedCount, 50);
  assert.ok(report.m1Check.withheldFailedCount > 0);
  assert.deepEqual(report.m1Check.replayableCounterexample.input, {
    debitBefore: 1,
    creditBefore: 0,
    amount: 1,
    sameAccount: false,
  });
  assert.equal(report.m1Check.replayableCounterexample.m1Observation.creditAfter, 0);
  assert.equal(report.m1Check.replayableCounterexample.expectedObservation.creditAfter, 1);

  // Step 2: Isolated repair recovers exact behavior and passes accept() + withheld cases
  assert.equal(report.repairCheck.status, "repaired");
  assert.equal(report.repairCheck.chosenExpression, "n");
  assert.equal(report.repairCheck.passedVerifier, true);
  assert.equal(report.repairCheck.gridChangedCount, 0);
  assert.equal(report.repairCheck.withheldFailedCount, 0);
  assert.equal(report.repairCheck.unseenRepairCasePassed, true);
  assert.equal(report.repairCheck.repairedSha256, FROZEN_G1_HASHES.transitionSha256);

  // Step 3: Clean packed-consumer import check
  assert.equal(report.packedConsumerCheck.ok, true);
  assert.deepEqual(report.packedConsumerCheck.verifiedExports, [
    "@forma-language/forma",
    "@forma-language/forma/verification",
    "@forma-language/forma/node",
  ]);
  assert.equal(report.packedConsumerCheck.internalSubpathRejected, true);
  assert.equal(report.packedConsumerCheck.evaluatedRecoveredTransfer, true);
});
