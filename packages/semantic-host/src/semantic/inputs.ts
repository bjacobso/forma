/**
 * Pure, browser-safe typed value serialization (SemanticTypedValue -> safe Forma
 * S-expression source) and lossless output projection (ValueProjection ->
 * SemanticTypedValue / SemanticOutcome).
 *
 * Browser-safe: contains ZERO `node:*` imports.
 */
import type { Diagnostic } from "@forma-language/core/diagnostic";
import { canonicalJson } from "@forma-language/core/prelude-sdk";
import type { ValueProjection } from "@forma-language/host/types";
import {
  SEMANTIC_MAX_VALUE_DEPTH,
  typedValueToCanonicalJson,
  validateTypedValue,
  type SemanticErrorCode,
  type SemanticMapEntry,
  type SemanticOutcome,
  type SemanticRecordEntry,
  type SemanticTypedValue,
} from "@forma-language/semantic";

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

export type InputSerializationResult =
  | { readonly ok: true; readonly source: string }
  | {
      readonly ok: false;
      readonly code: SemanticErrorCode;
      readonly path: string;
      readonly message: string;
    };

export type ValueProjectionConversionResult =
  | { readonly ok: true; readonly value: SemanticTypedValue }
  | {
      readonly ok: false;
      readonly code: SemanticErrorCode;
      readonly path: string;
      readonly message: string;
    };

// ---------------------------------------------------------------------------
// Forma lexical safety helpers
// ---------------------------------------------------------------------------

/**
 * Characters allowed inside a Forma symbol/keyword token by `packages/core/src/reader/lexer.ts`.
 * Explicitly excludes whitespace, parens, brackets, braces, quotes, semicolons,
 * backticks, tildes, and backslashes so a serialized token can NEVER break out
 * of its lexical boundary or inject arbitrary forms.
 */
const SAFE_LEX_CHARS_RE = /^[a-zA-Z0-9\-_:?!*+/<>=$.&]+$/;
const SAFE_TAG_BODY_RE = /^[a-zA-Z][a-zA-Z0-9\-_?!*+/<>=$.&]*$/;
const NUMBER_LIKE_RE = /^-?[0-9]/;
const RESERVED_LITERALS = new Set(["true", "false", "nil"]);

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeZero(n: number): number {
  return Object.is(n, -0) ? 0 : n;
}

/**
 * Validate a safe Forma identifier (export name or bare symbol).
 * Rejects keywords, reserved literals, numbers, and any syntax delimiter.
 */
export function isSafeFormaIdentifier(name: string): boolean {
  if (name.length === 0) return false;
  if (name.startsWith(":")) return false;
  if (RESERVED_LITERALS.has(name)) return false;
  if (NUMBER_LIKE_RE.test(name)) return false;
  return SAFE_LEX_CHARS_RE.test(name);
}

/**
 * Escape a JS string as a single-line Forma string literal (`"..."`).
 * Escapes `\`, `"`, `\n`, `\r`, and `\t` matching `packages/core/src/reader/lexer.ts`.
 * Because every `"` is escaped, a serialized string can never terminate early or
 * trigger triple-quoted multiline string lexing.
 */
export function serializeStringLiteral(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    switch (ch) {
      case "\\":
        out += "\\\\";
        break;
      case '"':
        out += '\\"';
        break;
      case "\n":
        out += "\\n";
        break;
      case "\r":
        out += "\\r";
        break;
      case "\t":
        out += "\\t";
        break;
      default:
        out += ch;
        break;
    }
  }
  out += '"';
  return out;
}

function serializeKeywordToken(
  raw: string,
  path: string,
): InputSerializationResult {
  const body = raw.startsWith(":") ? raw.slice(1) : raw;
  if (body.length === 0 || body.startsWith(":") || !SAFE_LEX_CHARS_RE.test(body)) {
    return {
      ok: false,
      code: "semantic/invalid-value",
      path,
      message: `Unsafe or invalid Forma keyword "${raw}"`,
    };
  }
  return { ok: true, source: `:${body}` };
}

