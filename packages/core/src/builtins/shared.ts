/**
 * Shared pure runtime semantics for Forma builtins.
 *
 * Single source of truth for pure builtin operations shared across
 * `defaultBuiltins` (pure evaluator / VM) and `mechanics/effect-runner.ts`
 * (in-process Effect interpreter).
 *
 * Value representation contract:
 * - Numeric inputs are JS `number`s paired with `intResult: boolean`
 *   (`defaultBuiltins` unboxes/reboxes `KFloat` at its boundary;
 *   `effect-runner.ts` passes unboxed JS `number`s with static `intResult`).
 *   `Int` rules enforce `Number.isSafeInteger` and normalize `-0` to `0`.
 * - Equality (`formaEquals`) is structural with IEEE 754 `Float` semantics
 *   (`NaN !== NaN` including inside nested containers, `-0.0 === 0.0`, numeric
 *   equality between `Int` and `Float`), supporting both `KValue` and Effect values.
 * - Strings are JS `string`s (UTF-16 code units); lists are JS arrays.
 *
 * Browser-safe: zero `node:*` imports. Dependency direction points inward:
 * must not import from `mechanics/`, `type/`, or `kernel/`.
 *
 * @module
 */
import { Equal } from "effect";
import { builtinSpecs } from "./spec.js";

/** Thrown when an Int operation is given a zero divisor. */
export class ZeroDivisorError extends RangeError {}

/** Validate that `value` is a safe integer and normalize `-0` to `0`. */
export function checkFormaInt(value: number): number {
  if (!Number.isSafeInteger(value)) throw new RangeError("Int outside the safe integer range");
  return value === 0 ? 0 : value;
}

/** Truthiness shared across pure (`null`/`false`) and Effect (`null`/`undefined`/`false`) runtimes. */
export const isFormaTruthy = (value: unknown): boolean =>
  value !== false && value !== null && value !== undefined;

function foldNumeric(
  nums: readonly number[],
  empty: number,
  intResult: boolean,
  step: (a: number, b: number) => number,
): number {
  if (nums.length === 0) return empty;
  let result = intResult ? checkFormaInt(nums[0]!) : nums[0]!;
  for (let i = 1; i < nums.length; i++) {
    result = step(result, nums[i]!);
    if (intResult) result = checkFormaInt(result);
  }
  return result;
}

const NON_CONTAINER_TAGS = new Set(["KFn", "KMacro", "KSExpr", "KBuiltin", "KKeyword", "KSymbol"]);
const K_NON_RECORD_TAGS = new Set(["KFloat", "KFn", "KMacro", "KSExpr", "KBuiltin", "KKeyword", "KSymbol", "KMeta"]);
const UNCOMPARABLE_TAGS = new Set(["KFn", "KMacro", "KSExpr"]);
const NAMED_TAGS = new Set(["KKeyword", "KSymbol", "KBuiltin"]);

function kTag(value: object): string | undefined {
  const tag = "_tag" in value ? (value as { readonly _tag?: unknown })._tag : undefined;
  return typeof tag === "string" ? tag : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || value instanceof Map) return false;
  const tag = kTag(value);
  return tag === undefined || !K_NON_RECORD_TAGS.has(tag);
}

function numericValue(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (value !== null && typeof value === "object" && kTag(value) === "KFloat") {
    const inner = (value as { readonly value?: unknown }).value;
    if (typeof inner === "number") return inner;
  }
  return undefined;
}

function containsNaN(value: unknown): boolean {
  const num = numericValue(value);
  if (num !== undefined) return Number.isNaN(num);
  if (value === null || typeof value !== "object") return false;
  const tag = kTag(value);
  if (tag !== undefined && NON_CONTAINER_TAGS.has(tag)) return false;
  if (Array.isArray(value)) return value.some(containsNaN);
  if (value instanceof Map) {
    for (const item of value.values()) if (containsNaN(item)) return true;
    return false;
  }
  return Object.values(value).some(containsNaN);
}

/** Structural equality with IEEE 754 Float rules (`NaN != NaN`, `-0.0 = 0.0`). */
export function formaEquals(left: unknown, right: unknown): boolean {
  const leftNum = numericValue(left);
  const rightNum = numericValue(right);
  if (leftNum !== undefined && rightNum !== undefined) return leftNum === rightNum;
  if (left === right) return !containsNaN(left);
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  const leftTag = kTag(left);
  const rightTag = kTag(right);
  if (leftTag === "KFloat" || rightTag === "KFloat") return false;
  if ((leftTag && UNCOMPARABLE_TAGS.has(leftTag)) || (rightTag && UNCOMPARABLE_TAGS.has(rightTag))) return false;
  if ((leftTag && NAMED_TAGS.has(leftTag)) || (rightTag && NAMED_TAGS.has(rightTag))) {
    return leftTag === rightTag && (left as { readonly name: string }).name === (right as { readonly name: string }).name;
  }
  if (leftTag === "KMeta" || rightTag === "KMeta") {
    if (leftTag !== rightTag) return false;
    const aEntries = (left as { readonly entries: readonly (readonly [string, readonly unknown[]])[] }).entries;
    const bEntries = (right as { readonly entries: readonly (readonly [string, readonly unknown[]])[] }).entries;
    return aEntries.length === bEntries.length && aEntries.every(([slot, values], i) => {
      const other = bEntries[i];
      return other !== undefined && slot === other[0] && values.length === other[1].length &&
        values.every((v, j) => formaEquals(v, other[1][j]));
    });
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) &&
      left.length === right.length && left.every((v, i) => formaEquals(v, right[i]));
  }
  if (left instanceof Map || right instanceof Map) {
    if (!(left instanceof Map) || !(right instanceof Map) || left.size !== right.size) return false;
    for (const [k, v] of left) {
      if (!right.has(k) || !formaEquals(v, right.get(k))) return false;
    }
    return true;
  }
  return Equal.equals(left, right) && !containsNaN(left);
}

