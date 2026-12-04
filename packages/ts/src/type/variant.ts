/**
 * Open Polymorphic Variants — structural row-polymorphic sum types.
 *
 * Type syntax:
 *   (Variant (NotFound {:id String}) (Timeout String) & e)  ; open variant
 *   (Variant (NotFound {:id String}) (Timeout String))      ; closed variant
 *   (Variant Ok (Err String) & e)                           ; nullary + unary cases
 *
 * Value syntax:
 *   (variant :NotFound {:id id})   ; inferred as (Variant (NotFound {:id String}) & r)
 *   (variant :Ok)                  ; inferred as (Variant Ok & r)
 *
 * Match patterns:
 *   (variant :NotFound payload) / (variant :Ok)
 *   (:NotFound payload)         / (:Ok)
 *   (NotFound payload)          / NotFound   (when scrutinee is TVariant)
 *   _                           / other      (wildcard / row-polymorphic residual)
 */
import { Effect, Ref } from "effect";
import type { SExpr } from "../reader/types.js";
import type { CoreExpr, MatchArm, Pattern, Span, TypeExpr, TEVariant } from "./core-expr.js";
import { TEVariant as mkTEVariant } from "./core-expr.js";
import type { Type, Row, Scheme, TVariant as TVariantType } from "./types.js";
import {
  TVariant,
  REmpty,
  RExtend,
  tNil,
  mono,
  flattenRow,
  buildRow,
} from "./types.js";
import { applyType, applyRow, applyEnv, type TypeEnv } from "./substitution.js";
import { InferContext } from "./context.js";
import { InferenceError, type Origin } from "./errors.js";
import { typeMismatch } from "./diagnostic-types.js";
import { unify, unifyRows } from "./unify.js";
import { spanOf } from "./lower-core.js";
import type { InferFn } from "./infer-binding.js";

// ---------------------------------------------------------------------------
// Tag normalization helpers
// ---------------------------------------------------------------------------

/** Normalize a variant tag name by stripping an optional leading colon. */
export function normalizeVariantTag(raw: string): string {
  return raw.startsWith(":") ? raw.slice(1) : raw;
}

/** Valid variant case tag in type syntax: capitalized symbol or keyword (:Tag). */
export function isVariantTypeTag(sym: string): boolean {
  if (sym.startsWith(":")) return sym.length > 1;
  return /^[A-Z]/.test(sym);
}

// ---------------------------------------------------------------------------
// Type expression parsing & resolution
// ---------------------------------------------------------------------------

/**
 * Parse `(Variant Case1 Case2 ... [& rowVar])` into a `TEVariant`.
 */
