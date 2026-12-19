import { Effect, Ref } from "effect";
import type { Type } from "./types.js";
import { TCon, TApp, TRow, RExtend, REmpty, type Row, fieldReadType, flattenRow, buildRow, showType } from "./types.js";
import { InferContext } from "./context.js";
import { applyType } from "./substitution.js";
import { typeMismatch } from "./diagnostic-types.js";
import { typeExprToType } from "./infer-core.js";
import { unify } from "./unify.js";
import { assignVariantType, joinVariantType } from "./variant.js";
import { InferenceError, type Origin } from "./errors.js";
import { requireNumeric, numericResult } from "./numeric.js";
import { piLiteralMatches, renamePiParam } from "./pi.js";
import {
  attachRefinement,
  decideDataRelation,
  formatDataLiteral,
  getRefinement,
  isPrimitiveName,
  joinNumericPrimitives,
  literalBaseName,
  parseLiteralTypeName,
  showDataRefinement,
  type DataNode,
} from "./data-relation.js";

export function isIntersectType(type: Type): type is Type & { readonly _tag: "TApp"; readonly con: TCon & { readonly name: "Intersect" } } {
  return type._tag === "TApp" && type.con._tag === "TCon" && type.con.name === "Intersect";
}

export function flattenIntersectMembers(members: readonly Type[]): readonly Type[] {
  const flat: Type[] = [];
  for (const m of members) {
    if (isIntersectType(m)) flat.push(...flattenIntersectMembers(m.args));
    else flat.push(m);
  }
  return flat;
}

const mergeCompatibleFieldType = (
  label: string,
  existing: Type,
  incoming: Type,
  origin: Origin,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const subst = yield* Ref.get(ctx.subst);
    const left = applyType(subst, existing);
    const right = applyType(subst, incoming);

    if (left._tag === "TVar") return right;
    if (right._tag === "TVar") return left;

    // Recursively merge nested record (or record-intersection) fields
    const leftMembers = isIntersectType(left) ? left.args : left._tag === "TRow" ? [left] : undefined;
    const rightMembers = isIntersectType(right) ? right.args : right._tag === "TRow" ? [right] : undefined;
    if (leftMembers && rightMembers) {
      const nested = yield* mergeIntersectRows([...leftMembers, ...rightMembers], origin);
      if (nested) return nested;
    }

    // Merge refinements on identical primitive types
    if (left._tag === "TCon" && right._tag === "TCon" && left.name === right.name) {
      const r1 = getRefinement(left);
      const r2 = getRefinement(right);
      if (r1 || r2) return attachRefinement(TCon(left.name), { ...r1, ...r2 });
      return left;
    }

    // Check directional assignability without mutating outer substitution
    const snap1 = yield* Ref.get(ctx.subst);
    const rToL = yield* assignType(right, left, origin).pipe(Effect.result);
    yield* Ref.set(ctx.subst, snap1);
    if (rToL._tag === "Success") return right;

    const snap2 = yield* Ref.get(ctx.subst);
    const lToR = yield* assignType(left, right, origin).pipe(Effect.result);
    yield* Ref.set(ctx.subst, snap2);
    if (lToR._tag === "Success") return left;

    return yield* ctx.fail(origin, {
      code: "typecheck/intersection-conflict",
      message: `Conflicting field ${label} in intersection: ${showType(left)} vs ${showType(right)}`,
      field: label,
      left: showType(left),
      right: showType(right),
    });
  });

/**
 * If every member of an intersection is a record (TRow), merges their fields
 * and rejects incompatible shared fields with `typecheck/intersection-conflict`.
 * Returns `undefined` if any member is not a record.
 */
