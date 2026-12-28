import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import {
  KApp,
  KCon,
  KEffect,
  KFun,
  KInt,
  KRecord,
  KString,
  KVar,
  KVariant,
  checkKernelModule,
  elaborateToKernelModule,
  type KernelModule,
  type KernelValueDecl,
} from "../../src/kernel/index.js";
import { parseManyToSExpr } from "../../src/reader/index.js";
import { unifiedFormProvider } from "../../src/type/unified-form-provider.js";
import { resetNodeIds, type CoreExpr } from "../../src/type/core-expr.js";
import { lowerProgram } from "../../src/type/lower.js";
import { checkLoweredProgram } from "../../src/type/checked-program.js";
import { TCon, fnType, tInt, tStr } from "../../src/type/types.js";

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

  test("X20: bridge rejects keyword literal forged as Unit instead of erasing to Unit (kernel/unsupported-construct)", () => {
    const checked = lowerAndInfer(SRC.keyword);
    const defK = findCoreDef(checked.core, "k");
    checked.nodeTypes.set(defK.id, TCon("Unit"));

    const lie = elaborateToKernelModule(checked.core, checked, { moduleName: "X20/lie" });
    const kDecl = getValueDecl(lie, "k");
    expect(kDecl.body._tag).toBe("Unsupported");

    const result = checkKernelModule(lie);
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.some(
        (d) => d.code === "kernel/unsupported-construct" && d.entry === "LKeyword",
      ),
    ).toBe(true);
  });

  test("X21: bridge rejects instance declarations instead of silently skipping unchecked bodies (kernel/unsupported-construct)", () => {
    const checked = lowerAndInfer(SRC.instance);
    const inst = checked.core.find((c) => c._tag === "Instance");
    expect(inst).toBeDefined();

    // Mutate the instance method body to return String where class Eq requires Bool.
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
    expect(
      result.diagnostics.some(
        (d) => d.code === "kernel/unsupported-construct" && d.entry === "Instance",
      ),
    ).toBe(true);
    expect(
      result.diagnostics.some((d) => d.code === "kernel/unbound-var" && d.entry === "eq"),
    ).toBe(true);
  });
});
