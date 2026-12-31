import { diagnosticTypePrinter } from "./diagnostic-types.js";
/**
 * Type class system: instance resolution, coherence checking, and constraint solving.
 *
 * Supports:
 *   - Single-parameter and multi-parameter type classes
 *   - Higher-kinded type parameters (e.g., Functor f where f : * -> *)
 *   - Super class constraints (e.g., Eq a => Ord a)
 *   - Instance resolution with backtracking and depth limit
 *   - Overlap detection
 */
import { Effect, Ref } from "effect";
import { ftvType, TApp, TCon, type Type, type Constraint } from "./types.js";
import { applyType, emptySubst, type Subst } from "./substitution.js";
import { unify } from "./unify.js";
import { generalize } from "./scheme-ops.js";
import { canonicalSchemeDigest } from "./scc-memo.js";
import {
  InferContext,
  type BindingConstraintInfo,
  type ClassInfo,
  type ConstraintEvidence,
  type EvidenceMap,
  type InferContextService,
  type InstanceInfo,
} from "./context.js";
import type { Origin } from "./errors.js";
import { InferenceError } from "./errors.js";

// ---------------------------------------------------------------------------
// Instance resolution
// ---------------------------------------------------------------------------

const MAX_RESOLUTION_DEPTH = 20;

/**
 * Attempt to match a type against an instance head using one-way matching.
 * Returns a substitution mapping instance variables to concrete types,
 * or undefined if no match.
 */
function matchType(pattern: Type, target: Type): Map<string, Type> | undefined {
  const result = new Map<string, Type>();

  function go(p: Type, t: Type): boolean {
    if (p._tag === "TVar") {
      const existing = result.get(p.id);
      if (existing) {
        return typesEqual(existing, t);
      }
      result.set(p.id, t);
      return true;
    }
    if (p._tag === "TCon" && t._tag === "TCon") {
      return p.name === t.name;
    }
    if (p._tag === "TFun" && t._tag === "TFun") {
      return (
        go(p.arg, t.arg) &&
        go(p.res, t.res) &&
        (p.rest && t.rest ? go(p.rest, t.rest) : p.rest === t.rest)
      );
    }
    if (p._tag === "TVariadic" && t._tag === "TVariadic") {
      return go(p.rest, t.rest) && go(p.res, t.res);
    }
    if (p._tag === "TApp" && t._tag === "TApp") {
      if (!go(p.con, t.con)) return false;
      if (p.args.length !== t.args.length) return false;
      for (let i = 0; i < p.args.length; i++) {
        if (!go(p.args[i]!, t.args[i]!)) return false;
      }
      return true;
    }
    return false;
  }

  return go(pattern, target) ? result : undefined;
}

function typesEqual(a: Type, b: Type): boolean {
  if (a._tag !== b._tag) return false;
  switch (a._tag) {
    case "TVar":
      return b._tag === "TVar" && a.id === b.id;
    case "TCon":
      return b._tag === "TCon" && a.name === b.name;
    case "TFun":
      return (
        b._tag === "TFun" &&
        typesEqual(a.arg, b.arg) &&
        typesEqual(a.res, b.res) &&
        (a.rest && b.rest ? typesEqual(a.rest, b.rest) : a.rest === b.rest)
      );
    case "TVariadic":
      return b._tag === "TVariadic" && typesEqual(a.rest, b.rest) && typesEqual(a.res, b.res);
    case "TApp":
      if (b._tag !== "TApp") return false;
      if (!typesEqual(a.con, b.con)) return false;
      if (a.args.length !== b.args.length) return false;
      return a.args.every((arg, i) => typesEqual(arg, b.args[i]!));
    case "TRow":
    case "TVariant":
      return false; // Row equality is complex, skip for now
    case "TMatch":
      return (
        b._tag === "TMatch" &&
        a.paramName === b.paramName &&
        a.arms.length === b.arms.length &&
        a.arms.every((arm, i) => arm.pattern === b.arms[i]!.pattern && typesEqual(arm.type, b.arms[i]!.type))
      );
  }
}

/** An in-scope dictionary parameter (from a conditional instance or constrained definition). */
export interface AmbientConstraintParam {
  readonly ownerNodeId: string;
  readonly paramIndex: number;
  readonly constraint: Constraint;
}

export interface ResolvedConstraintResult {
  readonly deferred: readonly Constraint[];
  /** Witness tree when the constraint was satisfied; undefined if deferred. */
  readonly evidence?: ConstraintEvidence | undefined;
}

function constraintsEqual(
  className: string,
  args: readonly Type[],
  targetClass: string,
  targetArgs: readonly Type[],
): boolean {
  if (className !== targetClass || args.length !== targetArgs.length) return false;
  for (let i = 0; i < args.length; i++) {
    if (!typesEqual(args[i]!, targetArgs[i]!)) return false;
  }
  return true;
}

