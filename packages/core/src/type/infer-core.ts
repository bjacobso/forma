import { typeMismatch } from "./diagnostic-types.js";
import { collectionOperations, inferCollectionOperation } from "./infer-collections.js";
import { closestName, nearestNames } from "../diagnostic/closest-name.js";
import { authorNames } from "../diagnostic/diagnostic.js";
import { checkExpr } from "./check-expr.js";
import { resolveVariantTypeExpr, inferVariantExpr } from "./variant.js";
/**
 * Core inference dispatch: inferExpr, inferExprInner (the switch), inferLit, inferVar,
 * inferApp, inferLam. Also helper functions used across inference modules.
 */
import { Effect, Ref } from "effect";
import type { Type, Row, ERow } from "./types.js";
import {
  TCon,
  TApp,
  TFun,
  TMatch,
  TVariadic,
  TRow,
  REmpty,
  RExtend,
  EEmpty,
  EExtend,
  tNum,
  tFloat,
  tStr,
  tBool,
  tNil,
  tList,
  tMeta,
  mono,
  fnType,
  variadicFnType,
  showType,
  flattenRow,
  buildRow,
} from "./types.js";
import {
  finiteDomainOfType,
  piArgForCall,
  piLiteralMatches,
  reducePiType,
  renamePiParam,
} from "./pi.js";
import { applyType, applyEnv, type TypeEnv, applyERow } from "./substitution.js";
import { assignType, flattenIntersectMembers, isIntersectType, joinType, literalBase, mergeIntersectRows } from "./assign.js";
import { attachRefinement, getRefinement, type DataRefinement } from "./data-relation.js";
import { requireNumeric, numericResult } from "./numeric.js";
import { unify } from "./unify.js";
import { InferContext } from "./context.js";
import type { Origin } from "./errors.js";
import { InferenceError } from "./errors.js";
import type { CoreExpr, TypeExpr } from "./core-expr.js";
import { CLet } from "./core-expr.js";
import { instantiate, instantiateWithConstraints } from "./scheme-ops.js";
import { emitAmbientEffect, withAmbientEffectScope } from "./effect-helpers.js";
import { inferLet } from "./infer-binding.js";
import { inferIf, inferMatch, inferEffectFail, inferEffectCatch } from "./infer-control.js";
import { inferRecord, inferGet } from "./infer-record.js";
import { inferDef } from "./infer-binding.js";
import { inferAscribe, inferDSLForm } from "./infer-dsl.js";
import { inferTypeDef, inferDefClass, inferInstance, inferDefService } from "./infer-typedef.js";
import { EFFECT_COMBINATORS, inferDefLayer, inferEffectCombinator } from "./infer-effect.js";
import {
  buildOperationalEffect,
  emptyEffectSet,
  extractOperationalEffect,
  unionEffectSets,
  type EffectProvenance,
} from "./effect-sets.js";

// ---------------------------------------------------------------------------
// Origin helper
// ---------------------------------------------------------------------------

export function originOf(expr: CoreExpr, kind: string): Origin {
  return {
    nodeId: expr.id,
    span: expr.span,
    kind,
    ...(expr.span.macroOrigins ? { macroOrigins: expr.span.macroOrigins } : {}),
  };
}

export function fnTypeWithEffect(
  params: readonly Type[],
  ret: Type,
  effect: ERow,
  paramNames?: readonly (string | undefined)[],
): Type {
  let result = ret;
  for (let i = params.length - 1; i >= 0; i--) {
    result = TFun(params[i]!, result, i === params.length - 1 ? effect : undefined, undefined, paramNames?.[i]);
  }
  return { ...result, arity: params.length, ...(params.length === 0 ? { nullaryResult: ret } : {}) };
}

export function variadicFnTypeWithEffect(
  params: readonly Type[],
  rest: Type,
  ret: Type,
  effect: ERow,
): Type {
  return variadicFnType(params, rest, ret, effect);
}

export const applyFnWithEffect = (
  fnT: Type,
  argT: Type,
  origin: Origin,
): Effect.Effect<{ result: Type; effect: ERow }, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const retT = yield* ctx.freshTVar;
    const effectT = yield* ctx.freshEVar;
    yield* unify(TFun(argT, retT, effectT), fnT, origin);
    const s = yield* Ref.get(ctx.subst);
    return {
      result: applyType(s, retT),
      effect: applyERow(s, effectT),
    };
  });

export function attachEffectToOperationType(opType: Type, effectName: string): Type {
  if (opType._tag === "TVariadic") {
    return TVariadic(opType.rest, opType.res, EExtend(effectName, opType.effect ?? EEmpty));
  }
  if (opType._tag !== "TFun") {
    return opType;
  }
  if (opType.res._tag === "TFun" || opType.res._tag === "TVariadic") {
    return TFun(
      opType.arg,
      attachEffectToOperationType(opType.res, effectName),
      opType.effect,
      opType.rest,
    );
  }
  return TFun(opType.arg, opType.res, EExtend(effectName, opType.effect ?? EEmpty), opType.rest);
}

// ---------------------------------------------------------------------------
// TypeExpr → Type conversion
// ---------------------------------------------------------------------------

/** Well-known type names that map to TCon — both canonical and legacy spellings */
const typeConNames = new Set([
  // Canonical internal names
  "Int",
  "Float",
  "String",
  "Boolean",
  "Unit",
  // Legacy spellings still accepted in type annotations
  "Str",
  "Bool",
  "Nil",
  "List",
  "Map",
  "true",
  "false",
]);

/** Check if a name is a type variable (lowercase first letter) or type constant */
export function isTypeVar(name: string): boolean {
  if (name.length === 0) return false;
  // Keywords starting with : are not type vars
  if (name.startsWith(":")) return false;
  // Well-known type constructors
  if (typeConNames.has(name)) return false;
  // Type variables are lowercase
  const firstChar = name[0]!;
  return firstChar >= "a" && firstChar <= "z";
}

const BUILTIN_TYPE_NAMES: ReadonlySet<string> = new Set([
  "Int", "Float", "String", "Str", "Bool", "Boolean", "Unit", "Nil", "Null", "Void",
  "Any", "Unknown", "Never", "Bytes", "DateTime", "Duration", "Json", "Keyword",
  "Symbol", "Syntax", "RuntimeExpr", "Expr", "Type", "Declaration", "FormDescriptor",
  "List", "Vector", "Set", "Map", "Record", "Option", "Optional", "Nullable", "Result", "Tuple", "Union", "Intersect", "&",
  "Tagged", "TaggedUnion", "Id", "Brand", "Ref", "RefCell", "Refers", "Declares", "Numeric", "Row",
  "Effect", "Stream", "Fiber", "Layer", "Scope", "Action", "View", "Handler",
  "ErrorSet", "RequirementSet", "OntologyRuntime",
]);

function uppercaseInitial(name: string): boolean {
  if (name.length === 0) return false;
  const first = name[0]!;
  return first.toUpperCase() === first && first.toLowerCase() !== first;
}

export const collectKnownTypeNames = (
  ctx: import("./context.js").InferContextService,
  extra: readonly string[] = [],
): Effect.Effect<readonly string[]> =>
  Effect.gen(function* () {
    const aliases = yield* Ref.get(ctx.typeAliases);
    const adts = yield* Ref.get(ctx.adtRegistry);
    const nominals = yield* Ref.get(ctx.nominalRecords);
    const errors = yield* Ref.get(ctx.errorTypes);
    const services = yield* Ref.get(ctx.serviceRegistry);
    const classes = yield* Ref.get(ctx.classRegistry);
    return [
      ...new Set([
        ...BUILTIN_TYPE_NAMES,
        ...aliases.keys(),
        ...adts.keys(),
        ...nominals.keys(),
        ...errors,
        ...services.keys(),
        ...classes.keys(),
        ...extra,
      ]),
    ].filter(n => !n.startsWith("__"));
  });

export function formatTypeSuggestion(name: string, known: readonly string[]): {
  readonly suggestion: string | undefined;
  readonly candidates: readonly string[];
  readonly unambiguous: boolean;
  readonly distance: number | undefined;
} {
  const ranked = nearestNames(name, known);
  const candidates = ranked.slice(0, 5).map(c => c.name);
  const suggestion = closestName(name, candidates);
  const unambiguous = Boolean(suggestion && ranked[0]?.distance !== ranked[1]?.distance);
  return { suggestion, candidates, unambiguous, distance: ranked[0]?.distance };
}

export interface TypeExprOptions {
  /** Reject any unknown uppercase type constructor, not just close typos of known types. */
  readonly strictUnknownTypes?: boolean | undefined;
  /** Additional type names declared in the same program (e.g. mutually recursive types). */
  readonly extraKnownTypes?: ReadonlySet<string> | undefined;
  /** In-scope dependent parameter types for lightweight Pi types. */
  readonly dependentParams?: ReadonlyMap<string, Type> | undefined;
}