function serializeFloatLiteral(value: number): string {
  const normalized = normalizeZero(value);
  const text = String(normalized);
  return /[.eE]/.test(text) ? text : `${text}.0`;
}

// ---------------------------------------------------------------------------
// SemanticTypedValue -> safe Forma literal/constructor S-expression source
// ---------------------------------------------------------------------------

function serializeValidatedValue(
  value: SemanticTypedValue,
  path: string,
  maxDepth: number,
): InputSerializationResult {
  if (maxDepth < 0) {
    return {
      ok: false,
      code: "semantic/limit-exceeded",
      path,
      message: `Typed value nesting depth exceeds maximum (${SEMANTIC_MAX_VALUE_DEPTH})`,
    };
  }

  switch (value.kind) {
    case "nil":
      return { ok: true, source: "nil" };

    case "bool":
      return { ok: true, source: value.value ? "true" : "false" };

    case "int":
      if (!Number.isSafeInteger(value.value)) {
        return {
          ok: false,
          code: "semantic/invalid-value",
          path,
          message: "Expected a safe integer for `int` value",
        };
      }
      return { ok: true, source: String(normalizeZero(value.value)) };

    case "float":
      if (!Number.isFinite(value.value)) {
        return {
          ok: false,
          code: "semantic/invalid-value",
          path,
          message: "Expected a finite number for `float` value",
        };
      }
      return { ok: true, source: serializeFloatLiteral(value.value) };

    case "string":
      return { ok: true, source: serializeStringLiteral(value.value) };

    case "keyword":
      return serializeKeywordToken(value.value, `${path}.value`);

    case "symbol": {
      if (!isSafeFormaIdentifier(value.value)) {
        return {
          ok: false,
          code: "semantic/invalid-value",
          path: `${path}.value`,
          message: `Unsafe or invalid Forma symbol "${value.value}"`,
        };
      }
      return { ok: true, source: `(quote ${value.value})` };
    }

    case "list":
    case "vector": {
      const parts: string[] = [];
      for (let i = 0; i < value.items.length; i++) {
        const res = serializeValidatedValue(
          value.items[i]!,
          `${path}.items[${i}]`,
          maxDepth - 1,
        );
        if (!res.ok) return res;
        parts.push(res.source);
      }
      return { ok: true, source: `[${parts.join(" ")}]` };
    }

    case "record": {
      const sorted = [...value.entries].sort((a, b) => compareStrings(a.key, b.key));
      const parts: string[] = [];
      for (let i = 0; i < sorted.length; i++) {
        const entry = sorted[i]!;
        const keyRes = serializeKeywordToken(entry.key, `${path}.entries[${i}].key`);
        if (!keyRes.ok) return keyRes;
        const valRes = serializeValidatedValue(
          entry.value,
          `${path}.entries[${i}].value`,
          maxDepth - 1,
        );
        if (!valRes.ok) return valRes;
        parts.push(`${keyRes.source} ${valRes.source}`);
      }
      return { ok: true, source: `{${parts.join(" ")}}` };
    }

    case "map": {
      const parts: string[] = [];
      for (let i = 0; i < value.entries.length; i++) {
        const entry = value.entries[i]!;
        let keySource: string;
        if (entry.key.kind === "keyword") {
          const keyRes = serializeKeywordToken(entry.key.value, `${path}.entries[${i}].key`);
          if (!keyRes.ok) return keyRes;
          keySource = keyRes.source;
        } else if (entry.key.kind === "string") {
          keySource = serializeStringLiteral(entry.key.value);
        } else {
          return {
            ok: false,
            code: "semantic/unsupported-value",
            path: `${path}.entries[${i}].key`,
            message: `Map key of kind "${entry.key.kind}" cannot be serialized as a Forma map literal key (expected keyword or string)`,
          };
        }
        const valRes = serializeValidatedValue(
          entry.value,
          `${path}.entries[${i}].value`,
          maxDepth - 1,
        );
        if (!valRes.ok) return valRes;
        parts.push(`${keySource} ${valRes.source}`);
      }
      return { ok: true, source: `{${parts.join(" ")}}` };
    }

    case "none":
      return { ok: true, source: "None" };

    case "some": {
      const valRes = serializeValidatedValue(value.value, `${path}.value`, maxDepth - 1);
      if (!valRes.ok) return valRes;
      return { ok: true, source: `(Some ${valRes.source})` };
    }

    case "variant": {
      const rawTag = value.tag.startsWith(":") ? value.tag.slice(1) : value.tag;
      if (!SAFE_TAG_BODY_RE.test(rawTag)) {
        return {
          ok: false,
          code: "semantic/invalid-value",
          path: `${path}.tag`,
          message: `Unsafe or invalid Forma variant tag "${value.tag}"`,
        };
      }
      if (value.payload === undefined) {
        return { ok: true, source: `(variant :${rawTag})` };
      }
      const payloadRes = serializeValidatedValue(
        value.payload,
        `${path}.payload`,
        maxDepth - 1,
      );
      if (!payloadRes.ok) return payloadRes;
      if (rawTag === "Ok" || rawTag === "Err") {
        return { ok: true, source: `(${rawTag} ${payloadRes.source})` };
      }
      return { ok: true, source: `(variant :${rawTag} ${payloadRes.source})` };
    }
  }
}

