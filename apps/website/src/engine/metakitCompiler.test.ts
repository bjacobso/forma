import { describe, expect, it } from "vitest";
import { compileMetaKitDemo } from "./metakitCompiler";
import { metakitAccountSource, metakitBrokenGuardSource } from "../pipelines/sources";

const compile = (source: string) =>
  compileMetaKitDemo({
    id: 1,
    sourceId: "metakit.lisp",
    source,
    passes: ["parse", "typecheck"],
    dialect: "metakit",
  });

describe("live MetaKit playground compiler", () => {
  it("emits @doeixd/metakit Effect 4 TypeScript, 3-valued partial eval, and holds-in-model proof", () => {
    const result = compile(metakitAccountSource);

    expect(result.diagnostics).toEqual([]);
    expect(result.stoppedAt).toBeUndefined();
    expect(result.generatedCode).toContain('import { Expr, Machine, Prove, Sql, Transition } from "@doeixd/metakit";');
    expect(result.generatedCode).toContain("Expr.refine(");
    expect(result.generatedCode).toContain("Transition.make(");
    expect(result.generatedCode).toContain("Machine.make(");
    expect(result.generatedCode).toContain("Sql.toCheck(");
    expect(result.generatedCode).toContain("Prove.machine(Ledger)");

    expect(result.metakit).toBeDefined();
    expect(result.metakit!.machines).toHaveLength(1);
    expect(result.metakit!.machines[0]).toMatchObject({
      machine: "Ledger",
      entity: "Account",
      verdict: "holds-in-model",
    });
    expect(result.metakit!.machines[0]!.counterexample).toBeUndefined();

    const byLabel = new Map(result.metakit!.partialEval.map((item) => [item.label, item]));
    expect(byLabel.get("Frozen account, amount unknown")?.verdict).toBe("False");
    expect(byLabel.get("Open account, amount unknown")).toMatchObject({
      verdict: "Unknown",
      residualSource: "(and (> input.amount 0) (<= input.amount 80))",
    });
    expect(byLabel.get("Open account, amount = 50")?.verdict).toBe("True");

    // Must be cleanly structuredClone-able for Web Worker postMessage.
    expect(() => structuredClone(result)).not.toThrow();
  });

  it("refutes the broken-guard variant with a concrete Withdraw counterexample", () => {
    const result = compile(metakitBrokenGuardSource);

    expect(result.diagnostics).toEqual([]);
    expect(result.generatedCode).toContain("Prove.machine(Ledger)");
    expect(result.metakit?.machines[0]).toMatchObject({
      machine: "Ledger",
      entity: "Account",
      verdict: "counterexample",
      counterexample: {
        transition: "Withdraw",
        violated: "(<= state.reserved state.balance)",
      },
    });
    const ce = result.metakit!.machines[0]!.counterexample!;
    expect(Number(ce.after.reserved)).toBeGreaterThan(Number(ce.after.balance));
    expect(() => structuredClone(result)).not.toThrow();
  });

  it("surfaces malformed source as parse diagnostics without crashing", () => {
    const result = compile(metakitAccountSource.slice(0, -1));
    expect(result.stoppedAt).toBe("parse");
    expect(result.diagnostics.length).toBeGreaterThan(0);
    expect(result.generatedCode).toBeUndefined();
    expect(() => structuredClone(result)).not.toThrow();
  });
});
