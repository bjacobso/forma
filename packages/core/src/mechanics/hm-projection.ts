/**
 * Pure projection from HM `Type` / `CheckedEffectProgram` values into the
 * solver-free Mechanics `MType` data view consumed by IR projection, Effect
 * TypeScript codegen, REPL inspection, and browser playground.
 *
 * Browser-safe: zero `node:*` imports.
 *
 * @module
 */
import type { JsonValue } from "../artifact/artifact.js";
import { getRefinement, parseLiteralTypeName } from "../type/data-relation.js";
import type { CheckedEffectProgram, CheckedLayerSummary } from "../type/effect-check.js";
import {
  effectSetFromArgs,
  extractOperationalEffect,
  type EffectProvenance,
} from "../type/effect-sets.js";
import { extractLayer } from "../type/infer-effect.js";
import { flattenRow, type Type } from "../type/types.js";
import {
  effectOf,
  emptySet,
  prim,
  resolve,
  tNever,
  tString,
  tUnit,
  tUnknown,
  type LayerType,
  type MField,
  type MType,
  type PrimitiveName,
  type Provenance,
  type Refinement,
  type TypeEnvironment,
} from "./types.js";

/** Accepts either diagnostic `Span` (`startOffset`/`endOffset`) or HM `Span` (`start`/`end`). */
export type SpanLike =
  | { readonly sourceId?: string | undefined; readonly startOffset: number; readonly endOffset: number }
  | { readonly sourceId?: string | undefined; readonly start: number; readonly end: number };

const PRIMITIVE_MAP: Readonly<Record<string, PrimitiveName>> = {
  String: "String",
  Str: "String",
  Keyword: "String",
  Int: "Int",
  Float: "Float",
  Num: "Float",
  Number: "Float",
  Bool: "Bool",
  Boolean: "Bool",
  Unit: "Unit",
  Nil: "Unit",
  Null: "Null",
  Json: "Json",
  Bytes: "Bytes",
  DateTime: "DateTime",
  Duration: "Duration",
  Schedule: "Schedule",
};

function normalizeRowLabel(label: string): string {
  if (label.startsWith("\0str:")) return label.slice(5);
  if (label.startsWith(":")) return label.slice(1);
  return label;
}

function allocVar(name: string, varMap: Map<string, number>): MType {
  let id = varMap.get(name);
  if (id === undefined) {
    id = -(varMap.size + 1);
    varMap.set(name, id);
  }
  return { kind: "var", id };
}

function mkUnion(members: readonly MType[]): MType {
  const flat: MType[] = [];
  for (const member of members) {
    for (const item of member.kind === "union" ? member.members : [member]) {
      if (item.kind === "never") continue;
      if (item.kind === "unknown") return tUnknown;
      flat.push(item);
    }
  }
  if (flat.length === 0) return tNever;
  if (flat.length === 1) return flat[0]!;
  return { kind: "union", members: flat };
}

function mkIntersect(members: readonly MType[]): MType {
  const flat: MType[] = [];
  for (const member of members) {
    for (const item of member.kind === "intersect" ? member.members : [member]) {
      if (item.kind === "unknown") continue;
      if (item.kind === "never") return tNever;
      flat.push(item);
    }
  }
  if (flat.length === 0) return tUnknown;
  if (flat.length === 1) return flat[0]!;
  return { kind: "intersect", members: flat };
}

function parseMatchPattern(raw: string): { readonly pattern: string | number | boolean; readonly wildcard?: true } {
  if (raw === "_") return { pattern: "_", wildcard: true };
  const lit = parseLiteralTypeName(raw);
  if (!lit) return { pattern: raw };
  if (lit.kind === "keyword") {
    return { pattern: lit.value.startsWith(":") ? lit.value.slice(1) : lit.value };
  }
  return { pattern: lit.value };
}

/** Convert an HM `EffectProvenance` map into a Mechanics `Provenance` map. */
export function hmProvenanceToMechanics(
  provenance: EffectProvenance,
  defaultSourceId = "program.lisp",
): Provenance {
  if (provenance.size === 0) return emptySet;
  const result = new Map<string, JsonValue | undefined>();
  for (const [key, span] of provenance) {
    result.set(
      key,
      span
        ? {
            sourceId: span.sourceId ?? defaultSourceId,
            startOffset: span.start,
            endOffset: span.end,
          }
        : undefined,
    );
  }
  return result;
}

