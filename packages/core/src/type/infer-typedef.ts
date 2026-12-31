/**
 * Inference for type definitions, class definitions, and instance declarations.
 */
import { Effect, Ref } from "effect";
import type { Type, Row, Scheme, Constraint } from "./types.js";
import { TVar, TCon, TApp, tNil, Scheme as mkScheme, fnType, TRow, RExtend, ftvType, frvType } from "./types.js";
import { applyType, applyEnv, type TypeEnv } from "./substitution.js";
import { unify } from "./unify.js";
import { InferContext } from "./context.js";
import type { ClassInfo, GADTConstructorInfo, InstanceInfo } from "./context.js";
import { InferenceError } from "./errors.js";
import type { CoreExpr, TypeExpr } from "./core-expr.js";
import type { Kind } from "./kind.js";
import { KStar, KArrow } from "./kind.js";
import { collectKnownTypeNames, formatTypeSuggestion, isTypeVar, originOf, typeExprToType } from "./infer-core.js";
import { isIntersectType } from "./assign.js";
import type { InferFn } from "./infer-binding.js";
import { checkCoherence, findAmbientEvidence, orderedTypeArgVars, sameInstanceHead, type AmbientConstraintParam } from "./typeclass.js";

export interface DeclarationInferResult {
  readonly type: Type;
  readonly bindings: ReadonlyMap<string, Scheme>;
}

// ---------------------------------------------------------------------------
// TypeDef (type alias + ADT)
// ---------------------------------------------------------------------------