/**
 * Convert a TypeExpr (parsed type annotation) to an internal Type.
 *
 * Type variables (lowercase names like 'a', 'b') are converted to fresh type variables,
 * reusing the same variable for the same name within the expression.
 *
 * Returns the type and the set of free type/row variable names.
 */
export const typeExprToType = (
  texpr: TypeExpr,
  tvarMap: Map<string, Type>,
  rvarMap: Map<string, Row>,
  options?: TypeExprOptions,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;

    switch (texpr._tag) {
      case "TERowOp": {
        const fail = (message: string, span = texpr.span) => ctx.fail(
          { nodeId: `row-operation:${span.start}`, span, kind: "row-operation" },
          { message, code: "typecheck/row-operation" },
        );
        const operands: Map<string, Type>[] = [];
        for (const operand of texpr.operands) {
          const type = applyType(yield* Ref.get(ctx.subst), yield* typeExprToType(operand, tvarMap, rvarMap, options));
          if (type._tag === "TVar") return yield* fail(`${texpr.op} requires a known closed record shape; unresolved row operations are not supported`, operand.span);
          if (type._tag !== "TRow") return yield* fail(`${texpr.op} expects a record type`, operand.span);
          const { fields, tail } = flattenRow(type.row);
          if (tail._tag !== "REmpty") return yield* fail(`${texpr.op} requires a closed record; open-row constraints are not supported`, operand.span);
          operands.push(fields);
        }
        const fields = new Map(operands[0]!);
        if (texpr.op === "Merge") {
          for (const [label, type] of operands[1]!) {
            if (fields.has(label)) return yield* fail(`Merge requires disjoint records; duplicate field ${label}`);
            fields.set(label, type);
          }
        } else {
          for (const key of texpr.keys) {
            if (!fields.has(key.label)) return yield* fail(`${texpr.op} field ${key.label} is not present in the record`, key.span);
          }
          const selected = new Set(texpr.keys.map(key => key.label));
          for (const label of fields.keys()) {
            if (selected.has(label) !== (texpr.op === "Pick")) fields.delete(label);
          }
        }
        return TRow(buildRow(fields, REmpty));
      }
      case "TESym": {
        const name = texpr.name;

        // Check for type variable
        if (isTypeVar(name)) {
          const existing = tvarMap.get(name);
          if (existing) return existing;
          const tv = yield* ctx.freshTVar;
          tvarMap.set(name, tv);
          return tv;
        }

        // Known type constants
        switch (name) {
          case "__Infer":
            return yield* ctx.freshTVar;
          case "Num":
          case "Number":
            return yield* ctx.fail(
              {nodeId: `type:${texpr.span.start}`, span: texpr.span, kind: "type-expression"},
              {code: "typecheck/retired-type", message: `${name} is no longer supported. Use Int or Float.`},
            );
          case "Str":
          case "String":
            return tStr;
          case "Bool":
          case "Boolean":
            return tBool;
          case "Nil":
          case "Unit":
            return tNil;
          case "List":
            return tList;
          default: {
            // Check type aliases
            const aliases = yield* Ref.get(ctx.typeAliases);
            const alias = aliases.get(name);
            if (alias) {
              if (tvarMap.has(`__resolvingAlias:${name}`)) return TCon(name);
              if (alias._tag === "TESym" && alias.name === name) {
                return TCon(name);
              }
              return yield* typeExprToType(alias, new Map(tvarMap).set(`__resolvingAlias:${name}`, TCon(name)), rvarMap);
            }
            if (
              BUILTIN_TYPE_NAMES.has(name) ||
              tvarMap.has(`__resolvingAlias:${name}`) ||
              options?.extraKnownTypes?.has(name) ||
              name.startsWith('"') ||
              name.startsWith(":") ||
              name.startsWith("__") ||
              /^-?\d+(\.\d+)?$/.test(name)
            ) {
              return TCon(name);
            }
            const adts = yield* Ref.get(ctx.adtRegistry);
            const nominals = yield* Ref.get(ctx.nominalRecords);
            const errors = yield* Ref.get(ctx.errorTypes);
            const services = yield* Ref.get(ctx.serviceRegistry);
            const classes = yield* Ref.get(ctx.classRegistry);
            if (
              adts.has(name) ||
              nominals.has(name) ||
              errors.has(name) ||
              services.has(name) ||
              classes.has(name)
            ) {
              return TCon(name);
            }
            if (uppercaseInitial(name) && !ctx.effectMode) {
              const known = yield* collectKnownTypeNames(
                ctx,
                options?.extraKnownTypes ? [...options.extraKnownTypes] : [],
              );
              const { suggestion, candidates, unambiguous, distance } = formatTypeSuggestion(name, known);
              const isCloseTypo = Boolean(suggestion && distance !== undefined && distance <= 1);
              if (options?.strictUnknownTypes || isCloseTypo) {
                const editSpan = { sourceId: texpr.span.sourceId ?? "", startOffset: texpr.span.start, endOffset: texpr.span.end };
                return yield* ctx.fail(
                  { nodeId: `type:${texpr.span.start}`, span: texpr.span, kind: "type-expression" },
                  {
                    code: "typecheck/unknown-type",
                    message: `Unknown type: ${name}${suggestion ? ` (did you mean ${suggestion}?)` : ""}`,
                    name,
                    candidates,
                    ...(unambiguous && suggestion ? { fix: [{ span: editSpan, newText: suggestion }] } : {}),
                  },
                );
              }
            }
            return TCon(name);
          }
        }
      }

      case "TEFun": {
        // (-> A B C) means A -> B -> C; supports dependent binders [name Type]
        const paramTypes: Type[] = [];
        const depParams = new Map<string, Type>(options?.dependentParams);
        for (let i = 0; i < texpr.params.length; i++) {
          const param = texpr.params[i]!;
          const paramType = yield* typeExprToType(param, tvarMap, rvarMap, options);
          paramTypes.push(paramType);
          const depName = texpr.paramNames?.[i];
          if (depName) depParams.set(depName, paramType);
        }
        const retOpts = depParams.size > 0 ? { ...options, dependentParams: depParams } : options;
        const retType = yield* typeExprToType(texpr.ret, tvarMap, rvarMap, retOpts);

        return fnType(paramTypes, retType, texpr.paramNames);
      }

      case "TEMatch": {
        const paramType = options?.dependentParams?.get(texpr.varName);
        if (!paramType) {
          return yield* ctx.fail(
            { nodeId: `pi-match:${texpr.span.start}`, span: texpr.span, kind: "type-expression" },
            {
              code: "typecheck/pi-type",
              message: `Type-level match references unknown dependent parameter '${texpr.varName}'`,
            },
          );
        }
        const arms: { readonly pattern: string; readonly type: Type }[] = [];
        let hasWildcard = false;
        for (const arm of texpr.arms) {
          if (arm.pattern === "_") hasWildcard = true;
          const armType = yield* typeExprToType(arm.type, tvarMap, rvarMap, options);
          arms.push({ pattern: arm.pattern, type: armType });
        }
        const resolvedParamType = applyType(yield* Ref.get(ctx.subst), paramType);
        const domain = finiteDomainOfType(resolvedParamType);
        if (domain && !hasWildcard) {
          const missing = domain.filter((lit) => !arms.some((arm) => piLiteralMatches(arm.pattern, lit)));
          if (missing.length > 0) {
            return yield* ctx.fail(
              { nodeId: `pi-match:${texpr.span.start}`, span: texpr.span, kind: "type-expression" },
              {
                code: "typecheck/pi-type",
                message: `Non-exhaustive type-level match on '${texpr.varName}': missing ${missing.join(", ")}`,
              },
            );
          }
        }
        return TMatch(texpr.varName, arms);
      }

      case "TEApp": {
        if (texpr.con._tag === "TESym" && texpr.con.name === "Numeric" && texpr.args.length === 1) {
          return yield* typeExprToType(texpr.args[0]!, tvarMap, rvarMap, options);
        }
        const splitMeta = splitTypeExprMetadata(texpr);
        if (splitMeta) {
          const baseExpr: TypeExpr = splitMeta.args.length === 0
            ? texpr.con
            : { ...texpr, args: splitMeta.args };
          const baseType = yield* typeExprToType(baseExpr, tvarMap, rvarMap, options);
          const refine = parseRefinementMetadata(splitMeta.metadata);
          return refine ? withTypeRefinement(baseType, refine) : baseType;
        }
        if (texpr.con._tag === "TESym") {
          const alias = (yield* Ref.get(ctx.typeAliases)).get(texpr.con.name);
          const params = (yield* Ref.get(ctx.typeAliasParams)).get(texpr.con.name);
          if (alias && params) {
            if (params.length !== texpr.args.length) return yield* ctx.fail({nodeId:`alias:${texpr.span.start}`,span:texpr.span,kind:"type-application"}, {code: "typecheck/kind-mismatch", message:`${texpr.con.name} expects ${params.length} type arguments`});
            if (tvarMap.has(`__resolvingAlias:${texpr.con.name}`)) return TApp(TCon(texpr.con.name), yield* Effect.forEach(texpr.args, arg => typeExprToType(arg, tvarMap, rvarMap, options)));
            const variables = new Map(tvarMap).set(`__resolvingAlias:${texpr.con.name}`, TCon(texpr.con.name));
            for (let i = 0; i < params.length; i++) variables.set(params[i]!, yield* typeExprToType(texpr.args[i]!, tvarMap, rvarMap, options));
            return yield* typeExprToType(alias, variables, new Map());
          }
        }
        if (texpr.con._tag === "TESym" && texpr.con.name === "Brand" && texpr.args.length === 2) {
          const nominal = texpr.args[0]!;
          if (nominal._tag !== "TESym") return yield* ctx.fail({nodeId: `brand:${texpr.span.start}`, span: texpr.span, kind: "Brand"}, {code: "typecheck/type-parameters", message: "Brand name must be a symbol"});
          return TApp(TCon("Brand"), [TCon(nominal.name), yield* typeExprToType(texpr.args[1]!, tvarMap, rvarMap, options)]);
        }

        if (
          texpr.con._tag === "TESym" &&
          (texpr.con.name === "ErrorSet" || texpr.con.name === "RequirementSet")
        ) {
          return TApp(
            TCon(texpr.con.name),
            texpr.args.map((arg) => (arg._tag === "TESym" ? TCon(arg.name) : TCon("Unknown"))),
          );
        }

        if (texpr.con._tag === "TESym" && (texpr.con.name === "Intersect" || texpr.con.name === "&")) {
          if (texpr.args.length < 2) {
            return yield* ctx.fail(
              { nodeId: `intersection:${texpr.span.start}`, span: texpr.span, kind: "intersection" },
              { code: "typecheck/kind-mismatch", message: `${texpr.con.name} requires at least two members` },
            );
          }
          const rawMembers: Type[] = [];
          for (const arg of texpr.args) {
            rawMembers.push(yield* typeExprToType(arg, tvarMap, rvarMap, options));
          }
          const members = flattenIntersectMembers(rawMembers);
          // Validate record intersections immediately so field conflicts are reported at the intersection site.
          yield* mergeIntersectRows(members, { nodeId: `intersection:${texpr.span.start}`, span: texpr.span, kind: "intersection" });
          return TApp(TCon("Intersect"), members);
        }

        if (texpr.con._tag === "TESym") {
          const arity = new Map([["List", 1], ["Option", 1], ["Optional", 1], ["Nullable", 1], ["Id", 1], ["Map", 2], ["Result", 2], ["Brand", 2], ["Effect", 3]]).get(texpr.con.name);
          if (arity !== undefined && arity !== texpr.args.length) return yield* ctx.fail({nodeId:`kind:${texpr.span.start}`,span:texpr.span,kind:"type-application"}, {code: "typecheck/kind-mismatch", message:`${texpr.con.name} expects ${arity} type arguments`});
        }
        // (List Num), (Map Str Num)
        const con = yield* typeExprToType(texpr.con, tvarMap, rvarMap, options);
        const args: Type[] = [];
        for (const arg of texpr.args) {
          args.push(yield* typeExprToType(arg, tvarMap, rvarMap, options));
        }
        if (con._tag === "TCon" && con.name === "Nullable") return TApp(TCon("Union"), [args[0]!, tNil]);
        if (con._tag === "TCon" && con.name === "Map" && !validMapKey(args[0]!)) return yield* ctx.fail({nodeId:`map:${texpr.span.start}`,span:texpr.span,kind:"map-key"}, {code: "typecheck/map-key", message:"Map keys must be String, a String brand, or a union of keyword or string literals"});
        return TApp(con, args);
      }

      case "TERow": {
        // {:name Str :age Num} or {:name Str | r}
        let tail: Row;
        if (texpr.tail) {
          // Open record with row variable
          const existing = rvarMap.get(texpr.tail);
          if (existing) {
            tail = existing;
          } else {
            const rv = yield* ctx.freshRowVar;
            rvarMap.set(texpr.tail, rv);
            tail = rv;
          }
        } else {
          // Closed record
          tail = REmpty;
        }

        // Build row from fields (reverse order so first field is outermost)
        let row: Row = tail;
        for (let i = texpr.fields.length - 1; i >= 0; i--) {
          const field = texpr.fields[i]!;
          const fieldType = yield* typeExprToType(field.type, tvarMap, rvarMap, options);
          row = RExtend(field.label, fieldType, row);
        }

        return TRow(row);
      }

      case "TEVariant": {
        return yield* resolveVariantTypeExpr(texpr, rvarMap, (payload) =>
          typeExprToType(payload, tvarMap, rvarMap, options),
        );
      }
    }
  });