/** Convert an HM `CheckedLayerSummary` into a Mechanics `LayerType`. */
export function hmLayerSummaryToLayerType(
  layer: CheckedLayerSummary,
  defaultSourceId = "program.lisp",
): LayerType {
  return {
    provides: [...layer.provides.keys()],
    errors: hmProvenanceToMechanics(layer.errors, defaultSourceId),
    requirements: hmProvenanceToMechanics(layer.requirements, defaultSourceId),
  };
}

/** Extract a Mechanics `LayerType` from an HM `Layer<Provides, Errors, Requirements>` type. */
export function hmLayerToLayerType(
  type: Type,
  _env?: TypeEnvironment,
  defaultSourceId = "program.lisp",
): LayerType | undefined {
  const parts = extractLayer(type);
  if (!parts) return undefined;
  return hmLayerSummaryToLayerType(parts, defaultSourceId);
}

/** Convert an HM `Type` into a solver-free Mechanics `MType`. */
export function hmTypeToMType(type: Type, env: TypeEnvironment): MType {
  const varMap = env.variables ?? new Map<string, number>();

  const go = (t: Type): MType => {
    if (t.nullaryResult !== undefined) {
      return { kind: "function", params: [], result: go(t.nullaryResult) };
    }

    switch (t._tag) {
      case "TVar":
        return allocVar(t.id, varMap);

      case "TCon": {
        const name = t.name;
        if (name.startsWith("\0skolem:")) {
          return allocVar(name, varMap);
        }
        if (name === "Never") return tNever;
        if (name === "Unknown") return tUnknown;

        const primName = PRIMITIVE_MAP[name];
        if (primName) {
          const refine = getRefinement(t) as Refinement | undefined;
          return refine ? { kind: "prim", name: primName, refine } : prim(primName);
        }

        const lit = parseLiteralTypeName(name);
        if (lit) {
          switch (lit.kind) {
            case "keyword":
              return { kind: "literal", value: lit.value.startsWith(":") ? lit.value.slice(1) : lit.value };
            case "string":
            case "boolean":
              return { kind: "literal", value: lit.value };
            case "int":
              return { kind: "literal", numericKind: "int", value: lit.value };
            case "float":
              return { kind: "literal", numericKind: "float", value: lit.value };
          }
        }

        if (env.errors.has(name)) return { kind: "error", name };
        if (env.classes.has(name)) return { kind: "class", name };
        return { kind: "named", name };
      }

      case "TFun": {
        const params: MType[] = [];
        let cursor: Type = t;
        if (t.arity !== undefined && t.arity > 0) {
          for (let i = 0; i < t.arity && cursor._tag === "TFun"; i++) {
            params.push(go(cursor.arg));
            cursor = cursor.res;
          }
        } else {
          while (cursor._tag === "TFun") {
            params.push(go(cursor.arg));
            cursor = cursor.res;
          }
        }
        return { kind: "function", params, result: go(cursor) };
      }

      case "TVariadic":
        return { kind: "function", params: [go(t.rest)], result: go(t.res) };

      case "TApp": {
        if (t.con._tag !== "TCon") return tUnknown;
        const conName = t.con.name;

        switch (conName) {
          case "Effect": {
            const op = extractOperationalEffect(t);
            if (op) {
              return effectOf(
                go(op.success),
                hmProvenanceToMechanics(op.errors),
                hmProvenanceToMechanics(op.requirements),
              );
            }
            if (t.args.length >= 1) {
              return effectOf(go(t.args[0]!));
            }
            return tUnknown;
          }

          case "Stream": {
            if (t.args.length === 0) return tUnknown;
            const item = go(t.args[0]!);
            const errors =
              t.args[1]?._tag === "TApp"
                ? hmProvenanceToMechanics(effectSetFromArgs(t.args[1].args))
                : emptySet;
            const requirements =
              t.args[2]?._tag === "TApp"
                ? hmProvenanceToMechanics(effectSetFromArgs(t.args[2].args))
                : emptySet;
            return { kind: "stream", item, errors, requirements };
          }

          case "Fiber": {
            if (t.args.length === 0) return tUnknown;
            const success = go(t.args[0]!);
            const errors =
              t.args[1]?._tag === "TApp"
                ? hmProvenanceToMechanics(effectSetFromArgs(t.args[1].args))
                : emptySet;
            return { kind: "fiber", success, errors };
          }

          case "Layer": {
            const layer = hmLayerToLayerType(t, env);
            return layer ? { kind: "layer", layer } : tUnknown;
          }

          case "List":
          case "Set":
          case "Array":
            return t.args.length >= 1 ? { kind: "array", item: go(t.args[0]!) } : tUnknown;

          case "Option":
            return t.args.length >= 1 ? { kind: "option", item: go(t.args[0]!) } : tUnknown;

          case "Result":
            return t.args.length >= 2
              ? { kind: "result", success: go(t.args[0]!), failure: go(t.args[1]!) }
              : tUnknown;

          case "Ref":
          case "RefCell":
            return t.args.length >= 1 ? { kind: "ref", item: go(t.args[0]!) } : tUnknown;

          case "Map": {
            if (t.args.length >= 2) {
              return { kind: "map", key: go(t.args[0]!), value: go(t.args[1]!) };
            }
            if (t.args.length === 1) {
              return { kind: "map", key: tString, value: go(t.args[0]!) };
            }
            return tUnknown;
          }

          case "Tuple":
            return { kind: "tuple", items: t.args.map(go) };

          case "Union":
            return mkUnion(t.args.map(go));

          case "Intersect":
            return mkIntersect(t.args.map(go));

          case "Brand": {
            if (t.args.length >= 2 && t.args[0]?._tag === "TCon") {
              return { kind: "brand", name: t.args[0].name, base: go(t.args[1]!) };
            }
            return tUnknown;
          }

          case "Optional":
            return t.args.length >= 1 ? mkUnion([go(t.args[0]!), tUnit]) : tUnknown;

          default: {
            if (env.errors.has(conName)) return { kind: "error", name: conName };
            if (env.classes.has(conName)) return { kind: "class", name: conName };
            const args = t.args.map(go);
            return args.length > 0
              ? { kind: "named", name: conName, args }
              : { kind: "named", name: conName };
          }
        }
      }

      case "TRow": {
        const { fields } = flattenRow(t.row);
        const mFields: MField[] = [];
        for (const [rawLabel, fieldType] of fields) {
          const name = normalizeRowLabel(rawLabel);
          if (
            fieldType._tag === "TApp" &&
            fieldType.con._tag === "TCon" &&
            fieldType.con.name === "Optional" &&
            fieldType.args.length === 1
          ) {
            mFields.push({ name, type: go(fieldType.args[0]!), optional: true });
          } else {
            mFields.push({ name, type: go(fieldType), optional: false });
          }
        }
        return { kind: "struct", fields: mFields };
      }

      case "TVariant": {
        const { fields, tail } = flattenRow(t.row);
        if (fields.size === 0) {
          return tail._tag === "RVar" ? tUnknown : tNever;
        }
        const members: MType[] = [];
        for (const [rawTag, payloadType] of fields) {
          const tag = normalizeRowLabel(rawTag);
          const tagField: MField = { name: "_tag", optional: false, type: { kind: "literal", value: tag } };
          if (payloadType._tag === "TCon" && (payloadType.name === "Unit" || payloadType.name === "Nil")) {
            members.push({ kind: "struct", fields: [tagField] });
          } else if (payloadType._tag === "TRow") {
            const payloadStruct = go(payloadType);
            const extraFields =
              payloadStruct.kind === "struct"
                ? payloadStruct.fields.filter((f) => f.name !== "_tag")
                : [];
            members.push({ kind: "struct", fields: [tagField, ...extraFields] });
          } else {
            members.push({
              kind: "struct",
              fields: [tagField, { name: "value", optional: false, type: go(payloadType) }],
            });
          }
        }
        return mkUnion(members);
      }

      case "TMatch":
        return {
          kind: "match",
          param: t.paramName,
          arms: t.arms.map((arm) => ({
            ...parseMatchPattern(arm.pattern),
            type: go(arm.type),
          })),
        };
    }
  };

  return go(type);
}

