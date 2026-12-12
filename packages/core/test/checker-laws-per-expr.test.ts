import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import { Engine, Type } from "../src/index.js";
import { SccDocumentCache } from "../src/type/scc-memo.js";

/** Normalize freshly allocated type-variable names (`a`, `b`, `t0`, ...) for alpha-comparison. */
function normalizeDisplay(display: string): string {
  const mapping = new Map<string, string>();
  let next = 0;
  return display.replace(/\b([a-z][0-9]*)\b/g, (token) => {
    let renamed = mapping.get(token);
    if (!renamed) {
      renamed = `v${next++}`;
      mapping.set(token, renamed);
    }
    return renamed;
  });
}

function runInferSource(source: string) {
  return Effect.runSync(Type.inferSource(source));
}

function runInferSourceAll(source: string) {
  return Effect.runSync(Type.inferSourceAll(source));
}

describe("checker law: single dependency-ordered top-level inference driver", () => {
  test("forward reference agrees across default, per-expression, inferSource, inferSourceAll, and debug", () => {
    const source = "(define f [x] (g x)) (define g [x] x) (f 1)";

    const defRes = Engine.typecheck({ source });
    const perExprRes = Engine.typecheck({ source, result: "per-expression" });
    const coreRes = Engine.typecheckCore({ source });
    const coreTypedRes = Engine.typecheckCoreTyped({ source });
    const single = runInferSource(source);
    const all = runInferSourceAll(source);

    expect(defRes.diagnostics).toEqual([]);
    expect(perExprRes.diagnostics).toEqual([]);
    expect(coreRes.diagnostics).toEqual([]);
    expect(coreTypedRes.diagnostics).toEqual([]);
    expect(single.diagnostics).toEqual([]);
    expect(all.diagnostics).toEqual([]);

    expect(defRes.display).toBe("Int");
    expect(perExprRes.display).toBe("Int");
    expect(coreRes.display).toBe("Int");
    expect(coreTypedRes.display).toBe("Int");
    expect(Type.showType(single.type)).toBe("Int");
    expect(all.types).toHaveLength(3);
    expect(perExprRes.expressionTypes).toHaveLength(3);

    // Per-expression types are keyed by source ordinal: [f, g, (f 1)]
    expect(normalizeDisplay(Type.showType(all.types[0]!))).toBe("v0 -> v0");
    expect(normalizeDisplay(Type.showType(all.types[1]!))).toBe("v0 -> v0");
    expect(Type.showType(all.types[2]!)).toBe("Int");
    expect(perExprRes.expressionTypes!.map((e) => normalizeDisplay(e.display))).toEqual([
      "v0 -> v0",
      "v0 -> v0",
      "Int",
    ]);
  });

  test("mutual recursion agrees across default, per-expression, inferSource, inferSourceAll, and debug", () => {
    const source = `
      (define even [n] (if (= n 0) true (odd (- n 1))))
      (define odd [n] (if (= n 0) false (even (- n 1))))
      (even 4)
    `;

    const defRes = Engine.typecheck({ source });
    const perExprRes = Engine.typecheck({ source, result: "per-expression" });
    const coreRes = Engine.typecheckCore({ source });
    const coreTypedRes = Engine.typecheckCoreTyped({ source });
    const single = runInferSource(source);
    const all = runInferSourceAll(source);

    expect(defRes.diagnostics).toEqual([]);
    expect(perExprRes.diagnostics).toEqual([]);
    expect(coreRes.diagnostics).toEqual([]);
    expect(coreTypedRes.diagnostics).toEqual([]);

    expect(defRes.display).toBe("Bool");
    expect(perExprRes.display).toBe("Bool");
    expect(coreRes.display).toBe("Bool");
    expect(coreTypedRes.display).toBe("Bool");
    expect(Type.showType(single.type)).toBe("Bool");

    expect(all.types).toHaveLength(3);
    expect(all.types.map((t) => normalizeDisplay(Type.showType(t)))).toEqual([
      "Int -{v0}-> Bool",
      "Int -{v0}-> Bool",
      "Bool",
    ]);
    expect(perExprRes.expressionTypes?.map((e) => normalizeDisplay(e.display))).toEqual([
      "Int -{v0}-> Bool",
      "Int -{v0}-> Bool",
      "Bool",
    ]);
  });

  test("let-polymorphism works with forward references and preserves source ordinal order", () => {
    const forwardPoly = `
      (define demo [] {:a (id 1) :b (id true)})
      (define id [x] x)
      (demo)
    `;
    const renamedForwardPoly = `
      (define demo [] {:a (id 1) :b (id true)})
      (define id [demo] demo)
      (demo)
    `;

    for (const source of [forwardPoly, renamedForwardPoly]) {
      const defRes = Engine.typecheck({ source });
      const perExprRes = Engine.typecheck({ source, result: "per-expression" });
      const coreRes = Engine.typecheckCore({ source });
      const all = runInferSourceAll(source);

      expect(defRes.diagnostics).toEqual([]);
      expect(perExprRes.diagnostics).toEqual([]);
      expect(coreRes.diagnostics).toEqual([]);

      expect(defRes.display).toBe("{:a Int :b Bool}");
      expect(perExprRes.display).toBe("{:a Int :b Bool}");
      expect(coreRes.display).toBe("{:a Int :b Bool}");

      // Ordinal 0 is demo, ordinal 1 is id, ordinal 2 is (demo)
      expect(all.types).toHaveLength(3);
      expect(Type.showType(all.types[0]!)).toBe("{:a Int :b Bool}");
      expect(normalizeDisplay(Type.showType(all.types[1]!))).toBe("v0 -> v0");
      expect(Type.showType(all.types[2]!)).toBe("{:a Int :b Bool}");
    }
  });

  test("declaration-order independence: reordering definitions preserves types per definition and final result", () => {
    const forward = `
      (define top [x] (mid x))
      (define mid [x] (leaf x))
      (define leaf [x] (+ x 1))
      (top 41)
    `;
    const backward = `
      (define leaf [x] (+ x 1))
      (define mid [x] (leaf x))
      (define top [x] (mid x))
      (top 41)
    `;

    const fwdAll = runInferSourceAll(forward);
    const bwdAll = runInferSourceAll(backward);
    const fwdDefault = runInferSource(forward);
    const bwdDefault = runInferSource(backward);

    expect(Type.showType(fwdDefault.type)).toBe("Int");
    expect(Type.showType(bwdDefault.type)).toBe("Int");

    // Both orders produce 4 expression types; definitions have matching types when matched by name
    expect(fwdAll.types).toHaveLength(4);
    expect(bwdAll.types).toHaveLength(4);
    expect(fwdAll.types.map((t) => normalizeDisplay(Type.showType(t)))).toEqual(
      bwdAll.types.map((t) => normalizeDisplay(Type.showType(t))),
    );

    // Also verify when a program ends with a definition (no trailing call)
    const defOnlyFwd = "(define f [x] (g x)) (define g [x] (+ x 1))";
    const defOnlyBwd = "(define g [x] (+ x 1)) (define f [x] (g x))";
    const fwdDefSingle = runInferSource(defOnlyFwd);
    const fwdDefAll = runInferSourceAll(defOnlyFwd);
    const bwdDefSingle = runInferSource(defOnlyBwd);
    const bwdDefAll = runInferSourceAll(defOnlyBwd);

    expect(normalizeDisplay(Type.showType(fwdDefSingle.type))).toBe(
      normalizeDisplay(Type.showType(fwdDefAll.types.at(-1)!)),
    );
    expect(normalizeDisplay(Type.showType(bwdDefSingle.type))).toBe(
      normalizeDisplay(Type.showType(bwdDefAll.types.at(-1)!)),
    );
  });

  test("parity across inferSource, inferSourceAll, and debug for empty input, holes, and errors", () => {
    // Empty input
    const emptySingle = runInferSource("");
    const emptyAll = runInferSourceAll("");
    const emptyDebug = Engine.typecheckCore({ source: "" });
    expect(Type.showType(emptySingle.type)).toBe("Unit");
    expect(emptyAll.types).toEqual([]);
    expect(emptyDebug.display).toBe("Unit");
    expect(emptyDebug.diagnostics).toEqual([]);

    // Typed hole with forward reference
    const holeSource = "(define f [x] (g x)) (define g [x] (+ x 1)) (+ 1 ?goal)";
    const holeDef = Engine.typecheck({ source: holeSource });
    const holePerExpr = Engine.typecheck({ source: holeSource, result: "per-expression" });
    const holeDebug = Engine.typecheckCore({ source: holeSource });

    expect(holeDef.display).toBe("Int");
    expect(holePerExpr.display).toBe("Int");
    expect(holeDebug.display).toBe("Int");
    expect(holePerExpr.expressionTypes).toHaveLength(3);
    expect(holeDef.diagnostics.some((d) => d.code === "typecheck/hole")).toBe(true);
    expect(holePerExpr.diagnostics.some((d) => d.code === "typecheck/hole")).toBe(true);
    expect(holeDebug.diagnostics.some((d) => d.code === "typecheck/hole")).toBe(true);

    // Type error parity
    const badSource = '(define f [x] (g x)) (define g [x] (+ x 1)) (f "nope")';
    const badDef = Engine.typecheck({ source: badSource });
    const badPerExpr = Engine.typecheck({ source: badSource, result: "per-expression" });
    const badDebug = Engine.typecheckCore({ source: badSource });

    expect(badDef.diagnostics.length).toBeGreaterThan(0);
    expect(badPerExpr.diagnostics.length).toBe(badDef.diagnostics.length);
    expect(badDebug.diagnostics.length).toBe(badDef.diagnostics.length);
    expect(badPerExpr.diagnostics[0]?.code).toBe(badDef.diagnostics[0]?.code);
    expect(badDebug.diagnostics[0]?.code).toBe(badDef.diagnostics[0]?.code);
  });

  test("SCC memoization replays identical per-expression types in source ordinal order", () => {
    const source = `
      (define f [x] (g x))
      (define g [x] x)
      (define pair [] {:a (f 1) :b (f true)})
      (pair)
    `;
    const cache = new SccDocumentCache();

    const infer = Type.inferSourceAll(source, { sccMemoSession: { cache, scopeKey: "test-scope" } });
    const cold = Effect.runSync(infer);
    const afterCold = cache.stats();
    expect(afterCold.lastRun.stores).toBeGreaterThan(0);

    const warm = Effect.runSync(infer);
    const afterWarm = cache.stats();
    expect(afterWarm.lastRun.hits).toBeGreaterThan(0);
    expect(afterWarm.lastRun.misses).toBe(0);

    Effect.runSync(Type.inferSourceAll(source, { sccMemoSession: { cache, scopeKey: "other" } }));
    expect(cache.stats().lastRun.hits).toBe(0);
    expect(cache.stats().lastRun.stores).toBeGreaterThan(0);

    expect(warm.types).toHaveLength(4);
    expect(cold.types).toHaveLength(4);
    expect(warm.types.map((t) => normalizeDisplay(Type.showType(t)))).toEqual(
      cold.types.map((t) => normalizeDisplay(Type.showType(t))),
    );
    expect(Type.showType(warm.types[2]!)).toBe("{:a Int :b Bool}");
    expect(Type.showType(warm.types[3]!)).toBe("{:a Int :b Bool}");
  });
});
