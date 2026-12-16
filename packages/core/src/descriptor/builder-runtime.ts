import type { RecursiveHelperEmissionState } from "./ir-lowering.js";

/**
 * Standalone TypeScript for projections that observe record order. Objects
 * remain ordinary serializable IR. Only the generated module needs the side
 * table, since JS moves array-index keys ahead of other own properties.
 */
const order = `
const __formaOrder = new WeakMap<object, readonly string[]>();

function __formaRemember<T extends object>(record: T, keys: readonly string[]): T {
  __formaOrder.set(record, [...new Set(keys)]);
  return record;
}

/** Supply entries in source order when numeric keys would be reordered by JS. */
export function formaOrderedRecord<const V>(entries: readonly (readonly [string, V])[]): Readonly<Record<string, V>> {
  return __formaRemember(Object.freeze(Object.fromEntries(entries)), entries.map(([key]) => key));
}
`;

const keys = `function __formaKeys(record: object): readonly string[] {
  const order = __formaOrder.get(record);
  if (order) return order;
  const keys = Object.keys(record);
  const first = keys[0];
  if (keys.length > 1 && first !== undefined && String(Number(first) >>> 0) === first && first !== "4294967295") {
    throw new TypeError("Ambiguous numeric key order. Pass formaOrderedRecord([[key, value], ...]) instead.");
  }
  return keys;
}
`;

const entries = `function __formaEntries<const V>(record: Readonly<Record<string, V>>): [string, V][] {
  return __formaKeys(record).map(key => [key, record[key]!]);
}
`;

const merge = `function __formaMerge<const A extends object, const B extends object>(left: A, right: B): Omit<A, keyof B> & B {
  return __formaRemember({ ...left, ...right }, [...__formaKeys(left), ...__formaKeys(right)]);
}
`;

const str = `function __formaStr(...parts: readonly unknown[]): string {
  return parts.map(part => typeof part === "symbol" ? part.description : part).join("");
}
`;

export function builderRuntime(used: RecursiveHelperEmissionState["runtime"]): string[] {
  const lines: string[] = [];
  const needsKeys = used.has("keys") || used.has("entries") || used.has("merge");
  if (needsKeys || used.has("remember")) lines.push(order);
  if (needsKeys) lines.push(keys);
  if (used.has("entries")) lines.push(entries);
  if (used.has("merge")) lines.push(merge);
  if (used.has("str")) lines.push(str);
  return lines;
}