/**
 * Validate and serialize a `SemanticTypedValue` into a safe, self-contained
 * Forma literal/constructor S-expression. Never performs raw unescaped
 * interpolation and rejects hostile or unsupported values.
 */
export function serializeTypedValueToSource(
  input: SemanticTypedValue,
  path = "value",
): InputSerializationResult {
  const validated = validateTypedValue(input, path, SEMANTIC_MAX_VALUE_DEPTH);
  if (!validated.ok) {
    const first = validated.issues[0]!;
    return {
      ok: false,
      code: first.code,
      path: first.path,
      message: first.message,
    };
  }
  return serializeValidatedValue(validated.value, path, SEMANTIC_MAX_VALUE_DEPTH);
}

// ---------------------------------------------------------------------------
// ValueProjection -> lossless SemanticTypedValue / SemanticOutcome
// ---------------------------------------------------------------------------

function projectValueRecursive(
  projection: ValueProjection,
  path: string,
  maxDepth: number,
): ValueProjectionConversionResult {
  if (maxDepth < 0) {
    return {
      ok: false,
      code: "semantic/limit-exceeded",
      path,
      message: `Projected value nesting depth exceeds maximum (${SEMANTIC_MAX_VALUE_DEPTH})`,
    };
  }

  if (!projection || typeof projection !== "object" || typeof projection.kind !== "string") {
    return {
      ok: false,
      code: "semantic/invalid-value",
      path,
      message: "Expected a ValueProjection object with a string `kind` field",
    };
  }

  switch (projection.kind) {
    case "nil":
      return { ok: true, value: { kind: "nil" } };

    case "bool":
      if (typeof projection.value !== "boolean") {
        return {
          ok: false,
          code: "semantic/invalid-value",
          path: `${path}.value`,
          message: "Expected boolean for `bool` projection",
        };
      }
      return { ok: true, value: { kind: "bool", value: projection.value } };

    case "int":
      if (typeof projection.value !== "number" || !Number.isSafeInteger(projection.value)) {
        return {
          ok: false,
          code: "semantic/invalid-value",
          path: `${path}.value`,
          message: "Expected safe integer for `int` projection",
        };
      }
      return { ok: true, value: { kind: "int", value: normalizeZero(projection.value) } };

    case "float": {
      if (projection.value === "-0") {
        return { ok: true, value: { kind: "float", value: 0 } };
      }
      if (typeof projection.value !== "number" || !Number.isFinite(projection.value)) {
        return {
          ok: false,
          code: "semantic/invalid-value",
          path: `${path}.value`,
          message: `Non-finite float projection "${String(projection.value)}" is disallowed`,
        };
      }
      return { ok: true, value: { kind: "float", value: normalizeZero(projection.value) } };
    }

    case "string":
      if (typeof projection.value !== "string") {
        return {
          ok: false,
          code: "semantic/invalid-value",
          path: `${path}.value`,
          message: "Expected string for `string` projection",
        };
      }
      return { ok: true, value: { kind: "string", value: projection.value } };

    case "keyword":
      if (typeof projection.value !== "string" || projection.value.length === 0) {
        return {
          ok: false,
          code: "semantic/invalid-value",
          path: `${path}.value`,
          message: "Expected non-empty string for `keyword` projection",
        };
      }
      return { ok: true, value: { kind: "keyword", value: projection.value } };

    case "symbol":
      if (typeof projection.value !== "string" || projection.value.length === 0) {
        return {
          ok: false,
          code: "semantic/invalid-value",
          path: `${path}.value`,
          message: "Expected non-empty string for `symbol` projection",
        };
      }
      return { ok: true, value: { kind: "symbol", value: projection.value } };

    case "list":
    case "vector": {
      if (!Array.isArray(projection.items)) {
        return {
          ok: false,
          code: "semantic/invalid-value",
          path: `${path}.items`,
          message: `Expected array for \`${projection.kind}\` projection`,
        };
      }
      const items: SemanticTypedValue[] = [];
      for (let i = 0; i < projection.items.length; i++) {
        const res = projectValueRecursive(
          projection.items[i]!,
          `${path}.items[${i}]`,
          maxDepth - 1,
        );
        if (!res.ok) return res;
        items.push(res.value);
      }
      return { ok: true, value: { kind: projection.kind, items } };
    }

    case "map": {
      if (!Array.isArray(projection.entries)) {
        return {
          ok: false,
          code: "semantic/invalid-value",
          path: `${path}.entries`,
          message: "Expected array for `map` projection",
        };
      }

      // Detect Option (`None` / `Some`) and tagged ADT/variant representations:
      // Forma encodes them as maps with `:_tag` (string) and optional `:value`.
      const tagEntryIndex = projection.entries.findIndex(
        (e) =>
          e.key.kind === "keyword" &&
          e.key.value === ":_tag" &&
          e.value.kind === "string" &&
          e.value.value.length > 0,
      );
      if (tagEntryIndex >= 0) {
        const tag = (projection.entries[tagEntryIndex]!.value as { readonly kind: "string"; readonly value: string }).value;
        if (projection.entries.length === 1) {
          if (tag === "None") {
            return { ok: true, value: { kind: "none" } };
          }
          return { ok: true, value: { kind: "variant", tag } };
        }
        if (projection.entries.length === 2) {
          const other = projection.entries[tagEntryIndex === 0 ? 1 : 0]!;
          if (other.key.kind === "keyword" && other.key.value === ":value") {
            const payloadRes = projectValueRecursive(
              other.value,
              `${path}.entries[${tagEntryIndex === 0 ? 1 : 0}].value`,
              maxDepth - 1,
            );
            if (!payloadRes.ok) return payloadRes;
            if (tag === "Some") {
              return { ok: true, value: { kind: "some", value: payloadRes.value } };
            }
            return { ok: true, value: { kind: "variant", tag, payload: payloadRes.value } };
          }
        }
      }

      // All-keyword maps (including empty `{}`) represent Forma records.
      const allKeywordKeys = projection.entries.every(
        (e) => e.key.kind === "keyword" && typeof e.key.value === "string" && e.key.value.length > 0,
      );
      if (allKeywordKeys) {
        const entries: SemanticRecordEntry[] = [];
        const seen = new Set<string>();
        for (let i = 0; i < projection.entries.length; i++) {
          const entry = projection.entries[i]!;
          const key = (entry.key as { readonly kind: "keyword"; readonly value: string }).value;
          if (seen.has(key)) {
            return {
              ok: false,
              code: "semantic/invalid-value",
              path: `${path}.entries[${i}].key`,
              message: `Duplicate record key "${key}"`,
            };
          }
          seen.add(key);
          const valRes = projectValueRecursive(
            entry.value,
            `${path}.entries[${i}].value`,
            maxDepth - 1,
          );
          if (!valRes.ok) return valRes;
          entries.push({ key, value: valRes.value });
        }
        entries.sort((a, b) => compareStrings(a.key, b.key));
        return { ok: true, value: { kind: "record", entries } };
      }

      // General map with non-keyword keys (string, symbol, mixed).
      const mapEntries: { sortKey: string; entry: SemanticMapEntry }[] = [];
      const seenKeys = new Set<string>();
      for (let i = 0; i < projection.entries.length; i++) {
        const entry = projection.entries[i]!;
        const keyRes = projectValueRecursive(
          entry.key,
          `${path}.entries[${i}].key`,
          maxDepth - 1,
        );
        if (!keyRes.ok) return keyRes;
        const valRes = projectValueRecursive(
          entry.value,
          `${path}.entries[${i}].value`,
          maxDepth - 1,
        );
        if (!valRes.ok) return valRes;
        const sortKey = canonicalJson(typedValueToCanonicalJson(keyRes.value));
        if (seenKeys.has(sortKey)) {
          return {
            ok: false,
            code: "semantic/invalid-value",
            path: `${path}.entries[${i}].key`,
            message: "Duplicate map key in projected value",
          };
        }
        seenKeys.add(sortKey);
        mapEntries.push({ sortKey, entry: { key: keyRes.value, value: valRes.value } });
      }
      mapEntries.sort((a, b) => compareStrings(a.sortKey, b.sortKey));
      return {
        ok: true,
        value: { kind: "map", entries: mapEntries.map((e) => e.entry) },
      };
    }

    case "function":
      return {
        ok: false,
        code: "semantic/unsupported-value",
        path,
        message: `Function values are not permitted in pure semantic comparison (${projection.display ?? projection.valueRef})`,
      };

    case "opaque":
      return {
        ok: false,
        code: "semantic/unsupported-value",
        path,
        message: `Opaque value of tag "${projection.tag}" is not permitted in pure semantic comparison`,
      };

    default: {
      const unknownKind = (projection as { readonly kind: string }).kind;
      const isResource = unknownKind === "resource";
      return {
        ok: false,
        code: isResource ? "semantic/unsupported-value" : "semantic/invalid-value",
        path,
        message: isResource
          ? "Resource values are not permitted in pure semantic comparison"
          : `Unknown ValueProjection kind "${unknownKind}"`,
      };
    }
  }
}

