import { checkExpr } from "./check-expr.js";
/**
 * Inference for let-bindings and top-level definitions (define).
 */
import { Effect, Ref } from "effect";
import type { Type, Row } from "./types.js";
import { mono } from "./types.js";
import { applyType, applyEnv, type TypeEnv } from "./substitution.js";
import { assignType } from "./assign.js";
import { unify } from "./unify.js";
import { InferContext } from "./context.js";
import { InferenceError } from "./errors.js";
import type { CoreExpr, TypeExpr } from "./core-expr.js";
import { inferLam, originOf, typeExprToType } from "./infer-core.js";
import { generalize, generalizeBinding } from "./scheme-ops.js";

/** Collect type variable names annotated with `(Numeric v)` in a signature. */
function collectNumericTypeVars(te: TypeExpr, out: Set<string> = new Set()): Set<string> {
  switch (te._tag) {
    case "TESym":
      return out;
    case "TEFun":
      for (const p of te.params) collectNumericTypeVars(p, out);
      collectNumericTypeVars(te.ret, out);
      return out;
    case "TEApp":
      if (te.con._tag === "TESym" && te.con.name === "Numeric" && te.args.length === 1 && te.args[0]?._tag === "TESym") {
        out.add(te.args[0].name);
      }
      collectNumericTypeVars(te.con, out);
      for (const a of te.args) collectNumericTypeVars(a, out);
      return out;
    case "TERow":
      for (const f of te.fields) collectNumericTypeVars(f.type, out);
      return out;
    case "TERowOp":
      for (const op of te.operands) collectNumericTypeVars(op, out);
      return out;
    case "TEVariant":
      for (const c of te.cases) if (c.payload) collectNumericTypeVars(c.payload, out);
      return out;
    case "TEMatch":
      for (const arm of te.arms) collectNumericTypeVars(arm.type, out);
      return out;
  }
}

/**
 * Common type for the recursive inferExpr callback.
 */
export type InferFn = (
  env: TypeEnv,
  expr: CoreExpr,
) => Effect.Effect<Type, InferenceError, InferContext>;

// ---------------------------------------------------------------------------
// Let (with let-polymorphism)
// ---------------------------------------------------------------------------

export const inferLet = (
  env: TypeEnv,
  expr: CoreExpr & { _tag: "Let" },
  inferExpr: InferFn,
  expected?: Type,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    let letEnv = new Map(env);

    for (const binding of expr.bindings) {
      const pendingStart = (yield* Ref.get(ctx.pendingConstraints)).length;
      const s = yield* Ref.get(ctx.subst);
      const envN = applyEnv(s, letEnv);
      const bindT = yield* inferExpr(envN, binding.expr);
      const sAfter = yield* Ref.get(ctx.subst);
      const genEnv = applyEnv(sAfter, letEnv);
      const boundType = applyType(sAfter, bindT);
      const pending = yield* Ref.get(ctx.pendingConstraints);
      const normalizedPending = pending.map((pendingConstraint) => ({
        ...pendingConstraint,
        constraint: {
          className: pendingConstraint.constraint.className,
          args: pendingConstraint.constraint.args.map((arg) => applyType(sAfter, arg)),
        },
      }));
      yield* Ref.set(ctx.pendingConstraints, normalizedPending);
      const scheme = yield* generalizeBinding(genEnv, boundType, pendingStart, {
        id: binding.id,
        name: binding.name,
      });
      letEnv = applyEnv(sAfter, letEnv);
      letEnv.set(binding.name, {...scheme,declaration:binding.expr.span});
    }

    const s = yield* Ref.get(ctx.subst);
    const bodyEnv = applyEnv(s, letEnv);
    const bodyT = expected
      ? yield* checkExpr(bodyEnv, expr.body, applyType(s, expected))
      : yield* inferExpr(bodyEnv, expr.body);
    const sFinal = yield* Ref.get(ctx.subst);
    return applyType(sFinal, bodyT);
  });

// ---------------------------------------------------------------------------
// Def (top-level definition with recursive binding)
// ---------------------------------------------------------------------------

export const inferDef = (
  env: TypeEnv,
  expr: CoreExpr & { _tag: "Def" },
  inferExpr: InferFn,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const existingBinding = env.get(expr.name);
    const existingMonoType =
      existingBinding &&
      existingBinding.tvars.length === 0 &&
      existingBinding.rvars.length === 0 &&
      existingBinding.evars.length === 0 &&
      existingBinding.constraints.length === 0
        ? existingBinding.type
        : undefined;

    // If there's a signature, use it to constrain the type
    if (expr.signature) {
      // Convert signature to type with fresh variables
      const tvarMap = new Map<string, Type>();
      const rvarMap = new Map<string, Row>();
      const sigT = yield* typeExprToType(expr.signature, tvarMap, rvarMap);

      // Skolemize signature type variables so they behave rigidly inside the body
      // (required for sound GADT checking and local equality refinement).
      // Variables annotated with `(Numeric v)` remain TVars so `$Numeric` constraints discharge.
      const numericVars = collectNumericTypeVars(expr.signature);
      const skolemMap = new Map<string, Type>();
      for (const [varName, tv] of tvarMap) {
        if (tv._tag === "TVar" && !numericVars.has(varName)) {
          skolemMap.set(tv.id, yield* ctx.freshSkolem(varName));
        }
      }
      const rigidSigT =
        skolemMap.size > 0
          ? applyType({ tvars: skolemMap, rvars: new Map(), evars: new Map() }, sigT)
          : sigT;

      // Bind name to its polymorphic signature scheme for recursive reference
      // (enables polymorphic recursion for GADT functions such as eval-expr).
      const defEnv = new Map(env);
      const selfScheme = generalize(env, sigT);
      defEnv.set(expr.name, {
        ...selfScheme,
        declaration: expr.span,
        annotation: expr.signature.span,
      });

      // Check the expression against the rigid signature
      const exprT = yield* checkExpr(defEnv, expr.expr, rigidSigT).pipe(Effect.mapError(error =>
        new InferenceError({...error,message:error.message,origin:error.origin ?? originOf(expr,"def-signature"),related:[...(error.related ?? []),{message:"Expected type declared here",span:{sourceId:expr.signature!.span.sourceId ?? "",startOffset:expr.signature!.span.start,endOffset:expr.signature!.span.end}}]})));

      // Unify inferred type with rigid signature type
      yield* assignType(
        applyType(yield* Ref.get(ctx.subst), exprT),
        applyType(yield* Ref.get(ctx.subst), rigidSigT),
        originOf(expr, "def-signature"),
      );

      // Return un-skolemized sigT so the top-level binding generalizes its type variables
      const s = yield* Ref.get(ctx.subst);
      return applyType(s, sigT);
    }

    // No signature: standard recursive binding with fresh type var
    const placeholder = existingMonoType ?? (yield* ctx.freshTVar);
    const selfT = expr.expr._tag === "Lam" && !expr.expr.restParam
      ? { ...placeholder, arity: expr.expr.params.length } : placeholder;
    const defEnv = new Map(env);
    defEnv.set(expr.name, {...mono(selfT),declaration:expr.span});

    const exprT = yield* inferExpr(defEnv, expr.expr);

    // Unify self-reference with inferred type
    yield* unify(
      applyType(yield* Ref.get(ctx.subst), selfT),
      applyType(yield* Ref.get(ctx.subst), exprT),
      originOf(expr, "def"),
    );

    const s = yield* Ref.get(ctx.subst);
    return applyType(s, exprT);
  });
