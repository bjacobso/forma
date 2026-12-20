import { showDiagnosticType, typeMismatch } from "./diagnostic-types.js";
import { isFloatLiteral } from "../reader/types.js";
/**
 * Inference for control flow: if (with type narrowing) and match (with exhaustiveness).
 */
import { Effect, Ref } from "effect";
import type { Type, Scheme, Row } from "./types.js";
import { TApp, TCon, TRow, REmpty, RExtend, tNil, tStr, tNum, tBool, mono, showType } from "./types.js";
import { BUILTIN_EFFECT_ERRORS } from "./infer-effect.js";
import { buildOperationalEffect, effectSetOf } from "./effect-sets.js";
import { applyType, applyEnv, type TypeEnv } from "./substitution.js";
import { assignType, joinType } from "./assign.js";
import { unify } from "./unify.js";
import { InferContext, type ADTInfo, type GADTConstructorInfo } from "./context.js";
import { InferenceError } from "./errors.js";
import type { CoreExpr } from "./core-expr.js";
import { TESym } from "./core-expr.js";
import { originOf, detectTypeNarrowing, typeExprToType, formatTypeSuggestion } from "./infer-core.js";
import { spanOf } from "./lower-core.js";
import { instantiate } from "./scheme-ops.js";
import type { InferFn } from "./infer-binding.js";
import {
  applyLocalRefinement,
  applyLocalRefinementEnv,
  emptyLocalRefinement,
  isLocalRefinementEmpty,
  skolemsInEnv,
  skolemsInType,
  unifyGadt,
  type LocalRefinement,
} from "./gadt.js";
import {
  constrainVariantScrutinee,
  inferVariantMatchArm,
  checkVariantExhaustiveness,
} from "./variant.js";
import {
  finiteDomainOfType,
  hasTMatchOn,
  piLiteralMatches,
  reducePiType,
} from "./pi.js";

// ---------------------------------------------------------------------------
// If
// ---------------------------------------------------------------------------

export const inferIf = (
  env: TypeEnv,
  expr: CoreExpr & { _tag: "If" },
  inferExpr: InferFn,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;

    yield* assignType(yield* inferExpr(env,expr.cond),tBool,originOf(expr,"condition"));

    // Detect type narrowing from predicate conditions
    const narrowing = detectTypeNarrowing(expr.cond);

    const s1 = yield* Ref.get(ctx.subst);
    let thenEnv = applyEnv(s1, env);

    if (narrowing) {
      // Narrow the variable's type in the then-branch
      const narrowedEnv = new Map(thenEnv);
      narrowedEnv.set(narrowing.varName, mono(narrowing.narrowedType));
      thenEnv = narrowedEnv;
    }

    const thenT = yield* inferExpr(thenEnv, expr.then);

    const s2 = yield* Ref.get(ctx.subst);
    const elseT = yield* inferExpr(applyEnv(s2, env), expr.else_);

    // Check for LNil literals introduced by when/unless/if-without-else sugar.
    const isNilThen = expr.then._tag === "Lit" && expr.then.lit._tag === "LNil";
    const isNilElse = expr.else_._tag === "Lit" && expr.else_.lit._tag === "LNil";

    if (isNilThen) {
      const sFinal = yield* Ref.get(ctx.subst);
      return applyType(sFinal, elseT);
    }

    if (!isNilElse) {
      const subst = yield* Ref.get(ctx.subst);
      const resolvedThen = applyType(subst, thenT);
      const resolvedElse = applyType(subst, elseT);
      const thenEffect = operationalEffectParts(resolvedThen);
      const elseEffect = operationalEffectParts(resolvedElse);

      if (thenEffect || elseEffect) {
        const thenSuccess = thenEffect?.success ?? resolvedThen;
        const elseSuccess = elseEffect?.success ?? resolvedElse;
        yield* unify(thenSuccess, elseSuccess, originOf(expr, "if-branches"));
        const mergedSubst = yield* Ref.get(ctx.subst);
        return operationalEffectType(
          applyType(mergedSubst, thenSuccess),
          mergeTypeSets(thenEffect?.errors ?? [], elseEffect?.errors ?? []),
          mergeTypeSets(thenEffect?.requirements ?? [], elseEffect?.requirements ?? []),
        );
      }

      return yield* joinType(resolvedThen, resolvedElse, originOf(expr, "if-branches"));
    }

    const sFinal = yield* Ref.get(ctx.subst);
    return applyType(sFinal, thenT);
  });

interface OperationalEffectParts {
  readonly success: Type;
  readonly errors: readonly Type[];
  readonly requirements: readonly Type[];
}

function namedTypeApp(type: Type, name: string): readonly Type[] | undefined {
  if (type._tag !== "TApp" || type.con._tag !== "TCon" || type.con.name !== name) {
    return undefined;
  }
  return type.args;
}

function operationalEffectParts(type: Type): OperationalEffectParts | undefined {
  if (type._tag !== "TApp" || type.con._tag !== "TCon" || type.con.name !== "Effect") {
    return undefined;
  }
  const [success, errors, requirements] = type.args;
  if (!success || !errors || !requirements || type.args.length !== 3) {
    return undefined;
  }
  const errorItems = namedTypeApp(errors, "ErrorSet");
  const requirementItems = namedTypeApp(requirements, "RequirementSet");
  if (!errorItems || !requirementItems) {
    return undefined;
  }
  return { success, errors: errorItems, requirements: requirementItems };
}

function mergeTypeSets(left: readonly Type[], right: readonly Type[]): readonly Type[] {
  const seen = new Set<string>();
  const merged: Type[] = [];
  for (const type of [...left, ...right]) {
    const key = showType(type);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(type);
  }
  return merged;
}

