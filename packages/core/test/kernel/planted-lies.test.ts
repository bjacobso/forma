import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import {
  KApp,
  KBool,
  KCon,
  KEffect,
  KForall,
  KFun,
  KInt,
  KKeyword,
  KList,
  KLiteral,
  KRecord,
  KString,
  KUnion,
  KVar,
  KVariant,
  checkKernelModule,
  elaborateToKernelModule,
  type KernelLayerDecl,
  type KernelModule,
  type KernelValueDecl,
} from "../../src/kernel/index.js";
import { parseManyToSExpr } from "../../src/reader/index.js";
import { unifiedFormProvider } from "../../src/type/unified-form-provider.js";
import { resetNodeIds, type CoreExpr } from "../../src/type/core-expr.js";
import { lowerProgram } from "../../src/type/lower.js";
import { checkLoweredProgram } from "../../src/type/checked-program.js";
import { fnType, tInt, tStr } from "../../src/type/types.js";

const SRC = {
  pure: `(: add1 (-> Int Int))
(define add1 [x] (+ x 1))
(: mk (-> Int {:id Int :name String}))
(define mk [n] {:id n :name "a"})
(: two Int)
(define two (add1 1))`,

  effect: `(error NotFound {:id Int})
(service Repo
  (: load (-> Int (Effect String [NotFound] []))))
(: fetch (-> Int (Effect String [NotFound] [Repo.load])))
(define fetch [id]
  (do! [row (Repo.load id)]
    (succeed row)))
(: boom (-> Int (Effect String [NotFound] [])))
(define boom [id] (fail (NotFound {:id id})))`,

  gadt2: `(type Draft (Tagged Draft))
(type Paid (Tagged Paid))
(type (Order s)
  (Tagged
    (DraftOrder {:id Int :total Int} :returns (Order Draft))
    (PaidOrder {:id Int :total Int :receipt String} :returns (Order Paid))))
(: pay (-> (Order Draft) String (Order Paid)))
(define pay [order receipt]
  (match order
    (DraftOrder d) (PaidOrder {:id d.id :total d.total :receipt receipt})))`,

  exist: `(type Draft (Tagged Draft))
(type (Order s) (Tagged (DraftOrder {:id Int} :returns (Order Draft))))
(type SomeOrder (Tagged (PackOrder (Order s) :returns SomeOrder)))
(: tag (-> SomeOrder Int))
(define tag [p] (match p (PackOrder o) 1))`,

  variant: `(: relabel (-> (Variant (Ok Int)) (Variant (Ok Int))))
(define relabel [v] v)`,

  variant2: `(: keep (-> (Variant (A Int) (B String)) (Variant (A Int) (B String))))
(define keep [v] v)`,

  keyword: `(define k :foo)`,

  instance: `(typeclass (Eq a) (: eq (-> a a Bool)))
(instance (Eq Int)
  (define eq [a b] (= a b)))
(eq 1 2)`,
};

function lowerAndInfer(source: string) {
  const exprs = Effect.runSync(parseManyToSExpr(source));
  const dslProvider = unifiedFormProvider(source, exprs, undefined);
  resetNodeIds();
  const core = lowerProgram(exprs, dslProvider, {});
  return Effect.runSync(checkLoweredProgram(core, exprs, dslProvider, { sourceText: source }));
}

