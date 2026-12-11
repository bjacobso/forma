/**
 * Types for checking mechanics programs before they are generated as Effect
 * TypeScript.
 *
 * The checker works over the portable mechanics IR, so its types mirror what
 * the IR can express: schema data, tagged errors, services, and the Effect,
 * Option, Result, Ref, Fiber, and Layer shapes used by operation bodies.
 * Assignability follows TypeScript where TypeScript is sound (width subtyping
 * for structs, covariant success values, error and requirement set inclusion)
 * and is stricter where Forma knows more: `Int` can be assigned to `Float`
 * rather than the same type, and brands are nominal.
 *
 * @module
 */
import type { JsonValue } from "../artifact/artifact.js";
import {
  decideDataRelation,
  literalBasePrimitive,
  type DataLiteral,
  type DataNode,
} from "../type/data-relation.js";

export type PrimitiveName =
  | "String"
  | "Int"
  | "Float"
  | "Bool"
  | "Unit"
  | "Null"
  | "Json"
  | "Bytes"
  | "DateTime"
  | "Duration"
  | "Schedule";

export interface MField {
  readonly name: string;
  readonly type: MType;
  readonly optional: boolean;
}

/** Errors and requirements carry the span where they first entered a type. */
export type Provenance = ReadonlyMap<string, JsonValue | undefined>;

/**
 * Literal-checkable refinements carried by a primitive that was written with
 * `:min`, `:max`, `:min-length`, `:max-length`, or `:pattern`. They only affect
 * the compile-time check of literals; assignability ignores them.
 */
export interface Refinement {
  readonly min?: number;
  readonly max?: number;
  readonly gt?: number;
  readonly lt?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly finite?: boolean;
  readonly unique?: boolean;
}

export type MType =
  | { readonly kind: "prim"; readonly name: PrimitiveName; readonly refine?: Refinement }
  | { readonly kind: "never" }
  | { readonly kind: "unknown" }
  | { readonly kind: "literal"; readonly numericKind?: "int" | "float"; readonly value: string | number | boolean }
  | { readonly kind: "named"; readonly name: string; readonly args?: readonly MType[] }
  | { readonly kind: "brand"; readonly name: string; readonly base: MType }
  | { readonly kind: "struct"; readonly fields: readonly MField[] }
  | { readonly kind: "array"; readonly item: MType }
  | { readonly kind: "map"; readonly value: MType; readonly key?: MType }
  | { readonly kind: "tuple"; readonly items: readonly MType[] }
  | { readonly kind: "union"; readonly members: readonly MType[] }
  | { readonly kind: "intersect"; readonly members: readonly MType[] }
  | { readonly kind: "option"; readonly item: MType }
  | { readonly kind: "result"; readonly success: MType; readonly failure: MType }
  | { readonly kind: "error"; readonly name: string }
  | { readonly kind: "class"; readonly name: string }
  | {
      readonly kind: "effect";
      readonly success: MType;
      readonly errors: Provenance;
      readonly requirements: Provenance;
    }
  | { readonly kind: "function"; readonly params: readonly MType[]; readonly result: MType }
  | { readonly kind: "ref"; readonly item: MType }
  | { readonly kind: "fiber"; readonly success: MType; readonly errors: Provenance }
  | {
      readonly kind: "stream";
      readonly item: MType;
      readonly errors: Provenance;
      readonly requirements: Provenance;
    }
  | { readonly kind: "layer"; readonly layer: LayerType }
  | {
      readonly kind: "match";
      readonly param: string;
      readonly arms: readonly { readonly pattern: string | number | boolean; readonly wildcard?: boolean; readonly type: MType }[];
    }
  | { readonly kind: "var"; readonly id: number; readonly numeric?: boolean };

export interface LayerType {
  readonly provides: readonly string[];
  readonly errors: Provenance;
  /** Service-level requirements (TypeScript `RIn`), not method capabilities. */
  readonly requirements: Provenance;
}