export const mergeIntersectRows = (
  members: readonly Type[],
  origin: Origin,
): Effect.Effect<Type & { readonly _tag: "TRow" } | undefined, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const subst = yield* Ref.get(ctx.subst);
    const flat = flattenIntersectMembers(members).map((m) => applyType(subst, m));
    if (flat.length === 0 || !flat.every((m): m is Type & { readonly _tag: "TRow" } => m._tag === "TRow")) {
      return undefined;
    }
    const merged = new Map<string, Type>();
    let tail: Row = REmpty;
    for (const member of flat) {
      const { fields, tail: memberTail } = flattenRow(member.row);
      if (tail._tag === "REmpty" && memberTail._tag !== "REmpty") tail = memberTail;
      for (const [label, fieldType] of fields) {
        const prev = merged.get(label);
        if (prev) {
          merged.set(label, yield* mergeCompatibleFieldType(label, prev, fieldType, origin));
        } else {
          merged.set(label, fieldType);
        }
      }
    }
    return TRow(buildRow(merged, tail));
  });

function toHmDataNode(type: Type): DataNode<Type> {
  if (type._tag === "TCon") {
    if (type.name === "Unknown") return { kind: "unknown", raw: type };
    if (type.name === "Never") return { kind: "never", raw: type };
    if (isPrimitiveName(type.name)) {
      const refine = getRefinement(type);
      return refine ? { kind: "prim", name: type.name, refine, raw: type } : { kind: "prim", name: type.name, raw: type };
    }
    const literal = parseLiteralTypeName(type.name);
    if (literal) return { kind: "literal", literal, raw: type };
    return { kind: "other", raw: type };
  }
  if (type._tag === "TApp" && type.con._tag === "TCon") {
    if (type.con.name === "Brand" && type.args.length === 2 && type.args[0]?._tag === "TCon") {
      return { kind: "brand", name: type.args[0].name, base: type.args[1]!, raw: type };
    }
    if (type.con.name === "Option" && type.args.length === 1) {
      return { kind: "option", item: type.args[0]!, raw: type };
    }
  }
  return { kind: "other", raw: type };
}

