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

declare const __formaOrdered: unique symbol;
export type FormaOrderedRecord<V> = Readonly<Record<string, V>> & { readonly [__formaOrdered]: true };

/** Supply entries in source order when numeric keys would be reordered by JS. */
export function formaOrderedRecord<const V>(entries: readonly (readonly [string, V])[]): FormaOrderedRecord<V>;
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

const fold = `function __formaFold<const T, const E extends readonly [string, unknown] | undefined>(
  record: T, step: (key: string, value: T[Extract<keyof T, string | number>] | (unknown extends T ? unknown : never)) => E,
): Readonly<Record<string, NonNullable<E>[1]>> {
  if (!record || typeof record !== "object" || Array.isArray(record) ||
      (Object.getPrototypeOf(record) !== Object.prototype && Object.getPrototypeOf(record) !== null)) {
    throw new TypeError("meta/entries expects a record");
  }
  const writes: (readonly [string, NonNullable<E>[1]])[] = [];
  for (const key of __formaKeys(record)) {
    const entry = step(key, record[key as Extract<keyof T, string | number>]);
    if (entry) writes.push(entry);
  }
  return __formaRemember(Object.fromEntries(writes), writes.map(([key]) => key));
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

const list = `function __formaList<T>(value: readonly T[]): readonly T[];
function __formaList(value: unknown): readonly unknown[];
function __formaList(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError("Expected a Forma list");
  return value;
}
`;

const get = `type __FormaGet<T, K extends string> = T extends null | undefined ? undefined :
  unknown extends T ? unknown : string extends keyof T ? T[string & keyof T] | undefined :
  K extends keyof T ? T[K] : string extends K ? T[keyof T] | undefined : undefined;
function __formaGet<T, K extends string>(target: T, key: K): __FormaGet<T, K>;
function __formaGet(target: unknown, key: string): unknown {
  return target != null && Object.prototype.hasOwnProperty.call(target, key)
    ? Reflect.get(Object(target), key) : undefined;
}
`;

const values = `type __FormaFields<T> = T extends object ? T[Extract<keyof T, string | number>] : unknown;
type __FormaValues<T> = [__FormaFields<T>] extends [never] ? unknown : __FormaFields<T>;
`;
const seed = `type __FormaSeed<T> = T extends boolean ? boolean : T extends string ? string : T extends number ? number :
  T extends readonly [] ? readonly unknown[] : T extends object ? {
    [K in keyof T]: T[K] extends boolean ? boolean : T[K] extends readonly [] ? readonly unknown[] : T[K]
  } : T;
`;

export function builderRuntime(used: RecursiveHelperEmissionState["runtime"]): string[] {
  const lines: string[] = [];
  if (used.has("list")) lines.push(list);
  if (used.has("get")) lines.push(get);
  if (used.has("Element")) lines.push("type __FormaElement<T> = T extends readonly (infer V)[] ? V : unknown;");
  if (used.has("Values")) lines.push(values);
  if (used.has("Seed")) lines.push(seed);
  const needsKeys = used.has("keys") || used.has("entries") || used.has("merge") || used.has("fold");
  if (needsKeys || used.has("remember")) lines.push(order);
  if (needsKeys) lines.push(keys);
  if (used.has("entries")) lines.push(entries);
  if (used.has("fold")) lines.push(fold);
  if (used.has("merge")) lines.push(merge);
  if (used.has("str")) lines.push(str);
  if (used.has("contains")) lines.push(contains);
  if (used.has("wire")) lines.push(wire);
  return lines;
}

const contains = `function __formaContains(collection: unknown, key: unknown): boolean {
  function same(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(k =>
      Object.prototype.hasOwnProperty.call(b, k) && same(Reflect.get(a, k), Reflect.get(b, k)));
  }
  if (Array.isArray(collection)) return collection.some(item => same(item, key));
  if (typeof collection === "string" && typeof key === "string") return collection.includes(key);
  if (collection && typeof collection === "object") return typeof key === "string" && Object.prototype.hasOwnProperty.call(collection, key);
  throw new TypeError("contains? requires a collection and a compatible key");
}
`;

// Mark compiler constructors privately. User JSON with a "_tag" property is ordinary data.
const wire = `const __formaOption = Symbol();
type __FormaPlan = readonly {
  readonly optional?: readonly string[];
  readonly optionalJson?: readonly string[];
  readonly optionalOption?: readonly string[];
  readonly fields?: readonly (readonly [string, number])[];
  readonly item?: number;
  readonly dictionary?: number;
  readonly variants?: readonly number[];
  readonly required?: readonly string[];
  readonly tags?: readonly (readonly [string, string])[];
}[];
type __FormaOptional<N> = N extends {readonly optional: readonly (infer K)[]} ? K : never;
type __FormaInner<N, K, T> = K extends (N extends {readonly optionalOption: readonly (infer O)[]} ? O : never) ? T :
  T extends {readonly [__formaOption]: true} ? T extends {readonly value: infer V} ? (V extends undefined ? null : V) : never : T;
