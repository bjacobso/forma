import { describe, expect, test } from "vitest";
import { Effect, Layer, Ref } from "effect";
import { Builtins, Evaluator, Reader, Type, VM } from "../src/index.js";
import { Env } from "../src/Env.js";
import { buildVMGlobals } from "../src/evaluator/vm-bridge.js";
import { parseManyToSExpr } from "../src/reader/index.js";
import { lowerProgram } from "../src/type/lower.js";
import { resetNodeIds } from "../src/type/core-expr.js";
import { InferContext, makeOwnedInferContext } from "../src/type/context.js";
import { inferProgram } from "../src/type/infer.js";
import { unifiedFormProvider } from "../src/type/unified-form-provider.js";
import {
  checkProgramLinearity,
  extractLinearTypeQualifiers,
  type LinearityDiagnostic,
} from "../src/type/linearity.js";
import type { TypeEnv } from "../src/type/substitution.js";
import { mono, TCon, fnType, tNil, tStr } from "../src/type/types.js";

const builtins = Builtins.defaultBuiltins;
const prelude = Evaluator.makePreludeLayer(builtins);

interface CheckResult {
  readonly type: string;
  readonly typeDiagnostics: readonly unknown[];
  readonly linearDiagnostics: readonly LinearityDiagnostic[];
}

/**
 * Parse, lower, typecheck, and run `checkProgramLinearity` on a Forma source string.
 */
async function checkWithLinearity(
  source: string,
  extraBuiltins?: (name: string) => Type.SchemeType | undefined,
): Promise<CheckResult> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const rawExprs = yield* parseManyToSExpr(source);
      const dslProvider = unifiedFormProvider(source, rawExprs);
      resetNodeIds();
      const coreExprs = lowerProgram(rawExprs, dslProvider, {});

      const ctxService = yield* makeOwnedInferContext({
        sourceText: source,
        ...(extraBuiltins ? { builtinScheme: extraBuiltins } : {}),
      });
      const layer = Layer.succeed(InferContext, ctxService);

      const typeEnv: TypeEnv = new Map();
      const inferredType = yield* Effect.provide(
        inferProgram(coreExprs, typeEnv, dslProvider, rawExprs),
        layer,
      );
      const nodeTypes = yield* Ref.get(ctxService.nodeTypes);
      const subst = yield* Ref.get(ctxService.subst);
      const allDiagnostics = yield* Ref.get(ctxService.diagnostics);
      const typeDiagnostics = allDiagnostics.filter((d) => d.source !== "linear");

      const linearDiagnostics = checkProgramLinearity(coreExprs, typeEnv, {
        rawExprs,
        nodeTypes,
        subst,
      });

      return {
        type: Type.showType(inferredType),
        typeDiagnostics,
        linearDiagnostics,
      };
    }),
  );
}

async function evalTree(source: string) {
  return (
    await Effect.runPromise(
      Effect.provide(Evaluator.evaluate(source, { builtins, stepLimit: 100_000 }), prelude),
    )
  ).value;
}

function evalVM(source: string) {
  const expanded = Evaluator.expandKernelExprsSync(
    Reader.toSExprMany(Reader.parse(source).redTree),
    { builtins },
  ).expanded;
  const env = Env.empty();
  const compiled = VM.compileProgram(expanded, { builtins, env, normalized: true });
  const result = Effect.runSync(
    VM.runChunkWithStats(compiled.chunk, {
      builtins: compiled.builtinRegistry.toArray(builtins),
      builtinLookup: compiled.builtinRegistry.toMap(builtins),
      globals: buildVMGlobals(compiled.globals, env),
      strictGlobals: true,
      globalNames: Array.from({ length: compiled.globals.count }, (_, i) =>
        compiled.globals.nameAt(i),
      ),
      stepLimit: 100_000,
    }),
  );
  return result.value;
}

