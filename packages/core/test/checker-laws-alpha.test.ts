import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import { Engine, Reader, Type } from "../src/index.js";
import { freeTermVars } from "../src/type/free-vars.js";
import { definitionComponents } from "../src/type/infer-program.js";
import type { CoreExpr } from "../src/type/core-expr.js";

function check(source: string) {
  return Engine.typecheck({ source });
}

function lowerDefs(source: string): Array<CoreExpr & { _tag: "Def" }> {
  const raw = Effect.runSync(Reader.parseManyToSExpr(source));
  const lowered = Type.lowerProgram(raw);
  return lowered.filter((e): e is CoreExpr & { _tag: "Def" } => e._tag === "Def");
}

function componentNames(source: string): string[][] {
  return definitionComponents(lowerDefs(source)).map((group) => group.map((d) => d.name));
}

describe("checker law: alpha-renaming and binder-aware free term variables", () => {
  test("exact alpha-renaming law: renaming parameter to match another top-level define preserves let-polymorphism", () => {
    const baseline = check(`
      (define id [x] x)
      (define demo [] {:a (id 1) :b (id true)})
      (demo)
    `);
    const renamed = check(`
      (define id [demo] demo)
      (define demo [] {:a (id 1) :b (id true)})
      (demo)
    `);

    expect(baseline.diagnostics).toEqual([]);
    expect(renamed.diagnostics).toEqual([]);
    expect(baseline.display).toBe("{:a Int :b Bool}");
    expect(renamed.display).toBe("{:a Int :b Bool}");

    // Also verify the exact source from checker-laws.mjs (without trailing call)
    const lawBaseline = check("(define id [x] x) (define demo [] {:a (id 1) :b (id true)})");
    const lawRenamed = check("(define id [demo] demo) (define demo [] {:a (id 1) :b (id true)})");
    expect(lawBaseline.diagnostics).toEqual([]);
    expect(lawRenamed.diagnostics).toEqual([]);
    expect(lawBaseline.display).toBe("{:a Int :b Bool}");
    expect(lawRenamed.display).toBe("{:a Int :b Bool}");

    expect(componentNames("(define id [demo] demo) (define demo [] {:a (id 1) :b (id true)})")).toEqual([
      ["id"],
      ["demo"],
    ]);
  });

  test("lambda rest parameter shadowing a top-level define does not create a false dependency", () => {
    const source = `
      (define wrap [& demo] demo)
      (define demo [] {:a (wrap 1 2) :b (wrap true)})
    `;
    const result = check(source);
    expect(result.diagnostics).toEqual([]);
    expect(result.display).toBe("{:a List<Int> :b List<Bool>}");
    expect(componentNames(source)).toEqual([["wrap"], ["demo"]]);
  });

  test("sequential let binding shadowing a top-level define does not create a false dependency", () => {
    const source = `
      (define id [x] (let [a x demo a] demo))
      (define demo [] {:a (id 1) :b (id true)})
    `;
    const result = check(source);
    expect(result.diagnostics).toEqual([]);
    expect(result.display).toBe("{:a Int :b Bool}");
    expect(componentNames(source)).toEqual([["id"], ["demo"]]);
  });

  test("sequential let RHS before shadowing still records a real free reference", () => {
    const defs = lowerDefs(`
      (define f [x] (let [demo (demo)] demo))
      (define demo [] 1)
    `);
    const fDef = defs[0]!;
    expect([...freeTermVars(fDef.expr, new Set(["f", "demo"]))]).toEqual(["demo"]);
  });

  test("destructuring after lowering (map and vector) shadows top-level defines", () => {
    const mapDestructure = `
      (define pick [{:keys [demo]}] demo)
      (define demo [] {:a (pick {:demo 1}) :b (pick {:demo true})})
    `;
    const mapResult = check(mapDestructure);
    expect(mapResult.diagnostics).toEqual([]);
    expect(mapResult.display).toBe("{:a Int :b Bool}");
    expect(componentNames(mapDestructure)).toEqual([["pick"], ["demo"]]);

    const letDestructure = `
      (define pick-let [m] (let [{:keys [demo]} m] demo))
      (define demo [] {:a (pick-let {:demo 1}) :b (pick-let {:demo true})})
    `;
    const letResult = check(letDestructure);
    expect(letResult.diagnostics).toEqual([]);
    expect(letResult.display).toBe("{:a Int :b Bool}");
    expect(componentNames(letDestructure)).toEqual([["pick-let"], ["demo"]]);

    const seqDestructure = `
      (define head-of [[demo & tail]] demo)
      (define demo [] {:a (head-of [1 2]) :b (head-of [true false])})
    `;
    const seqResult = check(seqDestructure);
    expect(seqResult.diagnostics).toEqual([]);
    expect(seqResult.display).toBe("{:a Int :b Bool}");
    expect(componentNames(seqDestructure)).toEqual([["head-of"], ["demo"]]);
  });

  test("nested shadowing keeps inner bindings scoped and does not leak out of scope", () => {
    const source = `
      (define nested [x]
        (let [inner (fn [demo] (let [demo demo] demo))]
          (inner x)))
      (define demo [] {:a (nested 1) :b (nested true)})
    `;
    const result = check(source);
    expect(result.diagnostics).toEqual([]);
    expect(result.display).toBe("{:a Int :b Bool}");
    expect(componentNames(source)).toEqual([["nested"], ["demo"]]);

    // Shadowing inside a nested let must not hide a free reference outside it
    const defs = lowerDefs(`
      (define uses-after-shadow [x]
        (do
          (let [demo x] demo)
          (demo)))
      (define demo [] 1)
    `);
    expect([...freeTermVars(defs[0]!.expr, new Set(["uses-after-shadow", "demo"]))]).toEqual(["demo"]);
  });

  test("match arm pattern bindings (ADT, data, and variant) shadow top-level defines", () => {
    const adtMatch = `
      (type (Box a) (Tagged (Wrap a)))
      (define unbox [b] (match b (Wrap demo) demo))
      (define demo [] {:a (unbox (Wrap 1)) :b (unbox (Wrap true))})
    `;
    const adtResult = check(adtMatch);
    expect(adtResult.diagnostics).toEqual([]);
    expect(adtResult.display).toBe("{:a Int :b Bool}");
    expect(componentNames(adtMatch)).toEqual([["unbox"], ["demo"]]);

    const dataMatch = `
      (define get-v [rec] (match rec {:v demo} demo))
      (define demo [] {:a (get-v {:v 1}) :b (get-v {:v true})})
    `;
    const dataResult = check(dataMatch);
    expect(dataResult.diagnostics).toEqual([]);
    expect(dataResult.display).toBe("{:a Int :b Bool}");
    expect(componentNames(dataMatch)).toEqual([["get-v"], ["demo"]]);

    const variantMatch = `
      (define unwrap-ok [v] (match v (:Ok demo) demo))
      (define demo [] {:a (unwrap-ok (variant :Ok 1)) :b (unwrap-ok (variant :Ok true))})
    `;
    const variantResult = check(variantMatch);
    expect(variantResult.diagnostics).toEqual([]);
    expect(variantResult.display).toBe("{:a Int :b Bool}");
    expect(componentNames(variantMatch)).toEqual([["unwrap-ok"], ["demo"]]);
  });

  test("quoted symbols and quoted lists matching a top-level define are not term references", () => {
    const source = `
      (define with-quote [x] (do 'demo '(demo other) x))
      (define demo [] {:a (with-quote 1) :b (with-quote true)})
    `;
    const result = check(source);
    expect(result.diagnostics).toEqual([]);
    expect(result.display).toBe("{:a Int :b Bool}");
    expect(componentNames(source)).toEqual([["with-quote"], ["demo"]]);
  });

  test("record field labels and get labels matching a top-level define are not term references", () => {
    const source = `
      (define box-field [x] (get {:demo x} :demo))
      (define demo [] {:a (box-field 1) :b (box-field true)})
    `;
    const result = check(source);
    expect(result.diagnostics).toEqual([]);
    expect(result.display).toBe("{:a Int :b Bool}");
    expect(componentNames(source)).toEqual([["box-field"], ["demo"]]);
  });

  test("type annotations and ascriptions do not count type names as term references", () => {
    const defs = lowerDefs(`
      (: id (-> a a))
      (define id [x] (: x a))
    `);
    expect(freeTermVars(defs[0]!.expr).has("a")).toBe(false);
    expect([...freeTermVars(defs[0]!.expr)]).toEqual([]);
  });

  test("real direct recursion and mutual recursion remain intact", () => {
    const direct = `
      (define fact [n] (if (= n 0) 1 (* n (fact (- n 1)))))
      (fact 5)
    `;
    const directResult = check(direct);
    expect(directResult.diagnostics).toEqual([]);
    expect(directResult.display).toBe("Int");
    const factDef = lowerDefs(direct)[0]!;
    expect([...freeTermVars(factDef.expr, new Set(["fact"]))]).toEqual(["fact"]);

    const mutual = `
      (define even [n] (if (= n 0) true (odd (- n 1))))
      (define odd [n] (if (= n 0) false (even (- n 1))))
      (even 4)
    `;
    const mutualResult = check(mutual);
    expect(mutualResult.diagnostics).toEqual([]);
    expect(mutualResult.display).toBe("Bool");
    expect(componentNames(mutual)).toEqual([["even", "odd"]]);
  });

  test("macro-introduced bindings shadowing a top-level define do not create a false dependency", () => {
    const source = `
      (macro (bind-demo v) \`(let [demo ~v] demo))
      (define id [x] (bind-demo x))
      (define demo [] {:a (id 1) :b (id true)})
    `;
    const result = check(source);
    expect(result.diagnostics).toEqual([]);
    expect(result.display).toBe("{:a Int :b Bool}");
    expect(componentNames(source)).toEqual([["id"], ["demo"]]);
  });
});