/**
 * Detect if a condition expression is a type predicate call on a variable.
 * Returns the variable name and narrowed type, or undefined.
 */
export function detectTypeNarrowing(
  cond: CoreExpr,
): { varName: string; narrowedType: Type } | undefined {
  /** Map type predicate names to the types they narrow to */
  const TYPE_PREDICATE_NARROWING: Record<string, Type> = {
    "is-nil": tNil,
    "is-string": tStr,
    "is-number": tNum,
    "is-boolean": tBool,
  };

  if (
    cond._tag === "App" &&
    cond.fn._tag === "Var" &&
    cond.args.length === 1 &&
    cond.args[0]!._tag === "Var"
  ) {
    const narrowedType = TYPE_PREDICATE_NARROWING[cond.fn.name];
    if (narrowedType) {
      return { varName: cond.args[0]!.name, narrowedType };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Infer
// ---------------------------------------------------------------------------

export const inferExpr = (
  env: TypeEnv,
  expr: CoreExpr,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const t = yield* inferExprInner(env, expr);
    // Record the node type after inference
    yield* ctx.recordType(expr.id, t);
    return t;
  });

const inferExprInner = (
  env: TypeEnv,
  expr: CoreExpr,
): Effect.Effect<Type, InferenceError, InferContext> => {
  switch (expr._tag) {
    case "Lit":
      return inferLit(expr);
    case "Var":
      return inferVar(env, expr);
    case "Lam":
      return inferLam(env, expr);
    case "App":
      return inferApp(env, expr);
    case "Let":
      return inferLet(env, expr, inferExpr);
    case "EffectDo":
      return inferEffectDo(env, expr);
    case "EffectFail":
      return inferEffectFail(env, expr, inferExpr);
    case "EffectCatch":
      return inferEffectCatch(env, expr, inferExpr);
    case "If":
      return inferIf(env, expr, inferExpr);
    case "Record":
      return inferRecord(env, expr, inferExpr);
    case "Get":
      return inferGet(env, expr, inferExpr);
    case "Def":
      return inferDef(env, expr, inferExpr);
    case "Ascribe":
      return inferAscribe(env, expr, inferExpr);
    case "DSLForm":
      return inferDSLForm(env, expr, inferExpr);
    case "TypeDef":
      return Effect.map(inferTypeDef(expr), (result) => result.type);
    case "Match":
      return inferMatch(env, expr, inferExpr);
    case "DefClass":
      return Effect.map(inferDefClass(expr), (result) => result.type);
    case "Instance":
      return inferInstance(env, expr, inferExpr);
    case "DefService":
      return Effect.map(inferDefService(expr), (result) => result.type);
    case "DefLayer":
      return inferDefLayer(env, expr, inferExpr);
  }
};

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

const inferOperationalSucceed = (
  env: TypeEnv,
  expr: CoreExpr & { _tag: "App" },
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    if (expr.args.length !== 1) {
      return yield* ctx.fail(originOf(expr, "succeed"), {
        code: "typecheck/arity", message: "succeed expects exactly one value.",
      });
    }

    const valueType = yield* inferExpr(env, expr.args[0]!);
    return operationalEffectType(applyType(yield* Ref.get(ctx.subst), valueType), [], []);
  });

const inferEffectDo = (
  env: TypeEnv,
  expr: CoreExpr & { _tag: "EffectDo" },
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    let currentEnv = new Map(env);
    let accumulatedErrors: EffectProvenance = emptyEffectSet;
    let accumulatedRequirements: EffectProvenance = emptyEffectSet;

    for (const binding of expr.bindings) {
      const s = yield* Ref.get(ctx.subst);
      currentEnv = applyEnv(s, currentEnv);
      const bindingType = yield* inferExpr(currentEnv, binding.expr);
      let resolvedBindingType = applyType(yield* Ref.get(ctx.subst), bindingType);
      if (resolvedBindingType._tag === "TVar" && binding.expr._tag === "Var" && binding.expr.name.startsWith("?")) {
        const stepSuccess = yield* ctx.freshTVar;
        const allowance = yield* Ref.get(ctx.effectAllowance);
        const effType = operationalEffectType(
          stepSuccess,
          (allowance && allowance.errors !== "unknown" ? allowance.errors : ["e"]).map(TCon),
          (allowance && allowance.requirements !== "unknown" ? allowance.requirements : ["r"]).map(TCon),
        );
        yield* unify(resolvedBindingType, effType, originOf(binding.expr, "effect-bind"));
        resolvedBindingType = applyType(yield* Ref.get(ctx.subst), bindingType);
      }
      const parts = extractOperationalEffect(resolvedBindingType, binding.expr.span);
      if (!parts) {
        return yield* ctx.fail(
          {
            nodeId: binding.id,
            span: binding.span,
            kind: "effect-bind",
          },
          typeMismatch(TCon("Effect"),resolvedBindingType),
        );
      }

      accumulatedErrors = unionEffectSets(accumulatedErrors, parts.errors);
      accumulatedRequirements = unionEffectSets(accumulatedRequirements, parts.requirements);
      currentEnv.set(binding.name, mono(parts.success));
    }

    const bodyType = applyType(yield* Ref.get(ctx.subst), yield* inferExpr(currentEnv, expr.body));
    const bodyParts = extractOperationalEffect(bodyType, expr.body.span);
    if (bodyParts) {
      return buildOperationalEffect(
        bodyParts.success,
        unionEffectSets(accumulatedErrors, bodyParts.errors),
        unionEffectSets(accumulatedRequirements, bodyParts.requirements),
      );
    }

    return buildOperationalEffect(bodyType, accumulatedErrors, accumulatedRequirements);
  });