export function parseVariantTypeExpr(
  expr: SExpr & { readonly _tag: "List" },
  span: Span,
  parseTypeExpr: (e: SExpr) => TypeExpr,
): TEVariant {
  const items = expr.items.slice(1);
  const cases: { readonly tag: string; readonly payload?: TypeExpr | undefined; readonly span: Span }[] = [];
  const seen = new Set<string>();
  let tail: string | undefined;

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item._tag === "Sym" && (item.name === "&" || item.name === ":*")) {
      const next = items[i + 1];
      if (!next || next._tag !== "Sym" || !/^[a-z]/.test(next.name)) {
        throw new InferenceError({
          message: "An open Variant row requires a lowercase row variable after &",
          origin: {
            nodeId: `variant-tail:${(next ?? item).loc.start}`,
            kind: "type-expression",
            span: spanOf(next ?? item),
          },
          details: { code: "lower/type-expression" },
        });
      }
      if (i + 2 !== items.length) {
        throw new InferenceError({
          message: "Variant row variable tail (& r) must appear at the end",
          origin: { nodeId: `variant-tail:${item.loc.start}`, kind: "type-expression", span: spanOf(item) },
          details: { code: "lower/type-expression" },
        });
      }
      tail = next.name;
      break;
    }

    if (item._tag === "Sym") {
      if (!isVariantTypeTag(item.name)) {
        throw new InferenceError({
          message: `Variant case '${item.name}' must be capitalized or a keyword`,
          origin: { nodeId: `variant-case:${item.loc.start}`, kind: "type-expression", span: spanOf(item) },
          details: { code: "lower/type-expression" },
        });
      }
      const tag = normalizeVariantTag(item.name);
      if (seen.has(tag)) {
        throw new InferenceError({
          message: `Duplicate variant case ${tag}`,
          origin: { nodeId: `variant-case:${item.loc.start}`, kind: "type-expression", span: spanOf(item) },
          details: { code: "lower/type-expression" },
        });
      }
      seen.add(tag);
      cases.push({ tag, span: spanOf(item) });
      continue;
    }

    if (item._tag === "List") {
      if (item.items.length !== 2 || item.items[0]?._tag !== "Sym" || !isVariantTypeTag(item.items[0].name)) {
        throw new InferenceError({
          message: "Variant case with payload must be (CaseName PayloadType)",
          origin: { nodeId: `variant-case:${item.loc.start}`, kind: "type-expression", span: spanOf(item) },
          details: { code: "lower/type-expression" },
        });
      }
      const tag = normalizeVariantTag(item.items[0].name);
      if (seen.has(tag)) {
        throw new InferenceError({
          message: `Duplicate variant case ${tag}`,
          origin: { nodeId: `variant-case:${item.loc.start}`, kind: "type-expression", span: spanOf(item) },
          details: { code: "lower/type-expression" },
        });
      }
      seen.add(tag);
      cases.push({ tag, payload: parseTypeExpr(item.items[1]!), span: spanOf(item) });
      continue;
    }

    throw new InferenceError({
      message: "Variant case must be CaseName or (CaseName PayloadType)",
      origin: { nodeId: `variant-case:${item.loc.start}`, kind: "type-expression", span: spanOf(item) },
      details: { code: "lower/type-expression" },
    });
  }

  return mkTEVariant(span, cases, tail);
}

/**
 * Resolve a `TEVariant` into a `TVariant(row)` in the current inference context.
 */
export const resolveVariantTypeExpr = (
  texpr: TEVariant,
  rvarMap: Map<string, Row>,
  resolvePayload: (te: TypeExpr) => Effect.Effect<Type, InferenceError, InferContext>,
): Effect.Effect<TVariantType, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    let tail: Row;
    if (texpr.tail) {
      const existing = rvarMap.get(texpr.tail);
      if (existing) {
        tail = existing;
      } else {
        const rv = yield* ctx.freshRowVar;
        rvarMap.set(texpr.tail, rv);
        tail = rv;
      }
    } else {
      tail = REmpty;
    }

    let row: Row = tail;
    for (let i = texpr.cases.length - 1; i >= 0; i--) {
      const c = texpr.cases[i]!;
      const payloadType = c.payload ? yield* resolvePayload(c.payload) : tNil;
      row = RExtend(c.tag, payloadType, row);
    }
    return TVariant(row);
  });

// ---------------------------------------------------------------------------
// Variant injection: (variant :Tag) and (variant :Tag payload)
// ---------------------------------------------------------------------------

/** Extract the literal tag name from `(variant :Tag ...)`, or fail with a diagnostic. */
const extractVariantTag = (
  expr: CoreExpr & { readonly _tag: "App" },
  origin: Origin,
): Effect.Effect<string, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    if (expr.args.length < 1 || expr.args.length > 2) {
      return yield* ctx.fail(origin, {
        code: "typecheck/arity",
        name: "variant",
        expected: 2,
        actual: expr.args.length,
        message: `variant expects 1 or 2 arguments ((variant :Tag) or (variant :Tag payload)), got ${expr.args.length}`,
      });
    }
    const tagArg = expr.args[0]!;
    if (tagArg._tag !== "Lit" || tagArg.lit._tag !== "LKeyword" || tagArg.lit.value.length < 2) {
      return yield* ctx.fail(
        { nodeId: tagArg.id, span: tagArg.span, kind: "variant-tag" },
        {
          code: "typecheck/type-mismatch",
          expected: "Keyword",
          got: tagArg._tag,
          message: "variant tag must be a keyword literal such as :NotFound or :Ok",
        },
      );
    }
    return normalizeVariantTag(tagArg.lit.value);
  });