export const inferTypeDef = (
  expr: CoreExpr & { _tag: "TypeDef" },
): Effect.Effect<DeclarationInferResult, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const bindings = new Map<string, Scheme>();
    if (expr.source === "form") {
      const type = TCon("FormDescriptor");
      bindings.set(expr.name, mkScheme([], [], type));
      return { type, bindings };
    }

    // Type alias
    if (expr.typeExpr) {
      const selfScope = new Map<string, Type>([[`__resolvingAlias:${expr.name}`, TCon(expr.name)]]);
      const typeOpts = { extraKnownTypes: yield* Ref.get(ctx.programTypeNames) };
      if (expr.source === "error" || expr.source === "class") {
        const fields = yield* typeExprToType(expr.typeExpr, selfScope, new Map(), typeOpts);
        if (fields._tag !== "TRow") return yield* ctx.fail(originOf(expr, "named-record"), {code: "typecheck/named-record", message: "Named record types require record fields"});
        const nominal = TCon(expr.name);
        const shape = expr.source === "error" ? TRow(RExtend(":_tag", TCon(JSON.stringify(expr.name)), fields.row)) : fields;
        yield* Ref.update(ctx.nominalRecords, records => new Map(records).set(expr.name, shape));
        bindings.set(expr.name, mkScheme([], [], fnType([fields], nominal)));
        yield* Ref.update(ctx.constructorToType, constructors => new Map(constructors).set(expr.name, expr.name));
        yield* Ref.update(ctx.adtRegistry, registry => new Map(registry).set(expr.name, {typeParams: [], constructors: new Map([[expr.name, 1]])}));
        if (expr.source === "error") yield* Ref.update(ctx.errorTypes, errors => new Set(errors).add(expr.name));
        return { type: tNil, bindings };
      }
      if (expr.source === "schema") {
        yield* validateMechanicsTypeRefs(expr.name, expr.typeExpr);
      }
      const resolvedAlias = yield* typeExprToType(expr.typeExpr, selfScope, new Map(), typeOpts);
      yield* Ref.update(ctx.typeAliasParams, params => new Map(params).set(expr.name, expr.typeParams ?? []));
      yield* Ref.update(ctx.typeAliases, (m) => {
        const next = new Map(m);
        next.set(expr.name, expr.typeExpr!);
        return next;
      });
      if (expr.typeExpr._tag === "TEApp" && expr.typeExpr.con._tag === "TESym" && expr.typeExpr.con.name === "Brand") {
        const base = yield* typeExprToType(expr.typeExpr.args.at(-1)!, new Map(), new Map());
        const branded = yield* typeExprToType(expr.typeExpr, new Map(), new Map());
        bindings.set(expr.name, mkScheme([], [], fnType([base], branded)));
      } else if (ctx.effectMode && (expr.typeExpr._tag === "TERow" || isIntersectType(resolvedAlias)) && (!expr.typeParams || expr.typeParams.length === 0)) {
        const rowType = yield* typeExprToType(expr.typeExpr, new Map(), new Map());
        bindings.set(expr.name, mkScheme([], [], fnType([rowType], rowType)));
      }
      return { type: tNil, bindings };
    }

    // ADT: register type and constructors
    if (expr.constructors && expr.constructors.length > 0) {
      const typeParams = expr.typeParams ?? [];
      const typeCon = TCon(expr.name);
      const isGadt = expr.constructors.some((con) => con.returnType !== undefined);

      // Register ADT info (including tagField and variantPayloads for Tagged unions)
      const conArities = new Map<string, number>();
      const variantPayloads = new Map<string, Type | undefined>();
      const gadtConstructors = isGadt ? new Map<string, GADTConstructorInfo>() : undefined;
      for (const con of expr.constructors) {
        conArities.set(con.name, con.fields.length);
      }
      for (const con of expr.constructors) {
        if (con.returnType) {
          const tvarMap = new Map<string, Type>();
          const rvarMap = new Map<string, Row>();
          const fieldTypes: Type[] = [];
          for (const field of con.fields) {
            fieldTypes.push(yield* typeExprToType(field, tvarMap, rvarMap));
          }
          const resultType = yield* typeExprToType(con.returnType, tvarMap, rvarMap);

          // Validate that the return type constructs this ADT with the right arity
          const validReturn =
            typeParams.length === 0
              ? resultType._tag === "TCon" && resultType.name === expr.name
              : resultType._tag === "TApp" &&
                resultType.con._tag === "TCon" &&
                resultType.con.name === expr.name &&
                resultType.args.length === typeParams.length;
          if (!validReturn) {
            const expectedShape =
              typeParams.length === 0 ? expr.name : `(${expr.name} ${typeParams.join(" ")})`;
            return yield* ctx.fail(originOf(expr, "gadt-return-type"), {
              code: "typecheck/gadt-return-type",
              message: `GADT constructor ${con.name} must return ${expectedShape}`,
            });
          }

          const fieldFtv = new Set<string>();
          const allRvars = new Set<string>();
          for (const ft of fieldTypes) {
            ftvType(ft, fieldFtv);
            frvType(ft, allRvars);
          }
          const retFtv = ftvType(resultType);
          frvType(resultType, allRvars);
          const allTvars = [...new Set([...fieldFtv, ...retFtv])];
          const existentials = [...fieldFtv].filter((v) => !retFtv.has(v));
          const tvarNames = new Map<string, string>();
          for (const [authorName, tv] of tvarMap) {
            if (tv._tag === "TVar") tvarNames.set(tv.id, authorName);
          }

          const conType = fieldTypes.length === 0 ? resultType : fnType(fieldTypes, resultType);
          variantPayloads.set(con.name, fieldTypes.length === 1 ? fieldTypes[0] : undefined);
          const scheme = mkScheme(allTvars, [...allRvars], conType);
          bindings.set(con.name, scheme);
          bindings.set(`${expr.name}.${con.name}`, scheme);
          gadtConstructors!.set(con.name, {
            name: con.name,
            tvars: allTvars,
            rvars: [...allRvars],
            existentials,
            tvarNames,
            fieldTypes,
            returnType: resultType,
          });
          continue;
        }

        const resultType =
          typeParams.length > 0
            ? TApp(
                typeCon,
                typeParams.map((p) => TVar(`__adt_${expr.name}_${p}`)),
              )
            : typeCon;

        let conType: Type;
        const fieldTypes: Type[] = [];
        if (con.fields.length === 0) {
          conType = resultType;
          variantPayloads.set(con.name, undefined);
        } else {
          const tvarMap = new Map<string, Type>([[`__resolvingAlias:${expr.name}`, typeCon]]);
          const rvarMap = new Map<string, import("./types.js").Row>();
          for (const p of typeParams) {
            tvarMap.set(p, TVar(`__adt_${expr.name}_${p}`));
          }
          const typeOpts = { extraKnownTypes: yield* Ref.get(ctx.programTypeNames) };
          for (const field of con.fields) {
            fieldTypes.push(yield* typeExprToType(field, tvarMap, rvarMap, typeOpts));
          }
          conType = fnType(fieldTypes, resultType);
          variantPayloads.set(con.name, fieldTypes.length === 1 ? fieldTypes[0] : undefined);
        }

        const tvars = typeParams.map((p) => `__adt_${expr.name}_${p}`);
        const scheme = mkScheme(tvars, [], conType);
        bindings.set(con.name, scheme);
        bindings.set(`${expr.name}.${con.name}`, scheme);
        if (gadtConstructors) {
          const tvarNames = new Map<string, string>();
          for (const p of typeParams) tvarNames.set(`__adt_${expr.name}_${p}`, p);
          gadtConstructors.set(con.name, {
            name: con.name,
            tvars,
            rvars: [],
            existentials: [],
            tvarNames,
            fieldTypes,
            returnType: resultType,
          });
        }
      }

      if (ctx.effectMode && expr.tagField) {
        bindings.set(expr.name, mkScheme([], [], fnType([typeCon], typeCon)));
      }

      yield* Ref.update(ctx.adtRegistry, (m) => {
        const next = new Map(m);
        next.set(expr.name, {
          typeParams,
          constructors: conArities,
          ...(expr.tagField ? { tagField: expr.tagField, variantPayloads } : {}),
          ...(gadtConstructors ? { gadtConstructors } : {}),
        });
        return next;
      });

      yield* Ref.update(ctx.constructorToType, (m) => {
        const next = new Map(m);
        for (const con of expr.constructors!) {
          next.set(con.name, expr.name);
          next.set(`${expr.name}.${con.name}`, expr.name);
        }
        return next;
      });
    }

    return { type: tNil, bindings };
  });