// ---------------------------------------------------------------------------
// Lit
// ---------------------------------------------------------------------------

const inferLit = (expr: CoreExpr & { _tag: "Lit" }): Effect.Effect<Type, never, InferContext> =>
  Effect.gen(function* () {
    if (expr.lit._tag === "LQuoted") return TCon("Syntax");
    if (expr.lit._tag === "LSymbol") return TCon("Symbol");
    if (expr.lit._tag === "LKeyword") return TCon(expr.lit.value);

    return expr.lit._tag === "LInt"
      ? TCon("Int")
      : expr.lit._tag === "LFloat" ? tFloat
      : expr.lit._tag === "LString"
        ? tStr
        : expr.lit._tag === "LBool"
          ? tBool
          : tNil;
  });

// ---------------------------------------------------------------------------
// Var
// ---------------------------------------------------------------------------

const inferVar = (
  env: TypeEnv,
  expr: CoreExpr & { _tag: "Var" },
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    if (expr.name.startsWith("?")) {
      // Explicit host query-symbol policies predate expression goals.
      const literal = !env.has(expr.name) ? ctx.unboundSymbolType(expr.name) : undefined;
      if (literal) return literal;
      const previous = (yield* Ref.get(ctx.holes)).find(hole => hole.expr.id === expr.id);
      if (previous) return previous.type;
      const type = yield* ctx.freshTVar;
      const globals = yield* Ref.get(ctx.globalNames);
      const moduleNames = yield* Ref.get(ctx.moduleNames);
      const importNames = yield* Ref.get(ctx.importNames);
      const scopeNames = yield* Ref.get(ctx.scopeNames);
      const effectAllowance = yield* Ref.get(ctx.effectAllowance);
      yield* Ref.update(ctx.holes, holes => [
        ...holes,
        { expr, type, env: new Map(env), globals, moduleNames, importNames, scopeNames, effectAllowance },
      ]);
      return type;
    }
    const scheme = env.get(expr.name);
    if (scheme) {
      const t = yield* instantiateWithConstraints(scheme, originOf(expr, "var"));
      return t;
    }

    // Chained member access like cfg.inner.port when cfg is in scope.
    if (expr.name.includes(".")) {
      const segments = expr.name.split(".");
      const root = segments[0]!;
      if (env.has(root)) {
        let current: CoreExpr = { ...expr, name: root };
        const hasExactSpan = !expr.span.macroOrigins?.length && expr.span.end - expr.span.start === expr.name.length;
        let segOffset = expr.span.start + root.length;
        for (let i = 1; i < segments.length; i++) {
          const seg = segments[i]!;
          const segStart = segOffset + 1;
          const segEnd = segStart + seg.length;
          current = {
            _tag: "Get",
            id: `${expr.id}:dot:${i}`,
            span: expr.span,
            record: current,
            label: `:${seg}`,
            ...(hasExactSpan ? { labelSpan: { start: segStart, end: segEnd, ...(expr.span.sourceId ? { sourceId: expr.span.sourceId } : {}) } } : {}),
          };
          segOffset = segEnd;
        }
        return yield* inferGet(env, current as CoreExpr & { _tag: "Get" }, inferExpr);
      }
    }

    const bt = ctx.builtinScheme(expr.name);
    if (bt) return yield* instantiateWithConstraints(bt, originOf(expr, "var"));

    const hostLiteralType = ctx.unboundSymbolType(expr.name);
    if (hostLiteralType) return hostLiteralType;

    const name = authorNames(expr.name);
    const ranked = nearestNames(name, [...env.keys()].map(authorNames)
      .filter(candidate => !candidate.startsWith("__") && !candidate.includes("__forma_") && !/^t\d+$/.test(candidate)));
    const candidates = ranked.slice(0, 5).map(candidate => candidate.name);
    const suggestion = closestName(name, candidates);
    const unambiguous = suggestion && ranked[0]?.distance !== ranked[1]?.distance;
    const closeCandidates = !expr.span.macroOrigins?.length
      ? ranked.filter(candidate => candidate.distance <= Math.max(2, Math.floor(Math.max(name.length, candidate.name.length) / 3))).slice(0, 3)
      : [];
    const editSpan = { sourceId: expr.span.sourceId ?? "", startOffset: expr.span.start, endOffset: expr.span.end };
    const repairs = closeCandidates.length > 0
      ? closeCandidates.map(candidate => ({
          id: `unbound-symbol:${name}->${candidate.name}`,
          title: `Replace ${name} with ${candidate.name}`,
          confidence: "likely" as const,
          edits: [{ span: editSpan, newText: candidate.name }],
        }))
      : undefined;
    return yield* Effect.fail(new InferenceError({
      message: `Unbound variable: ${name}${suggestion ? ` (did you mean ${suggestion}?)` : ""}`,
      origin: originOf(expr, "var"),
      details: {code: "typecheck/unbound-symbol", name, candidates},
      ...(unambiguous ? {fix: [{span: editSpan, newText: suggestion}]} : {}),
      ...(repairs ? {repairs} : {}),
    }));
  });

// ---------------------------------------------------------------------------
// Lam
// ---------------------------------------------------------------------------

export const inferLam = (
  env: TypeEnv,
  expr: CoreExpr & { _tag: "Lam" },
  expected?: Type,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const paramTypes: Type[] = [];
    const paramNames: (string | undefined)[] = [];
    const lamEnv = new Map(env);
    let restElemType: Type | undefined;

    let parameterHint = expected;
    for (const param of expr.params) {
      if (parameterHint?._tag === "TFun") {
        const tv = parameterHint.arg;
        const depName = parameterHint.paramName;
        let nextHint = parameterHint.res;
        if (depName) {
          if (depName !== param.name) {
            nextHint = renamePiParam(nextHint, depName, param.name);
          }
          paramNames.push(param.name);
          lamEnv.set(param.name, { ...mono(tv), piParam: true });
        } else {
          paramNames.push(undefined);
          lamEnv.set(param.name, mono(tv));
        }
        paramTypes.push(tv);
        parameterHint = nextHint;
      } else {
        const tv = yield* ctx.freshTVar;
        paramTypes.push(tv);
        paramNames.push(undefined);
        lamEnv.set(param.name, mono(tv));
        parameterHint = undefined;
      }
    }
    if (expr.restParam) {
      restElemType = yield* ctx.freshTVar;
      lamEnv.set(expr.restParam.name, mono(TApp(tList, [restElemType])));
    }

    const { value: bodyT, effect: bodyEffect } = yield* withAmbientEffectScope(
      parameterHint ? checkExpr(lamEnv,expr.body,parameterHint) : inferExpr(lamEnv, expr.body),
    );
    const s = yield* Ref.get(ctx.subst);
    const resolvedParams = paramTypes.map((p) => applyType(s, p));
    const resolvedBody = applyType(s, bodyT);
    const resolvedEffect = applyERow(s, bodyEffect);
    const resolvedRest = restElemType ? applyType(s, restElemType) : undefined;
    const hasPiParams = paramNames.some((n) => n !== undefined);

    if (resolvedRest) {
      if (resolvedEffect._tag === "EEmpty") {
        return variadicFnType(resolvedParams, resolvedRest, resolvedBody);
      }
      return variadicFnTypeWithEffect(resolvedParams, resolvedRest, resolvedBody, resolvedEffect);
    }
    if (resolvedEffect._tag === "EEmpty") {
      return fnType(resolvedParams, resolvedBody, hasPiParams ? paramNames : undefined);
    }
    return fnTypeWithEffect(resolvedParams, resolvedBody, resolvedEffect, hasPiParams ? paramNames : undefined);
  });

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