export const prim = (name: PrimitiveName): MType => ({ kind: "prim", name });
export const tString = prim("String");
export const tInt = prim("Int");
export const tFloat = prim("Float");
/** Internal compatibility name for the numeric operand type. */
export const tNumber = tFloat;
export const tBool = prim("Bool");
export const tUnit = prim("Unit");
export const tNever: MType = { kind: "never" };
export const tUnknown: MType = { kind: "unknown" };
export const emptySet: Provenance = new Map();

/**
 * Error-set and requirement-set variables (RFC 0023) live in a `Provenance`
 * under a `$`-prefixed key, which no declared error or service can spell, so
 * unions, spans and inclusion treat a variable as an opaque member.
 */
export const isSetVariable = (key: string): boolean => key.startsWith("$");
export const setVariableName = (key: string): string => key.slice(1);
export const setVariableKey = (name: string): string => `$${name}`;
export const hasSetVariable = (set: Provenance): boolean => [...set.keys()].some(isSetVariable);
const showSetKeys = (set: Provenance): string => [...set.keys()].map((key) => (isSetVariable(key) ? setVariableName(key) : key)).join(" ");

function withSetVariables(set: Provenance, variables: JsonValue | undefined): Provenance {
  const items = arrayItems(variables).flatMap((item) => (isRecord(item) && item["kind"] === "Var" && typeof item["name"] === "string" ? [item["name"]] : []));
  if (items.length === 0) return set;
  const merged = new Map(set);
  for (const name of items) if (!merged.has(setVariableKey(name))) merged.set(setVariableKey(name), undefined);
  return merged;
}

function refinementFromMetadata(metadata: JsonValue | undefined): Refinement | undefined {
  if (!isRecord(metadata)) return undefined;
  const refine: { -readonly [K in keyof Refinement]: Refinement[K] } = {};
  if (typeof metadata["min"] === "number") refine.min = metadata["min"];
  if (typeof metadata["max"] === "number") refine.max = metadata["max"];
  if (typeof metadata["gt"] === "number") refine.gt = metadata["gt"];
  if (typeof metadata["lt"] === "number") refine.lt = metadata["lt"];
  if (typeof metadata["min-length"] === "number") refine.minLength = metadata["min-length"];
  if (typeof metadata["max-length"] === "number") refine.maxLength = metadata["max-length"];
  if (typeof metadata["pattern"] === "string") refine.pattern = metadata["pattern"];
  if (metadata["finite"] === true) refine.finite = true;
  if (metadata["unique"] === true) refine.unique = true;
  return Object.keys(refine).length > 0 ? refine : undefined;
}

function withRefinement(type: MType, refine: Refinement): MType {
  if (type.kind === "prim") return { ...type, refine: { ...type.refine, ...refine } };
  if (type.kind === "brand") return { ...type, base: withRefinement(type.base, refine) };
  return type;
}

export const effectOf = (
  success: MType,
  errors: Provenance = emptySet,
  requirements: Provenance = emptySet,
): MType & { readonly kind: "effect" } => ({ kind: "effect", success, errors, requirements });

export function unionSets(...sets: readonly Provenance[]): Provenance {
  const merged = new Map<string, JsonValue | undefined>();
  for (const set of sets) {
    for (const [name, span] of set) {
      if (!merged.has(name)) merged.set(name, span);
    }
  }
  return merged;
}

export function setOf(names: readonly string[], span?: JsonValue): Provenance {
  return new Map(names.map((name) => [name, span]));
}

/** Schema, error, and service declarations visible to type operations. */
export interface TypeEnvironment {
  readonly schemas: ReadonlyMap<string, MType>;
  readonly errors: ReadonlySet<string>;
  /** `__class` names: nominal types whose fields live in `classFields`. */
  readonly classes: ReadonlyMap<string, readonly MField[]>;
  /** Generalized variables in function signatures, allocated per checker instance. */
  readonly variables?: Map<string, number>;
}