const LINEAR_ORDER_AND_TX = `
(type Draft (Tagged Draft))
(type Paid (Tagged Paid))
(type Shipped (Tagged Shipped))

(type :linear (Order s)
  (Tagged
    (DraftOrder {:id Int :total Int} :returns (Order Draft))
    (PaidOrder {:id Int :total Int :receipt String} :returns (Order Paid))
    (ShippedOrder {:id Int :receipt String :tracking String} :returns (Order Shipped))))

(type :linear TxHandle
  (Tagged
    (Tx {:tx-id Int})))

(: begin-tx (-> Int TxHandle))
(define begin-tx [id]
  (Tx {:tx-id id}))

(: commit (-> TxHandle Int))
(define commit [tx]
  (match tx
    (Tx t) t.tx-id))

(: rollback (-> TxHandle Int))
(define rollback [tx]
  (match tx
    (Tx t) (- 0 t.tx-id)))

(: pay (-> (Order Draft) String (Order Paid)))
(define pay [order receipt]
  (match order
    (DraftOrder d) (PaidOrder {:id d.id :total d.total :receipt receipt})))

(: ship (-> (Order Paid) String (Order Shipped)))
(define ship [order tracking]
  (match order
    (PaidOrder p) (ShippedOrder {:id p.id :receipt p.receipt :tracking tracking})))
`;