const literalMembers = (t: Type): readonly string[] | undefined =>
  t._tag === "TApp" && t.con._tag === "TCon" && t.con.name === "Union" && t.args.length > 0 && t.args.every(member => member._tag === "TCon" && literalBase(member.name))
    ? t.args.map(member => (member as Type & { _tag: "TCon" }).name) : undefined;
const literalName = (e: CoreExpr): string | undefined =>
  e._tag !== "Lit" ? undefined
  : e.lit._tag === "LString" ? JSON.stringify(e.lit.value)
  : e.lit._tag === "LKeyword" ? e.lit.value
  : e.lit._tag === "LInt" || e.lit._tag === "LFloat" || e.lit._tag === "LBool" ? String(e.lit.value) : undefined;
const sameLiteral = (member: string, literal: string): boolean => {
  if (member === literal) return true;
  if (member.startsWith(":") && literal.startsWith("\"")) {
    try { return member.slice(1) === JSON.parse(literal); } catch { return false; }
  }
  if (literal.startsWith(":") && member.startsWith("\"")) {
    try { return literal.slice(1) === JSON.parse(member); } catch { return false; }
  }
  try { return !member.startsWith(":") && JSON.parse(member) === JSON.parse(literal); } catch { return false; }
};

/** Whether `expr` mentions any of `names` as a variable (shadowing ignored). */
function mentionsAny(expr: unknown, names: ReadonlySet<string>): boolean {
  if (Array.isArray(expr)) return expr.some((item) => mentionsAny(item, names));
  if (expr === null || typeof expr !== "object") return false;
  const node = expr as { readonly _tag?: unknown; readonly name?: unknown };
  if (node._tag === "Var" && typeof node.name === "string" && names.has(node.name)) return true;
  return Object.entries(expr).some(([key, value]) => key !== "span" && mentionsAny(value, names));
}