const mechanicsBuiltinTypes = new Set([
  "Any",
  "Bytes",
  "Boolean",
  "Bool",
  "DateTime",
  "Float",
  "Int",
  "Json",
  "Keyword",
  "List",
  "Map",
  "Nil",
  "Null",
  "Option", "Optional", "Nullable",
  "Str",
  "String",
  "Symbol",
  "Syntax",
  "TaggedUnion",
  "Tuple",
  "Unit",
  "Union",
  "Intersect",
  "Vector",
]);

function uppercaseInitial(name: string): boolean {
  if (name.length === 0) return false;
  const first = name[0]!;
  return first.toUpperCase() === first && first.toLowerCase() !== first;
}

const validateMechanicsTypeRefs = (
  ownerName: string,
  typeExpr: TypeExpr,
): Effect.Effect<void, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const aliases = yield* Ref.get(ctx.typeAliases);

    const visit = (expr: TypeExpr): Effect.Effect<void, InferenceError, InferContext> =>
      Effect.gen(function* () {
        switch (expr._tag) {
          case "TERowOp": {
            for (const operand of expr.operands) yield* visit(operand);
            return;
          }
          case "TESym": {
            const name = expr.name;
            if (
              mechanicsBuiltinTypes.has(name) ||
              isTypeVar(name) ||
              name === ownerName ||
              aliases.has(name)
            ) {
              return;
            }
            if (uppercaseInitial(name)) {
              const known = yield* collectKnownTypeNames(ctx, [ownerName, ...mechanicsBuiltinTypes]);
              const { suggestion, candidates } = formatTypeSuggestion(name, known);
              return yield* ctx.fail(
                { nodeId: `mechanics-schema-ref:${name}`, span: expr.span, kind: "__schema" },
                {
                  code: "typecheck/unknown-type",
                  message: `Unknown schema reference: ${name}${suggestion ? ` (did you mean ${suggestion}?)` : ""}`,
                  name,
                  candidates,
                },
              );
            }
            return;
          }
          case "TEFun": {
            for (const param of expr.params) {
              yield* visit(param);
            }
            yield* visit(expr.ret);
            return;
          }
          case "TEApp": {
            if (expr.con._tag === "TESym" && expr.con.name === "Brand") {
              for (const arg of expr.args.slice(1)) {
                yield* visit(arg);
              }
              return;
            }
            yield* visit(expr.con);
            for (const arg of expr.args) {
              yield* visit(arg);
            }
            return;
          }
          case "TERow": {
            for (const field of expr.fields) {
              yield* visit(field.type);
            }
            return;
          }
          case "TEMatch": {
            for (const arm of expr.arms) {
              yield* visit(arm.type);
            }
            return;
          }
        }
      });

    yield* visit(typeExpr);
  });

// ---------------------------------------------------------------------------
// DefClass (type class definition)
// ---------------------------------------------------------------------------

/**
 * Parse a simple kind from a type expression.
 * Handles: * (KStar), (-> * *) (KArrow(KStar, KStar))
 */
function parseKindFromTypeExpr(te: TypeExpr): Kind {
  if (te._tag === "TESym" && te.name === "*") return KStar;
  if (te._tag === "TEFun") {
    const params = te.params.map(parseKindFromTypeExpr);
    let result = parseKindFromTypeExpr(te.ret);
    for (let i = params.length - 1; i >= 0; i--) {
      result = KArrow(params[i]!, result);
    }
    return result;
  }
  // Default to KStar
  return KStar;
}

