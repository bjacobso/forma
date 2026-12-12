import { describe, expect, test } from "vitest";
import { parse } from "../src/reader/parser.js";
import { toSExprMany } from "../src/reader/to-sexpr.js";
import { checkEffectForms, checkEffectProgram } from "../src/type/effect-check.js";
import { projectCheckedMechanics, projectDetachedMechanics } from "../src/mechanics/checked.js";
import { attachRefinement } from "../src/type/data-relation.js";
import { buildOperationalEffect, effectSetOf, emptyEffectSet } from "../src/type/effect-sets.js";
import { buildLayer } from "../src/type/infer-effect.js";
import {
  fnType,
  REmpty,
  RExtend,
  RVar,
  TApp,
  TCon,
  TFun,
  TMatch,
  TRow,
  TVar,
  TVariadic,
  TVariant,
  tBool,
  tFloat,
  tInt,
  tList,
  tNil,
  tStr,
  tNever as hmNever,
  tUnknown as hmUnknown,
  type Type,
} from "../src/type/types.js";
import {
  hmLayerToLayerType,
  hmProvenanceToMechanics,
  hmTypeToMType,
  lookupSpanMType,
  lookupSpanType,
  preserveNamedAliases,
} from "../src/mechanics/hm-projection.js";
import { elaborateEffectProgram, generateEffectProgram, showMechanicsType } from "../src/Mechanics.js";
import { effectOf, prim, setOf, type MType, type TypeEnvironment } from "../src/mechanics/types.js";

function emptyEnv(overrides: Partial<TypeEnvironment> = {}): TypeEnvironment {
  return {
    schemas: new Map(),
    errors: new Set(),
    classes: new Map(),
    ...overrides,
  };
}

function spanOfSubstring(source: string, needle: string, sourceId = "program.lisp") {
  const start = source.indexOf(needle);
  if (start === -1) throw new Error(`Needle not found in source: ${needle}`);
  return { sourceId, start, end: start + needle.length };
}

test("source errors survive projection even when no declarations were emitted", () => {
  const hm = checkEffectProgram('(: value (Effect Int)) (define value (succeed "bad"))', {
    sourceId: "bad.lisp",
  });
  expect(hm.ok).toBe(false);
  const checked = projectCheckedMechanics([], hm, "bad.lisp");
  expect(checked.ok).toBe(false);
  expect(checked.diagnostics).toContainEqual(expect.objectContaining({
    code: "typecheck/type-mismatch",
    span: expect.objectContaining({ sourceId: "bad.lisp" }),
  }));
  expect(projectDetachedMechanics([])).not.toHaveProperty("ok");
});