function operationalEffectType(
  success: Type,
  errors: readonly Type[],
  requirements: readonly Type[],
): Type {
  return TApp(TCon("Effect"), [
    success,
    TApp(TCon("ErrorSet"), errors),
    TApp(TCon("RequirementSet"), requirements),
  ]);
}

// ---------------------------------------------------------------------------
// Operational failure and recovery
// ---------------------------------------------------------------------------

export const inferEffectFail = (
  env: TypeEnv,
  expr: CoreExpr & { _tag: "EffectFail" },
  inferExpr: InferFn,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const errorTypes = yield* Ref.get(ctx.errorTypes);
    if (expr.errorName === "") {
      const valT = applyType(yield* Ref.get(ctx.subst), yield* inferExpr(env, expr.payload));
      if (valT._tag === "TCon" && (errorTypes.has(valT.name) || BUILTIN_EFFECT_ERRORS.has(valT.name))) {
        return buildOperationalEffect(yield* ctx.freshTVar, effectSetOf([valT.name], expr.errorSpan ?? expr.span));
      }
      return yield* ctx.fail(originOf(expr, "effect-fail"), {
        code: "mechanics/fail-value",
        message: `fail expects an error declared with error, found ${showDiagnosticType(valT)}.`,
      });
    }
    if (!errorTypes.has(expr.errorName)) {
      const { suggestion, candidates } = formatTypeSuggestion(expr.errorName, [...errorTypes]);
      return yield* ctx.fail(originOf(expr, "effect-fail"), {
        code: "typecheck/unknown-type",
        message: `Unknown error type ${expr.errorName}${suggestion ? ` (did you mean ${suggestion}?)` : ""}. Define it with error before using fail.`,
        name: expr.errorName,
        candidates,
      });
    }
    const payloadType = yield* inferExpr(env, expr.payload);
    const shapes = yield* Ref.get(ctx.nominalRecords);
    const shape = shapes.get(expr.errorName);
    const expectedPayload = shape?._tag === "TRow" && shape.row._tag === "RExtend" && shape.row.label === ":_tag"
      ? { ...shape, row: shape.row.tail }
      : yield* typeExprToType(TESym(expr.span, expr.errorName), new Map<string, Type>(), new Map());
    yield* assignType(
      applyType(yield* Ref.get(ctx.subst), payloadType),
      applyType(yield* Ref.get(ctx.subst), expectedPayload),
      originOf(expr, "effect-fail-payload"),
    );
    return buildOperationalEffect(yield* ctx.freshTVar, effectSetOf([expr.errorName], expr.errorSpan ?? expr.span));
  });

export const inferEffectCatch = (
  env: TypeEnv,
  expr: CoreExpr & { _tag: "EffectCatch" },
  inferExpr: InferFn,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const errorTypes = yield* Ref.get(ctx.errorTypes);
    const bodyType = applyType(yield* Ref.get(ctx.subst), yield* inferExpr(env, expr.body));
    const bodyEffect = operationalEffectParts(bodyType);
    if (!bodyEffect) {
      return yield* ctx.fail(originOf(expr, "effect-catch"), {
        ...typeMismatch(TCon("Effect"), bodyType),
      });
    }

    let remainingErrors: readonly Type[] = bodyEffect.errors;
    let addedErrors: readonly Type[] = [];
    let accumulatedRequirements: readonly Type[] = bodyEffect.requirements;
    let resultSuccess: Type = bodyEffect.success;

    for (const arm of expr.arms) {
      if (arm.errorName === "_") {
        if (remainingErrors.length === 0) {
          return yield* ctx.fail(originOf(expr, "effect-catch"), {
            code: "typecheck/effect-set",
            message: `Impossible catch: ${showDiagnosticType(bodyType)} has no remaining errors to catch.`,
          });
        }
        const errBindingType =
          remainingErrors.length === 1
            ? remainingErrors[0]!
            : TApp(TCon("Union"), remainingErrors);
        const handlerEnv = applyEnv(yield* Ref.get(ctx.subst), env);
        handlerEnv.set(arm.binding.name, mono(errBindingType));
        const handlerType = applyType(
          yield* Ref.get(ctx.subst),
          yield* inferExpr(handlerEnv, arm.handler),
        );
        const handlerEffect = operationalEffectParts(handlerType);
        const handlerSuccess = handlerEffect?.success ?? handlerType;
        resultSuccess = yield* joinType(
          applyType(yield* Ref.get(ctx.subst), resultSuccess),
          handlerSuccess,
          originOf(expr, "effect-catch-result"),
        );
        remainingErrors = [];
        addedErrors = mergeTypeSets(addedErrors, handlerEffect?.errors ?? []);
        accumulatedRequirements = mergeTypeSets(accumulatedRequirements, handlerEffect?.requirements ?? []);
        continue;
      }

      if (!errorTypes.has(arm.errorName) && !BUILTIN_EFFECT_ERRORS.has(arm.errorName)) {
        const { suggestion, candidates } = formatTypeSuggestion(arm.errorName, [...errorTypes, ...BUILTIN_EFFECT_ERRORS]);
        return yield* ctx.fail(originOf(expr, "effect-catch"), {
          code: "typecheck/unknown-type",
          message: `Unknown error type ${arm.errorName}${suggestion ? ` (did you mean ${suggestion}?)` : ""}. Define it with error before using catch.`,
          name: arm.errorName,
          candidates,
        });
      }

      const handled = remainingErrors.find(
        (error) => error._tag === "TCon" && error.name === arm.errorName,
      );
      if (!handled) {
        return yield* ctx.fail(originOf(expr, "effect-catch"), {
          code: "typecheck/effect-set",
          message: `Impossible catch: ${arm.errorName} is not in ${showDiagnosticType(bodyType)}.`,
        });
      }

      const payloadType = BUILTIN_EFFECT_ERRORS.has(arm.errorName)
        ? TRow(RExtend(":_tag", TCon(JSON.stringify(arm.errorName)), REmpty))
        : yield* typeExprToType(
            TESym(arm.binding.span, arm.errorName),
            new Map<string, Type>(),
            new Map(),
          );
      const handlerEnv = applyEnv(yield* Ref.get(ctx.subst), env);
      handlerEnv.set(arm.binding.name, mono(payloadType));
      const handlerType = applyType(
        yield* Ref.get(ctx.subst),
        yield* inferExpr(handlerEnv, arm.handler),
      );
      const handlerEffect = operationalEffectParts(handlerType);
      const handlerSuccess = handlerEffect?.success ?? handlerType;
      resultSuccess = yield* joinType(
        applyType(yield* Ref.get(ctx.subst), resultSuccess),
        handlerSuccess,
        originOf(expr, "effect-catch-result"),
      );
      remainingErrors = remainingErrors.filter(
        (error) => !(error._tag === "TCon" && error.name === arm.errorName),
      );
      addedErrors = mergeTypeSets(addedErrors, handlerEffect?.errors ?? []);
      accumulatedRequirements = mergeTypeSets(accumulatedRequirements, handlerEffect?.requirements ?? []);
    }

    const subst = yield* Ref.get(ctx.subst);
    return operationalEffectType(
      applyType(subst, resultSuccess),
      mergeTypeSets(remainingErrors, addedErrors),
      accumulatedRequirements,
    );
  });

