import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  loadLawsSource,
  composeSymbolicSource,
  getObligationInventory,
  checkGuardSatisfiability,
  verifyTransitionLaws,
} from "./index.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TRANSITION_PATH = resolve(__dirname, "../transition.lisp");
const BASE_TRANSITION = readFileSync(TRANSITION_PATH, "utf8");

const STANDARD_LEAN_AXIOMS = new Set(["propext", "Quot.sound", "Classical.choice"]);

function makeMutantM1(source) {
  const target = "(if (transfer-allowed? a n s) n 0)";
  const replacement = "(if (transfer-allowed? a n s) (- n 1) 0)";
  assert.ok(source.includes(target), "M1 target not found in transition.lisp");
  return source.replace(target, replacement);
}

function makeMutantM2(source) {
  const target = "(if (> n a)";
  const replacement = "(if (>= n a)";
  assert.ok(source.includes(target), "M2 target not found in transition.lisp");
  return source.replace(target, replacement);
}

function makeMutantM3(source) {
  const debitTarget = "(if (transfer-allowed? a n s) (- 0 n) 0)";
  const debitReplacement = "(if (transfer-allowed? a n s) (- 0 (- n 1)) 0)";
  const creditTarget = "(if (transfer-allowed? a n s) n 0)";
  const creditReplacement = "(if (transfer-allowed? a n s) (- n 1) 0)";
  assert.ok(source.includes(debitTarget), "M3 debit target not found");
  assert.ok(source.includes(creditTarget), "M3 credit target not found");
  return source
    .replace(debitTarget, debitReplacement)
    .replace(creditTarget, creditReplacement);
}