/** Look up the raw HM `Type` recorded for a source span in `CheckedEffectProgram.spanTypes`. */
export function lookupSpanType(
  hm: CheckedEffectProgram,
  span: SpanLike | undefined,
): Type | undefined {
  if (!span) return undefined;
  const start = "startOffset" in span ? span.startOffset : span.start;
  const end = "endOffset" in span ? span.endOffset : span.end;
  const bareKey = `${start}:${end}`;
  // An unqualified key may belong to a different file with the same offsets.
  return hm.spanTypes.get(span.sourceId === undefined ? bareKey : `${span.sourceId}:${bareKey}`);
}

/** Look up and project the `MType` for a source span in `CheckedEffectProgram.spanTypes`. */
export function lookupSpanMType(
  hm: CheckedEffectProgram,
  span: SpanLike | undefined,
  env: TypeEnvironment,
): MType | undefined {
  const type = lookupSpanType(hm, span);
  return type ? hmTypeToMType(type, env) : undefined;
}

function mtypesStructurallyEqual(
  a: MType,
  b: MType,
  env: TypeEnvironment,
  seen: ReadonlySet<string> = new Set(),
): boolean {
  if (a === b) return true;

  if (a.kind === "named" && b.kind === "named" && a.name === b.name) {
    const aArgs = a.args ?? [];
    const bArgs = b.args ?? [];
    return (
      aArgs.length === bArgs.length &&
      aArgs.every((arg, i) => mtypesStructurallyEqual(arg, bArgs[i]!, env, seen))
    );
  }
  if (a.kind === "named" && env.schemas.has(a.name) && !seen.has(a.name)) {
    const nextSeen = new Set(seen);
    nextSeen.add(a.name);
    const resolvedA = resolve(a, env);
    if (resolvedA !== a) return mtypesStructurallyEqual(resolvedA, b, env, nextSeen);
  }
  if (b.kind === "named" && env.schemas.has(b.name) && !seen.has(b.name)) {
    const nextSeen = new Set(seen);
    nextSeen.add(b.name);
    const resolvedB = resolve(b, env);
    if (resolvedB !== b) return mtypesStructurallyEqual(a, resolvedB, env, nextSeen);
  }

  if (a.kind !== b.kind) return false;

  switch (a.kind) {
    case "prim":
      // The first operand is the declared schema. HM lowers Nullable's nil
      // arm to Unit. Retain Null only when the declaration supplies that hint.
      return a.name === (b as typeof a).name || (a.name === "Null" && (b as typeof a).name === "Unit");
    case "literal":
      return a.value === (b as typeof a).value;
    case "never":
    case "unknown":
      return true;
    case "error":
    case "class":
      return a.name === (b as typeof a).name;
    case "named":
      return false;
    case "brand":
      return (
        a.name === (b as typeof a).name &&
        mtypesStructurallyEqual(a.base, (b as typeof a).base, env, seen)
      );
    case "var":
      return a.id === (b as typeof a).id;
    case "array":
    case "option":
    case "ref":
      return mtypesStructurallyEqual(a.item, (b as typeof a).item, env, seen);
    case "map":
      return (
        mtypesStructurallyEqual(a.key ?? tString, (b as typeof a).key ?? tString, env, seen) &&
        mtypesStructurallyEqual(a.value, (b as typeof a).value, env, seen)
      );
    case "result":
      return (
        mtypesStructurallyEqual(a.success, (b as typeof a).success, env, seen) &&
        mtypesStructurallyEqual(a.failure, (b as typeof a).failure, env, seen)
      );
    case "tuple": {
      const bt = b as typeof a;
      return (
        a.items.length === bt.items.length &&
        a.items.every((item, i) => mtypesStructurallyEqual(item, bt.items[i]!, env, seen))
      );
    }
    case "struct": {
      const bs = b as typeof a;
      if (a.fields.length !== bs.fields.length) return false;
      const bMap = new Map(bs.fields.map((f) => [f.name, f]));
      return a.fields.every((af) => {
        const bf = bMap.get(af.name);
        return (
          bf !== undefined &&
          af.optional === bf.optional &&
          mtypesStructurallyEqual(af.type, bf.type, env, seen)
        );
      });
    }
    case "union":
    case "intersect": {
      const bu = b as typeof a;
      if (a.members.length !== bu.members.length) return false;
      return (
        a.members.every((am) => bu.members.some((bm) => mtypesStructurallyEqual(am, bm, env, seen))) &&
        bu.members.every((bm) => a.members.some((am) => mtypesStructurallyEqual(am, bm, env, seen)))
      );
    }
    case "function": {
      const bf = b as typeof a;
      return (
        a.params.length === bf.params.length &&
        a.params.every((p, i) => mtypesStructurallyEqual(p, bf.params[i]!, env, seen)) &&
        mtypesStructurallyEqual(a.result, bf.result, env, seen)
      );
    }
    case "effect":
      return mtypesStructurallyEqual(a.success, (b as typeof a).success, env, seen);
    case "stream":
      return mtypesStructurallyEqual(a.item, (b as typeof a).item, env, seen);
    case "fiber":
      return mtypesStructurallyEqual(a.success, (b as typeof a).success, env, seen);
    case "layer": {
      const bl = b as typeof a;
      return (
        a.layer.provides.length === bl.layer.provides.length &&
        a.layer.provides.every((p, i) => p === bl.layer.provides[i])
      );
    }
    case "match": {
      const bm = b as typeof a;
      return (
        a.param === bm.param &&
        a.arms.length === bm.arms.length &&
        a.arms.every(
          (arm, i) =>
            arm.pattern === bm.arms[i]!.pattern &&
            mtypesStructurallyEqual(arm.type, bm.arms[i]!.type, env, seen),
        )
      );
    }
  }
}