/**
 * Infer the open row-polymorphic variant type of `(variant :Tag)` or `(variant :Tag payload)`.
 */
export const inferVariantExpr = (
  env: TypeEnv,
  expr: CoreExpr & { readonly _tag: "App" },
  inferExpr: InferFn,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const origin: Origin = { nodeId: expr.id, span: expr.span, kind: "variant" };
    const tag = yield* extractVariantTag(expr, origin);
    const payloadT = expr.args.length === 2 ? yield* inferExpr(env, expr.args[1]!) : tNil;
    const tail = yield* ctx.freshRowVar;
    return TVariant(RExtend(tag, payloadT, tail));
  });

/**
 * Bidirectional checking for `(variant :Tag ...)` against an expected `TVariant` type.
 */
export const checkVariantExpr = (
  env: TypeEnv,
  expr: CoreExpr & { readonly _tag: "App" },
  target: TVariantType,
  checkExpr: (e: TypeEnv, x: CoreExpr, expected: Type) => Effect.Effect<Type, InferenceError, InferContext>,
  inferExpr: InferFn,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const origin: Origin = { nodeId: expr.id, span: expr.span, kind: "variant" };
    const tag = yield* extractVariantTag(expr, origin);
    const resolvedTarget = applyType(yield* Ref.get(ctx.subst), target);
    const flat = flattenRow(resolvedTarget._tag === "TVariant" ? resolvedTarget.row : target.row);
    const expectedPayload = flat.fields.get(tag);

    if (expectedPayload) {
      if (expr.args.length === 2) {
        yield* checkExpr(env, expr.args[1]!, expectedPayload);
      } else {
        yield* unify(expectedPayload, tNil, origin);
      }
      const finalType = applyType(yield* Ref.get(ctx.subst), target);
      yield* ctx.recordType(expr.id, finalType);
      return finalType;
    }

    if (flat.tail._tag === "REmpty") {
      const inferredPayload = expr.args.length === 2 ? yield* inferExpr(env, expr.args[1]!) : tNil;
      const actualT = TVariant(RExtend(tag, inferredPayload, REmpty));
      return yield* ctx.fail(origin, {
        ...typeMismatch(resolvedTarget, actualT),
        message: `Closed variant does not accept case ${tag}`,
      });
    }

    // Target is open: infer payload and extend target's row tail
    const payloadT = expr.args.length === 2 ? yield* inferExpr(env, expr.args[1]!) : tNil;
    const freshTail = yield* ctx.freshRowVar;
    yield* unifyRows(flat.tail, RExtend(tag, payloadT, freshTail), origin, "variant");
    const finalType = applyType(yield* Ref.get(ctx.subst), target);
    yield* ctx.recordType(expr.id, finalType);
    return finalType;
  });

// ---------------------------------------------------------------------------
// Directional assignment & joining for TVariant
// ---------------------------------------------------------------------------

/**
 * Directional assignability for structural variants (`actual` <: `expected`).
 *
 * - A closed variant whose cases are a subset of `expected`'s cases is assignable
 *   to `expected` (covariant sum widening).
 * - An open variant whose known cases are all in `expected` assigns each payload
 *   and binds its row tail to the remaining cases + `expected.tail`.
 */