export const inferDefClass = (
  expr: CoreExpr & { _tag: "DefClass" },
): Effect.Effect<DeclarationInferResult, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const bindings = new Map<string, Scheme>();

    // Build kind for each type parameter
    const typeParamKinds: { name: string; kind: Kind }[] = [];
    for (const tp of expr.typeParams) {
      // For now, default to KStar unless annotated
      // Kind annotations like (f : * -> *) would need parseKind
      const kind = tp.kindAnnotation ? parseKindFromTypeExpr(tp.kindAnnotation) : KStar;
      typeParamKinds.push({ name: tp.name, kind });
    }

    // Convert method type expressions to Types
    const tvarMap = new Map<string, Type>();
    const rvarMap = new Map<string, Row>();
    for (const tp of expr.typeParams) {
      tvarMap.set(tp.name, TVar(`__class_${expr.name}_${tp.name}`));
    }

    const methodTypes = new Map<string, Type>();
    for (const m of expr.methods) {
      const mType = yield* typeExprToType(m.typeExpr, tvarMap, rvarMap);
      methodTypes.set(m.name, mType);
    }

    // Convert super constraints
    const superConstraints: Constraint[] = [];
    for (const s of expr.supers) {
      const args: Type[] = [];
      for (const a of s.args) {
        args.push(yield* typeExprToType(a, tvarMap, rvarMap));
      }
      superConstraints.push({ className: s.className, args });
    }

    // Register class info
    const classInfo: ClassInfo = {
      name: expr.name,
      typeParams: typeParamKinds,
      supers: superConstraints,
      methods: methodTypes,
    };

    yield* Ref.update(ctx.classRegistry, (m) => {
      const next = new Map(m);
      next.set(expr.name, classInfo);
      return next;
    });

    // Register each method as a constrained polymorphic function
    const tvars = expr.typeParams.map((tp) => `__class_${expr.name}_${tp.name}`);
    const constraint = {
      className: expr.name,
      args: expr.typeParams.map((tp) => TVar(`__class_${expr.name}_${tp.name}`)),
    };

    for (const [methodName, methodType] of methodTypes) {
      const scheme = mkScheme(tvars, [], methodType, [], [constraint]);
      bindings.set(methodName, scheme);
    }

    return { type: tNil, bindings };
  });

// ---------------------------------------------------------------------------
// Instance (type class instance)
// ---------------------------------------------------------------------------