/** Converts an IR type or schema node into a checker type. */
export function typeFromJson(json: JsonValue | undefined, env: TypeEnvironment): MType {
  if (!isRecord(json)) return tUnknown;
  switch (json["kind"]) {
    case "Numeric": {
      const type = typeFromJson(json["type"], env);
      return type.kind === "var" ? {...type, numeric:true} : tInt;
    }
    case "Primitive":
      return primitiveType(json["name"]);
    case "Ref": {
      const name = typeof json["name"] === "string" ? json["name"] : "";
      const refArgs = arrayItems(json["args"]).map((a) => typeFromJson(a, env));
      if (env.errors.has(name)) return { kind: "error", name };
      if (env.classes.has(name)) return { kind: "class", name };
      if (env.schemas.has(name)) return refArgs.length > 0 ? { kind: "named", name, args: refArgs } : { kind: "named", name };
      if (/^[a-z]/.test(name) && !name.includes("__forma_") && env.variables) {
        if (!env.variables.has(name)) env.variables.set(name, -(env.variables.size + 1));
        return {kind:"var",id:env.variables.get(name)!};
      }
      if (name === "Duration") return prim("Duration");
      return refArgs.length > 0 ? { kind: "named", name, args: refArgs } : { kind: "named", name };
    }
    case "Var": {
      const name = typeof json["name"] === "string" ? json["name"] : "";
      if (env.variables) {
        if (!env.variables.has(name)) env.variables.set(name, -(env.variables.size + 1));
        return { kind: "var", id: env.variables.get(name)! };
      }
      return tUnknown;
    }
    case "Brand":
      return {
        kind: "brand",
        name: typeof json["name"] === "string" ? json["name"] : "Brand",
        base: typeFromJson(json["schema"], env),
      };
    case "Struct":
      return {
        kind: "struct",
        fields: arrayItems(json["fields"]).flatMap((field) => {
          if (!isRecord(field) || typeof field["name"] !== "string") return [];
          const schema = field["schema"];
          const optional = isRecord(schema) && schema["kind"] === "Optional";
          return [
            {
              name: field["name"],
              optional,
              type: typeFromJson(optional && isRecord(schema) ? schema["item"] : schema, env),
            },
          ];
        }),
      };
    case "Array":
      return { kind: "array", item: typeFromJson(json["item"], env) };
    case "Optional":
      return union([typeFromJson(json["item"], env), tUnit]);
    case "Option":
      return { kind: "option", item: typeFromJson(json["item"], env) };
    case "Map":
      return { kind: "map", value: typeFromJson(json["value"], env), ...(json["key"] ? {key: typeFromJson(json["key"], env)} : {}) };
    case "Literal": {
      const values = arrayItems(json["values"]).filter(
        (value): value is string | number | boolean =>
          typeof value === "string" || typeof value === "number" || typeof value === "boolean",
      );
      return union(values.map((value) => ({ kind: "literal", value })));
    }
    case "Tuple":
      return { kind: "tuple", items: arrayItems(json["items"]).map((item) => typeFromJson(item, env)) };
    case "Union":
      return union(arrayItems(json["variants"]).map((variant) => typeFromJson(variant, env)));
    case "Intersect":
      return intersect(arrayItems(json["members"]).map((member) => typeFromJson(member, env)));
    case "TaggedUnion": {
      const discriminator =
        typeof json["discriminator"] === "string" ? json["discriminator"] : "tag";
      return union(
        arrayItems(json["variants"]).flatMap((variant) => {
          if (!isRecord(variant) || typeof variant["tag"] !== "string") return [];
          const base = resolve(typeFromJson(variant["schema"], env), env);
          const fields = base.kind === "struct" ? base.fields : [];
          return [
            {
              kind: "struct" as const,
              fields: [
                { name: discriminator, optional: false, type: { kind: "literal" as const, value: variant["tag"] } },
                ...fields.filter((field) => field.name !== discriminator),
              ],
            },
          ];
        }),
      );
    }
    case "Annotated": {
      const inner = typeFromJson(json["schema"], env);
      const refine = refinementFromMetadata(json["metadata"]);
      return refine ? withRefinement(inner, refine) : inner;
    }
    case "Effect":
      return effectOf(
        typeFromJson(json["success"], env),
        withSetVariables(setOf(stringItems(json["errors"])), json["errorVariables"]),
        withSetVariables(setOf(stringItems(json["requirements"])), json["requirementVariables"]),
      );
    case "Result":
      return {
        kind: "result",
        success: typeFromJson(json["success"], env),
        failure: typeFromJson(json["failure"], env),
      };
    case "RefCell":
      return { kind: "ref", item: typeFromJson(json["item"], env) };
    case "Stream":
      return {
        kind: "stream",
        item: typeFromJson(json["item"], env),
        errors: withSetVariables(setOf(stringItems(json["errors"])), json["errorVariables"]),
        requirements: withSetVariables(setOf(stringItems(json["requirements"])), json["requirementVariables"]),
      };
    case "Fiber":
      return {
        kind: "fiber",
        success: typeFromJson(json["success"], env),
        errors: setOf(stringItems(json["errors"])),
      };
    case "Function":
      return {
        kind: "function",
        params: arrayItems(json["params"]).map((param) => typeFromJson(param, env)),
        result: typeFromJson(json["result"], env),
      };
    case "Match":
      return {
        kind: "match",
        param: typeof json["param"] === "string" ? json["param"] : "",
        arms: arrayItems(json["arms"]).flatMap((arm) => {
          if (!isRecord(arm)) return [];
          const rawPat = arm["pattern"];
          const pattern = typeof rawPat === "string" || typeof rawPat === "number" || typeof rawPat === "boolean" ? rawPat : "_";
          const wildcard = arm["wildcard"] === true;
          return [{ pattern, ...(wildcard ? { wildcard: true } : {}), type: typeFromJson(arm["type"], env) }];
        }),
      };
    default:
      return tUnknown;
  }
}