export const assignVariantType = (
  actual: TVariantType,
  expected: TVariantType,
  origin: Origin,
  assignType: (a: Type, b: Type, o: Origin) => Effect.Effect<void, InferenceError, InferContext>,
): Effect.Effect<void, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const af = flattenRow(actual.row);
    const bf = flattenRow(expected.row);

    const allActualInExpected = [...af.fields.keys()].every((k) => bf.fields.has(k));

    // Case 1: Closed actual variant whose cases are all present in expected (closed or open)
    if (af.tail._tag === "REmpty" && allActualInExpected) {
      for (const [tag, actualPayload] of af.fields) {
        yield* assignType(actualPayload, bf.fields.get(tag)!, origin);
      }
      return;
    }

    // Case 2: Open actual variant whose known cases are all present in expected
    if (af.tail._tag === "RVar" && allActualInExpected) {
      for (const [tag, actualPayload] of af.fields) {
        yield* assignType(actualPayload, bf.fields.get(tag)!, origin);
      }
      const remaining = new Map<string, Type>();
      for (const [tag, expectedPayload] of bf.fields) {
        if (!af.fields.has(tag)) remaining.set(tag, expectedPayload);
      }
      const s = yield* Ref.get(ctx.subst);
      yield* unifyRows(applyRow(s, af.tail), buildRow(remaining, applyRow(s, bf.tail)), origin, "variant");
      return;
    }

    // Case 3: Closed actual variant with cases not yet in open expected variant
    if (af.tail._tag === "REmpty" && bf.tail._tag === "RVar") {
      const extra = new Map<string, Type>();
      for (const [tag, actualPayload] of af.fields) {
        const expectedPayload = bf.fields.get(tag);
        if (expectedPayload) {
          yield* assignType(actualPayload, expectedPayload, origin);
        } else {
          extra.set(tag, actualPayload);
        }
      }
      const freshTail = yield* ctx.freshRowVar;
      const s = yield* Ref.get(ctx.subst);
      yield* unifyRows(applyRow(s, bf.tail), buildRow(extra, freshTail), origin, "variant");
      return;
    }

    // Fallback: full row unification (expected, actual)
    yield* unifyRows(expected.row, actual.row, origin, "variant");
  });

/**
 * Join two variant types (e.g. from `if` or `match` branches).
 * Combines their cases and joins shared payload types.
 */
export const joinVariantType = (
  left: TVariantType,
  right: TVariantType,
  origin: Origin,
  joinType: (a: Type, b: Type, o: Origin) => Effect.Effect<Type, InferenceError, InferContext>,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const af = flattenRow(left.row);
    const bf = flattenRow(right.row);

    const merged = new Map<string, Type>();
    const onlyA = new Map<string, Type>();
    const onlyB = new Map<string, Type>();

    for (const [tag, tA] of af.fields) {
      const tB = bf.fields.get(tag);
      if (tB) {
        merged.set(tag, yield* joinType(tA, tB, origin));
      } else {
        merged.set(tag, tA);
        onlyA.set(tag, tA);
      }
    }
    for (const [tag, tB] of bf.fields) {
      if (!af.fields.has(tag)) {
        merged.set(tag, tB);
        onlyB.set(tag, tB);
      }
    }

    const s = yield* Ref.get(ctx.subst);
    const aTail = applyRow(s, af.tail);
    const bTail = applyRow(s, bf.tail);

    // Both closed -> union of cases, still closed
    if (aTail._tag === "REmpty" && bTail._tag === "REmpty") {
      return TVariant(buildRow(merged, REmpty));
    }

    // One closed, one open -> widen closed into open tail
    if (aTail._tag === "REmpty" && bTail._tag === "RVar") {
      if (onlyA.size === 0) {
        return TVariant(buildRow(merged, bTail));
      }
      const freshTail = yield* ctx.freshRowVar;
      yield* unifyRows(bTail, buildRow(onlyA, freshTail), origin, "variant");
      const s2 = yield* Ref.get(ctx.subst);
      return applyType(s2, TVariant(buildRow(merged, freshTail)));
    }
    if (bTail._tag === "REmpty" && aTail._tag === "RVar") {
      if (onlyB.size === 0) {
        return TVariant(buildRow(merged, aTail));
      }
      const freshTail = yield* ctx.freshRowVar;
      yield* unifyRows(aTail, buildRow(onlyB, freshTail), origin, "variant");
      const s2 = yield* Ref.get(ctx.subst);
      return applyType(s2, TVariant(buildRow(merged, freshTail)));
    }

    // Both open -> unify open row tails with a fresh common tail if needed
    if (aTail._tag === "RVar" && bTail._tag === "RVar" && aTail.id === bTail.id) {
      if (onlyA.size > 0 || onlyB.size > 0) {
        return yield* ctx.fail(origin, {
          code: "typecheck/row-merge",
          message: "Incompatible cases on variants sharing the same row tail",
        });
      }
      return TVariant(buildRow(merged, aTail));
    }

    const freshTail = yield* ctx.freshRowVar;
    yield* unifyRows(aTail, buildRow(onlyB, freshTail), origin, "variant");
    yield* unifyRows(bTail, buildRow(onlyA, freshTail), origin, "variant");
    const s2 = yield* Ref.get(ctx.subst);
    return applyType(s2, TVariant(buildRow(merged, freshTail)));
  });