/**
 * Re-attaches nominal schema aliases from `nominalHint` onto an HM-projected
 * `MType` wherever the hint's named alias resolves to a type structurally
 * equivalent to `hmType`. Keeps HM's inferred types, errors, and requirements
 * authoritative while preventing eager HM alias expansion from erasing named
 * schema aliases (e.g. `User`, `Order`, `Option<Order>`).
 */
export function preserveNamedAliases(
  hmType: MType,
  nominalHint: MType | undefined,
  env: TypeEnvironment,
): MType {
  if (
    !nominalHint ||
    nominalHint.kind === "unknown" ||
    nominalHint.kind === "never" ||
    nominalHint.kind === "var"
  ) {
    return hmType;
  }

  if (nominalHint.kind === "named" && nominalHint.name !== "__Infer") {
    if (
      hmType.kind === "named" &&
      hmType.name === nominalHint.name &&
      (hmType.args?.length ?? 0) === (nominalHint.args?.length ?? 0)
    ) {
      return nominalHint;
    }
    if (env.schemas.has(nominalHint.name) && mtypesStructurallyEqual(nominalHint, hmType, env)) {
      return nominalHint;
    }
  }

  if (hmType.kind !== nominalHint.kind) return hmType;

  switch (hmType.kind) {
    case "union":
      return mtypesStructurallyEqual(nominalHint, hmType, env) ? nominalHint : hmType;
    case "effect": {
      const hint = nominalHint as typeof hmType;
      return effectOf(
        preserveNamedAliases(hmType.success, hint.success, env),
        hmType.errors,
        hmType.requirements,
      );
    }
    case "option": {
      const hint = nominalHint as typeof hmType;
      return { kind: "option", item: preserveNamedAliases(hmType.item, hint.item, env) };
    }
    case "array": {
      const hint = nominalHint as typeof hmType;
      return { kind: "array", item: preserveNamedAliases(hmType.item, hint.item, env) };
    }
    case "ref": {
      const hint = nominalHint as typeof hmType;
      return { kind: "ref", item: preserveNamedAliases(hmType.item, hint.item, env) };
    }
    case "result": {
      const hint = nominalHint as typeof hmType;
      return {
        kind: "result",
        success: preserveNamedAliases(hmType.success, hint.success, env),
        failure: preserveNamedAliases(hmType.failure, hint.failure, env),
      };
    }
    case "map": {
      const hint = nominalHint as typeof hmType;
      return {
        kind: "map",
        ...(hmType.key ? { key: preserveNamedAliases(hmType.key, hint.key, env) } : {}),
        value: preserveNamedAliases(hmType.value, hint.value, env),
      };
    }
    case "tuple": {
      const hint = nominalHint as typeof hmType;
      if (hmType.items.length !== hint.items.length) return hmType;
      return {
        kind: "tuple",
        items: hmType.items.map((item, i) => preserveNamedAliases(item, hint.items[i], env)),
      };
    }
    case "function": {
      const hint = nominalHint as typeof hmType;
      if (hmType.params.length !== hint.params.length) return hmType;
      return {
        kind: "function",
        params: hmType.params.map((p, i) => preserveNamedAliases(p, hint.params[i], env)),
        result: preserveNamedAliases(hmType.result, hint.result, env),
      };
    }
    case "stream": {
      const hint = nominalHint as typeof hmType;
      return {
        ...hmType,
        item: preserveNamedAliases(hmType.item, hint.item, env),
      };
    }
    case "fiber": {
      const hint = nominalHint as typeof hmType;
      return {
        ...hmType,
        success: preserveNamedAliases(hmType.success, hint.success, env),
      };
    }
    case "struct": {
      const hint = nominalHint as typeof hmType;
      const hintFields = new Map(hint.fields.map((f) => [f.name, f]));
      return {
        kind: "struct",
        fields: hmType.fields.map((f) => {
          const hf = hintFields.get(f.name);
          return hf ? { ...f, type: preserveNamedAliases(f.type, hf.type, env) } : f;
        }),
      };
    }
    default:
      return hmType;
  }
}
