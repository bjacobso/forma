/**
 * Linear & Affine Capability Types (`:linear` / `:affine`) + Typestate Checker.
 *
 * Self-contained, 100% browser-safe static analysis pass over lowered `CoreExpr`s
 * (paired with `TypeEnv`, optional `NodeTypeMap`, and raw `SExpr` declarations):
 *
 * - `:linear` types must be consumed **exactly once** on every execution path.
 * - `:affine` types may be consumed **at most once** (dropping is permitted).
 *
 * Diagnostics emitted:
 * - `linear/already-consumed`: use-after-consume of a `:linear` or `:affine` binding.
 * - `linear/unconsumed`: exiting a scope without consuming a `:linear` binding.
 * - `linear/branch-mismatch`: consuming a `:linear` binding in some branches of
 *   `if` / `cond` / `match` but not others.
 * - `linear/closure-capture`: capturing a `:linear` (or `:affine`) binding inside
 *   a multi-shot `fn` closure.
 */

import type { SExpr } from "../reader/types.js";
import type { CoreExpr, Span, TypeExpr } from "./core-expr.js";
import type { Subst, TypeEnv } from "./substitution.js";
import { applyType } from "./substitution.js";
import type { Type } from "./types.js";

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export type LinearityQualifier = "linear" | "affine";

export type LinearityDiagnosticCode =
  | "linear/already-consumed"
  | "linear/unconsumed"
  | "linear/branch-mismatch"
  | "linear/closure-capture";

export interface LinearityDiagnostic {
  readonly code: LinearityDiagnosticCode;
  readonly message: string;
  readonly span: Span;
  readonly severity: "error";
  readonly source: "linear";
  readonly help?: string | undefined;
  readonly details?: {
    readonly variable: string;
    readonly typeName?: string | undefined;
    readonly qualifier: LinearityQualifier;
    readonly firstUseSpan?: Span | undefined;
    readonly declarationSpan?: Span | undefined;
  } | undefined;
}

export interface CheckLinearityOptions {
  /** Raw surface SExprs (used to extract `:linear` / `:affine` type qualifiers). */
  readonly rawExprs?: readonly SExpr[] | undefined;
  /** Explicit map of type name -> qualifier (merged with qualifiers from `rawExprs`). */
  readonly qualifiers?: ReadonlyMap<string, LinearityQualifier> | undefined;
  /** Inferred node types from `InferContext.nodeTypes`. */
  readonly nodeTypes?: ReadonlyMap<string, Type> | undefined;
  /** Optional substitution to resolve unification variables in `nodeTypes` / `typeEnv`. */
  readonly subst?: Subst | undefined;
}

// ---------------------------------------------------------------------------
// Extracting Qualifiers from Raw Surface SExprs
// ---------------------------------------------------------------------------

/**
 * Scan raw surface `SExpr`s for `(type :linear Name ...)` / `(type :linear (Name a ...) ...)`
 * and `(type :affine Name ...)` / `(type :affine (Name a ...) ...)` declarations.
 */
export function extractLinearTypeQualifiers(
  rawExprs: readonly SExpr[],
): Map<string, LinearityQualifier> {
  const qualifiers = new Map<string, LinearityQualifier>();
  for (const expr of rawExprs) {
    if (expr._tag !== "List" || expr.items.length !== 4) continue;
    const head = expr.items[0];
    const qual = expr.items[1];
    const target = expr.items[2];
    if (head?._tag !== "Sym" || head.name !== "type") continue;
    if (qual?._tag !== "Sym") continue;
    const qualifier: LinearityQualifier | undefined =
      qual.name === ":linear" ? "linear" : qual.name === ":affine" ? "affine" : undefined;
    if (!qualifier || !target) continue;

    if (target._tag === "Sym") {
      qualifiers.set(target.name, qualifier);
    } else if (target._tag === "List" && target.items[0]?._tag === "Sym") {
      qualifiers.set(target.items[0].name, qualifier);
    }
  }
  return qualifiers;
}

// ---------------------------------------------------------------------------
// Internal Resource Representation & Type Inspection
// ---------------------------------------------------------------------------

interface ResourceInfo {
  readonly qualifier: LinearityQualifier;
  readonly typeName: string;
}