export const inferInstance = (
  env: TypeEnv,
  expr: CoreExpr & { _tag: "Instance" },
  inferExpr: InferFn,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;

    // Check class exists
    const classReg = yield* Ref.get(ctx.classRegistry);
    const classInfo = classReg.get(expr.className);
    if (!classInfo) {
      const { suggestion, candidates } = formatTypeSuggestion(expr.className, [...classReg.keys()]);
      return yield* ctx.fail(originOf(expr, "instance"), {
        code: "typecheck/unknown-typeclass",
        message: `Unknown type class: ${expr.className}${suggestion ? ` (did you mean ${suggestion}?)` : ""}`,
        name: expr.className,
        candidates,
      });
    }

    // Convert instance type args
    const tvarMap = new Map<string, Type>();
    const rvarMap = new Map<string, Row>();
    const typeArgs: Type[] = [];
    for (const ta of expr.typeArgs) {
      typeArgs.push(yield* typeExprToType(ta, tvarMap, rvarMap));
    }

    // A later REPL cell can replace the same head, never a specialization of it.
    const replacing = ctx.replInstances?.get(expr.className)?.find(
      i => i.fromRepl && sameInstanceHead(i.args, typeArgs),
    );
    yield* checkCoherence(expr.className, typeArgs, originOf(expr, "instance"), replacing);

    // Convert instance constraints
    const constraints: Constraint[] = [];
    for (const c of expr.constraints) {
      const args: Type[] = [];
      for (const a of c.args) {
        args.push(yield* typeExprToType(a, tvarMap, rvarMap));
      }
      constraints.push({ className: c.className, args });
    }

    // Type-check each method implementation against the class's expected type
    const pendingStart = (yield* Ref.get(ctx.pendingConstraints)).length;
    for (const method of expr.methods) {
      const expectedType = classInfo.methods.get(method.name);
      if (!expectedType) {
        yield* ctx.addDiagnostic({
          message: `Method '${method.name}' is not defined in class ${expr.className}`,
          span: expr.span,
          severity: "warning",
          source: "hm",
        });
        continue;
      }

      // Build substitution from class params to instance args
      const paramSub = new Map<string, Type>();
      for (let i = 0; i < classInfo.typeParams.length && i < typeArgs.length; i++) {
        paramSub.set(`__class_${expr.className}_${classInfo.typeParams[i]!.name}`, typeArgs[i]!);
      }
      const instantiatedType = applyType(
        { tvars: paramSub, rvars: new Map(), evars: new Map() },
        expectedType,
      );

      // Infer method body type
      const s = yield* Ref.get(ctx.subst);
      const envN = applyEnv(s, env);
      const bodyT = yield* inferExpr(envN, method.expr);

      // Unify with expected type
      yield* unify(
        applyType(yield* Ref.get(ctx.subst), bodyT),
        applyType(yield* Ref.get(ctx.subst), instantiatedType),
        originOf(expr, `instance-method:${method.name}`),
      );
    }

    // Record instance dictionary-parameter metadata and discharge any method-body
    // constraints satisfied by the instance's own context parameters.
    const sAfterMethods = yield* Ref.get(ctx.subst);
    const resolvedInstArgs = typeArgs.map((a) => applyType(sAfterMethods, a));
    const resolvedInstConstraints: Constraint[] = constraints.map((c) => ({
      className: c.className,
      args: c.args.map((a) => applyType(sAfterMethods, a)),
    }));
    const instTvars = orderedTypeArgVars(resolvedInstArgs);
    yield* Ref.update(ctx.bindingConstraints, (m) => {
      const next = new Map(m);
      next.set(expr.id, {
        ownerNodeId: expr.id,
        name: expr.className,
        tvars: instTvars,
        constraints: resolvedInstConstraints,
        instanceArgs: resolvedInstArgs,
      });
      return next;
    });
    if (resolvedInstConstraints.length > 0) {
      const ambientParams: AmbientConstraintParam[] = resolvedInstConstraints.map((c, paramIndex) => ({
        ownerNodeId: expr.id,
        paramIndex,
        constraint: c,
      }));
      const pendingAll = yield* Ref.get(ctx.pendingConstraints);
      const retained = pendingAll.slice(0, pendingStart);
      const methodPending = pendingAll.slice(pendingStart);
      const remaining = [];
      let dischargedAny = false;
      for (const pc of methodPending) {
        if (pc.constraint.className !== "$Numeric") {
          const resolvedPc: Constraint = {
            className: pc.constraint.className,
            args: pc.constraint.args.map((a) => applyType(sAfterMethods, a)),
          };
          const hit = findAmbientEvidence(resolvedPc, ambientParams, classReg);
          if (hit) {
            yield* ctx.recordSiteEvidence(pc.origin.nodeId, pc.constraintIndex ?? 0, hit);
            dischargedAny = true;
            continue;
          }
        }
        remaining.push(pc);
      }
      if (dischargedAny) {
        yield* Ref.set(ctx.pendingConstraints, [...retained, ...remaining]);
      }
    }

    // Register instance
    const instanceInfo: InstanceInfo = {
      id: expr.id,
      span: { sourceId: expr.span.sourceId ?? ctx.sourceId, startOffset: expr.span.start, endOffset: expr.span.end },
      fromRepl: ctx.replInstances !== undefined,
      className: expr.className,
      args: typeArgs,
      constraints,
      methods: new Map(expr.methods.map((m) => [m.name, m.expr])),
    };

    yield* Ref.update(ctx.instanceRegistry, (m) => {
      const next = new Map(m);
      const existing = next.get(expr.className) ?? [];
      const kept = replacing ? existing.filter(i => i !== replacing) : existing;
      next.set(expr.className, [...kept, instanceInfo]);
      return next;
    });

    return tNil;
  });

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

export const inferDefService = (
  expr: CoreExpr & { _tag: "DefService" },
): Effect.Effect<DeclarationInferResult, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const bindings = new Map<string, Scheme>();
    const declaredMethods = new Map<string, Type>();
    for (const method of expr.methods) {
      const methodType = yield* typeExprToType(
        method.typeExpr,
        new Map<string, Type>(),
        new Map<string, Row>(),
      );
      declaredMethods.set(method.name, methodType);
      bindings.set(`${expr.name}.${method.name}`, mkScheme([], [], methodType));
    }
    yield* Ref.update(ctx.serviceRegistry, (m) => new Map(m).set(expr.name, declaredMethods));
    return { type: tNil, bindings };
  });
