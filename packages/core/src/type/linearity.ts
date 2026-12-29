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
 * - `linear/unconsumed`: exiting a scope (including on an effectful failure edge)
 *   without consuming a `:linear` binding, or dropping one via a pattern or builtin.
 * - `linear/branch-mismatch`: consuming a `:linear` binding in some branches of
 *   `if` / `cond` / `match` / `catch` / `result` / `option` / `or-else-succeed`
 *   but not others.
 * - `linear/closure-capture`: capturing a `:linear` (or `:affine`) binding inside
 *   a multi-shot `fn` closure.
 * - `linear/unknown-coercion`: coercing a `:linear` or `:affine` value (or a
 *   compound type containing one) into `Unknown`.
 */

import type { SExpr } from "../reader/types.js";
import { builtinScheme } from "./builtin-schemes.js";
import type { CoreExpr, Span, TypeExpr } from "./core-expr.js";
import { extractOperationalEffect } from "./effect-sets.js";
import { collectionOperations } from "./infer-collections.js";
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
  | "linear/closure-capture"
  | "linear/unknown-coercion";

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
  /**
   * RFC 0039 Stage 2 — Rule 4 (Per-field record linearity):
   * When a binding holds a record whose fields include linear/affine resources,
   * each resource field is tracked as its own `ResourceBinding` so distinct
   * fields (e.g. `box.a` and `box.b`) may be consumed independently, while
   * consuming the whole record consumes every remaining field binding.
   */
  readonly fieldBindings?: ReadonlyMap<string, ResourceBinding> | undefined;
}

interface CtorMeta {
  readonly typeName: string;
  readonly typeParams: readonly string[];
  readonly fields: readonly TypeExpr[];
  readonly returnType?: TypeExpr | undefined;
}

/** Map from ResourceBinding.id -> Span of first consumption, or null if not yet consumed. */
type ConsumptionState = Map<number, Span | null>;

/**
 * RFC 0039 Stage 2 — Rule 1 (Failure-channel linearity):
 * Map from effect error tag (or `"*"` for unknown/polymorphic error sets) to
 * the deduplicated list of consumption-state snapshots that can reach an
 * enclosing handler or exit scope on that failure edge.
 */
type FailureStateMap = Map<string, ConsumptionState[]>;

/** Narrowed CoreExpr alias for lambda nodes stored for polymorphic re-checking. */
type LamCoreExpr = CoreExpr & { readonly _tag: "Lam" };

/**
 * Stored lambda paired with its lexical `localLams` map so polymorphic
 * re-checking resolves helper calls in the lambda's definition scope.
 */
interface StoredLam {
  readonly lam: LamCoreExpr;
  readonly localLams: ReadonlyMap<string, StoredLam>;
}

/**
 * Ambient checking scope threaded through `checkExpr` so RFC 0039 Stage 2 Rule 2
 * (Polymorphic linearity) can re-check a local or top-level polymorphic lambda
 * body into an isolated diagnostic sink with bound type-variable resources.
 */
interface CheckScope {
  readonly diagnostics: LinearityDiagnostic[];
  readonly tvarResources?: ReadonlyMap<string, ResourceInfo> | undefined;
  readonly localLams: ReadonlyMap<string, StoredLam>;
}

/** Non-value type constructors whose type arguments do not make the wrapper itself linear. */
const NON_VALUE_TYPE_CONS = new Set([
  "Effect",
  "Stream",
  "Fiber",
  "Layer",
  "ErrorSet",
  "RequirementSet",
]);

/**
 * RFC 0039 Stage 2 — Rule 2 (Polymorphic and builtin linearity):
 * Explicit allowlist of polymorphic builtins that preserve linearity: every
 * resource element passed in is transferred exactly once into the result (or
 * passed once to a callback that is itself checked by `checkPolymorphicCall`),
 * with neither silent dropping nor silent duplication.
 */
const LINEAR_PRESERVING_BUILTINS = new Set([
  "__vector",
  "Some",
  "Option.Some",
  "None",
  "Option.None",
  "Ok",
  "Result.Ok",
  "Err",
  "Result.Err",
  "reverse",
  "concat",
  "conj",
  "map",
  "reduce",
  "for-each",
  "succeed",
  "pure",
  "return",
]);

/**
 * RFC 0039 Stage 2 — Rule 2 (Polymorphic and builtin linearity):
 * Explicit allowlist of polymorphic builtins that inspect or project values and
 * therefore may drop elements, but never duplicate or alias them into shared
 * storage. Calls passing a `:linear` resource are rejected (`linear/unconsumed`),
 * while calls passing an `:affine` resource are permitted because affine values
 * may be dropped.
 */
const AFFINE_SAFE_DROPPING_BUILTINS = new Set([
  "count",
  "first",
  "rest",
  "nth",
  "=",
  "!=",
  "subset-match?",
  "keyword?",
  "symbol?",
  "is-nil",
  "is-string",
  "is-number",
  "is-boolean",
  "is-list",
  "is-map",
  "is-some",
  "is-none",
  "type",
  "id",
  "empty?",
  "contains?",
  "includes?",
  "has-key?",
  "keys",
  "dissoc",
  "select-keys",
  "assoc",
  "merge",
  "to-string",
  "get-or-else",
  "any?",
  "every?",
]);

/**
 * RFC 0039 Stage 2 — Rule 2 (Polymorphic and builtin linearity):
 * Builtins explicitly noted as duplicating or escaping (`filter` and `find`
 * pass an element to a predicate AND return it; `ref-*` aliases values into
 * shared multi-read storage; `vals`/`values` widen elements to `Unknown`;
 * `repeat`/`retry` execute repeatedly; `stream-of` turns values into replayable
 * streams).
 *
 * Conservative default: ANY polymorphic function (`scheme.tvars.length > 0`) or
 * special-form builtin (`scheme === undefined && instFnType === undefined`, as
 * typed directly in `infer-effect.ts` / `infer-collections.ts`) that is on
 * NEITHER `LINEAR_PRESERVING_BUILTINS` nor `AFFINE_SAFE_DROPPING_BUILTINS` is
 * conservatively rejected for BOTH `:linear` and `:affine` arguments. Only
 * monomorphic concrete functions (`scheme.tvars.length === 0`, or concrete
 * host builtins recorded in `nodeTypes` with a non-Unknown signature) bypass
 * polymorphic rejection, and concrete `Unknown` parameters are rejected by Rule 9.
 */
const DUPLICATING_OR_ESCAPING_BUILTINS = new Set([
  "filter",
  "find",
  "ref-make",
  "ref-get",
  "ref-set",
  "ref-update",
  "vals",
  "values",
  "repeat",
  "retry",
  "stream-of",
]);

function normalizeFieldLabel(label: string): string {
  return label.startsWith(":") ? label : `:${label}`;
}

/**
 * Extract the lookup key for a polymorphic type variable in an HM `Type`.
 *
 * HM represents unannotated polymorphic type variables as `TVar(id)`, while
 * type variables introduced by an explicit signature such as
 * `(: dup (-> a (List a)))` are recorded inside the lambda's `nodeTypes` as
 * rigid skolem `TCon("\0skolem:...")` constructors. Treating both uniformly
 * lets polymorphic body re-checking (RFC 0039 Stage 2 Rule 2) resolve resource
 * qualifiers inside both annotated and unannotated generic functions.
 */
function polyTypeVarKey(t: Type): string | undefined {
  if (t._tag === "TVar") return t.id;
  if (t._tag === "TCon" && t.name.startsWith("\0skolem:")) return t.name;
  return undefined;
}

/** Unwrap a lambda expression directly or beneath an `Ascribe` wrapper. */
function unwrapLamExpr(expr: CoreExpr): LamCoreExpr | undefined {
  if (expr._tag === "Lam") return expr;
  if (expr._tag === "Ascribe" && expr.expr._tag === "Lam") return expr.expr;
  return undefined;
}

function sexprSpan(expr: SExpr): Span {
  return {
    ...(expr.loc.sourceId ? { sourceId: expr.loc.sourceId } : {}),
    start: expr.loc.start,
    end: expr.loc.end,
  };
}

/** Canonical signature of a consumption state used to deduplicate failure snapshots. */
function consumptionStateSignature(state: ConsumptionState): string {
  const parts: string[] = [];
  for (const [id, usedSpan] of state) {
    parts.push(`${id}:${usedSpan !== null ? 1 : 0}`);
  }
  return parts.join(",");
}

function copyConsumptionState(dest: ConsumptionState, src: ConsumptionState): void {
  dest.clear();
  for (const [id, usedSpan] of src) {
    dest.set(id, usedSpan);
  }
}

/**
 * RFC 0039 Stage 2 — Rule 1 (Failure-channel linearity):
 * Record a cloned consumption-state snapshot on failure edge `errorTag`,
 * deduplicating identical consumption bit-vectors.
 */
function recordFailureState(
  failMap: FailureStateMap,
  errorTag: string,
  state: ConsumptionState,
): void {
  let list = failMap.get(errorTag);
  if (!list) {
    list = [];
    failMap.set(errorTag, list);
  }
  const sig = consumptionStateSignature(state);
  if (!list.some((existing) => consumptionStateSignature(existing) === sig)) {
    list.push(new Map(state));
  }
}

/** Merge all failure-state snapshots from `src` into `dest`. */
function mergeFailureMaps(dest: FailureStateMap, src: FailureStateMap): void {
  for (const [errorTag, states] of src) {
    for (const st of states) {
      recordFailureState(dest, errorTag, st);
    }
  }
}

/** Deduplicate a list of consumption states, falling back to `fallback` if empty. */
function dedupConsumptionStates(
  states: readonly ConsumptionState[],
  fallback: ConsumptionState,
): ConsumptionState[] {
  const seen = new Set<string>();
  const out: ConsumptionState[] = [];
  for (const st of states) {
    const sig = consumptionStateSignature(st);
    if (!seen.has(sig)) {
      seen.add(sig);
      out.push(new Map(st));
    }
  }
  return out.length > 0 ? out : [new Map(fallback)];
}