/**
 * Search `ambient` dictionary parameters (directly or via transitive `:extends`
 * superclass projections) for a witness satisfying `constraint`.
 */
export function findAmbientEvidence(
  constraint: Constraint,
  ambient: readonly AmbientConstraintParam[],
  classRegistry: ReadonlyMap<string, ClassInfo>,
): ConstraintEvidence | undefined {
  // 1. Prefer direct match (zero superclass projections).
  for (const param of ambient) {
    if (
      constraintsEqual(
        param.constraint.className,
        param.constraint.args,
        constraint.className,
        constraint.args,
      )
    ) {
      return {
        kind: "param",
        ownerNodeId: param.ownerNodeId,
        paramIndex: param.paramIndex,
        className: constraint.className,
        constraintArgs: constraint.args,
      };
    }
  }

  // 2. BFS along `:extends` superclass chains from each ambient parameter.
  for (const param of ambient) {
    const visited = new Set<string>([param.constraint.className]);
    const queue: Array<{ readonly cur: Constraint; readonly path: readonly string[] }> = [
      { cur: param.constraint, path: [] },
    ];
    while (queue.length > 0) {
      const { cur, path } = queue.shift()!;
      const info = classRegistry.get(cur.className);
      if (!info || info.supers.length === 0) continue;
      const superTvars = new Map<string, Type>();
      for (let i = 0; i < info.typeParams.length && i < cur.args.length; i++) {
        superTvars.set(`__class_${info.name}_${info.typeParams[i]!.name}`, cur.args[i]!);
      }
      const superSub: Subst = { tvars: superTvars, rvars: new Map(), evars: new Map() };
      for (const sc of info.supers) {
        const instantiated: Constraint = {
          className: sc.className,
          args: sc.args.map((a) => applyType(superSub, a)),
        };
        const nextPath = [...path, sc.className];
        if (
          constraintsEqual(
            instantiated.className,
            instantiated.args,
            constraint.className,
            constraint.args,
          )
        ) {
          return {
            kind: "param",
            ownerNodeId: param.ownerNodeId,
            paramIndex: param.paramIndex,
            className: constraint.className,
            constraintArgs: constraint.args,
            superclassPath: nextPath,
          };
        }
        if (!visited.has(sc.className)) {
          visited.add(sc.className);
          queue.push({ cur: instantiated, path: nextPath });
        }
      }
    }
  }

  return undefined;
}

/** Collect distinct free type variable IDs across `args` in deterministic traversal order. */
export function orderedTypeArgVars(args: readonly Type[]): readonly string[] {
  const vars = new Set<string>();
  for (const arg of args) ftvType(arg, vars);
  return [...vars];
}

/**
 * Resolve a single constraint by searching ambient parameters and the instance
 * registry, returning both any deferred sub-constraints and the evidence tree
 * witnessing which instance (with its context and superclass witnesses) or
 * ambient dictionary parameter satisfied it.
 */