describe("Card 2B: Symbolic laws (L1–L5) and proof verification", () => {
  it("loads laws.lisp, composes verbatim with transition.lisp, and exposes L1–L5 inventory", () => {
    const laws = loadLawsSource();
    assert.ok(laws.source.length > 0, "laws.lisp must be non-empty");
    assert.match(laws.sha256, /^[0-9a-f]{64}$/);

    const composed = composeSymbolicSource(BASE_TRANSITION, laws.source);
    assert.ok(composed.source.startsWith(BASE_TRANSITION), "transition.lisp must be composed verbatim");
    assert.ok(composed.lawsStartLine > composed.transitionLines);

    const inventory = getObligationInventory(BASE_TRANSITION, laws.source);
    assert.ok(inventory.length >= 5, `Expected at least 5 obligations, got ${inventory.length}`);

    const groups = new Set(inventory.map((o) => o.lawGroup));
    for (const g of ["L1", "L2", "L3", "L4", "L5"]) {
      assert.ok(groups.has(g), `Missing law group ${g} in inventory`);
    }

    for (const item of inventory) {
      assert.equal(item.file, "examples/verified-ledger/laws.lisp");
      assert.ok(Number.isInteger(item.line) && item.line >= 1);
      assert.ok(Number.isInteger(item.column) && item.column >= 1);
      assert.ok(Array.isArray(item.vars) && item.vars.length > 0);
      assert.equal(item.hasWhen, true, `Obligation ${item.id} should have an explicit domain/branch guard`);
    }
  });

  it("proves baseline L1–L5 with BOTH z3-cli (z3-unsat) and lean (lean-checked, standard axioms only)", async () => {
    const report = await verifyTransitionLaws(BASE_TRANSITION);
    assert.equal(report.ok, true, `Expected baseline verification to succeed: ${JSON.stringify(report.diagnostics)}`);
    assert.equal(report.typecheck.ok, true);
    assert.ok(report.obligations.length >= 5);

    for (const ob of report.obligations) {
      const z3Row = report.evidence.find((e) => e.name === ob.name && e.backend === "z3-cli");
      const leanRow = report.evidence.find((e) => e.name === ob.name && e.backend === "lean");

      assert.ok(z3Row, `Missing z3-cli evidence for ${ob.name}`);
      assert.ok(leanRow, `Missing lean evidence for ${ob.name}`);

      assert.equal(z3Row.grade, "z3-unsat", `Expected z3-unsat for ${ob.name}, got ${z3Row.grade} (${z3Row.reason})`);
      assert.equal(leanRow.grade, "lean-checked", `Expected lean-checked for ${ob.name}, got ${leanRow.grade} (${leanRow.reason})`);
      assert.ok(Array.isArray(leanRow.axioms), `Lean axioms missing for ${ob.name}`);
      for (const ax of leanRow.axioms) {
        assert.ok(STANDARD_LEAN_AXIOMS.has(ax), `Unexpected Lean axiom '${ax}' in ${ob.name}`);
      }
      assert.ok(z3Row.artifact?.includes("(check-sat)"), `Missing SMT-LIB2 artifact for ${ob.name}`);
      assert.ok(leanRow.artifact?.includes("theorem formaLaw"), `Missing Lean artifact for ${ob.name}`);
      assert.equal(z3Row.span.file, "examples/verified-ledger/laws.lisp");
      assert.equal(leanRow.span.file, "examples/verified-ledger/laws.lisp");
      assert.match(z3Row.obligationHash, /^sha256:[0-9a-f]{64}$/);
    }
  });

  it("verifies guard satisfiability for every guarded law and replays witnesses in Forma evaluator", async () => {
    const result = await checkGuardSatisfiability(BASE_TRANSITION);
    assert.equal(result.ok, true);
    assert.equal(result.allSatisfiable, true);
    assert.ok(result.checkedCount >= 5);

    for (const w of result.witnesses) {
      assert.equal(w.status, "witness", `Guard for ${w.name} must be satisfiable, got ${w.status} (${w.reason})`);
      assert.equal(w.grade, "replayed-witness");
      assert.equal(w.revalidated, true, `Guard witness for ${w.name} must replay to true in evaluator`);
      assert.equal(w.replayValue, true);
      assert.ok(w.witness && typeof w.witness === "object");
      assert.ok(w.artifact?.includes("(check-sat)"));
    }
  });

  it("M1 (credit n-1): Z3 refutes L2 and L3 with revalidated counterexamples", async () => {
    const m1 = makeMutantM1(BASE_TRANSITION);
    const report = await verifyTransitionLaws(m1, { includeZ3: true, includeLean: false });
    assert.equal(report.ok, true);

    const l2Rows = report.evidence.filter((e) => e.lawGroup === "L2" && e.backend === "z3-cli");
    const l3Rows = report.evidence.filter((e) => e.lawGroup === "L3" && e.backend === "z3-cli");
    assert.ok(l2Rows.some((e) => e.grade === "replayed-counterexample" && e.revalidated === true), "M1 must refute L2");
    assert.ok(l3Rows.some((e) => e.grade === "replayed-counterexample" && e.revalidated === true), "M1 must refute L3");
  });

  it("M2 (funds test >=): Z3 refutes L1 with revalidated counterexample", async () => {
    const m2 = makeMutantM2(BASE_TRANSITION);
    const report = await verifyTransitionLaws(m2, { includeZ3: true, includeLean: false });
    assert.equal(report.ok, true);

    const l1Rows = report.evidence.filter((e) => e.lawGroup === "L1" && e.backend === "z3-cli");
    assert.ok(
      l1Rows.some((e) => e.grade === "replayed-counterexample" && e.revalidated === true),
      "M2 must refute L1",
    );
  });

  it("M3 (both magnitudes n-1): Z3 refutes L3, AND L2 conservation STILL HOLDS in both Z3 and Lean", async () => {
    const m3 = makeMutantM3(BASE_TRANSITION);
    const report = await verifyTransitionLaws(m3, { includeZ3: true, includeLean: true });
    assert.equal(report.ok, true);

    const l3Z3 = report.evidence.filter((e) => e.lawGroup === "L3" && e.backend === "z3-cli");
    assert.ok(
      l3Z3.some((e) => e.grade === "replayed-counterexample" && e.revalidated === true),
      "M3 must refute L3",
    );

    const l2Z3 = report.evidence.filter((e) => e.lawGroup === "L2" && e.backend === "z3-cli");
    const l2Lean = report.evidence.filter((e) => e.lawGroup === "L2" && e.backend === "lean");
    assert.ok(l2Z3.length > 0 && l2Z3.every((e) => e.grade === "z3-unsat"), "M3 L2 must hold in Z3");
    assert.ok(l2Lean.length > 0 && l2Lean.every((e) => e.grade === "lean-checked"), "M3 L2 must hold in Lean");
  });

  it("negative control: missing solver binaries fail closed as unavailable", async () => {
    const report = await verifyTransitionLaws(BASE_TRANSITION, {
      z3Path: "/nonexistent/forma-missing-z3",
      leanPath: "/nonexistent/forma-missing-lean",
    });
    assert.equal(report.ok, true);
    assert.ok(report.evidence.length >= 10);
    for (const row of report.evidence) {
      assert.equal(
        row.grade,
        "unavailable",
        `Missing binary for ${row.backend} must report 'unavailable', got '${row.grade}' (reason: ${row.reason})`,
      );
      assert.ok(typeof row.reason === "string" && row.reason.length > 0);
    }
  });

  it("negative control: Lean tactic failure on a broken law returns unknown (never checked)", async () => {
    const brokenLaw = `
(prove L2-broken
  :vars {:a Int :b Int :n Int :s Bool}
  :when (and (>= a 0) (<= a 1000000) (>= b 0) (<= b 1000000) (> n 0) (<= n a) (not s))
  :holds (= (+ (next-debit a n s) (next-credit a b n s)) (+ a b 1)))
`;
    const report = await verifyTransitionLaws(BASE_TRANSITION, {
      lawsSource: brokenLaw,
      includeZ3: false,
      includeLean: true,
    });
    assert.equal(report.ok, true);
    assert.equal(report.evidence.length, 1);
    assert.equal(report.evidence[0].grade, "unknown");
    assert.equal(report.evidence[0].status, "unknown");
  });

  it("negative control: tampered/bad solver model is rejected by evaluator revalidation", async () => {
    const badModelBackend = {
      name: "tampered-smt",
      translator: "test-tampered/v1",
      assumptions: ["Adversarial tampered model test"],
      async verify() {
        // Claims a counterexample on baseline L2 where conservation actually holds.
        return {
          status: "model",
          model: { a: 10, b: 5, n: 3, s: false },
          version: "tampered-0.0",
        };
      },
    };
    const report = await verifyTransitionLaws(BASE_TRANSITION, {
      customBackends: [badModelBackend],
    });
    assert.equal(report.ok, true);
    assert.ok(report.evidence.length >= 5);
    for (const row of report.evidence) {
      assert.equal(
        row.grade,
        "unknown",
        `Tampered model for ${row.name} must be rejected as 'unknown', got '${row.grade}'`,
      );
      assert.equal(row.revalidated, false);
    }
  });

  it("negative control: zero obligations (empty lawsSource) fails closed", async () => {
    const report = await verifyTransitionLaws(BASE_TRANSITION, {
      lawsSource: "",
      includeZ3: false,
      includeLean: false,
    });
    assert.equal(report.ok, false, "Empty lawsSource must fail closed");
    assert.equal(report.obligations.length, 0);
    assert.ok(typeof report.error === "string" && report.error.length > 0);
  });

  it("negative control: type error in transition source is caught and never swallowed", async () => {
    const illTypedTransition = `${BASE_TRANSITION}\n(define bad-helper [x] (+ x true))\n`;
    const report = await verifyTransitionLaws(illTypedTransition, {
      includeZ3: false,
      includeLean: false,
    });
    assert.equal(report.ok, false, "Ill-typed transition source must fail closed");
    assert.equal(report.typecheck.ok, false);
    assert.ok(report.typecheck.diagnostics.length > 0);
  });
});