describe("hmTypeToMType", () => {
  test("converts primitives, Never, Unknown, and refinements", () => {
    const env = emptyEnv();
    expect(hmTypeToMType(tStr, env)).toEqual({ kind: "prim", name: "String" });
    expect(hmTypeToMType(tInt, env)).toEqual({ kind: "prim", name: "Int" });
    expect(hmTypeToMType(tFloat, env)).toEqual({ kind: "prim", name: "Float" });
    expect(hmTypeToMType(tBool, env)).toEqual({ kind: "prim", name: "Bool" });
    expect(hmTypeToMType(tNil, env)).toEqual({ kind: "prim", name: "Unit" });
    expect(hmTypeToMType(TCon("Null"), env)).toEqual({ kind: "prim", name: "Null" });
    expect(hmTypeToMType(TCon("Json"), env)).toEqual({ kind: "prim", name: "Json" });
    expect(hmTypeToMType(TCon("Bytes"), env)).toEqual({ kind: "prim", name: "Bytes" });
    expect(hmTypeToMType(TCon("DateTime"), env)).toEqual({ kind: "prim", name: "DateTime" });
    expect(hmTypeToMType(TCon("Duration"), env)).toEqual({ kind: "prim", name: "Duration" });
    expect(hmTypeToMType(TCon("Schedule"), env)).toEqual({ kind: "prim", name: "Schedule" });
    expect(hmTypeToMType(hmNever, env)).toEqual({ kind: "never" });
    expect(hmTypeToMType(hmUnknown, env)).toEqual({ kind: "unknown" });

    const refinedInt = attachRefinement(TCon("Int"), { min: 0, max: 100 });
    expect(hmTypeToMType(refinedInt, env)).toEqual({
      kind: "prim",
      name: "Int",
      refine: { min: 0, max: 100 },
    });

    const refinedStr = attachRefinement(TCon("String"), { minLength: 1, pattern: "^[a-z]+$" });
    expect(hmTypeToMType(refinedStr, env)).toEqual({
      kind: "prim",
      name: "String",
      refine: { minLength: 1, pattern: "^[a-z]+$" },
    });
  });

  test("converts literals (string, keyword, bool, int, float)", () => {
    const env = emptyEnv();
    expect(hmTypeToMType(TCon('"pro"'), env)).toEqual({ kind: "literal", value: "pro" });
    expect(hmTypeToMType(TCon(":pending"), env)).toEqual({ kind: "literal", value: "pending" });
    expect(hmTypeToMType(TCon("true"), env)).toEqual({ kind: "literal", value: true });
    expect(hmTypeToMType(TCon("42"), env)).toEqual({ kind: "literal", numericKind: "int", value: 42 });
    expect(hmTypeToMType(TCon("3.5"), env)).toEqual({ kind: "literal", numericKind: "float", value: 3.5 });
  });

  test("converts collections, Option, Result, Ref, Map, Tuple, Brand", () => {
    const env = emptyEnv();
    expect(hmTypeToMType(TApp(tList, [tInt]), env)).toEqual({
      kind: "array",
      item: { kind: "prim", name: "Int" },
    });
    expect(hmTypeToMType(TApp(TCon("Set"), [tStr]), env)).toEqual({
      kind: "array",
      item: { kind: "prim", name: "String" },
    });
    expect(hmTypeToMType(TApp(TCon("Option"), [tStr]), env)).toEqual({
      kind: "option",
      item: { kind: "prim", name: "String" },
    });
    expect(hmTypeToMType(TApp(TCon("Result"), [tInt, tStr]), env)).toEqual({
      kind: "result",
      success: { kind: "prim", name: "Int" },
      failure: { kind: "prim", name: "String" },
    });
    expect(hmTypeToMType(TApp(TCon("Ref"), [tInt]), env)).toEqual({
      kind: "ref",
      item: { kind: "prim", name: "Int" },
    });
    expect(hmTypeToMType(TApp(TCon("Map"), [tStr, tInt]), env)).toEqual({
      kind: "map",
      key: { kind: "prim", name: "String" },
      value: { kind: "prim", name: "Int" },
    });
    expect(hmTypeToMType(TApp(TCon("Tuple"), [tStr, tInt, tBool]), env)).toEqual({
      kind: "tuple",
      items: [
        { kind: "prim", name: "String" },
        { kind: "prim", name: "Int" },
        { kind: "prim", name: "Bool" },
      ],
    });
    expect(hmTypeToMType(TApp(TCon("Brand"), [TCon("UserId"), tStr]), env)).toEqual({
      kind: "brand",
      name: "UserId",
      base: { kind: "prim", name: "String" },
    });
  });

  test("converts records (TRow), unions, intersections, and variants (TVariant)", () => {
    const env = emptyEnv();
    const row = TRow(
      RExtend(
        ":name",
        tStr,
        RExtend(
          ":age",
          TApp(TCon("Optional"), [tInt]),
          RExtend("\0str:meta", tBool, REmpty),
        ),
      ),
    );
    expect(hmTypeToMType(row, env)).toEqual({
      kind: "struct",
      fields: [
        { name: "name", type: { kind: "prim", name: "String" }, optional: false },
        { name: "age", type: { kind: "prim", name: "Int" }, optional: true },
        { name: "meta", type: { kind: "prim", name: "Bool" }, optional: false },
      ],
    });

    const unionType = TApp(TCon("Union"), [TCon(":ok"), TCon(":err")]);
    expect(hmTypeToMType(unionType, env)).toEqual({
      kind: "union",
      members: [
        { kind: "literal", value: "ok" },
        { kind: "literal", value: "err" },
      ],
    });

    const interType = TApp(TCon("Intersect"), [
      TRow(RExtend(":a", tInt, REmpty)),
      TRow(RExtend(":b", tStr, REmpty)),
    ]);
    expect(hmTypeToMType(interType, env)).toEqual({
      kind: "intersect",
      members: [
        { kind: "struct", fields: [{ name: "a", type: { kind: "prim", name: "Int" }, optional: false }] },
        { kind: "struct", fields: [{ name: "b", type: { kind: "prim", name: "String" }, optional: false }] },
      ],
    });

    const variant = TVariant(
      RExtend(
        "NotFound",
        TRow(RExtend(":id", tStr, REmpty)),
        RExtend("Ok", tNil, RExtend("Code", tInt, REmpty)),
      ),
    );
    expect(hmTypeToMType(variant, env)).toEqual({
      kind: "union",
      members: [
        {
          kind: "struct",
          fields: [
            { name: "_tag", optional: false, type: { kind: "literal", value: "NotFound" } },
            { name: "id", optional: false, type: { kind: "prim", name: "String" } },
          ],
        },
        {
          kind: "struct",
          fields: [{ name: "_tag", optional: false, type: { kind: "literal", value: "Ok" } }],
        },
        {
          kind: "struct",
          fields: [
            { name: "_tag", optional: false, type: { kind: "literal", value: "Code" } },
            { name: "value", optional: false, type: { kind: "prim", name: "Int" } },
          ],
        },
      ],
    });

    expect(hmTypeToMType(TVariant(RVar("r0")), env)).toEqual({ kind: "unknown" });
    expect(hmTypeToMType(TVariant(REmpty), env)).toEqual({ kind: "never" });
  });

  test("converts functions (nullary, multi-arg, higher-order, variadic)", () => {
    const env = emptyEnv();
    expect(hmTypeToMType(fnType([], tInt), env)).toEqual({
      kind: "function",
      params: [],
      result: { kind: "prim", name: "Int" },
    });
    expect(hmTypeToMType(fnType([tInt, tStr], tBool), env)).toEqual({
      kind: "function",
      params: [
        { kind: "prim", name: "Int" },
        { kind: "prim", name: "String" },
      ],
      result: { kind: "prim", name: "Bool" },
    });
    // Higher-order: (Int -> (String -> Bool)) with outer arity 1
    expect(hmTypeToMType(fnType([tInt], fnType([tStr], tBool)), env)).toEqual({
      kind: "function",
      params: [{ kind: "prim", name: "Int" }],
      result: {
        kind: "function",
        params: [{ kind: "prim", name: "String" }],
        result: { kind: "prim", name: "Bool" },
      },
    });
    // Raw unannotated TFun chain
    expect(hmTypeToMType(TFun(tInt, TFun(tStr, tBool)), env)).toEqual({
      kind: "function",
      params: [
        { kind: "prim", name: "Int" },
        { kind: "prim", name: "String" },
      ],
      result: { kind: "prim", name: "Bool" },
    });
    expect(hmTypeToMType(TVariadic(tInt, tInt), env)).toEqual({
      kind: "function",
      params: [{ kind: "prim", name: "Int" }],
      result: { kind: "prim", name: "Int" },
    });
  });

  test("converts Effect, Stream, Fiber, and Layer with provenance and set variables", () => {
    const env = emptyEnv();
    const errSpan = { sourceId: "app.lisp", start: 10, end: 20 };
    const reqSpan = { sourceId: "app.lisp", start: 30, end: 45 };
    const eff = buildOperationalEffect(
      tStr,
      effectSetOf(["Declined", "e"], errSpan),
      effectSetOf(["Stripe.charge", "r"], reqSpan),
    );
    const mEff = hmTypeToMType(eff, env);
    expect(mEff.kind).toBe("effect");
    if (mEff.kind === "effect") {
      expect(mEff.success).toEqual({ kind: "prim", name: "String" });
      expect([...mEff.errors.keys()]).toEqual(["Declined", "$e"]);
      expect(mEff.errors.get("Declined")).toEqual({
        sourceId: "app.lisp",
        startOffset: 10,
        endOffset: 20,
      });
      expect([...mEff.requirements.keys()]).toEqual(["Stripe.charge", "$r"]);
      expect(mEff.requirements.get("Stripe.charge")).toEqual({
        sourceId: "app.lisp",
        startOffset: 30,
        endOffset: 45,
      });
    }

    const stream = TApp(TCon("Stream"), [
      tInt,
      TApp(TCon("ErrorSet"), [TCon("Timeout")]),
      TApp(TCon("RequirementSet"), [TCon("Clock")]),
    ]);
    const mStream = hmTypeToMType(stream, env);
    expect(mStream.kind).toBe("stream");
    if (mStream.kind === "stream") {
      expect(mStream.item).toEqual({ kind: "prim", name: "Int" });
      expect([...mStream.errors.keys()]).toEqual(["Timeout"]);
      expect([...mStream.requirements.keys()]).toEqual(["Clock"]);
    }

    const fiber = TApp(TCon("Fiber"), [tBool, TApp(TCon("ErrorSet"), [TCon("Declined")])]);
    const mFiber = hmTypeToMType(fiber, env);
    expect(mFiber.kind).toBe("fiber");
    if (mFiber.kind === "fiber") {
      expect(mFiber.success).toEqual({ kind: "prim", name: "Bool" });
      expect([...mFiber.errors.keys()]).toEqual(["Declined"]);
    }

    const layerType = buildLayer(
      effectSetOf(["Stripe"]),
      effectSetOf(["ConfigError"]),
      effectSetOf(["Http"]),
    );
    const mLayer = hmTypeToMType(layerType, env);
    expect(mLayer.kind).toBe("layer");
    if (mLayer.kind === "layer") {
      expect(mLayer.layer.provides).toEqual(["Stripe"]);
      expect([...mLayer.layer.errors.keys()]).toEqual(["ConfigError"]);
      expect([...mLayer.layer.requirements.keys()]).toEqual(["Http"]);
    }
    const directLayer = hmLayerToLayerType(layerType, env);
    expect(directLayer?.provides).toEqual(["Stripe"]);
    expect(hmLayerToLayerType(tInt, env)).toBeUndefined();
  });

  test("converts named types, errors, classes, schemas, type vars, skolems, and TMatch", () => {
    const env = emptyEnv({
      errors: new Set(["Declined"]),
      classes: new Map([["Account", []]]),
      schemas: new Map([["User", { kind: "struct", fields: [] }]]),
    });

    expect(hmTypeToMType(TCon("Declined"), env)).toEqual({ kind: "error", name: "Declined" });
    expect(hmTypeToMType(TCon("Account"), env)).toEqual({ kind: "class", name: "Account" });
    expect(hmTypeToMType(TCon("User"), env)).toEqual({ kind: "named", name: "User" });
    expect(hmTypeToMType(TApp(TCon("Schema"), [TCon("User")]), env)).toEqual({
      kind: "named",
      name: "Schema",
      args: [{ kind: "named", name: "User" }],
    });

    // Repeated TVar keeps consistent id across a single hmTypeToMType call
    const polyId = fnType([TVar("a")], TVar("a"));
    const mPolyId = hmTypeToMType(polyId, env);
    expect(mPolyId.kind).toBe("function");
    if (mPolyId.kind === "function") {
      expect(mPolyId.params[0]).toEqual(mPolyId.result);
      expect(mPolyId.result.kind).toBe("var");
    }

    // Skolem maps to a var
    const skolem: Type = TCon("\0skolem:0:a");
    expect(hmTypeToMType(skolem, env).kind).toBe("var");

    // TMatch
    const matchType = TMatch("k", [
      { pattern: ":a", type: tInt },
      { pattern: "_", type: tStr },
    ]);
    expect(hmTypeToMType(matchType, env)).toEqual({
      kind: "match",
      param: "k",
      arms: [
        { pattern: "a", type: { kind: "prim", name: "Int" } },
        { pattern: "_", wildcard: true, type: { kind: "prim", name: "String" } },
      ],
    });
  });

  test("hmProvenanceToMechanics converts spans to IR JSON span shape", () => {
    expect(hmProvenanceToMechanics(emptyEffectSet).size).toBe(0);
    const prov = hmProvenanceToMechanics(effectSetOf(["Declined"], { start: 5, end: 12 }), "test.lisp");
    expect(prov.get("Declined")).toEqual({
      sourceId: "test.lisp",
      startOffset: 5,
      endOffset: 12,
    });
  });
});