// ---------------------------------------------------------------------------
// Match pattern lowering & inference for TVariant
// ---------------------------------------------------------------------------

/**
 * Parse a variant match pattern in `lowerMatch`:
 *   (variant :Tag)
 *   (variant :Tag payloadPat)
 *   (:Tag)
 *   (:Tag payloadPat)
 */
export function parseVariantPattern(patExpr: SExpr): Pattern | undefined {
  if (patExpr._tag !== "List" || patExpr.items.length === 0) return undefined;
  const first = patExpr.items[0]!;
  if (first._tag !== "Sym") return undefined;

  if (first.name === "variant") {
    if (patExpr.items.length < 2 || patExpr.items.length > 3) {
      throw new InferenceError({
        message: "Variant pattern expects (variant :Tag) or (variant :Tag pattern)",
        origin: { nodeId: `variant-pat:${patExpr.loc.start}`, kind: "match-pattern", span: spanOf(patExpr) },
        details: { code: "typecheck/pattern" },
      });
    }
    const tagExpr = patExpr.items[1]!;
    if (tagExpr._tag !== "Sym" || !tagExpr.name.startsWith(":") || tagExpr.name.length < 2) {
      throw new InferenceError({
        message: "Variant pattern tag must be a keyword such as :NotFound or :Ok",
        origin: { nodeId: `variant-pat:${tagExpr.loc.start}`, kind: "match-pattern", span: spanOf(tagExpr) },
        details: { code: "typecheck/pattern" },
      });
    }
    return {
      _tag: "PVariant",
      tag: normalizeVariantTag(tagExpr.name),
      payload: patExpr.items[2],
      span: spanOf(patExpr),
    };
  }

  if (first.name.startsWith(":") && first.name.length > 1) {
    if (patExpr.items.length > 2) {
      throw new InferenceError({
        message: "Variant pattern expects (:Tag) or (:Tag pattern)",
        origin: { nodeId: `variant-pat:${patExpr.loc.start}`, kind: "match-pattern", span: spanOf(patExpr) },
        details: { code: "typecheck/pattern" },
      });
    }
    return {
      _tag: "PVariant",
      tag: normalizeVariantTag(first.name),
      payload: patExpr.items[1],
      span: spanOf(patExpr),
    };
  }

  return undefined;
}

/** True if a pattern is a catch-all (`_` or lowercase variable binder). */
function isCatchAll(p: Pattern): boolean {
  return (
    p._tag === "PWild" ||
    (p._tag === "PData" && p.syntax._tag === "Sym" && /^[a-z_$]/.test(p.syntax.name) && p.syntax.name !== "nil")
  );
}

/** True if a payload SExpr pattern matches every value of its type without refutation. */
function isTotalPayloadSExpr(e: SExpr | undefined): boolean {
  if (!e) return true;
  const bindings = new Set<string>();
  const total = (node: SExpr): boolean => {
    if (node._tag === "Sym" && node.name === "_") return true;
    if (node._tag === "Sym" && /^[a-z_$]/.test(node.name) && node.name !== "nil") {
      if (bindings.has(node.name)) return false;
      bindings.add(node.name);
      return true;
    }
    if (node._tag === "Map") {
      return node.pairs.every(([k, v]) =>
        k._tag === "Sym" && k.name === ":keys" && v._tag === "Vector"
          ? v.items.every(total)
          : total(v),
      );
    }
    return false;
  };
  return total(e);
}

