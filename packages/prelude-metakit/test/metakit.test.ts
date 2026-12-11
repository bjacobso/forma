import { describe, expect, it } from "vitest";
import { checkPrelude, preludeSource as corePreludeSource } from "@forma-language/core/preludes";
import {
  bootstrapMetaKitPreludes,
  checkMachineInvariants,
  compileMetaKitProgram,
  evaluateTransitionCan,
  preludeSource as metakitPreludeSource,
} from "../src/index.js";

const BANK_ACCOUNT_SOURCE = `
(type AccountStatus (Union "open" "frozen"))

(type Account
  {:status AccountStatus
   :balance Int
   :reserved Int})

(invariant Account
  (and (>= state.balance 0)
       (>= state.reserved 0)
       (<= state.reserved state.balance)))

(transition Deposit
  {:state Account
   :input {:amount Int}
   :when (and (= state.status "open")
              (> input.amount 0))
   :apply [(set :balance (+ state.balance input.amount))]})

(transition Reserve
  {:state Account
   :input {:amount Int}
   :when (and (= state.status "open")
              (> input.amount 0)
              (<= input.amount (- state.balance state.reserved)))
   :apply [(set :reserved (+ state.reserved input.amount))]})

(transition Withdraw
  {:state Account
   :input {:amount Int}
   :when (and (= state.status "open")
              (> input.amount 0)
              (<= input.amount (- state.balance state.reserved)))
   :apply [(set :balance (- state.balance input.amount))]})

(transition Freeze
  {:state Account
   :input {}
   :when (= state.status "open")
   :apply [(set :status "frozen")]})

(machine AccountMachine
  {:state Account
   :transitions [Deposit Reserve Withdraw Freeze]})
`;

const WEAKENED_WITHDRAW_SOURCE = BANK_ACCOUNT_SOURCE.replace(
  "(<= input.amount (- state.balance state.reserved)))\n   :apply [(set :balance (- state.balance input.amount))]",
  "(<= input.amount state.balance))\n   :apply [(set :balance (- state.balance input.amount))]",
);

