/**
 * Scheme operations: generalize, instantiate, and related helpers.
 */
import { Effect, Ref } from "effect";
import type { Type, Scheme, Row, ERow, Constraint } from "./types.js";
import { ftvType, frvType, fevType, Scheme as mkScheme } from "./types.js";
import { applyType, freeVarsEnv, type TypeEnv, type Subst } from "./substitution.js";
import { InferContext } from "./context.js";
import type { PendingConstraint } from "./context.js";
import type { Origin } from "./errors.js";
import { InferenceError } from "./errors.js";
import { unify } from "./unify.js";
import { TCon } from "./types.js";
import { functionInputTypeVars } from "./numeric.js";

// ---------------------------------------------------------------------------
// Generalize & instantiate
// ---------------------------------------------------------------------------

export function generalize(env: TypeEnv, t: Type): Scheme {
  const envFree = freeVarsEnv(env);
  const typeTv = ftvType(t);
  const typeRv = frvType(t);
  const typeEv = fevType(t);

  const tvars: string[] = [];
  for (const v of typeTv) {
    if (!envFree.tvars.has(v)) tvars.push(v);
  }
  const rvars: string[] = [];
  for (const v of typeRv) {
    if (!envFree.rvars.has(v)) rvars.push(v);
  }
  const evars: string[] = [];
  for (const v of typeEv) {
    if (!envFree.evars.has(v)) evars.push(v);
  }
  return mkScheme(tvars, rvars, t, evars);
}

export function constraintTypeVars(pending: PendingConstraint): Set<string> {
  const vars = new Set<string>();
  for (const arg of pending.constraint.args) {
    ftvType(arg, vars);
  }
  return vars;
}

export const generalizeBinding = (
  env: TypeEnv,
  t: Type,
  pendingStart: number,
  owner?: { readonly id: string; readonly name: string },
): Effect.Effect<Scheme, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    // Only numeric variables supplied by a reusable function's inputs may
    // generalize. An otherwise ambiguous numeric value defaults to Int.
    const inputs = functionInputTypeVars(t);
    const envVars = freeVarsEnv(env).tvars;
    for (const pc of (yield* Ref.get(ctx.pendingConstraints)).slice(pendingStart)) {
      if (pc.constraint.className !== "$Numeric") continue;
      const arg = applyType(yield* Ref.get(ctx.subst), pc.constraint.args[0]!);
      if (arg._tag === "TVar" && !inputs.has(arg.id) && !envVars.has(arg.id)) yield* unify(arg, TCon("Int"), pc.origin);
    }
    const subst = yield* Ref.get(ctx.subst);
    const pending = (yield* Ref.get(ctx.pendingConstraints)).map(pc => ({...pc, constraint:{...pc.constraint, args:pc.constraint.args.map(arg => applyType(subst, arg))}}));
    yield* Ref.set(ctx.pendingConstraints, pending);
    const retainedPending = pending.slice(0, pendingStart);
    const bindingPending = pending.slice(pendingStart);
    const scheme = generalize(env, applyType(subst, t));

    if (bindingPending.length === 0 || scheme.tvars.length === 0) {
      return scheme;
    }

    const generalizedVars = new Set(scheme.tvars);
    const schemeConstraints = [];
    const typeclassConstraints: Constraint[] = [];
    const deferredPending: PendingConstraint[] = [];

    for (const pendingConstraint of bindingPending) {
      const vars = constraintTypeVars(pendingConstraint);
      const onlyGeneralizedVars = Array.from(vars).every((v) => generalizedVars.has(v));
      const usesGeneralizedVars = Array.from(vars).some((v) => generalizedVars.has(v));

      if (usesGeneralizedVars && onlyGeneralizedVars) {
        schemeConstraints.push(pendingConstraint.constraint);
        if (pendingConstraint.constraint.className !== "$Numeric") {
          const paramIndex = typeclassConstraints.length;
          typeclassConstraints.push(pendingConstraint.constraint);
          if (owner) {
            yield* ctx.recordSiteEvidence(
              pendingConstraint.origin.nodeId,
              pendingConstraint.constraintIndex ?? 0,
              {
                kind: "param",
                ownerNodeId: owner.id,
                paramIndex,
                className: pendingConstraint.constraint.className,
                constraintArgs: pendingConstraint.constraint.args,
              },
            );
          }
        }
      } else {
        deferredPending.push(pendingConstraint);
      }
    }

    if (owner && typeclassConstraints.length > 0) {
      yield* Ref.update(ctx.bindingConstraints, (m) => {
        const next = new Map(m);
        next.set(owner.id, {
          ownerNodeId: owner.id,
          name: owner.name,
          tvars: scheme.tvars,
          constraints: typeclassConstraints,
        });
        return next;
      });
    }

    if (deferredPending.length !== bindingPending.length) {
      yield* Ref.set(ctx.pendingConstraints, [...retainedPending, ...deferredPending]);
    }

    return schemeConstraints.length === 0 ? scheme : { ...scheme, constraints: schemeConstraints };
  });