interface ResourceBinding {
  readonly id: number;
  readonly name: string;
  readonly qualifier: LinearityQualifier;
  readonly typeName: string;
  readonly declSpan: Span;
  readonly closureDepth: number;
}

interface CtorMeta {
  readonly typeName: string;
  readonly typeParams: readonly string[];
  readonly fields: readonly TypeExpr[];
  readonly returnType?: TypeExpr | undefined;
}

/** Map from ResourceBinding.id -> Span of first consumption, or null if not yet consumed. */
type ConsumptionState = Map<number, Span | null>;

/** Non-value type constructors whose type arguments do not make the wrapper itself linear. */
const NON_VALUE_TYPE_CONS = new Set([
  "Effect",
  "Stream",
  "Fiber",
  "Layer",
  "ErrorSet",
  "RequirementSet",
]);

function combineResource(
  a: ResourceInfo | undefined,
  b: ResourceInfo | undefined,
): ResourceInfo | undefined {
  if (!a) return b;
  if (!b) return a;
  // `:linear` is stricter than `:affine` and dominates in compound types.
  if (a.qualifier === "linear") return a;
  if (b.qualifier === "linear") return b;
  return a;
}

function resolveType(t: Type, subst?: Subst): Type {
  return subst ? applyType(subst, t) : t;
}

function resourceOfType(
  raw: Type | undefined,
  qualifiers: ReadonlyMap<string, LinearityQualifier>,
  subst?: Subst,
): ResourceInfo | undefined {
  if (!raw) return undefined;
  const t = resolveType(raw, subst);
  switch (t._tag) {
    case "TVar":
    case "TFun":
    case "TVariadic":
      return undefined;
    case "TCon": {
      const q = qualifiers.get(t.name);
      return q ? { qualifier: q, typeName: t.name } : undefined;
    }
    case "TApp": {
      if (t.con._tag === "TCon") {
        if (NON_VALUE_TYPE_CONS.has(t.con.name)) return undefined;
        if (t.con.name === "Brand" && t.args.length >= 1) {
          const brandArg = resolveType(t.args[0]!, subst);
          if (brandArg._tag === "TCon") {
            const q = qualifiers.get(brandArg.name);
            if (q) return { qualifier: q, typeName: brandArg.name };
          }
          if (t.args.length >= 2) {
            return resourceOfType(t.args[1], qualifiers, subst);
          }
          return undefined;
        }
        const conQ = qualifiers.get(t.con.name);
        if (conQ) return { qualifier: conQ, typeName: t.con.name };
      }
      let res = resourceOfType(t.con, qualifiers, subst);
      for (const arg of t.args) {
        res = combineResource(res, resourceOfType(arg, qualifiers, subst));
      }
      return res;
    }
    case "TRow": {
      let res: ResourceInfo | undefined;
      let cur = t.row;
      while (cur._tag === "RExtend") {
        res = combineResource(res, resourceOfType(cur.type, qualifiers, subst));
        cur = cur.tail;
      }
      return res;
    }
  }
}

function resourceOfTypeExpr(
  te: TypeExpr | undefined,
  qualifiers: ReadonlyMap<string, LinearityQualifier>,
  typeParamMap?: ReadonlyMap<string, ResourceInfo>,
): ResourceInfo | undefined {
  if (!te) return undefined;
  switch (te._tag) {
    case "TESym": {
      const paramRes = typeParamMap?.get(te.name);
      if (paramRes) return paramRes;
      const q = qualifiers.get(te.name);
      return q ? { qualifier: q, typeName: te.name } : undefined;
    }
    case "TEFun":
      return undefined;
    case "TEApp": {
      if (te.con._tag === "TESym") {
        if (NON_VALUE_TYPE_CONS.has(te.con.name)) return undefined;
        if (te.con.name === "Brand" && te.args.length >= 1) {
          const brandArg = te.args[0]!;
          if (brandArg._tag === "TESym") {
            const q = qualifiers.get(brandArg.name);
            if (q) return { qualifier: q, typeName: brandArg.name };
          }
          if (te.args.length >= 2) {
            return resourceOfTypeExpr(te.args[1], qualifiers, typeParamMap);
          }
          return undefined;
        }
        const conQ = qualifiers.get(te.con.name);
        if (conQ) return { qualifier: conQ, typeName: te.con.name };
      }
      let res = resourceOfTypeExpr(te.con, qualifiers, typeParamMap);
      for (const arg of te.args) {
        res = combineResource(res, resourceOfTypeExpr(arg, qualifiers, typeParamMap));
      }
      return res;
    }
    case "TERow": {
      let res: ResourceInfo | undefined;
      for (const f of te.fields) {
        res = combineResource(res, resourceOfTypeExpr(f.type, qualifiers, typeParamMap));
      }
      return res;
    }
    case "TERowOp": {
      let res: ResourceInfo | undefined;
      for (const op of te.operands) {
        res = combineResource(res, resourceOfTypeExpr(op, qualifiers, typeParamMap));
      }
      return res;
    }
  }
}