describe("CheckedEffectProgram.spanTypes and lookupSpanMType", () => {
  test("populates spanTypes for operations, functions, constants, let, lambdas, records, match arms, and effect combinators", () => {
    const source = `
(error Declined {:reason String})
(service Stripe (: charge (-> Int (Effect String [Declined] []))))

(define tax-rate 0.08)

(: double (-> Int Int))
(define double [n]
  (let [inc (fn [x] (+ x 1))]
    (+ (inc n) n)))

(: describe-flag (-> Bool String))
(define describe-flag [flag]
  (match flag
    true "yes"
    false "no"))

(: make-summary (-> Int {:amount Int :label String}))
(define make-summary [n]
  {:amount n :label "usd"})

(: checkout (-> Int (Effect String [Declined] [Stripe.charge])))
(define checkout [amount]
  (do! [receipt (Stripe.charge amount)
        total (succeed (+ amount 1))]
    receipt))

(: safe-checkout (-> Int (Effect String [] [Stripe.charge])))
(define safe-checkout [amount]
  (catch (checkout amount)
    (Declined e) (succeed "fallback")))

(layer StripeLive :provides Stripe
  (define charge [n] (succeed "ok")))
`;
    const hm = checkEffectProgram(source, { sourceId: "shop.lisp" });
    expect(hm.ok).toBe(true);
    expect(hm.spanTypes.size).toBeGreaterThan(0);

    const env = emptyEnv({ errors: hm.errors });

    // Constant literal
    const rateSpan = spanOfSubstring(source, "0.08", "shop.lisp");
    expect(lookupSpanMType(hm, rateSpan, env)).toEqual({ kind: "prim", name: "Float" });

    // Also works with diagnostic Span shape (startOffset / endOffset) and without sourceId (fallback)
    expect(
      lookupSpanMType(
        hm,
        { sourceId: "shop.lisp", startOffset: rateSpan.start, endOffset: rateSpan.end },
        env,
      ),
    ).toEqual({ kind: "prim", name: "Float" });
    expect(lookupSpanMType(hm, { start: rateSpan.start, end: rateSpan.end }, env)).toEqual({
      kind: "prim",
      name: "Float",
    });

    // Let expression and polymorphic let-bound lambda (generalized to a -> a)
    const lamSpan = spanOfSubstring(source, "(fn [x] (+ x 1))", "shop.lisp");
    const lamType = lookupSpanMType(hm, lamSpan, env);
    expect(lamType?.kind).toBe("function");
    if (lamType?.kind === "function") {
      expect(lamType.params).toHaveLength(1);
      expect(lamType.params[0]?.kind).toBe("var");
      expect(lamType.result).toEqual(lamType.params[0]);
    }

    const letSpan = spanOfSubstring(source, "(let [inc (fn [x] (+ x 1))]\n    (+ (inc n) n))", "shop.lisp");
    expect(lookupSpanMType(hm, letSpan, env)).toEqual({ kind: "prim", name: "Int" });

    // Match expression and arm body
    const matchSpan = spanOfSubstring(source, '(match flag\n    true "yes"\n    false "no")', "shop.lisp");
    expect(lookupSpanMType(hm, matchSpan, env)).toEqual({ kind: "prim", name: "String" });
    const armSpan = spanOfSubstring(source, '"yes"', "shop.lisp");
    expect(lookupSpanMType(hm, armSpan, env)).toEqual({ kind: "prim", name: "String" });

    // Record literal
    const recSpan = spanOfSubstring(source, '{:amount n :label "usd"}', "shop.lisp");
    expect(lookupSpanMType(hm, recSpan, env)).toEqual({
      kind: "struct",
      fields: [
        { name: "amount", type: { kind: "prim", name: "Int" }, optional: false },
        { name: "label", type: { kind: "prim", name: "String" }, optional: false },
      ],
    });

    // Operation body (do!) and service call inside it
    const callSpan = spanOfSubstring(source, "(Stripe.charge amount)", "shop.lisp");
    const callType = lookupSpanMType(hm, callSpan, env);
    expect(callType?.kind).toBe("effect");
    if (callType?.kind === "effect") {
      expect(callType.success).toEqual({ kind: "prim", name: "String" });
      expect([...callType.errors.keys()]).toEqual(["Declined"]);
      expect([...callType.requirements.keys()]).toEqual(["Stripe.charge"]);
    }

    // Effect combinator (catch removes Declined error)
    const catchSpan = spanOfSubstring(
      source,
      '(catch (checkout amount)\n    (Declined e) (succeed "fallback"))',
      "shop.lisp",
    );
    const catchType = lookupSpanMType(hm, catchSpan, env);
    expect(catchType?.kind).toBe("effect");
    if (catchType?.kind === "effect") {
      expect(catchType.success).toEqual({ kind: "prim", name: "String" });
      expect(catchType.errors.size).toBe(0);
      expect([...catchType.requirements.keys()]).toEqual(["Stripe.charge"]);
    }

    // Layer declaration
    const layerSpan = spanOfSubstring(
      source,
      '(layer StripeLive :provides Stripe\n  (define charge [n] (succeed "ok")))',
      "shop.lisp",
    );
    const layerMType = lookupSpanMType(hm, layerSpan, env);
    expect(layerMType?.kind).toBe("layer");
    if (layerMType?.kind === "layer") {
      expect(layerMType.layer.provides).toEqual(["Stripe"]);
    }
  });

  test("populates spanTypes for structural variants and variant match", () => {
    const source = `
(: status-text (-> (Variant Ok (Fail String)) String))
(define status-text [s]
  (match s
    Ok "ok"
    (Fail msg) msg))
`;
    const hm = checkEffectProgram(source, { sourceId: "variant.lisp" });
    expect(hm.ok).toBe(true);
    const env = emptyEnv();

    const matchSpan = spanOfSubstring(source, '(match s\n    Ok "ok"\n    (Fail msg) msg)', "variant.lisp");
    expect(lookupSpanMType(hm, matchSpan, env)).toEqual({ kind: "prim", name: "String" });

    const binding = hm.bindings.get("status-text");
    expect(binding).toBeDefined();
    const fnMType = hmTypeToMType(binding!.type, env);
    expect(fnMType.kind).toBe("function");
    if (fnMType.kind === "function") {
      expect(fnMType.params[0]?.kind).toBe("union");
      expect(fnMType.result).toEqual({ kind: "prim", name: "String" });
    }
  });

  test("a qualified lookup never borrows a unique span from another file", () => {
    const srcA = "(define a 42)";
    const srcB = '(define b "hi")';
    const formsA = toSExprMany(parse(srcA).redTree, "a.lisp");
    const formsB = toSExprMany(parse(srcB).redTree, "b.lisp");

    const hm = checkEffectForms([...formsA, ...formsB], undefined);
    expect(hm.ok).toBe(true);

    const span = { start: 10, end: 12 };
    expect(lookupSpanMType(hm, span, emptyEnv())).toEqual({ kind: "prim", name: "Int" });
    expect(lookupSpanType(hm, { ...span, sourceId: "b.lisp" })).toBeUndefined();
    expect(lookupSpanMType(hm, { sourceId: "b.lisp", startOffset: 10, endOffset: 12 }, emptyEnv())).toBeUndefined();
    expect(lookupSpanType(hm, { ...span, sourceId: "missing.lisp" })).toBeUndefined();
  });

  test("omits ambiguous bare fallback keys when two sourceIds share the same offset range", () => {
    const src2 = '(define y "a")';
    const f2 = toSExprMany(parse(src2).redTree, "two.lisp");
    // Both literals occupy offsets 10..13.
    const src1Same = "(define x 100)";
    const f1Same = toSExprMany(parse(src1Same).redTree, "one.lisp");
    const hm2 = checkEffectForms([...f1Same, ...f2], undefined);
    expect(hm2.ok).toBe(true);

    const env = emptyEnv();
    // Exact sourceId-qualified lookups succeed for both files
    expect(lookupSpanMType(hm2, { sourceId: "one.lisp", start: 10, end: 13 }, env)).toEqual({
      kind: "prim",
      name: "Int",
    });
    expect(lookupSpanMType(hm2, { sourceId: "two.lisp", start: 10, end: 13 }, env)).toEqual({
      kind: "prim",
      name: "String",
    });
    // Ambiguous bare lookup without sourceId returns undefined
    expect(lookupSpanType(hm2, { start: 10, end: 13 })).toBeUndefined();
    expect(lookupSpanMType(hm2, undefined, env)).toBeUndefined();
  });
});