export function resolveConstraintWithEvidence(
  constraint: Constraint,
  origin: Origin,
  depth: number = 0,
  ambient: readonly AmbientConstraintParam[] = [],
): Effect.Effect<ResolvedConstraintResult, InferenceError, InferContext> {
  return Effect.gen(function* () {
    if (depth > MAX_RESOLUTION_DEPTH) {
      const ctx = yield* InferContext;
      return yield* ctx.fail(origin, {
        code: "typecheck/instance-depth", message: `Instance resolution depth exceeded for ${constraint.className}`,
      });
    }

    const ctx = yield* InferContext;
    const s = yield* Ref.get(ctx.subst);
    const resolvedArgs = constraint.args.map((a) => applyType(s, a));
    const resolvedConstraint: Constraint = { className: constraint.className, args: resolvedArgs };
    const classReg = yield* Ref.get(ctx.classRegistry);

    if (ambient.length > 0) {
      const resolvedAmbient: AmbientConstraintParam[] = ambient.map((p) => ({
        ...p,
        constraint: {
          className: p.constraint.className,
          args: p.constraint.args.map((a) => applyType(s, a)),
        },
      }));
      const hit = findAmbientEvidence(resolvedConstraint, resolvedAmbient, classReg);
      if (hit) {
        return { deferred: [], evidence: hit };
      }
    }

    // Check if any arg is still a unification variable — defer resolution
    for (const arg of resolvedArgs) {
      if (arg._tag === "TVar") {
        // Can't resolve yet — return as-is (deferred constraint)
        return { deferred: [resolvedConstraint] };
      }
    }

    const registry = yield* Ref.get(ctx.instanceRegistry);
    const instances = registry.get(constraint.className) ?? [];
    const classInfo = classReg.get(constraint.className);

    for (let instIdx = 0; instIdx < instances.length; instIdx++) {
      const inst = instances[instIdx]!;
      // Try to match instance args against resolved constraint args
      if (inst.args.length !== resolvedArgs.length) continue;

      let match: Map<string, Type> | undefined = new Map();
      let matched = true;
      for (let i = 0; i < inst.args.length; i++) {
        const m = matchType(inst.args[i]!, resolvedArgs[i]!);
        if (!m) {
          matched = false;
          break;
        }
        // Merge matches
        for (const [k, v] of m) {
          const existing = match.get(k);
          if (existing && !typesEqual(existing, v)) {
            matched = false;
            break;
          }
          match.set(k, v);
        }
        if (!matched) break;
      }

      if (matched && match) {
        // Apply the match to instance constraints to get context sub-constraints
        const sub: Subst = { tvars: match, rvars: new Map(), evars: new Map() };
        const contextConstraints: Constraint[] = inst.constraints.map((c) => ({
          className: c.className,
          args: c.args.map((a) => applyType(sub, a)),
        }));

        // Enforce superclass obligations at the resolved constraint arguments.
        const superConstraints: Constraint[] = [];
        if (classInfo && classInfo.supers.length > 0) {
          const superTvars = new Map<string, Type>();
          for (let i = 0; i < classInfo.typeParams.length && i < resolvedArgs.length; i++) {
            superTvars.set(
              `__class_${classInfo.name}_${classInfo.typeParams[i]!.name}`,
              resolvedArgs[i]!,
            );
          }
          const superSub: Subst = { tvars: superTvars, rvars: new Map(), evars: new Map() };
          for (const sc of classInfo.supers) {
            superConstraints.push({
              className: sc.className,
              args: sc.args.map((a) => applyType(superSub, a)),
            });
          }
        }

        // Recursively resolve context and superclass sub-constraints, preserving evidence trees.
        const allDeferred: Constraint[] = [];
        const contextEvidence: ConstraintEvidence[] = [];
        let complete = true;
        for (const cc of contextConstraints) {
          const res = yield* resolveConstraintWithEvidence(cc, origin, depth + 1, ambient);
          allDeferred.push(...res.deferred);
          if (res.evidence) contextEvidence.push(res.evidence);
          else complete = false;
        }
        const superclassEvidence: ConstraintEvidence[] = [];
        for (const sc of superConstraints) {
          const res = yield* resolveConstraintWithEvidence(sc, origin, depth + 1, ambient);
          allDeferred.push(...res.deferred);
          if (res.evidence) superclassEvidence.push(res.evidence);
          else complete = false;
        }

        if (allDeferred.length === 0 && complete) {
          const instVars = orderedTypeArgVars(inst.args);
          const instanceTypeArgs = instVars.map((v) => match!.get(v)!);
          return {
            deferred: [],
            evidence: {
              kind: "instance",
              instanceId: inst.id ?? `${inst.className}#${instIdx}`,
              className: constraint.className,
              constraintArgs: resolvedArgs,
              instanceTypeArgs,
              contextEvidence,
              superclassEvidence,
            },
          };
        }
        return { deferred: allDeferred };
      }
    }

    // No matching instance found
    return yield* ctx.fail(origin, {
      code: "typecheck/missing-instance", message: `No instance found for ${constraint.className} ${resolvedArgs.map(diagnosticTypePrinter()).join(" ")}`,
    });
  });
}

/**
 * Resolve a single constraint by searching the instance registry.
 * Returns the required sub-constraints (from the instance's context).
 *
 * For example, resolving `Eq (List a)` might find:
 *   instance Eq a => Eq (List a)
 * which returns the sub-constraint `Eq a`.
 */
export function resolveConstraint(
  constraint: Constraint,
  origin: Origin,
  depth: number = 0,
): Effect.Effect<readonly Constraint[], InferenceError, InferContext> {
  return Effect.map(resolveConstraintWithEvidence(constraint, origin, depth), (r) => r.deferred);
}

/** Apply `subst` to every `Type` occurring inside a `ConstraintEvidence` tree. */
export function zonkConstraintEvidence(subst: Subst, ev: ConstraintEvidence): ConstraintEvidence {
  if (ev.kind === "param") {
    return {
      ...ev,
      constraintArgs: ev.constraintArgs.map((a) => applyType(subst, a)),
    };
  }
  return {
    ...ev,
    constraintArgs: ev.constraintArgs.map((a) => applyType(subst, a)),
    instanceTypeArgs: ev.instanceTypeArgs.map((a) => applyType(subst, a)),
    contextEvidence: ev.contextEvidence.map((c) => zonkConstraintEvidence(subst, c)),
    superclassEvidence: ev.superclassEvidence.map((s) => zonkConstraintEvidence(subst, s)),
  };
}

