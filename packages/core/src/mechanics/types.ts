/**
 * Solver-free Mechanics type data view (`MType`) for IR projection, Effect
 * TypeScript / Schema code generation, REPL inspection, and HTTP validation.
 *
 * Browser-safe: zero `node:*` imports.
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
import {
  isSetVariableKey,
  setVariableKey,
  setVariableName,
} from "../type/effect-sets.js";

export { isSetVariableKey as isSetVariable, setVariableKey, setVariableName };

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

/** Refinements carried by a primitive projected from HM. */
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
  | { readonly kind: "effect"; readonly success: MType; readonly errors: Provenance; readonly requirements: Provenance }
  | { readonly kind: "function"; readonly params: readonly MType[]; readonly result: MType }
  | { readonly kind: "ref"; readonly item: MType }
  | { readonly kind: "fiber"; readonly success: MType; readonly errors: Provenance }
  | { readonly kind: "stream"; readonly item: MType; readonly errors: Provenance; readonly requirements: Provenance }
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

/** Schema, error, and class declarations visible to type operations. */
export interface TypeEnvironment {
  readonly schemas: ReadonlyMap<string, MType>;
  readonly errors: ReadonlySet<string>;
  /** `__class` names: nominal types whose fields live in `classes`. */
  readonly classes: ReadonlyMap<string, readonly MField[]>;
  /** Generalized variables in function signatures, allocated per projector instance. */
  readonly variables?: Map<string, number>;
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

const showSetKeys = (set: Provenance): string =>
  [...set.keys()].map((key) => (isSetVariableKey(key) ? setVariableName(key) : key)).join(" ");

function withSetVariables(set: Provenance, variables: JsonValue | undefined): Provenance {
  const items = arrayItems(variables).flatMap((item) =>
    isRecord(item) && item["kind"] === "Var" && typeof item["name"] === "string" ? [item["name"]] : [],
  );
  if (items.length === 0) return set;
  const merged = new Map(set);
  for (const name of items) if (!merged.has(setVariableKey(name))) merged.set(setVariableKey(name), undefined);
  return merged;
}

export const effectOf = (
  success: MType,
  errors: Provenance = emptySet,
  requirements: Provenance = emptySet,
): MType & { readonly kind: "effect" } => ({ kind: "effect", success, errors, requirements });

export function unionSets(...sets: readonly Provenance[]): Provenance {
  const merged = new Map<string, JsonValue | undefined>();
  for (const set of sets) {
    for (const [name, span] of set) if (!merged.has(name)) merged.set(name, span);
  }
  return merged;
}

export function setOf(names: readonly string[], span?: JsonValue): Provenance {
  return new Map(names.map((name) => [name, span]));
}

function flattenUnion(members: readonly MType[]): MType {
  const flat: MType[] = [];
  const seen = new Set<string>();
  for (const member of members) {
    for (const item of member.kind === "union" ? member.members : [member]) {
      if (item.kind === "never") continue;
      if (item.kind === "unknown") return tUnknown;
      const key = showType(item);
      if (!seen.has(key)) {
        seen.add(key);
        flat.push(item);
      }
    }
  }
  if (flat.length === 0) return tNever;
  return flat.length === 1 ? flat[0]! : { kind: "union", members: flat };
}

/** Converts an IR type or schema node into a mechanics `MType`. */
export function typeFromJson(json: JsonValue | undefined, env: TypeEnvironment): MType {
  if (!isRecord(json)) return tUnknown;
  switch (json["kind"]) {
    case "Numeric": {
      const type = typeFromJson(json["type"], env);
      return type.kind === "var" ? { ...type, numeric: true } : tInt;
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
        return { kind: "var", id: env.variables.get(name)! };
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
          return [{
            name: field["name"],
            optional,
            type: typeFromJson(optional && isRecord(schema) ? schema["item"] : schema, env),
          }];
        }),
      };
    case "Array":
      return { kind: "array", item: typeFromJson(json["item"], env) };
    case "Optional":
      return flattenUnion([typeFromJson(json["item"], env), tUnit]);
    case "Option":
      return { kind: "option", item: typeFromJson(json["item"], env) };
    case "Map":
      return { kind: "map", value: typeFromJson(json["value"], env), ...(json["key"] ? { key: typeFromJson(json["key"], env) } : {}) };
    case "Literal": {
      const values = arrayItems(json["values"]).filter(
        (value): value is string | number | boolean =>
          typeof value === "string" || typeof value === "number" || typeof value === "boolean",
      );
      return flattenUnion(values.map((value) => ({ kind: "literal", value })));
    }
    case "Tuple":
      return { kind: "tuple", items: arrayItems(json["items"]).map((item) => typeFromJson(item, env)) };
    case "Union":
      return flattenUnion(arrayItems(json["variants"]).map((variant) => typeFromJson(variant, env)));
    case "Intersect": {
      const flat = arrayItems(json["members"])
        .map((member) => typeFromJson(member, env))
        .flatMap((member) => (member.kind === "intersect" ? member.members : [member]))
        .filter((member) => member.kind !== "unknown");
      if (flat.some((member) => member.kind === "never")) return tNever;
      if (flat.length === 0) return tUnknown;
      return flat.length === 1 ? flat[0]! : { kind: "intersect", members: flat };
    }
    case "TaggedUnion": {
      const discriminator = typeof json["discriminator"] === "string" ? json["discriminator"] : "tag";
      return flattenUnion(
        arrayItems(json["variants"]).flatMap((variant) => {
          if (!isRecord(variant) || typeof variant["tag"] !== "string") return [];
          const base = resolve(typeFromJson(variant["schema"], env), env);
          const fields = base.kind === "struct" ? base.fields : [];
          return [{
            kind: "struct" as const,
            fields: [
              { name: discriminator, optional: false, type: { kind: "literal" as const, value: variant["tag"] } },
              ...fields.filter((field) => field.name !== discriminator),
            ],
          }];
        }),
      );
    }
    case "Annotated":
      return typeFromJson(json["schema"], env);
    case "Effect":
      return effectOf(
        typeFromJson(json["success"], env),
        withSetVariables(setOf(stringItems(json["errors"])), json["errorVariables"]),
        withSetVariables(setOf(stringItems(json["requirements"])), json["requirementVariables"]),
      );
    case "Result":
      return { kind: "result", success: typeFromJson(json["success"], env), failure: typeFromJson(json["failure"], env) };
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
      return { kind: "fiber", success: typeFromJson(json["success"], env), errors: setOf(stringItems(json["errors"])) };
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
    case "Float":
      return tFloat;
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

function toMechanicsLiteral(type: MType & { readonly kind: "literal" }): DataLiteral {
  if (typeof type.value === "string") return { kind: "string", value: type.value };
  if (typeof type.value === "boolean") return { kind: "boolean", value: type.value };
  return type.numericKind === "float" || !Number.isInteger(type.value)
    ? { kind: "float", value: type.value }
    : { kind: "int", value: type.value };
}

function toMechanicsDataNode(type: MType): DataNode<MType> {
  switch (type.kind) {
    case "unknown": return { kind: "unknown", raw: type };
    case "never": return { kind: "never", raw: type };
    case "prim": return { kind: "prim", name: type.name, raw: type };
    case "literal": return { kind: "literal", literal: toMechanicsLiteral(type), raw: type };
    case "brand": return { kind: "brand", name: type.name, base: type.base, raw: type };
    case "option": return { kind: "option", item: type.item, raw: type };
    default: return { kind: "other", raw: type };
  }
}

/** Widens a literal produced by projection to its primitive (`"a"` -> `String`). */
export function widenLiteral(type: MType): MType {
  if (type.kind !== "literal") return type;
  const base = literalBasePrimitive(toMechanicsLiteral(type));
  return base === "Keyword" ? tString : prim(base);
}

/** Whether a type mentions literal types, so values of it need a contextual type in TypeScript. */
export function containsLiterals(type: MType, env: TypeEnvironment, seen = new Set<string>()): boolean {
  switch (type.kind) {
    case "literal": return true;
    case "named":
      if (seen.has(type.name)) return false;
      seen.add(type.name);
      return containsLiterals(resolve(type, env), env, seen);
    case "struct": return type.fields.some((field) => containsLiterals(field.type, env, seen));
    case "array":
    case "option": return containsLiterals(type.item, env, seen);
    case "map": return containsLiterals(type.value, env, seen);
    case "tuple": return type.items.some((item) => containsLiterals(item, env, seen));
    case "union":
    case "intersect": return type.members.some((member) => containsLiterals(member, env, seen));
    case "match": return type.arms.some((arm) => containsLiterals(arm.type, env, seen));
    default: return false;
  }
}

/** Structural assignability check for schema/data types (HTTP validation and codegen). */
export function isAssignable(s: MType, t: MType, env: TypeEnvironment): boolean {
  if (t.kind === "unknown" || s.kind === "never" || s.kind === "unknown") return true;
  if (s.kind === "var" && t.kind === "var" && s.id === t.id) return true;
  if (s.kind === "named" && t.kind === "named" && s.name === t.name) return true;
  if (s.kind === "named") return isAssignable(resolve(s, env), t, env);
  if (t.kind === "named") return isAssignable(s, resolve(t, env), env);
  if (s.kind === "union") return s.members.every((m) => isAssignable(m, t, env));
  if (t.kind === "union") return t.members.some((m) => isAssignable(s, m, env));
  if (t.kind === "intersect") return t.members.every((m) => isAssignable(s, m, env));
  if (s.kind === "intersect") {
    if (s.members.some((m) => isAssignable(m, t, env))) return true;
    const resolved = resolve(s, env);
    return resolved.kind === "struct" && isAssignable(resolved, t, env);
  }
  const decision = decideDataRelation(toMechanicsDataNode(s), toMechanicsDataNode(t));
  if (decision.verdict !== "defer") {
    return decision.verdict === "accept" || (decision.verdict === "check" && isAssignable(decision.actual, decision.expected, env));
  }
  switch (t.kind) {
    case "struct":
      return s.kind === "struct" && t.fields.every((field) => {
        const found = s.fields.find((candidate) => candidate.name === field.name);
        if (!found) return field.optional;
        return !(found.optional && !field.optional) && isAssignable(found.type, field.type, env);
      });
    case "array":
      return (s.kind === "array" && isAssignable(s.item, t.item, env)) ||
        (s.kind === "tuple" && s.items.every((item) => isAssignable(item, t.item, env)));
    case "map":
      return s.kind === "map" && isAssignable(s.value, t.value, env) && (!t.key || isAssignable(s.key ?? tString, t.key, env));
    case "tuple":
      return s.kind === "tuple" && s.items.length === t.items.length && s.items.every((item, i) => isAssignable(item, t.items[i]!, env));
    case "result":
      return s.kind === "result" && isAssignable(s.success, t.success, env) && isAssignable(s.failure, t.failure, env);
    case "error": return s.kind === "error" && s.name === t.name;
    case "class": return s.kind === "class" && s.name === t.name;
    case "ref":
      return s.kind === "ref" && isAssignable(s.item, t.item, env) && isAssignable(t.item, s.item, env);
    case "function":
      return s.kind === "function" && s.params.length === t.params.length &&
        s.params.every((p, i) => isAssignable(t.params[i]!, p, env)) && isAssignable(s.result, t.result, env);
    default:
      return false;
  }
}

export function requirementService(requirement: string): string {
  return requirement.split(".")[0]!;
}

/** Renders a type in Forma's own syntax for diagnostics and REPL display. */
export function showType(type: MType): string {
  switch (type.kind) {
    case "prim": return type.name;
    case "never": return "Never";
    case "unknown": return "Unknown";
    case "literal": return JSON.stringify(type.value);
    case "named":
    case "error":
    case "class":
    case "brand": return type.name;
    case "struct": return `{${type.fields.map((f) => `:${f.name}${f.optional ? "?" : ""} ${showType(f.type)}`).join(" ")}}`;
    case "array": return `(Array ${showType(type.item)})`;
    case "map": return `(Map ${showType(type.value)})`;
    case "tuple": return `(Tuple ${type.items.map(showType).join(" ")})`;
    case "union":
      return type.members.every((m) => m.kind === "literal")
        ? `(Enum ${type.members.map(showType).join(" ")})`
        : `(Union ${type.members.map(showType).join(" ")})`;
    case "intersect": return `(& ${type.members.map(showType).join(" ")})`;
    case "option": return `(Option ${showType(type.item)})`;
    case "result": return `(Result ${showType(type.success)} ${showType(type.failure)})`;
    case "effect": return `(Effect ${showType(type.success)} [${showSetKeys(type.errors)}] [${showSetKeys(type.requirements)}])`;
    case "function": return `(-> ${[...type.params, type.result].map(showType).join(" ")})`;
    case "ref": return `(Ref ${showType(type.item)})`;
    case "fiber": return `(Fiber ${showType(type.success)} [${[...type.errors.keys()].join(" ")}])`;
    case "stream": return `(Stream ${showType(type.item)} [${showSetKeys(type.errors)}] [${showSetKeys(type.requirements)}])`;
    case "layer": return `(Layer [${type.layer.provides.join(" ")}] [${[...type.layer.errors.keys()].join(" ")}] [${[...type.layer.requirements.keys()].join(" ")}])`;
    case "match": return `(match ${type.param} ${type.arms.map((a) => `${a.wildcard ? "_" : JSON.stringify(a.pattern)} ${showType(a.type)}`).join(" ")})`;
    case "var": return type.numeric ? "a numeric value" : "a generic value";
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