describe("preserveNamedAliases", () => {
  const userStruct: MType = {
    kind: "struct",
    fields: [
      { name: "id", type: prim("String"), optional: false },
      { name: "name", type: prim("String"), optional: false },
    ],
  };
  const statusUnion: MType = {
    kind: "union",
    members: [
      { kind: "literal", value: "pending" },
      { kind: "literal", value: "paid" },
      { kind: "literal", value: "shipped" },
    ],
  };
  const orderIdBrand: MType = { kind: "brand", name: "OrderId", base: prim("String") };
  const orderStructNamedFields: MType = {
    kind: "struct",
    fields: [
      { name: "id", type: { kind: "named", name: "OrderId" }, optional: false },
      { name: "status", type: { kind: "named", name: "Status" }, optional: false },
      { name: "total-cents", type: prim("Int"), optional: false },
    ],
  };
  const orderStructExpanded: MType = {
    kind: "struct",
    fields: [
      { name: "id", type: orderIdBrand, optional: false },
      { name: "status", type: statusUnion, optional: false },
      { name: "total-cents", type: prim("Int"), optional: false },
    ],
  };
  const env = emptyEnv({
    schemas: new Map<string, MType>([
      ["User", userStruct],
      ["OrderId", orderIdBrand],
      ["Status", statusUnion],
      ["Order", orderStructNamedFields],
    ]),
  });

  test("re-attaches named schema aliases onto structurally matching HM types and containers", () => {
    expect(preserveNamedAliases(userStruct, { kind: "named", name: "User" }, env)).toEqual({
      kind: "named",
      name: "User",
    });
    expect(preserveNamedAliases(orderStructExpanded, { kind: "named", name: "Order" }, env)).toEqual({
      kind: "named",
      name: "Order",
    });
    expect(
      preserveNamedAliases(
        { kind: "option", item: orderStructExpanded },
        { kind: "option", item: { kind: "named", name: "Order" } },
        env,
      ),
    ).toEqual({
      kind: "option",
      item: { kind: "named", name: "Order" },
    });

    // Preserves HM's errors and requirements while re-attaching success alias
    const hmEff = effectOf(userStruct, setOf(["NotFound"]), setOf(["Users.find"]));
    const hintEff = effectOf({ kind: "named", name: "User" });
    const merged = preserveNamedAliases(hmEff, hintEff, env);
    expect(merged.kind).toBe("effect");
    if (merged.kind === "effect") {
      expect(merged.success).toEqual({ kind: "named", name: "User" });
      expect([...merged.errors.keys()]).toEqual(["NotFound"]);
      expect([...merged.requirements.keys()]).toEqual(["Users.find"]);
    }
  });

  test("does not attach a named alias when structurally incompatible or when hint is anonymous", () => {
    expect(preserveNamedAliases(prim("Int"), { kind: "named", name: "User" }, env)).toEqual(prim("Int"));
    expect(preserveNamedAliases(userStruct, userStruct, env)).toEqual(userStruct);
    expect(preserveNamedAliases(userStruct, { kind: "named", name: "__Infer" }, env)).toEqual(userStruct);
  });

  test("preserves named record aliases end-to-end for assoc satisfies and Effect body inference", () => {
    const orderSource = `
(type OrderId (Brand String))
(type Status (Union :pending :paid :shipped))
(type Order {:id OrderId :status Status :total-cents Int})
(error OrderNotFound {:id OrderId})
(service Orders
  (: find (-> OrderId (Effect (Option Order) [] [])))
  (: save (-> Order (Effect Unit [] []))))
(: pay (-> OrderId (Effect Order [OrderNotFound] [Orders])))
(define pay [id]
  (do! [found (Orders.find id)]
    (match found
      None (fail (OrderNotFound {:id id}))
      (Some order)
        (do! [paid (succeed (assoc order :status "paid"))
              _ (Orders.save paid)]
          (succeed paid)))))
`;
    const generated = generateEffectProgram(orderSource, { sourceId: "orders.lisp" });
    expect(generated.diagnostics).toEqual([]);
    expect(generated.code).toContain('const paid = { ...order, status: "paid" } satisfies Order;');

    const userSource = `
(type User {:id String :name String})
(error NotFound {:id String})
(service Users (: find (-> String (Effect (Option User)))))
(layer UsersLive :provides Users
  (define find [id] (succeed (Some {:id id :name "Ada"}))))
(: find-user (-> String (Effect User [NotFound] [Users.find])))
(define find-user [id]
  (do! [found (Users.find id)]
    (match found
      (Some u) (succeed u)
      None (fail (NotFound {:id id})))))
(: run-provided (-> (Effect __Infer [] [])))
(define run-provided []
  (provide (find-user "u-1") UsersLive))
(: run-fallback (-> (Effect __Infer [] [])))
(define run-fallback []
  (provide
    (catch (find-user "ghost") (NotFound e) (succeed {:id (get e :id) :name "guest"}))
    UsersLive))
`;
    const elab = elaborateEffectProgram(userSource, { sourceId: "users.lisp" });
    const bodyTypeOf = (name: string) => {
      const decl = elab.declarations.find((d) => d.summary.name === name);
      const body = (decl?.payload as { body?: object } | undefined)?.body;
      const t = body && elab.check ? elab.check.effectTypes.get(body) : undefined;
      return t ? showMechanicsType(t) : undefined;
    };
    expect(bodyTypeOf("find-user")).toBe("(Effect User [NotFound] [Users.find])");
    expect(bodyTypeOf("run-provided")).toBe("(Effect User [NotFound] [])");
    expect(bodyTypeOf("run-fallback")).toBe("(Effect {:id String :name String} [] [])");
  });
});