function primitiveType(name: JsonValue | undefined): MType {
  switch (name) {
    case "String":
    case "Int":
    case "Bool":
    case "Unit":
    case "Null":
    case "Json":
    case "Bytes":
    case "DateTime":
      return prim(name);
    case "Float": return tFloat;
    default:
      return tUnknown;
  }
}

/** Expands schema names to their definitions; brands stay nominal. */
export function resolve(type: MType, env: TypeEnvironment, seen = new Set<string>()): MType {
  if (type.kind === "intersect") {
    const resolvedMembers = type.members.map((m) => resolve(m, env, new Set(seen)));
    if (resolvedMembers.length > 0 && resolvedMembers.every((m): m is MType & { readonly kind: "struct" } => m.kind === "struct")) {
      const fields = new Map<string, MField>();
      for (const member of resolvedMembers) {
        for (const field of member.fields) {
          const prev = fields.get(field.name);
          fields.set(field.name, prev ? { ...field, optional: prev.optional && field.optional } : field);
        }
      }
      return { kind: "struct", fields: [...fields.values()] };
    }
    return type;
  }
  if (type.kind !== "named") return type;
  if (seen.has(type.name)) return tUnknown;
  const definition = env.schemas.get(type.name);
  if (!definition) return tUnknown;
  seen.add(type.name);
  return resolve(definition, env, seen);
}

export function intersect(members: readonly MType[]): MType {
  const flat: MType[] = [];
  const seen = new Set<string>();
  for (const member of members) {
    for (const item of member.kind === "intersect" ? member.members : [member]) {
      if (item.kind === "unknown") continue;
      if (item.kind === "never") return tNever;
      const key = typeKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      flat.push(item);
    }
  }
  if (flat.length === 0) return tUnknown;
  if (flat.length === 1) return flat[0]!;
  return { kind: "intersect", members: flat };
}