describe("MetaKit prelude & engine", () => {
  it("passes checkPrelude with zero errors or warnings", () => {
    const checked = checkPrelude(
      [{ sourceId: "metakit.lisp", source: metakitPreludeSource }],
      {
        dependencies: [
          { sourceId: "compiler.lisp", source: corePreludeSource("compiler.lisp") },
        ],
      },
    );
    expect(checked.diagnostics).toEqual([]);
    expect(checked.ok).toBe(true);
    expect(checked.forms).toBe(3);
    expect(checked.examples).toBe(3);
  });

  it("bootstraps metakit.lisp with invariant, transition, and machine forms", () => {
    const prelude = bootstrapMetaKitPreludes();
    expect(prelude.descriptions.get("invariant")?.surface).toBeDefined();
    expect(prelude.descriptions.get("transition")?.surface).toBeDefined();
    expect(prelude.descriptions.get("machine")?.surface).toBeDefined();
  });

  it("compiles Bank Account program and emits @doeixd/metakit Effect 4 TypeScript", () => {
    const result = compileMetaKitProgram(BANK_ACCOUNT_SOURCE, {
      sourceId: "bank-account.lisp",
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.program).toBeDefined();
    expect(result.program!.entities).toHaveLength(1);
    expect(result.program!.invariants).toHaveLength(1);
    expect(result.program!.transitions).toHaveLength(4);
    expect(result.program!.machines).toHaveLength(1);

    const code = result.code!;
    expect(code).toContain('import { Schema } from "effect";');
    expect(code).toContain(
      'import { Expr, Machine, Prove, Sql, Transition } from "@doeixd/metakit";',
    );
    expect(code).toContain(
      'export const AccountStatus = Schema.Literals(["open", "frozen"]);',
    );
    expect(code).toContain("export const Account = Schema.Struct({");
    expect(code).toContain("Expr.refine(");
    expect(code).toContain(
      'Expr.lte(Expr.field("reserved"), Expr.field("balance"))',
    );
    expect(code).toContain("export const AccountCheckSql = Sql.toCheck(Account);");
    expect(code).toContain("export const Withdraw = Transition.make({");
    expect(code).toContain(
      'Transition.set("balance", Expr.sub(Expr.state("balance"), Expr.input("amount")))',
    );
    expect(code).toContain("export const AccountMachine = Machine.make({");
    expect(code).toContain(
      "transitions: [Deposit, Reserve, Withdraw, Freeze],",
    );
    expect(code).toContain(
      "export const AccountMachineProof = Prove.machine(AccountMachine);",
    );
  });

  describe("live 3-valued partial evaluation (evaluateTransitionCan)", () => {
    const compiled = compileMetaKitProgram(BANK_ACCOUNT_SOURCE, {
      sourceId: "bank-account.lisp",
    });
    const program = compiled.program!;

    it("short-circuits frozen account to False even when input.amount is unknown", () => {
      const can = evaluateTransitionCan(program, "Withdraw", {
        state: { status: "frozen", balance: 100, reserved: 20 },
      });
      expect(can.verdict).toBe("False");
      expect(can.rawVerdict._tag).toBe("False");
      expect(can.residualSource).toBe("false");
      expect(can.missingBindings).toEqual([]);
    });

    it("returns Unknown with simplified residual when account is open and input.amount is omitted", () => {
      const can = evaluateTransitionCan(program, "Withdraw", {
        state: { status: "open", balance: 100, reserved: 20 },
      });
      expect(can.verdict).toBe("Unknown");
      expect(can.rawVerdict._tag).toBe("Unknown");
      // (- 100 20) folds to 80 and (= "open" "open") simplifies away
      expect(can.residualSource).toBe(
        "(and (> input.amount 0) (<= input.amount 80))",
      );
      expect(can.missingBindings).toContain("input.amount");
    });

    it("returns True when account is open and input.amount is within available balance", () => {
      const can = evaluateTransitionCan(program, "Withdraw", {
        state: { status: "open", balance: 100, reserved: 20 },
        input: { amount: 50 },
      });
      expect(can.verdict).toBe("True");
      expect(can.rawVerdict._tag).toBe("True");
      expect(can.residualSource).toBe("true");
    });

    it("returns False when input.amount exceeds available balance (balance - reserved)", () => {
      const can = evaluateTransitionCan(program, "Withdraw", {
        state: { status: "open", balance: 100, reserved: 20 },
        input: { amount: 90 },
      });
      expect(can.verdict).toBe("False");
      expect(can.residualSource).toBe("false");
    });
  });

  describe("live bounded invariant check (checkMachineInvariants)", () => {
    const domains = {
      balance: [0, 5, 10, 20],
      reserved: [0, 5, 10, 20],
      amount: [-5, 0, 5, 10, 15, 20],
    };

    it("proves holds-in-model for the sound Bank Account machine", () => {
      const compiled = compileMetaKitProgram(BANK_ACCOUNT_SOURCE);
      expect(compiled.ok).toBe(true);

      const report = checkMachineInvariants(compiled.program!, domains);
      expect(report.verdict).toBe("holds-in-model");
      expect(report.counterexample).toBeUndefined();
      expect(report.validStatesChecked).toBeGreaterThan(0);
      expect(report.totalFiredTransitions).toBeGreaterThan(0);
      expect(report.perTransition.map((t) => [t.transition, t.status])).toEqual([
        ["Deposit", "holds-in-model"],
        ["Reserve", "holds-in-model"],
        ["Withdraw", "holds-in-model"],
        ["Freeze", "holds-in-model"],
      ]);
    });

    it("returns a concrete counterexample when Withdraw drops `- state.reserved`", () => {
      const compiled = compileMetaKitProgram(WEAKENED_WITHDRAW_SOURCE);
      expect(compiled.ok).toBe(true);

      const report = checkMachineInvariants(compiled.program!, domains);
      expect(report.verdict).toBe("counterexample");
      expect(report.counterexample).toBeDefined();

      const ce = report.counterexample!;
      expect(ce.machine).toBe("AccountMachine");
      expect(ce.transition).toBe("Withdraw");
      expect(ce.before.status).toBe("open");
      expect(Number(ce.before.reserved)).toBeLessThanOrEqual(Number(ce.before.balance));
      expect(Number(ce.input.amount)).toBeGreaterThan(0);
      expect(Number(ce.after.balance)).toBe(
        Number(ce.before.balance) - Number(ce.input.amount),
      );
      expect(Number(ce.after.reserved)).toBeGreaterThan(Number(ce.after.balance));
      expect(ce.violated).toBe("(<= state.reserved state.balance)");
    });
  });

  it("supports bare field names in invariants and reports clean diagnostics on errors", () => {
    const bareFieldSrc = `
(type Counter {:count Int})
(invariant Counter (>= count 0))
(transition Inc
  {:state Counter
   :when true
   :apply [(set :count (+ state.count 1))]})
(machine CounterMachine
  {:state Counter
   :transitions [Inc]})
`;
    const okRes = compileMetaKitProgram(bareFieldSrc);
    expect(okRes.ok).toBe(true);
    const check = checkMachineInvariants(okRes.program!, { count: [-1, 0, 1, 2] });
    expect(check.verdict).toBe("holds-in-model");

    const badFieldSrc = `
(type Account {:balance Int})
(transition Bad
  {:state Account
   :input {:amount Int}
   :when (> state.missing input.nope)
   :apply [(set :unknown 1)]})
`;
    const badRes = compileMetaKitProgram(badFieldSrc);
    expect(badRes.ok).toBe(false);
    expect(badRes.diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining([
        "metakit/unknown-field",
        "metakit/unknown-input-field",
      ]),
    );
  });
});
