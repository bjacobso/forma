/**
 * Strict, lossless structural equality for semantic comparison values and
 * outcomes (RFC 0031, Wave 1B).
 *
 * Browser-safe: contains ZERO `node:*` imports.
 * Never compares rendered strings or coerces through lossy plain JSON.
 */
import { canonicalJson } from "@forma-language/core/prelude-sdk";
import {
  typedValueToCanonicalJson,
  type SemanticMapEntry,
  type SemanticOutcome,
  type SemanticTypedValue,
} from "./contract.js";

function canonicalMapKey(key: SemanticTypedValue): string {
  return canonicalJson(typedValueToCanonicalJson(key));
}

/**
 * Strict structural equality over `SemanticTypedValue`.
 *
 * - Preserves `int` vs `float`, `string` vs `keyword` vs `symbol`, `list` vs
 *   `vector`, `some`/`none` vs `nil`/absent, and `variant` tags + payload
 *   presence (`undefined` vs `none` vs `nil`).
 * - Preserves element order for `list` and `vector`.
 * - Ignores entry insertion order for `record` and `map` (linear in entry count
 *   via hash-map lookup rather than pairwise comparison).
 * - Treats `-0` and `+0` as equal (matching `contract.ts` normalization) and
 *   never treats `NaN` as equal to `NaN`.
 */
export function semanticValuesEqual(
  a: SemanticTypedValue,
  b: SemanticTypedValue,
): boolean {
  if (a.kind !== b.kind) {
    return false;
  }

  switch (a.kind) {
    case "nil":
    case "none":
      return true;

    case "bool":
      return a.value === (b as Extract<SemanticTypedValue, { kind: "bool" }>).value;

    case "int":
      return a.value === (b as Extract<SemanticTypedValue, { kind: "int" }>).value;

    case "float":
      return a.value === (b as Extract<SemanticTypedValue, { kind: "float" }>).value;

    case "string":
      return a.value === (b as Extract<SemanticTypedValue, { kind: "string" }>).value;

    case "keyword":
      return a.value === (b as Extract<SemanticTypedValue, { kind: "keyword" }>).value;

    case "symbol":
      return a.value === (b as Extract<SemanticTypedValue, { kind: "symbol" }>).value;

    case "some":
      return semanticValuesEqual(
        a.value,
        (b as Extract<SemanticTypedValue, { kind: "some" }>).value,
      );

    case "variant": {
      const other = b as Extract<SemanticTypedValue, { kind: "variant" }>;
      if (a.tag !== other.tag) {
        return false;
      }
      if (a.payload === undefined && other.payload === undefined) {
        return true;
      }
      if (a.payload === undefined || other.payload === undefined) {
        return false;
      }
      return semanticValuesEqual(a.payload, other.payload);
    }

    case "list":
    case "vector": {
      const other = b as Extract<SemanticTypedValue, { kind: "list" | "vector" }>;
      if (a.items.length !== other.items.length) {
        return false;
      }
      for (let i = 0; i < a.items.length; i++) {
        if (!semanticValuesEqual(a.items[i]!, other.items[i]!)) {
          return false;
        }
      }
      return true;
    }

    case "record": {
      const other = b as Extract<SemanticTypedValue, { kind: "record" }>;
      if (a.entries.length !== other.entries.length) {
        return false;
      }
      if (a.entries.length === 0) {
        return true;
      }
      const mapA = new Map<string, SemanticTypedValue>();
      for (const entry of a.entries) {
        if (mapA.has(entry.key)) {
          return false;
        }
        mapA.set(entry.key, entry.value);
      }
      const seenB = new Set<string>();
      for (const entry of other.entries) {
        if (seenB.has(entry.key)) {
          return false;
        }
        seenB.add(entry.key);
        const aVal = mapA.get(entry.key);
        if (aVal === undefined || !semanticValuesEqual(aVal, entry.value)) {
          return false;
        }
      }
      return seenB.size === mapA.size;
    }

    case "map": {
      const other = b as Extract<SemanticTypedValue, { kind: "map" }>;
      if (a.entries.length !== other.entries.length) {
        return false;
      }
      if (a.entries.length === 0) {
        return true;
      }
      const mapA = new Map<string, SemanticMapEntry>();
      for (const entry of a.entries) {
        const keyDigest = canonicalMapKey(entry.key);
        if (mapA.has(keyDigest)) {
          return false;
        }
        mapA.set(keyDigest, entry);
      }
      const seenB = new Set<string>();
      for (const entry of other.entries) {
        const keyDigest = canonicalMapKey(entry.key);
        if (seenB.has(keyDigest)) {
          return false;
        }
        seenB.add(keyDigest);
        const match = mapA.get(keyDigest);
        if (match === undefined) {
          return false;
        }
        if (!semanticValuesEqual(match.key, entry.key)) {
          return false;
        }
        if (!semanticValuesEqual(match.value, entry.value)) {
          return false;
        }
      }
      return seenB.size === mapA.size;
    }
  }
}

/**
 * Strict structural equality over `SemanticOutcome`.
 *
 * - `unavailable` on EITHER side always returns `false` (even if both sides
 *   failed or timed out identically; unavailable outcomes never establish
 *   agreement).
 * - `value` and `domain-error` are never equal to each other even when their
 *   inner `SemanticTypedValue` payloads match.
 */
export function semanticOutcomesEqual(
  a: SemanticOutcome,
  b: SemanticOutcome,
): boolean {
  if (a.kind === "unavailable" || b.kind === "unavailable") {
    return false;
  }
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "value" && b.kind === "value") {
    return semanticValuesEqual(a.value, b.value);
  }
  if (a.kind === "domain-error" && b.kind === "domain-error") {
    return semanticValuesEqual(a.error, b.error);
  }
  return false;
}
