import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  EXPECTED_ORACLE_COUNTS,
  FIRST_CHANGED_TUPLE,
  formatCaseKey,
} from "../contract.ts";
import {
  enumerateGrid,
  evaluateOracle,
  compareObservations,
} from "../oracle/index.mjs";
import {
  loadTransitionSource,
  evaluateTransferBatch,
} from "../evaluator/index.mjs";
import {
  loadOperationSource,
  composeOperationalSource,
  compileAndLoadTransfer,
  checkCapabilities,
} from "./index.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../..");

test("loadOperationSource and composeOperationalSource preserve verbatim transition bytes and line mapping", () => {
  const transition = loadTransitionSource();
  const operation = loadOperationSource();

  assert.equal(typeof operation.path, "string");
  assert.match(operation.sha256, /^[0-9a-f]{64}$/);
  assert.ok(operation.source.includes("(service LedgerHost"));
  assert.ok(operation.source.includes("(define execute-transfer"));

  // Wrapper must not duplicate arithmetic or funds-check guards from transition.lisp
  assert.ok(!operation.source.includes("(<= n 0)"), "operation.lisp must not duplicate amount guard");
  assert.ok(!operation.source.includes("(> n a)"), "operation.lisp must not duplicate funds guard");

  const composed = composeOperationalSource(transition.source, operation.source);
  assert.match(composed.sha256, /^[0-9a-f]{64}$/);
  assert.ok(composed.source.startsWith(transition.source), "transition.lisp must appear verbatim at start");
  assert.ok(composed.source.endsWith(operation.source), "operation.lisp must appear verbatim at end");

  const transitionLines = transition.source.split("\n").length;
  assert.equal(composed.transitionLines, transitionLines);
  assert.equal(composed.operationStartLine, transitionLines + 1);

  const lines = composed.source.split("\n");
  assert.equal(lines[composed.operationStartLine - 1], operation.source.split("\n")[0]);
});

test("conformance/effect-typescript/cases/verified-ledger/program.lisp is byte-identical to canonical composed source", () => {
  const transition = loadTransitionSource();
  const composed = composeOperationalSource(transition.source);
  const conformanceProgramPath = resolve(
    REPO_ROOT,
    "conformance/effect-typescript/cases/verified-ledger/program.lisp",
  );
  const conformanceProgram = readFileSync(conformanceProgramPath, "utf8");
  assert.equal(conformanceProgram, composed.source);
});

