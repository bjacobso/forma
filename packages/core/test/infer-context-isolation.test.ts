import { Effect, Layer, Ref } from "effect";
import { describe, expect, test } from "vitest";
import { Engine, Reader, Session, Type } from "../src/index.js";
import type { DSLTypeProvider } from "../src/type/dsl-provider.js";
import { InferContext, makeInferContext } from "../src/type/context.js";
import { lowerProgram } from "../src/type/lower.js";
import { SccDocumentCache } from "../src/type/scc-memo.js";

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

function makeTestDslProvider(
  formName: string,
  resultType: Type.Type,
  options: {
    readonly onValidate?: () => void;
    readonly onTypeApplication?: () => Effect.Effect<Type.Type | undefined, Type.InferenceError, InferContext>;
  } = {},
): DSLTypeProvider {
  return {
    isKnownForm: (name) => name === formName,
    getSlots: () => [],
    extractTypedSlots: (_name, expr) => {
      if (expr._tag !== "List") return [];
      return expr.items.slice(1).map((item, i) => ({
        slotName: `arg${i}`,
        mode: "expr" as const,
        expr: item,
      }));
    },
    getTypeBindings: () => new Map(),
    getResultType: (name) => (name === formName ? resultType : undefined),
    ...(options.onValidate
      ? {
          validateForm: () => {
            options.onValidate!();
            return [];
          },
        }
      : {}),
    ...(options.onTypeApplication
      ? {
          typeApplication: () => options.onTypeApplication!(),
        }
      : {}),
  };
}