export function union(members: readonly MType[]): MType {
  const flat: MType[] = [];
  const seen = new Set<string>();
  for (const member of members) {
    for (const item of member.kind === "union" ? member.members : [member]) {
      if (item.kind === "never") continue;
      if (item.kind === "unknown") return tUnknown;
      const key = typeKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      flat.push(item);
    }
  }
  if (flat.length === 0) return tNever;
  if (flat.length === 1) return flat[0]!;
  return { kind: "union", members: flat };
}

/**
 * Least upper bound used to join branch results. Literal types are kept, so
 * branches producing `"pro"` and `"enterprise"` still fit an enum.
 */
export function join(left: MType, right: MType, env: TypeEnvironment): MType {
  if (isAssignable(left, right, env)) return right;
  if (isAssignable(right, left, env)) return left;
  return union([left, right]);
}

function toMechanicsLiteral(type: MType & { readonly kind: "literal" }): DataLiteral {
  if (typeof type.value === "string") return { kind: "string", value: type.value };
  if (typeof type.value === "boolean") return { kind: "boolean", value: type.value };
  return type.numericKind === "float" || !Number.isInteger(type.value)
    ? { kind: "float", value: type.value }
    : { kind: "int", value: type.value };
}

function toMechanicsDataNode(type: MType): DataNode<MType> {
  switch (type.kind) {
    case "unknown":
      return { kind: "unknown", raw: type };
    case "never":
      return { kind: "never", raw: type };
    case "prim":
      return { kind: "prim", name: type.name, raw: type };
    case "literal":
      return { kind: "literal", literal: toMechanicsLiteral(type), raw: type };
    case "brand":
      return { kind: "brand", name: type.name, base: type.base, raw: type };
    case "option":
      return { kind: "option", item: type.item, raw: type };
    default:
      return { kind: "other", raw: type };
  }
}

/** Widens a literal produced by inference to its primitive (`"a"` → String). */
export function widenLiteral(type: MType): MType {
  if (type.kind !== "literal") return type;
  const base = literalBasePrimitive(toMechanicsLiteral(type));
  return base === "Keyword" ? tString : prim(base);
}

/**
 * Widens literal types everywhere inside a type, the way TypeScript widens
 * values it infers without a contextual type (`{ role: "admin" }` has
 * `role: string`).
 */
export function widenDeep(type: MType): MType {
  switch (type.kind) {
    case "literal":
      return widenLiteral(type);
    case "struct":
      return { kind: "struct", fields: type.fields.map((field) => ({ ...field, type: widenDeep(field.type) })) };
    case "array":
      return { kind: "array", item: widenDeep(type.item) };
    case "option":
      return { kind: "option", item: widenDeep(type.item) };
    case "map":
      return { ...type, value: widenDeep(type.value) };
    case "tuple":
      return { kind: "tuple", items: type.items.map(widenDeep) };
    case "union":
      return union(type.members.map(widenDeep));
    case "intersect":
      return intersect(type.members.map(widenDeep));
    default:
      return type;
  }
}

/** Whether a type mentions literal types, so values of it need a contextual type in TypeScript. */
export function containsLiterals(type: MType, env: TypeEnvironment, seen = new Set<string>()): boolean {
  switch (type.kind) {
    case "literal":
      return true;
    case "named":
      if (seen.has(type.name)) return false;
      seen.add(type.name);
      return containsLiterals(resolve(type, env), env, seen);
    case "struct":
      return type.fields.some((field) => containsLiterals(field.type, env, seen));
    case "array":
    case "option":
      return containsLiterals(type.item, env, seen);
    case "map":
      return containsLiterals(type.value, env, seen);
    case "tuple":
      return type.items.some((item) => containsLiterals(item, env, seen));
    case "union":
    case "intersect":
      return type.members.some((member) => containsLiterals(member, env, seen));
    case "match":
      return type.arms.some((arm) => containsLiterals(arm.type, env, seen));
    default:
      return false;
  }
}