function unwrapEffectType(t: Type | undefined, subst?: Subst): Type | undefined {
  if (!t) return undefined;
  const resolved = resolveType(t, subst);
  if (
    resolved._tag === "TApp" &&
    resolved.con._tag === "TCon" &&
    resolved.con.name === "Effect" &&
    resolved.args.length >= 1
  ) {
    return resolveType(resolved.args[0]!, subst);
  }
  return resolved;
}

function unwrapEffectTypeExpr(te: TypeExpr | undefined): TypeExpr | undefined {
  if (!te) return undefined;
  if (
    te._tag === "TEApp" &&
    te.con._tag === "TESym" &&
    te.con.name === "Effect" &&
    te.args.length >= 1
  ) {
    return te.args[0];
  }
  return te;
}

function peelFnReturnType(t: Type | undefined, argCount: number, subst?: Subst): Type | undefined {
  let cur = t ? resolveType(t, subst) : undefined;
  if (!cur) return undefined;
  if (argCount === 0 && cur.nullaryResult) return resolveType(cur.nullaryResult, subst);
  for (let i = 0; i < argCount; i++) {
    if (!cur) return undefined;
    cur = resolveType(cur, subst);
    if (cur._tag === "TFun") {
      cur = cur.res;
    } else if (cur._tag === "TVariadic") {
      cur = cur.res;
      break;
    } else {
      return undefined;
    }
  }
  return cur ? resolveType(cur, subst) : undefined;
}

function peelFnReturnTypeExpr(te: TypeExpr | undefined, argCount: number): TypeExpr | undefined {
  if (!te) return undefined;
  let cur: TypeExpr = te;
  let remaining = argCount;
  while (remaining > 0 && cur._tag === "TEFun") {
    if (remaining >= cur.params.length) {
      remaining -= cur.params.length;
      cur = cur.ret;
    } else {
      return {
        _tag: "TEFun",
        span: cur.span,
        params: cur.params.slice(remaining),
        ret: cur.ret,
      };
    }
  }
  return remaining === 0 ? cur : undefined;
}

function extractParamTypes(t: Type | undefined, count: number, subst?: Subst): (Type | undefined)[] {
  const out: (Type | undefined)[] = [];
  let cur = t ? resolveType(t, subst) : undefined;
  for (let i = 0; i < count; i++) {
    if (cur && cur._tag === "TFun") {
      out.push(resolveType(cur.arg, subst));
      cur = resolveType(cur.res, subst);
    } else {
      out.push(undefined);
    }
  }
  return out;
}

function extractParamTypeExprs(te: TypeExpr | undefined, count: number): (TypeExpr | undefined)[] {
  const out: (TypeExpr | undefined)[] = [];
  let cur = te;
  while (out.length < count && cur && cur._tag === "TEFun") {
    for (const p of cur.params) {
      if (out.length < count) out.push(p);
    }
    cur = cur.ret;
  }
  while (out.length < count) out.push(undefined);
  return out;
}

// ---------------------------------------------------------------------------
// Main Entry Point
// ---------------------------------------------------------------------------

/**
 * Check linearity (`:linear`) and affinity (`:affine`) constraints across a
 * lowered Forma program.
 *
 * Returns an array of `LinearityDiagnostic`s (empty when the program is valid
 * or declares no `:linear` / `:affine` types).
 */