export type SharedBuiltinFn = (args: readonly unknown[], intResult?: boolean) => unknown;

const formaUpcase: SharedBuiltinFn = ([s]) => String(s).toUpperCase();
const formaDowncase: SharedBuiltinFn = ([s]) => String(s).toLowerCase();
const formaIncludes: SharedBuiltinFn = ([coll, x]) =>
  Array.isArray(coll)
    ? coll.some((item) => formaEquals(item, x))
    : typeof coll === "string"
      ? coll.includes(String(x))
      : isPlainRecord(coll)
        ? Object.hasOwn(coll, String(x))
        : false;

/** Runtime bodies are keyed by the canonical name. Keep the spec independent
 * of these functions so that the kernel never imports Effect. */
const implementations = new Map<string, SharedBuiltinFn>([
  // Numeric & arithmetic
  ["+", (args, int = false) => foldNumeric(args as readonly number[], 0, int, (a, b) => a + b)],
  ["-", (args, int = false) => args.length === 1
    ? (int ? checkFormaInt(-(args[0] as number)) : -(args[0] as number))
    : foldNumeric(args as readonly number[], 0, int, (a, b) => a - b)],
  ["*", (args, int = false) => foldNumeric(args as readonly number[], 1, int, (a, b) => a * b)],
  ["/", (args) => foldNumeric(args as readonly number[], 1, false, (a, b) => a / b)],
  ["min", (args, int = false) => { const r = (args as readonly number[]).reduce((a, b) => Math.min(a, b), Infinity); return int ? checkFormaInt(r) : r; }],
  ["max", (args, int = false) => { const r = (args as readonly number[]).reduce((a, b) => Math.max(a, b), -Infinity); return int ? checkFormaInt(r) : r; }],
  ["mod", ([l, r]) => {
    const a = checkFormaInt(l as number), b = checkFormaInt(r as number);
    if (b === 0) throw new ZeroDivisorError("mod requires a nonzero divisor");
    return checkFormaInt(a % b);
  }],
  ["quot", ([l, r]) => {
    const a = checkFormaInt(l as number), b = checkFormaInt(r as number);
    if (b === 0) throw new ZeroDivisorError("quot requires a nonzero divisor");
    return checkFormaInt(Math.trunc(a / b));
  }],
  ["sqrt", ([x]) => Math.sqrt(x as number)],
  ["abs", ([x], int = false) => { const r = Math.abs(x as number); return int ? checkFormaInt(r) : r; }],
  ["round", ([x]) => checkFormaInt(Math.floor((x as number) + 0.5))],
  ["ceil", ([x]) => checkFormaInt(Math.ceil(x as number))],
  ["floor", ([x]) => checkFormaInt(Math.floor(x as number))],
  ["sum", ([xs], int = false) => {
    let total = 0;
    for (const n of xs as readonly number[]) total += n;
    return int ? checkFormaInt(total) : total;
  }],

  // Comparison, equality & logic
  ["=", (args) => { for (let i = 1; i < args.length; i++) if (!formaEquals(args[0], args[i])) return false; return true; }],
  ["!=", ([a, b]) => !formaEquals(a, b)],
  ["<", ([a, b]) => (a as number) < (b as number)],
  ["<=", ([a, b]) => (a as number) <= (b as number)],
  [">", ([a, b]) => (a as number) > (b as number)],
  [">=", ([a, b]) => (a as number) >= (b as number)],
  ["not", ([x]) => !isFormaTruthy(x)],

  // Strings (UTF-16 code units)
  ["upcase", formaUpcase],
  ["downcase", formaDowncase],
  ["trim", ([s]) => String(s).trim()],
  ["starts-with?", ([s, p]) => String(s).startsWith(String(p))],
  ["ends-with?", ([s, p]) => String(s).endsWith(String(p))],
  ["split", ([s, sep]) => String(s).split(String(sep))],
  ["join", ([xs, sep]) => (xs as readonly string[]).join(String(sep))],

  // First-order collections
  ["count", ([v]) => Array.isArray(v) || typeof v === "string" ? v.length : v instanceof Map ? v.size : isPlainRecord(v) ? Object.keys(v).length : undefined],
  ["empty?", ([v]) => Array.isArray(v) || typeof v === "string" ? v.length === 0 : v instanceof Map ? v.size === 0 : isPlainRecord(v) ? Object.keys(v).length === 0 : v === null],
  ["reverse", ([xs]) => [...(xs as readonly unknown[])].reverse()],
  ["concat", (args) => { const out: unknown[] = []; for (const xs of args as readonly (readonly unknown[])[]) out.push(...xs); return out; }],
  ["conj", ([xs, ...rest]) => [...(xs as readonly unknown[]), ...rest]],
  ["includes?", formaIncludes],
]);

const shared = new Map<string, SharedBuiltinFn>();
for (const [name, implementation] of implementations) {
  const spec = builtinSpecs.get(name);
  if (spec?.runtime.runner !== "shared" || spec.name !== name) throw new Error(`Undeclared shared implementation for ${name}`);
  shared.set(name, implementation);
  for (const alias of spec.aliases) shared.set(alias, implementation);
}
export const sharedBuiltins: ReadonlyMap<string, SharedBuiltinFn> = shared;