/** Assignment is directional: every Int is a Float; arbitrary Floats are not Ints. */
export const assignType = (actual: Type, expected: Type, origin: Origin): Effect.Effect<void,InferenceError,InferContext> => Effect.gen(function* () {
  const ctx = yield* InferContext, subst = yield* Ref.get(ctx.subst);
  const a = applyType(subst,actual), b = applyType(subst,expected);
  if (b._tag === "TApp" && b.con._tag === "TCon" && b.con.name === "Optional" &&
      a._tag === "TApp" && a.con._tag === "TCon" && a.con.name === "Option") {
    return yield* assignType(a.args[0]!,b.args[0]!,origin);
  }
  if (a.numericOperator && b._tag === "TFun") {
    const params: Type[] = [];
    const count = a.arity ?? 2;
    let target: Type = b;
    for (let i = 0; i < count && target._tag === "TFun"; i++) {
      params.push(target.arg);
      target = target.res;
    }
    if (params.length !== count) return yield* unify(b, a, origin);
    for (const param of params) yield* requireNumeric(param, origin);
    const op = a.numericOperator;
    const result = ["<", "<=", ">", ">="].includes(op) ? TCon("Bool")
      : ["floor", "ceil", "round"].includes(op) ? TCon("Int")
      : ["/", "pow", "sqrt"].includes(op) ? TCon("Float") : yield* numericResult(params, origin);
    yield* assignType(result, target, origin);
    return;
  }
  if (a._tag === "TVar" || b._tag === "TVar") return yield* unify(b, a, origin);
  if (a._tag === "TApp" && b._tag === "TApp" && a.con._tag === "TCon" && b.con._tag === "TCon" && a.con.name === "List" && b.con.name === "List" && a.args.length === 1 && b.args.length === 1) {
    yield* assignType(a.args[0]!, b.args[0]!, origin);
    return;
  }
  // A recursive child is kept as a named back-reference during alias expansion.
  // Unfold only at a record boundary, then check every field as usual.
  const backRef = a._tag === "TCon" && b._tag === "TRow" ? a
    : b._tag === "TCon" && a._tag === "TRow" ? b : undefined;
  if (backRef) {
    const alias = (yield* Ref.get(ctx.typeAliases)).get(backRef.name);
    if (alias?._tag === "TERow") {
      const row = yield* typeExprToType(alias, new Map([["__resolvingAlias:" + backRef.name, backRef]]), new Map());
      return yield* assignType(a === backRef ? row : a, b === backRef ? row : b, origin);
    }
  }
  if (a._tag === "TCon" && b._tag === "TApp" && b.con._tag === "TCon" && b.con.name === "Union") {
    const alias = (yield* Ref.get(ctx.typeAliases)).get(a.name);
    if (alias?._tag === "TEApp" && alias.con._tag === "TESym" && alias.con.name === "Union") return;
  }
  if (b._tag === "TCon" && a._tag === "TApp" && a.con._tag === "TCon" && a.con.name === "Union") {
    const alias = (yield* Ref.get(ctx.typeAliases)).get(b.name);
    if (alias?._tag === "TEApp" && alias.con._tag === "TESym" && alias.con.name === "Union") return;
  }
  // Effect enum compatibility: keyword literals (:red) and string literals ("red") match in enums,
  // and keyword-enum Unions (e.g. (Union :free :pro)) widen to String (bare keywords do not).
  if (
    a._tag === "TApp" &&
    a.con._tag === "TCon" &&
    a.con.name === "Union" &&
    a.args.length > 0 &&
    a.args.every((m) => m._tag === "TCon" && m.name.startsWith(":")) &&
    b._tag === "TCon" &&
    b.name === "String"
  ) {
    return;
  }
  if (a._tag === "TCon" && b._tag === "TCon") {
    if (a.name.startsWith("\"") && b.name.startsWith(":")) {
      try {
        if (JSON.parse(a.name) === b.name.slice(1)) return;
      } catch { /* ignore */ }
    }
    if (a.name.startsWith(":") && b.name.startsWith("\"")) {
      try {
        if (a.name.slice(1) === JSON.parse(b.name)) return;
      } catch { /* ignore */ }
    }
  }
  if (a._tag === "TApp" && a.con._tag === "TCon" && a.con.name === "Union") {
    for (const member of a.args) yield* assignType(member,b,origin);
    return;
  }
  if (b._tag === "TApp" && b.con._tag === "TCon" && b.con.name === "Union") {
    let refinementFailure: InferenceError | undefined;
    for (const member of b.args) {
      const snapshot=yield* Ref.get(ctx.subst);
      const result=yield* assignType(a,member,origin).pipe(Effect.result);
      if (result._tag === "Success") return;
      if (result.failure.details["code"] === "typecheck/refinement" && !refinementFailure) {
        refinementFailure = result.failure;
      }
      yield* Ref.set(ctx.subst,snapshot);
    }
    if (refinementFailure) return yield* Effect.fail(refinementFailure);
  }
  // Intersection target: actual must satisfy every member (or merged record shape)
  if (isIntersectType(b)) {
    const mergedB = yield* mergeIntersectRows(b.args, origin);
    if (mergedB) {
      if (isIntersectType(a)) {
        const mergedA = yield* mergeIntersectRows(a.args, origin);
        if (mergedA) {
          const af = flattenRow(mergedA.row), bf = flattenRow(mergedB.row);
          if ([...bf.fields.entries()].every(([k, t]) =>
            af.fields.has(k) || (t._tag === "TApp" && t.con._tag === "TCon" && t.con.name === "Optional" && t.args.length === 1),
          )) {
            for (const [label, expectedField] of bf.fields) {
              const actualField = af.fields.get(label);
              if (actualField) yield* assignType(actualField, expectedField, origin);
            }
            return;
          }
        }
      }
      if (a._tag === "TRow") {
        yield* assignType(a, mergedB, origin);
        return;
      }
    }
    for (const member of b.args) yield* assignType(a, member, origin);
    return;
  }
  // Intersection source: assignable to target if any member is, or via merged record width subtyping
  if (isIntersectType(a)) {
    if (b._tag === "TRow") {
      const mergedA = yield* mergeIntersectRows(a.args, origin);
      if (mergedA) {
        const af = flattenRow(mergedA.row), bf = flattenRow(b.row);
        const allCovered = [...bf.fields.entries()].every(([k, t]) =>
          af.fields.has(k) || (t._tag === "TApp" && t.con._tag === "TCon" && t.con.name === "Optional" && t.args.length === 1),
        );
        if (allCovered) {
          for (const [label, expectedField] of bf.fields) {
            const actualField = af.fields.get(label);
            if (!actualField) continue;
            if (
              expectedField._tag === "TApp" &&
              expectedField.con._tag === "TCon" &&
              expectedField.con.name === "Optional" &&
              expectedField.args.length === 1
            ) {
              const snapshot = yield* Ref.get(ctx.subst);
              const asOpt = yield* assignType(actualField, expectedField, origin).pipe(Effect.result);
              if (asOpt._tag === "Success") continue;
              yield* Ref.set(ctx.subst, snapshot);
              yield* assignType(actualField, expectedField.args[0]!, origin);
            } else {
              yield* assignType(actualField, expectedField, origin);
            }
          }
          if (bf.tail._tag !== "REmpty") {
            let remainder = af.tail;
            for (const [label, type] of [...af.fields].reverse()) if (!bf.fields.has(label)) remainder = RExtend(label, type, remainder);
            yield* unify(TRow(bf.tail), TRow(remainder), origin);
          }
          return;
        }
      }
    }
    for (const member of a.args) {
      const snapshot = yield* Ref.get(ctx.subst);
      const result = yield* assignType(member, b, origin).pipe(Effect.result);
      if (result._tag === "Success") return;
      yield* Ref.set(ctx.subst, snapshot);
    }
    const details: Record<string, unknown> = { ...typeMismatch(b, a), code: "typecheck/type-mismatch" };
    return yield* Effect.fail(new InferenceError({
      message: typeof details["message"] === "string" ? details["message"] : "Type error",
      origin,
      details,
    }));
  }
  if (a._tag === "TApp" && b._tag === "TApp" && a.con._tag === "TCon" && b.con._tag === "TCon" && a.con.name === b.con.name && ["ErrorSet", "RequirementSet"].includes(a.con.name)) {
    const requirements = a.con.name === "RequirementSet";
    const covered = a.args.every(actual => actual._tag === "TCon" && b.args.some(expected => expected._tag === "TCon" && (actual.name === expected.name || requirements && actual.name.startsWith(`${expected.name}.`))));
    if (covered) return;
  }
  const isHktApp = (t: Type) => t._tag === "TApp" && t.con._tag !== "TCon";
  if (!isHktApp(a) && !isHktApp(b)) {
    const decision = decideDataRelation(toHmDataNode(a), toHmDataNode(b));
    if (decision.verdict === "accept") return;
    if (decision.verdict === "check") return yield* assignType(decision.actual, decision.expected, origin);
    if (decision.verdict === "refinement-error") {
      const expected = showDataRefinement(decision.primitive, decision.refine);
      const got = formatDataLiteral(decision.literal);
      const message = `${got} ${decision.problem}, as ${expected} requires.`;
      return yield* Effect.fail(new InferenceError({
        message,
        origin,
        details: {
          code: "typecheck/refinement",
          expected,
          got,
          problem: decision.problem,
          refinement: decision.refine,
        },
      }));
    }
    if (decision.verdict === "reject") {
      const details: Record<string, unknown> = { ...typeMismatch(b, a), code: "typecheck/type-mismatch" };
      return yield* Effect.fail(new InferenceError({
        message: typeof details["message"] === "string" ? details["message"] : "Type error",
        origin,
        details,
        ...brandAdvice(b, a, origin),
      }));
    }
  }
  if (a._tag === "TFun" && b._tag === "TFun") {
    yield* assignType(b.arg,a.arg,origin);
    const aRes = a.paramName && b.paramName && a.paramName !== b.paramName
      ? renamePiParam(a.res, a.paramName, b.paramName)
      : a.res;
    yield* assignType(aRes,b.res,origin);
    if (a.rest || b.rest || a.effect || b.effect) yield* unify(b,{...a,arg:b.arg,res:b.res},origin);
    return;
  }
  if (a._tag === "TMatch" && b._tag === "TMatch") {
    if (a.paramName === b.paramName) {
      for (const bArm of b.arms) {
        const aArm = a.arms.find((arm) => piLiteralMatches(arm.pattern, bArm.pattern));
        if (!aArm) return yield* ctx.fail(origin, typeMismatch(b, a));
        yield* assignType(aArm.type, bArm.type, origin);
      }
      return;
    }
    return yield* ctx.fail(origin, typeMismatch(b, a));
  }
  if (a._tag === "TMatch") {
    for (const arm of a.arms) yield* assignType(arm.type, b, origin);
    return;
  }
  if (b._tag === "TMatch") {
    for (const arm of b.arms) yield* assignType(a, arm.type, origin);
    return;
  }
  if (a._tag === "TApp" && b._tag === "TApp" && a.args.length === b.args.length) {
    yield* unify(b.con,a.con,origin);
    for (let i=0;i<a.args.length;i++) yield* assignType(a.args[i]!,b.args[i]!,origin);
    return;
  }
  if (a._tag === "TVariant" && b._tag === "TVariant") {
    yield* assignVariantType(a, b, origin, assignType);
    return;
  }
  if (a._tag === "TRow" && b._tag === "TRow") {
    const af = flattenRow(a.row), bf = flattenRow(b.row);
    if ([...bf.fields.keys()].every(k => af.fields.has(k)) && bf.tail._tag !== "REmpty") {
      // Inferred open rows constrain the value obtained by reading a field.
      for (const [label, type] of bf.fields) {
        yield* assignType(fieldReadType(af.fields.get(label)!),fieldReadType(type),origin);
      }
      let remainder = af.tail;
      for (const [label, type] of [...af.fields].reverse()) if (!bf.fields.has(label)) remainder = RExtend(label, type, remainder);
      yield* unify(TRow(bf.tail), TRow(remainder), origin);
      return;
    }
    if (
      bf.tail._tag === "REmpty" &&
      af.tail._tag === "REmpty" &&
      [...af.fields.keys()].every((k) => bf.fields.has(k)) &&
      [...bf.fields.entries()].every(
        ([k, t]) =>
          af.fields.has(k) ||
          (t._tag === "TApp" && t.con._tag === "TCon" && t.con.name === "Optional" && t.args.length === 1),
      )
    ) {
      for (const [label, actualField] of af.fields) {
        const expectedField = bf.fields.get(label)!;
        if (
          expectedField._tag === "TApp" &&
          expectedField.con._tag === "TCon" &&
          expectedField.con.name === "Optional" &&
          expectedField.args.length === 1
        ) {
          const snapshot = yield* Ref.get(ctx.subst);
          const asOpt = yield* assignType(actualField, expectedField, origin).pipe(Effect.result);
          if (asOpt._tag === "Success") continue;
          yield* Ref.set(ctx.subst, snapshot);
          yield* assignType(actualField, expectedField.args[0]!, origin);
        } else {
          yield* assignType(actualField, expectedField, origin);
        }
      }
      return;
    }
  }
  yield* unify(b,a,origin).pipe(Effect.mapError(error => {
    const mismatch = typeof error.details["expected"] === "string" && typeof error.details["got"] === "string"
      ? error.details : typeMismatch(b,a);
    return new InferenceError({...error,
      message:mismatch === error.details ? error.message : `${error.message}: ${mismatch["message"]}`,
      details:{...error.details,...mismatch,code:"typecheck/type-mismatch"},
      ...brandAdvice(b, a, error.origin ?? origin),
    });
  }));
});

