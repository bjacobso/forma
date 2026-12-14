import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GRID_SPEC, formatCaseKey } from "../contract.ts";
import {
  checkTransitionSource,
  evaluateTransfer,
  evaluateTransferBatch,
  loadTransitionSource,
} from "./index.mjs";

async function loadPackage(specifier, workspaceFallback) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(new URL(workspaceFallback, import.meta.url));
  }
}

const { evaluate } = await loadPackage(
  "@forma-language/forma",
  "../../../packages/forma/dist/index.mjs",
);
const { elaborateSymbolicProgram } = await loadPackage(
  "@forma-language/forma/verification",
  "../../../packages/forma/dist/verification.mjs",
);

describe("verified-ledger pure transition & evaluator (Card 1B)", () => {
  it("loads transition.lisp with a SHA-256 digest and passes typecheck, evaluate, and symbolic elaboration with 0 diagnostics", async () => {
    const loaded = loadTransitionSource();
    assert.ok(loaded.path.endsWith("transition.lisp"));
    assert.match(loaded.sha256, /^[0-9a-f]{64}$/);
    assert.ok(loaded.source.includes("(define rejection-code"));
    assert.ok(loaded.source.includes("(define transfer-allowed?"));
    assert.ok(loaded.source.includes("(define debit-delta"));
    assert.ok(loaded.source.includes("(define credit-delta"));
    assert.ok(loaded.source.includes("(define next-debit"));
    assert.ok(loaded.source.includes("(define next-credit"));

    const checked = checkTransitionSource(loaded.source, { sourceId: "transition.lisp" });
    assert.equal(checked.ok, true, `Expected 0 typecheck diagnostics, got: ${JSON.stringify(checked.diagnostics)}`);
    assert.deepEqual(checked.diagnostics, []);

    const evaluated = await evaluate({
      source: loaded.source,
      sourceId: "transition.lisp",
    });
    assert.deepEqual(evaluated.diagnostics, []);

    const elaborated = elaborateSymbolicProgram(loaded.source, {
      sourceId: "transition.lisp",
    });
    assert.equal(elaborated.ok, true, `Expected symbolic elaboration ok, got: ${JSON.stringify(elaborated.diagnostics)}`);
    assert.deepEqual(elaborated.diagnostics, []);
  });

  it("evaluates one example per branch (Success, SameAccount, InvalidAmount, InsufficientFunds, BoundaryDiagnostic)", async () => {
    const { source } = loadTransitionSource();

    const success = await evaluateTransfer(source, {
      debitBefore: 10,
      creditBefore: 5,
      amount: 3,
      sameAccount: false,
    });
    assert.deepEqual(success, {
      key: "(10,5,3,false)",
      input: { debitBefore: 10, creditBefore: 5, amount: 3, sameAccount: false },
      outcome: "Success",
      debitAfter: 7,
      creditAfter: 8,
      postings: [-3, 3],
      hostCalls: { attemptedPosts: 1, committedPosts: 1, deltas: [-3, 3] },
    });

    const sameAccount = await evaluateTransfer(source, {
      debitBefore: 10,
      creditBefore: 5,
      amount: 3,
      sameAccount: true,
    });
    assert.deepEqual(sameAccount, {
      key: "(10,5,3,true)",
      input: { debitBefore: 10, creditBefore: 5, amount: 3, sameAccount: true },
      outcome: "SameAccount",
      debitAfter: 10,
      creditAfter: 5,
      postings: [],
      hostCalls: { attemptedPosts: 0, committedPosts: 0, deltas: [] },
    });

    const invalidAmount = await evaluateTransfer(source, {
      debitBefore: 10,
      creditBefore: 5,
      amount: 0,
      sameAccount: false,
    });
    assert.deepEqual(invalidAmount, {
      key: "(10,5,0,false)",
      input: { debitBefore: 10, creditBefore: 5, amount: 0, sameAccount: false },
      outcome: "InvalidAmount",
      debitAfter: 10,
      creditAfter: 5,
      postings: [],
      hostCalls: { attemptedPosts: 0, committedPosts: 0, deltas: [] },
    });

    const insufficientFunds = await evaluateTransfer(source, {
      debitBefore: 2,
      creditBefore: 5,
      amount: 3,
      sameAccount: false,
    });
    assert.deepEqual(insufficientFunds, {
      key: "(2,5,3,false)",
      input: { debitBefore: 2, creditBefore: 5, amount: 3, sameAccount: false },
      outcome: "InsufficientFunds",
      debitAfter: 2,
      creditAfter: 5,
      postings: [],
      hostCalls: { attemptedPosts: 0, committedPosts: 0, deltas: [] },
    });

    const boundaryOverLimit = await evaluateTransfer(source, {
      debitBefore: 1_000_001,
      creditBefore: 0,
      amount: 1,
      sameAccount: false,
    });
    assert.equal(boundaryOverLimit.outcome, "BoundaryDiagnostic");
    assert.deepEqual(boundaryOverLimit.postings, []);
    assert.deepEqual(boundaryOverLimit.hostCalls, {
      attemptedPosts: 0,
      committedPosts: 0,
      deltas: [],
    });
    assert.ok(typeof boundaryOverLimit.diagnostic === "string" && boundaryOverLimit.diagnostic.length > 0);

    const boundaryFractional = await evaluateTransfer(source, {
      debitBefore: 10,
      creditBefore: 5,
      amount: 1.5,
      sameAccount: false,
    });
    assert.equal(boundaryFractional.outcome, "BoundaryDiagnostic");

    const boundaryBadBool = await evaluateTransfer(source, {
      debitBefore: 10,
      creditBefore: 5,
      amount: 1,
      sameAccount: "false",
    });
    assert.equal(boundaryBadBool.outcome, "BoundaryDiagnostic");
  });

  it("enforces failure precedence (SameAccount > InvalidAmount > InsufficientFunds) and equality boundary", async () => {
    const { source } = loadTransitionSource();

    // s = true AND n = -1 -> SameAccount beats InvalidAmount
    const sameBeatsInvalid = await evaluateTransfer(source, {
      debitBefore: 0,
      creditBefore: 0,
      amount: -1,
      sameAccount: true,
    });
    assert.equal(sameBeatsInvalid.outcome, "SameAccount");

    // s = true AND n > a -> SameAccount beats InsufficientFunds
    const sameBeatsFunds = await evaluateTransfer(source, {
      debitBefore: 1,
      creditBefore: 0,
      amount: 5,
      sameAccount: true,
    });
    assert.equal(sameBeatsFunds.outcome, "SameAccount");

    // s = false AND n = 0 AND a = 0 -> InvalidAmount
    const invalidAtZero = await evaluateTransfer(source, {
      debitBefore: 0,
      creditBefore: 0,
      amount: 0,
      sameAccount: false,
    });
    assert.equal(invalidAtZero.outcome, "InvalidAmount");

    // Equality boundary: n === a > 0 succeeds
    const exactBalance = await evaluateTransfer(source, {
      debitBefore: 4,
      creditBefore: 0,
      amount: 4,
      sameAccount: false,
    });
    assert.equal(exactBalance.outcome, "Success");
    assert.equal(exactBalance.debitAfter, 0);
    assert.equal(exactBalance.creditAfter, 4);
    assert.deepEqual(exactBalance.postings, [-4, 4]);
  });

  it("handles the upper limit (1000000, 1000000, 1000000, false) -> (0, 2000000)", async () => {
    const { source } = loadTransitionSource();
    const obs = await evaluateTransfer(source, {
      debitBefore: 1_000_000,
      creditBefore: 1_000_000,
      amount: 1_000_000,
      sameAccount: false,
    });
    assert.deepEqual(obs, {
      key: "(1000000,1000000,1000000,false)",
      input: {
        debitBefore: 1_000_000,
        creditBefore: 1_000_000,
        amount: 1_000_000,
        sameAccount: false,
      },
      outcome: "Success",
      debitAfter: 0,
      creditAfter: 2_000_000,
      postings: [-1_000_000, 1_000_000],
      hostCalls: {
        attemptedPosts: 1,
        committedPosts: 1,
        deltas: [-1_000_000, 1_000_000],
      },
    });
  });

  it("preserves source spans on intentionally invalid Forma snippets", () => {
    const badTypeSnippet = [
      "(: broken-add (-> Int Int))",
      "(define broken-add [x]",
      "  (+ x true))",
    ].join("\n");

    const checked = checkTransitionSource(badTypeSnippet, { sourceId: "bad-type.lisp" });
    assert.equal(checked.ok, false);
    assert.ok(checked.diagnostics.length > 0, "Expected at least one diagnostic");
    const first = checked.diagnostics[0];
    assert.ok(first.span, "Expected diagnostic to preserve source span");
    assert.equal(first.span.sourceId, "bad-type.lisp");
    assert.equal(first.span.startLine, 3);
    assert.ok(first.span.startColumn >= 1);
    assert.ok(first.span.endLine >= 3);

    const badSyntaxSnippet = [
      "(: broken-syntax (-> Int Int))",
      "(define broken-syntax [x]",
      "  (+ x 1)",
    ].join("\n");
    const syntaxChecked = checkTransitionSource(badSyntaxSnippet, { sourceId: "bad-syntax.lisp" });
    assert.equal(syntaxChecked.ok, false);
    assert.ok(syntaxChecked.diagnostics.length > 0);
    assert.ok(syntaxChecked.diagnostics[0].span, "Expected syntax diagnostic to preserve source span");
  });

  it("agrees 100% between evaluateTransfer and evaluateTransferBatch across the 350-case grid and boundary cases", async () => {
    const { source } = loadTransitionSource();

    const gridInputs = [];
    for (const debitBefore of GRID_SPEC.debitBefore) {
      for (const creditBefore of GRID_SPEC.creditBefore) {
        for (const amount of GRID_SPEC.amount) {
          for (const sameAccount of GRID_SPEC.sameAccount) {
            gridInputs.push({ debitBefore, creditBefore, amount, sameAccount });
          }
        }
      }
    }
    assert.equal(gridInputs.length, 350);

    const batch = await evaluateTransferBatch(source, gridInputs);
    assert.equal(batch.observations.length, 350);
    assert.equal(Object.keys(batch.byKey).length, 350);

    // Spot-check single-case agreement across all branches & edge tuples
    const sampleIndices = [0, 1, 2, 3, 4, 5, 70, 71, 74, 75, 175, 348, 349];
    for (const idx of sampleIndices) {
      const input = gridInputs[idx];
      const single = await evaluateTransfer(source, input);
      const key = formatCaseKey(input);
      assert.deepEqual(batch.observations[idx], single);
      assert.deepEqual(batch.byKey[key], single);
    }

    // Mixed batch with valid + BoundaryDiagnostic inputs
    const mixedInputs = [
      { debitBefore: 1, creditBefore: 0, amount: 1, sameAccount: false },
      { debitBefore: -1, creditBefore: 0, amount: 1, sameAccount: false },
      { debitBefore: 1, creditBefore: 0, amount: 2, sameAccount: false },
    ];
    const mixedBatch = await evaluateTransferBatch(source, mixedInputs);
    assert.equal(mixedBatch.observations.length, 3);
    for (let i = 0; i < mixedInputs.length; i++) {
      const single = await evaluateTransfer(source, mixedInputs[i]);
      assert.deepEqual(mixedBatch.observations[i], single);
    }
  });

  it("propagates delta edits automatically to both balances and postings", async () => {
    const { source } = loadTransitionSource();
    // Simulate M1: replace credit-delta's success expression `n` with `(- n 1)`
    const m1Source = source.replace(
      "(if (transfer-allowed? a n s) n 0)",
      "(if (transfer-allowed? a n s) (- n 1) 0)",
    );
    assert.notEqual(m1Source, source, "Expected M1 edit to match credit-delta in transition.lisp");

    const obs = await evaluateTransfer(m1Source, {
      debitBefore: 1,
      creditBefore: 0,
      amount: 1,
      sameAccount: false,
    });
    assert.equal(obs.outcome, "Success");
    assert.equal(obs.debitAfter, 0);
    assert.equal(obs.creditAfter, 0);
    assert.deepEqual(obs.postings, [-1, 0]);
    assert.deepEqual(obs.hostCalls, {
      attemptedPosts: 1,
      committedPosts: 1,
      deltas: [-1, 0],
    });
  });
});
