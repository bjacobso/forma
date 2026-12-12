/**
 * Shared browser-safe micro-utilities for `@forma-language/core`.
 *
 * Contains zero `node:*` imports.
 */

/** Deterministic lexicographical (UTF-16 code unit) string comparator. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Narrow a value to a non-null, non-array object record. */
export function isRecord<V = unknown>(value: unknown): value is Record<string, V> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Return `value` as a readonly array when it is an array, otherwise an empty array. */
export function arrayItems<T = unknown>(value: unknown): readonly T[] {
  return Array.isArray(value) ? (value as readonly T[]) : [];
}

/** Escape a string for embedding inside a Lisp double-quoted string literal. */
export function escapeLispString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    .replace(/\r/g, "\\r");
}