export const inferApp = (
  env: TypeEnv,
  expr: CoreExpr & { _tag: "App" },
  mapItemHint?: Type,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;

    // An immediately applied `fn`, as macros such as `or` produce, types like
    // `let`: its parameters take their arguments' types, so `((fn [y] (+ y 1)) n)`
    // stays Int for an Int `n` instead of widening `y` to Float first.
    const lambda = expr.fn;
    const named = lambda._tag === "Var" ? lambda.name : undefined;
    const annotation = named ? env.get(named)?.annotation : undefined;
    const checkArgument = (argumentEnv: TypeEnv, argument: CoreExpr, expectedType: Type) =>
      checkExpr(argumentEnv,argument,expectedType).pipe(Effect.mapError(error => annotation
        ? new InferenceError({...error,message:error.message,related:[...(error.related ?? []),{message:"Expected type declared here",span:{sourceId:annotation.sourceId ?? "",startOffset:annotation.start,endOffset:annotation.end}}]})
        : error));
    const known = named ? env.get(named)?.type ?? ctx.builtinScheme(named)?.type : undefined;
    if (named && !env.has(named) && EFFECT_COMBINATORS.has(named)) {
      const combResult = yield* inferEffectCombinator(env, expr, named, inferExpr);
      if (combResult !== undefined) return combResult;
    }
    if (named === "variant" && !env.has(named)) {
      return yield* inferVariantExpr(env, expr, inferExpr);
    }
    if (named === "assoc" && !env.has(named) && expr.args.length === 3) {
      const targetT = applyType(yield* Ref.get(ctx.subst), yield* inferExpr(env, expr.args[0]!));
      const keyArg = expr.args[1]!;
      const valArg = expr.args[2]!;
      if (targetT._tag === "TApp" && targetT.con._tag === "TCon" && targetT.con.name === "Map" && targetT.args.length === 2) {
        yield* checkExpr(applyEnv(yield* Ref.get(ctx.subst), env), keyArg, targetT.args[0]!);
        yield* checkExpr(applyEnv(yield* Ref.get(ctx.subst), env), valArg, targetT.args[1]!);
        return targetT;
      }
      const nominalShape = targetT._tag === "TCon" ? (yield* Ref.get(ctx.nominalRecords)).get(targetT.name) : undefined;
      const mergedIntersect = isIntersectType(targetT) ? yield* mergeIntersectRows(targetT.args, originOf(expr, "assoc")) : undefined;
      const rowTarget = nominalShape?._tag === "TRow" ? nominalShape : mergedIntersect ?? (targetT._tag === "TRow" ? targetT : undefined);
      if (rowTarget && keyArg._tag === "Lit" && keyArg.lit._tag === "LKeyword") {
        const fields = flattenRow(rowTarget.row).fields;
        const fieldT = fields.get(keyArg.lit.value);
        if (fieldT) {
          yield* checkExpr(applyEnv(yield* Ref.get(ctx.subst), env), valArg, fieldT);
          return targetT;
        }
      }
    }
    const variadicHead = named && !env.has(named) && ["+", "-", "*", "/", "min", "max"].includes(named);
    let expected = lambda._tag === "Lam" && !lambda.restParam ? lambda.params.length : known?.arity;
    if (expected === undefined && known?._tag === "TFun") {
      let cursor: Type = known;
      let count = 0;
      while (cursor._tag === "TFun" && !cursor.rest) { count++; cursor = cursor.res; }
      if (cursor._tag !== "TFun" && cursor._tag !== "TVariadic" && cursor._tag !== "TVar") expected = count;
    }
    if (!variadicHead && expected !== undefined && expected !== expr.args.length) {
      const name = named ? authorNames(named) : "function";
      const declaration = named ? env.get(named)?.declaration : lambda._tag === "Lam" ? lambda.span : undefined;
      return yield* Effect.fail(new InferenceError({
        origin:originOf(expr,"app"),
        details:{code:"typecheck/arity",name,expected,actual:expr.args.length},
        message:`${name} expects ${expected} arguments, got ${expr.args.length}`,
        ...(declaration ? {related:[{message:"Function defined here",span:{sourceId:declaration.sourceId ?? "",startOffset:declaration.start,endOffset:declaration.end}}]} : {}),
      }));
    }
    if (lambda._tag === "Lam" && !lambda.restParam && lambda.params.length > 0 && lambda.params.length === expr.args.length) {
      const names = new Set(lambda.params.map((param) => param.name));
      // A lambda argument is typed better from its use in the body, as before.
      if (names.size === lambda.params.length && !expr.args.some((arg) => arg._tag === "Lam" || mentionsAny(arg, names))) {
        return yield* inferExpr(env, CLet(expr.span, lambda.params.map((param, index) => ({
          id: param.id, span: param.span, name: param.name, expr: expr.args[index]!,
        })), lambda.body));
      }
    }

    if (expr.fn._tag === "Var" && !env.has(expr.fn.name) && ctx.builtinScheme(expr.fn.name) && ["=","!="].includes(expr.fn.name) && expr.args.length === 2) {
      const left=yield* inferExpr(env,expr.args[0]!), right=yield* inferExpr(env,expr.args[1]!);
      const subst=yield* Ref.get(ctx.subst);
      // An enum (a union of literals) compares with its base type; a literal outside it is a typo.
      for (const [enumType, other, otherType] of [[left, expr.args[1]!, right], [right, expr.args[0]!, left]] as const) {
        const members=literalMembers(applyType(subst,enumType));
        if (!members) continue;
        const literal=literalName(other);
        if (literal !== undefined) {
          if (members.some(member => sameLiteral(member, literal))) return TCon("Bool");
          return yield* ctx.fail(originOf(other,"equality"),typeMismatch(applyType(subst,enumType),TCon(literal)));
        }
        const bases=new Set(members.map(literalBase)), resolved=applyType(subst,otherType);
        const otherMembers=resolved._tag === "TCon" && literalBase(resolved.name) ? [resolved.name] : literalMembers(resolved);
        if (resolved._tag === "TCon" && bases.has(resolved.name) || otherMembers?.every(member => bases.has(literalBase(member)))) return TCon("Bool");
      }
      const keyword=(t:Type):boolean => t._tag === "TCon" && (t.name === "Keyword" || t.name.startsWith(":")) || t._tag === "TApp" && t.con._tag === "TCon" && t.con.name === "Union" && t.args.every(keyword);
      if (!(keyword(left) && keyword(right))) yield* joinType(left,right,originOf(expr,"equality"));
      return TCon("Bool");
    }
    if (expr.fn._tag === "Var" && !env.has(expr.fn.name) && collectionOperations.has(expr.fn.name)) {
      return yield* inferCollectionOperation(env, expr, expr.fn.name, inferExpr);
    }

    if (expr.fn._tag === "Var" && expr.fn.name === "__dictionary") {
      if (expr.args.length !== 1) return yield* ctx.fail(originOf(expr,"map-construction"),{code: "typecheck/arity", message:"Map construction expects one record"});
      const record = yield* inferExpr(env, expr.args[0]!);
      if (record._tag === "TApp" && record.con._tag === "TCon" && record.con.name === "Map") return record;
      if (record._tag !== "TRow") return yield* ctx.fail(originOf(expr,"map-construction"),{code: "typecheck/expected-map", message:"Map construction requires a record"});
      const fields = [...flattenRow(record.row).fields];
      let value = fields.length ? fields[0]![1] : yield* ctx.freshTVar;
      for (const [,type] of fields.slice(1)) value = yield* joinType(value,type,originOf(expr,"map-values"));
      const keys = fields.map(([label]) => TCon(label.startsWith(":") ? label : JSON.stringify(label.startsWith("\0str:") ? label.slice(5) : label)));
      const key = keys.length > 1 ? TApp(TCon("Union"), keys) : keys[0] ?? (yield* ctx.freshTVar);
      return TApp(TCon("Map"),[key,value]);
    }
    if (expr.fn._tag === "Var" && expr.fn.name === "__float") {
      if (expr.args.length !== 1) return yield* ctx.fail(originOf(expr, "numeric-arity"), { code: "typecheck/arity", message: "__float expects 1 argument(s)" });
      const argT = yield* inferExpr(env, expr.args[0]!);
      yield* requireNumeric(argT, originOf(expr.args[0]!, "numeric-argument"));
      return tFloat;
    }
    // Special: __vector(args) → List<elemType>
    if (expr.fn._tag === "Var" && expr.fn.name === "__vector") {
      return yield* inferVector(env, expr);
    }
    if (expr.fn._tag === "Var" && expr.fn.name === "succeed") {
      return yield* inferOperationalSucceed(env, expr);
    }
    if (expr.fn._tag === "Var" && expr.fn.name === "apply" && !env.has("apply")) {
      return yield* inferApply(env, expr);
    }

    const numericAlias = known?.numericOperator && known.arity !== 0 && named && env.has(named) ? known.numericOperator : undefined;
    if (numericAlias || expr.fn._tag === "Var" && !env.has(expr.fn.name) && ctx.builtinScheme(expr.fn.name) && ["+","-","*","/","mod","pow","min","max","abs","sqrt","floor","ceil","round","<","<=",">",">="].includes(expr.fn.name)) {
      const op = numericAlias ?? (expr.fn as CoreExpr & { _tag: "Var" }).name;
      const args: Type[] = [];
      for (const [index,arg] of expr.args.entries()) {
        const t = yield* inferExpr(applyEnv(yield* Ref.get(ctx.subst),env),arg);
        yield* (op === "mod" ? assignType(t,TCon("Int"),originOf(arg,"numeric-argument")) : requireNumeric(t,originOf(arg,"numeric-argument"),args)).pipe(
          Effect.mapError(error => new InferenceError({
            message: `Argument ${index + 1} to ${op}: ${error.message}`,
            origin: error.origin,
            details: error.details,
          })),
        );
        args.push(applyType(yield* Ref.get(ctx.subst),t));
      }
      const count=expr.args.length;
      const minimum=["+","*"].includes(op) ? 0 : 1;
      const exact=["abs","sqrt","floor","ceil","round"].includes(op) ? 1 : ["mod","pow","<","<=",">",">="].includes(op) ? 2 : undefined;
      if (count<minimum || exact!==undefined && count!==exact) return yield* ctx.fail(originOf(expr,"numeric-arity"),{code: "typecheck/arity", message:`${op} expects ${exact ?? `${minimum}+`} argument(s)`});
      if (["<","<=",">",">="].includes(op)) return tBool;
      if (["floor","ceil","round","mod"].includes(op)) return TCon("Int");
      if (["/","pow","sqrt"].includes(op)) return tFloat;
      return yield* numericResult(args, originOf(expr,"numeric-result"));
    }
    let fnT = yield* inferExpr(env, expr.fn);
    const resolvedFn = applyType(yield* Ref.get(ctx.subst), fnT);
    if (isIntersectType(resolvedFn)) {
      const overloads = flattenIntersectMembers(resolvedFn.args);
      let refinementFailure: InferenceError | undefined;
      let firstFailure: InferenceError | undefined;
      for (const overload of overloads) {
        const snapshot = yield* Ref.get(ctx.subst);
        const attempt = yield* Effect.gen(function* () {
          let cur = applyType(yield* Ref.get(ctx.subst), overload);
          if (cur.nullaryResult && expr.args.length === 0) return cur.nullaryResult;
          if (cur.arity !== undefined && cur.arity !== expr.args.length) {
            return yield* ctx.fail(originOf(expr, "app"), {
              code: "typecheck/arity",
              message: `Expected ${cur.arity} arguments, got ${expr.args.length}`,
            });
          }
          for (let i = 0; i < expr.args.length; i++) {
            const sBefore = yield* Ref.get(ctx.subst);
            cur = applyType(sBefore, cur);
            const envN = applyEnv(sBefore, env);
            if (cur._tag === "TFun") {
              yield* checkArgument(envN, expr.args[i]!, cur.arg);
              const sAfter = yield* Ref.get(ctx.subst);
              yield* emitAmbientEffect(applyERow(sAfter, cur.effect ?? EEmpty), originOf(expr, "app"));
              if (cur.rest) {
                for (let j = i + 1; j < expr.args.length; j++) {
                  yield* checkArgument(applyEnv(yield* Ref.get(ctx.subst), env), expr.args[j]!, cur.rest);
                }
                return applyType(yield* Ref.get(ctx.subst), cur.res);
              }
              cur = applyType(sAfter, cur.res);
            } else if (cur._tag === "TVariadic") {
              for (let j = i; j < expr.args.length; j++) {
                yield* checkArgument(applyEnv(yield* Ref.get(ctx.subst), env), expr.args[j]!, cur.rest);
              }
              const sAfter = yield* Ref.get(ctx.subst);
              yield* emitAmbientEffect(applyERow(sAfter, cur.effect ?? EEmpty), originOf(expr, "app"));
              return applyType(sAfter, cur.res);
            } else {
              return yield* ctx.fail(originOf(expr, "app"), {
                code: "typecheck/arity",
                message: "Too many arguments for this overload",
              });
            }
          }
          const sFinal = yield* Ref.get(ctx.subst);
          const res = applyType(sFinal, cur);
          return res._tag === "TVariadic" ? applyType(sFinal, res.res) : res;
        }).pipe(Effect.result);
        if (attempt._tag === "Success") {
          const eff = extractOperationalEffect(attempt.success, expr.span);
          return eff ? buildOperationalEffect(eff.success, eff.errors, eff.requirements) : attempt.success;
        }
        yield* Ref.set(ctx.subst, snapshot);
        if (attempt.failure.details["code"] === "typecheck/refinement" && !refinementFailure) {
          refinementFailure = attempt.failure;
        }
        if (!firstFailure) firstFailure = attempt.failure;
      }
      if (refinementFailure) return yield* Effect.fail(refinementFailure);
      const fnName = named ? authorNames(named) : "overloaded function";
      return yield* ctx.fail(originOf(expr, "app"), {
        code: "typecheck/type-mismatch",
        message: `No overload of ${fnName} matches the given arguments${firstFailure ? `: ${firstFailure.message}` : ""}`,
        expected: showType(resolvedFn),
      });
    }
    if (fnT.arity !== undefined && fnT.arity !== expr.args.length) {
      const name = named ? authorNames(named) : "function";
      const declaration = named ? env.get(named)?.declaration : undefined;
      return yield* Effect.fail(new InferenceError({
        origin:originOf(expr,"app"),
        details:{code:"typecheck/arity",name,expected:fnT.arity,actual:expr.args.length},
        message:`${name} expects ${fnT.arity} arguments, got ${expr.args.length}`,
        ...(declaration ? {related:[{message:"Function defined here",span:{sourceId:declaration.sourceId ?? "",startOffset:declaration.start,endOffset:declaration.end}}]} : {}),
      }));
    }
    if (fnT.nullaryResult && expr.args.length === 0) return fnT.nullaryResult;
    // Resolve ordinary arguments before specializing a numeric callback. For
    // reduce this supplies both the accumulator and element numeric kinds.
    const callbackParameters: Type[] = [];
    let callbackCursor = fnT;
    while (callbackCursor._tag === "TFun" && callbackParameters.length < expr.args.length) {
      callbackParameters.push(callbackCursor.arg); callbackCursor = callbackCursor.res;
    }
    // Bind the fresh output variable before checking a contextual map lambda.
    // Input inference still comes from the collection argument below.
    if (mapItemHint && callbackCursor._tag === "TApp" && callbackCursor.args[0]?._tag === "TVar") {
      yield* unify(callbackCursor.args[0], mapItemHint, originOf(expr, "map-result"));
    }
    const callback = expr.args[0];
    const numericReducer = callback?._tag === "Var" ? (env.get(callback.name)?.type ?? ctx.builtinScheme(callback.name)?.type)?.numericOperator : undefined;
    if (numericReducer && ["+", "-", "*", "/", "min", "max"].includes(numericReducer) && named === "reduce" && !env.has(named) && expr.args.length === 3) {
      const seed = yield* inferExpr(env, expr.args[1]!);
      const item = yield* ctx.freshTVar;
      yield* checkArgument(env, expr.args[2]!, TApp(tList, [item]));
      const result = yield* numericResult([seed, item], originOf(expr,"numeric-accumulator"));
      return numericReducer === "/" ? tFloat : result;
    }
    if (callbackParameters.some(parameter => parameter._tag === "TFun")) {
      for (const [index, parameter] of callbackParameters.entries()) {
        if (parameter._tag !== "TFun") yield* checkArgument(applyEnv(yield* Ref.get(ctx.subst), env), expr.args[index]!, parameter);
      }
    }
    // Solve repeated unconstrained parameters together, using their common
    // supertype rather than letting the first argument narrow the variable.
    const parameters: Type[] = [];
    let cursor = fnT;
    while (cursor._tag === "TFun" && parameters.length < expr.args.length) {
      parameters.push(cursor.arg); cursor = cursor.res;
    }
    const repeated = new Map<string, Type>();
    const contextualLiteral = (arg: CoreExpr) => arg._tag === "Lit" ||
      arg._tag === "App" && arg.fn._tag === "Var" && arg.fn.name === "__vector";
    const hasUnion = (type: Type): boolean => type._tag === "TApp" &&
      (type.con._tag === "TCon" && type.con.name === "Union" || type.args.some(hasUnion));
    // Establish context from computed values before widening literal arguments,
    // including when the literal appears before the value that supplies its type.
    const ordered = [...parameters.entries()].sort(([a], [b]) =>
      Number(contextualLiteral(expr.args[a]!)) - Number(contextualLiteral(expr.args[b]!)));
    // Numeric variables can occur inside an input container as well as in a
    // scalar parameter. Join all those input occurrences before binding them.
    const leaves = (type: Type): string[] => type._tag === "TVar" ? [type.id]
      : type._tag === "TApp" ? type.args.flatMap(leaves)
      : type._tag === "TRow" || type._tag === "TVariant" ? [...flattenRow(type.row).fields.values()].flatMap(leaves) : [];
    const occurrences = parameters.flatMap(leaves);
    const numericSubst = yield* Ref.get(ctx.subst);
    const numericVariables = new Set((yield* Ref.get(ctx.pendingConstraints)).flatMap(pc => pc.constraint.className === "$Numeric" ? pc.constraint.args.flatMap(arg => {
      const type = applyType(numericSubst, arg);
      return type._tag === "TVar" ? [type.id] : [];
    }) : []));
    const shared = (id: string) => numericVariables.has(id)
      ? occurrences.filter(other => other === id).length > 1
      : parameters.filter(parameter => parameter._tag === "TVar" && parameter.id === id).length > 1;
    const collect = (parameter: Type, actual: Type): Effect.Effect<void, InferenceError, InferContext> => Effect.gen(function* () {
      if (parameter._tag === "TVar" && shared(parameter.id) && numericVariables.has(parameter.id)) {
        const previous = repeated.get(parameter.id);
        repeated.set(parameter.id, previous ? yield* joinType(previous, actual, originOf(expr,"argument-join")) : actual);
      } else if (parameter._tag === "TApp" && actual._tag === "TApp" && parameter.args.length === actual.args.length) {
        for (let i = 0; i < parameter.args.length; i++) yield* collect(parameter.args[i]!, actual.args[i]!);
      } else if ((parameter._tag === "TRow" && actual._tag === "TRow") || (parameter._tag === "TVariant" && actual._tag === "TVariant")) {
        const fields = flattenRow(actual.row).fields;
        for (const [label, type] of flattenRow(parameter.row).fields) if (fields.has(label)) yield* collect(type, fields.get(label)!);
      }
    });
    for (const [i, parameter] of ordered) {
      if (parameter._tag !== "TVar") {
        if (leaves(parameter).some(id => shared(id) && numericVariables.has(id))) yield* collect(parameter, yield* inferExpr(applyEnv(yield* Ref.get(ctx.subst), env), expr.args[i]!));
        continue;
      }
      if (!shared(parameter.id)) continue;
      const previous = repeated.get(parameter.id);
      const argumentEnv = applyEnv(yield* Ref.get(ctx.subst), env);
      if (previous && contextualLiteral(expr.args[i]!) && hasUnion(applyType(yield* Ref.get(ctx.subst), previous))) {
        yield* checkArgument(argumentEnv, expr.args[i]!, previous);
        continue;
      }
      const actual = yield* inferExpr(argumentEnv, expr.args[i]!);
      repeated.set(parameter.id, previous ? yield* joinType(previous, actual, originOf(expr, "argument-join")) : actual);
    }
    for (const [id, actual] of repeated) yield* unify({ _tag: "TVar", id }, actual, originOf(expr, "argument-join"));
    for (let i = 0; i < expr.args.length; i++) {
      const sBefore = yield* Ref.get(ctx.subst);
      const current = applyType(sBefore, fnT);
      const envN = applyEnv(sBefore,env);
      if (current._tag === "TFun") {
        const argExpr = expr.args[i]!;
        const checkedArgT = yield* checkArgument(envN, argExpr, current.arg);
        const sAfter=yield* Ref.get(ctx.subst);
        yield* emitAmbientEffect(applyERow(sAfter,current.effect ?? EEmpty),originOf(expr,"app"));
        if (current.rest) {
          for (let j=i+1;j<expr.args.length;j++) yield* checkArgument(applyEnv(yield* Ref.get(ctx.subst),env),expr.args[j]!,current.rest);
          return applyType(yield* Ref.get(ctx.subst),current.res);
        }
        let nextRes = applyType(sAfter, current.res);
        if (current.paramName) {
          const actualArgT = argExpr._tag === "Var" && envN.has(argExpr.name)
            ? applyType(sAfter, envN.get(argExpr.name)!.type)
            : applyType(sAfter, checkedArgT);
          const piArg = piArgForCall(argExpr, actualArgT, (v) => Boolean(envN.get(v)?.piParam));
          nextRes = reducePiType(nextRes, current.paramName, piArg);
        }
        fnT = nextRes;
      } else if (current._tag === "TVariadic") {
        for (let j=i;j<expr.args.length;j++) yield* checkArgument(applyEnv(yield* Ref.get(ctx.subst),env),expr.args[j]!,current.rest);
        const subst=yield* Ref.get(ctx.subst);
        yield* emitAmbientEffect(applyERow(subst,current.effect ?? EEmpty),originOf(expr,"app"));
        return applyType(subst,current.res);
      } else {
        if (i > 0 && current._tag !== "TVar" && !(current._tag === "TCon" && current.name === "Unknown"))
          return yield* ctx.fail(originOf(expr,"app"), {code:"typecheck/arity", message:"Too many arguments for this function"});
        const argT=yield* inferExpr(envN,expr.args[i]!);
        const applied=yield* applyFnWithEffect(current,argT,originOf(expr,"app"));
        yield* emitAmbientEffect(applied.effect,originOf(expr,"app"));
        fnT=applied.result;
      }
    }
    const sFinal = yield* Ref.get(ctx.subst);
    const resolved = applyType(sFinal, fnT);
    const result = resolved._tag === "TVariadic" ? applyType(sFinal, resolved.res) : resolved;
    const eff = extractOperationalEffect(result, expr.span);
    return eff ? buildOperationalEffect(eff.success, eff.errors, eff.requirements) : result;
  });

