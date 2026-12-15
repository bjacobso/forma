import * as Evaluator from "@forma-language/core/evaluator";
import type { KValue } from "@forma-language/core/evaluator";
import { floatProjectionValue, keyStringFromProjection } from "./value-projections.js";
import type { ObservationRequest, ObservationResult, ValueProjection } from "./types.js";
import { type TsSession } from "./sessions.js";

/** Map keys keep their kind: keyword, symbol, or string. */
export function mapKeyProjection(key: string): ValueProjection {
  const value = Evaluator.mapKeyValue(key);
  if (Evaluator.isKKeyword(value)) return { kind: "keyword", value: value.name };
  if (Evaluator.isKSymbol(value)) return { kind: "symbol", value: value.name };
  return { kind: "string", value: String(value) };
}

export function valueProjection(value: KValue): ValueProjection {
  if (Evaluator.isKKeyword(value)) return {kind:"keyword",value:value.name};
  if (Evaluator.isKSymbol(value)) return {kind:"symbol",value:value.name};
  if (value === null) return { kind: "nil" };
  if (typeof value === "boolean") return { kind: "bool", value };
  if (Evaluator.isKFloat(value)) return { kind: "float", value: floatProjectionValue(value.value) };
  if (typeof value === "number") return { kind: "int", value };
  if (typeof value === "string") return { kind: "string", value };
  if (Array.isArray(value)) return { kind: "list", items: value.map(valueProjection) };
  if (Evaluator.isKMap(value)) {
    return {
      kind: "map",
      entries: [...value.entries()].map(([key, nested]) => ({
        key: mapKeyProjection(key),
        value: valueProjection(nested),
      })),
    };
  }
  if (Evaluator.isKFn(value)) {
    return { kind: "function", valueRef: "ts:function", display: Evaluator.printKValue(value) };
  }
  if (Evaluator.isKSExpr(value)) {
    return { kind: "opaque", tag: "sexpr", display: Evaluator.printKValue(value) };
  }
  if (Evaluator.isKMacro(value)) {
    return { kind: "opaque", tag: "macro", display: value.name };
  }
  if (Evaluator.isKMeta(value)) {
    return { kind: "opaque", tag: "meta", display: Evaluator.printKValue(value) };
  }
  return { kind: "opaque", tag: "unknown", display: String(value) };
}

type ObservationLimits = ObservationResult["limits"];

export function observationLimits(request: ObservationRequest): ObservationLimits {
  return {
    maxRecords: request.maxRecords ?? Evaluator.DEFAULT_MAX_OBSERVATION_RECORDS,
    maxItems: request.maxItems ?? 20,
    maxDepth: request.maxDepth ?? 4,
    maxStringLength: request.maxStringLength ?? 500,
  };
}

export function engineObservation(request: ObservationRequest): Evaluator.ObservationOptions {
  return {
    ...(request.identity ? { identity: request.identity } : {}),
    ...(request.maxRecords !== undefined ? { maxRecords: request.maxRecords } : {}),
  };
}

function truncatedMarker(display: string): ValueProjection {
  return { kind: "opaque", tag: "truncated", display };
}

function truncateString(value: string, limits: ObservationLimits): string {
  return value.length > limits.maxStringLength
    ? `${value.slice(0, limits.maxStringLength)}…`
    : value;
}

/** Project a value within observation limits. */
export function boundedValueProjection(
  value: KValue,
  limits: ObservationLimits,
  depth = 0,
): ValueProjection {
  if (typeof value === "string") return { kind: "string", value: truncateString(value, limits) };
  if (Array.isArray(value) || Evaluator.isKMap(value)) {
    if (depth >= limits.maxDepth) {
      return truncatedMarker(truncateString(Evaluator.printKValue(value), limits));
    }
    if (Array.isArray(value)) {
      const items = value
        .slice(0, limits.maxItems)
        .map((item) => boundedValueProjection(item, limits, depth + 1));
      if (value.length > limits.maxItems) {
        items.push(truncatedMarker(`… ${value.length - limits.maxItems} more`));
      }
      return { kind: "list", items };
    }
    const entries = [...value.entries()];
    const shown = entries.slice(0, limits.maxItems).map(([key, nested]) => ({
      key: mapKeyProjection(key),
      value: boundedValueProjection(nested, limits, depth + 1),
    }));
    if (entries.length > limits.maxItems) {
      const more = entries.length - limits.maxItems;
      shown.push({ key: truncatedMarker("…"), value: truncatedMarker(`… ${more} more`) });
    }
    return { kind: "map", entries: shown };
  }
  const projected = valueProjection(value);
  if ("display" in projected && projected.display !== undefined) {
    return { ...projected, display: truncateString(projected.display, limits) };
  }
  return projected;
}

export function variablesToBindings(
  variables: readonly {
    readonly name: string;
    readonly value: ValueProjection;
  }[],
): Record<string, KValue> {
  return Object.fromEntries(
    variables.map((variable) => [variable.name, kValueFromProjection(variable.value)]),
  );
}

/**
 * Decode a projection into a kernel value. A function or opaque projection
 * whose `valueRef` is retained in `session` decodes to the retained value;
 * without one it decodes to its display text.
 */
export function kValueFromProjection(value: ValueProjection, session?: TsSession): KValue {
  const decode = (nested: ValueProjection) => kValueFromProjection(nested, session);
  switch (value.kind) {
    case "nil":
      return null;
    case "float": return new Evaluator.KFloat(Number(value.value));
    case "int": return Evaluator.checkedInt(value.value, "host Int projection");
    case "bool":
    case "string": return value.value;
    case "keyword": return Evaluator.KKeyword(value.value);
    case "symbol": return Evaluator.KSymbol(value.value);
    case "list":
    case "vector":
      return value.items.map(decode);
    case "map":
      return new Map(
        value.entries.map((entry) => [
          Evaluator.mapKey(decode(entry.key)) ?? keyStringFromProjection(entry.key),
          decode(entry.value),
        ]),
      );
    case "function":
    case "opaque": {
      const retained = value.valueRef ? session?.valueRefs.get(value.valueRef) : undefined;
      return retained ? retained.value : value.display ?? value.kind;
    }
  }
}