describe("InferContext request-local isolation", () => {
  test("nested DSL checks do not leak provider, rawExprs, or programTypeNames even when inner check fails", () => {
    const innerProvider = makeTestDslProvider("inner-form", Type.tStr);

    let nestedSuccessType: string | undefined;
    let nestedFailureCaught = false;

    const outerProvider = makeTestDslProvider("outer-form", Type.tInt, {
      onValidate: () => {
        // 1. Nested valid check with a completely different DSL provider and type defs
        const innerOk = Effect.runSync(
          Type.inferSource(
            `(__sum-type (InnerBox) (InnerVal Int)) (inner-form (InnerVal 42))`,
            { dslProvider: innerProvider },
          ),
        );
        nestedSuccessType = Type.showType(innerOk.type);

        // 2. Nested failing check with a different DSL provider
        const innerFail = Effect.runSync(
          Effect.result(
            Type.inferSource(
              `(__sum-type (BadInner) (GoodCtor Int) (BadCtor Int :returns WrongReturn)) (inner-form 1)`,
              { dslProvider: innerProvider },
            ),
          ),
        );
        nestedFailureCaught = innerFail._tag === "Failure";
      },
    });

    // Outer program has two outer-form calls so the second call runs AFTER
    // the nested checks triggered during the first call's validation.
    const outerSource = `
      (__sum-type (OuterTag) (OuterA Int) (OuterB String))
      (define first [] (outer-form (OuterA 1)))
      (define second [] (outer-form (OuterB "ok")))
      (+ (first) (second))
    `;

    const result = Effect.runSync(Type.inferSource(outerSource, { dslProvider: outerProvider }));
    expect(nestedSuccessType).toBe("String");
    expect(nestedFailureCaught).toBe(true);
    expect(Type.showType(result.type)).toBe("Int");
    expect(result.diagnostics).toEqual([]);

    // Neither InnerVal nor GoodCtor leaked into subsequent checks
    const afterCheck = Engine.typecheck({ source: "(InnerVal 1)" });
    expect(afterCheck.diagnostics.length).toBeGreaterThan(0);
    expect(afterCheck.diagnostics[0]?.code).toBe("typecheck/unbound-symbol");
  });

  test("failed type, class, and service declarations leave zero residue for subsequent valid checks", () => {
    // 1. Failed GADT declaration after a valid first constructor
    const failedGadt = Effect.runSync(
      Effect.result(
        Type.inferSource(`
          (__sum-type (Expr a)
            (LitInt Int :returns (Expr Int))
            (Broken Bool :returns WrongType))
          (LitInt 1)
        `),
      ),
    );
    expect(failedGadt._tag).toBe("Failure");
    if (failedGadt._tag === "Failure") {
      expect(failedGadt.failure.message).toMatch(/GADT constructor Broken/);
    }

    // LitInt must NOT be visible in a subsequent check
    const afterGadt = Engine.typecheck({ source: "(LitInt 1)" });
    expect(afterGadt.diagnostics.length).toBeGreaterThan(0);
    expect(afterGadt.diagnostics[0]?.code).toBe("typecheck/unbound-symbol");

    // 2. Failed class declaration followed by valid check
    const failedClass = Effect.runSync(
      Effect.result(
        Type.inferSource(`
          (defclass BrokenClass [a]
            (good-method (-> a Int))
            (bad-method (-> a NonExistentType)))
          1
        `),
      ),
    );
    expect(failedClass._tag).toBe("Failure");

    const afterClass = Engine.typecheck({ source: "(good-method 1)" });
    expect(afterClass.diagnostics.length).toBeGreaterThan(0);
    expect(afterClass.diagnostics[0]?.code).toBe("typecheck/unbound-symbol");

    // 3. Failed service declaration followed by valid check
    const failedService = Effect.runSync(
      Effect.result(
        Type.inferSource(`
          (service BrokenSvc
            (ok-op (-> Int Int))
            (bad-op (-> Int DoesNotExist)))
          1
        `),
      ),
    );
    expect(failedService._tag).toBe("Failure");

    const afterService = Engine.typecheck({ source: "(BrokenSvc.ok-op 1)" });
    expect(afterService.diagnostics.length).toBeGreaterThan(0);

    // 4. Failed check inside a reused InferContext restores dslProvider, rawExprs, programTypeNames, scopeNames
    const ctx = Effect.runSync(makeInferContext());
    const provider = makeTestDslProvider("scoped-form", Type.tInt);
    const badRaw = Effect.runSync(Reader.parseManyToSExpr(`(__sum-type (TempT) (TempC Int)) (+ 1 "bad")`));
    const badCore = lowerProgram(badRaw, provider);

    const failOutcome = Effect.runSync(
      Effect.result(
        Effect.provide(
          Type.inferProgram(badCore, undefined, provider, badRaw),
          Layer.succeed(InferContext, ctx),
        ),
      ),
    );
    expect(failOutcome._tag).toBe("Failure");
    expect(Effect.runSync(Ref.get(ctx.dslProvider))).toBeUndefined();
    expect(Effect.runSync(Ref.get(ctx.rawExprs))).toBeUndefined();
    expect(Effect.runSync(Ref.get(ctx.programTypeNames))).toBeUndefined();
    expect(Effect.runSync(Ref.get(ctx.scopeNames)).size).toBe(0);

    // 5. Failed lowerProgram (e.g. duplicate signature error) restores lowering provider state
    const badLowerRaw = Effect.runSync(Reader.parseManyToSExpr(`(: f Int) (: f String) (define f 1)`));
    expect(() => lowerProgram(badLowerRaw, provider, { effectMode: true })).toThrow();

    // Subsequent valid check without provider succeeds cleanly
    const validRes = Engine.typecheck({ source: "(+ 1 2)" });
    expect(validRes.diagnostics).toEqual([]);
    expect(validRes.display).toBe("Int");
  });

  test("interleaved sessions with different preludes and declarations remain completely isolated", () => {
    const sessionA = Session.openSession({ id: "session-a" });
    const sessionB = Session.openSession({ id: "session-b" });

    // Load different declarations into Session A and Session B
    const defA = Engine.checkReplSubmission(
      sessionA,
      "a-1",
      `(__sum-type (Color) (Red) (Blue)) (define tag [x] (+ x 1))`,
      {},
    );
    expect(defA.diagnostics).toEqual([]);
    sessionA.scope = { ...sessionA.scope, typeEnv: defA.typeEnv, inferenceState: defA.inferenceState };

    const defB = Engine.checkReplSubmission(
      sessionB,
      "b-1",
      `(__sum-type (Color) (Green) (Yellow)) (define tag [x] (if (= x "hi") "hi!" "yo!"))`,
      {},
    );
    expect(defB.diagnostics).toEqual([]);
    sessionB.scope = { ...sessionB.scope, typeEnv: defB.typeEnv, inferenceState: defB.inferenceState };

    // Interleave valid and failing checks across both sessions
    const aUse1 = Engine.typecheck({ source: "{:c (Red) :v (tag 41)}", session: sessionA });
    expect(aUse1.diagnostics).toEqual([]);
    expect(aUse1.display).toBe("{:c Color :v Int}");

    const bUse1 = Engine.typecheck({ source: '{:c (Green) :v (tag "hi")}', session: sessionB });
    expect(bUse1.diagnostics).toEqual([]);
    expect(bUse1.display).toBe("{:c Color :v String}");

    // Cross-session constructors must fail in the other session
    const aWrongCtor = Engine.typecheck({ source: "(Green)", session: sessionA });
    expect(aWrongCtor.diagnostics.length).toBeGreaterThan(0);
    expect(aWrongCtor.diagnostics[0]?.code).toBe("typecheck/unbound-symbol");

    const bWrongType = Engine.typecheck({ source: "(tag 123)", session: sessionB });
    expect(bWrongType.diagnostics.length).toBeGreaterThan(0);

    // After errors in both sessions, valid checks still succeed with each session's own types
    const aUse2 = Engine.typecheck({ source: "{:c (Blue) :v (tag 9)}", session: sessionA });
    expect(aUse2.diagnostics).toEqual([]);
    expect(aUse2.display).toBe("{:c Color :v Int}");

    const bUse2 = Engine.typecheck({ source: '{:c (Yellow) :v (tag "yo")}', session: sessionB });
    expect(bUse2.diagnostics).toEqual([]);
    expect(bUse2.display).toBe("{:c Color :v String}");
  });

  test("cold vs warm check parity using request-local InferContext sccMemoSession", () => {
    const source = `
      (define f [x] (g x))
      (define g [x] x)
      (define pair [] {:a (f 1) :b (f true)})
      (pair)
    `;
    const raw = Effect.runSync(Reader.parseManyToSExpr(source));
    const core = lowerProgram(raw);
    const cache = new SccDocumentCache();

    // Cold run with request-local sccMemoSession
    cache.beginRun("scope-parity");
    const coldCtx = Effect.runSync(
      makeInferContext({
        sourceId: "parity.forma",
        sourceText: source,
        sccMemoSession: { cache, scopeKey: "scope-parity" },
      }),
    );
    const coldTypes = Effect.runSync(
      Effect.provide(
        Type.inferProgramAll(core, undefined, undefined, raw),
        Layer.succeed(InferContext, coldCtx),
      ),
    );
    const coldStats = cache.stats();
    expect(coldStats.lastRun.stores).toBeGreaterThan(0);
    expect(coldStats.lastRun.hits).toBe(0);

    // Warm run with a fresh InferContext sharing the same cache
    cache.beginRun("scope-parity");
    const warmCtx = Effect.runSync(
      makeInferContext({
        sourceId: "parity.forma",
        sourceText: source,
        sccMemoSession: { cache, scopeKey: "scope-parity" },
      }),
    );
    const warmTypes = Effect.runSync(
      Effect.provide(
        Type.inferProgramAll(core, undefined, undefined, raw),
        Layer.succeed(InferContext, warmCtx),
      ),
    );
    const warmStats = cache.stats();
    expect(warmStats.lastRun.hits).toBeGreaterThan(0);
    expect(warmStats.lastRun.misses).toBe(0);

    // Cold and warm results match identically up to alpha-renaming
    expect(warmTypes.map((t) => normalizeDisplay(Type.showType(t)))).toEqual(
      coldTypes.map((t) => normalizeDisplay(Type.showType(t))),
    );
    expect(Type.showType(coldTypes.at(-1)!)).toBe("{:a Int :b Bool}");
    expect(Type.showType(warmTypes.at(-1)!)).toBe("{:a Int :b Bool}");

    // Separate InferContext without sccMemoSession does not touch the cache
    const isolatedCtx = Effect.runSync(makeInferContext({ sourceId: "isolated.forma", sourceText: source }));
    const isolatedTypes = Effect.runSync(
      Effect.provide(
        Type.inferProgramAll(core, undefined, undefined, raw),
        Layer.succeed(InferContext, isolatedCtx),
      ),
    );
    expect(isolatedTypes.map((t) => normalizeDisplay(Type.showType(t)))).toEqual(
      coldTypes.map((t) => normalizeDisplay(Type.showType(t))),
    );
    expect(cache.stats().hits).toBe(warmStats.hits);
    expect(cache.stats().stores).toBe(warmStats.stores);
  });
});