describe("Linear & Affine Capability Types + Typestate", () => {
  test("1. valid linear Order + TxHandle checkout passes linearity, typechecks, and evaluates cleanly (evaluator + VM)", async () => {
    const source = `
      ${LINEAR_ORDER_AND_TX}

      (: checkout (-> (Order Draft) TxHandle (Order Shipped)))
      (define checkout [order tx]
        (let [paid (pay order "rcpt_42")
              shipped (ship paid "1Z999")
              _tx-id (commit tx)]
          shipped))

      (let [order (DraftOrder {:id 1 :total 100})
            tx (begin-tx 7)]
        (checkout order tx))
    `;

    const checked = await checkWithLinearity(source);
    expect(checked.typeDiagnostics).toEqual([]);
    expect(checked.linearDiagnostics).toEqual([]);
    expect(checked.type).toBe("Order<Shipped>");

    const expected = new Map<string, unknown>([
      [":_tag", "ShippedOrder"],
      [":id", 1],
      [":receipt", "rcpt_42"],
      [":tracking", "1Z999"],
    ]);
    expect(await evalTree(source)).toEqual(expected);
    expect(evalVM(source)).toEqual(expected);
  });

  test("2. double-pay (use-after-consume) is rejected with linear/already-consumed and accurate source span", async () => {
    const source = `
      ${LINEAR_ORDER_AND_TX}

      (: bad-double-pay (-> (Order Draft) (Order Paid)))
      (define bad-double-pay [order]
        (let [p1 (pay order "rcpt_1")
              p2 (pay order "rcpt_2")
              _s (ship p2 "1Z000")]
          p1))
    `;

    const checked = await checkWithLinearity(source);
    expect(checked.typeDiagnostics).toEqual([]);
    const alreadyConsumed = checked.linearDiagnostics.filter(
      (d) => d.code === "linear/already-consumed",
    );
    expect(alreadyConsumed).toHaveLength(1);

    const diag = alreadyConsumed[0]!;
    expect(diag.details?.variable).toBe("order");
    expect(diag.details?.typeName).toBe("Order");
    expect(diag.details?.qualifier).toBe("linear");

    // Verify source span points to the second use of `order` in `(pay order "rcpt_2")`.
    const secondPayIdx = source.indexOf('(pay order "rcpt_2")');
    const secondOrderStart = secondPayIdx + "(pay ".length;
    const secondOrderEnd = secondOrderStart + "order".length;
    expect(source.slice(diag.span.start, diag.span.end)).toBe("order");
    expect(diag.span.start).toBe(secondOrderStart);
    expect(diag.span.end).toBe(secondOrderEnd);

    // And firstUseSpan points to the first use of `order` in `(pay order "rcpt_1")`.
    const firstUse = diag.details?.firstUseSpan;
    expect(firstUse).toBeDefined();
    expect(source.slice(firstUse!.start, firstUse!.end)).toBe("order");
    expect(firstUse!.start).toBeLessThan(diag.span.start);
  });

  test("3. dropped TxHandle is rejected with linear/unconsumed", async () => {
    const source = `
      ${LINEAR_ORDER_AND_TX}

      (: leaky (-> Int Int))
      (define leaky [id]
        (let [tx (begin-tx id)]
          id))
    `;

    const checked = await checkWithLinearity(source);
    expect(checked.typeDiagnostics).toEqual([]);
    expect(checked.linearDiagnostics).toHaveLength(1);
    expect(checked.linearDiagnostics[0]!.code).toBe("linear/unconsumed");
    expect(checked.linearDiagnostics[0]!.details?.variable).toBe("tx");
    expect(checked.linearDiagnostics[0]!.details?.typeName).toBe("TxHandle");
    expect(checked.linearDiagnostics[0]!.details?.qualifier).toBe("linear");
  });

  test("4. branch mismatch (if consumes tx in then but not else) is rejected with linear/branch-mismatch; both branches consuming passes", async () => {
    const mismatchSource = `
      ${LINEAR_ORDER_AND_TX}

      (: bad-branch (-> Bool TxHandle Int))
      (define bad-branch [ok tx]
        (if ok
          (commit tx)
          0))
    `;

    const mismatch = await checkWithLinearity(mismatchSource);
    expect(mismatch.typeDiagnostics).toEqual([]);
    expect(mismatch.linearDiagnostics).toHaveLength(1);
    expect(mismatch.linearDiagnostics[0]!.code).toBe("linear/branch-mismatch");
    expect(mismatch.linearDiagnostics[0]!.details?.variable).toBe("tx");
    expect(mismatch.linearDiagnostics[0]!.details?.typeName).toBe("TxHandle");

    const balancedSource = `
      ${LINEAR_ORDER_AND_TX}

      (: good-branch (-> Bool TxHandle Int))
      (define good-branch [ok tx]
        (if ok
          (commit tx)
          (rollback tx)))

      (good-branch false (begin-tx 9))
    `;

    const balanced = await checkWithLinearity(balancedSource);
    expect(balanced.typeDiagnostics).toEqual([]);
    expect(balanced.linearDiagnostics).toEqual([]);
    expect(await evalTree(balancedSource)).toBe(-9);
    expect(evalVM(balancedSource)).toBe(-9);
  });

  test("5. :affine token allows 0 or 1 uses, rejects 2 uses (linear/already-consumed)", async () => {
    const affinePrelude = `
      (type :affine Token (Tagged (Tok String)))

      (: consume-token (-> Token String))
      (define consume-token [tok]
        (match tok
          (Tok s) s))
    `;

    // 0 uses (dropping an :affine value is allowed)
    const zeroUses = await checkWithLinearity(`
      ${affinePrelude}
      (: drop-token (-> Token Int))
      (define drop-token [tok]
        42)
    `);
    expect(zeroUses.typeDiagnostics).toEqual([]);
    expect(zeroUses.linearDiagnostics).toEqual([]);

    // 1 use (consuming once is allowed, even in only one branch of if)
    const oneUse = await checkWithLinearity(`
      ${affinePrelude}
      (: maybe-use (-> Bool Token String))
      (define maybe-use [flag tok]
        (if flag
          (consume-token tok)
          "skipped"))
      (maybe-use true (Tok "secret"))
    `);
    expect(oneUse.typeDiagnostics).toEqual([]);
    expect(oneUse.linearDiagnostics).toEqual([]);
    expect(await evalTree(`
      ${affinePrelude}
      (: maybe-use (-> Bool Token String))
      (define maybe-use [flag tok]
        (if flag
          (consume-token tok)
          "skipped"))
      (maybe-use true (Tok "secret"))
    `)).toBe("secret");

    // 2 uses (use-after-consume is rejected)
    const twoUses = await checkWithLinearity(`
      ${affinePrelude}
      (: double-use (-> Token String))
      (define double-use [tok]
        (let [a (consume-token tok)
              b (consume-token tok)]
          a))
    `);
    expect(twoUses.typeDiagnostics).toEqual([]);
    expect(twoUses.linearDiagnostics).toHaveLength(1);
    expect(twoUses.linearDiagnostics[0]!.code).toBe("linear/already-consumed");
    expect(twoUses.linearDiagnostics[0]!.details?.variable).toBe("tok");
    expect(twoUses.linearDiagnostics[0]!.details?.qualifier).toBe("affine");
  });

  test("6. closure capturing linear handle is rejected with linear/closure-capture", async () => {
    const source = `
      ${LINEAR_ORDER_AND_TX}

      (: escape-tx (-> TxHandle (-> Int Int)))
      (define escape-tx [tx]
        (fn [n] (+ n (commit tx))))
    `;

    const checked = await checkWithLinearity(source);
    expect(checked.typeDiagnostics).toEqual([]);
    expect(checked.linearDiagnostics).toHaveLength(1);
    expect(checked.linearDiagnostics[0]!.code).toBe("linear/closure-capture");
    expect(checked.linearDiagnostics[0]!.details?.variable).toBe("tx");
    expect(checked.linearDiagnostics[0]!.details?.typeName).toBe("TxHandle");
    expect(checked.linearDiagnostics[0]!.details?.qualifier).toBe("linear");
  });

  test("7. (Opaque) linear handles are nominal, typecheck cleanly, and enforce linearity", async () => {
    const hostBuiltins = (name: string): Type.SchemeType | undefined => {
      if (name === "open-tx") return mono(fnType([tNil], TCon("TxHandle")));
      if (name === "close-tx") return mono(fnType([TCon("TxHandle")], tNil));
      if (name === "open-file") return mono(fnType([tStr], TCon("FileHandle")));
      return undefined;
    };

    // Valid open + close
    const valid = await checkWithLinearity(
      `
        (type :linear TxHandle (Opaque))
        (type :linear FileHandle (Opaque))

        (let [tx (open-tx nil)]
          (close-tx tx))
      `,
      hostBuiltins,
    );
    expect(valid.typeDiagnostics).toEqual([]);
    expect(valid.linearDiagnostics).toEqual([]);

    // Dropped opaque linear handle -> linear/unconsumed
    const dropped = await checkWithLinearity(
      `
        (type :linear TxHandle (Opaque))
        (let [tx (open-tx nil)]
          nil)
      `,
      hostBuiltins,
    );
    expect(dropped.typeDiagnostics).toEqual([]);
    expect(dropped.linearDiagnostics).toHaveLength(1);
    expect(dropped.linearDiagnostics[0]!.code).toBe("linear/unconsumed");

    // Distinct opaque types cannot unify with each other
    await expect(
      checkWithLinearity(
        `
          (type :linear TxHandle (Opaque))
          (type :linear FileHandle (Opaque))
          (let [f (open-file "a.txt")]
            (close-tx f))
        `,
        hostBuiltins,
      ),
    ).rejects.toThrow();
  });

  test("8. shadowing linear bindings in nested let works cleanly", async () => {
    const source = `
      ${LINEAR_ORDER_AND_TX}

      (: pipeline (-> (Order Draft) (Order Shipped)))
      (define pipeline [o]
        (let [o (pay o "rcpt_99")]
          (let [o (ship o "1Z123")]
            o)))

      (pipeline (DraftOrder {:id 3 :total 25}))
    `;

    const checked = await checkWithLinearity(source);
    expect(checked.typeDiagnostics).toEqual([]);
    expect(checked.linearDiagnostics).toEqual([]);
    expect(checked.type).toBe("Order<Shipped>");
  });

  test("9. cond and match branches enforce branch agreement and wildcard drop rejection", async () => {
    // cond: all branches consume tx -> valid
    const condValid = await checkWithLinearity(`
      ${LINEAR_ORDER_AND_TX}

      (: route-tx (-> Int TxHandle Int))
      (define route-tx [code tx]
        (cond
          (= code 0) (commit tx)
          (= code 1) (rollback tx)
          :else (commit tx)))
    `);
    expect(condValid.typeDiagnostics).toEqual([]);
    expect(condValid.linearDiagnostics).toEqual([]);

    // cond: one branch forgets to consume tx -> linear/branch-mismatch
    const condMismatch = await checkWithLinearity(`
      ${LINEAR_ORDER_AND_TX}

      (: bad-route (-> Int TxHandle Int))
      (define bad-route [code tx]
        (cond
          (= code 0) (commit tx)
          (= code 1) (rollback tx)
          :else 0))
    `);
    expect(condMismatch.typeDiagnostics).toEqual([]);
    expect(condMismatch.linearDiagnostics).toHaveLength(1);
    expect(condMismatch.linearDiagnostics[0]!.code).toBe("linear/branch-mismatch");

    // match on non-linear enum with branch mismatch on tx
    const matchMismatch = await checkWithLinearity(`
      ${LINEAR_ORDER_AND_TX}
      (type Decision (Tagged Commit Abort Ignore))

      (: handle-tx (-> Decision TxHandle Int))
      (define handle-tx [d tx]
        (match d
          Commit (commit tx)
          Abort (rollback tx)
          Ignore 0))
    `);
    expect(matchMismatch.typeDiagnostics).toEqual([]);
    expect(matchMismatch.linearDiagnostics).toHaveLength(1);
    expect(matchMismatch.linearDiagnostics[0]!.code).toBe("linear/branch-mismatch");

    // match wildcard `_` dropping a linear value -> linear/unconsumed
    const wildcardDrop = await checkWithLinearity(`
      ${LINEAR_ORDER_AND_TX}

      (: discard-tx (-> TxHandle Int))
      (define discard-tx [tx]
        (match tx
          _ 0))
    `);
    expect(wildcardDrop.typeDiagnostics).toEqual([]);
    expect(wildcardDrop.linearDiagnostics).toHaveLength(1);
    expect(wildcardDrop.linearDiagnostics[0]!.code).toBe("linear/unconsumed");
  });

  test("10. generic container Option<TxHandle> propagates linearity into match pattern bindings", async () => {
    const droppedPayload = await checkWithLinearity(`
      ${LINEAR_ORDER_AND_TX}
      (type (Maybe a) (Tagged (Just a) Nothing))

      (: bad-unwrap (-> (Maybe TxHandle) Int))
      (define bad-unwrap [m]
        (match m
          (Just tx) 1
          Nothing 0))
    `);
    expect(droppedPayload.typeDiagnostics).toEqual([]);
    expect(droppedPayload.linearDiagnostics).toHaveLength(1);
    expect(droppedPayload.linearDiagnostics[0]!.code).toBe("linear/unconsumed");
    expect(droppedPayload.linearDiagnostics[0]!.details?.variable).toBe("tx");

    const consumedPayload = await checkWithLinearity(`
      ${LINEAR_ORDER_AND_TX}
      (type (Maybe a) (Tagged (Just a) Nothing))

      (: good-unwrap (-> (Maybe TxHandle) Int))
      (define good-unwrap [m]
        (match m
          (Just tx) (commit tx)
          Nothing 0))
    `);
    expect(consumedPayload.typeDiagnostics).toEqual([]);
    expect(consumedPayload.linearDiagnostics).toEqual([]);
  });

  test("11. do! effect bindings unwrap Effect<TxHandle> and enforce linearity", async () => {
    const effectBuiltins = (name: string): Type.SchemeType | undefined => {
      const effTx = Type.TApp(TCon("Effect"), [
        TCon("TxHandle"),
        Type.TApp(TCon("ErrorSet"), []),
        Type.TApp(TCon("RequirementSet"), []),
      ]);
      const effUnit = Type.TApp(TCon("Effect"), [
        tNil,
        Type.TApp(TCon("ErrorSet"), []),
        Type.TApp(TCon("RequirementSet"), []),
      ]);
      if (name === "acquire-tx") return mono(fnType([tNil], effTx));
      if (name === "commit-tx") return mono(fnType([TCon("TxHandle")], effUnit));
      if (name === "noop") return mono(fnType([tNil], effUnit));
      return undefined;
    };

    const valid = await checkWithLinearity(
      `
        (type :linear TxHandle (Opaque))
        (do! [tx (acquire-tx nil)]
          (commit-tx tx))
      `,
      effectBuiltins,
    );
    expect(valid.typeDiagnostics).toEqual([]);
    expect(valid.linearDiagnostics).toEqual([]);

    const dropped = await checkWithLinearity(
      `
        (type :linear TxHandle (Opaque))
        (do! [tx (acquire-tx nil)]
          (noop nil))
      `,
      effectBuiltins,
    );
    expect(dropped.typeDiagnostics).toEqual([]);
    expect(dropped.linearDiagnostics).toHaveLength(1);
    expect(dropped.linearDiagnostics[0]!.code).toBe("linear/unconsumed");
    expect(dropped.linearDiagnostics[0]!.details?.variable).toBe("tx");
  });

  test("12. extractLinearTypeQualifiers recognizes :linear and :affine declarations", async () => {
    const exprs = await Effect.runPromise(
      parseManyToSExpr(`
        (type :linear (Order s) (Tagged (DraftOrder Int :returns (Order Draft))))
        (type :linear TxHandle (Opaque))
        (type :affine Token String)
        (type Plain Int)
      `),
    );
    const qualifiers = extractLinearTypeQualifiers(exprs);
    expect(qualifiers.get("Order")).toBe("linear");
    expect(qualifiers.get("TxHandle")).toBe("linear");
    expect(qualifiers.get("Token")).toBe("affine");
    expect(qualifiers.has("Plain")).toBe(false);
  });
});