type __FormaOptionalValue<N, K, T> = N extends {readonly optionalJson: readonly (infer J)[]}
  ? K extends J ? Exclude<T, undefined> : NonNullable<T>
  : NonNullable<T>;
type __FormaChild<N, K> = N extends {readonly dictionary: infer D extends number} ? D :
  N extends {readonly fields: readonly (infer F)[]}
  ? Extract<F, readonly [K, number]>[1] : never;
type __FormaVariant<T, N> = N extends {readonly tags: readonly (infer Tag extends readonly [string, string])[]}
  ? T extends { [Pair in Tag as Pair[0]]: Pair[1] } ? N : never
  : N;
type __FormaWire<T, P extends __FormaPlan, I extends number = 0,
  N = [I] extends [never] ? never : P[I] extends {readonly variants: readonly (infer V extends number)[]} ? __FormaVariant<T, P[V]> : P[I]> =
  T extends undefined ? null :
  T extends readonly unknown[] ? { [K in keyof T]: __FormaWire<T[K], P, N extends {readonly item: infer A extends number} ? A : never> } :
  T extends object ? {
    [K in keyof T as K extends __FormaOptional<N> | typeof __formaOption ? never : K]: __FormaWire<T[K], P, __FormaChild<N,K>>
  } & {
    [K in keyof T as K extends __FormaOptional<N> ? K : never]?: __FormaWire<__FormaOptionalValue<N, K, __FormaInner<N,K,T[K]>>, P, __FormaChild<N,K>>
  } : T;

function __formaProject<const T, const P extends __FormaPlan>(value: T, plan: P): __FormaWire<T,P>;
function __formaProject(value: unknown, plan: __FormaPlan): unknown {
  function visit(v: unknown, index = -1): unknown {
    if (v == null) return null;
    if (typeof v !== "object") return v;
    let node: __FormaPlan[number] | undefined = plan[index];
    if (node?.variants) {
      const candidates = node.variants.map(i => plan[i]).filter(n => {
        if (Array.isArray(v)) return n?.item !== undefined;
        return n?.required?.every(k => Object.prototype.hasOwnProperty.call(v, k)) &&
          Object.keys(v).every(k => n.required?.includes(k) || n.optional?.includes(k)) &&
          (n.tags?.every(([k, tag]) => Reflect.get(v,k) === tag) ?? true);
      });
      if (candidates.length > 1) throw new TypeError("Ambiguous IR union. Add a literal discriminator.");
      node = candidates[0];
    }
    if (Array.isArray(v)) return v.map(x => visit(x, node?.item));
    return Object.fromEntries(Object.entries(v)
      .map(([k,x]) => {
        if (node?.optional?.includes(k) && !node.optionalOption?.includes(k) &&
            x && typeof x === "object" && __formaOption in x) {
          return [k, "value" in x ? x.value ?? null : undefined] as const;
        }
        return [k,x] as const;
      })
      .filter(([k,x]) => x != null || !node?.optional?.includes(k) ||
        (x === null && node.optionalJson?.includes(k)))
      .map(([k,x]) => [k, visit(x, node?.dictionary ?? node?.fields?.find(([field]) => field === k)?.[1])]));
  }
  return visit(value, 0);
}
`;