// ---------------------------------------------------------------------------
// Match (pattern matching)
// ---------------------------------------------------------------------------

/** Infer nested data patterns with the same binders used by the evaluator. */
function inferDataPattern(env: TypeEnv, syntax: import("../reader/types.js").SExpr, expected: Type, expr: CoreExpr): Effect.Effect<Map<string, Scheme>, InferenceError, InferContext> {
  return Effect.gen(function* () {
    const ctx = yield* InferContext;
    const bindings = new Map<string, Scheme>(env);
    const bound = new Map<string, Type>();
    const visit = (p: import("../reader/types.js").SExpr, t: Type): Effect.Effect<void, InferenceError, InferContext> => Effect.gen(function* () {
      const origin = { ...originOf(expr, "match-pattern"), span: spanOf(p) };
      if (p._tag === "Sym" && p.name === "_") return;
      if (p._tag === "Sym" && /^[a-z_$]/.test(p.name) && p.name !== "nil") {
        const previous = bound.get(p.name);
        if (previous) yield* unify(previous, t, origin);
        bound.set(p.name, t); bindings.set(p.name, mono(t)); return;
      }
      if (p._tag === "Map") {
        const as = p.pairs.find(([k])=>k._tag === "Sym" && k.name === ":as")?.[1];
        if (as) yield* visit(as,t);
        const fields = p.pairs
          .filter(([key]) => !(key._tag === "Sym" && key.name === ":as"))
          .flatMap(([key, value]) => {
            if (key._tag === "Sym" && key.name === ":keys" && value._tag === "Vector") {
              return value.items.map(binding => [binding._tag === "Sym" ? `:${binding.name}` : "", binding] as const);
            }
            const label = key._tag === "Sym" ? key.name : key._tag === "Str"
              ? key.value.startsWith(":") || key.value.startsWith("\0") ? `\0str:${key.value}` : key.value
              : "";
            return [[label, value] as const];
          });
        const target = applyType(yield* Ref.get(ctx.subst), t);
        if (target._tag === "TApp" && target.con._tag === "TCon" && target.con.name === "Map") {
          for (const [label,value] of fields) {
            yield* assignType(TCon(label.startsWith(":") ? label : JSON.stringify(label.startsWith("\0str:") ? label.slice(5) : label)), target.args[0]!, origin);
            yield* visit(value,target.args[1]!);
          }
          return;
        }
        let row = yield* ctx.freshRowVar;
        const children: [import("../reader/types.js").SExpr, Type][] = [];
        for (const [label,v] of fields) { const ft = yield* ctx.freshTVar; row = RExtend(label, ft, row); children.push([v,ft]); }
        yield* unify(t, TRow(row), origin);
        for (const [v,ft] of children) yield* visit(v,ft);
        return;
      }
      if (p._tag === "Vector") {
        const element = yield* ctx.freshTVar;
        const list = TApp(TCon("List"), [element]);
        yield* unify(t, list, origin);
        for (let i=0;i<p.items.length;i++) {
          const item = p.items[i]!;
          if (item._tag === "Sym" && item.name === "&") {
            if (i !== p.items.length - 2) return yield* ctx.fail(origin, {code: "typecheck/pattern-rest", message: "Vector rest pattern requires one final binder"});
            yield* visit(p.items[++i]!, list);
          } else yield* visit(item,element);
        } return;
      }
      const ctor = p._tag === "Sym" && /^[A-Z]/.test(p.name) ? p.name : p._tag === "List" && p.items[0]?._tag === "Sym" && /^[A-Z]/.test(p.items[0].name) ? p.items[0].name : undefined;
      if (ctor) {
        const target = applyType(yield* Ref.get(ctx.subst), t);
        const owner = target._tag === "TCon" ? target.name
          : target._tag === "TApp" && target.con._tag === "TCon" ? target.con.name : undefined;
        const qualified = owner && !ctor.includes(".") ? `${owner}.${ctor}` : undefined;
        const scheme = (qualified ? bindings.get(qualified) ?? ctx.builtinScheme(qualified) : undefined)
          ?? bindings.get(ctor) ?? ctx.builtinScheme(ctor);
        if (!scheme) return yield* ctx.fail(origin,{message: `Unknown constructor: ${ctor}`, code:"typecheck/pattern-constructor"});
        let ct = yield* instantiate(scheme);
        const args = p._tag === "List" ? p.items.slice(1) : [];
        const fields: Type[] = [];
        while (fields.length < args.length) {
          if (ct._tag !== "TFun") return yield* ctx.fail(origin,{code: "typecheck/pattern-arity", message: `Too many pattern arguments for ${ctor}`});
          fields.push(ct.arg);
          ct = ct.res;
        }
        if (ct._tag === "TFun") return yield* ctx.fail(origin,{code: "typecheck/pattern-arity", message: `Missing pattern arguments for ${ctor}`});
        // Propagate the scrutinee through Some/Left/etc. before resolving
        // constructors owned by the payload type in another module.
        yield* unify(t,ct,origin);
        for (const [i, arg] of args.entries()) yield* visit(arg, fields[i]!);
        return;
      }
      const literal = p._tag === "Num" || p._tag === "Str" || p._tag === "Bool" ? TCon(p._tag === "Num" && isFloatLiteral(p) && Number.isInteger(p.value) ? `${p.value}.0` : JSON.stringify(p.value)) : p._tag === "Sym" && p.name.startsWith(":") ? TCon(p.name) : p._tag === "Sym" && p.name === "nil" ? tNil : undefined;
      if (!literal) return yield* ctx.fail(origin,{code: "typecheck/pattern", message: "Invalid match pattern"});
      const target = applyType(yield* Ref.get(ctx.subst), t);
      const widened = p._tag === "Num" ? TCon(isFloatLiteral(p) ? "Float" : "Int")
        : p._tag === "Str" ? TCon("String") : p._tag === "Bool" ? TCon("Bool")
        : p._tag === "Sym" && p.name.startsWith(":") ? TCon("Keyword") : literal;
      yield* assignType(target._tag === "TVar" ? widened : literal, t, origin);
    });
    yield* visit(syntax,expected);
    return applyEnv(yield* Ref.get(ctx.subst), bindings);
  });
}
const patternConstructor = (p: import("./core-expr.js").Pattern): string | undefined => {
  if (p._tag === "PCon") return p.name;
  if (p._tag === "PData") { const e=p.syntax; const name=e._tag==="Sym" ? e.name : e._tag==="List" && e.items[0]?._tag==="Sym" ? e.items[0].name : undefined; if (name && /^[A-Z]/.test(name)) return name; }
};
function totalConstructorPattern(p: import("./core-expr.js").Pattern): boolean {
  if (p._tag==="PCon") return new Set(p.vars).size===p.vars.length;
  if (p._tag!=="PData") return false;
  const bindings=new Set<string>();
  const total=(e: import("../reader/types.js").SExpr): boolean => {
    if (e._tag==="Sym" && e.name==="_") return true;
    if (e._tag==="Sym" && /^[a-z_$]/.test(e.name) && e.name!=="nil") { if (bindings.has(e.name)) return false; bindings.add(e.name); return true; }
    if (e._tag==="Map") return e.pairs.every(([k,v])=>k._tag==="Sym" && k.name===":keys" && v._tag==="Vector" ? v.items.every(total) : total(v));
    return false;
  };
  return p.syntax._tag==="Sym" || p.syntax._tag==="List" && p.syntax.items.slice(1).every(total);
}