/** Apply `subst` to all types inside an `EvidenceMap`. */
export function zonkEvidenceMap(subst: Subst, raw: EvidenceMap): EvidenceMap {
  const hasSubst = subst.tvars.size > 0 || subst.rvars.size > 0 || subst.evars.size > 0;
  if (!hasSubst) {
    return {
      sites: new Map([...raw.sites].map(([k, v]) => [k, [...v]])),
      bindings: new Map(raw.bindings),
      instanceSupers: new Map([...raw.instanceSupers].map(([k, v]) => [k, [...v]])),
    };
  }
  const sites = new Map<string, readonly ConstraintEvidence[]>();
  for (const [k, list] of raw.sites) {
    sites.set(
      k,
      list.map((ev) => (ev ? zonkConstraintEvidence(subst, ev) : ev)),
    );
  }
  const bindings = new Map<string, BindingConstraintInfo>();
  for (const [k, info] of raw.bindings) {
    bindings.set(k, {
      ...info,
      constraints: info.constraints.map((c) => ({
        className: c.className,
        args: c.args.map((a) => applyType(subst, a)),
      })),
      ...(info.instanceArgs
        ? { instanceArgs: info.instanceArgs.map((a) => applyType(subst, a)) }
        : {}),
    });
  }
  const instanceSupers = new Map<string, readonly ConstraintEvidence[]>();
  for (const [k, list] of raw.instanceSupers) {
    instanceSupers.set(
      k,
      list.map((ev) => zonkConstraintEvidence(subst, ev)),
    );
  }
  return { sites, bindings, instanceSupers };
}

/** Read and zonk the `EvidenceMap` recorded on `ctx` with its final substitution. */
export function readZonkedEvidenceMap(
  ctx: InferContextService,
  subst: Subst,
): Effect.Effect<EvidenceMap> {
  return Effect.gen(function* () {
    const sites = yield* Ref.get(ctx.constraintEvidence);
    const bindings = yield* Ref.get(ctx.bindingConstraints);
    const instanceSupers = yield* Ref.get(ctx.instanceSupers);
    return zonkEvidenceMap(subst, { sites, bindings, instanceSupers });
  });
}


/**
 * Resolve all constraints, returning any that couldn't be resolved
 * (deferred due to unresolved type variables).
 */
export function resolveConstraints(
  constraints: readonly Constraint[],
  origin: Origin,
): Effect.Effect<readonly Constraint[], InferenceError, InferContext> {
  return Effect.gen(function* () {
    const deferred: Constraint[] = [];
    for (const c of constraints) {
      const remaining = yield* resolveConstraint(c, origin);
      deferred.push(...remaining);
    }
    return deferred;
  });
}

/** Compare the whole head up to renaming, preserving repeated variables. */
export function sameInstanceHead(left: readonly Type[], right: readonly Type[]): boolean {
  const key = (args: readonly Type[]) =>
    canonicalSchemeDigest(generalize(new Map(), TApp(TCon("Head"), args)));
  return key(left) === key(right);
}

/** Contexts are obligations after selection, so only heads can disambiguate instances. */
export function checkCoherence(
  className: string,
  newArgs: readonly Type[],
  origin: Origin = { nodeId: "", span: { start: 0, end: 0 }, kind: "instance" },
  replacing?: InstanceInfo,
): Effect.Effect<void, InferenceError, InferContext> {
  return Effect.gen(function* () {
    const ctx = yield* InferContext;
    const registry = yield* Ref.get(ctx.instanceRegistry);
    const existing = registry.get(className) ?? [];

    for (const inst of existing) {
      if (inst === replacing || inst.args.length !== newArgs.length) continue;

      // Each declaration has fresh variables. Share one substitution across all
      // arguments, but never let a trial specialize either declaration or its evidence.
      const trial = Effect.forEach(inst.args, (arg, i) => unify(arg, newArgs[i]!, origin), { discard: true });
      const subst = yield* Ref.make(emptySubst);
      const result = yield* Effect.result(Effect.provideService(trial, InferContext, { ...ctx, subst }));
      if (result._tag === "Failure") continue;

      const head = (args: readonly Type[]) => `${className} ${args.map(diagnosticTypePrinter()).join(" ")}`;
      const first = head(inst.args);
      return yield* Effect.fail(new InferenceError({
        origin,
        details: { code: "typecheck/overlapping-instance" },
        message: `Instance ${head(newArgs)} overlaps with earlier instance ${first}`,
        related: inst.span ? [{ message: `First instance ${first} declared here`, span: inst.span }] : undefined,
      }));
    }
  });
}