function elaborate(source: string, moduleName: string): KernelModule {
  const checked = lowerAndInfer(source);
  expect(checked.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return elaborateToKernelModule(checked.core, checked, { moduleName });
}

function getValueDecl(mod: KernelModule, name: string): KernelValueDecl {
  const found = mod.decls.find(
    (d): d is KernelValueDecl => d._tag === "KValueDecl" && d.name === name,
  );
  if (!found) throw new Error(`Missing KValueDecl '${name}' in module '${mod.name}'`);
  return found;
}

function findCoreDef(core: readonly CoreExpr[], name: string): CoreExpr & { _tag: "Def" } {
  const found = core.find(
    (c): c is CoreExpr & { _tag: "Def" } => c._tag === "Def" && c.name === name,
  );
  if (!found) throw new Error(`Missing CoreExpr Def '${name}'`);
  return found;
}

function handBuiltGadtEval(): KernelModule {
  return {
    name: "hand/gadt-eval",
    decls: [
      {
        _tag: "KTypeDecl",
        name: "Expr",
        typeParams: ["a"],
        constructors: [
          { name: "IntLit", fields: [KInt], returnType: KApp("Expr", [KInt]) },
          { name: "StrLit", fields: [KString], returnType: KApp("Expr", [KString]) },
        ],
      },
      {
        _tag: "KValueDecl",
        name: "eval",
        tvars: ["a"],
        type: KFun([KApp("Expr", [KVar("a")])], KVar("a")),
        body: {
          _tag: "Lam",
          params: [{ name: "e", type: KApp("Expr", [KVar("a")]) }],
          body: {
            _tag: "Match",
            scrutinee: { _tag: "Var", name: "e" },
            resultType: KVar("a"),
            arms: [
              {
                pattern: { _tag: "PCon", ctor: "IntLit", binders: [{ name: "n" }] },
                body: { _tag: "Var", name: "n" },
              },
              {
                pattern: { _tag: "PCon", ctor: "StrLit", binders: [{ name: "s" }] },
                body: { _tag: "Var", name: "s" },
              },
            ],
          },
        },
      },
    ],
  };
}

describe("Trusted Core Kernel: all 21 planted lies are rejected", () => {
  // -------------------------------------------------------------------------
  // Core 10 lies (L01 - L10)
  // -------------------------------------------------------------------------

  test("L01: rejects wrong return type on a declaration (kernel/type-mismatch)", () => {
    const base = elaborate(SRC.pure, "L01/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    (getValueDecl(lie, "add1") as { type: unknown }).type = KFun([KInt], KString);

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("L02: rejects call to undefined function typed via externals (kernel/unknown-external)", () => {
    const base = elaborate(SRC.pure, "L02/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base) as {
      externals?: Record<string, unknown>;
      decls: KernelModule["decls"];
    } & KernelModule;
    lie.externals = { ...(lie.externals ?? {}), ghost: KFun([KInt], KString) };
    const two = getValueDecl(lie, "two") as { type: unknown; body: { fn: { name: string } } };
    two.type = KString;
    two.body.fn.name = "ghost";

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === "kernel/unknown-external" && d.entry === "ghost"),
    ).toBe(true);
  });

  test("L03: rejects dropped declared error (kernel/undeclared-error)", () => {
    const base = elaborate(SRC.effect, "L03/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const fetchType = getValueDecl(lie, "fetch").type as Extract<
      ReturnType<typeof KFun>,
      { _tag: "KFun" }
    >;
    const ret = fetchType.ret as Extract<ReturnType<typeof KEffect>, { _tag: "KEffect" }>;
    (fetchType as { ret: unknown }).ret = KEffect(ret.success, [], ret.requirements);

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === "kernel/undeclared-error" && d.entry === "NotFound"),
    ).toBe(true);
  });

  test("L04: rejects dropped service requirement (kernel/undeclared-requirement)", () => {
    const base = elaborate(SRC.effect, "L04/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const fetchType = getValueDecl(lie, "fetch").type as Extract<
      ReturnType<typeof KFun>,
      { _tag: "KFun" }
    >;
    const ret = fetchType.ret as Extract<ReturnType<typeof KEffect>, { _tag: "KEffect" }>;
    (fetchType as { ret: unknown }).ret = KEffect(ret.success, ret.errors, []);

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some(
        (d) => d.code === "kernel/undeclared-requirement" && d.entry === "Repo.load",
      ),
    ).toBe(true);
  });

  test("L05: rejects changed variant tag Ok -> Err with same payload (kernel/type-mismatch)", () => {
    const base = elaborate(SRC.variant, "L05/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const other = elaborate(
      `(: other (-> (Variant (Err Int)) (Variant (Err Int))))\n(define other [v] v)`,
      "L05/other",
    );
    const lie = structuredClone(base);
    const relabelType = getValueDecl(lie, "relabel").type as { ret: unknown };
    const otherType = getValueDecl(other, "other").type as { ret: unknown };
    relabelType.ret = otherType.ret;

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("L06: rejects wrong record field type (kernel/type-mismatch)", () => {
    const base = elaborate(SRC.pure, "L06/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const mkType = getValueDecl(lie, "mk").type as { ret: unknown };
    mkType.ret = KRecord([
      { label: "id", type: KInt },
      { label: "name", type: KInt },
    ]);

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("L07: rejects wrong call arity (kernel/arity-mismatch)", () => {
    const base = elaborate(SRC.pure, "L07/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const two = getValueDecl(lie, "two").body as unknown as { args: unknown[] };
    two.args.push({ _tag: "Int", value: 2 });

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/arity-mismatch")).toBe(true);
  });

  test("L08: rejects GADT branch with wrong refinement (kernel/type-mismatch)", () => {
    const base = handBuiltGadtEval();
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const evalDecl = getValueDecl(lie, "eval") as unknown as {
      body: { body: { arms: Array<{ body: unknown }> } };
    };
    evalDecl.body.body.arms[0]!.body = { _tag: "String", value: "oops" };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("L09: rejects escaped existential skolem (kernel/skolem-escape)", () => {
    const base = elaborate(SRC.exist, "L09/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const tagDecl = getValueDecl(lie, "tag") as unknown as {
      type: { ret: unknown };
      body: { body: { resultType: unknown; arms: Array<{ body: unknown }> } };
    };
    const orderDraft = KApp("Order", [KCon("Draft")]);
    tagDecl.type.ret = orderDraft;
    tagDecl.body.body.resultType = orderDraft;
    tagDecl.body.body.arms[0]!.body = { _tag: "Var", name: "o" };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/skolem-escape")).toBe(true);
  });

  test("L10: rejects forged builtin signature for `+` returning String (kernel/external-signature-mismatch)", () => {
    const base = elaborate(SRC.pure, "L10/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base) as {
      externals?: Record<string, unknown>;
    } & KernelModule;
    lie.externals = { ...(lie.externals ?? {}), "+": KFun([KInt, KInt], KString) };
    (getValueDecl(lie, "add1") as { type: unknown }).type = KFun([KInt], KString);
    (getValueDecl(lie, "two") as { type: unknown }).type = KString;

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some(
        (d) => d.code === "kernel/external-signature-mismatch" && d.entry === "+",
      ),
    ).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Additional 11 lies (X11 - X21)
  // -------------------------------------------------------------------------

  test("X11: rejects empty match proving an arbitrary type on inhabited scrutinee (kernel/empty-match)", () => {
    const base = elaborate(SRC.pure, "X11/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const two = getValueDecl(lie, "two") as { type: unknown; body: unknown };
    two.type = KString;
    two.body = {
      _tag: "Match",
      scrutinee: { _tag: "Int", value: 1 },
      resultType: KString,
      arms: [],
    };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/empty-match")).toBe(true);
  });

  test("X12: rejects fail when error table is omitted so payload cannot be verified (kernel/unknown-error)", () => {
    const base = elaborate(SRC.effect, "X12/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base) as { errors?: Record<string, unknown> } & KernelModule;
    delete lie.errors;
    const boom = getValueDecl(lie, "boom") as unknown as {
      body: { body: { payload: { fields: Array<{ value: unknown }> } } };
    };
    boom.body.body.payload.fields[0]!.value = { _tag: "String", value: "str" };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === "kernel/unknown-error" && d.entry === "NotFound"),
    ).toBe(true);
  });

  test("X13: rejects over-generalised declaration forall a b. a -> b (kernel/type-mismatch)", () => {
    const base = elaborate(SRC.pure, "X13/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base) as { decls: KernelModule["decls"] } & KernelModule;
    const add1 = getValueDecl(lie, "add1") as {
      tvars?: readonly string[];
      type: unknown;
      body: unknown;
    };
    add1.tvars = ["a", "b"];
    add1.type = KFun([KVar("a")], KVar("b"));
    add1.body = {
      _tag: "Lam",
      params: [{ name: "x", type: KVar("a") }],
      body: { _tag: "Var", name: "x" },
    };
    lie.decls = lie.decls.filter((d) => !(d._tag === "KValueDecl" && d.name === "two"));

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X14: bridge rejects undefined callee with forged nodeTypes without synthesizing externals (kernel/unbound-var)", () => {
    const base = elaborate(SRC.pure, "X14/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const checked = lowerAndInfer(SRC.pure);
    const two = findCoreDef(checked.core, "two");
    const app = (two.expr._tag === "Ascribe" ? two.expr.expr : two.expr) as CoreExpr & {
      _tag: "App";
      fn: { name: string; id: string };
    };
    app.fn.name = "ghost";
    checked.nodeTypes.set(app.fn.id, fnType([tInt], tStr));
    checked.nodeTypes.set(app.id, tStr);
    checked.nodeTypes.set(two.expr.id, tStr);
    checked.nodeTypes.set(two.id, tStr);

    const lie = elaborateToKernelModule(checked.core, checked, { moduleName: "X14/lie" });
    expect(lie.externals?.["ghost"]).toBeUndefined();

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === "kernel/unbound-var" && d.entry === "ghost"),
    ).toBe(true);
  });

  test("X15: bridge rejects forged nodeType for `+` application (kernel/external-signature-mismatch)", () => {
    const base = elaborate(SRC.pure, "X15/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const checked = lowerAndInfer(SRC.pure);
    const add1 = findCoreDef(checked.core, "add1");
    const lam = (add1.expr._tag === "Ascribe" ? add1.expr.expr : add1.expr) as CoreExpr & {
      _tag: "Lam";
      body: CoreExpr & { _tag: "App"; fn: { id: string } };
    };
    const app = lam.body;
    const forgedFn = fnType([tInt], tStr);
    checked.nodeTypes.set(app.id, tStr);
    checked.nodeTypes.delete(app.fn.id);
    checked.nodeTypes.set(lam.id, forgedFn);
    checked.nodeTypes.set(add1.expr.id, forgedFn);
    checked.nodeTypes.set(add1.id, forgedFn);

    const two = findCoreDef(checked.core, "two");
    checked.nodeTypes.set(two.id, tStr);
    checked.nodeTypes.set(two.expr.id, tStr);

    const lie = elaborateToKernelModule(checked.core, checked, { moduleName: "X15/lie" });
    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some(
        (d) => d.code === "kernel/external-signature-mismatch" && d.entry === "+",
      ),
    ).toBe(true);
  });

  test("X16: rejects service requirement laundered through an external (kernel/unknown-external)", () => {
    const base = elaborate(SRC.effect, "X16/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base) as {
      externals?: Record<string, unknown>;
    } & KernelModule;
    lie.externals = {
      ...(lie.externals ?? {}),
      "load-pure": KFun([KInt], KEffect(KString, [], [])),
    };
    const fetchDecl = getValueDecl(lie, "fetch") as unknown as {
      type: { ret: unknown };
      body: { body: { steps: Array<{ effect: { args: unknown[] } }> } };
    };
    fetchDecl.type.ret = KEffect(KString, [], []);
    const step = fetchDecl.body.body.steps[0]!;
    step.effect = {
      _tag: "App",
      fn: { _tag: "Var", name: "load-pure" },
      args: step.effect.args,
    } as unknown as { args: unknown[] };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some(
        (d) => d.code === "kernel/unknown-external" && d.entry === "load-pure",
      ),
    ).toBe(true);
  });

  test("X17: rejects impossible GADT branch PaidOrder on Order<Draft> (kernel/type-mismatch)", () => {
    const base = elaborate(SRC.gadt2, "X17/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const payDecl = getValueDecl(lie, "pay") as unknown as {
      body: { body: { arms: Array<{ pattern: { ctor: string } }> } };
    };
    payDecl.body.body.arms[0]!.pattern.ctor = "Order.PaidOrder";

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X18: rejects swapped variant payloads (kernel/type-mismatch)", () => {
    const base = elaborate(SRC.variant2, "X18/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const keepType = getValueDecl(lie, "keep").type as { ret: unknown };
    keepType.ret = KVariant([
      { tag: "A", payload: KString },
      { tag: "B", payload: KInt },
    ]);

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X19: rejects renamed variant tags A,B -> X,Y with identical payload order (kernel/type-mismatch)", () => {
    const base = elaborate(SRC.variant2, "X19/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const other = elaborate(
      `(: o (-> (Variant (X Int) (Y String)) (Variant (X Int) (Y String))))\n(define o [v] v)`,
      "X19/other",
    );
    const lie = structuredClone(base);
    const keepType = getValueDecl(lie, "keep").type as { ret: unknown };
    const otherType = getValueDecl(other, "o").type as { ret: unknown };
    keepType.ret = otherType.ret;

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X20: rejects keyword literal claimed at a forged type (Int or String) (kernel/type-mismatch)", () => {
    const checked = lowerAndInfer(SRC.keyword);
    const defK = findCoreDef(checked.core, "k");

    // Verify valid elaboration produces a checked Keyword term (not Unsupported) and passes.
    const validMod = elaborateToKernelModule(checked.core, checked, { moduleName: "X20/valid" });
    expect(getValueDecl(validMod, "k").body._tag).toBe("Keyword");
    expect(checkKernelModule(validMod).ok).toBe(true);

    // Plant lie: claim `(define k :foo)` has forged type Int (and also String).
    for (const forged of [tInt, tStr]) {
      const forgedNodeTypes = new Map(checked.nodeTypes);
      forgedNodeTypes.set(defK.id, forged);
      const lie = elaborateToKernelModule(
        checked.core,
        { nodeTypes: forgedNodeTypes },
        { moduleName: `X20/lie-${forged._tag === "TCon" ? forged.name : "forged"}` },
      );
      const kDecl = getValueDecl(lie, "k");
      expect(kDecl.body._tag).toBe("Keyword");

      const result = checkKernelModule(lie);
      expect(result.ok).toBe(false);
      expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
    }
  });

  test("X21: rejects instance method body mutated to wrong return type (kernel/type-mismatch)", () => {
    // 1. Valid instance elaborates to a checked dictionary KValueDecl (never skipped,
    //    never synthesizing `eq` into externals) and passes checkKernelModule.
    const validMod = elaborate(SRC.instance, "X21/valid");
    expect(validMod.externals?.["eq"]).toBeUndefined();
    expect(validMod.decls.some((d) => d._tag === "KUnsupportedDecl")).toBe(false);
    const validDict = validMod.decls.find(
      (d): d is KernelValueDecl => d._tag === "KValueDecl" && d.name.startsWith("__dict_Eq_"),
    );
    expect(validDict).toBeDefined();
    expect(checkKernelModule(validMod).ok).toBe(true);

    // 2. Mutate the instance method body to return String where class Eq requires Bool.
    const checked = lowerAndInfer(SRC.instance);
    const inst = checked.core.find((c) => c._tag === "Instance");
    expect(inst).toBeDefined();

    let mutated = 0;
    const corruptLamBody = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      const rec = node as Record<string, unknown>;
      if (rec["_tag"] === "Lam" && rec["body"] && typeof rec["body"] === "object") {
        const body = rec["body"] as { id: string; span: unknown };
        rec["body"] = {
          _tag: "Lit",
          id: body.id,
          span: body.span,
          lit: { _tag: "LString", value: "no" },
        };
        mutated++;
        return;
      }
      for (const value of Object.values(rec)) corruptLamBody(value);
    };
    corruptLamBody(inst);
    expect(mutated).toBeGreaterThan(0);

    const lie = elaborateToKernelModule(checked.core, checked, { moduleName: "X21/lie" });
    expect(lie.externals?.["eq"]).toBeUndefined();

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });
});

describe("Trusted Core Kernel Stage 2: planted lies on added constructs and elaboration paths", () => {
  // -------------------------------------------------------------------------
  // Let-polymorphism (`Let.tvars`)
  // -------------------------------------------------------------------------

  test("X22a: rejects polymorphic Let generalizing an outer rigid type variable (kernel/skolem-escape)", () => {
    const lie: KernelModule = {
      name: "X22a/let-generalize-outer",
      decls: [
        {
          _tag: "KValueDecl",
          name: "bad-cast",
          tvars: ["a", "b"],
          type: KFun([KVar("a")], KVar("b")),
          body: {
            _tag: "Lam",
            params: [{ name: "x", type: KVar("a") }],
            body: {
              _tag: "Let",
              name: "forge",
              tvars: ["a"],
              type: KFun([KInt], KVar("a")),
              value: {
                _tag: "Lam",
                params: [{ name: "_", type: KInt }],
                body: { _tag: "Var", name: "x" },
              },
              body: {
                _tag: "App",
                fn: { _tag: "Var", name: "forge", typeArgs: [KVar("b")] },
                args: [{ _tag: "Int", value: 0 }],
              },
            },
          },
        },
      ],
    };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/skolem-escape" && d.entry === "a")).toBe(
      true,
    );
  });

  test("X22b: rejects polymorphic Let instantiated with wrong typeArgs (kernel/type-mismatch)", () => {
    const base = elaborate(
      `(let [id (fn [x] x)] (let [a (id 42) b (id true)] a))`,
      "X22b/base",
    );
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const expr = getValueDecl(lie, "__expr_0") as unknown as {
      body: { body: { value: { fn: { typeArgs: unknown[] } } } };
    };
    // Instantiate `id` at Bool while passing Int(42)
    expr.body.body.value.fn.typeArgs = [KBool];

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Literal unions (`KLiteral`, `KUnion`, `InjectUnion`)
  // -------------------------------------------------------------------------

  test("X23a: rejects InjectUnion with a string literal outside the declared union (kernel/type-mismatch)", () => {
    const roleUnion = KUnion([KLiteral("string", "manager"), KLiteral("string", "finance")]);
    const lie: KernelModule = {
      name: "X23a/bad-literal-union",
      decls: [
        {
          _tag: "KValueDecl",
          name: "bad-role",
          type: roleUnion,
          body: {
            _tag: "InjectUnion",
            value: { _tag: "String", value: "admin" },
            unionType: roleUnion,
          },
        },
      ],
    };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X23b: rejects InjectUnion laundering an arbitrary String variable into a literal union (kernel/type-mismatch)", () => {
    const roleUnion = KUnion([KLiteral("string", "manager"), KLiteral("string", "finance")]);
    const lie: KernelModule = {
      name: "X23b/launder-string-to-union",
      decls: [
        {
          _tag: "KValueDecl",
          name: "launder",
          type: KFun([KString], roleUnion),
          body: {
            _tag: "Lam",
            params: [{ name: "s", type: KString }],
            body: {
              _tag: "InjectUnion",
              value: { _tag: "Var", name: "s" },
              unionType: roleUnion,
            },
          },
        },
      ],
    };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X23c: rejects InjectUnion targeting a non-union or empty union type (kernel/type-mismatch)", () => {
    const lieNonUnion: KernelModule = {
      name: "X23c/non-union",
      decls: [
        {
          _tag: "KValueDecl",
          name: "bad",
          type: KInt,
          body: { _tag: "InjectUnion", value: { _tag: "String", value: "x" }, unionType: KInt },
        },
      ],
    };
    const lieEmptyUnion: KernelModule = {
      name: "X23c/empty-union",
      decls: [
        {
          _tag: "KValueDecl",
          name: "bad",
          type: KUnion([]),
          body: { _tag: "InjectUnion", value: { _tag: "Int", value: 1 }, unionType: KUnion([]) },
        },
      ],
    };

    expect(checkKernelModule(lieNonUnion).diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
    expect(checkKernelModule(lieEmptyUnion).diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Layer declarations (`KLayerDecl`)
  // -------------------------------------------------------------------------

  const STOCK_SRC = `(error Missing {:id Int})
(service Stock
  (: available (-> Int (Effect Bool [Missing] []))))
(: can-ship (-> Int (Effect Bool [Missing] [Stock.available])))
(define can-ship [id]
  (if (< id 0) false (Stock.available id)))
(layer Warehouse :provides Stock
  (define available [id]
    (if (= id 0) (fail (Missing {:id id})) (= id 1))))`;

  test("X24a: rejects KLayerDecl method returning wrong type String instead of Bool (kernel/type-mismatch)", () => {
    const base = elaborate(STOCK_SRC, "X24a/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const layer = lie.decls.find((d): d is KernelLayerDecl => d._tag === "KLayerDecl")!;
    (layer.methods[0] as { body: unknown }).body = {
      _tag: "Pure",
      value: { _tag: "String", value: "yes" },
    };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X24b: rejects KLayerDecl method failing with an undeclared error (kernel/undeclared-error)", () => {
    const base = elaborate(STOCK_SRC, "X24b/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base) as KernelModule & { errors?: Record<string, unknown> };
    lie.errors = { ...(lie.errors ?? {}), SecretErr: KInt };
    const layer = lie.decls.find((d): d is KernelLayerDecl => d._tag === "KLayerDecl")!;
    (layer.methods[0] as { body: unknown }).body = {
      _tag: "Fail",
      errorName: "SecretErr",
      payload: { _tag: "Int", value: 1 },
      successType: KBool,
    };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === "kernel/undeclared-error" && d.entry === "SecretErr"),
    ).toBe(true);
  });

  test("X24c: rejects KLayerDecl method performing an undeclared service requirement (kernel/undeclared-requirement)", () => {
    const base = elaborate(STOCK_SRC, "X24c/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base) as KernelModule & { decls: KernelModule["decls"][number][] };
    lie.decls = [
      {
        _tag: "KServiceDecl",
        name: "Audit",
        ops: [{ name: "log", params: [KInt], result: KEffect(KBool, [], ["Audit.log"]) }],
      },
      ...lie.decls,
    ];
    const layer = lie.decls.find((d): d is KernelLayerDecl => d._tag === "KLayerDecl")!;
    (layer.methods[0] as { body: unknown }).body = {
      _tag: "Perform",
      service: "Audit",
      op: "log",
      args: [{ _tag: "Var", name: "id" }],
    };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some(
        (d) => d.code === "kernel/undeclared-requirement" && d.entry === "Audit.log",
      ),
    ).toBe(true);
  });

  test("X24d: rejects KLayerDecl missing a required service method (kernel/missing-field)", () => {
    const base = elaborate(STOCK_SRC, "X24d/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const layer = lie.decls.find((d): d is KernelLayerDecl => d._tag === "KLayerDecl")!;
    (layer as unknown as { methods: unknown[] }).methods = [];

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === "kernel/missing-field" && d.entry === "Stock.available"),
    ).toBe(true);
  });

  test("X24e: rejects KLayerDecl providing an unknown service (kernel/unknown-service-op)", () => {
    const lie: KernelModule = {
      name: "X24e/unknown-service",
      decls: [
        {
          _tag: "KLayerDecl",
          name: "GhostLayer",
          service: "GhostService",
          methods: [],
        },
      ],
    };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === "kernel/unknown-service-op" && d.entry === "GhostService"),
    ).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Declarative slot forms (`Declare`) and hook-typed `DSLForm` fail-closed check
  // -------------------------------------------------------------------------

  test("X25a: rejects Declare with a slot value whose type mismatches the declared slot type (kernel/type-mismatch)", () => {
    const lie: KernelModule = {
      name: "X25a/declare-bad-slot",
      decls: [
        {
          _tag: "KValueDecl",
          name: "decl",
          type: KCon("Declaration"),
          body: {
            _tag: "Declare",
            form: "repeated-bool",
            slots: [{ name: "item", type: KBool, value: { _tag: "String", value: "not-a-bool" } }],
          },
        },
      ],
    };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X25b: rejects Declare forged to inhabit a non-Declaration type such as Bool (kernel/type-mismatch)", () => {
    const lie: KernelModule = {
      name: "X25b/declare-forged-type",
      decls: [
        {
          _tag: "KValueDecl",
          name: "forged",
          type: KBool,
          body: {
            _tag: "Declare",
            form: "expected-echo",
            slots: [{ name: "arg", type: KString, value: { _tag: "String", value: "ignored" } }],
          },
        },
      ],
    };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X25c: hook-typed DSLForm (expected-echo) stays fail-closed as kernel/unsupported-construct", () => {
    const hookSource = `(__form-descriptor expected-echo (:check-fn expected-echo/check))
(__form-hook expected-echo/check (:kind check) (:body (get input :expected-type)))
(: (expected-echo "ignored") Bool)`;
    const mod = elaborate(hookSource, "X25c/hook-dsl");
    const result = checkKernelModule(mod);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === "kernel/unsupported-construct" && d.entry === "DSLForm"),
    ).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Builtin Option ADT & Optional record field elaboration
  // -------------------------------------------------------------------------

  test("X26a: rejects Option pattern binder forged at wrong type Int instead of String (kernel/type-mismatch)", () => {
    const lie: KernelModule = {
      name: "X26a/option-bad-binder",
      decls: [
        {
          _tag: "KValueDecl",
          name: "extract",
          type: KFun([KApp("Option", [KString])], KInt),
          body: {
            _tag: "Lam",
            params: [{ name: "opt", type: KApp("Option", [KString]) }],
            body: {
              _tag: "Match",
              scrutinee: { _tag: "Var", name: "opt" },
              resultType: KInt,
              arms: [
                {
                  pattern: { _tag: "PCon", ctor: "Some", binders: [{ name: "v", type: KInt }] },
                  body: { _tag: "Var", name: "v" },
                },
                {
                  pattern: { _tag: "PCon", ctor: "None", binders: [] },
                  body: { _tag: "Int", value: 0 },
                },
              ],
            },
          },
        },
      ],
    };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X26b: rejects Optional record field elaborated with wrong Option payload (kernel/type-mismatch)", () => {
    const base = elaborate(
      `(: person (Pick {:name String :nickname (Optional String)} [:nickname]))
(define person {:nickname (Some "Ada")})
person`,
      "X26b/base",
    );
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const person = getValueDecl(lie, "person") as unknown as {
      body: { fields: Array<{ value: { args: unknown[] } }> };
    };
    person.body.fields[0]!.value.args[0] = { _tag: "Int", value: 42 };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  // -------------------------------------------------------------------------
  // $Numeric dictionary record elaboration
  // -------------------------------------------------------------------------

  test("X27: rejects $Numeric dictionary with a method of the wrong type (kernel/type-mismatch)", () => {
    const base = elaborate(`(define add1 [x] (+ x 1))\n(add1 5)`, "X27/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const call = getValueDecl(lie, "__expr_0") as unknown as {
      body: { args: Array<{ fields?: Array<{ label: string; value: unknown }> }> };
    };
    const dict = call.body.args[0]!;
    const fromIntField = dict.fields!.find((f) => f.label === "fromInt")!;
    // Corrupt fromInt from (Int) -> Int to (Int) -> String
    fromIntField.value = {
      _tag: "Lam",
      params: [{ name: "__n", type: KInt }],
      body: { _tag: "String", value: "forged" },
    };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  // -------------------------------------------------------------------------
  // PData destructuring pattern elaboration
  // -------------------------------------------------------------------------

  test("X28: rejects desugared map/vector pattern binding a variable at a forged type (kernel/type-mismatch)", () => {
    const base = elaborate(`(let [{:name name} {:name "Ada"}] name)`, "X28/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const decl = getValueDecl(lie, "__expr_0") as unknown as {
      type: unknown;
      body: { body: { type: unknown } };
    };
    // Claim the destructured `name` field has type Int instead of String
    decl.type = KInt;
    decl.body.body.type = KInt;

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Signature skolem alignment, polymorphic builtins, closed-record ops,
  // variadic lambdas, and beta-reduced / pure-lifted expressions
  // -------------------------------------------------------------------------

  test("X29: rejects polymorphic signature returning wrong rigid type variable (kernel/type-mismatch)", () => {
    const base = elaborate(
      `(: same (-> a a Bool))\n(define same [x y] (= x y))\n(same 1 1)`,
      "X29/base",
    );
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const sameDecl = getValueDecl(lie, "same") as unknown as {
      tvars: string[];
      type: unknown;
      body: { params: Array<{ type: unknown }>; body: unknown };
    };
    const aVar = sameDecl.tvars[0]!;
    sameDecl.tvars = [aVar, "forged_b"];
    sameDecl.type = KFun([KVar(aVar), KVar("forged_b")], KVar(aVar));
    sameDecl.body.params[1]!.type = KVar("forged_b");
    sameDecl.body.body = { _tag: "Var", name: "y" };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X30: rejects polymorphic builtin instantiated with mismatched typeArgs or forged KForall (kernel/type-mismatch, kernel/external-signature-mismatch)", () => {
    const base = elaborate(
      `(let [xs [3 1 2]] (= (reverse xs) [2 1 3]))`,
      "X30/base",
    );
    expect(checkKernelModule(base).ok).toBe(true);

    // 1. Mismatched typeArg on `reverse`: pass [KString] to List<Int>
    const lieTypeArg = structuredClone(base);
    const decl = getValueDecl(lieTypeArg, "__expr_0") as unknown as {
      body: { body: { args: Array<{ fn?: { typeArgs?: unknown[] } }> } };
    };
    decl.body.body.args[0]!.fn!.typeArgs = [KString];
    const res1 = checkKernelModule(lieTypeArg);
    expect(res1.ok).toBe(false);
    expect(res1.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);

    // 2. Forged KForall signature on `reverse`: forall a. (List<a>) -> List<Int>
    const lieForall = structuredClone(base) as KernelModule & { externals?: Record<string, unknown> };
    lieForall.externals = {
      ...(lieForall.externals ?? {}),
      reverse: KForall(["a"], KFun([KList(KVar("a"))], KList(KInt))),
    };
    const res2 = checkKernelModule(lieForall);
    expect(res2.ok).toBe(false);
    expect(
      res2.diagnostics.some(
        (d) => d.code === "kernel/external-signature-mismatch" && d.entry === "reverse",
      ),
    ).toBe(true);
  });

  test("X31: rejects desugared closed-record select-keys referencing a missing field (kernel/missing-field)", () => {
    const base = elaborate(
      `(type Person {:name String :age Int})
(: public-name (-> Person (Pick Person [:name])))
(define public-name [person] (select-keys person [:name]))
(public-name {:name "Ada" :age 37})`,
      "X31/base",
    );
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const fnDecl = getValueDecl(lie, "public-name") as unknown as {
      body: { body: { body: { fields: Array<{ value: { label: string } }> } } };
    };
    fnDecl.body.body.body.fields[0]!.value.label = "ssn";

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some((d) => d.code === "kernel/missing-field" && d.entry === "ssn"),
    ).toBe(true);
  });

  test("X32: rejects desugared variadic lambda called with wrong element type in rest list (kernel/type-mismatch)", () => {
    const base = elaborate(`((fn [& xs] (count xs)))`, "X32/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const decl = getValueDecl(lie, "__expr_0") as unknown as {
      body: {
        fn: { params: Array<{ type: unknown }> };
        args: Array<{ elemType: unknown; elements: unknown[] }>;
      };
    };
    decl.body.fn.params[0]!.type = KList(KInt);
    decl.body.args[0]!.elemType = KInt;
    decl.body.args[0]!.elements = [{ _tag: "String", value: "not-an-int" }];

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X33: rejects immediately-applied lambda with forged parameter type and If lifting wrong pure branch (kernel/type-mismatch)", () => {
    // 1. Immediately applied lambda with forged parameter type String applied to Int(41)
    const baseLam = elaborate(`((fn [x] (+ x 1)) 41)`, "X33/base-lam");
    expect(checkKernelModule(baseLam).ok).toBe(true);

    const lieLam = structuredClone(baseLam);
    const declLam = getValueDecl(lieLam, "__expr_0") as unknown as {
      body: { fn: { params: Array<{ type: unknown }> } };
    };
    declLam.body.fn.params[0]!.type = KString;
    expect(checkKernelModule(lieLam).diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(
      true,
    );

    // 2. If branch lifting a pure String where Effect<Bool, [Missing], [Stock.available]> is expected
    const baseEff = elaborate(STOCK_SRC, "X33/base-eff");
    expect(checkKernelModule(baseEff).ok).toBe(true);

    const lieEff = structuredClone(baseEff);
    const canShip = getValueDecl(lieEff, "can-ship") as unknown as {
      body: { body: { then: { value: unknown } } };
    };
    canShip.body.body.then.value = { _tag: "String", value: "nope" };
    expect(checkKernelModule(lieEff).diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(
      true,
    );
  });

  // -------------------------------------------------------------------------
  // Keyword literals (`Keyword`, `KKeyword`, `KLiteral("keyword", ...)`)
  // -------------------------------------------------------------------------

  test("X34a: rejects keyword literal passed where a String is expected (kernel/type-mismatch)", () => {
    const base = elaborate(
      `(: greet (-> String String))\n(define greet [s] s)\n(greet "Ada")`,
      "X34a/base",
    );
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const callDecl = getValueDecl(lie, "__expr_0") as unknown as {
      body: { args: unknown[] };
    };
    callDecl.body.args[0] = { _tag: "Keyword", value: ":ada" };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X34b: keyword-keyed record `get` stays on Field (never bypassing field checking) and rejects forged result type or missing field", () => {
    const base = elaborate(
      `(define user {:name "Ada" :role :admin})\n(get user :name)`,
      "X34b/base",
    );
    expect(checkKernelModule(base).ok).toBe(true);

    // Record field label `:name` in `(get user :name)` must lower to `Field`, not `Keyword`.
    const getDecl = getValueDecl(base, "__expr_0");
    expect(getDecl.body._tag).toBe("Field");

    // 1. Forged result type on `(get user :name)`: claim Int or Keyword instead of String.
    for (const forgedType of [KInt, KKeyword]) {
      const lieType = structuredClone(base);
      (getValueDecl(lieType, "__expr_0") as { type: unknown }).type = forgedType;
      const res = checkKernelModule(lieType);
      expect(res.ok).toBe(false);
      expect(res.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
    }

    // 2. Forged missing field label on `(get user :missing)`: rejected with kernel/missing-field.
    const lieField = structuredClone(base);
    (getValueDecl(lieField, "__expr_0").body as unknown as { label: string }).label = "missing";
    const resField = checkKernelModule(lieField);
    expect(resField.ok).toBe(false);
    expect(
      resField.diagnostics.some((d) => d.code === "kernel/missing-field" && d.entry === "missing"),
    ).toBe(true);
  });

  test("X34c: rejects mismatched singleton keyword literal, arbitrary Keyword at singleton type, and out-of-union keyword (kernel/type-mismatch)", () => {
    // 1. `:bar` claimed at singleton `:foo`
    const wrongSingleton: KernelModule = {
      name: "X34c/wrong-singleton",
      decls: [
        {
          _tag: "KValueDecl",
          name: "bad",
          type: KLiteral("keyword", ":foo"),
          body: { _tag: "Keyword", value: ":bar" },
        },
      ],
    };
    expect(
      checkKernelModule(wrongSingleton).diagnostics.some((d) => d.code === "kernel/type-mismatch"),
    ).toBe(true);

    // 2. Arbitrary Keyword parameter claimed at singleton `:foo`
    const widenReverse: KernelModule = {
      name: "X34c/keyword-to-singleton",
      decls: [
        {
          _tag: "KValueDecl",
          name: "narrow",
          type: KFun([KKeyword], KLiteral("keyword", ":foo")),
          body: {
            _tag: "Lam",
            params: [{ name: "k", type: KKeyword }],
            body: { _tag: "Var", name: "k" },
          },
        },
      ],
    };
    expect(
      checkKernelModule(widenReverse).diagnostics.some((d) => d.code === "kernel/type-mismatch"),
    ).toBe(true);

    // 3. `:guest` injected into Union<:admin | :member>
    const roleUnion = KUnion([KLiteral("keyword", ":admin"), KLiteral("keyword", ":member")]);
    const badUnion: KernelModule = {
      name: "X34c/bad-keyword-union",
      decls: [
        {
          _tag: "KValueDecl",
          name: "role",
          type: roleUnion,
          body: {
            _tag: "InjectUnion",
            value: { _tag: "Keyword", value: ":guest" },
            unionType: roleUnion,
          },
        },
      ],
    };
    expect(
      checkKernelModule(badUnion).diagnostics.some((d) => d.code === "kernel/type-mismatch"),
    ).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Typeclass dictionary passing (`DefClass`, `Instance`, constrained defs)
  // -------------------------------------------------------------------------

  test("X35a: rejects typeclass dictionary with a method of the wrong type (kernel/type-mismatch)", () => {
    const base = elaborate(SRC.instance, "X35a/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const dictDecl = lie.decls.find(
      (d): d is KernelValueDecl => d._tag === "KValueDecl" && d.name.startsWith("__dict_Eq_"),
    )!;
    const rec = dictDecl.body as unknown as { fields: Array<{ label: string; value: unknown }> };
    const eqField = rec.fields.find((f) => f.label === "eq")!;
    eqField.value = {
      _tag: "Lam",
      params: [
        { name: "a", type: KInt },
        { name: "b", type: KInt },
      ],
      body: { _tag: "String", value: "not-a-bool" },
    };

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X35b: rejects typeclass dictionary missing a required method (kernel/type-mismatch, kernel/missing-field)", () => {
    const multiMethodSrc = `(typeclass (Show a) (: show (-> a String)) (: show-list (-> (List a) String)))
(instance (Show Int)
  (define show [x] (str x))
  (define show-list [xs] (str xs)))
(show 42)`;
    const base = elaborate(multiMethodSrc, "X35b/base");
    expect(checkKernelModule(base).ok).toBe(true);

    // 1. Dictionary record omits `show-list` while its declared record type requires it.
    const lieMissingInRecord = structuredClone(base);
    const dictDecl = lieMissingInRecord.decls.find(
      (d): d is KernelValueDecl => d._tag === "KValueDecl" && d.name.startsWith("__dict_Show_"),
    )!;
    const rec = dictDecl.body as unknown as { fields: Array<{ label: string; value: unknown }> };
    rec.fields = rec.fields.filter((f) => f.label !== "show-list");
    const res1 = checkKernelModule(lieMissingInRecord);
    expect(res1.ok).toBe(false);
    expect(res1.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);

    // 2. Dictionary type AND body omit `show`, while the call site still projects `.show`.
    const lieMissingAtProj = structuredClone(base);
    const dictDecl2 = lieMissingAtProj.decls.find(
      (d): d is KernelValueDecl => d._tag === "KValueDecl" && d.name.startsWith("__dict_Show_"),
    )!;
    const recType = dictDecl2.type as unknown as { fields: Array<{ label: string }> };
    recType.fields = recType.fields.filter((f) => f.label !== "show");
    const recBody = dictDecl2.body as unknown as { fields: Array<{ label: string }> };
    recBody.fields = recBody.fields.filter((f) => f.label !== "show");
    const res2 = checkKernelModule(lieMissingAtProj);
    expect(res2.ok).toBe(false);
    expect(
      res2.diagnostics.some((d) => d.code === "kernel/missing-field" && d.entry === "show"),
    ).toBe(true);
  });

  test("X35c: rejects call site handed the dictionary of a different instance of the same class (Eq String where Eq Int needed) (kernel/type-mismatch)", () => {
    const src = `(typeclass (Eq a) (: eq (-> a a Bool)))
(instance (Eq Int) (define eq [a b] (= a b)))
(instance (Eq String) (define eq [a b] (= a b)))
(eq 1 2)`;
    const base = elaborate(src, "X35c/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const dictDecls = base.decls.filter(
      (d): d is KernelValueDecl => d._tag === "KValueDecl" && d.name.startsWith("__dict_Eq_"),
    );
    expect(dictDecls).toHaveLength(2);
    const eqStrDict = dictDecls[1]!.name;

    const lie = structuredClone(base);
    const callDecl = getValueDecl(lie, "__expr_0") as unknown as {
      body: { fn: { record: { name: string } } };
    };
    callDecl.body.fn.record.name = eqStrDict;

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X35d: rejects dictionary of a different class with a same-named method and identical signature (kernel/type-mismatch)", () => {
    const src = `(typeclass (Printable a) (: render (-> a String)))
(define print-it [x] (render x))
(typeclass (Serializable a) (: render (-> a String)))
(instance (Printable Int) (define render [n] (str n)))
(instance (Serializable Int) (define render [n] (str n)))
(print-it 42)`;
    const base = elaborate(src, "X35d/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const serialDict = base.decls.find(
      (d): d is KernelValueDecl =>
        d._tag === "KValueDecl" && d.name.startsWith("__dict_Serializable_"),
    )!;
    expect(serialDict).toBeDefined();

    // Swap `Printable Int` dictionary argument at `(print-it 42)` for `Serializable Int`.
    const lie = structuredClone(base);
    const callDecl = getValueDecl(lie, "__expr_0") as unknown as {
      body: { args: Array<{ name?: string }> };
    };
    expect(callDecl.body.args[0]!.name).not.toBe(serialDict.name);
    callDecl.body.args[0]!.name = serialDict.name;

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X35e: rejects constrained function whose elaboration drops its dictionary parameter while still projecting from it (kernel/unbound-var)", () => {
    const src = `(typeclass (Show a) (: show (-> a String)))
(define show-value [x] (show x))
nil`;
    const base = elaborate(src, "X35e/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const showVal = getValueDecl(lie, "show-value") as unknown as {
      type: { params: unknown[] };
      body: { params: unknown[] };
    };
    // Drop the leading dictionary parameter from both signature and lambda, leaving the body projection intact.
    showVal.type.params = showVal.type.params.slice(1);
    showVal.body.params = showVal.body.params.slice(1);

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/unbound-var")).toBe(true);
  });

  test("X35f: rejects Ord Int dictionary whose superclass $super_Eq field holds Eq String instead of Eq Int (kernel/type-mismatch)", () => {
    const src = `(typeclass (Eq a) (: eq (-> a a Bool)))
(typeclass (Ord a) :extends [(Eq a)] (: compare (-> a a Float)))
(instance (Eq Int) (define eq [a b] (= a b)))
(instance (Eq String) (define eq [a b] (= a b)))
(instance (Ord Int) (define compare [a b] (if (< a b) -1.0 (if (= a b) 0.0 1.0))))
(compare 1 2)`;
    const base = elaborate(src, "X35f/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const eqDicts = base.decls.filter(
      (d): d is KernelValueDecl => d._tag === "KValueDecl" && d.name.startsWith("__dict_Eq_"),
    );
    const eqStrName = eqDicts[1]!.name;

    const lie = structuredClone(base);
    const ordDict = lie.decls.find(
      (d): d is KernelValueDecl => d._tag === "KValueDecl" && d.name.startsWith("__dict_Ord_"),
    )!;
    const rec = ordDict.body as unknown as { fields: Array<{ label: string; value: { name?: string } }> };
    const superField = rec.fields.find((f) => f.label === "$super_Eq")!;
    expect(superField).toBeDefined();
    superField.value.name = eqStrName;

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X35g: rejects conditional instance dictionary used without passing its required context dictionary (kernel/arity-mismatch, kernel/type-mismatch)", () => {
    const src = `(typeclass (Eq a) (: eq (-> a a Bool)))
(instance (Eq Int) (define eq [a b] (= a b)))
(instance [(Eq a)] (Eq (List a))
  (define eq [xs ys]
    (if (= (count xs) 0)
      (= (count ys) 0)
      (if (= (count ys) 0)
        false
        (eq (first xs) (first ys))))))
(eq [1] [2])`;
    const base = elaborate(src, "X35g/base");
    expect(checkKernelModule(base).ok).toBe(true);

    // 1. Pass zero context arguments to `__dict_Eq_1[Int]` instead of `[__dict_Eq_0]`.
    const lieEmptyArgs = structuredClone(base);
    const call1 = getValueDecl(lieEmptyArgs, "__expr_0") as unknown as {
      body: { fn: { record: { args: unknown[] } } };
    };
    call1.body.fn.record.args = [];
    const res1 = checkKernelModule(lieEmptyArgs);
    expect(res1.ok).toBe(false);
    expect(res1.diagnostics.some((d) => d.code === "kernel/arity-mismatch")).toBe(true);

    // 2. Use unapplied `__dict_Eq_1[Int]` directly as a record without calling it.
    const lieUnapplied = structuredClone(base);
    const call2 = getValueDecl(lieUnapplied, "__expr_0") as unknown as {
      body: { fn: { record: { fn: unknown } } };
    };
    call2.body.fn.record = call2.body.fn.record.fn as { fn: unknown };
    const res2 = checkKernelModule(lieUnapplied);
    expect(res2.ok).toBe(false);
    expect(res2.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);
  });

  test("X35h: rejects forged Functor List dictionary method and fails closed on abstract higher-kinded constrained functions", () => {
    // 1. Corrupt Functor List's `fmap` body to return String instead of List<Int>.
    const hktInstSrc = `(typeclass (Functor (f : (-> * *))) (: fmap (-> (-> a b) (f a) (f b))))
(instance (Functor List) (define fmap [f xs] (map f xs)))
(fmap (fn [x] (+ x 1)) [1 2 3])`;
    const base = elaborate(hktInstSrc, "X35h/base");
    expect(checkKernelModule(base).ok).toBe(true);

    const lie = structuredClone(base);
    const dict = lie.decls.find(
      (d): d is KernelValueDecl => d._tag === "KValueDecl" && d.name.startsWith("__dict_Functor_"),
    )!;
    const rec = dict.body as unknown as { fields: Array<{ label: string; value: { body: unknown } }> };
    rec.fields.find((f) => f.label === "fmap")!.value.body = { _tag: "String", value: "not-a-list" };
    const res1 = checkKernelModule(lie);
    expect(res1.ok).toBe(false);
    expect(res1.diagnostics.some((d) => d.code === "kernel/type-mismatch")).toBe(true);

    // 2. Abstract higher-kinded constrained polymorphic function stays fail-closed (TApp(non-con)).
    const abstractHktSrc = `(typeclass (Functor (f : (-> * *))) (: fmap (-> (-> a b) (f a) (f b))))
(define bump-all [xs] (fmap (fn [x] (+ x 1)) xs))
nil`;
    const abstractMod = elaborate(abstractHktSrc, "X35h/abstract-hkt");
    const res2 = checkKernelModule(abstractMod);
    expect(res2.ok).toBe(false);
    expect(
      res2.diagnostics.some(
        (d) => d.code === "kernel/unsupported-construct" && d.entry === "TApp(non-con)",
      ),
    ).toBe(true);
  });
});