/** Extract variant tag & payload SExpr from an arm pattern when matching a TVariant. */
export function extractVariantArm(
  pattern: Pattern,
): { readonly tag: string; readonly payload?: SExpr | undefined; readonly total: boolean } | undefined {
  if (pattern._tag === "PVariant") {
    return { tag: pattern.tag, payload: pattern.payload, total: isTotalPayloadSExpr(pattern.payload) };
  }
  if (pattern._tag === "PCon" && pattern.vars.length <= 1) {
    const payload: SExpr | undefined =
      pattern.vars.length === 1
        ? { _tag: "Sym", name: pattern.vars[0]!, loc: { start: 0, end: 0, line: 1, col: 1 } }
        : undefined;
    return { tag: pattern.name, payload, total: true };
  }
  if (pattern._tag === "PData") {
    const e = pattern.syntax;
    if (e._tag === "Sym" && /^[A-Z]/.test(e.name)) {
      return { tag: e.name, payload: undefined, total: true };
    }
    if (e._tag === "List" && e.items[0]?._tag === "Sym" && /^[A-Z]/.test(e.items[0].name) && e.items.length <= 2) {
      return { tag: e.items[0].name, payload: e.items[1], total: isTotalPayloadSExpr(e.items[1]) };
    }
  }
  return undefined;
}

/**
 * When a `match` has `PVariant` arms and its scrutinee is an unconstrained `TVar`,
 * constrain the scrutinee to a `TVariant` row (closed if no catch-all arm, open if catch-all).
 */
export const constrainVariantScrutinee = (
  scrut: Type,
  arms: readonly MatchArm[],
  origin: Origin,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    if (scrut._tag !== "TVar") return scrut;
    if (!arms.some((a) => a.pattern._tag === "PVariant")) return scrut;

    const hasCatchAll = arms.some((a) => isCatchAll(a.pattern));
    const fields = new Map<string, Type>();
    for (const arm of arms) {
      if (arm.pattern._tag === "PVariant" && !fields.has(arm.pattern.tag)) {
        fields.set(arm.pattern.tag, arm.pattern.payload ? yield* ctx.freshTVar : tNil);
      }
    }
    const tail: Row = hasCatchAll ? yield* ctx.freshRowVar : REmpty;
    const variantT = TVariant(buildRow(fields, tail));
    yield* unify(scrut, variantT, origin);
    return applyType(yield* Ref.get(ctx.subst), scrut);
  });

/**
 * Typecheck a single match arm against a `TVariant` scrutinee.
 * Returns the arm's lexical environment (with payload or residual variant bindings)
 * and updates `totallyMatched` with the tag if the arm totally covers that case.
 */
