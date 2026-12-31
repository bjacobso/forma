import { readFileSync } from "node:fs";
import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import ts from "typescript";
import { builtinContracts } from "../../src/builtins/contracts.js";
import { defaultBuiltins } from "../../src/builtins/index.js";
import { withGensymScope } from "../../src/builtins/macro.js";
import { sharedBuiltins } from "../../src/builtins/shared.js";
import { acceptsArity, builtinSpecs, type BuiltinSpec, type BuiltinType } from "../../src/builtins/spec.js";
import { TypeCheckError } from "../../src/evaluator/types.js";
import { KERNEL_BUILTINS } from "../../src/kernel/builtins.js";
import { builtinArithmeticOperators, builtinEmissions, emissionView } from "../../src/mechanics/checked-contract.js";
import { builtinScheme } from "../../src/type/builtin-schemes.js";
import { CApp, CVar } from "../../src/type/core-expr.js";
import { collectionOperations } from "../../src/type/infer-collections.js";
import { detectTypeNarrowing } from "../../src/type/infer-core.js";
import { effectBuiltinScheme } from "../../src/type/infer-effect.js";
import { tBool, tNil, tNum, tStr } from "../../src/type/types.js";

// Only the runner's hand-written dispatch still needs source inspection.
const runner = ts.createSourceFile("runner.ts",
  readFileSync(new URL("../../src/mechanics/effect-runner.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest);
function runnerCases(method: string): Set<string> {
  const names = new Set<string>();
  const collect = (node: ts.Node): void => {
    if (ts.isCaseClause(node) && ts.isStringLiteral(node.expression)) names.add(node.expression.text);
    ts.forEachChild(node, collect);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === method) collect(node);
    else ts.forEachChild(node, visit);
  };
  visit(runner);
  return names;
}

function namesWhere(predicate: (spec: BuiltinSpec) => boolean): Set<string> {
  return new Set([...builtinSpecs].filter(([, spec]) => predicate(spec)).map(([name]) => name));
}

function variables(type: BuiltinType): string[] {
  if (typeof type === "string") return /^[a-z]$/.test(type) ? [type] : [];
  return ("con" in type ? type.args : [...type.params, type.result]).flatMap(variables);
}

describe("builtin specifications", () => {
  test.each(["shared", "spec"])("%s is browser-safe and respects the kernel boundary", (file) => {
    const source = readFileSync(new URL(`../../src/builtins/${file}.ts`, import.meta.url), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/["'](?:node:|\.\.\/(?:mechanics|type|kernel)\/)/);
    expect(code).not.toMatch(/\beval\s*\(|\bnew\s+Function\b/);
    if (file === "spec") expect(code).not.toMatch(/\bimport\b/);
  });

  test("checks runtime references in both directions, including aliases and special forms", () => {
    expect(new Set(Object.keys(defaultBuiltins))).toEqual(namesWhere(s => s.runtime.evaluator === "default"));
    expect(new Set(sharedBuiltins.keys())).toEqual(namesWhere(s => s.runtime.runner === "shared"));
    const inline = runnerCases("evalBuiltin");
    expect(inline).toEqual(namesWhere(s =>
      ["callback", "option", "object", "duration", "schedule", "stringify"].includes(s.runtime.runner)));
    expect(runnerCases("evalArithmetic")).toEqual(new Set());
    expect(runnerCases("evalSpecial")).toEqual(new Set([
      ":", "cond", "fn", "if", "let", "match", ...namesWhere(s => s.runtime.runner === "special"),
    ]));
    const reachable = new Set([
      ...builtinEmissions.keys(), ...builtinArithmeticOperators.keys(), ...namesWhere(s => !!s.equality),
    ]);
    expect(reachable).toEqual(new Set([...inline, ...sharedBuiltins.keys()]));
    for (const name of reachable) expect(effectBuiltinScheme()(name), name).toBeDefined();
    for (const [name, fn] of sharedBuiltins) {
      expect(fn, name).toBe(sharedBuiltins.get(builtinSpecs.get(name)!.name));
    }
  });

  test("every facet is implemented or has a named reason in the spec", () => {
    const extraScheme = effectBuiltinScheme(() => undefined);
    expect(collectionOperations).toEqual(namesWhere(s => s.call === "collection"));
    expect(new Set(KERNEL_BUILTINS.keys())).toEqual(namesWhere(s => s.kernel !== "outside-core"));
    expect(builtinSpecs.size).toBe(160);
    for (const [name, spec] of builtinSpecs) {
      const { runtime, checking, signature, arity, kernel } = spec;
      expect([spec.name, ...spec.aliases], name).toContain(name);
      for (const alias of spec.aliases) expect(builtinSpecs.get(alias), alias).toBe(spec);
      expect(spec.purity, name).toBeTruthy();
      expect(Array.isArray(spec.failures), name).toBe(true);
      expect(typeof arity === "number" ? arity : arity.min, name).toBeGreaterThanOrEqual(0);
      if (signature) {
        const used = variables(signature);
        if (signature.rest) used.push(...variables(signature.rest.type));
        expect(new Set(used), name).toEqual(new Set(Object.keys(signature.variables ?? {})));
        if (signature.numeric) expect(used, name).toContain(signature.numeric);
        if (typeof arity === "number") expect(arity, name).toBe(signature.params.length);
      }
      const core = builtinScheme(name);
      const extra = extraScheme(name);
      expect(!!core, name).toBe(checking === "core");
      expect(!!extra, name).toBe(checking === "effect");
      if (core || extra) {
        expect(signature, name).toBeDefined();
        if (extra && !spec.overloads.length) expect(runtime.runner, name).toBe("access");
      } else {
        // Call-specific typing, syntax, and operations outside value checking.
        expect(["collection", "intrinsic", "syntax", "unchecked", "expansion", "schema"], name).toContain(checking);
        if (checking === "collection" || checking === "intrinsic") expect(spec.call, name).toBeTruthy();
      }
      if (kernel === "outside-core") expect(core, name).toBeUndefined();
      else expect(KERNEL_BUILTINS.get(name)?.source, name).toBe(kernel);
      if (runtime.evaluator !== "default") {
        expect(["constant", "macro", "intrinsic", "host", "hm-only", "effect-only"], name).toContain(runtime.evaluator);
      }
      const ordinary = builtinEmissions.has(name) || builtinArithmeticOperators.has(name);
      if (!ordinary && !spec.equality) {
        // Dedicated calls or a phase-specific reason for no Effect lowering.
        expect(["special", "constant", "access", "normalized", "effect-node", "combinator",
          "core-only", "expansion", "schema", "host", "hm-only"], name).toContain(runtime.runner);
      }
      const contract = builtinContracts.get(name);
      expect(!!contract, name).toBe(runtime.evaluator === "default" || !!core || ordinary);
      if (!contract) expect(["syntax", "intrinsic", "collection"], name).toContain(checking);
      else expect(contract.implementation, name).toBe(defaultBuiltins[name]);
    }
  });

  test("the projection is data; only the two binder strategies require custom target code", () => {
    expect(builtinEmissions.size).toBe(55);
    expect(builtinArithmeticOperators.size).toBe(6);
    expect(structuredClone(builtinEmissions)).toEqual(builtinEmissions);
    expect(structuredClone(builtinSpecs)).toEqual(builtinSpecs);
    const custom: string[] = [];
    let count = 0;
    for (const [name, overloads] of builtinEmissions) {
      const spec = builtinSpecs.get(name)!;
      expect(overloads.length).toBe(spec.overloads.length);
      for (const overload of overloads) {
        count++;
        expect(overload.params.length, name).toBe(spec.signature!.params.length);
        const { strategy } = overload;
        if (strategy.kind === "custom") custom.push(`${name}:${strategy.typescript}`);
        if (strategy.kind === "method") {
          expect([strategy.receiver, ...strategy.args].sort(), name).toEqual([...overload.params.keys()]);
        }
        for (const index of overload.contextualArgs ?? []) expect(overload.params[index]).toBeDefined();
      }
    }
    expect(count).toBe(63);
    expect(custom.sort()).toEqual(["get-or-else:lazy-default", "sum:sum", "sum:sum"]);
  });

  test("preserves first-class, direct, row and unchecked arity differences", () => {
    const plus = builtinSpecs.get("+")!;
    expect(plus.signature!.params).toHaveLength(2);
    expect(acceptsArity(plus.arity, 0)).toBe(true);
    const assoc = builtinSpecs.get("assoc")!;
    expect(assoc.arity).toBe(3);
    expect([2, 3, 4, 5].map(n => acceptsArity(assoc.collectionArity!, n))).toEqual([false, true, false, true]);
    const keyword = builtinSpecs.get("keyword")!;
    expect(acceptsArity(keyword.arity, 3)).toBe(true);
    expect(acceptsArity(keyword.uncheckedArity!, 3)).toBe(false);
  });

  test("all evaluator implementations agree with the declared unchecked arities", () => {
    // Include both sides of every bound and two key/value groups. Nil may
    // trigger a type error, but only after the function accepts the count.
    for (const [name, fn] of Object.entries(defaultBuiltins)) {
      const spec = builtinSpecs.get(name)!;
      for (let count = 0; count <= 5; count++) {
        const valid = acceptsArity(spec.uncheckedArity ?? spec.arity, count);
        const label = `${name} with ${count} arguments`;
        try {
          const result = Effect.runSync(Effect.result(withGensymScope(fn(Array(count).fill(null), () => Effect.succeed(null)))));
          if (!valid && spec.onArityMismatch === "return-false") {
            expect(result._tag === "Success" && result.success === false, label).toBe(true);
          } else {
            expect(result._tag === "Failure" && result.failure._tag === "ArityError", label).toBe(!valid);
          }
        } catch (error) {
          if (!valid || !(error instanceof TypeCheckError)) throw error;
        }
      }
    }
  });

  test("legacy raw lowering is still callable without storing functions in checked data", () => {
    const lowering = builtinContracts.get("mod")!.lowering;
    if (!lowering || typeof lowering === "string") throw new Error("Missing mod lowering");
    const plan = builtinEmissions.get("mod")![0]!;
    expect(structuredClone(emissionView(plan))).toEqual(plan);
    const { strategy, ...metadata } = plan;
    const { emit, ...publicMetadata } = { ...lowering[0]! };
    expect(publicMetadata).toEqual(metadata);
    expect(lowering[0]!.strategy).toEqual(strategy);
    expect(emit([{ code: "a", prec: 13 }, { code: "b * c", prec: 13 }], {
      use: () => {}, resultType: () => "number", fresh: name => name,
    })).toBe("a % (b * c)");
  });

  test("only the four existing unary predicates narrow variable arguments", () => {
    const span = { start: 0, end: 1 };
    const x = CVar(span, "x");
    const proofs = new Map<string, ReturnType<typeof detectTypeNarrowing>>();
    for (const name of builtinSpecs.keys()) {
      const fn = CVar(span, name);
      const proof = detectTypeNarrowing(CApp(span, fn, [x]));
      if (proof) proofs.set(name, proof);
      expect(detectTypeNarrowing(CApp(span, fn, [x, x]))).toBeUndefined();
      expect(detectTypeNarrowing(CApp(span, fn, [CApp(span, x, [])]))).toBeUndefined();
    }
    expect(Object.fromEntries(proofs)).toEqual({
      "is-nil": { varName: "x", narrowedType: tNil },
      "is-string": { varName: "x", narrowedType: tStr },
      "is-number": { varName: "x", narrowedType: tNum },
      "is-boolean": { varName: "x", narrowedType: tBool },
    });
  });
});