export function checkProgramLinearity(
  exprs: readonly CoreExpr[],
  typeEnv: TypeEnv,
  options: CheckLinearityOptions = {},
): readonly LinearityDiagnostic[] {
  const qualifiers = new Map<string, LinearityQualifier>();
  if (options.rawExprs) {
    for (const [k, v] of extractLinearTypeQualifiers(options.rawExprs)) {
      qualifiers.set(k, v);
    }
  }
  if (options.qualifiers) {
    for (const [k, v] of options.qualifiers) {
      qualifiers.set(k, v);
    }
  }

  // Fast path: no linear or affine types declared.
  if (qualifiers.size === 0) return [];

  const nodeTypes = options.nodeTypes;
  const subst = options.subst;
  const diagnostics: LinearityDiagnostic[] = [];

  // Harvest ADT constructors and top-level type signatures from CoreExprs.
  const ctorMap = new Map<string, CtorMeta>();
  const defSignatures = new Map<string, TypeExpr>();
  for (const expr of exprs) {
    if (expr._tag === "TypeDef" && expr.constructors) {
      const typeParams = expr.typeParams ?? [];
      for (const ctor of expr.constructors) {
        const meta: CtorMeta = {
          typeName: expr.name,
          typeParams,
          fields: ctor.fields,
          returnType: ctor.returnType,
        };
        ctorMap.set(ctor.name, meta);
        ctorMap.set(`${expr.name}.${ctor.name}`, meta);
      }
    } else if (expr._tag === "Def" && expr.signature) {
      defSignatures.set(expr.name, expr.signature);
    }
  }

  let nextBindingId = 1;
  const allBindings = new Map<number, ResourceBinding>();

  const registerBinding = (
    name: string,
    info: ResourceInfo,
    declSpan: Span,
    closureDepth: number,
    varEnv: Map<string, ResourceBinding>,
    state: ConsumptionState,
  ): ResourceBinding => {
    const binding: ResourceBinding = {
      id: nextBindingId++,
      name,
      qualifier: info.qualifier,
      typeName: info.typeName,
      declSpan,
      closureDepth,
    };
    allBindings.set(binding.id, binding);
    varEnv.set(name, binding);
    state.set(binding.id, null);
    return binding;
  };

  /** Determine the inferred `TypeExpr` (when available from annotations/signatures) of an expression. */
  const typeExprOfExpr = (expr: CoreExpr): TypeExpr | undefined => {
    switch (expr._tag) {
      case "Ascribe":
        return expr.typeExpr;
      case "Var":
        return defSignatures.get(expr.name);
      case "App":
        if (expr.fn._tag === "Var") {
          const sig = defSignatures.get(expr.fn.name);
          if (sig) return peelFnReturnTypeExpr(sig, expr.args.length);
        }
        return undefined;
      default:
        return undefined;
    }
  };

  /** Determine whether `expr` produces a `:linear` or `:affine` value. */
  const resourceOfExpr = (
    expr: CoreExpr,
    varEnv: ReadonlyMap<string, ResourceBinding>,
    unwrapEffect = false,
  ): ResourceInfo | undefined => {
    // 1. Authored TypeExpr (preserves type alias names such as `(type :affine Token String)`).
    const te = typeExprOfExpr(expr);
    if (te) {
      const targetTe = unwrapEffect ? unwrapEffectTypeExpr(te) : te;
      const fromTe = resourceOfTypeExpr(targetTe, qualifiers);
      if (fromTe) return fromTe;
    }

    // 2. Exact inferred Type from HM `NodeTypeMap`.
    const nt = nodeTypes?.get(expr.id);
    if (nt) {
      const targetT = unwrapEffect ? unwrapEffectType(nt, subst) : nt;
      const fromNt = resourceOfType(targetT, qualifiers, subst);
      if (fromNt) return fromNt;
    }

    // 3. Structural fallbacks (for standalone callers without `nodeTypes`).
    switch (expr._tag) {
      case "Var": {
        const local = varEnv.get(expr.name);
        if (local) return { qualifier: local.qualifier, typeName: local.typeName };
        const ctor = ctorMap.get(expr.name);
        if (ctor) {
          const q = qualifiers.get(ctor.typeName);
          if (q) return { qualifier: q, typeName: ctor.typeName };
        }
        const scheme = typeEnv.get(expr.name);
        if (scheme) {
          const targetT = unwrapEffect ? unwrapEffectType(scheme.type, subst) : scheme.type;
          return resourceOfType(targetT, qualifiers, subst);
        }
        return undefined;
      }
      case "App": {
        if (expr.fn._tag === "Var") {
          const ctor = ctorMap.get(expr.fn.name);
          if (ctor) {
            const q = qualifiers.get(ctor.typeName);
            if (q) return { qualifier: q, typeName: ctor.typeName };
            // Generic container constructor (e.g. Some tx) wrapping a linear/affine argument.
            let combined: ResourceInfo | undefined;
            for (const arg of expr.args) {
              combined = combineResource(combined, resourceOfExpr(arg, varEnv));
            }
            if (combined) return combined;
          }
          const scheme = typeEnv.get(expr.fn.name);
          if (scheme) {
            const ret = peelFnReturnType(scheme.type, expr.args.length, subst);
            const targetT = unwrapEffect ? unwrapEffectType(ret, subst) : ret;
            return resourceOfType(targetT, qualifiers, subst);
          }
        }
        return undefined;
      }
      case "Record": {
        let combined: ResourceInfo | undefined;
        for (const field of expr.fields) {
          combined = combineResource(combined, resourceOfExpr(field.value, varEnv));
        }
        return combined;
      }
      case "If":
        return combineResource(
          resourceOfExpr(expr.then, varEnv, unwrapEffect),
          resourceOfExpr(expr.else_, varEnv, unwrapEffect),
        );
      case "Match": {
        let combined: ResourceInfo | undefined;
        for (const arm of expr.arms) {
          combined = combineResource(combined, resourceOfExpr(arm.body, varEnv, unwrapEffect));
        }
        return combined;
      }
      default:
        return undefined;
    }
  };

  /** Compute type-parameter -> ResourceInfo map for a scrutinee's inferred Type (e.g., Option<TxHandle>). */
  const scrutineeParamResources = (
    scrutinee: CoreExpr,
    ctor: CtorMeta,
  ): ReadonlyMap<string, ResourceInfo> | undefined => {
    if (ctor.typeParams.length === 0) return undefined;
    const nt = nodeTypes?.get(scrutinee.id);
    if (!nt) return undefined;
    const resolved = resolveType(nt, subst);
    if (resolved._tag !== "TApp" || resolved.args.length !== ctor.typeParams.length) {
      return undefined;
    }
    const map = new Map<string, ResourceInfo>();
    for (let i = 0; i < ctor.typeParams.length; i++) {
      const info = resourceOfType(resolved.args[i], qualifiers, subst);
      if (info) map.set(ctor.typeParams[i]!, info);
    }
    return map.size > 0 ? map : undefined;
  };

  const checkUnconsumedOnExit = (
    bindings: readonly ResourceBinding[],
    state: ConsumptionState,
  ): void => {
    for (const b of bindings) {
      if (b.qualifier === "linear" && state.get(b.id) === null) {
        diagnostics.push({
          code: "linear/unconsumed",
          severity: "error",
          source: "linear",
          span: b.declSpan,
          message: `Linear variable '${b.name}' of type ${b.typeName} is never consumed before exiting scope`,
          help: `Consume '${b.name}' exactly once before leaving this scope, or declare ${b.typeName} as :affine if dropping it is intentional.`,
          details: {
            variable: b.name,
            typeName: b.typeName,
            qualifier: b.qualifier,
            declarationSpan: b.declSpan,
          },
        });
      }
    }
  };

  /**
   * Join branch consumption states back into `beforeState` (mutating `beforeState`).
   * Only checks bindings that were unconsumed before the branch split.
   */
  const joinBranches = (
    branchStates: readonly ConsumptionState[],
    beforeState: ConsumptionState,
    outerBindings: ReadonlyMap<number, ResourceBinding>,
    branchSpan: Span,
    branchLabels?: readonly string[],
  ): void => {
    if (branchStates.length === 0) return;
    for (const [id, beforeConsumed] of [...beforeState.entries()]) {
      if (beforeConsumed !== null) continue;
      const binding = outerBindings.get(id);
      if (!binding) continue;

      let consumedCount = 0;
      let firstConsumedSpan: Span | null = null;
      const consumedLabels: string[] = [];
      const unconsumedLabels: string[] = [];

      for (let i = 0; i < branchStates.length; i++) {
        const s = branchStates[i]!.get(id) ?? null;
        const label = branchLabels?.[i] ?? `branch ${i + 1}`;
        if (s !== null) {
          consumedCount++;
          if (!firstConsumedSpan) firstConsumedSpan = s;
          consumedLabels.push(label);
        } else {
          unconsumedLabels.push(label);
        }
      }

      if (consumedCount === branchStates.length) {
        beforeState.set(id, firstConsumedSpan);
      } else if (consumedCount > 0) {
        if (binding.qualifier === "linear") {
          diagnostics.push({
            code: "linear/branch-mismatch",
            severity: "error",
            source: "linear",
            span: branchSpan,
            message: `Linear variable '${binding.name}' of type ${binding.typeName} is consumed in ${consumedLabels.join(", ")} but not in ${unconsumedLabels.join(", ")}`,
            help: `Ensure every branch either consumes '${binding.name}' or leaves it unconsumed for later use.`,
            details: {
              variable: binding.name,
              typeName: binding.typeName,
              qualifier: binding.qualifier,
              firstUseSpan: firstConsumedSpan ?? undefined,
              declarationSpan: binding.declSpan,
            },
          });
        }
        // Mark consumed in the post-branch state:
        // - For `:affine`, consuming in any branch prevents subsequent uses after the join.
        // - For `:linear`, prevents cascading `linear/unconsumed` after already reporting `linear/branch-mismatch`.
        beforeState.set(id, firstConsumedSpan);
      }
    }
  };

  /**
   * Walk `expr`, updating `state` in place with consumption events and
   * appending any linearity violations to `diagnostics`.
   */
  const checkExpr = (
    expr: CoreExpr,
    varEnv: ReadonlyMap<string, ResourceBinding>,
    state: ConsumptionState,
    closureDepth: number,
    expectedType?: Type,
    expectedTypeExpr?: TypeExpr,
  ): void => {
    switch (expr._tag) {
      case "Lit":
      case "TypeDef":
      case "DefClass":
      case "DefService":
        return;

      case "Var": {
        const binding = varEnv.get(expr.name);
        if (!binding) return;

        // Closure escape check: referencing a linear/affine binding from an enclosing scope.
        if (binding.closureDepth < closureDepth) {
          diagnostics.push({
            code: "linear/closure-capture",
            severity: "error",
            source: "linear",
            span: expr.span,
            message: `Cannot capture ${binding.qualifier} variable '${binding.name}' of type ${binding.typeName} inside a multi-shot closure`,
            help: `Pass '${binding.name}' as an explicit parameter instead of capturing it in a closure.`,
            details: {
              variable: binding.name,
              typeName: binding.typeName,
              qualifier: binding.qualifier,
              declarationSpan: binding.declSpan,
            },
          });
          // Mark consumed in outer state to avoid cascading `linear/unconsumed`.
          if (state.get(binding.id) === null) {
            state.set(binding.id, expr.span);
          }
          return;
        }

        const prev = state.get(binding.id);
        if (prev !== undefined && prev !== null) {
          diagnostics.push({
            code: "linear/already-consumed",
            severity: "error",
            source: "linear",
            span: expr.span,
            message: `${binding.qualifier === "linear" ? "Linear" : "Affine"} variable '${binding.name}' of type ${binding.typeName} has already been consumed`,
            help: `A :${binding.qualifier} value can be used at most once on each execution path.`,
            details: {
              variable: binding.name,
              typeName: binding.typeName,
              qualifier: binding.qualifier,
              firstUseSpan: prev,
              declarationSpan: binding.declSpan,
            },
          });
        } else {
          state.set(binding.id, expr.span);
        }
        return;
      }

      case "Lam": {
        const nextDepth = closureDepth + 1;
        const lamEnv = new Map(varEnv);
        const lamType = expectedType ?? nodeTypes?.get(expr.id);
        const paramTypes = extractParamTypes(lamType, expr.params.length, subst);
        const paramTypeExprs = extractParamTypeExprs(expectedTypeExpr, expr.params.length);
        const ownBindings: ResourceBinding[] = [];

        for (let i = 0; i < expr.params.length; i++) {
          const param = expr.params[i]!;
          const info =
            resourceOfTypeExpr(paramTypeExprs[i], qualifiers) ??
            resourceOfType(paramTypes[i], qualifiers, subst);
          if (info) {
            ownBindings.push(
              registerBinding(param.name, info, param.span, nextDepth, lamEnv, state),
            );
          } else {
            // Non-linear parameter shadows any outer linear variable of the same name.
            lamEnv.delete(param.name);
          }
        }
        if (expr.restParam) {
          lamEnv.delete(expr.restParam.name);
        }

        checkExpr(expr.body, lamEnv, state, nextDepth);
        checkUnconsumedOnExit(ownBindings, state);
        for (const b of ownBindings) state.delete(b.id);
        return;
      }

      case "App": {
        checkExpr(expr.fn, varEnv, state, closureDepth);
        for (const arg of expr.args) {
          checkExpr(arg, varEnv, state, closureDepth);
        }
        return;
      }

      case "Let":
      case "EffectDo": {
        const unwrapEffect = expr._tag === "EffectDo";
        const localEnv = new Map(varEnv);
        const ownBindings: ResourceBinding[] = [];

        for (const binding of expr.bindings) {
          checkExpr(binding.expr, localEnv, state, closureDepth);
          const info = resourceOfExpr(binding.expr, localEnv, unwrapEffect);
          if (info) {
            ownBindings.push(
              registerBinding(binding.name, info, binding.span, closureDepth, localEnv, state),
            );
          } else {
            localEnv.delete(binding.name);
          }
        }

        checkExpr(expr.body, localEnv, state, closureDepth);
        checkUnconsumedOnExit(ownBindings, state);
        for (const b of ownBindings) state.delete(b.id);
        return;
      }

      case "If": {
        checkExpr(expr.cond, varEnv, state, closureDepth);
        const thenState: ConsumptionState = new Map(state);
        const elseState: ConsumptionState = new Map(state);
        checkExpr(expr.then, varEnv, thenState, closureDepth);
        checkExpr(expr.else_, varEnv, elseState, closureDepth);
        joinBranches([thenState, elseState], state, allBindings, expr.span, [
          "the then-branch",
          "the else-branch",
        ]);
        return;
      }

      case "Match": {
        const scrutInfo = resourceOfExpr(expr.scrutinee, varEnv);
        checkExpr(expr.scrutinee, varEnv, state, closureDepth);

        const armStates: ConsumptionState[] = [];
        const armLabels: string[] = [];

        for (let i = 0; i < expr.arms.length; i++) {
          const arm = expr.arms[i]!;
          const armState: ConsumptionState = new Map(state);
          const armEnv = new Map(varEnv);
          const armBindings: ResourceBinding[] = [];

          if (arm.pattern._tag === "PWild") {
            armLabels.push("wildcard arm `_`");
            if (scrutInfo && scrutInfo.qualifier === "linear") {
              diagnostics.push({
                code: "linear/unconsumed",
                severity: "error",
                source: "linear",
                span: arm.body.span,
                message: `Wildcard pattern '_' drops linear value of type ${scrutInfo.typeName}`,
                help: `Match the value's constructors and consume any linear payload instead of discarding with '_'.`,
                details: {
                  variable: "_",
                  typeName: scrutInfo.typeName,
                  qualifier: "linear",
                },
              });
            }
          } else if (arm.pattern._tag === "PCon") {
            armLabels.push(`arm '${arm.pattern.name}'`);
            const ctor =
              ctorMap.get(arm.pattern.name) ??
              ctorMap.get(arm.pattern.name.slice(arm.pattern.name.lastIndexOf(".") + 1));
            const paramRes = ctor ? scrutineeParamResources(expr.scrutinee, ctor) : undefined;

            for (let vi = 0; vi < arm.pattern.vars.length; vi++) {
              const varName = arm.pattern.vars[vi]!;
              const fieldTe = ctor?.fields[vi];
              const fieldInfo = resourceOfTypeExpr(fieldTe, qualifiers, paramRes);
              if (fieldInfo) {
                if (varName === "_") {
                  if (fieldInfo.qualifier === "linear") {
                    diagnostics.push({
                      code: "linear/unconsumed",
                      severity: "error",
                      source: "linear",
                      span: arm.body.span,
                      message: `Wildcard pattern '_' drops linear payload of type ${fieldInfo.typeName} in '${arm.pattern.name}'`,
                      help: `Bind and consume the linear payload instead of discarding it with '_'.`,
                      details: {
                        variable: "_",
                        typeName: fieldInfo.typeName,
                        qualifier: "linear",
                      },
                    });
                  }
                } else {
                  armBindings.push(
                    registerBinding(
                      varName,
                      fieldInfo,
                      arm.body.span,
                      closureDepth,
                      armEnv,
                      armState,
                    ),
                  );
                }
              } else if (varName !== "_") {
                armEnv.delete(varName);
              }
            }
          } else {
            armLabels.push(`arm ${i + 1}`);
          }

          checkExpr(arm.body, armEnv, armState, closureDepth);
          checkUnconsumedOnExit(armBindings, armState);
          for (const b of armBindings) armState.delete(b.id);
          armStates.push(armState);
        }

        joinBranches(armStates, state, allBindings, expr.span, armLabels);
        return;
      }

      case "Record": {
        for (const field of expr.fields) {
          checkExpr(field.value, varEnv, state, closureDepth);
        }
        return;
      }

      case "Get": {
        checkExpr(expr.record, varEnv, state, closureDepth);
        if (expr.key) checkExpr(expr.key, varEnv, state, closureDepth);
        return;
      }

      case "Ascribe": {
        checkExpr(
          expr.expr,
          varEnv,
          state,
          closureDepth,
          nodeTypes?.get(expr.id),
          expr.typeExpr,
        );
        return;
      }

      case "EffectFail": {
        checkExpr(expr.payload, varEnv, state, closureDepth);
        return;
      }

      case "EffectCatch": {
        checkExpr(expr.body, varEnv, state, closureDepth);
        const armStates: ConsumptionState[] = [];
        for (const arm of expr.arms) {
          const armState: ConsumptionState = new Map(state);
          const armEnv = new Map(varEnv);
          armEnv.delete(arm.binding.name);
          checkExpr(arm.handler, armEnv, armState, closureDepth);
          armStates.push(armState);
        }
        joinBranches(armStates, state, allBindings, expr.span);
        return;
      }

      case "Def": {
        const expected = typeEnv.get(expr.name)?.type;
        checkExpr(expr.expr, varEnv, state, closureDepth, expected, expr.signature);
        return;
      }

      case "DefLayer": {
        if (expr.body.kind === "compose") {
          checkExpr(expr.body.expr, varEnv, state, closureDepth);
        } else {
          const setupEnv = new Map(varEnv);
          const setupBindings: ResourceBinding[] = [];
          for (const step of expr.body.setup) {
            checkExpr(step.binding.expr, setupEnv, state, closureDepth);
            const info = resourceOfExpr(step.binding.expr, setupEnv, step.kind === "bind");
            if (info) {
              setupBindings.push(
                registerBinding(
                  step.binding.name,
                  info,
                  step.binding.span,
                  closureDepth,
                  setupEnv,
                  state,
                ),
              );
            } else {
              setupEnv.delete(step.binding.name);
            }
          }
          for (const method of expr.body.methods) {
            const methodEnv = new Map(setupEnv);
            for (const p of method.params ?? []) methodEnv.delete(p.name);
            checkExpr(method.body, methodEnv, state, closureDepth + 1);
          }
          checkUnconsumedOnExit(setupBindings, state);
          for (const b of setupBindings) state.delete(b.id);
        }
        return;
      }

      case "Instance": {
        for (const method of expr.methods) {
          checkExpr(method.expr, varEnv, state, closureDepth);
        }
        return;
      }

      case "DSLForm": {
        for (const child of expr.children) {
          checkExpr(child.expr, varEnv, state, closureDepth);
        }
        return;
      }
    }
  };

  const rootEnv = new Map<string, ResourceBinding>();
  const rootState: ConsumptionState = new Map();
  for (const expr of exprs) {
    checkExpr(expr, rootEnv, rootState, 0);
  }

  return diagnostics;
}