/** Extract normalized field-name -> Type map from a `TRow` type, if present. */
function extractRowFields(raw: Type | undefined, subst?: Subst): Map<string, Type> | undefined {
  if (!raw) return undefined;
  const resolved = resolveType(raw, subst);
  if (resolved._tag !== "TRow") return undefined;
  const fields = new Map<string, Type>();
  let cur = resolved.row;
  while (cur._tag === "RExtend") {
    fields.set(normalizeFieldLabel(cur.label), resolveType(cur.type, subst));
    cur = cur.tail;
  }
  return fields.size > 0 ? fields : undefined;
}

/** Extract element type `T` from `(List T)`, if `raw` resolves to a list type. */
function extractListElemType(raw: Type | undefined, subst?: Subst): Type | undefined {
  if (!raw) return undefined;
  const resolved = resolveType(raw, subst);
  if (
    resolved._tag === "TApp" &&
    resolved.con._tag === "TCon" &&
    resolved.con.name === "List" &&
    resolved.args.length === 1
  ) {
    return resolveType(resolved.args[0]!, subst);
  }
  return undefined;
}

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
  tvarResources?: ReadonlyMap<string, ResourceInfo>,
): ResourceInfo | undefined {
  if (!raw) return undefined;
  const t = resolveType(raw, subst);
  const polyKey = polyTypeVarKey(t);
  if (polyKey) {
    return tvarResources?.get(polyKey);
  }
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
            return resourceOfType(t.args[1], qualifiers, subst, tvarResources);
          }
          return undefined;
        }
        const conQ = qualifiers.get(t.con.name);
        if (conQ) return { qualifier: conQ, typeName: t.con.name };
      }
      let res = resourceOfType(t.con, qualifiers, subst, tvarResources);
      for (const arg of t.args) {
        res = combineResource(res, resourceOfType(arg, qualifiers, subst, tvarResources));
      }
      return res;
    }
    case "TRow":
    case "TVariant": {
      let res: ResourceInfo | undefined;
      let cur = t.row;
      while (cur._tag === "RExtend") {
        res = combineResource(res, resourceOfType(cur.type, qualifiers, subst, tvarResources));
        cur = cur.tail;
      }
      return res;
    }
    case "TMatch": {
      let res: ResourceInfo | undefined;
      for (const arm of t.arms) {
        res = combineResource(res, resourceOfType(arm.type, qualifiers, subst, tvarResources));
      }
      return res;
    }
  }
}

/**
 * RFC 0039 Stage 2 — Rule 2 (Polymorphic and builtin linearity):
 * Structurally match a polymorphic type `polyRaw` against an instantiated
 * call-site type `instRaw`, recording every type variable (or rigid skolem)
 * instantiated with a `:linear` or `:affine` resource into `out`.
 */
function collectPolyTypeVarResources(
  polyRaw: Type | undefined,
  instRaw: Type | undefined,
  out: Map<string, ResourceInfo>,
  qualifiers: ReadonlyMap<string, LinearityQualifier>,
  subst?: Subst,
  outerTvarResources?: ReadonlyMap<string, ResourceInfo>,
): void {
  if (!polyRaw || !instRaw) return;
  const poly = resolveType(polyRaw, subst);
  const inst = resolveType(instRaw, subst);

  const polyKey = polyTypeVarKey(poly);
  if (polyKey) {
    const res = resourceOfType(inst, qualifiers, subst, outerTvarResources);
    if (res) {
      out.set(polyKey, combineResource(out.get(polyKey), res)!);
    }
    return;
  }

  if (poly._tag === "TFun" && inst._tag === "TFun") {
    collectPolyTypeVarResources(poly.arg, inst.arg, out, qualifiers, subst, outerTvarResources);
    collectPolyTypeVarResources(poly.res, inst.res, out, qualifiers, subst, outerTvarResources);
    return;
  }

  if (poly._tag === "TApp" && inst._tag === "TApp" && poly.args.length === inst.args.length) {
    collectPolyTypeVarResources(poly.con, inst.con, out, qualifiers, subst, outerTvarResources);
    for (let i = 0; i < poly.args.length; i++) {
      collectPolyTypeVarResources(
        poly.args[i],
        inst.args[i],
        out,
        qualifiers,
        subst,
        outerTvarResources,
      );
    }
    return;
  }

  if ((poly._tag === "TRow" && inst._tag === "TRow") || (poly._tag === "TVariant" && inst._tag === "TVariant")) {
    const instFields = new Map<string, Type>();
    let instCur = inst.row;
    while (instCur._tag === "RExtend") {
      instFields.set(normalizeFieldLabel(instCur.label), resolveType(instCur.type, subst));
      instCur = instCur.tail;
    }
    if (instFields.size === 0) return;
    let cur = poly.row;
    while (cur._tag === "RExtend") {
      const label = normalizeFieldLabel(cur.label);
      collectPolyTypeVarResources(
        cur.type,
        instFields.get(label),
        out,
        qualifiers,
        subst,
        outerTvarResources,
      );
      cur = cur.tail;
    }
  }
}

/**
 * RFC 0039 Stage 2 — Rule 9 (Linear-to-Unknown coercion):
 * Detect whether coercing `actualRaw` to `expectedRaw` would erase a `:linear`
 * or `:affine` resource (directly or nested inside a compound type) into
 * `Unknown`, which would otherwise bypass linearity checks because `unify.ts`
 * permits silent unification with `Unknown`.
 */