const inferVector = (
  env: TypeEnv,
  expr: CoreExpr & { _tag: "App" },
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;

    if (expr.args.length === 0) {
      const elemT = yield* ctx.freshTVar;
      return TApp(tList, [elemT]);
    }

    let elemT = yield* inferExpr(env, expr.args[0]!);

    for (let i = 1; i < expr.args.length; i++) {
      const s = yield* Ref.get(ctx.subst);
      const envN = applyEnv(s, env);
      const argT = yield* inferExpr(envN, expr.args[i]!);
      elemT = yield* joinType(elemT,argT,originOf(expr,"vector"));
    }

    const s = yield* Ref.get(ctx.subst);
    return TApp(tList, [applyType(s, elemT)]);
  });

const inferApply = (
  env: TypeEnv,
  expr: CoreExpr & { _tag: "App" },
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    if (expr.args.length < 2) {
      return yield* ctx.fail(originOf(expr, "app"), {
        code: "typecheck/arity", message: "apply expects a function and a trailing list of args",
      });
    }

    let fnT = yield* inferExpr(env, expr.args[0]!);
    const prefixArgTypes: Type[] = [];
    for (let i = 1; i < expr.args.length - 1; i++) {
      const s = yield* Ref.get(ctx.subst);
      const envN = applyEnv(s, env);
      prefixArgTypes.push(yield* inferExpr(envN, expr.args[i]!));
    }

    const lastArgExpr = expr.args[expr.args.length - 1]!;
    const sBeforeList = yield* Ref.get(ctx.subst);
    const listEnv = applyEnv(sBeforeList, env);
    const listArgT = yield* inferExpr(listEnv, lastArgExpr);
    const restElemT = yield* ctx.freshTVar;
    yield* unify(
      TApp(tList, [restElemT]),
      applyType(yield* Ref.get(ctx.subst), listArgT),
      originOf(expr, "app"),
    );

    for (const prefixArgT of prefixArgTypes) {
      const sBefore = yield* Ref.get(ctx.subst);
      const current = applyType(sBefore, fnT);
      const currentArg = applyType(sBefore, prefixArgT);
      if (current._tag === "TFun") {
        yield* assignType(currentArg,current.arg,originOf(expr,"app"));
        const sAfter = yield* Ref.get(ctx.subst);
        yield* emitAmbientEffect(
          applyERow(sAfter, current.effect ?? EEmpty),
          originOf(expr, "app"),
        );
        fnT = current.rest
          ? TVariadic(applyType(sAfter, current.rest), applyType(sAfter, current.res))
          : applyType(sAfter, current.res);
        continue;
      }
      if (current._tag === "TVariadic") {
        yield* assignType(currentArg,current.rest, originOf(expr, "app"));
        fnT = applyType(yield* Ref.get(ctx.subst), current);
        continue;
      }
      const applied = yield* applyFnWithEffect(current, currentArg, originOf(expr, "app"));
      yield* emitAmbientEffect(applied.effect, originOf(expr, "app"));
      fnT = applied.result;
    }

    let current = applyType(yield* Ref.get(ctx.subst), fnT);
    const listElemT = applyType(yield* Ref.get(ctx.subst), restElemT);

    while (true) {
      if (current._tag === "TFun") {
        yield* unify(current.arg, listElemT, originOf(expr, "app"));
        const sAfter = yield* Ref.get(ctx.subst);
        yield* emitAmbientEffect(
          applyERow(sAfter, current.effect ?? EEmpty),
          originOf(expr, "app"),
        );
        if (current.rest) {
          yield* unify(applyType(sAfter, current.rest), listElemT, originOf(expr, "app"));
          return applyType(yield* Ref.get(ctx.subst), current.res);
        }
        current = applyType(sAfter, current.res);
        continue;
      }

      if (current._tag === "TVariadic") {
        yield* unify(current.rest, listElemT, originOf(expr, "app"));
        const sAfter = yield* Ref.get(ctx.subst);
        yield* emitAmbientEffect(
          applyERow(sAfter, current.effect ?? EEmpty),
          originOf(expr, "app"),
        );
        return applyType(sAfter, current.res);
      }

      const applied = yield* applyFnWithEffect(current, listElemT, originOf(expr, "app"));
      yield* emitAmbientEffect(applied.effect, originOf(expr, "app"));
      current = applyType(yield* Ref.get(ctx.subst), applied.result);
      return current;
    }
  });