const catchAllPattern = (p: import("./core-expr.js").Pattern): boolean => p._tag === "PWild" || p._tag === "PData" && p.syntax._tag === "Sym" && /^[a-z_$]/.test(p.syntax.name) && p.syntax.name !== "nil";

const lookupGadtConstructor = (
  conName: string,
  scrut: Type,
): Effect.Effect<
  { readonly adtName: string; readonly adtInfo: ADTInfo; readonly gadtCon: GADTConstructorInfo } | undefined,
  never,
  InferContext
> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const adtRegistry = yield* Ref.get(ctx.adtRegistry);
    const ctorToType = yield* Ref.get(ctx.constructorToType);
    const bareName = conName.includes(".") ? conName.slice(conName.lastIndexOf(".") + 1) : conName;
    const scrutTypeName =
      scrut._tag === "TCon"
        ? scrut.name
        : scrut._tag === "TApp" && scrut.con._tag === "TCon"
          ? scrut.con.name
          : undefined;
    const qualifiedPrefix = conName.includes(".") ? conName.slice(0, conName.lastIndexOf(".")) : undefined;
    const adtName =
      (scrutTypeName && adtRegistry.get(scrutTypeName)?.gadtConstructors?.has(bareName) ? scrutTypeName : undefined) ??
      (qualifiedPrefix && adtRegistry.get(qualifiedPrefix)?.gadtConstructors?.has(bareName) ? qualifiedPrefix : undefined) ??
      ctorToType.get(conName) ??
      ctorToType.get(bareName);
    if (!adtName) return undefined;
    const adtInfo = adtRegistry.get(adtName);
    const gadtCon = adtInfo?.gadtConstructors?.get(bareName);
    if (!adtInfo || !gadtCon) return undefined;
    return { adtName, adtInfo, gadtCon };
  });