function findUnknownCoercion(
  actualRaw: Type | undefined,
  expectedRaw: Type | undefined,
  qualifiers: ReadonlyMap<string, LinearityQualifier>,
  subst?: Subst,
  tvarResources?: ReadonlyMap<string, ResourceInfo>,
): ResourceInfo | undefined {
  if (!actualRaw || !expectedRaw) return undefined;
  const actual = resolveType(actualRaw, subst);
  const expected = resolveType(expectedRaw, subst);

  if (expected._tag === "TCon" && expected.name === "Unknown") {
    return resourceOfType(actual, qualifiers, subst, tvarResources);
  }

  if (
    actual._tag === "TApp" &&
    expected._tag === "TApp" &&
    actual.args.length === expected.args.length
  ) {
    if (
      expected.con._tag === "TCon" &&
      (expected.con.name === "ErrorSet" || expected.con.name === "RequirementSet")
    ) {
      return undefined;
    }
    for (let i = 0; i < actual.args.length; i++) {
      const found = findUnknownCoercion(
        actual.args[i],
        expected.args[i],
        qualifiers,
        subst,
        tvarResources,
      );
      if (found) return found;
    }
    return undefined;
  }

  if (
    (actual._tag === "TRow" && expected._tag === "TRow") ||
    (actual._tag === "TVariant" && expected._tag === "TVariant")
  ) {
    const actualFields = new Map<string, Type>();
    let actCur = actual.row;
    while (actCur._tag === "RExtend") {
      actualFields.set(normalizeFieldLabel(actCur.label), resolveType(actCur.type, subst));
      actCur = actCur.tail;
    }
    let expCur = expected.row;
    while (expCur._tag === "RExtend") {
      const label = normalizeFieldLabel(expCur.label);
      const found = findUnknownCoercion(
        actualFields.get(label),
        expCur.type,
        qualifiers,
        subst,
        tvarResources,
      );
      if (found) return found;
      expCur = expCur.tail;
    }
    return undefined;
  }

  if (actual._tag === "TFun" && expected._tag === "TFun") {
    return (
      findUnknownCoercion(expected.arg, actual.arg, qualifiers, subst, tvarResources) ??
      findUnknownCoercion(actual.res, expected.res, qualifiers, subst, tvarResources)
    );
  }

  return undefined;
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
    } else if (cur && cur._tag === "TVariadic") {
      out.push(resolveType(cur.rest, subst));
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

  // Harvest ADT constructors, top-level type signatures, and top-level lambdas from CoreExprs.
  const ctorMap = new Map<string, CtorMeta>();
  const defSignatures = new Map<string, TypeExpr>();
  const topLams = new Map<string, StoredLam>();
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
    } else if (expr._tag === "DefService") {
      for (const method of expr.methods) {
        defSignatures.set(`${expr.name}.${method.name}`, method.typeExpr);
      }
    } else if (expr._tag === "Def") {
      if (expr.signature) {
        defSignatures.set(expr.name, expr.signature);
      }
      const lam = unwrapLamExpr(expr.expr);
      if (lam) {
        topLams.set(expr.name, { lam, localLams: topLams });
      }
    }
  }

  let nextBindingId = 1;
  const allBindings = new Map<number, ResourceBinding>();
  /**
   * Memoization + cycle guard for RFC 0039 Stage 2 Rule 2 (Polymorphic linearity):
   * Keyed by `(lam.id, sorted tvar -> qualifier:typeName signature)` so each
   * polymorphic lambda is checked at most once per distinct resource
   * instantiation. Because there are finitely many `Lam` AST nodes, finitely
   * many type variables per lambda, and finitely many declared resource types,
   * the context space is strictly finite; chains of arbitrary depth and diamond
   * call graphs run in O(N) without any depth cap.
   *
   * Soundness of cycle hits (`activePolyCalls`): unlike info-flow, linearity
   * does not compute return types or effect error sets from the callee body
   * (those come from HM `nodeTypes`/`typeEnv`), so skipping re-entry when the
   * exact `(lam.id, tvarMap)` is already active on `polyStack` cannot hide any
   * resource misuse; we merely defer committing intermediate cycle frames to
   * `checkedPolyCalls` until no active cycle dependency remains.
   */
  const activePolyCalls = new Set<string>();
  const polyStack: { readonly key: string; hitActiveCycle: boolean }[] = [];
  const checkedPolyCalls = new Map<string, readonly LinearityDiagnostic[]>();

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

  /**
   * RFC 0039 Stage 2 — Rule 4 (Per-field record linearity):
   * Register a binding that may hold either a scalar resource or a record whose
   * fields include one or more linear/affine resources. Record bindings allocate
   * an independent `ResourceBinding` for each resource field so distinct fields
   * (`box.a`, `box.b`) can be consumed separately without false double-use errors.
   */
  const registerTypedBinding = (
    name: string,
    rawType: Type | undefined,
    rawTypeExpr: TypeExpr | undefined,
    fallbackInfo: ResourceInfo | undefined,
    declSpan: Span,
    closureDepth: number,
    varEnv: Map<string, ResourceBinding>,
    state: ConsumptionState,
    ownBindings: ResourceBinding[],
    scope: CheckScope,
    recordExpr?: CoreExpr,
  ): void => {
    const fieldResources = new Map<string, ResourceInfo>();
    const rowFields = extractRowFields(rawType, subst);
    if (rowFields) {
      for (const [label, fieldType] of rowFields) {
        const res = resourceOfType(fieldType, qualifiers, subst, scope.tvarResources);
        if (res) fieldResources.set(label, res);
      }
    }
    if (fieldResources.size === 0 && rawTypeExpr?._tag === "TERow") {
      for (const field of rawTypeExpr.fields) {
        const res = resourceOfTypeExpr(field.type, qualifiers);
        if (res) fieldResources.set(normalizeFieldLabel(field.label), res);
      }
    }
    if (fieldResources.size === 0 && recordExpr?._tag === "Record") {
      for (const field of recordExpr.fields) {
        const res = resourceOfExpr(field.value, varEnv, false, scope);
        if (res) fieldResources.set(normalizeFieldLabel(field.label), res);
      }
    }

    if (fieldResources.size > 0) {
      const fieldBindings = new Map<string, ResourceBinding>();
      let summary: ResourceInfo | undefined;
      for (const [label, fieldInfo] of fieldResources) {
        summary = combineResource(summary, fieldInfo);
        const fieldName = `${name}.${label.replace(/^:/, "")}`;
        const fieldBinding: ResourceBinding = {
          id: nextBindingId++,
          name: fieldName,
          qualifier: fieldInfo.qualifier,
          typeName: fieldInfo.typeName,
          declSpan,
          closureDepth,
        };
        allBindings.set(fieldBinding.id, fieldBinding);
        state.set(fieldBinding.id, null);
        ownBindings.push(fieldBinding);
        fieldBindings.set(label, fieldBinding);
      }
      varEnv.set(name, {
        id: nextBindingId++,
        name,
        qualifier: summary!.qualifier,
        typeName: summary!.typeName,
        declSpan,
        closureDepth,
        fieldBindings,
      });
      return;
    }

    const info =
      resourceOfTypeExpr(rawTypeExpr, qualifiers) ??
      resourceOfType(rawType, qualifiers, subst, scope.tvarResources) ??
      fallbackInfo;
    if (info) {
      ownBindings.push(registerBinding(name, info, declSpan, closureDepth, varEnv, state));
    } else {
      // Non-linear binding shadows any outer linear variable of the same name.
      varEnv.delete(name);
    }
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
    scope?: CheckScope,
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
      const fromNt = resourceOfType(targetT, qualifiers, subst, scope?.tvarResources);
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
          return resourceOfType(targetT, qualifiers, subst, scope?.tvarResources);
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
              combined = combineResource(combined, resourceOfExpr(arg, varEnv, false, scope));
            }
            if (combined) return combined;
          }
          const scheme = typeEnv.get(expr.fn.name);
          if (scheme) {
            const ret = peelFnReturnType(scheme.type, expr.args.length, subst);
            const targetT = unwrapEffect ? unwrapEffectType(ret, subst) : ret;
            return resourceOfType(targetT, qualifiers, subst, scope?.tvarResources);
          }
        }
        return undefined;
      }
      case "Record": {
        let combined: ResourceInfo | undefined;
        for (const field of expr.fields) {
          combined = combineResource(combined, resourceOfExpr(field.value, varEnv, false, scope));
        }
        return combined;
      }
      case "Get": {
        if (expr.record._tag === "Var" && expr.label) {
          const fieldBinding = varEnv
            .get(expr.record.name)
            ?.fieldBindings?.get(normalizeFieldLabel(expr.label));
          if (fieldBinding) {
            return { qualifier: fieldBinding.qualifier, typeName: fieldBinding.typeName };
          }
        }
        return undefined;
      }
      case "If":
        return combineResource(
          resourceOfExpr(expr.then, varEnv, unwrapEffect, scope),
          resourceOfExpr(expr.else_, varEnv, unwrapEffect, scope),
        );
      case "Match": {
        let combined: ResourceInfo | undefined;
        for (const arm of expr.arms) {
          combined = combineResource(combined, resourceOfExpr(arm.body, varEnv, unwrapEffect, scope));
        }
        return combined;
      }
      default:
        return undefined;
    }
  };

  /** Bind a variable to the inferred/authored type of `valueExpr`. */
  const bindValueExpr = (
    name: string,
    valueExpr: CoreExpr,
    unwrapEffect: boolean,
    declSpan: Span,
    closureDepth: number,
    varEnv: Map<string, ResourceBinding>,
    state: ConsumptionState,
    ownBindings: ResourceBinding[],
    scope: CheckScope,
  ): void => {
    const nt = nodeTypes?.get(valueExpr.id);
    const te = typeExprOfExpr(valueExpr);
    registerTypedBinding(
      name,
      unwrapEffect ? unwrapEffectType(nt, subst) : nt,
      unwrapEffect ? unwrapEffectTypeExpr(te) : te,
      resourceOfExpr(valueExpr, varEnv, unwrapEffect, scope),
      declSpan,
      closureDepth,
      varEnv,
      state,
      ownBindings,
      scope,
      unwrapEffect ? undefined : valueExpr,
    );
  };

  /**
   * RFC 0039 Stage 2 — Rule 1 (Failure-channel linearity):
   * Inspect the inferred `Effect` error set of `expr` and record the live
   * consumption state on every declared error tag that was not already
   * captured explicitly by an inner `EffectFail`.
   */
  const recordEffectErrors = (
    expr: CoreExpr,
    state: ConsumptionState,
    innerFailMap: FailureStateMap,
    outFailMap: FailureStateMap,
    diverged: boolean,
  ): void => {
    mergeFailureMaps(outFailMap, innerFailMap);
    if (diverged) return;
    const nt = nodeTypes?.get(expr.id);
    if (!nt) return;
    const effectInfo = extractOperationalEffect(resolveType(nt, subst), expr.span);
    if (!effectInfo) return;
    for (const errKey of effectInfo.errors.keys()) {
      const normalized = errKey.startsWith("$") ? "*" : errKey;
      if (!innerFailMap.has(normalized) && !innerFailMap.has("*")) {
        recordFailureState(outFailMap, normalized, state);
      }
    }
  };

  /** Compute type-parameter -> ResourceInfo map for a scrutinee's inferred Type (e.g., Option<TxHandle>). */
  const scrutineeParamResources = (
    scrutineeType: Type | undefined,
    ctor: CtorMeta,
    scope: CheckScope,
  ): ReadonlyMap<string, ResourceInfo> | undefined => {
    if (ctor.typeParams.length === 0 || !scrutineeType) return undefined;
    const resolved = resolveType(scrutineeType, subst);
    if (resolved._tag !== "TApp" || resolved.args.length !== ctor.typeParams.length) {
      return undefined;
    }
    const map = new Map<string, ResourceInfo>();
    for (let i = 0; i < ctor.typeParams.length; i++) {
      const info = resourceOfType(resolved.args[i], qualifiers, subst, scope.tvarResources);
      if (info) map.set(ctor.typeParams[i]!, info);
    }
    return map.size > 0 ? map : undefined;
  };

  /**
   * RFC 0039 Stage 2 — Rule 1 (Failure-channel linearity):
   * Verify that every `:linear` binding in `bindings` has been consumed both on
   * the normal exit path (when `!diverged`) and along every escaping failure
   * snapshot in `failMap`, then delete the exiting binding IDs from both.
   */
  const checkUnconsumedOnExit = (
    bindings: readonly ResourceBinding[],
    state: ConsumptionState,
    outDiagnostics: LinearityDiagnostic[],
    failMap?: FailureStateMap,
    diverged = false,
  ): void => {
    const reported = new Set<number>();
    const reportIfUnconsumed = (binding: ResourceBinding, failureContext?: string): void => {
      if (binding.qualifier !== "linear" || reported.has(binding.id)) return;
      reported.add(binding.id);
      const suffix = failureContext
        ? ` before exiting scope on failure '${failureContext}'`
        : " before exiting scope";
      outDiagnostics.push({
        code: "linear/unconsumed",
        severity: "error",
        source: "linear",
        span: binding.declSpan,
        message: `Linear variable '${binding.name}' of type ${binding.typeName} is never consumed${suffix}`,
        help: `Consume '${binding.name}' exactly once on every normal and failure path before leaving this scope, or declare ${binding.typeName} as :affine if dropping it is intentional.`,
        details: {
          variable: binding.name,
          typeName: binding.typeName,
          qualifier: binding.qualifier,
          declarationSpan: binding.declSpan,
        },
      });
    };

    if (!diverged) {
      for (const b of bindings) {
        if (state.get(b.id) === null) {
          reportIfUnconsumed(b);
        }
      }
    }

    if (failMap) {
      for (const [errorTag, snapshots] of failMap) {
        for (const snap of snapshots) {
          for (const b of bindings) {
            if (snap.get(b.id) === null) {
              reportIfUnconsumed(b, errorTag);
            }
          }
          for (const b of bindings) {
            snap.delete(b.id);
          }
        }
      }
    }

    for (const b of bindings) {
      state.delete(b.id);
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
    outDiagnostics: LinearityDiagnostic[],
    branchLabels?: readonly string[],
  ): void => {
    if (branchStates.length === 0) return;
    if (branchStates.length === 1) {
      copyConsumptionState(beforeState, branchStates[0]!);
      return;
    }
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
          outDiagnostics.push({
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

  /** Consume a single scalar `ResourceBinding`, checking closure escape and double use. */
  const consumeSingleBinding = (
    binding: ResourceBinding,
    useSpan: Span,
    state: ConsumptionState,
    closureDepth: number,
    outDiagnostics: LinearityDiagnostic[],
  ): void => {
    // Closure escape check: referencing a linear/affine binding from an enclosing scope.
    if (binding.closureDepth < closureDepth) {
      outDiagnostics.push({
        code: "linear/closure-capture",
        severity: "error",
        source: "linear",
        span: useSpan,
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
        state.set(binding.id, useSpan);
      }
      return;
    }

    const prev = state.get(binding.id);
    if (prev !== undefined && prev !== null) {
      outDiagnostics.push({
        code: "linear/already-consumed",
        severity: "error",
        source: "linear",
        span: useSpan,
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
      state.set(binding.id, useSpan);
    }
  };

  /** Consume either a scalar binding or every resource field of a record binding. */
  const consumeBinding = (
    binding: ResourceBinding,
    useSpan: Span,
    state: ConsumptionState,
    closureDepth: number,
    outDiagnostics: LinearityDiagnostic[],
  ): void => {
    if (binding.fieldBindings) {
      for (const fieldBinding of binding.fieldBindings.values()) {
        consumeSingleBinding(fieldBinding, useSpan, state, closureDepth, outDiagnostics);
      }
      return;
    }
    consumeSingleBinding(binding, useSpan, state, closureDepth, outDiagnostics);
  };

  /**
   * RFC 0039 Stage 2 — Rule 4 (Per-field record linearity):
   * Consume a single field on a record binding if `rootName` tracks per-field
   * `fieldBindings`. Returns `true` when the access was handled via `fieldBindings`.
   */
  const consumeRecordField = (
    rootName: string,
    label: string,
    useSpan: Span,
    varEnv: ReadonlyMap<string, ResourceBinding>,
    state: ConsumptionState,
    closureDepth: number,
    outDiagnostics: LinearityDiagnostic[],
  ): boolean => {
    const root = varEnv.get(rootName);
    if (!root?.fieldBindings) return false;
    const fieldBinding = root.fieldBindings.get(normalizeFieldLabel(label));
    if (fieldBinding) {
      consumeSingleBinding(fieldBinding, useSpan, state, closureDepth, outDiagnostics);
    }
    return true;
  };

  /**
   * RFC 0039 Stage 2 — Rule 2 (Polymorphic and builtin linearity):
   * Check an instantiation of a polymorphic function or builtin with resource
   * arguments:
   * 1. User-defined local/top-level lambdas in `scope.localLams` have their body
   *    re-checked with the instantiated `tvarResources` (guarded by `activePolyCalls`
   *    keyed on the resource instantiation signature for termination).
   * 2. Builtins in `LINEAR_PRESERVING_BUILTINS` are permitted (their callbacks are
   *    checked separately at `App`).
   * 3. Builtins in `AFFINE_SAFE_DROPPING_BUILTINS` are rejected on `:linear`
   *    (`linear/unconsumed`) and permitted on `:affine`.
   * 4. Any other polymorphic function (`scheme.tvars.length > 0`) or builtin in
   *    `DUPLICATING_OR_ESCAPING_BUILTINS` (or `collectionOperations` not in the
   *    dropping allowlist) is conservatively rejected on BOTH `:linear` and `:affine`.
   */
  const checkPolymorphicCall = (
    fnName: string,
    instFnType: Type | undefined,
    argTypes: readonly (Type | undefined)[],
    resultType: Type | undefined,
    callSpan: Span,
    varEnv: ReadonlyMap<string, ResourceBinding>,
    scope: CheckScope,
  ): void => {
    if (varEnv.has(fnName) || ctorMap.has(fnName) || LINEAR_PRESERVING_BUILTINS.has(fnName)) {
      return;
    }

    const matchPolyType = (polyType: Type | undefined): Map<string, ResourceInfo> => {
      const matched = new Map<string, ResourceInfo>();
      if (!polyType) return matched;
      collectPolyTypeVarResources(
        polyType,
        instFnType,
        matched,
        qualifiers,
        subst,
        scope.tvarResources,
      );
      const paramTypes = extractParamTypes(polyType, argTypes.length, subst);
      for (let i = 0; i < paramTypes.length; i++) {
        collectPolyTypeVarResources(
          paramTypes[i],
          argTypes[i],
          matched,
          qualifiers,
          subst,
          scope.tvarResources,
        );
      }
      collectPolyTypeVarResources(
        peelFnReturnType(polyType, argTypes.length, subst),
        resultType,
        matched,
        qualifiers,
        subst,
        scope.tvarResources,
      );
      return matched;
    };

    const storedLam = scope.localLams.get(fnName);
    if (storedLam) {
      const userLam = storedLam.lam;
      // Prefer `nodeTypes.get(userLam.id)` because it carries the exact TVars /
      // rigid skolems used on inner AST nodes inside `userLam.body`.
      const lamType = nodeTypes?.get(userLam.id) ?? typeEnv.get(fnName)?.type;
      const tvarMap = matchPolyType(lamType);
      if (tvarMap.size === 0) return;

      const polyKey = `${userLam.id}|${[...tvarMap.entries()]
        .map(([k, v]) => `${k}:${v.qualifier}:${v.typeName}`)
        .sort()
        .join(",")}`;

      const replayDiagnostics = (subDiags: readonly LinearityDiagnostic[]): void => {
        for (const diag of subDiags) {
          scope.diagnostics.push({
            ...diag,
            span: callSpan,
            message: `In polymorphic call to '${fnName}': ${diag.message}`,
            details: diag.details
              ? { ...diag.details, declarationSpan: diag.details.declarationSpan ?? diag.span }
              : undefined,
          });
        }
      };

      const cached = checkedPolyCalls.get(polyKey);
      if (cached !== undefined) {
        replayDiagnostics(cached);
        return;
      }

      if (activePolyCalls.has(polyKey)) {
        for (let i = polyStack.length - 1; i >= 0; i--) {
          const frame = polyStack[i]!;
          if (frame.key === polyKey) break;
          frame.hitActiveCycle = true;
        }
        return;
      }

      const frame = { key: polyKey, hitActiveCycle: false };
      activePolyCalls.add(polyKey);
      polyStack.push(frame);
      const subDiagnostics: LinearityDiagnostic[] = [];
      const subScope: CheckScope = {
        diagnostics: subDiagnostics,
        tvarResources: tvarMap,
        localLams: storedLam.localLams,
      };
      try {
        checkExpr(userLam, new Map(), new Map(), 0, new Map(), subScope, lamType);
      } finally {
        polyStack.pop();
        activePolyCalls.delete(polyKey);
      }

      if (!frame.hitActiveCycle) {
        checkedPolyCalls.set(polyKey, subDiagnostics);
      } else {
        const parent = polyStack[polyStack.length - 1];
        if (parent) parent.hitActiveCycle = true;
      }

      replayDiagnostics(subDiagnostics);
      return;
    }

    const envScheme = typeEnv.get(fnName);
    const builtIn = builtinScheme(fnName);
    const scheme = envScheme ?? builtIn;
    const isAffineSafeDrop = AFFINE_SAFE_DROPPING_BUILTINS.has(fnName);
    // Special-form builtins typed directly in `infer-effect.ts` / `infer-collections.ts`
    // do not populate `typeEnv`, `builtinScheme`, or `nodeTypes.get(expr.fn.id)`.
    const isUnschemedSpecialOp = !scheme && !instFnType;
    const isKnownDupOrEscape =
      DUPLICATING_OR_ESCAPING_BUILTINS.has(fnName) ||
      fnName.startsWith("ref-") ||
      (collectionOperations.has(fnName) && !isAffineSafeDrop) ||
      (isUnschemedSpecialOp && !isAffineSafeDrop);

    let resource: ResourceInfo | undefined;
    if (scheme && scheme.tvars.length > 0) {
      for (const info of matchPolyType(scheme.type).values()) {
        resource = combineResource(resource, info);
      }
    } else if (isAffineSafeDrop || isKnownDupOrEscape) {
      for (const argType of argTypes) {
        resource = combineResource(
          resource,
          resourceOfType(argType, qualifiers, subst, scope.tvarResources),
        );
      }
    }
    if (!resource) return;

    if (isAffineSafeDrop) {
      if (resource.qualifier === "linear") {
        scope.diagnostics.push({
          code: "linear/unconsumed",
          severity: "error",
          source: "linear",
          span: callSpan,
          message: `Builtin '${fnName}' drops linear value of type ${resource.typeName}`,
          help: `Consume every linear ${resource.typeName} explicitly instead of passing it to '${fnName}', or declare ${resource.typeName} as :affine.`,
          details: {
            variable: fnName,
            typeName: resource.typeName,
            qualifier: resource.qualifier,
          },
        });
      }
      return;
    }

    // Conservative rejection for any polymorphic or duplicating/escaping builtin
    // not on `LINEAR_PRESERVING_BUILTINS` or `AFFINE_SAFE_DROPPING_BUILTINS`.
    const code: LinearityDiagnosticCode =
      resource.qualifier === "linear" && !isKnownDupOrEscape
        ? "linear/unconsumed"
        : "linear/already-consumed";
    scope.diagnostics.push({
      code,
      severity: "error",
      source: "linear",
      span: callSpan,
      message: `Cannot instantiate polymorphic '${fnName}' with ${resource.qualifier} type ${resource.typeName}`,
      help: `Only linearity-preserving operations may accept ${resource.qualifier} values polymorphically; handle ${resource.typeName} with a concrete function.`,
      details: {
        variable: fnName,
        typeName: resource.typeName,
        qualifier: resource.qualifier,
      },
    });
  };

  /**
   * RFC 0039 Stage 2 — Rule 4 (Pattern bindings):
   * Bind sub-patterns of a constructor pattern (`Some`, `Ok`, `Err`, or user ADT)
   * from `scrutineeType` and `ctorMap`.
   */
  const bindConstructorPattern = (
    ctorName: string,
    subPatterns: readonly SExpr[],
    scrutineeType: Type | undefined,
    varEnv: Map<string, ResourceBinding>,
    state: ConsumptionState,
    ownBindings: ResourceBinding[],
    closureDepth: number,
    scope: CheckScope,
    fallbackSpan?: Span,
  ): void => {
    const shortName = ctorName.slice(ctorName.lastIndexOf(".") + 1);
    const resolved = scrutineeType ? resolveType(scrutineeType, subst) : undefined;
    if (resolved?._tag === "TApp" && subPatterns.length >= 1) {
      if (
        (shortName === "Some" && resolved.args.length === 1) ||
        (shortName === "Ok" && resolved.args.length === 2)
      ) {
        bindDataPattern(
          subPatterns[0]!,
          resolved.args[0],
          undefined,
          varEnv,
          state,
          ownBindings,
          closureDepth,
          scope,
          undefined,
          fallbackSpan,
        );
        return;
      }
      if (shortName === "Err" && resolved.args.length === 2) {
        bindDataPattern(
          subPatterns[0]!,
          resolved.args[1],
          undefined,
          varEnv,
          state,
          ownBindings,
          closureDepth,
          scope,
          undefined,
          fallbackSpan,
        );
        return;
      }
    }

    const ctor = ctorMap.get(ctorName) ?? ctorMap.get(shortName);
    if (!ctor) {
      // Fallback for imported ADT constructors not declared in the current module:
      // reconstruct field types from the constructor's HM scheme in `typeEnv`.
      const ctorScheme = typeEnv.get(ctorName) ?? typeEnv.get(shortName);
      if (!ctorScheme) return;
      const fieldTypes = extractParamTypes(ctorScheme.type, subPatterns.length, subst);
      const retType = peelFnReturnType(ctorScheme.type, subPatterns.length, subst);
      const matchedTvars = new Map<string, ResourceInfo>(scope.tvarResources ?? []);
      collectPolyTypeVarResources(
        retType,
        resolved,
        matchedTvars,
        qualifiers,
        subst,
        scope.tvarResources,
      );
      const ctorScope: CheckScope =
        matchedTvars.size > 0 ? { ...scope, tvarResources: matchedTvars } : scope;
      for (let i = 0; i < subPatterns.length; i++) {
        bindDataPattern(
          subPatterns[i]!,
          fieldTypes[i],
          undefined,
          varEnv,
          state,
          ownBindings,
          closureDepth,
          ctorScope,
          undefined,
          fallbackSpan,
        );
      }
      return;
    }
    const paramRes = scrutineeParamResources(resolved, ctor, scope);
    for (let i = 0; i < subPatterns.length; i++) {
      const fieldInfo = resourceOfTypeExpr(ctor.fields[i], qualifiers, paramRes);
      bindDataPattern(
        subPatterns[i]!,
        undefined,
        fieldInfo,
        varEnv,
        state,
        ownBindings,
        closureDepth,
        scope,
        undefined,
        fallbackSpan,
      );
    }
  };

  /**
   * RFC 0039 Stage 2 — Rule 4 (Pattern bindings):
   * Register all resource bindings introduced by a destructuring pattern
   * (`let` destructuring and `match` `PData` / `PVariant` patterns), rejecting
   * wildcard `_` drops, truncated vector patterns, omitted linear map fields,
   * and `:as` aliasing of destructured resources.
   */
  const bindDataPattern = (
    pat: SExpr,
    patType: Type | undefined,
    fallbackInfo: ResourceInfo | undefined,
    varEnv: Map<string, ResourceBinding>,
    state: ConsumptionState,
    ownBindings: ResourceBinding[],
    closureDepth: number,
    scope: CheckScope,
    literalVecArity?: number,
    spanOverride?: Span,
  ): void => {
    const resolved = patType ? resolveType(patType, subst) : undefined;
    const patRes = resourceOfType(resolved, qualifiers, subst, scope.tvarResources) ?? fallbackInfo;
    const patSpan = spanOverride ?? sexprSpan(pat);

    if (pat._tag === "Sym") {
      if (pat.name === "_") {
        if (patRes?.qualifier === "linear") {
          scope.diagnostics.push({
            code: "linear/unconsumed",
            severity: "error",
            source: "linear",
            span: patSpan,
            message: `Wildcard pattern '_' drops linear value of type ${patRes.typeName}`,
            help: `Bind and consume the linear ${patRes.typeName} instead of discarding it with '_'.`,
            details: {
              variable: "_",
              typeName: patRes.typeName,
              qualifier: "linear",
            },
          });
        }
        return;
      }
      if (!pat.name.startsWith(":") && !/^[A-Z]/.test(pat.name)) {
        registerTypedBinding(
          pat.name,
          resolved,
          undefined,
          fallbackInfo,
          patSpan,
          closureDepth,
          varEnv,
          state,
          ownBindings,
          scope,
        );
      }
      return;
    }

    if (pat._tag === "Vector") {
      const tupleArgs =
        resolved?._tag === "TApp" &&
        resolved.con._tag === "TCon" &&
        resolved.con.name === "Tuple"
          ? resolved.args
          : undefined;
      const elemType = extractListElemType(resolved, subst);
      let hasRest = false;
      let fixedCount = 0;

      for (let i = 0; i < pat.items.length; i++) {
        const item = pat.items[i]!;
        if (item._tag === "Sym" && item.name === "&") {
          hasRest = true;
          const restPat = pat.items[i + 1];
          if (restPat) {
            bindDataPattern(
              restPat,
              resolved,
              fallbackInfo,
              varEnv,
              state,
              ownBindings,
              closureDepth,
              scope,
            );
          }
          break;
        }
        fixedCount++;
        const itemType = tupleArgs?.[i] ?? elemType;
        const itemFallback = itemType
          ? resourceOfType(itemType, qualifiers, subst, scope.tvarResources)
          : fallbackInfo;
        bindDataPattern(
          item,
          itemType,
          itemFallback,
          varEnv,
          state,
          ownBindings,
          closureDepth,
          scope,
        );
      }

      if (!hasRest && literalVecArity !== undefined && fixedCount < literalVecArity) {
        const droppedRes =
          resourceOfType(elemType, qualifiers, subst, scope.tvarResources) ?? fallbackInfo;
        if (droppedRes?.qualifier === "linear") {
          scope.diagnostics.push({
            code: "linear/unconsumed",
            severity: "error",
            source: "linear",
            span: patSpan,
            message: `Vector destructuring pattern drops unmentioned linear element of type ${droppedRes.typeName}`,
            help: `Bind every linear element of the vector or capture the remaining elements with '& rest'.`,
            details: {
              variable: "_",
              typeName: droppedRes.typeName,
              qualifier: "linear",
            },
          });
        }
      }
      return;
    }

    if (pat._tag === "Map") {
      const fieldTypes = extractRowFields(resolved, subst);
      const boundLabels = new Set<string>();
      let asTarget: Extract<SExpr, { readonly _tag: "Sym" }> | undefined;

      for (const [k, v] of pat.pairs) {
        if (k._tag === "Sym" && k.name === ":keys" && v._tag === "Vector") {
          for (const keySym of v.items) {
            if (keySym._tag === "Sym") {
              const label = normalizeFieldLabel(keySym.name);
              boundLabels.add(label);
              bindDataPattern(
                keySym,
                fieldTypes?.get(label),
                undefined,
                varEnv,
                state,
                ownBindings,
                closureDepth,
                scope,
              );
            }
          }
        } else if (k._tag === "Sym" && k.name === ":as" && v._tag === "Sym") {
          asTarget = v;
        } else {
          const rawKey = k._tag === "Sym" ? k.name : k._tag === "Str" ? k.value : undefined;
          if (rawKey) {
            const label = normalizeFieldLabel(rawKey);
            boundLabels.add(label);
            bindDataPattern(
              v,
              fieldTypes?.get(label),
              undefined,
              varEnv,
              state,
              ownBindings,
              closureDepth,
              scope,
            );
          }
        }
      }

      if (asTarget) {
        const destructuredResource = [...boundLabels].some((label) =>
          Boolean(resourceOfType(fieldTypes?.get(label), qualifiers, subst, scope.tvarResources)),
        );
        if (destructuredResource && patRes) {
          scope.diagnostics.push({
            code: "linear/already-consumed",
            severity: "error",
            source: "linear",
            span: sexprSpan(asTarget),
            message: `Cannot bind ':as ${asTarget.name}' alongside destructured ${patRes.qualifier} field of type ${patRes.typeName}`,
            help: `Either destructure individual fields or bind the whole record without ':as', not both.`,
            details: {
              variable: asTarget.name,
              typeName: patRes.typeName,
              qualifier: patRes.qualifier,
            },
          });
        } else {
          bindDataPattern(
            asTarget,
            resolved,
            fallbackInfo,
            varEnv,
            state,
            ownBindings,
            closureDepth,
            scope,
          );
        }
      } else if (fieldTypes) {
        for (const [label, fieldType] of fieldTypes) {
          if (boundLabels.has(label)) continue;
          const omittedRes = resourceOfType(fieldType, qualifiers, subst, scope.tvarResources);
          if (omittedRes?.qualifier === "linear") {
            scope.diagnostics.push({
              code: "linear/unconsumed",
              severity: "error",
              source: "linear",
              span: patSpan,
              message: `Map destructuring pattern omits linear field ${label} of type ${omittedRes.typeName}`,
              help: `Bind and consume linear field ${label} in the destructuring pattern.`,
              details: {
                variable: label,
                typeName: omittedRes.typeName,
                qualifier: "linear",
              },
            });
          }
        }
      }
      return;
    }

    if (pat._tag === "List" && pat.items[0]?._tag === "Sym") {
      bindConstructorPattern(
        pat.items[0].name,
        pat.items.slice(1),
        resolved,
        varEnv,
        state,
        ownBindings,
        closureDepth,
        scope,
      );
    }
  };

  /**
   * RFC 0039 Stage 2 — Rule 1 (Failure-channel linearity):
   * Evaluate an effectful sub-expression on a cloned consumption state and
   * collect both its normal exit state and all failure-edge snapshots.
   */
  const runEffectSubexpr = (
    target: CoreExpr,
    varEnv: ReadonlyMap<string, ResourceBinding>,
    startState: ConsumptionState,
    closureDepth: number,
    scope: CheckScope,
  ): {
    readonly state: ConsumptionState;
    readonly failMap: FailureStateMap;
    readonly diverged: boolean;
  } => {
    const nextState: ConsumptionState = new Map(startState);
    const innerFailMap: FailureStateMap = new Map();
    const outFailMap: FailureStateMap = new Map();
    const diverged = checkExpr(target, varEnv, nextState, closureDepth, innerFailMap, scope);
    recordEffectErrors(target, nextState, innerFailMap, outFailMap, diverged);
    return { state: nextState, failMap: outFailMap, diverged };
  };

  /**
   * Walk `expr`, updating `state` in place with consumption events, recording
   * any failure-edge consumption snapshots into `failMap`, and appending
   * linearity violations to `scope.diagnostics`.
   *
   * Returns `true` when `expr` unconditionally diverges (e.g., `EffectFail` or
   * all control-flow branches diverge), so enclosing sequences and joins do not
   * treat unreachable code as a normal exit.
   */
  const checkExpr = (
    expr: CoreExpr,
    varEnv: ReadonlyMap<string, ResourceBinding>,
    state: ConsumptionState,
    closureDepth: number,
    failMap: FailureStateMap,
    scope: CheckScope,
    expectedType?: Type,
    expectedTypeExpr?: TypeExpr,
    skipPolyCheck = false,
  ): boolean => {
    // RFC 0039 Stage 2 — Rule 9 (Linear-to-Unknown coercion):
    // Reject passing, returning, or ascribing any :linear or :affine value (or
    // compound type containing one) where Unknown is expected.
    if ((expectedType || expectedTypeExpr) && expr._tag !== "Lam" && expr._tag !== "Def") {
      const resolvedExpected = expectedType ? resolveType(expectedType, subst) : undefined;
      const unknownCoercion =
        findUnknownCoercion(
          nodeTypes?.get(expr.id),
          expectedType,
          qualifiers,
          subst,
          scope.tvarResources,
        ) ??
        ((resolvedExpected?._tag === "TCon" && resolvedExpected.name === "Unknown") ||
        (expectedTypeExpr?._tag === "TESym" && expectedTypeExpr.name === "Unknown")
          ? resourceOfExpr(expr, varEnv, false, scope)
          : undefined);

      if (unknownCoercion) {
        scope.diagnostics.push({
          code: "linear/unknown-coercion",
          severity: "error",
          source: "linear",
          span: expr.span,
          message: `Cannot coerce ${unknownCoercion.qualifier} value of type ${unknownCoercion.typeName} to Unknown`,
          help: `Keep the concrete resource type ${unknownCoercion.typeName} instead of widening to Unknown.`,
          details: {
            variable: expr._tag === "Var" ? expr.name : unknownCoercion.typeName,
            typeName: unknownCoercion.typeName,
            qualifier: unknownCoercion.qualifier,
          },
        });
      }
    }

    switch (expr._tag) {
      case "Lit":
      case "TypeDef":
      case "DefClass":
      case "DefService":
        return false;

      case "Var": {
        const binding = varEnv.get(expr.name);
        if (binding) {
          consumeBinding(binding, expr.span, state, closureDepth, scope.diagnostics);
          return false;
        }

        // RFC 0039 Stage 2 — Rule 4 (Per-field record linearity):
        // Dotted field references like `box.a` consume only field `:a` when `box`
        // tracks per-field bindings.
        const dotIdx = expr.name.indexOf(".");
        if (dotIdx > 0 && dotIdx < expr.name.length - 1) {
          const rootName = expr.name.slice(0, dotIdx);
          const fieldName = expr.name.slice(dotIdx + 1);
          if (
            consumeRecordField(
              rootName,
              fieldName,
              expr.span,
              varEnv,
              state,
              closureDepth,
              scope.diagnostics,
            )
          ) {
            return false;
          }
          const root = varEnv.get(rootName);
          if (root) {
            consumeBinding(root, expr.span, state, closureDepth, scope.diagnostics);
            return false;
          }
        }

        // RFC 0039 Stage 2 — Rule 2 (Polymorphic linearity):
        // Check first-class references to polymorphic functions instantiated at
        // a resource type (skipped when the caller `App` already checks it).
        if (!skipPolyCheck) {
          checkPolymorphicCall(
            expr.name,
            nodeTypes?.get(expr.id),
            [],
            undefined,
            expr.span,
            varEnv,
            scope,
          );
        }
        return false;
      }

      case "Lam": {
        const nextDepth = closureDepth + 1;
        const lamEnv = new Map(varEnv);
        const inferredLamType = nodeTypes?.get(expr.id);
        const lamType = inferredLamType ?? expectedType;
        const inferredParamTypes = extractParamTypes(inferredLamType, expr.params.length, subst);
        const expectedParamTypes = extractParamTypes(expectedType, expr.params.length, subst);
        const paramTypeExprs = extractParamTypeExprs(expectedTypeExpr, expr.params.length);
        const ownBindings: ResourceBinding[] = [];

        for (let i = 0; i < expr.params.length; i++) {
          const param = expr.params[i]!;
          const inferredP = inferredParamTypes[i];
          const expectedP = expectedParamTypes[i];
          // Prefer the instantiated inferred type over an uninstantiated generic
          // `expectedType` (e.g., inline lambdas passed to polymorphic `map`),
          // while falling back to `expectedP` if `expectedP` carries a resource
          // alias or row that `inferredP` erased.
          const effectiveParamType =
            inferredP &&
            (resourceOfType(inferredP, qualifiers, subst, scope.tvarResources) ||
              !expectedP ||
              !resourceOfType(expectedP, qualifiers, subst, scope.tvarResources))
              ? inferredP
              : expectedP;
          registerTypedBinding(
            param.name,
            effectiveParamType,
            paramTypeExprs[i],
            undefined,
            param.span,
            nextDepth,
            lamEnv,
            state,
            ownBindings,
            scope,
          );
        }
        if (expr.restParam) {
          lamEnv.delete(expr.restParam.name);
        }

        const bodyRetType =
          peelFnReturnType(expectedType, expr.params.length, subst) ??
          peelFnReturnType(lamType, expr.params.length, subst);
        const bodyRetTypeExpr = peelFnReturnTypeExpr(expectedTypeExpr, expr.params.length);
        const innerFailMap: FailureStateMap = new Map();
        const lamFailMap: FailureStateMap = new Map();
        const bodyDiverged = checkExpr(
          expr.body,
          lamEnv,
          state,
          nextDepth,
          innerFailMap,
          scope,
          bodyRetType,
          bodyRetTypeExpr,
        );
        recordEffectErrors(expr.body, state, innerFailMap, lamFailMap, bodyDiverged);
        checkUnconsumedOnExit(ownBindings, state, scope.diagnostics, lamFailMap, bodyDiverged);
        return false;
      }

      case "App": {
        // RFC 0039 Stage 2 — Rule 1 (Failure-channel linearity):
        // Effect combinators (`ensuring`, `result`, `option`, `or-else-succeed`)
        // intercept or run finalizers on failure edges and must track resource
        // consumption across both success and failure paths.
        if (expr.fn._tag === "Var" && !varEnv.has(expr.fn.name)) {
          const opName = expr.fn.name;
          if (opName === "ensuring" && expr.args.length === 2) {
            const bodySub = runEffectSubexpr(expr.args[0]!, varEnv, state, closureDepth, scope);
            if (!bodySub.diverged) {
              checkExpr(expr.args[1]!, varEnv, bodySub.state, closureDepth, failMap, scope);
              copyConsumptionState(state, bodySub.state);
            }
            for (const [errorTag, snapshots] of bodySub.failMap) {
              for (const snap of snapshots) {
                const finState: ConsumptionState = new Map(snap);
                checkExpr(expr.args[1]!, varEnv, finState, closureDepth, failMap, scope);
                recordFailureState(failMap, errorTag, finState);
              }
            }
            return bodySub.diverged;
          }

          if (
            (opName === "result" || opName === "option" || opName === "or-else-succeed") &&
            expr.args.length >= 1
          ) {
            const bodySub = runEffectSubexpr(expr.args[0]!, varEnv, state, closureDepth, scope);
            const exits: ConsumptionState[] = [];
            const labels: string[] = [];
            if (!bodySub.diverged) {
              exits.push(bodySub.state);
              labels.push("the success path");
            }
            if (opName === "or-else-succeed" && expr.args.length === 2) {
              const allFailures: ConsumptionState[] = [];
              for (const snaps of bodySub.failMap.values()) {
                allFailures.push(...snaps);
              }
              for (const failSnap of dedupConsumptionStates(allFailures, state)) {
                const fbState: ConsumptionState = new Map(failSnap);
                const fbDiverged = checkExpr(
                  expr.args[1]!,
                  varEnv,
                  fbState,
                  closureDepth,
                  failMap,
                  scope,
                );
                if (!fbDiverged) {
                  exits.push(fbState);
                  labels.push("the fallback");
                }
              }
            } else {
              for (const [errorTag, snaps] of bodySub.failMap) {
                for (const snap of snaps) {
                  exits.push(snap);
                  labels.push(errorTag === "*" ? "the failure path" : `failure '${errorTag}'`);
                }
              }
            }
            if (exits.length === 0) return true;
            joinBranches(exits, state, allBindings, expr.span, scope.diagnostics, labels);
            return false;
          }

          if (opName === "__vector") {
            const elemType = extractListElemType(nodeTypes?.get(expr.id), subst);
            for (const arg of expr.args) {
              checkExpr(arg, varEnv, state, closureDepth, failMap, scope, elemType);
            }
            return false;
          }
        }

        const argTypes = expr.args.map((arg) => nodeTypes?.get(arg.id));
        let calleeParamTypes: (Type | undefined)[] = [];
        let calleeParamTypeExprs: (TypeExpr | undefined)[] = [];
        let skipArgIndex = -1;

        if (expr.fn._tag === "Var") {
          const fnName = expr.fn.name;
          checkExpr(expr.fn, varEnv, state, closureDepth, failMap, scope, undefined, undefined, true);
          checkPolymorphicCall(
            fnName,
            nodeTypes?.get(expr.fn.id),
            argTypes,
            nodeTypes?.get(expr.id),
            expr.span,
            varEnv,
            scope,
          );
          // Prefer instantiated `nodeTypes.get(expr.fn.id)` so inline callbacks
          // passed to polymorphic HOFs like `map`/`for-each`/`reduce` receive
          // their instantiated element types rather than uninstantiated TVars,
          // while still falling back to `typeEnv`/`builtinScheme` when `nodeTypes`
          // is absent (e.g., standalone callers or Unknown-typed builtins).
          const fnInstType =
            nodeTypes?.get(expr.fn.id) ??
            typeEnv.get(fnName)?.type ??
            builtinScheme(fnName)?.type;
          const fnSchemeType = typeEnv.get(fnName)?.type ?? builtinScheme(fnName)?.type;
          const instParams = extractParamTypes(fnInstType, expr.args.length, subst);
          const schemeParams = extractParamTypes(fnSchemeType, expr.args.length, subst);
          calleeParamTypes = instParams.map((ip, idx) => {
            const sp = schemeParams[idx];
            // Preserve `Unknown` from the declared scheme so Rule 9 still catches
            // coercion even if HM left an inferred type variable or narrowed it.
            if (sp && resolveType(sp, subst)._tag === "TCon" && (resolveType(sp, subst) as Extract<Type, { _tag: "TCon" }>).name === "Unknown") {
              return sp;
            }
            return ip ?? sp;
          });
          calleeParamTypeExprs = extractParamTypeExprs(defSignatures.get(fnName), expr.args.length);

          // RFC 0039 Stage 2 — Rule 2 (Polymorphic callbacks in HOF builtins):
          // Explicitly check callbacks passed to `map`, `for-each`, and `reduce`
          // against the element type, and skip redundant Var re-checking on that arg.
          if ((fnName === "map" || fnName === "for-each") && expr.args.length >= 2) {
            const cbIndex = fnName === "map" ? 0 : 1;
            const listIndex = 1 - cbIndex;
            const cbExpr = expr.args[cbIndex]!;
            const elemType = extractListElemType(argTypes[listIndex], subst);
            if (cbExpr._tag === "Var" && elemType) {
              checkPolymorphicCall(
                cbExpr.name,
                nodeTypes?.get(cbExpr.id),
                [elemType],
                undefined,
                cbExpr.span,
                varEnv,
                scope,
              );
              skipArgIndex = cbIndex;
            }
          } else if (fnName === "reduce" && expr.args.length >= 3 && expr.args[0]?._tag === "Var") {
            const cbExpr = expr.args[0];
            const elemType = extractListElemType(argTypes[2], subst);
            if (argTypes[1] || elemType) {
              checkPolymorphicCall(
                cbExpr.name,
                nodeTypes?.get(cbExpr.id),
                [argTypes[1], elemType],
                argTypes[1],
                cbExpr.span,
                varEnv,
                scope,
              );
              skipArgIndex = 0;
            }
          }
        } else {
          checkExpr(expr.fn, varEnv, state, closureDepth, failMap, scope);
          calleeParamTypes = extractParamTypes(nodeTypes?.get(expr.fn.id), expr.args.length, subst);
        }

        for (let i = 0; i < expr.args.length; i++) {
          checkExpr(
            expr.args[i]!,
            varEnv,
            state,
            closureDepth,
            failMap,
            scope,
            calleeParamTypes[i],
            calleeParamTypeExprs[i],
            i === skipArgIndex,
          );
        }
        return false;
      }

      case "Let":
      case "EffectDo": {
        const unwrapEffect = expr._tag === "EffectDo";
        const localEnv = new Map(varEnv);
        const nextLocalLams = new Map(scope.localLams);
        const localScope: CheckScope = { ...scope, localLams: nextLocalLams };
        const ownBindings: ResourceBinding[] = [];
        let diverged = false;

        for (const binding of expr.bindings) {
          if (unwrapEffect) {
            // RFC 0039 Stage 2 — Rule 1 (Failure-channel linearity):
            // Each effect bind in `do!` can fail with its declared error set while
            // previously bound linear resources are live.
            const stepFailMap: FailureStateMap = new Map();
            const stepDiverged = checkExpr(
              binding.expr,
              localEnv,
              state,
              closureDepth,
              stepFailMap,
              localScope,
            );
            recordEffectErrors(binding.expr, state, stepFailMap, failMap, stepDiverged);
            if (stepDiverged) {
              diverged = true;
              break;
            }
          } else {
            const stepDiverged = checkExpr(
              binding.expr,
              localEnv,
              state,
              closureDepth,
              failMap,
              localScope,
            );
            if (stepDiverged) {
              diverged = true;
              break;
            }
          }

          const boundLam = !unwrapEffect ? unwrapLamExpr(binding.expr) : undefined;
          if (boundLam) {
            nextLocalLams.set(binding.name, { lam: boundLam, localLams: nextLocalLams });
          } else {
            nextLocalLams.delete(binding.name);
          }

          bindValueExpr(
            binding.name,
            binding.expr,
            unwrapEffect,
            binding.span,
            closureDepth,
            localEnv,
            state,
            ownBindings,
            localScope,
          );
        }

        if (!diverged) {
          if (unwrapEffect) {
            const bodyFailMap: FailureStateMap = new Map();
            diverged = checkExpr(
              expr.body,
              localEnv,
              state,
              closureDepth,
              bodyFailMap,
              localScope,
            );
            recordEffectErrors(expr.body, state, bodyFailMap, failMap, diverged);
          } else {
            diverged = checkExpr(
              expr.body,
              localEnv,
              state,
              closureDepth,
              failMap,
              localScope,
              expectedType,
              expectedTypeExpr,
            );
          }
        }

        checkUnconsumedOnExit(ownBindings, state, scope.diagnostics, failMap, diverged);
        return diverged;
      }

      case "If": {
        if (checkExpr(expr.cond, varEnv, state, closureDepth, failMap, scope)) {
          return true;
        }
        const branchExpectedType = expectedType ?? nodeTypes?.get(expr.id);
        const thenState: ConsumptionState = new Map(state);
        const elseState: ConsumptionState = new Map(state);
        const thenDiverged = checkExpr(
          expr.then,
          varEnv,
          thenState,
          closureDepth,
          failMap,
          scope,
          branchExpectedType,
          expectedTypeExpr,
        );
        const elseDiverged = checkExpr(
          expr.else_,
          varEnv,
          elseState,
          closureDepth,
          failMap,
          scope,
          branchExpectedType,
          expectedTypeExpr,
        );
        if (thenDiverged && elseDiverged) return true;
        if (thenDiverged) {
          copyConsumptionState(state, elseState);
        } else if (elseDiverged) {
          copyConsumptionState(state, thenState);
        } else {
          joinBranches([thenState, elseState], state, allBindings, expr.span, scope.diagnostics, [
            "the then-branch",
            "the else-branch",
          ]);
        }
        return false;
      }

      case "Match": {
        const scrutInfo = resourceOfExpr(expr.scrutinee, varEnv, false, scope);
        const scrutType = nodeTypes?.get(expr.scrutinee.id);
        const literalVecArity =
          expr.scrutinee._tag === "App" &&
          expr.scrutinee.fn._tag === "Var" &&
          expr.scrutinee.fn.name === "__vector"
            ? expr.scrutinee.args.length
            : undefined;
        if (checkExpr(expr.scrutinee, varEnv, state, closureDepth, failMap, scope)) {
          return true;
        }

        const matchExpectedType = expectedType ?? nodeTypes?.get(expr.id);
        const armStates: ConsumptionState[] = [];
        const armLabels: string[] = [];

        for (let i = 0; i < expr.arms.length; i++) {
          const arm = expr.arms[i]!;
          const armState: ConsumptionState = new Map(state);
          const armEnv = new Map(varEnv);
          const armBindings: ResourceBinding[] = [];
          const armFailMap: FailureStateMap = new Map();
          let armLabel = `arm ${i + 1}`;

          if (arm.pattern._tag === "PWild") {
            armLabel = "wildcard arm `_`";
            if (scrutInfo && scrutInfo.qualifier === "linear") {
              scope.diagnostics.push({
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
            armLabel = `arm '${arm.pattern.name}'`;
            const syntheticLoc = {
              start: arm.body.span.start,
              end: arm.body.span.end,
              line: 1,
              col: 1,
            };
            const subPats: SExpr[] = arm.pattern.vars.map((v) => ({
              _tag: "Sym" as const,
              name: v,
              loc: syntheticLoc,
            }));
            bindConstructorPattern(
              arm.pattern.name,
              subPats,
              scrutType,
              armEnv,
              armState,
              armBindings,
              closureDepth,
              scope,
              arm.body.span,
            );
          } else if (arm.pattern._tag === "PData") {
            // RFC 0039 Stage 2 — Rule 4 (Pattern bindings):
            // Both `let` destructuring and `match` variable/vector/map patterns lower to `PData`.
            bindDataPattern(
              arm.pattern.syntax,
              scrutType,
              scrutInfo,
              armEnv,
              armState,
              armBindings,
              closureDepth,
              scope,
              literalVecArity,
            );
          } else if (arm.pattern._tag === "PVariant") {
            armLabel = `arm '${arm.pattern.tag}'`;
            if (arm.pattern.payload) {
              let payloadType: Type | undefined;
              const resolvedScrut = scrutType ? resolveType(scrutType, subst) : undefined;
              if (resolvedScrut?._tag === "TVariant") {
                let cur = resolvedScrut.row;
                while (cur._tag === "RExtend") {
                  if (
                    cur.label === arm.pattern.tag ||
                    cur.label === normalizeFieldLabel(arm.pattern.tag)
                  ) {
                    payloadType = cur.type;
                    break;
                  }
                  cur = cur.tail;
                }
              }
              bindDataPattern(
                arm.pattern.payload,
                payloadType,
                undefined,
                armEnv,
                armState,
                armBindings,
                closureDepth,
                scope,
              );
            }
          }

          const armDiverged = checkExpr(
            arm.body,
            armEnv,
            armState,
            closureDepth,
            armFailMap,
            scope,
            matchExpectedType,
            expectedTypeExpr,
          );
          checkUnconsumedOnExit(armBindings, armState, scope.diagnostics, armFailMap, armDiverged);
          mergeFailureMaps(failMap, armFailMap);
          if (!armDiverged) {
            armStates.push(armState);
            armLabels.push(armLabel);
          }
        }

        if (armStates.length === 0) {
          return expr.arms.length > 0;
        }
        joinBranches(armStates, state, allBindings, expr.span, scope.diagnostics, armLabels);
        return false;
      }

      case "Record": {
        const expectedFields = extractRowFields(expectedType, subst);
        for (const field of expr.fields) {
          const expectedFieldType = expectedFields?.get(normalizeFieldLabel(field.label));
          checkExpr(field.value, varEnv, state, closureDepth, failMap, scope, expectedFieldType);
        }
        return false;
      }

      case "Get": {
        // RFC 0039 Stage 2 — Rule 4 (Per-field record linearity):
        // Field projection `(get box :a)` consumes only field `:a` when `box`
        // tracks per-field bindings.
        if (expr.record._tag === "Var" && expr.label && !expr.key) {
          if (
            consumeRecordField(
              expr.record.name,
              expr.label,
              expr.span,
              varEnv,
              state,
              closureDepth,
              scope.diagnostics,
            )
          ) {
            return false;
          }
        }
        checkExpr(expr.record, varEnv, state, closureDepth, failMap, scope);
        if (expr.key) {
          checkExpr(expr.key, varEnv, state, closureDepth, failMap, scope);
        }
        return false;
      }

      case "Ascribe": {
        return checkExpr(
          expr.expr,
          varEnv,
          state,
          closureDepth,
          failMap,
          scope,
          nodeTypes?.get(expr.id),
          expr.typeExpr,
        );
      }

      case "EffectFail": {
        // RFC 0039 Stage 2 — Rule 1 (Failure-channel linearity):
        // Record the live consumption state on the raised error edge and mark
        // this branch as unconditionally diverging.
        checkExpr(expr.payload, varEnv, state, closureDepth, failMap, scope);
        recordFailureState(failMap, expr.errorName || "*", state);
        return true;
      }

      case "EffectCatch": {
        // RFC 0039 Stage 2 — Rule 1 (Failure-channel linearity):
        // Include BOTH the non-failing success path AND every caught failure arm
        // in the branch-join check, and forward uncaught failure edges outward.
        const bodySub = runEffectSubexpr(expr.body, varEnv, state, closureDepth, scope);
        const exitStates: ConsumptionState[] = [];
        const exitLabels: string[] = [];
        if (!bodySub.diverged) {
          exitStates.push(bodySub.state);
          exitLabels.push("the non-failing path");
        }

        const caughtTags = new Set<string>();
        let caughtAll = false;
        for (const arm of expr.arms) {
          const matchingSnaps: ConsumptionState[] = [];
          if (arm.errorName === "_") {
            caughtAll = true;
            for (const [errorTag, snaps] of bodySub.failMap) {
              if (!caughtTags.has(errorTag)) {
                matchingSnaps.push(...snaps);
              }
            }
          } else {
            caughtTags.add(arm.errorName);
            matchingSnaps.push(
              ...(bodySub.failMap.get(arm.errorName) ?? []),
              ...(bodySub.failMap.get("*") ?? []),
            );
          }

          const armLabel =
            arm.errorName === "_" ? "catch-all arm" : `catch arm '${arm.errorName}'`;
          for (const snap of dedupConsumptionStates(matchingSnaps, state)) {
            const armEnv = new Map(varEnv);
            armEnv.delete(arm.binding.name);
            const armSub = runEffectSubexpr(arm.handler, armEnv, snap, closureDepth, scope);
            mergeFailureMaps(failMap, armSub.failMap);
            if (!armSub.diverged) {
              exitStates.push(armSub.state);
              exitLabels.push(armLabel);
            }
          }
        }

        if (!caughtAll) {
          for (const [errorTag, snaps] of bodySub.failMap) {
            if (!caughtTags.has(errorTag)) {
              for (const snap of snaps) {
                recordFailureState(failMap, errorTag, snap);
              }
            }
          }
        }

        if (exitStates.length === 0) return true;
        joinBranches(exitStates, state, allBindings, expr.span, scope.diagnostics, exitLabels);
        return false;
      }

      case "Def": {
        const expected = typeEnv.get(expr.name)?.type;
        checkExpr(expr.expr, varEnv, state, closureDepth, failMap, scope, expected, expr.signature);
        return false;
      }

      case "DefLayer": {
        if (expr.body.kind === "compose") {
          checkExpr(expr.body.expr, varEnv, state, closureDepth, failMap, scope);
        } else {
          const setupEnv = new Map(varEnv);
          const setupBindings: ResourceBinding[] = [];
          const setupFailMap: FailureStateMap = new Map();
          let setupDiverged = false;

          for (const step of expr.body.setup) {
            const stepFailMap: FailureStateMap = new Map();
            const stepDiverged = checkExpr(
              step.binding.expr,
              setupEnv,
              state,
              closureDepth,
              stepFailMap,
              scope,
            );
            if (step.kind === "bind") {
              recordEffectErrors(step.binding.expr, state, stepFailMap, setupFailMap, stepDiverged);
            } else {
              mergeFailureMaps(setupFailMap, stepFailMap);
            }
            if (stepDiverged) {
              setupDiverged = true;
              break;
            }
            bindValueExpr(
              step.binding.name,
              step.binding.expr,
              step.kind === "bind",
              step.binding.span,
              closureDepth,
              setupEnv,
              state,
              setupBindings,
              scope,
            );
          }
          for (const method of expr.body.methods) {
            const methodDepth = closureDepth + 1;
            const methodEnv = new Map(setupEnv);
            const fullMethodName = `${expr.body.service}.${method.name}`;
            const methodSigType = typeEnv.get(fullMethodName)?.type;
            const methodSigTypeExpr = defSignatures.get(fullMethodName);
            const methodParams = method.params ?? [];
            const paramTypes = extractParamTypes(methodSigType, methodParams.length, subst);
            const paramTypeExprs = extractParamTypeExprs(methodSigTypeExpr, methodParams.length);
            const methodOwnBindings: ResourceBinding[] = [];
            for (let i = 0; i < methodParams.length; i++) {
              const p = methodParams[i]!;
              registerTypedBinding(
                p.name,
                paramTypes[i],
                paramTypeExprs[i],
                undefined,
                p.span,
                methodDepth,
                methodEnv,
                state,
                methodOwnBindings,
                scope,
              );
            }
            const methodRetType = peelFnReturnType(methodSigType, methodParams.length, subst);
            const methodRetTypeExpr = peelFnReturnTypeExpr(methodSigTypeExpr, methodParams.length);
            const methodInnerFailMap: FailureStateMap = new Map();
            const methodFailMap: FailureStateMap = new Map();
            const methodDiverged = checkExpr(
              method.body,
              methodEnv,
              state,
              methodDepth,
              methodInnerFailMap,
              scope,
              methodRetType,
              methodRetTypeExpr,
            );
            recordEffectErrors(
              method.body,
              state,
              methodInnerFailMap,
              methodFailMap,
              methodDiverged,
            );
            checkUnconsumedOnExit(
              methodOwnBindings,
              state,
              scope.diagnostics,
              methodFailMap,
              methodDiverged,
            );
          }
          checkUnconsumedOnExit(
            setupBindings,
            state,
            scope.diagnostics,
            setupFailMap,
            setupDiverged,
          );
        }
        return false;
      }

      case "Instance": {
        for (const method of expr.methods) {
          checkExpr(method.expr, varEnv, state, closureDepth, failMap, scope);
        }
        return false;
      }

      case "DSLForm": {
        for (const child of expr.children) {
          checkExpr(child.expr, varEnv, state, closureDepth, failMap, scope);
        }
        return false;
      }
    }
  };

  // RFC 0039 Stage 2 — Rule 8 (Top-level linear `define` bindings):
  // Track top-level non-function `Def` bindings at closureDepth = 0 so double
  // consumption, closure capture, and unconsumed top-level linear bindings are
  // diagnosed on program exit.
  const rootScope: CheckScope = { diagnostics, localLams: topLams };
  const rootEnv = new Map<string, ResourceBinding>();
  const rootState: ConsumptionState = new Map();
  const rootOwnBindings: ResourceBinding[] = [];
  const rootFailMap: FailureStateMap = new Map();

  for (const expr of exprs) {
    checkExpr(expr, rootEnv, rootState, 0, rootFailMap, rootScope);
    if (expr._tag === "Def" && !unwrapLamExpr(expr.expr)) {
      registerTypedBinding(
        expr.name,
        typeEnv.get(expr.name)?.type ?? nodeTypes?.get(expr.expr.id),
        expr.signature,
        resourceOfExpr(expr.expr, rootEnv, false, rootScope),
        expr.span,
        0,
        rootEnv,
        rootState,
        rootOwnBindings,
        rootScope,
        expr.expr,
      );
    }
  }
  checkUnconsumedOnExit(rootOwnBindings, rootState, diagnostics, rootFailMap, false);

  return diagnostics;
}