export type Substitution = Map<number, MType>;

export function applySubstitution(type: MType, subst: Substitution): MType {
  switch (type.kind) {
    case "var": {
      const bound = subst.get(type.id);
      return bound ? applySubstitution(bound, subst) : type;
    }
    case "array":
      return { kind: "array", item: applySubstitution(type.item, subst) };
    case "map":
      return { ...type, value: applySubstitution(type.value, subst), ...(type.key ? {key: applySubstitution(type.key, subst)} : {}) };
    case "option":
      return { kind: "option", item: applySubstitution(type.item, subst) };
    case "ref":
      return { kind: "ref", item: applySubstitution(type.item, subst) };
    case "tuple":
      return { kind: "tuple", items: type.items.map((item) => applySubstitution(item, subst)) };
    case "union":
      return union(type.members.map((member) => applySubstitution(member, subst)));
    case "intersect":
      return intersect(type.members.map((member) => applySubstitution(member, subst)));
    case "result":
      return {
        kind: "result",
        success: applySubstitution(type.success, subst),
        failure: applySubstitution(type.failure, subst),
      };
    case "function":
      return {
        kind: "function",
        params: type.params.map((param) => applySubstitution(param, subst)),
        result: applySubstitution(type.result, subst),
      };
    case "effect":
      return { ...type, success: applySubstitution(type.success, subst) };
    case "fiber":
      return { ...type, success: applySubstitution(type.success, subst) };
    case "stream":
      return { ...type, item: applySubstitution(type.item, subst) };
    case "struct":
      return {
        kind: "struct",
        fields: type.fields.map((field) => ({ ...field, type: applySubstitution(field.type, subst) })),
      };
    case "match":
      return {
        kind: "match",
        param: type.param,
        arms: type.arms.map((arm) => ({ ...arm, type: applySubstitution(arm.type, subst) })),
      };
    default:
      return type;
  }
}

/**
 * `source` can be used where `target` is expected. Unbound inference
 * variables in either side are bound in `subst` on first use.
 */