const instantiateGadtPattern = (
  gadtCon: GADTConstructorInfo,
): Effect.Effect<
  {
    readonly fieldTypes: readonly Type[];
    readonly returnType: Type;
    readonly existentialSkolems: ReadonlyMap<string, string>;
  },
  never,
  InferContext
> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const existentialSet = new Set(gadtCon.existentials);
    const tSub = new Map<string, Type>();
    const rSub = new Map<string, Row>();
    const existentialSkolems = new Map<string, string>();
    for (const v of gadtCon.tvars) {
      if (existentialSet.has(v)) {
        const displayName = gadtCon.tvarNames?.get(v) ?? v;
        const sk = yield* ctx.freshSkolem(displayName);
        tSub.set(v, sk);
        if (sk._tag === "TCon") existentialSkolems.set(sk.name, displayName);
      } else {
        tSub.set(v, yield* ctx.freshTVar);
      }
    }
    for (const rv of gadtCon.rvars) {
      rSub.set(rv, yield* ctx.freshRowVar);
    }
    const sub = { tvars: tSub, rvars: rSub, evars: new Map() };
    return {
      fieldTypes: gadtCon.fieldTypes.map((ft) => applyType(sub, ft)),
      returnType: applyType(sub, gadtCon.returnType),
      existentialSkolems,
    };
  });