export const instantiate = (scheme: Scheme): Effect.Effect<Type, never, InferContext> =>
  Effect.gen(function* () {
    if (scheme.tvars.length === 0 && scheme.rvars.length === 0 && scheme.evars.length === 0)
      return scheme.type;

    const ctx = yield* InferContext;
    const tSub = new Map<string, Type>();
    for (const v of scheme.tvars) {
      tSub.set(v, yield* ctx.freshTVar);
    }
    const rSub = new Map<string, Row>();
    for (const v of scheme.rvars) {
      rSub.set(v, yield* ctx.freshRowVar);
    }
    const eSub = new Map<string, ERow>();
    for (const v of scheme.evars) {
      eSub.set(v, yield* ctx.freshEVar);
    }

    return applyType({ tvars: tSub, rvars: rSub, evars: eSub }, scheme.type);
  });

/**
 * Instantiate a scheme AND push its constraints (with fresh vars applied)
 * onto the pending constraints list for later discharge.
 */
export const instantiateWithConstraints = (
  scheme: Scheme,
  origin: Origin,
): Effect.Effect<Type, never, InferContext> =>
  Effect.gen(function* () {
    if (
      scheme.tvars.length === 0 &&
      scheme.rvars.length === 0 &&
      scheme.evars.length === 0 &&
      scheme.constraints.length === 0
    )
      return scheme.type;

    const ctx = yield* InferContext;
    const tSub = new Map<string, Type>();
    for (const v of scheme.tvars) {
      tSub.set(v, yield* ctx.freshTVar);
    }
    const rSub = new Map<string, Row>();
    for (const v of scheme.rvars) {
      rSub.set(v, yield* ctx.freshRowVar);
    }
    const eSub = new Map<string, ERow>();
    for (const v of scheme.evars) {
      eSub.set(v, yield* ctx.freshEVar);
    }

    const sub: Subst = { tvars: tSub, rvars: rSub, evars: eSub };

    // Push constraints with fresh vars applied, indexing non-`$Numeric` typeclass
    // obligations 0..k-1 so recorded site evidence aligns with callee dict params.
    if (scheme.constraints.length > 0) {
      let tcIndex = 0;
      const freshConstraints: PendingConstraint[] = scheme.constraints.map((c) => {
        const constraintIndex = c.className === "$Numeric" ? undefined : tcIndex++;
        return {
          constraint: {
            className: c.className,
            args: c.args.map((a) => applyType(sub, a)),
          },
          origin,
          ...(constraintIndex !== undefined ? { constraintIndex } : {}),
        };
      });
      yield* Ref.update(ctx.pendingConstraints, (list) => [...list, ...freshConstraints]);
    }

    return applyType(sub, scheme.type);
  });