export const inferVariantMatchArm = (
  envN: Map<string, Scheme>,
  scrut: TVariantType,
  arm: MatchArm,
  expr: CoreExpr,
  totallyMatched: Set<string>,
  inferDataPattern: (
    env: TypeEnv,
    syntax: SExpr,
    expected: Type,
    expr: CoreExpr,
  ) => Effect.Effect<Map<string, Scheme>, InferenceError, InferContext>,
): Effect.Effect<Map<string, Scheme>, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const origin: Origin = { nodeId: expr.id, span: expr.span, kind: "match-pattern" };

    if (arm.pattern._tag === "PWild") {
      return new Map(envN);
    }

    // Residual variable binder: e.g. `other` binds the remaining unmatched variant row!
    if (
      arm.pattern._tag === "PData" &&
      arm.pattern.syntax._tag === "Sym" &&
      /^[a-z_$]/.test(arm.pattern.syntax.name) &&
      arm.pattern.syntax.name !== "nil"
    ) {
      const flat = flattenRow(scrut.row);
      const remaining = new Map<string, Type>();
      for (const [tag, payloadT] of flat.fields) {
        if (!totallyMatched.has(tag)) remaining.set(tag, payloadT);
      }
      const residualType = TVariant(buildRow(remaining, flat.tail));
      const armEnv = new Map(envN);
      armEnv.set(arm.pattern.syntax.name, mono(residualType));
      return armEnv;
    }

    const vArm = extractVariantArm(arm.pattern);
    if (!vArm) {
      return yield* ctx.fail(origin, {
        code: "typecheck/pattern",
        message: "Expected a variant pattern such as (variant :Tag payload), (:Tag payload), or _",
      });
    }

    const flat = flattenRow(scrut.row);
    let payloadT = flat.fields.get(vArm.tag);
    if (!payloadT) {
      if (flat.tail._tag === "REmpty") {
        return yield* ctx.fail(origin, {
          code: "typecheck/pattern",
          message: `Variant does not contain case ${vArm.tag}`,
        });
      }
      // Open variant: extend its row tail with the matched case
      payloadT = vArm.payload ? yield* ctx.freshTVar : tNil;
      const freshTail = yield* ctx.freshRowVar;
      yield* unifyRows(flat.tail, RExtend(vArm.tag, payloadT, freshTail), origin, "variant");
      payloadT = applyType(yield* Ref.get(ctx.subst), payloadT);
    }

    if (vArm.total) totallyMatched.add(vArm.tag);

    if (vArm.payload) {
      return yield* inferDataPattern(envN, vArm.payload, payloadT, expr);
    }

    // Nullary variant pattern: payload must be Unit
    yield* unify(payloadT, tNil, origin);
    return applyEnv(yield* Ref.get(ctx.subst), envN);
  });

/**
 * Check exhaustiveness and redundancy for a `match` whose scrutinee resolved to `TVariant`.
 */
export const checkVariantExhaustiveness = (
  resolvedScrut: TVariantType,
  expr: CoreExpr & { readonly _tag: "Match" },
): Effect.Effect<void, never, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const flat = flattenRow(resolvedScrut.row);

    const matchedTags = new Set<string>();
    const seenTags = new Set<string>();
    let hasWildcard = false;
    let wildcardIndex = -1;

    for (let i = 0; i < expr.arms.length; i++) {
      const arm = expr.arms[i]!;
      if (isCatchAll(arm.pattern)) {
        if (!hasWildcard) {
          hasWildcard = true;
          wildcardIndex = i;
        }
        continue;
      }
      const vArm = extractVariantArm(arm.pattern);
      if (vArm) {
        if (seenTags.has(vArm.tag) && vArm.total) {
          yield* ctx.addDiagnostic({
            message: `Duplicate match arm for variant '${vArm.tag}'`,
            span: expr.span,
            severity: "warning",
            source: "hm",
          });
        }
        seenTags.add(vArm.tag);
        if (vArm.total) matchedTags.add(vArm.tag);
      }
    }

    if (hasWildcard && wildcardIndex < expr.arms.length - 1) {
      yield* ctx.addDiagnostic({
        message: "Unreachable match arm(s) after wildcard pattern",
        span: expr.span,
        severity: "warning",
        source: "hm",
      });
    }

    if (!hasWildcard) {
      if (flat.tail._tag !== "REmpty") {
        yield* ctx.addDiagnostic({
          ...(ctx.effectMode ? { code: "mechanics/non-exhaustive-match" } : {}),
          message: "Non-exhaustive match on open variant: add a wildcard '_' or residual binder arm",
          span: expr.span,
          severity: "error",
          source: "hm",
        });
        return;
      }

      const missing: string[] = [];
      for (const tag of flat.fields.keys()) {
        if (!matchedTags.has(tag)) missing.push(tag);
      }
      missing.sort();
      if (missing.length > 0) {
        yield* ctx.addDiagnostic({
          ...(ctx.effectMode ? { code: "mechanics/non-exhaustive-match" } : {}),
          message: `Non-exhaustive match: missing variant case(s) ${missing.join(", ")}`,
          span: expr.span,
          severity: "error",
          source: "hm",
        });
      }
    }
  });