export const inferMatch = (
  env: TypeEnv,
  expr: CoreExpr & { _tag: "Match" },
  inferExpr: InferFn,
  checkArm?: (armEnv: TypeEnv, body: CoreExpr, expected: Type) => Effect.Effect<Type, InferenceError, InferContext>,
  expectedType?: Type,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;

    // Infer the scrutinee type
    const scrutT = yield* inferExpr(env, expr.scrutinee);

    // If scrutinee is an unconstrained TVar and arms use variant patterns, constrain it to TVariant
    yield* constrainVariantScrutinee(
      applyType(yield* Ref.get(ctx.subst), scrutT),
      expr.arms,
      originOf(expr, "match-pattern"),
    );

    // Infer each arm
    let resultT: Type | undefined;
    let resultHasOperationalEffect = false;
    let accumulatedErrors: readonly Type[] = [];
    let accumulatedRequirements: readonly Type[] = [];
    const totallyMatchedVariants = new Set<string>();
    const piScrutVar =
      expr.scrutinee._tag === "Var" &&
      expectedType &&
      hasTMatchOn(applyType(yield* Ref.get(ctx.subst), expectedType), expr.scrutinee.name)
        ? expr.scrutinee.name
        : undefined;
    const coveredPiLiterals: string[] = [];

    const literalPatternOf = (pattern: (typeof expr.arms)[number]["pattern"]): string | undefined => {
      if (pattern._tag === "PData") {
        const syn = pattern.syntax;
        if (syn._tag === "Sym" && syn.name.startsWith(":")) return syn.name;
        if (syn._tag === "Str") return JSON.stringify(syn.value);
        if (syn._tag === "Bool") return String(syn.value);
        if (syn._tag === "Num") return String(syn.value);
      } else if (pattern._tag === "PCon" && pattern.name.startsWith(":") && pattern.vars.length === 0) {
        return pattern.name;
      }
      return undefined;
    };

    for (const arm of expr.arms) {
      const s = yield* Ref.get(ctx.subst);
      const envN = applyEnv(s, env);
      let scrut = applyType(s, scrutT);

      let armEnv: Map<string, Scheme>;
      let localRefinement: LocalRefinement = emptyLocalRefinement;
      let armExistentialSkolems: ReadonlyMap<string, string> = new Map();

      if (scrut._tag === "TVariant") {
        armEnv = yield* inferVariantMatchArm(
          envN,
          scrut,
          arm,
          expr,
          totallyMatchedVariants,
          inferDataPattern,
        );
      } else if (arm.pattern._tag === "PVariant") {
        return yield* ctx.fail(originOf(expr, "match-pattern"), {
          code: "typecheck/pattern",
          message: `Cannot use variant pattern (variant :${arm.pattern.tag}) on non-variant type ${showDiagnosticType(scrut)}`,
        });
      } else if (arm.pattern._tag === "PData") {
        const pCtor = patternConstructor(arm.pattern);
        const gadtMatch = pCtor ? yield* lookupGadtConstructor(pCtor, scrut) : undefined;
        if (gadtMatch) {
          const { adtName, adtInfo, gadtCon } = gadtMatch;
          const patArgs = arm.pattern.syntax._tag === "List" ? arm.pattern.syntax.items.slice(1) : [];
          if (patArgs.length !== gadtCon.fieldTypes.length) {
            return yield* ctx.fail(originOf(expr, "match"), {
              code: "typecheck/pattern-arity",
              message: `Constructor ${pCtor} expects ${gadtCon.fieldTypes.length} field(s) but pattern has ${patArgs.length}`,
            });
          }
          if (scrut._tag === "TVar") {
            const generalType =
              adtInfo.typeParams.length > 0
                ? TApp(
                    TCon(adtName),
                    yield* Effect.forEach(adtInfo.typeParams, () => ctx.freshTVar),
                  )
                : TCon(adtName);
            yield* unify(generalType, scrut, originOf(expr, "match-pattern"));
            scrut = applyType(yield* Ref.get(ctx.subst), scrutT);
          }
          const inst = yield* instantiateGadtPattern(gadtCon);
          const ref = unifyGadt(scrut, inst.returnType, yield* Ref.get(ctx.subst));
          if (!ref) {
            return yield* ctx.fail(originOf(expr, "match-pattern"), typeMismatch(scrut, inst.returnType));
          }
          localRefinement = ref;
          armExistentialSkolems = inst.existentialSkolems;
          armEnv = applyLocalRefinementEnv(ref, applyEnv(yield* Ref.get(ctx.subst), envN));
          for (let i = 0; i < patArgs.length; i++) {
            const refinedFieldT = applyLocalRefinement(ref, inst.fieldTypes[i]!);
            armEnv = yield* inferDataPattern(armEnv, patArgs[i]!, refinedFieldT, expr);
          }
        } else {
          armEnv = yield* inferDataPattern(envN, arm.pattern.syntax, scrut, expr);
        }
      } else if (arm.pattern._tag === "PWild") {
        armEnv = new Map(envN);
      } else if (arm.pattern.name.startsWith(":") && arm.pattern.vars.length === 0) {
        yield* unify(tStr, scrut, originOf(expr, "match-pattern"));
        armEnv = envN;
      } else {
        // Constructor pattern
        const conName = arm.pattern.name;

        // Matching on a union of error/nominal types: (NotFound missing)
        if (
          scrut._tag === "TApp" &&
          scrut.con._tag === "TCon" &&
          scrut.con.name === "Union" &&
          scrut.args.some((m) => m._tag === "TCon" && m.name === conName)
        ) {
          armEnv = applyEnv(yield* Ref.get(ctx.subst), envN);
          if (arm.pattern.vars.length === 1) {
            armEnv.set(arm.pattern.vars[0]!, mono(TCon(conName)));
          } else if (arm.pattern.vars.length > 1) {
            return yield* ctx.fail(originOf(expr, "match"), {
              code: "typecheck/pattern-arity",
              message: `Error pattern ${conName} expects at most 1 binding, got ${arm.pattern.vars.length}`,
            });
          }
        } else {
        const gadtMatch = yield* lookupGadtConstructor(conName, scrut);
        if (gadtMatch) {
          const { adtName, adtInfo, gadtCon } = gadtMatch;
          const allowNullaryEmptyRecord =
            arm.pattern.vars.length === 0 &&
            gadtCon.fieldTypes.length === 1 &&
            gadtCon.fieldTypes[0]!._tag === "TRow" &&
            gadtCon.fieldTypes[0]!.row._tag === "REmpty";
          if (!allowNullaryEmptyRecord && arm.pattern.vars.length !== gadtCon.fieldTypes.length) {
            return yield* ctx.fail(originOf(expr, "match"), {
              code: "typecheck/pattern-arity",
              message: `Constructor ${conName} expects ${gadtCon.fieldTypes.length} field(s) but pattern has ${arm.pattern.vars.length}`,
            });
          }
          if (scrut._tag === "TVar") {
            const generalType =
              adtInfo.typeParams.length > 0
                ? TApp(
                    TCon(adtName),
                    yield* Effect.forEach(adtInfo.typeParams, () => ctx.freshTVar),
                  )
                : TCon(adtName);
            yield* unify(generalType, scrut, originOf(expr, "match-pattern"));
            scrut = applyType(yield* Ref.get(ctx.subst), scrutT);
          }
          const inst = yield* instantiateGadtPattern(gadtCon);
          const ref = unifyGadt(scrut, inst.returnType, yield* Ref.get(ctx.subst));
          if (!ref) {
            return yield* ctx.fail(originOf(expr, "match-pattern"), typeMismatch(scrut, inst.returnType));
          }
          localRefinement = ref;
          armExistentialSkolems = inst.existentialSkolems;
          armEnv = applyLocalRefinementEnv(ref, applyEnv(yield* Ref.get(ctx.subst), envN));
          for (let i = 0; i < arm.pattern.vars.length; i++) {
            const varName = arm.pattern.vars[i]!;
            const refinedFieldT = applyLocalRefinement(ref, inst.fieldTypes[i]!);
            armEnv.set(varName, mono(refinedFieldT));
          }
        } else {
        // Look up constructor scheme in the environment, preferring the scrutinee's own qualified constructor
        const scrutTypeName =
          scrut._tag === "TCon"
            ? scrut.name
            : scrut._tag === "TApp" && scrut.con._tag === "TCon"
              ? scrut.con.name
              : undefined;
        const bareConName = conName.includes(".") ? conName.slice(conName.lastIndexOf(".") + 1) : conName;
        const qualifiedName = scrutTypeName ? `${scrutTypeName}.${bareConName}` : undefined;
        const conScheme =
          (qualifiedName ? envN.get(qualifiedName) ?? ctx.builtinScheme(qualifiedName) : undefined) ??
          envN.get(conName) ??
          ctx.builtinScheme(conName);
        if (!conScheme) {
          return yield* ctx.fail(originOf(expr, "match"), {
            message: `Unknown constructor: ${conName}`,
            code:"typecheck/pattern-constructor",
          });
        }

        // Instantiate the constructor scheme
        const conT = yield* instantiate(conScheme);

        if (arm.pattern.vars.length === 0) {
          // Nullary constructor (or empty-record variant matched without payload binder)
          const nullaryTarget =
            conT._tag === "TFun" && conT.arg._tag === "TRow" && conT.arg.row._tag === "REmpty"
              ? conT.res
              : conT;
          yield* unify(nullaryTarget, scrut, originOf(expr, "match-pattern"));
          armEnv = envN;
        } else {
          // Constructor with fields: conT is field1 -> field2 -> ... -> ResultType
          // Extract field types by peeling off TFun layers
          const fieldTypes: Type[] = [];
          let cur = conT;
          for (let i = 0; i < arm.pattern.vars.length; i++) {
            if (cur._tag !== "TFun") {
              return yield* ctx.fail(originOf(expr, "match"), {
                code: "typecheck/pattern-arity", message: `Constructor ${conName} expects ${i} field(s) but pattern has ${arm.pattern.vars.length}`,
              });
            }
            fieldTypes.push(cur.arg);
            cur = cur.res;
          }
          // cur is now the result type — unify with scrutinee
          yield* unify(
            cur,
            applyType(yield* Ref.get(ctx.subst), scrut),
            originOf(expr, "match-pattern"),
          );

          // Bind pattern variables
          armEnv = applyEnv(yield* Ref.get(ctx.subst), envN);
          for (let i = 0; i < arm.pattern.vars.length; i++) {
            const varName = arm.pattern.vars[i]!;
            const fieldT = applyType(yield* Ref.get(ctx.subst), fieldTypes[i]!);
            armEnv.set(varName, mono(fieldT));
          }
        }
        }
        }
      }

      // Infer or check the arm body (applying local GADT & Pi refinement to expectedType when checking)
      const bodyS = yield* Ref.get(ctx.subst);
      const bodyEnv = applyLocalRefinementEnv(localRefinement, applyEnv(bodyS, armEnv));
      let armExpected = expectedType
        ? applyLocalRefinement(localRefinement, applyType(bodyS, expectedType))
        : undefined;
      let piRefined = false;
      if (piScrutVar && armExpected) {
        const armLit = literalPatternOf(arm.pattern);
        if (armLit !== undefined) {
          coveredPiLiterals.push(armLit);
          armExpected = reducePiType(armExpected, piScrutVar, { kind: "literal", value: armLit });
          bodyEnv.set(piScrutVar, mono(TCon(armLit)));
          piRefined = true;
        } else if (catchAllPattern(arm.pattern)) {
          const domain = finiteDomainOfType(scrut);
          const remaining = domain?.filter((lit) => !coveredPiLiterals.some((c) => piLiteralMatches(c, lit)));
          if (remaining && remaining.length === 1) {
            armExpected = reducePiType(armExpected, piScrutVar, { kind: "literal", value: remaining[0]! });
            bodyEnv.set(piScrutVar, mono(TCon(remaining[0]!)));
          } else if (remaining && remaining.length > 1) {
            armExpected = reducePiType(armExpected, piScrutVar, { kind: "union", values: remaining });
          } else {
            armExpected = reducePiType(armExpected, piScrutVar, { kind: "literal", value: "_" });
          }
          piRefined = true;
        }
      }
      const bodyT =
        checkArm && armExpected
          ? yield* checkArm(bodyEnv, arm.body, armExpected)
          : yield* inferExpr(bodyEnv, arm.body);
      const substAfterArm = yield* Ref.get(ctx.subst);
      const resolvedBodyT = applyType(substAfterArm, bodyT);

      // Reject existential skolem escape into the arm's result or outer environment
      if (armExistentialSkolems.size > 0) {
        const escapedInResult = skolemsInType(resolvedBodyT);
        const escapedInOuterEnv = skolemsInEnv(applyEnv(substAfterArm, env));
        for (const [skName, displayName] of armExistentialSkolems) {
          if (escapedInResult.has(skName) || escapedInOuterEnv.has(skName)) {
            return yield* ctx.fail(originOf(arm.body, "skolem-escape"), {
              code: "typecheck/skolem-escape",
              message: `Existential type variable '${displayName}' escapes its match arm`,
            });
          }
        }
      }

      const bodyEffect = operationalEffectParts(resolvedBodyT);

      // If checking against an expected type refined by local GADT equalities or Pi match,
      // each arm was already verified against its refined expected type; do not
      // force distinct refined arm types (e.g. Order<Paid> vs Order<Cancelled>) to join.
      if (expectedType && (piRefined || !isLocalRefinementEmpty(localRefinement))) {
        const resolvedExpected = applyType(substAfterArm, expectedType);
        const expectedEffect = operationalEffectParts(resolvedExpected);
        if (resultT === undefined) {
          resultT = expectedEffect ? expectedEffect.success : resolvedExpected;
        }
        if (bodyEffect || expectedEffect) {
          resultHasOperationalEffect = true;
          accumulatedErrors = mergeTypeSets(accumulatedErrors, bodyEffect?.errors ?? []);
          accumulatedRequirements = mergeTypeSets(accumulatedRequirements, bodyEffect?.requirements ?? []);
        }
      } else if (resultT === undefined) {
        if (bodyEffect) {
          resultT = bodyEffect.success;
          resultHasOperationalEffect = true;
          accumulatedErrors = mergeTypeSets(accumulatedErrors, bodyEffect.errors);
          accumulatedRequirements = mergeTypeSets(accumulatedRequirements, bodyEffect.requirements);
        } else {
          resultT = resolvedBodyT;
        }
      } else {
        const currentResult = applyType(yield* Ref.get(ctx.subst), resultT);
        if (resultHasOperationalEffect || bodyEffect) {
          const bodySuccess = bodyEffect?.success ?? resolvedBodyT;
          resultT = yield* joinType(currentResult, bodySuccess, originOf(expr, "match-arms"));
          accumulatedErrors = mergeTypeSets(accumulatedErrors, bodyEffect?.errors ?? []);
          accumulatedRequirements = mergeTypeSets(
            accumulatedRequirements,
            bodyEffect?.requirements ?? [],
          );
          resultHasOperationalEffect = true;
          resultT = applyType(yield* Ref.get(ctx.subst), resultT!);
        } else {
          resultT = yield* joinType(currentResult, resolvedBodyT, originOf(expr, "match-arms"));
          resultT = applyType(yield* Ref.get(ctx.subst), resultT!);
        }
      }
    }

    // -----------------------------------------------------------------------
    // Exhaustiveness & redundancy checking
    // -----------------------------------------------------------------------
    const sFinal = yield* Ref.get(ctx.subst);
    const resolvedScrut = applyType(sFinal, scrutT);

    // Exhaustiveness & redundancy for structural polymorphic variants
    if (resolvedScrut._tag === "TVariant") {
      yield* checkVariantExhaustiveness(resolvedScrut, expr);
    }

    // Find the ADT name from the scrutinee type
    let adtName: string | undefined;
    if (resolvedScrut._tag === "TCon") {
      adtName = resolvedScrut.name;
    } else if (resolvedScrut._tag === "TApp" && resolvedScrut.con._tag === "TCon") {
      adtName = resolvedScrut.con.name;
    }

    if (adtName) {
      const registry = yield* Ref.get(ctx.adtRegistry);
      const adtInfo = registry.get(adtName);

      if (adtInfo) {
        const allConstructors = new Set(adtInfo.constructors.keys());
        const matchedConstructors = new Set<string>();
        let hasWildcard = false;
        let wildcardIndex = -1;

        for (let i = 0; i < expr.arms.length; i++) {
          const arm = expr.arms[i]!;
          if (catchAllPattern(arm.pattern)) {
            hasWildcard = true;
            wildcardIndex = i;
          } else {
            const ctor = patternConstructor(arm.pattern);
            if (ctor && totalConstructorPattern(arm.pattern)) matchedConstructors.add(ctor.split(".").at(-1)!);
          }
        }

        // Redundancy: warn on arms after a wildcard
        if (hasWildcard && wildcardIndex < expr.arms.length - 1) {
          yield* ctx.addDiagnostic({
            message: "Unreachable match arm(s) after wildcard pattern",
            span: expr.span,
            severity: "warning",
            source: "hm",
          });
        }

        // Redundancy: warn on duplicate constructor patterns
        const seen = new Set<string>();
        for (const arm of expr.arms) {
          if (arm.pattern._tag === "PCon") {
            if (seen.has(arm.pattern.name)) {
              yield* ctx.addDiagnostic({
                message: `Duplicate match arm for constructor '${arm.pattern.name}'`,
                span: expr.span,
                severity: "warning",
                source: "hm",
              });
            }
            seen.add(arm.pattern.name);
          }
        }

        // Exhaustiveness: check all inhabited constructors are covered
        if (!hasWildcard) {
          const missing: string[] = [];
          for (const con of allConstructors) {
            if (matchedConstructors.has(con)) continue;
            // Prune uninhabited GADT constructors whose return type cannot unify with the scrutinee
            const gadtCon = adtInfo.gadtConstructors?.get(con);
            if (gadtCon) {
              const { returnType } = yield* instantiateGadtPattern(gadtCon);
              if (!unifyGadt(resolvedScrut, returnType, sFinal)) {
                continue;
              }
            }
            missing.push(con);
          }
          if (missing.length > 0) {
            yield* ctx.addDiagnostic({
              ...(ctx.effectMode ? { code: "mechanics/non-exhaustive-match" } : {}),
              message: `Non-exhaustive match: missing constructor(s) ${missing.join(", ")}`,
              span: expr.span,
              severity: "error",
              source: "hm",
            });
          }
        }
      }
    }

    // Exhaustiveness for finite literal Union enums (e.g. (Union :active :suspended :closed))
    if (
      resolvedScrut._tag === "TApp" &&
      resolvedScrut.con._tag === "TCon" &&
      resolvedScrut.con.name === "Union" &&
      resolvedScrut.args.length > 0 &&
      resolvedScrut.args.every((m) => m._tag === "TCon" && (m.name.startsWith(":") || m.name.startsWith("\"")))
    ) {
      const hasWild = expr.arms.some((arm) => catchAllPattern(arm.pattern));
      if (!hasWild) {
        const canonical = (raw: string): string => {
          if (raw.startsWith(":")) return raw.slice(1);
          try {
            const parsed: unknown = JSON.parse(raw);
            return typeof parsed === "string" ? parsed : raw;
          } catch {
            return raw;
          }
        };
        const matched = new Set<string>();
        for (const arm of expr.arms) {
          if (arm.pattern._tag === "PData") {
            const syn = arm.pattern.syntax;
            if (syn._tag === "Str") matched.add(syn.value);
            else if (syn._tag === "Sym" && syn.name.startsWith(":")) matched.add(syn.name.slice(1));
          } else if (arm.pattern._tag === "PCon" && arm.pattern.name.startsWith(":")) {
            matched.add(arm.pattern.name.slice(1));
          }
        }
        const missing = resolvedScrut.args
          .map((m) => (m as Type & { _tag: "TCon" }).name)
          .filter((name) => !matched.has(canonical(name)));
        if (missing.length > 0) {
          yield* ctx.addDiagnostic({
            ...(ctx.effectMode ? { code: "mechanics/non-exhaustive-match" } : {}),
            message: `Non-exhaustive match: missing case(s) ${missing.join(", ")}`,
            span: expr.span,
            severity: "error",
            source: "hm",
          });
        }
      }
    }

    const result = applyType(sFinal, resultT ?? tNil);
    if (resultHasOperationalEffect) {
      return operationalEffectType(result, accumulatedErrors, accumulatedRequirements);
    }
    return result;
  });