test("generated Effect TS matches Forma evaluator across all 350 grid cases and enforces layers & boundaries", async () => {
  const transition = loadTransitionSource();
  const grid = enumerateGrid();
  assert.equal(grid.length, EXPECTED_ORACLE_COUNTS.total);

  const evalBatch = await evaluateTransferBatch(transition.source, grid);
  const compiled = await compileAndLoadTransfer(transition.source);

  try {
    assert.match(compiled.tsSha256, /^[0-9a-f]{64}$/);
    assert.ok(compiled.tsCode.includes("LedgerHost"));
    assert.ok(compiled.tsCode.includes("executeTransfer"));

    const effectBatch = await compiled.runBatch(grid);
    assert.equal(effectBatch.observations.length, EXPECTED_ORACLE_COUNTS.total);

    const counts = {
      Success: 0,
      SameAccount: 0,
      InvalidAmount: 0,
      InsufficientFunds: 0,
    };

    const comparison = compareObservations(evalBatch.observations, effectBatch.observations);
    assert.equal(
      comparison.changedCount,
      0,
      `Expected 0 diffs vs evaluator, got ${comparison.changedCount} (first: ${comparison.firstDiff?.key})`,
    );

    for (let i = 0; i < grid.length; i++) {
      const efObs = effectBatch.observations[i];
      counts[efObs.outcome] = (counts[efObs.outcome] ?? 0) + 1;

      if (efObs.outcome === "Success") {
        assert.equal(efObs.hostCalls.attemptedPosts, 1);
        assert.equal(efObs.hostCalls.committedPosts, 1);
        assert.deepEqual(efObs.hostCalls.deltas, efObs.postings);
      } else {
        // Zero host calls on business refusals
        assert.equal(efObs.hostCalls.attemptedPosts, 0);
        assert.equal(efObs.hostCalls.committedPosts, 0);
        assert.deepEqual(efObs.hostCalls.deltas, []);
        assert.deepEqual(efObs.postings, []);
      }
    }

    assert.equal(counts.Success, EXPECTED_ORACLE_COUNTS.Success);
    assert.equal(counts.SameAccount, EXPECTED_ORACLE_COUNTS.SameAccount);
    assert.equal(counts.InvalidAmount, EXPECTED_ORACLE_COUNTS.InvalidAmount);
    assert.equal(counts.InsufficientFunds, EXPECTED_ORACLE_COUNTS.InsufficientFunds);

    // Accepting layer explicit check
    const accepted = await compiled.runTransfer({
      debitBefore: 10,
      creditBefore: 5,
      amount: 3,
      sameAccount: false,
    });
    assert.equal(accepted.outcome, "Success");
    assert.equal(accepted.debitAfter, 7);
    assert.equal(accepted.creditAfter, 8);
    assert.deepEqual(accepted.postings, [-3, 3]);
    assert.deepEqual(accepted.hostCalls, {
      attemptedPosts: 1,
      committedPosts: 1,
      deltas: [-3, 3],
    });

    // Refusing layer (injected HostRefused) on an otherwise valid transfer
    const refused = await compiled.runTransfer(
      { debitBefore: 10, creditBefore: 5, amount: 3, sameAccount: false },
      { hostRefuses: true },
    );
    const oracleRefused = evaluateOracle(
      { debitBefore: 10, creditBefore: 5, amount: 3, sameAccount: false },
      { hostRefuses: true },
    );
    assert.equal(refused.outcome, "HostRefusal");
    assert.equal(refused.debitAfter, 10);
    assert.equal(refused.creditAfter, 5);
    assert.deepEqual(refused.postings, []);
    assert.equal(refused.hostCalls.attemptedPosts, 1);
    assert.equal(refused.hostCalls.committedPosts, 0);
    assert.deepEqual(refused.hostCalls.deltas, [-3, 3]);
    assert.equal(compareObservations([oracleRefused], [refused]).changedCount, 0);

    // Business refusals must still make 0 host calls even when hostRefuses is true
    for (const badInput of [
      { debitBefore: 10, creditBefore: 5, amount: 3, sameAccount: true },
      { debitBefore: 10, creditBefore: 5, amount: 0, sameAccount: false },
      { debitBefore: 2, creditBefore: 5, amount: 3, sameAccount: false },
    ]) {
      const obs = await compiled.runTransfer(badInput, { hostRefuses: true });
      assert.notEqual(obs.outcome, "HostRefusal");
      assert.equal(obs.hostCalls.attemptedPosts, 0);
      assert.equal(obs.hostCalls.committedPosts, 0);
      assert.deepEqual(obs.postings, []);
    }

    // Boundary diagnostics at the host boundary with 0 host calls
    for (const invalidInput of [
      null,
      { debitBefore: -1, creditBefore: 0, amount: 1, sameAccount: false },
      { debitBefore: 1_000_001, creditBefore: 0, amount: 1, sameAccount: false },
      { debitBefore: 10, creditBefore: 5, amount: 1.5, sameAccount: false },
      { debitBefore: 10, creditBefore: 5, amount: 1, sameAccount: "false" },
    ]) {
      const obs = await compiled.runTransfer(invalidInput);
      assert.equal(obs.outcome, "BoundaryDiagnostic");
      assert.equal(obs.hostCalls.attemptedPosts, 0);
      assert.equal(obs.hostCalls.committedPosts, 0);
      assert.deepEqual(obs.postings, []);
      assert.equal(typeof obs.diagnostic, "string");
      assert.ok(obs.diagnostic.length > 0);
    }
  } finally {
    compiled.dispose();
  }
});

test("checkCapabilities verifies allowed LedgerHost.post and rejects a disallowed capability", () => {
  const transition = loadTransitionSource();
  const report = checkCapabilities(transition.source);

  assert.equal(report.ok, true);
  assert.equal(report.allowed.status, "pass");
  assert.deepEqual(report.allowed.requirements, ["LedgerHost.post"]);
  assert.equal(report.disallowed.status, "violation");
  assert.ok(
    report.disallowed.reason && report.disallowed.reason.includes("AuditSink.write"),
    `Expected AuditSink.write violation, got: ${String(report.disallowed.reason)}`,
  );
});

test("mutating credit-delta constant (M1) regenerates different tsSha256 and changes (1,0,1,false) credit from 1 to 0", async () => {
  const transition = loadTransitionSource();
  const mutatedSource = transition.source.replace(
    "(if (transfer-allowed? a n s) n 0)",
    "(if (transfer-allowed? a n s) (- n 1) 0)",
  );
  assert.notEqual(mutatedSource, transition.source, "M1 target expression must exist in transition.lisp");

  const baseCompiled = await compileAndLoadTransfer(transition.source);
  const m1Compiled = await compileAndLoadTransfer(mutatedSource);

  try {
    assert.notEqual(baseCompiled.tsSha256, m1Compiled.tsSha256);

    const baseObs = await baseCompiled.runTransfer(FIRST_CHANGED_TUPLE);
    const m1Obs = await m1Compiled.runTransfer(FIRST_CHANGED_TUPLE);

    assert.equal(baseObs.key, formatCaseKey(FIRST_CHANGED_TUPLE));
    assert.equal(baseObs.outcome, "Success");
    assert.equal(baseObs.debitAfter, 0);
    assert.equal(baseObs.creditAfter, 1);
    assert.deepEqual(baseObs.postings, [-1, 1]);

    assert.equal(m1Obs.key, formatCaseKey(FIRST_CHANGED_TUPLE));
    assert.equal(m1Obs.outcome, "Success");
    assert.equal(m1Obs.debitAfter, 0);
    assert.equal(m1Obs.creditAfter, 0);
    assert.deepEqual(m1Obs.postings, [-1, 0]);
  } finally {
    baseCompiled.dispose();
    m1Compiled.dispose();
  }
});
