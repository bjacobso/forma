import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runOperationalProbe } from "./probe.mjs";

describe("Card 0A — Operational source feasibility probe", () => {
  it("shares verbatim pure transition bytes across evaluator and compiled Effect 4 TypeScript", async () => {
    const result = await runOperationalProbe();

    assert.equal(result.ok, true, `Probe failed: ${JSON.stringify(result, null, 2)}`);
    assert.equal(result.passing.evaluator.ok, true);
    assert.equal(result.passing.effectGenerator.ok, true);
    assert.equal(result.passing.typescript.ok, true);
    assert.deepEqual(result.passing.typescript.diagnostics, []);
    assert.deepEqual(result.passing.typescript.anyEscapes, []);

    // Verify all sample cases match between Forma evaluator and compiled Effect TS
    assert.ok(result.passing.cases.length >= 4);
    for (const c of result.passing.cases) {
      assert.equal(c.parity, true, `Parity mismatch on case ${c.name}: ${JSON.stringify(c)}`);
    }

    // Verify typed Effect wrapper calls LedgerHost.post once on success and zero times on rejection
    const accepted = result.passing.cases.find((c) => c.name === "accepted-transfer");
    assert.ok(accepted);
    assert.equal(accepted.effectWrapper.status, "ok");
    assert.equal(accepted.effectWrapper.value["debit-after"], 7);
    assert.equal(accepted.effectWrapper.value["credit-after"], 8);
    assert.deepEqual(accepted.effectWrapper.posted, [{ "debit-delta": -3, "credit-delta": 3 }]);

    const sameAccount = result.passing.cases.find((c) => c.name === "same-account");
    assert.ok(sameAccount);
    assert.equal(sameAccount.effectWrapper.status, "fail");
    assert.equal(sameAccount.effectWrapper.errorTag, "SameAccount");
    assert.deepEqual(sameAccount.effectWrapper.posted, []);

    const invalidAmount = result.passing.cases.find((c) => c.name === "invalid-amount");
    assert.ok(invalidAmount);
    assert.equal(invalidAmount.effectWrapper.status, "fail");
    assert.equal(invalidAmount.effectWrapper.errorTag, "InvalidAmount");
    assert.deepEqual(invalidAmount.effectWrapper.posted, []);

    const insufficient = result.passing.cases.find((c) => c.name === "insufficient-funds");
    assert.ok(insufficient);
    assert.equal(insufficient.effectWrapper.status, "fail");
    assert.equal(insufficient.effectWrapper.errorTag, "InsufficientFunds");
    assert.deepEqual(insufficient.effectWrapper.posted, []);
  });

  it("rejects the intentionally incompatible input with located diagnostics", async () => {
    const result = await runOperationalProbe();

    assert.equal(result.incompatible.effectGenerator.ok, false);
    assert.ok(result.incompatible.effectGenerator.diagnostics.length > 0);
    assert.equal(result.incompatible.effectGenerator.codeGenerated, false);
    for (const diag of result.incompatible.effectGenerator.diagnostics) {
      assert.equal(diag.severity, "error");
      assert.ok(typeof diag.line === "number" && diag.line > 0);
      assert.ok(typeof diag.code === "string" && diag.code.length > 0);
    }
  });

  it("propagates a single-constant edit to both evaluator and compiled Effect TS outputs", async () => {
    const result = await runOperationalProbe();

    assert.equal(result.constantEdit.bothChanged, true);
    assert.equal(result.constantEdit.editedParity, true);
    assert.notEqual(
      result.constantEdit.before.evaluator.nextCredit,
      result.constantEdit.after.evaluator.nextCredit,
    );
    assert.notEqual(
      result.constantEdit.before.effectWrapper.creditAfter,
      result.constantEdit.after.effectWrapper.creditAfter,
    );
    assert.equal(result.constantEdit.before.evaluator.nextCredit, 1);
    assert.equal(result.constantEdit.after.evaluator.nextCredit, 0);
    assert.equal(result.constantEdit.before.effectWrapper.creditAfter, 1);
    assert.equal(result.constantEdit.after.effectWrapper.creditAfter, 0);
  });
});