export function isAssignable(
  source: MType,
  target: MType,
  env: TypeEnvironment,
  subst?: Substitution,
): boolean {
  const s = subst ? applySubstitution(source, subst) : source;
  const t = subst ? applySubstitution(target, subst) : target;
  if (s.kind === "var" && t.kind === "var" && s.id === t.id) return true;
  if (s.kind === "var" && t.kind === "var" && subst) {
    if (s.numeric) subst.set(t.id, s);
    else subst.set(s.id, t);
    return true;
  }
  const numeric = (type: MType): boolean => type.kind === "var" ? Boolean(type.numeric) : type.kind === "prim" ? ["Int", "Float"].includes(type.name) : type.kind === "literal" && typeof type.value === "number";
  if (s.kind === "var" && s.numeric && t.kind !== "var" && !numeric(t)) return false;
  if (t.kind === "var" && t.numeric && s.kind !== "var" && !numeric(s)) return false;
  if (s.kind === "var" && s.numeric && t.kind === "prim" && t.name === "Float") return true;
  if (t.kind === "var" && t.numeric && s.kind === "prim" && s.name === "Int" && !subst) return true;
  if (s.kind === "var" && subst) {
    if (t.kind === "var" && t.id === s.id) return true;
    subst.set(s.id, widenDeep(t));
    return true;
  }
  if (t.kind === "var" && subst) {
    subst.set(t.id, widenDeep(s));
    return true;
  }
  // `Unknown` only arises after a reported error, so it is compatible with
  // everything to keep one mistake from cascading into many diagnostics.
  if (t.kind === "unknown" || s.kind === "never" || s.kind === "unknown") return true;
  if (s.kind === "named" && t.kind === "named" && s.name === t.name) return true;
  if (s.kind === "named") return isAssignable(resolve(s, env), t, env, subst);
  if (t.kind === "named") return isAssignable(s, resolve(t, env), env, subst);
  if (s.kind === "union") return s.members.every((member) => isAssignable(member, t, env, subst));
  if (t.kind === "union") {
    // Prefer an exact member so inference variables bind predictably.
    return t.members.some((member) => isAssignable(s, member, env, subst));
  }
  if (s.kind === "match" && t.kind === "match" && s.param === t.param) {
    return t.arms.every((tArm) => {
      const sArm = s.arms.find((arm) => arm.wildcard || arm.pattern === tArm.pattern);
      return sArm !== undefined && isAssignable(sArm.type, tArm.type, env, subst);
    });
  }
  if (s.kind === "match") return s.arms.every((arm) => isAssignable(arm.type, t, env, subst));
  if (t.kind === "match") return t.arms.every((arm) => isAssignable(s, arm.type, env, subst));
  if (t.kind === "intersect") {
    return t.members.every((member) => isAssignable(s, member, env, subst));
  }
  if (s.kind === "intersect") {
    if (s.members.some((member) => isAssignable(member, t, env, subst))) return true;
    const resolvedS = resolve(s, env);
    if (resolvedS.kind === "struct") return isAssignable(resolvedS, t, env, subst);
    return false;
  }

  const dataDecision = decideDataRelation(toMechanicsDataNode(s), toMechanicsDataNode(t));
  if (dataDecision.verdict === "accept") return true;
  if (dataDecision.verdict === "reject") return false;
  if (dataDecision.verdict === "check") return isAssignable(dataDecision.actual, dataDecision.expected, env, subst);

  switch (t.kind) {
    case "struct": {
      if (s.kind !== "struct") return false;
      return t.fields.every((field) => {
        const found = s.fields.find((candidate) => candidate.name === field.name);
        if (!found) return field.optional;
        if (found.optional && !field.optional) return false;
        return isAssignable(found.type, field.type, env, subst);
      });
    }
    case "array":
      if (s.kind === "array") return isAssignable(s.item, t.item, env, subst);
      if (s.kind === "tuple") return s.items.every((item) => isAssignable(item, t.item, env, subst));
      return false;
    case "map":
      return s.kind === "map" && isAssignable(s.value, t.value, env, subst) && (!t.key || isAssignable(s.key ?? tString, t.key, env, subst));
    case "tuple":
      return (
        s.kind === "tuple" &&
        s.items.length === t.items.length &&
        s.items.every((item, index) => isAssignable(item, t.items[index]!, env, subst))
      );
    case "result":
      return (
        s.kind === "result" &&
        isAssignable(s.success, t.success, env, subst) &&
        isAssignable(s.failure, t.failure, env, subst)
      );
    case "error":
      return s.kind === "error" && s.name === t.name;
    case "class":
      return s.kind === "class" && s.name === t.name;
    case "effect":
      return (
        s.kind === "effect" &&
        isAssignable(s.success, t.success, env, subst) &&
        setIncluded(s.errors, t.errors) &&
        setIncluded(s.requirements, t.requirements, true)
      );
    case "stream":
      return (
        s.kind === "stream" &&
        isAssignable(s.item, t.item, env, subst) &&
        setIncluded(s.errors, t.errors) &&
        setIncluded(s.requirements, t.requirements, true)
      );
    case "fiber":
      return (
        s.kind === "fiber" &&
        isAssignable(s.success, t.success, env, subst) &&
        [...s.errors.keys()].every((error) => t.errors.has(error))
      );
    case "ref":
      return (
        s.kind === "ref" &&
        isAssignable(s.item, t.item, env, subst) &&
        isAssignable(t.item, s.item, env, subst)
      );
    case "function":
      return (
        s.kind === "function" &&
        s.params.length === t.params.length &&
        s.params.every((param, index) => isAssignable(t.params[index]!, param, env, subst)) &&
        isAssignable(s.result, t.result, env, subst)
      );
    case "layer":
      return false;
    default:
      return false;
  }
}