/**
 * Losslessly convert a host `ValueProjection` into a validated `SemanticTypedValue`.
 * Preserves `int` vs `float`, `list` vs `vector`, `keyword` vs `string` vs `symbol`,
 * `some`/`none`, tagged variants, records, and maps; rejects `function`, `opaque`,
 * `resource`, and non-finite floats.
 */
export function projectValueToTypedValue(
  projection: ValueProjection,
  path = "result",
): ValueProjectionConversionResult {
  return projectValueRecursive(projection, path, SEMANTIC_MAX_VALUE_DEPTH);
}

/**
 * Convert a `ValueProjection` and its inferred Forma type display into a
 * `SemanticOutcome`. Rejects unsupported values as `unavailable`, and maps
 * `(Result T E)` `Err` variants to `domain-error`.
 */
export function outcomeFromValueProjection(
  projection: ValueProjection,
  resultTypeDisplay?: string,
  diagnostics: readonly Diagnostic[] = [],
): SemanticOutcome {
  const projected = projectValueToTypedValue(projection);
  if (!projected.ok) {
    return {
      kind: "unavailable",
      code: projected.code,
      reason: projected.message,
      diagnostics,
    };
  }
  const value = projected.value;
  if (
    resultTypeDisplay !== undefined &&
    resultTypeDisplay.startsWith("(Result ") &&
    value.kind === "variant" &&
    value.tag === "Err" &&
    value.payload !== undefined
  ) {
    return { kind: "domain-error", error: value.payload };
  }
  return { kind: "value", value };
}