/** A base value where a brand is expected: wrapping it with the brand's constructor is the repair. */
function brandAdvice(expected: Type, actual: Type, origin: Origin): Pick<InferenceError, "help" | "fix"> | undefined {
  if (!(expected._tag === "TApp" && expected.con._tag === "TCon" && expected.con.name === "Brand")) return undefined;
  const [brand, base] = expected.args;
  const actualBase = actual._tag === "TCon" ? literalBase(actual.name) ?? actual.name : undefined;
  if (brand?._tag !== "TCon" || base?._tag !== "TCon" || actualBase !== base.name) return undefined;
  const span = origin.macroOrigins?.length ? undefined : origin.span, sourceId = span?.sourceId ?? "";
  const sample = actual._tag === "TCon" && literalBase(actual.name) ? actual.name : "value";
  return {
    help: `Wrap the value with the brand constructor: (${brand.name} ${sample}).`,
    fix: span ? [
      {span:{sourceId,startOffset:span.start,endOffset:span.start},newText:`(${brand.name} `},
      {span:{sourceId,startOffset:span.end,endOffset:span.end},newText:")"},
    ] : undefined,
  };
}

/** Common numeric supertype for branches and collections, without narrowing Floats to Int. */
export const joinType = (left: Type, right: Type, origin: Origin): Effect.Effect<Type,InferenceError,InferContext> => Effect.gen(function* () {
  const ctx = yield* InferContext, subst = yield* Ref.get(ctx.subst);
  const a = applyType(subst,left), b = applyType(subst,right);
  // Joining an unknown value with a literal constrains its base type, rather
  // than requiring every later value of that variable to be that singleton.
  if (a._tag === "TVar" && b._tag === "TCon" && literalBase(b.name)) {
    const widened = TCon(literalBase(b.name)!);
    yield* unify(a,widened,origin);
    return widened;
  }
  if (b._tag === "TVar" && a._tag === "TCon" && literalBase(a.name)) {
    const widened = TCon(literalBase(a.name)!);
    yield* unify(b,widened,origin);
    return widened;
  }
  const keywordMembers=(t:Type):readonly Type[] | undefined => t._tag === "TCon" && (t.name === "Keyword" || t.name.startsWith(":")) ? [t] : t._tag === "TApp" && t.con._tag === "TCon" && t.con.name === "Union" && t.args.every(member=>keywordMembers(member)) ? t.args.flatMap(member=>keywordMembers(member)!) : undefined;
  const ak=keywordMembers(a), bk=keywordMembers(b);
  if (ak && bk) {
    if ([...ak,...bk].some(t=>t._tag === "TCon" && t.name === "Keyword")) return TCon("Keyword");
    const members=[...new Map([...ak,...bk].map(t=>[(t as {name:string}).name,t])).values()];
    return members.length === 1 ? members[0]! : TApp(TCon("Union"),members);
  }
  if (a._tag === "TVariant" && b._tag === "TVariant") {
    return yield* joinVariantType(a, b, origin, joinType);
  }
  if (a._tag === "TRow" && b._tag === "TRow") {
    const af=flattenRow(a.row), bf=flattenRow(b.row);
    if (af.tail._tag === "REmpty" && bf.tail._tag === "REmpty" && af.fields.size === bf.fields.size && [...af.fields.keys()].every(k=>bf.fields.has(k))) {
      let row:Row=REmpty;
      for (const [key,value] of [...af.fields].reverse()) row=RExtend(key,yield* joinType(value,bf.fields.get(key)!,origin),row);
      return TRow(row);
    }
  }
  if (a._tag === "TCon" && b._tag === "TCon") {
    const joined = joinNumericPrimitives(a.name, b.name);
    if (joined) return TCon(joined);
  }
  if (a._tag === 'TApp' && b._tag === 'TApp' && a.con._tag === 'TCon' && b.con._tag === 'TCon' && a.con.name === b.con.name && a.args.length === b.args.length) {
    const args: Type[]=[];
    for (let i=0;i<a.args.length;i++) args.push(yield* joinType(a.args[i]!,b.args[i]!,origin));
    return {...a,args};
  }
  yield* unify(a,b,origin);
  return applyType(yield* Ref.get(ctx.subst),a);
});

/** The primitive a literal type name belongs to, if it is a literal. */
export function literalBase(name: string): string | undefined {
  return literalBaseName(name);
}