/**
 * `source` fits `target` when every entry is listed, or when the target has a
 * set variable, which a call solves as the union of what flows into it.
 */
function setIncluded(source: Provenance, target: Provenance, requirements = false): boolean {
  if (hasSetVariable(target)) return true;
  return [...source.keys()].every((key) => (requirements ? coversRequirement(target, key) : target.has(key)));
}

/**
 * A requirement set covers a capability `Service.method` when it lists that
 * capability or the whole `Service`.
 */
function coversRequirement(declared: Provenance, requirement: string): boolean {
  if (declared.has(requirement)) return true;
  const service = requirement.split(".")[0]!;
  return service !== requirement && declared.has(service);
}

export function requirementService(requirement: string): string {
  return requirement.split(".")[0]!;
}

/** Stable identity used for deduplication. */
function typeKey(type: MType): string {
  return showType(type);
}

/** Renders a type in Forma's own syntax for diagnostics. */
export function showType(type: MType): string {
  switch (type.kind) {
    case "prim":
      return type.name;
    case "never":
      return "Never";
    case "unknown":
      return "Unknown";
    case "literal":
      return JSON.stringify(type.value);
    case "named":
    case "error":
    case "class":
      return type.name;
    case "brand":
      return type.name;
    case "struct":
      return `{${type.fields.map((field) => `:${field.name}${field.optional ? "?" : ""} ${showType(field.type)}`).join(" ")}}`;
    case "array":
      return `(Array ${showType(type.item)})`;
    case "map":
      return `(Map ${showType(type.value)})`;
    case "tuple":
      return `(Tuple ${type.items.map(showType).join(" ")})`;
    case "union":
      return type.members.every((member) => member.kind === "literal")
        ? `(Enum ${type.members.map(showType).join(" ")})`
        : `(Union ${type.members.map(showType).join(" ")})`;
    case "intersect":
      return `(& ${type.members.map(showType).join(" ")})`;
    case "option":
      return `(Option ${showType(type.item)})`;
    case "result":
      return `(Result ${showType(type.success)} ${showType(type.failure)})`;
    case "effect":
      return `(Effect ${showType(type.success)} [${showSetKeys(type.errors)}] [${showSetKeys(type.requirements)}])`;
    case "function":
      return `(-> ${[...type.params, type.result].map(showType).join(" ")})`;
    case "ref":
      return `(Ref ${showType(type.item)})`;
    case "fiber":
      return `(Fiber ${showType(type.success)} [${[...type.errors.keys()].join(" ")}])`;
    case "stream":
      return `(Stream ${showType(type.item)} [${showSetKeys(type.errors)}] [${showSetKeys(type.requirements)}])`;
    case "layer":
      return `(Layer [${type.layer.provides.join(" ")}] [${[...type.layer.errors.keys()].join(" ")}] [${[...type.layer.requirements.keys()].join(" ")}])`;
    case "match":
      return `(match ${type.param} ${type.arms.map((arm) => `${arm.wildcard ? "_" : JSON.stringify(arm.pattern)} ${showType(arm.type)}`).join(" ")})`;
    case "var":
      return type.numeric ? "a numeric value" : "a generic value";
  }
}

export function isRecord(value: unknown): value is Readonly<Record<string, JsonValue>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function arrayItems(value: JsonValue | undefined): readonly JsonValue[] {
  return Array.isArray(value) ? value : [];
}

export function stringItems(value: JsonValue | undefined): readonly string[] {
  return arrayItems(value).filter((item): item is string => typeof item === "string");
}