function validMapKey(type: Type): boolean {
  if (type._tag === "TVar") return true;
  if (type._tag === "TCon") return type.name === "String" || type.name.startsWith(":") || type.name.startsWith('"');
  if (type._tag === "TApp" && type.con._tag === "TCon") {
    if (type.con.name === "Brand") return type.args[1] !== undefined && validMapKey(type.args[1]);
    if (type.con.name === "Union") return type.args.length > 0 && type.args.every(value => value._tag === "TCon" && (value.name.startsWith(":") || value.name.startsWith('"')));
  }
  return false;
}

const TYPE_METADATA_KEYS = new Set([
  ":indexed",
  ":doc",
  ":description",
  ":default",
  ":pattern",
  ":min",
  ":max",
  ":gt",
  ":lt",
  ":min-length",
  ":max-length",
  ":finite",
  ":unique",
  ":format",
  ":title",
  ":identifier",
]);

function splitTypeExprMetadata(
  texpr: TypeExpr & { readonly _tag: "TEApp" },
): { readonly args: readonly TypeExpr[]; readonly metadata: readonly (readonly [string, TypeExpr])[] } | undefined {
  const conName = texpr.con._tag === "TESym" ? texpr.con.name : undefined;
  const minimum = conName && ["Map", "Result", "Brand", "Intersect", "&"].includes(conName) ? 2
    : conName && ["List", "Option", "Optional", "Nullable", "Id"].includes(conName) ? 1
    : conName === "Effect" ? 3
    : 0;
  const at = texpr.args.findIndex((arg, index) =>
    index >= minimum &&
    arg._tag === "TESym" &&
    arg.name.startsWith(":") &&
    arg.name !== ":" &&
    (conName !== "Union" && conName !== "Tagged" && conName !== "Intersect" && conName !== "&" || TYPE_METADATA_KEYS.has(arg.name)),
  );
  if (at < 0) return undefined;
  const tail = texpr.args.slice(at);
  if (tail.length % 2 !== 0) return undefined;
  const metadata: (readonly [string, TypeExpr])[] = [];
  for (let i = 0; i < tail.length; i += 2) {
    const key = tail[i]!;
    const value = tail[i + 1]!;
    if (key._tag !== "TESym" || !key.name.startsWith(":")) return undefined;
    metadata.push([key.name, value]);
  }
  return { args: texpr.args.slice(0, at), metadata };
}

function parseRefinementMetadata(
  metadata: readonly (readonly [string, TypeExpr])[],
): DataRefinement | undefined {
  const refine: { -readonly [K in keyof DataRefinement]: DataRefinement[K] } = {};
  for (const [key, value] of metadata) {
    if (value._tag !== "TESym") continue;
    if (key === ":min" || key === ":max" || key === ":gt" || key === ":lt") {
      const parsed = Number(value.name);
      if (Number.isFinite(parsed)) {
        if (key === ":min") refine.min = parsed;
        else if (key === ":max") refine.max = parsed;
        else if (key === ":gt") refine.gt = parsed;
        else refine.lt = parsed;
      }
    } else if (key === ":min-length" || key === ":max-length") {
      const parsed = Number(value.name);
      if (Number.isSafeInteger(parsed) && parsed >= 0) {
        if (key === ":min-length") refine.minLength = parsed;
        else refine.maxLength = parsed;
      }
    } else if (key === ":pattern") {
      try {
        const parsed: unknown = JSON.parse(value.name);
        if (typeof parsed === "string") refine.pattern = parsed;
      } catch {
        // Ignore non-string pattern values; surface syntax validation reports them.
      }
    } else if (key === ":finite" && value.name === "true") {
      refine.finite = true;
    } else if (key === ":unique" && value.name === "true") {
      refine.unique = true;
    }
  }
  return Object.keys(refine).length > 0 ? refine : undefined;
}

function withTypeRefinement(type: Type, refine: DataRefinement): Type {
  if (type._tag === "TCon") {
    const existing = getRefinement(type);
    return attachRefinement(TCon(type.name), existing ? { ...existing, ...refine } : refine);
  }
  if (type._tag === "TApp" && type.con._tag === "TCon" && type.con.name === "Brand" && type.args.length === 2) {
    return TApp(type.con, [type.args[0]!, withTypeRefinement(type.args[1]!, refine)]);
  }
  if (type._tag === "TApp" && type.con._tag === "TCon" && type.con.name === "List") {
    const existing = getRefinement(type);
    return attachRefinement(TApp(type.con, type.args), existing ? { ...existing, ...refine } : refine);
  }
  return type;
}
