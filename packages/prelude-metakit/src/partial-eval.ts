/**
 * Three-valued partial evaluation (True | False | Unknown + residualize) over
 * Forma's pure decidable expression subset.
 *
 * Soundness invariant:
 *   - `Unknown` must NEVER become `True` or `False`.
 *   - If `judge(expr, partialEnv)` returns `True` (resp. `False`), then every
 *     concrete completion of `partialEnv` evaluates `expr` to `true` (resp. `false`).
 *   - For every concrete completion `full` extending `partialEnv` with `rest`,
 *     `evalConcrete(residualize(expr, partialEnv), rest)` equals `evalConcrete(expr, full)`
 *     (and both fail together if `expr` fails under `full`).
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import type { Span } from "@forma-language/core/diagnostic";
import {
  Bool,
  List,
  Num,
  SMap,
  Str,
  Sym,
  Vector,
  type Loc,
  type SExpr,
} from "@forma-language/core/reader";

// ---------------------------------------------------------------------------
// Data Model & Supported Operations
// ---------------------------------------------------------------------------

/**
 * Pure ground value domain for decidable expression evaluation and 3-valued
 * partial evaluation.
 */
export type WorkflowValue =
  | null
  | boolean
  | number
  | string
  | readonly WorkflowValue[]
  | { readonly [key: string]: WorkflowValue };

/**
 * Documented pure, decidable expression operations permitted in finite guards,
 * updates, initial states, and safety invariants.
 */
export const SUPPORTED_DECIDABLE_OPS: ReadonlySet<string> = new Set([
  // Boolean & control
  "and",
  "or",
  "not",
  "if",
  "cond",
  "implies",
  // Structural equality & integer ordering
  "=",
  "!=",
  "not=",
  "<",
  "<=",
  ">",
  ">=",
  // Bounded safe-integer arithmetic
  "+",
  "-",
  // Map / record operations
  "get",
  "assoc",
  "dissoc",
  "contains?",
  "nil?",
  "some?",
  "keys",
  "vals",
  // Finite collection operations
  "count",
  "empty?",
  "conj",
  "includes?",
  "every?",
  "some",
  "any?",
  "filter",
  "map",
  // Local bindings & pure inline lambdas for finite collection combinators
  "let",
  "fn",
]);

/**
 * Operations supported by the 3-valued partial evaluator: all operations in
 * `SUPPORTED_DECIDABLE_OPS` plus pure pattern matching (`match`) and Option
 * constructors (`Some`, `Option.Some`).
 */
export const PARTIAL_EVAL_SUPPORTED_OPS: ReadonlySet<string> = new Set([
  ...SUPPORTED_DECIDABLE_OPS,
  "match",
  "Some",
  "Option.Some",
]);

// ---------------------------------------------------------------------------
// Option Values (distinct from null/nil and from absent/unknown bindings)
// ---------------------------------------------------------------------------

export type OptionNone = {
  readonly _tag: "None";
};

export type OptionSome<T extends WorkflowValue = WorkflowValue> = {
  readonly _tag: "Some";
  readonly value: T;
};

export type OptionValue<T extends WorkflowValue = WorkflowValue> =
  | OptionNone
  | OptionSome<T>;

/** Canonical known `None` value (distinct from `null`/`nil` and from an unknown binding). */
export const NONE: OptionNone = Object.freeze({ _tag: "None" });

/** Construct a known `Some(value)` Option value. */
export function some<T extends WorkflowValue>(value: T): OptionSome<T> {
  return { _tag: "Some", value };
}

export function isOptionNone(value: WorkflowValue): value is OptionNone {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const rec = value as Readonly<Record<string, WorkflowValue>>;
  const keys = Object.keys(rec);
  return keys.length === 1 && rec["_tag"] === "None";
}

export function isOptionSome(value: WorkflowValue): value is OptionSome {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const rec = value as Readonly<Record<string, WorkflowValue>>;
  const keys = Object.keys(rec);
  return (
    keys.length === 2 &&
    rec["_tag"] === "Some" &&
    Object.prototype.hasOwnProperty.call(rec, "value")
  );
}

// ---------------------------------------------------------------------------
// Three-Valued Verdict & Structured Unknown Reasons
// ---------------------------------------------------------------------------

export type UnknownReasonKind =
  | "missing-binding"
  | "unsupported-op"
  | "non-boolean"
  | "type-error"
  | "unmatched-pattern"
  | "parse-error";

export interface UnknownReason {
  readonly kind: UnknownReasonKind;
  readonly message: string;
  readonly symbol?: string | undefined;
  readonly operation?: string | undefined;
  readonly span?: Span | undefined;
}

export type Verdict =
  | { readonly _tag: "True" }
  | { readonly _tag: "False" }
  | {
      readonly _tag: "Unknown";
      readonly reason: UnknownReason;
      readonly reasons: readonly UnknownReason[];
      readonly residual: SExpr;
    };

export const VERDICT_TRUE: Verdict = Object.freeze({ _tag: "True" });
export const VERDICT_FALSE: Verdict = Object.freeze({ _tag: "False" });

export function isVerdictTrue(v: Verdict): v is { readonly _tag: "True" } {
  return v._tag === "True";
}

export function isVerdictFalse(v: Verdict): v is { readonly _tag: "False" } {
  return v._tag === "False";
}

export function isVerdictUnknown(
  v: Verdict,
): v is Extract<Verdict, { readonly _tag: "Unknown" }> {
  return v._tag === "Unknown";
}

// ---------------------------------------------------------------------------
// Partial Environment
// ---------------------------------------------------------------------------

/**
 * A binding in a `PartialEnv` explicitly distinguishes:
 * - `Known(value)`: bound to a concrete value (including `null`, `false`, `NONE`, `some(null)`).
 * - `Unknown`: explicitly marked unknown (also used when shadowing an outer known binding).
 *
 * Any symbol absent from `PartialEnv.bindings` is treated as `Unknown` (`missing-binding`).
 */
export type PartialBinding =
  | { readonly _tag: "Known"; readonly value: WorkflowValue }
  | { readonly _tag: "Unknown"; readonly reason?: string | undefined };

export interface PartialEnv {
  readonly bindings: ReadonlyMap<string, PartialBinding>;
}

export function known(value: WorkflowValue): PartialBinding {
  return { _tag: "Known", value };
}

export function unknownBinding(reason?: string): PartialBinding {
  return reason !== undefined ? { _tag: "Unknown", reason } : { _tag: "Unknown" };
}

export function emptyPartialEnv(): PartialEnv {
  return { bindings: new Map() };
}

/**
 * Construct a `PartialEnv` from a record of known values and an optional list
 * of explicitly unknown symbol names.
 *
 * Every own property of `knownValues` (including `null` and `NONE`) is stored
 * as `Known`. Names in `unknownNames` are stored as `Unknown` (and override
 * any same-named entry in `knownValues`).
 */
export function partialEnvFromRecord(
  knownValues: Readonly<Record<string, WorkflowValue>>,
  unknownNames?: readonly string[],
): PartialEnv {
  const map = new Map<string, PartialBinding>();
  for (const [k, v] of Object.entries(knownValues)) {
    map.set(k, known(v));
  }
  if (unknownNames) {
    for (const name of unknownNames) {
      map.set(name, unknownBinding());
    }
  }
  return { bindings: map };
}

export function partialEnvFromEntries(
  entries: Iterable<readonly [string, PartialBinding]>,
): PartialEnv {
  return { bindings: new Map(entries) };
}

export function bindKnown(
  env: PartialEnv,
  name: string,
  value: WorkflowValue,
): PartialEnv {
  const next = new Map(env.bindings);
  next.set(name, known(value));
  return { bindings: next };
}

export function bindUnknown(
  env: PartialEnv,
  name: string,
  reason?: string,
): PartialEnv {
  const next = new Map(env.bindings);
  next.set(name, unknownBinding(reason));
  return { bindings: next };
}

export function lookupBinding(env: PartialEnv, name: string): PartialBinding {
  return env.bindings.get(name) ?? unknownBinding();
}

export function isKnownBinding(env: PartialEnv, name: string): boolean {
  return env.bindings.get(name)?._tag === "Known";
}

// ---------------------------------------------------------------------------
// Partial Evaluation Result & Options
// ---------------------------------------------------------------------------

export interface PartialEvalOptions {
  readonly sourceId?: string | undefined;
}

export interface PartialEvalResult {
  /** Simplified residual S-expression (a literal SExpr when `known` is true). */
  readonly expr: SExpr;
  /** True iff the expression evaluated completely to a known concrete value. */
  readonly known: boolean;
  /** The concrete value when `known` is true. */
  readonly value?: WorkflowValue | undefined;
  /** Structured reasons why evaluation remained partial/unknown. */
  readonly reasons: readonly UnknownReason[];
}

export class ConcreteEvalError extends Error {
  readonly kind: UnknownReasonKind;
  readonly operation?: string | undefined;
  readonly span?: Span | undefined;

  constructor(
    kind: UnknownReasonKind,
    message: string,
    operation?: string,
    span?: Span,
  ) {
    super(message);
    this.name = "ConcreteEvalError";
    this.kind = kind;
    this.operation = operation;
    this.span = span;
  }
}

// ---------------------------------------------------------------------------
// Shared Structural Helpers (matching bounded-explorer.ts semantics)
// ---------------------------------------------------------------------------

const SYNTHETIC_LOC: Loc = Object.freeze({
  start: 0,
  end: 0,
  line: 1,
  col: 1,
});

function spanFromSExpr(expr: SExpr, sourceId?: string): Span {
  return {
    sourceId: expr.loc.sourceId ?? sourceId ?? "partial-eval.lisp",
    startOffset: expr.loc.start,
    endOffset: expr.loc.end,
  };
}

function stripKeyColon(key: string): string {
  return key.startsWith(":") ? key.slice(1) : key;
}

function isTruthy(value: WorkflowValue): boolean {
  return value !== false && value !== null;
}

/** Structural equality over `WorkflowValue`, matching `bounded-explorer.ts`. */
export function valuesEqual(a: WorkflowValue, b: WorkflowValue): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!valuesEqual(a[i]!, b[i]!)) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const recA = a as Readonly<Record<string, WorkflowValue>>;
    const recB = b as Readonly<Record<string, WorkflowValue>>;
    const keysA = Object.keys(recA);
    const keysB = Object.keys(recB);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.prototype.hasOwnProperty.call(recB, key)) return false;
      if (!valuesEqual(recA[key]!, recB[key]!)) return false;
    }
    return true;
  }
  return false;
}

/** Convert a concrete `WorkflowValue` back to a round-trippable `SExpr`. */
export function valueToSExpr(
  value: WorkflowValue,
  loc: Loc = SYNTHETIC_LOC,
): SExpr {
  if (value === null) return Sym("nil", loc);
  if (typeof value === "boolean") return Bool(value, loc);
  if (typeof value === "number") return Num(value, loc, "int");
  if (typeof value === "string") return Str(value, loc);
  if (Array.isArray(value)) {
    return Vector(
      value.map((item) => valueToSExpr(item as WorkflowValue, loc)),
      loc,
    );
  }
  if (isOptionNone(value)) {
    return Sym("None", loc);
  }
  if (isOptionSome(value)) {
    return List([Sym("Some", loc), valueToSExpr(value.value, loc)], loc);
  }
  const rec = value as Readonly<Record<string, WorkflowValue>>;
  const pairs: (readonly [SExpr, SExpr])[] = Object.keys(rec)
    .sort()
    .map((k) => [Str(k, loc), valueToSExpr(rec[k]!, loc)] as const);
  return SMap(pairs, loc);
}

// ---------------------------------------------------------------------------
// Pattern Matching Helpers (for `match`)
// ---------------------------------------------------------------------------

interface PatternMatchSuccess {
  readonly matched: true;
  readonly bindings: ReadonlyMap<string, WorkflowValue>;
}

interface PatternMatchFailure {
  readonly matched: false;
}

type PatternMatchOutcome = PatternMatchSuccess | PatternMatchFailure;

function collectPatternBoundNames(pattern: SExpr, out: Set<string>): void {
  switch (pattern._tag) {
    case "Bool":
    case "Num":
    case "Str":
    case "Error":
    case "Set":
      return;
    case "Sym": {
      const n = pattern.name;
      if (
        n === "_" ||
        n === "nil" ||
        n === "true" ||
        n === "false" ||
        n === "None" ||
        n === "Option.None" ||
        n.startsWith(":") ||
        /^[A-Z]/.test(n)
      ) {
        return;
      }
      out.add(n);
      return;
    }
    case "Vector":
      for (const item of pattern.items) {
        collectPatternBoundNames(item, out);
      }
      return;
    case "Map":
      for (const [, v] of pattern.pairs) {
        collectPatternBoundNames(v, out);
      }
      return;
    case "List": {
      const head = pattern.items[0];
      if (head?._tag === "Sym" && /^[A-Z]/.test(head.name)) {
        for (let i = 1; i < pattern.items.length; i++) {
          collectPatternBoundNames(pattern.items[i]!, out);
        }
      }
      return;
    }
  }
}

function isIrrefutablePattern(pattern: SExpr): boolean {
  if (pattern._tag !== "Sym") return false;
  const n = pattern.name;
  if (n === "_") return true;
  if (
    n === "nil" ||
    n === "true" ||
    n === "false" ||
    n === "None" ||
    n === "Option.None" ||
    n.startsWith(":") ||
    /^[A-Z]/.test(n)
  ) {
    return false;
  }
  return true;
}

function matchPattern(
  pattern: SExpr,
  value: WorkflowValue,
  bindings: Map<string, WorkflowValue>,
  sourceId?: string,
): boolean {
  switch (pattern._tag) {
    case "Bool":
      return value === pattern.value;
    case "Str":
      return value === pattern.value;
    case "Num":
      if (!Number.isSafeInteger(pattern.value) || pattern.numericKind === "float") {
        throw new ConcreteEvalError(
          "unsupported-op",
          "Non-integer numeric literals are not supported in match patterns.",
          String(pattern.value),
          spanFromSExpr(pattern, sourceId),
        );
      }
      return value === pattern.value;
    case "Sym": {
      const n = pattern.name;
      if (n === "_") return true;
      if (n === "nil") return value === null;
      if (n === "true") return value === true;
      if (n === "false") return value === false;
      if (n.startsWith(":")) return value === n;
      if (n === "None" || n === "Option.None") {
        return isOptionNone(value);
      }
      if (/^[A-Z]/.test(n)) {
        // Nullary constructor pattern: matches { _tag: n }
        if (value === null || typeof value !== "object" || Array.isArray(value)) {
          return false;
        }
        const rec = value as Readonly<Record<string, WorkflowValue>>;
        return rec["_tag"] === n;
      }
      // Variable binding (supports non-linear pattern check if repeated)
      if (bindings.has(n)) {
        return valuesEqual(bindings.get(n)!, value);
      }
      bindings.set(n, value);
      return true;
    }
    case "Vector": {
      if (!Array.isArray(value) || value.length !== pattern.items.length) {
        return false;
      }
      for (let i = 0; i < pattern.items.length; i++) {
        if (!matchPattern(pattern.items[i]!, value[i]!, bindings, sourceId)) {
          return false;
        }
      }
      return true;
    }
    case "Map": {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return false;
      }
      const rec = value as Readonly<Record<string, WorkflowValue>>;
      for (const [kExpr, vPat] of pattern.pairs) {
        let keyStr: string;
        if (kExpr._tag === "Str") {
          keyStr = stripKeyColon(kExpr.value);
        } else if (kExpr._tag === "Sym" && kExpr.name.startsWith(":")) {
          keyStr = stripKeyColon(kExpr.name);
        } else {
          throw new ConcreteEvalError(
            "unsupported-op",
            "Map pattern keys must be string or keyword literals.",
            "match",
            spanFromSExpr(kExpr, sourceId),
          );
        }
        const fieldVal = Object.prototype.hasOwnProperty.call(rec, keyStr)
          ? rec[keyStr]!
          : null;
        if (!matchPattern(vPat, fieldVal, bindings, sourceId)) {
          return false;
        }
      }
      return true;
    }
    case "List": {
      const head = pattern.items[0];
      if (!head || head._tag !== "Sym" || !/^[A-Z]/.test(head.name)) {
        throw new ConcreteEvalError(
          "unsupported-op",
          "Unsupported list pattern in match.",
          "match",
          spanFromSExpr(pattern, sourceId),
        );
      }
      const ctorName =
        head.name === "Option.Some"
          ? "Some"
          : head.name === "Option.None"
            ? "None"
            : head.name;
      const subPats = pattern.items.slice(1);
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return false;
      }
      const rec = value as Readonly<Record<string, WorkflowValue>>;
      if (rec["_tag"] !== ctorName) return false;
      if (subPats.length === 0) return true;
      if (subPats.length === 1) {
        if (Object.prototype.hasOwnProperty.call(rec, "value")) {
          return matchPattern(subPats[0]!, rec["value"]!, bindings, sourceId);
        }
        if (Array.isArray(rec["values"]) && rec["values"].length === 1) {
          return matchPattern(
            subPats[0]!,
            rec["values"][0]! as WorkflowValue,
            bindings,
            sourceId,
          );
        }
        return false;
      }
      if (!Array.isArray(rec["values"]) || rec["values"].length !== subPats.length) {
        return false;
      }
      for (let i = 0; i < subPats.length; i++) {
        if (
          !matchPattern(
            subPats[i]!,
            rec["values"][i]! as WorkflowValue,
            bindings,
            sourceId,
          )
        ) {
          return false;
        }
      }
      return true;
    }
    case "Set":
    case "Error":
      throw new ConcreteEvalError(
        "unsupported-op",
        `Unsupported pattern node: ${pattern._tag}`,
        "match",
        spanFromSExpr(pattern, sourceId),
      );
  }
}

function tryMatchPattern(
  pattern: SExpr,
  value: WorkflowValue,
  sourceId?: string,
): PatternMatchOutcome {
  const bindings = new Map<string, WorkflowValue>();
  const ok = matchPattern(pattern, value, bindings, sourceId);
  return ok ? { matched: true, bindings } : { matched: false };
}

// ---------------------------------------------------------------------------
// Pure / Totality & Free-Variable Helpers for Sound Simplification
// ---------------------------------------------------------------------------

/**
 * Conservatively returns true iff `expr` is guaranteed to evaluate without
 * throwing a runtime type/arities/unmatched error under any concrete
 * completion of its free variables.
 *
 * Used only to justify dropping unused `let` bindings or tautological `(= x x)`.
 */
function isGuaranteedTotal(expr: SExpr): boolean {
  switch (expr._tag) {
    case "Bool":
    case "Str":
      return true;
    case "Num":
      return Number.isSafeInteger(expr.value) && expr.numericKind !== "float";
    case "Sym":
      return true;
    case "Vector":
      return expr.items.every(isGuaranteedTotal);
    case "Map":
      return expr.pairs.every(
        ([k, v]) =>
          (k._tag === "Str" || (k._tag === "Sym" && k.name.startsWith(":"))) &&
          isGuaranteedTotal(v),
      );
    case "Set":
    case "Error":
      return false;
    case "List": {
      const head = expr.items[0];
      if (!head || head._tag !== "Sym") return false;
      const op = head.name;
      const args = expr.items.slice(1);
      switch (op) {
        case "not":
        case "nil?":
        case "some?":
        case "keys":
        case "vals":
        case "count":
        case "empty?":
          return args.length === 1 && isGuaranteedTotal(args[0]!);
        case "and":
        case "or":
        case "=":
          return args.every(isGuaranteedTotal);
        case "!=":
        case "not=":
        case "implies":
        case "contains?":
        case "includes?":
          return args.length === 2 && args.every(isGuaranteedTotal);
        case "if":
          return (
            (args.length === 2 || args.length === 3) &&
            args.every(isGuaranteedTotal)
          );
        case "get":
          return (
            (args.length === 2 || args.length === 3) &&
            args.every(isGuaranteedTotal)
          );
        case "Some":
        case "Option.Some":
          return args.length === 1 && isGuaranteedTotal(args[0]!);
        default:
          return false;
      }
    }
  }
}

function sexprStructurallyEqual(a: SExpr, b: SExpr): boolean {
  if (a._tag !== b._tag) return false;
  switch (a._tag) {
    case "Bool":
      return a.value === (b as typeof a).value;
    case "Str":
      return a.value === (b as typeof a).value;
    case "Num":
      return a.value === (b as typeof a).value && a.numericKind === (b as typeof a).numericKind;
    case "Sym":
      return a.name === (b as typeof a).name;
    case "Vector": {
      const bv = b as typeof a;
      return (
        a.items.length === bv.items.length &&
        a.items.every((item, i) => sexprStructurallyEqual(item, bv.items[i]!))
      );
    }
    case "List": {
      const bl = b as typeof a;
      return (
        a.items.length === bl.items.length &&
        a.items.every((item, i) => sexprStructurallyEqual(item, bl.items[i]!))
      );
    }
    case "Map": {
      const bm = b as typeof a;
      return (
        a.pairs.length === bm.pairs.length &&
        a.pairs.every(
          ([ak, av], i) =>
            sexprStructurallyEqual(ak, bm.pairs[i]![0]) &&
            sexprStructurallyEqual(av, bm.pairs[i]![1]),
        )
      );
    }
    case "Set":
    case "Error":
      return false;
  }
}

function referencesSymbol(expr: SExpr, target: string): boolean {
  switch (expr._tag) {
    case "Bool":
    case "Num":
    case "Str":
    case "Error":
      return false;
    case "Sym": {
      if (expr.name === target) return true;
      if (expr.name.includes(".")) {
        return expr.name.split(".")[0] === target;
      }
      return false;
    }
    case "Vector":
    case "Set":
      return expr.items.some((item) => referencesSymbol(item, target));
    case "Map":
      return expr.pairs.some(
        ([k, v]) => referencesSymbol(k, target) || referencesSymbol(v, target),
      );
    case "List": {
      const head = expr.items[0];
      if (head?._tag === "Sym" && head.name === "let") {
        const bindings = expr.items[1];
        if (bindings?._tag === "Vector" && bindings.items.length % 2 === 0) {
          for (let i = 0; i < bindings.items.length; i += 2) {
            const nameNode = bindings.items[i]!;
            const valNode = bindings.items[i + 1]!;
            if (referencesSymbol(valNode, target)) return true;
            if (nameNode._tag === "Sym" && nameNode.name === target) {
              // Shadowed for subsequent bindings and body
              return false;
            }
          }
          for (let i = 2; i < expr.items.length; i++) {
            if (referencesSymbol(expr.items[i]!, target)) return true;
          }
          return false;
        }
      }
      if (head?._tag === "Sym" && head.name === "fn") {
        const params = expr.items[1];
        if (params?._tag === "Vector") {
          for (const p of params.items) {
            if (p._tag === "Sym" && p.name === target) return false;
          }
          return expr.items[2] ? referencesSymbol(expr.items[2], target) : false;
        }
      }
      if (head?._tag === "Sym" && head.name === "match") {
        if (expr.items[1] && referencesSymbol(expr.items[1], target)) return true;
        for (let i = 2; i + 1 < expr.items.length; i += 2) {
          const pat = expr.items[i]!;
          const body = expr.items[i + 1]!;
          const bound = new Set<string>();
          collectPatternBoundNames(pat, bound);
          if (!bound.has(target) && referencesSymbol(body, target)) return true;
        }
        return false;
      }
      return expr.items.some((item) => referencesSymbol(item, target));
    }
  }
}

// ---------------------------------------------------------------------------
// Internal Result Construction Helpers
// ---------------------------------------------------------------------------

function knownResult(value: WorkflowValue, loc: Loc): PartialEvalResult {
  return {
    expr: valueToSExpr(value, loc),
    known: true,
    value,
    reasons: [],
  };
}

function residualResult(
  expr: SExpr,
  reasons: readonly UnknownReason[],
): PartialEvalResult {
  return {
    expr,
    known: false,
    reasons,
  };
}

function mergeReasons(
  ...groups: readonly (readonly UnknownReason[])[]
): readonly UnknownReason[] {
  const out: UnknownReason[] = [];
  for (const g of groups) {
    for (const r of g) {
      out.push(r);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Core 3-Valued Partial Evaluator
// ---------------------------------------------------------------------------

function partialEvalSymbol(
  expr: Extract<SExpr, { readonly _tag: "Sym" }>,
  env: PartialEnv,
  sourceId?: string,
): PartialEvalResult {
  const name = expr.name;
  if (name === "nil") return knownResult(null, expr.loc);
  if (name === "true") return knownResult(true, expr.loc);
  if (name === "false") return knownResult(false, expr.loc);
  if (name === "None" || name === "Option.None") {
    return knownResult(NONE, expr.loc);
  }
  if (name.startsWith(":")) return knownResult(name, expr.loc);

  const direct = env.bindings.get(name);
  if (direct !== undefined) {
    if (direct._tag === "Known") {
      return knownResult(direct.value, expr.loc);
    }
    return residualResult(expr, [
      {
        kind: "missing-binding",
        message: direct.reason ?? `Binding "${name}" is unknown.`,
        symbol: name,
        span: spanFromSExpr(expr, sourceId),
      },
    ]);
  }

  // Dotted field access: `state.revision`, `ev.worker`, etc.
  if (name.includes(".")) {
    const parts = name.split(".");
    const root = parts[0]!;
    const rootBinding = env.bindings.get(root);
    if (rootBinding && rootBinding._tag === "Known") {
      let current: WorkflowValue = rootBinding.value;
      for (let i = 1; i < parts.length; i++) {
        if (current === null || typeof current !== "object" || Array.isArray(current)) {
          return knownResult(null, expr.loc);
        }
        const field = parts[i]!;
        const rec = current as Readonly<Record<string, WorkflowValue>>;
        current = Object.prototype.hasOwnProperty.call(rec, field)
          ? rec[field]!
          : null;
      }
      return knownResult(current, expr.loc);
    }
    return residualResult(expr, [
      {
        kind: "missing-binding",
        message:
          rootBinding?._tag === "Unknown" && rootBinding.reason
            ? rootBinding.reason
            : `Missing binding "${root}" for dotted access "${name}".`,
        symbol: root,
        span: spanFromSExpr(expr, sourceId),
      },
    ]);
  }

  return residualResult(expr, [
    {
      kind: "missing-binding",
      message: `Missing binding "${name}".`,
      symbol: name,
      span: spanFromSExpr(expr, sourceId),
    },
  ]);
}

function partialEvalFnNode(
  fnExpr: SExpr,
  env: PartialEnv,
  sourceId?: string,
): { readonly expr: SExpr; readonly reasons: readonly UnknownReason[] } {
  if (
    fnExpr._tag !== "List" ||
    fnExpr.items[0]?._tag !== "Sym" ||
    fnExpr.items[0].name !== "fn" ||
    fnExpr.items.length !== 3 ||
    fnExpr.items[1]?._tag !== "Vector"
  ) {
    return {
      expr: fnExpr,
      reasons: [
        {
          kind: "unsupported-op",
          operation: "fn",
          message: "Expected inline (fn [param ...] body) expression.",
          span: spanFromSExpr(fnExpr, sourceId),
        },
      ],
    };
  }
  const paramsVec = fnExpr.items[1];
  const body = fnExpr.items[2]!;
  let bodyEnv = env;
  for (const p of paramsVec.items) {
    if (p._tag === "Sym") {
      bodyEnv = bindUnknown(bodyEnv, p.name, `Lambda parameter "${p.name}".`);
    }
  }
  const rBody = partialEvalNode(body, bodyEnv, sourceId);
  return {
    expr: List([fnExpr.items[0], paramsVec, rBody.expr], fnExpr.loc),
    reasons: rBody.reasons,
  };
}

function partialEvalLambdaCall(
  fnExpr: SExpr,
  argValues: readonly WorkflowValue[],
  env: PartialEnv,
  sourceId?: string,
): PartialEvalResult {
  if (
    fnExpr._tag !== "List" ||
    fnExpr.items[0]?._tag !== "Sym" ||
    fnExpr.items[0].name !== "fn" ||
    fnExpr.items.length !== 3 ||
    fnExpr.items[1]?._tag !== "Vector"
  ) {
    return residualResult(fnExpr, [
      {
        kind: "unsupported-op",
        operation: "fn",
        message: "Collection combinator expects an inline (fn [x] body) expression.",
        span: spanFromSExpr(fnExpr, sourceId),
      },
    ]);
  }
  const paramsVec = fnExpr.items[1];
  const body = fnExpr.items[2]!;
  let callEnv = env;
  for (let i = 0; i < paramsVec.items.length; i++) {
    const p = paramsVec.items[i]!;
    if (p._tag === "Sym") {
      callEnv = bindKnown(callEnv, p.name, argValues[i] ?? null);
    }
  }
  return partialEvalNode(body, callEnv, sourceId);
}

function partialEvalNode(
  expr: SExpr,
  env: PartialEnv,
  sourceId?: string,
): PartialEvalResult {
  switch (expr._tag) {
    case "Bool":
      return knownResult(expr.value, expr.loc);
    case "Str":
      return knownResult(expr.value, expr.loc);
    case "Num":
      if (!Number.isSafeInteger(expr.value) || expr.numericKind === "float") {
        return residualResult(expr, [
          {
            kind: "unsupported-op",
            operation: String(expr.value),
            message:
              "Floating-point or non-safe-integer literals are outside the decidable subset.",
            span: spanFromSExpr(expr, sourceId),
          },
        ]);
      }
      return knownResult(expr.value, expr.loc);
    case "Sym":
      return partialEvalSymbol(expr, env, sourceId);
    case "Vector": {
      const results = expr.items.map((item) => partialEvalNode(item, env, sourceId));
      if (results.every((r) => r.known)) {
        return knownResult(
          results.map((r) => r.value!),
          expr.loc,
        );
      }
      return residualResult(
        Vector(
          results.map((r) => r.expr),
          expr.loc,
        ),
        mergeReasons(...results.map((r) => r.reasons)),
      );
    }
    case "Map": {
      const kResults: PartialEvalResult[] = [];
      const vResults: PartialEvalResult[] = [];
      let allKnown = true;
      const extraReasons: UnknownReason[] = [];

      for (const [kExpr, vExpr] of expr.pairs) {
        const kr = partialEvalNode(kExpr, env, sourceId);
        const vr = partialEvalNode(vExpr, env, sourceId);
        kResults.push(kr);
        vResults.push(vr);
        if (!kr.known || !vr.known) {
          allKnown = false;
        } else if (typeof kr.value !== "string") {
          allKnown = false;
          extraReasons.push({
            kind: "type-error",
            operation: "map-key",
            message: `Map keys must evaluate to strings or keywords, got ${typeof kr.value}.`,
            span: spanFromSExpr(kExpr, sourceId),
          });
        }
      }

      if (allKnown) {
        const out: Record<string, WorkflowValue> = {};
        for (let i = 0; i < kResults.length; i++) {
          const kVal = kResults[i]!.value as string;
          out[stripKeyColon(kVal)] = vResults[i]!.value!;
        }
        return knownResult(out, expr.loc);
      }

      const pairs: (readonly [SExpr, SExpr])[] = kResults.map(
        (kr, i) => [kr.expr, vResults[i]!.expr] as const,
      );
      return residualResult(
        SMap(pairs, expr.loc),
        mergeReasons(
          ...kResults.map((r) => r.reasons),
          ...vResults.map((r) => r.reasons),
          extraReasons,
        ),
      );
    }
    case "Set":
      return residualResult(expr, [
        {
          kind: "unsupported-op",
          operation: "set-literal",
          message: "Set literals are outside the pure decidable expression subset.",
          span: spanFromSExpr(expr, sourceId),
        },
      ]);
    case "Error":
      return residualResult(expr, [
        {
          kind: "parse-error",
          message: expr.message,
          span: spanFromSExpr(expr, sourceId),
        },
      ]);
    case "List": {
      if (expr.items.length === 0) {
        return residualResult(expr, [
          {
            kind: "unsupported-op",
            operation: "()",
            message: "Empty list call is not valid in the decidable subset.",
            span: spanFromSExpr(expr, sourceId),
          },
        ]);
      }
      const head = expr.items[0]!;
      if (head._tag !== "Sym") {
        return residualResult(expr, [
          {
            kind: "unsupported-op",
            operation: head._tag,
            message: "Dynamic call target is outside the pure decidable subset.",
            span: spanFromSExpr(expr, sourceId),
          },
        ]);
      }
      const op = head.name;
      const args = expr.items.slice(1);
      const span = spanFromSExpr(expr, sourceId);

      if (!PARTIAL_EVAL_SUPPORTED_OPS.has(op)) {
        return residualResult(expr, [
          {
            kind: "unsupported-op",
            operation: op,
            message: `Unsupported operation "${op}" is outside the pure decidable subset.`,
            span,
          },
        ]);
      }

      switch (op) {
        case "Some":
        case "Option.Some": {
          if (args.length !== 1) {
            return residualResult(expr, [
              {
                kind: "type-error",
                operation: op,
                message: `${op} expects exactly 1 argument.`,
                span,
              },
            ]);
          }
          const inner = partialEvalNode(args[0]!, env, sourceId);
          if (inner.known) {
            return knownResult(some(inner.value!), expr.loc);
          }
          return residualResult(List([head, inner.expr], expr.loc), inner.reasons);
        }

        case "not": {
          if (args.length !== 1) {
            return residualResult(expr, [
              {
                kind: "type-error",
                operation: "not",
                message: "not expects exactly 1 argument.",
                span,
              },
            ]);
          }
          const inner = partialEvalNode(args[0]!, env, sourceId);
          if (inner.known) {
            return knownResult(!isTruthy(inner.value!), expr.loc);
          }
          return residualResult(List([head, inner.expr], expr.loc), inner.reasons);
        }

        case "and": {
          if (args.length === 0) return knownResult(true, expr.loc);
          const kept: SExpr[] = [];
          const reasons: UnknownReason[] = [];

          for (let i = 0; i < args.length; i++) {
            const isLast = i === args.length - 1;
            const res = partialEvalNode(args[i]!, env, sourceId);
            if (res.known) {
              if (!isTruthy(res.value!)) {
                // Short-circuit: falsy value stops evaluation immediately.
                if (kept.length === 0) {
                  return knownResult(res.value!, expr.loc);
                }
                // Earlier unknown args exist: keep them + this falsy stopper, drop dead tail.
                kept.push(res.expr);
                break;
              }
              // Known truthy value: drop unless it is the last argument.
              if (isLast) {
                if (kept.length === 0) {
                  return knownResult(res.value!, expr.loc);
                }
                kept.push(res.expr);
              }
            } else {
              kept.push(res.expr);
              reasons.push(...res.reasons);
            }
          }

          if (kept.length === 0) return knownResult(true, expr.loc);
          if (kept.length === 1) return residualResult(kept[0]!, reasons);
          return residualResult(List([head, ...kept], expr.loc), reasons);
        }

        case "or": {
          if (args.length === 0) return knownResult(false, expr.loc);
          const kept: SExpr[] = [];
          const reasons: UnknownReason[] = [];

          for (let i = 0; i < args.length; i++) {
            const isLast = i === args.length - 1;
            const res = partialEvalNode(args[i]!, env, sourceId);
            if (res.known) {
              if (isTruthy(res.value!)) {
                // Short-circuit: truthy value stops evaluation immediately.
                if (kept.length === 0) {
                  return knownResult(res.value!, expr.loc);
                }
                // Earlier unknown args exist: keep them + this truthy stopper, drop dead tail.
                kept.push(res.expr);
                break;
              }
              // Known falsy value: drop unless it is the last argument.
              if (isLast) {
                if (kept.length === 0) {
                  return knownResult(res.value!, expr.loc);
                }
                kept.push(res.expr);
              }
            } else {
              kept.push(res.expr);
              reasons.push(...res.reasons);
            }
          }

          if (kept.length === 0) return knownResult(false, expr.loc);
          if (kept.length === 1) return residualResult(kept[0]!, reasons);
          return residualResult(List([head, ...kept], expr.loc), reasons);
        }

        case "implies": {
          if (args.length !== 2) {
            return residualResult(expr, [
              {
                kind: "type-error",
                operation: "implies",
                message: "implies expects exactly 2 arguments.",
                span,
              },
            ]);
          }
          const premise = partialEvalNode(args[0]!, env, sourceId);
          if (premise.known) {
            if (!isTruthy(premise.value!)) {
              // Short-circuit: false premise => true regardless of consequent.
              return knownResult(true, expr.loc);
            }
            const consequent = partialEvalNode(args[1]!, env, sourceId);
            if (consequent.known) {
              return knownResult(isTruthy(consequent.value!), expr.loc);
            }
            return residualResult(
              List([head, Bool(true, premise.expr.loc), consequent.expr], expr.loc),
              consequent.reasons,
            );
          }
          const consequent = partialEvalNode(args[1]!, env, sourceId);
          return residualResult(
            List([head, premise.expr, consequent.expr], expr.loc),
            mergeReasons(premise.reasons, consequent.reasons),
          );
        }

        case "if": {
          if (args.length < 2 || args.length > 3) {
            return residualResult(expr, [
              {
                kind: "type-error",
                operation: "if",
                message: "if expects 2 or 3 arguments.",
                span,
              },
            ]);
          }
          const condRes = partialEvalNode(args[0]!, env, sourceId);
          if (condRes.known) {
            if (isTruthy(condRes.value!)) {
              return partialEvalNode(args[1]!, env, sourceId);
            }
            return args[2]
              ? partialEvalNode(args[2], env, sourceId)
              : knownResult(null, expr.loc);
          }
          const thenRes = partialEvalNode(args[1]!, env, sourceId);
          const elseRes = args[2]
            ? partialEvalNode(args[2], env, sourceId)
            : undefined;
          const items: SExpr[] = elseRes
            ? [head, condRes.expr, thenRes.expr, elseRes.expr]
            : [head, condRes.expr, thenRes.expr];
          return residualResult(
            List(items, expr.loc),
            mergeReasons(
              condRes.reasons,
              thenRes.reasons,
              elseRes ? elseRes.reasons : [],
            ),
          );
        }

        case "cond": {
          if (args.length % 2 !== 0) {
            return residualResult(expr, [
              {
                kind: "type-error",
                operation: "cond",
                message: "cond requires an even number of test/branch expressions.",
                span,
              },
            ]);
          }
          const keptClauses: SExpr[] = [];
          const reasons: UnknownReason[] = [];

          for (let i = 0; i + 1 < args.length; i += 2) {
            const testExpr = args[i]!;
            const branchExpr = args[i + 1]!;
            if (testExpr._tag === "Sym" && testExpr.name === ":else") {
              const branchRes = partialEvalNode(branchExpr, env, sourceId);
              if (keptClauses.length === 0) {
                return branchRes;
              }
              keptClauses.push(testExpr, branchRes.expr);
              reasons.push(...branchRes.reasons);
              break;
            }
            const testRes = partialEvalNode(testExpr, env, sourceId);
            if (testRes.known) {
              if (isTruthy(testRes.value!)) {
                const branchRes = partialEvalNode(branchExpr, env, sourceId);
                if (keptClauses.length === 0) {
                  return branchRes;
                }
                keptClauses.push(Sym(":else", testExpr.loc), branchRes.expr);
                reasons.push(...branchRes.reasons);
                break;
              }
              // Known falsy test: drop this dead clause.
              continue;
            }
            const branchRes = partialEvalNode(branchExpr, env, sourceId);
            keptClauses.push(testRes.expr, branchRes.expr);
            reasons.push(...testRes.reasons, ...branchRes.reasons);
          }

          if (keptClauses.length === 0) {
            return knownResult(null, expr.loc);
          }
          return residualResult(List([head, ...keptClauses], expr.loc), reasons);
        }

        case "let": {
          const bindingsNode = args[0];
          if (
            !bindingsNode ||
            bindingsNode._tag !== "Vector" ||
            bindingsNode.items.length % 2 !== 0
          ) {
            return residualResult(expr, [
              {
                kind: "type-error",
                operation: "let",
                message: "let requires an even-length binding vector [name expr ...].",
                span,
              },
            ]);
          }
          let localEnv = env;
          const allPairs: {
            readonly nameNode: Extract<SExpr, { readonly _tag: "Sym" }>;
            readonly valExpr: SExpr;
            readonly isKnown: boolean;
            readonly reasons: readonly UnknownReason[];
          }[] = [];

          for (let i = 0; i < bindingsNode.items.length; i += 2) {
            const nameNode = bindingsNode.items[i]!;
            const valNode = bindingsNode.items[i + 1]!;
            if (nameNode._tag !== "Sym") {
              return residualResult(expr, [
                {
                  kind: "type-error",
                  operation: "let",
                  message: "let binding names must be plain symbols.",
                  span: spanFromSExpr(nameNode, sourceId),
                },
              ]);
            }
            const valRes = partialEvalNode(valNode, localEnv, sourceId);
            if (valRes.known) {
              localEnv = bindKnown(localEnv, nameNode.name, valRes.value!);
              allPairs.push({
                nameNode,
                valExpr: valRes.expr,
                isKnown: true,
                reasons: [],
              });
            } else {
              localEnv = bindUnknown(
                localEnv,
                nameNode.name,
                `Local let binding "${nameNode.name}" depends on unknown values.`,
              );
              allPairs.push({
                nameNode,
                valExpr: valRes.expr,
                isKnown: false,
                reasons: valRes.reasons,
              });
            }
          }

          const bodyExprs = args.slice(1);
          if (bodyExprs.length === 0) {
            const kept = allPairs.filter(
              (p) => !p.isKnown && !isGuaranteedTotal(p.valExpr),
            );
            if (kept.length === 0) return knownResult(null, expr.loc);
            return residualResult(
              List(
                [
                  head,
                  Vector(
                    kept.flatMap((p) => [p.nameNode, p.valExpr]),
                    bindingsNode.loc,
                  ),
                ],
                expr.loc,
              ),
              mergeReasons(...kept.map((p) => p.reasons)),
            );
          }

          const bodyResults = bodyExprs.map((b) =>
            partialEvalNode(b, localEnv, sourceId),
          );
          const lastBody = bodyResults[bodyResults.length - 1]!;
          const keptBodies: SExpr[] = [];
          const bodyReasons: UnknownReason[] = [];
          for (let i = 0; i < bodyResults.length; i++) {
            const br = bodyResults[i]!;
            const isLast = i === bodyResults.length - 1;
            if (isLast || !br.known) {
              keptBodies.push(br.expr);
              bodyReasons.push(...br.reasons);
            }
          }

          // Prune unused bindings that are guaranteed total (backward pass).
          // Known bindings are normally inlined, so they are dropped unless
          // still referenced free (e.g. inside an un-traversed unsupported op).
          const keptPairs: typeof allPairs = [];
          const liveTargets: SExpr[] = [...keptBodies];
          for (let i = allPairs.length - 1; i >= 0; i--) {
            const pair = allPairs[i]!;
            const isUsed = liveTargets.some((t) =>
              referencesSymbol(t, pair.nameNode.name),
            );
            if (isUsed || (!pair.isKnown && !isGuaranteedTotal(pair.valExpr))) {
              keptPairs.unshift(pair);
              liveTargets.push(pair.valExpr);
            }
          }

          if (keptPairs.length === 0 && keptBodies.length === 1) {
            return lastBody;
          }

          if (keptPairs.length === 0) {
            return residualResult(
              List([head, Vector([], bindingsNode.loc), ...keptBodies], expr.loc),
              bodyReasons,
            );
          }

          return residualResult(
            List(
              [
                head,
                Vector(
                  keptPairs.flatMap((p) => [p.nameNode, p.valExpr]),
                  bindingsNode.loc,
                ),
                ...keptBodies,
              ],
              expr.loc,
            ),
            mergeReasons(...keptPairs.map((p) => p.reasons), bodyReasons),
          );
        }

        case "match": {
          if (args.length < 3 || (args.length - 1) % 2 !== 0) {
            return residualResult(expr, [
              {
                kind: "type-error",
                operation: "match",
                message: "match requires a scrutinee followed by pattern/body pairs.",
                span,
              },
            ]);
          }
          const scrutineeRes = partialEvalNode(args[0]!, env, sourceId);

          // Case 1: Known scrutinee — select the first matching arm directly.
          if (scrutineeRes.known) {
            const sv = scrutineeRes.value!;
            for (let i = 1; i + 1 < args.length; i += 2) {
              const pat = args[i]!;
              const body = args[i + 1]!;
              let outcome: PatternMatchOutcome;
              try {
                outcome = tryMatchPattern(pat, sv, sourceId);
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                return residualResult(
                  List([head, scrutineeRes.expr, ...args.slice(1)], expr.loc),
                  [
                    {
                      kind: "unsupported-op",
                      operation: "match",
                      message: msg,
                      span: spanFromSExpr(pat, sourceId),
                    },
                  ],
                );
              }
              if (outcome.matched) {
                let armEnv = env;
                for (const [k, v] of outcome.bindings) {
                  armEnv = bindKnown(armEnv, k, v);
                }
                return partialEvalNode(body, armEnv, sourceId);
              }
            }
            return residualResult(
              List([head, scrutineeRes.expr, ...args.slice(1)], expr.loc),
              [
                {
                  kind: "unmatched-pattern",
                  operation: "match",
                  message: "No match pattern matched the known scrutinee value.",
                  span,
                },
              ],
            );
          }

          // Case 2: Residual scrutinee with known constructor shape `(Some u)`.
          const isResidualSome =
            scrutineeRes.expr._tag === "List" &&
            scrutineeRes.expr.items.length === 2 &&
            scrutineeRes.expr.items[0]?._tag === "Sym" &&
            (scrutineeRes.expr.items[0].name === "Some" ||
              scrutineeRes.expr.items[0].name === "Option.Some");

          const residualArms: SExpr[] = [];
          const reasons: UnknownReason[] = [...scrutineeRes.reasons];

          for (let i = 1; i + 1 < args.length; i += 2) {
            const pat = args[i]!;
            const body = args[i + 1]!;

            if (isResidualSome) {
              // `None` pattern can never match `(Some u)`.
              if (
                pat._tag === "Sym" &&
                (pat.name === "None" || pat.name === "Option.None")
              ) {
                continue;
              }
              // `(Some x)` with irrefutable subpattern `x` definitely matches!
              if (
                residualArms.length === 0 &&
                pat._tag === "List" &&
                pat.items.length === 2 &&
                pat.items[0]?._tag === "Sym" &&
                (pat.items[0].name === "Some" || pat.items[0].name === "Option.Some") &&
                isIrrefutablePattern(pat.items[1]!)
              ) {
                const subPat = pat.items[1]! as Extract<SExpr, { readonly _tag: "Sym" }>;
                const innerExpr = (scrutineeRes.expr as Extract<SExpr, { readonly _tag: "List" }>).items[1]!;
                if (subPat.name === "_") {
                  // Only safe to drop innerExpr if it's guaranteed total
                  if (isGuaranteedTotal(innerExpr)) {
                    return partialEvalNode(body, env, sourceId);
                  }
                } else {
                  const loweredLet = List(
                    [Sym("let", expr.loc), Vector([subPat, innerExpr], pat.loc), body],
                    expr.loc,
                  );
                  return partialEvalNode(loweredLet, env, sourceId);
                }
              }
            }

            const boundNames = new Set<string>();
            collectPatternBoundNames(pat, boundNames);
            let armEnv = env;
            for (const name of boundNames) {
              armEnv = bindUnknown(
                armEnv,
                name,
                `Pattern binding "${name}" from unknown match scrutinee.`,
              );
            }
            const rBody = partialEvalNode(body, armEnv, sourceId);
            residualArms.push(pat, rBody.expr);
            reasons.push(...rBody.reasons);

            if (isIrrefutablePattern(pat)) {
              // Any arms after a catch-all are unreachable.
              break;
            }
          }

          return residualResult(
            List([head, scrutineeRes.expr, ...residualArms], expr.loc),
            reasons,
          );
        }

        case "=": {
          if (args.length < 2) return knownResult(true, expr.loc);
          const first = partialEvalNode(args[0]!, env, sourceId);
          const restResults: PartialEvalResult[] = [];

          if (first.known) {
            let allKnown = true;
            for (let i = 1; i < args.length; i++) {
              const r = partialEvalNode(args[i]!, env, sourceId);
              if (r.known) {
                if (!valuesEqual(first.value!, r.value!)) {
                  // If no prior unknown args, left-to-right short-circuits to false!
                  if (allKnown) {
                    return knownResult(false, expr.loc);
                  }
                }
              } else {
                allKnown = false;
              }
              restResults.push(r);
            }
            if (allKnown) {
              return knownResult(true, expr.loc);
            }
            return residualResult(
              List([head, first.expr, ...restResults.map((r) => r.expr)], expr.loc),
              mergeReasons(...restResults.map((r) => r.reasons)),
            );
          }

          for (let i = 1; i < args.length; i++) {
            restResults.push(partialEvalNode(args[i]!, env, sourceId));
          }
          // Reflexivity: (= x x) is true when x is guaranteed total.
          if (
            args.length === 2 &&
            isGuaranteedTotal(first.expr) &&
            sexprStructurallyEqual(first.expr, restResults[0]!.expr)
          ) {
            return knownResult(true, expr.loc);
          }
          return residualResult(
            List([head, first.expr, ...restResults.map((r) => r.expr)], expr.loc),
            mergeReasons(first.reasons, ...restResults.map((r) => r.reasons)),
          );
        }

        case "!=":
        case "not=": {
          if (args.length !== 2) {
            return residualResult(expr, [
              {
                kind: "type-error",
                operation: op,
                message: `${op} requires exactly 2 arguments.`,
                span,
              },
            ]);
          }
          const a = partialEvalNode(args[0]!, env, sourceId);
          const b = partialEvalNode(args[1]!, env, sourceId);
          if (a.known && b.known) {
            return knownResult(!valuesEqual(a.value!, b.value!), expr.loc);
          }
          if (
            isGuaranteedTotal(a.expr) &&
            sexprStructurallyEqual(a.expr, b.expr)
          ) {
            return knownResult(false, expr.loc);
          }
          return residualResult(
            List([head, a.expr, b.expr], expr.loc),
            mergeReasons(a.reasons, b.reasons),
          );
        }

        case "<":
        case "<=":
        case ">":
        case ">=": {
          if (args.length !== 2) {
            return residualResult(expr, [
              {
                kind: "type-error",
                operation: op,
                message: `${op} requires exactly 2 arguments.`,
                span,
              },
            ]);
          }
          const a = partialEvalNode(args[0]!, env, sourceId);
          const b = partialEvalNode(args[1]!, env, sourceId);
          if (a.known && b.known) {
            if (typeof a.value !== "number" || typeof b.value !== "number") {
              return residualResult(List([head, a.expr, b.expr], expr.loc), [
                {
                  kind: "type-error",
                  operation: op,
                  message: `${op} requires integer operands.`,
                  span,
                },
              ]);
            }
            if (op === "<") return knownResult(a.value < b.value, expr.loc);
            if (op === "<=") return knownResult(a.value <= b.value, expr.loc);
            if (op === ">") return knownResult(a.value > b.value, expr.loc);
            return knownResult(a.value >= b.value, expr.loc);
          }
          const typeReasons: UnknownReason[] = [];
          if (a.known && typeof a.value !== "number") {
            typeReasons.push({
              kind: "type-error",
              operation: op,
              message: `${op} requires integer operands.`,
              span,
            });
          }
          if (b.known && typeof b.value !== "number") {
            typeReasons.push({
              kind: "type-error",
              operation: op,
              message: `${op} requires integer operands.`,
              span,
            });
          }
          return residualResult(
            List([head, a.expr, b.expr], expr.loc),
            mergeReasons(a.reasons, b.reasons, typeReasons),
          );
        }

        case "+": {
          const results = args.map((arg) => partialEvalNode(arg, env, sourceId));
          const typeReasons: UnknownReason[] = [];
          let knownSum = 0;
          let hasKnownNum = false;
          const unknowns: SExpr[] = [];
          let hasTypeError = false;

          for (const r of results) {
            if (r.known) {
              if (typeof r.value !== "number" || !Number.isSafeInteger(r.value)) {
                hasTypeError = true;
                typeReasons.push({
                  kind: "type-error",
                  operation: "+",
                  message: "+ requires safe integer operands.",
                  span,
                });
              } else {
                knownSum += r.value;
                hasKnownNum = true;
              }
            } else {
              unknowns.push(r.expr);
            }
          }

          if (hasTypeError) {
            return residualResult(
              List([head, ...results.map((r) => r.expr)], expr.loc),
              mergeReasons(...results.map((r) => r.reasons), typeReasons),
            );
          }
          if (!Number.isSafeInteger(knownSum)) {
            return residualResult(
              List([head, ...results.map((r) => r.expr)], expr.loc),
              [
                ...mergeReasons(...results.map((r) => r.reasons)),
                {
                  kind: "type-error",
                  operation: "+",
                  message: "+ overflowed safe integer range.",
                  span,
                },
              ],
            );
          }
          if (unknowns.length === 0) {
            return knownResult(knownSum, expr.loc);
          }
          // Fold all known constants into a single constant operand while preserving
          // runtime type-checking on unknown operands.
          const foldedArgs: SExpr[] = hasKnownNum
            ? [...unknowns, Num(knownSum, expr.loc, "int")]
            : unknowns;
          return residualResult(
            List([head, ...foldedArgs], expr.loc),
            mergeReasons(...results.map((r) => r.reasons)),
          );
        }

        case "-": {
          if (args.length === 0) {
            return residualResult(expr, [
              {
                kind: "type-error",
                operation: "-",
                message: "- requires at least 1 argument.",
                span,
              },
            ]);
          }
          const results = args.map((arg) => partialEvalNode(arg, env, sourceId));
          const typeReasons: UnknownReason[] = [];
          let hasTypeError = false;
          for (const r of results) {
            if (r.known && (typeof r.value !== "number" || !Number.isSafeInteger(r.value))) {
              hasTypeError = true;
              typeReasons.push({
                kind: "type-error",
                operation: "-",
                message: "- requires safe integer operands.",
                span,
              });
            }
          }
          if (hasTypeError) {
            return residualResult(
              List([head, ...results.map((r) => r.expr)], expr.loc),
              mergeReasons(...results.map((r) => r.reasons), typeReasons),
            );
          }
          if (results.every((r) => r.known)) {
            const nums = results.map((r) => r.value as number);
            const val =
              nums.length === 1
                ? -nums[0]!
                : nums.slice(1).reduce((acc, n) => acc - n, nums[0]!);
            if (!Number.isSafeInteger(val)) {
              return residualResult(
                List([head, ...results.map((r) => r.expr)], expr.loc),
                [
                  {
                    kind: "type-error",
                    operation: "-",
                    message: "- overflowed safe integer range.",
                    span,
                  },
                ],
              );
            }
            return knownResult(val, expr.loc);
          }
          return residualResult(
            List([head, ...results.map((r) => r.expr)], expr.loc),
            mergeReasons(...results.map((r) => r.reasons)),
          );
        }

        case "nil?": {
          if (args.length !== 1) {
            return residualResult(expr, [
              { kind: "type-error", operation: "nil?", message: "nil? expects 1 argument.", span },
            ]);
          }
          const a = partialEvalNode(args[0]!, env, sourceId);
          if (a.known) return knownResult(a.value === null, expr.loc);
          return residualResult(List([head, a.expr], expr.loc), a.reasons);
        }

        case "some?": {
          if (args.length !== 1) {
            return residualResult(expr, [
              { kind: "type-error", operation: "some?", message: "some? expects 1 argument.", span },
            ]);
          }
          const a = partialEvalNode(args[0]!, env, sourceId);
          if (a.known) return knownResult(a.value !== null, expr.loc);
          return residualResult(List([head, a.expr], expr.loc), a.reasons);
        }

        case "get": {
          if (args.length < 2 || args.length > 3) {
            return residualResult(expr, [
              { kind: "type-error", operation: "get", message: "get expects 2 or 3 arguments.", span },
            ]);
          }
          const target = partialEvalNode(args[0]!, env, sourceId);
          const key = partialEvalNode(args[1]!, env, sourceId);
          const fallback = args[2] ? partialEvalNode(args[2], env, sourceId) : undefined;
          if (target.known && key.known && (!fallback || fallback.known)) {
            const fbVal = fallback ? fallback.value! : null;
            const tv = target.value!;
            const kv = key.value!;
            if (tv === null || typeof tv !== "object") {
              return knownResult(fbVal, expr.loc);
            }
            if (Array.isArray(tv)) {
              if (typeof kv === "number" && kv >= 0 && kv < tv.length) {
                return knownResult(tv[kv]!, expr.loc);
              }
              return knownResult(fbVal, expr.loc);
            }
            if (typeof kv !== "string") return knownResult(fbVal, expr.loc);
            const field = stripKeyColon(kv);
            const rec = tv as Readonly<Record<string, WorkflowValue>>;
            return knownResult(
              Object.prototype.hasOwnProperty.call(rec, field) ? rec[field]! : fbVal,
              expr.loc,
            );
          }
          const items = fallback
            ? [head, target.expr, key.expr, fallback.expr]
            : [head, target.expr, key.expr];
          return residualResult(
            List(items, expr.loc),
            mergeReasons(target.reasons, key.reasons, fallback ? fallback.reasons : []),
          );
        }

        case "assoc": {
          if (args.length < 1 || (args.length - 1) % 2 !== 0) {
            return residualResult(expr, [
              { kind: "type-error", operation: "assoc", message: "assoc expects target and key/value pairs.", span },
            ]);
          }
          const results = args.map((a) => partialEvalNode(a, env, sourceId));
          if (results.every((r) => r.known)) {
            const target = results[0]!.value!;
            const base: Record<string, WorkflowValue> =
              target !== null && typeof target === "object" && !Array.isArray(target)
                ? { ...(target as Record<string, WorkflowValue>) }
                : {};
            for (let i = 1; i + 1 < results.length; i += 2) {
              const k = results[i]!.value!;
              const v = results[i + 1]!.value!;
              if (typeof k !== "string") {
                return residualResult(
                  List([head, ...results.map((r) => r.expr)], expr.loc),
                  [
                    {
                      kind: "type-error",
                      operation: "assoc",
                      message: "assoc key must be a string or keyword.",
                      span,
                    },
                  ],
                );
              }
              base[stripKeyColon(k)] = v;
            }
            return knownResult(base, expr.loc);
          }
          return residualResult(
            List([head, ...results.map((r) => r.expr)], expr.loc),
            mergeReasons(...results.map((r) => r.reasons)),
          );
        }

        case "dissoc": {
          if (args.length < 1) {
            return residualResult(expr, [
              { kind: "type-error", operation: "dissoc", message: "dissoc expects at least 1 argument.", span },
            ]);
          }
          const results = args.map((a) => partialEvalNode(a, env, sourceId));
          if (results.every((r) => r.known)) {
            const target = results[0]!.value!;
            if (target === null || typeof target !== "object" || Array.isArray(target)) {
              return knownResult(target, expr.loc);
            }
            const copy: Record<string, WorkflowValue> = {
              ...(target as Record<string, WorkflowValue>),
            };
            for (let i = 1; i < results.length; i++) {
              const k = results[i]!.value!;
              if (typeof k === "string") {
                delete copy[stripKeyColon(k)];
              }
            }
            return knownResult(copy, expr.loc);
          }
          return residualResult(
            List([head, ...results.map((r) => r.expr)], expr.loc),
            mergeReasons(...results.map((r) => r.reasons)),
          );
        }

        case "contains?": {
          if (args.length !== 2) {
            return residualResult(expr, [
              { kind: "type-error", operation: "contains?", message: "contains? expects 2 arguments.", span },
            ]);
          }
          const coll = partialEvalNode(args[0]!, env, sourceId);
          const key = partialEvalNode(args[1]!, env, sourceId);
          if (coll.known && key.known) {
            const cv = coll.value!;
            const kv = key.value!;
            if (cv === null || typeof cv !== "object") return knownResult(false, expr.loc);
            if (Array.isArray(cv)) {
              return knownResult(cv.some((item) => valuesEqual(item, kv)), expr.loc);
            }
            if (typeof kv !== "string") return knownResult(false, expr.loc);
            return knownResult(
              Object.prototype.hasOwnProperty.call(cv, stripKeyColon(kv)),
              expr.loc,
            );
          }
          return residualResult(
            List([head, coll.expr, key.expr], expr.loc),
            mergeReasons(coll.reasons, key.reasons),
          );
        }

        case "includes?": {
          if (args.length !== 2) {
            return residualResult(expr, [
              { kind: "type-error", operation: "includes?", message: "includes? expects 2 arguments.", span },
            ]);
          }
          const coll = partialEvalNode(args[0]!, env, sourceId);
          const item = partialEvalNode(args[1]!, env, sourceId);
          if (coll.known && item.known) {
            const cv = coll.value!;
            if (!Array.isArray(cv)) return knownResult(false, expr.loc);
            return knownResult(cv.some((el) => valuesEqual(el, item.value!)), expr.loc);
          }
          return residualResult(
            List([head, coll.expr, item.expr], expr.loc),
            mergeReasons(coll.reasons, item.reasons),
          );
        }

        case "keys": {
          if (args.length !== 1) {
            return residualResult(expr, [
              { kind: "type-error", operation: "keys", message: "keys expects 1 argument.", span },
            ]);
          }
          const target = partialEvalNode(args[0]!, env, sourceId);
          if (target.known) {
            const tv = target.value!;
            if (tv === null || typeof tv !== "object" || Array.isArray(tv)) {
              return knownResult([], expr.loc);
            }
            return knownResult(Object.keys(tv).sort(), expr.loc);
          }
          return residualResult(List([head, target.expr], expr.loc), target.reasons);
        }

        case "vals": {
          if (args.length !== 1) {
            return residualResult(expr, [
              { kind: "type-error", operation: "vals", message: "vals expects 1 argument.", span },
            ]);
          }
          const target = partialEvalNode(args[0]!, env, sourceId);
          if (target.known) {
            const tv = target.value!;
            if (tv === null || typeof tv !== "object" || Array.isArray(tv)) {
              return knownResult([], expr.loc);
            }
            const rec = tv as Readonly<Record<string, WorkflowValue>>;
            return knownResult(
              Object.keys(rec)
                .sort()
                .map((k) => rec[k]!),
              expr.loc,
            );
          }
          return residualResult(List([head, target.expr], expr.loc), target.reasons);
        }

        case "count": {
          if (args.length !== 1) {
            return residualResult(expr, [
              { kind: "type-error", operation: "count", message: "count expects 1 argument.", span },
            ]);
          }
          const coll = partialEvalNode(args[0]!, env, sourceId);
          if (coll.known) {
            const cv = coll.value!;
            if (Array.isArray(cv) || typeof cv === "string") {
              return knownResult(cv.length, expr.loc);
            }
            if (cv !== null && typeof cv === "object") {
              return knownResult(Object.keys(cv).length, expr.loc);
            }
            return knownResult(0, expr.loc);
          }
          return residualResult(List([head, coll.expr], expr.loc), coll.reasons);
        }

        case "empty?": {
          if (args.length !== 1) {
            return residualResult(expr, [
              { kind: "type-error", operation: "empty?", message: "empty? expects 1 argument.", span },
            ]);
          }
          const coll = partialEvalNode(args[0]!, env, sourceId);
          if (coll.known) {
            const cv = coll.value!;
            if (cv === null) return knownResult(true, expr.loc);
            if (Array.isArray(cv) || typeof cv === "string") {
              return knownResult(cv.length === 0, expr.loc);
            }
            if (typeof cv === "object") {
              return knownResult(Object.keys(cv).length === 0, expr.loc);
            }
            return knownResult(false, expr.loc);
          }
          return residualResult(List([head, coll.expr], expr.loc), coll.reasons);
        }

        case "conj": {
          if (args.length < 1) {
            return residualResult(expr, [
              { kind: "type-error", operation: "conj", message: "conj expects at least 1 argument.", span },
            ]);
          }
          const results = args.map((a) => partialEvalNode(a, env, sourceId));
          if (results.every((r) => r.known)) {
            const coll = results[0]!.value!;
            const added = results.slice(1).map((r) => r.value!);
            if (Array.isArray(coll)) return knownResult([...coll, ...added], expr.loc);
            if (coll === null) return knownResult(added, expr.loc);
            return residualResult(
              List([head, ...results.map((r) => r.expr)], expr.loc),
              [
                {
                  kind: "type-error",
                  operation: "conj",
                  message: "conj expects a vector or nil.",
                  span,
                },
              ],
            );
          }
          return residualResult(
            List([head, ...results.map((r) => r.expr)], expr.loc),
            mergeReasons(...results.map((r) => r.reasons)),
          );
        }

        case "every?": {
          if (args.length !== 2) {
            return residualResult(expr, [
              { kind: "type-error", operation: "every?", message: "every? expects 2 arguments.", span },
            ]);
          }
          const pred = args[0]!;
          const coll = partialEvalNode(args[1]!, env, sourceId);
          if (coll.known) {
            if (!Array.isArray(coll.value)) return knownResult(false, expr.loc);
            let sawUnknown = false;
            const reasons: UnknownReason[] = [];
            for (const el of coll.value) {
              const r = partialEvalLambdaCall(pred, [el as WorkflowValue], env, sourceId);
              if (r.known) {
                if (!isTruthy(r.value!)) {
                  if (!sawUnknown) return knownResult(false, expr.loc);
                  break;
                }
              } else {
                sawUnknown = true;
                reasons.push(...r.reasons);
              }
            }
            if (!sawUnknown) return knownResult(true, expr.loc);
            const rFn = partialEvalFnNode(pred, env, sourceId);
            return residualResult(List([head, rFn.expr, coll.expr], expr.loc), reasons);
          }
          const rFn = partialEvalFnNode(pred, env, sourceId);
          return residualResult(
            List([head, rFn.expr, coll.expr], expr.loc),
            mergeReasons(rFn.reasons, coll.reasons),
          );
        }

        case "some":
        case "any?": {
          if (args.length !== 2) {
            return residualResult(expr, [
              { kind: "type-error", operation: op, message: `${op} expects 2 arguments.`, span },
            ]);
          }
          const pred = args[0]!;
          const coll = partialEvalNode(args[1]!, env, sourceId);
          if (coll.known) {
            if (!Array.isArray(coll.value)) return knownResult(false, expr.loc);
            let sawUnknown = false;
            const reasons: UnknownReason[] = [];
            for (const el of coll.value) {
              const r = partialEvalLambdaCall(pred, [el as WorkflowValue], env, sourceId);
              if (r.known) {
                if (isTruthy(r.value!)) {
                  if (!sawUnknown) return knownResult(true, expr.loc);
                  break;
                }
              } else {
                sawUnknown = true;
                reasons.push(...r.reasons);
              }
            }
            if (!sawUnknown) return knownResult(false, expr.loc);
            const rFn = partialEvalFnNode(pred, env, sourceId);
            return residualResult(List([head, rFn.expr, coll.expr], expr.loc), reasons);
          }
          const rFn = partialEvalFnNode(pred, env, sourceId);
          return residualResult(
            List([head, rFn.expr, coll.expr], expr.loc),
            mergeReasons(rFn.reasons, coll.reasons),
          );
        }

        case "filter": {
          if (args.length !== 2) {
            return residualResult(expr, [
              { kind: "type-error", operation: "filter", message: "filter expects 2 arguments.", span },
            ]);
          }
          const pred = args[0]!;
          const coll = partialEvalNode(args[1]!, env, sourceId);
          if (coll.known) {
            if (!Array.isArray(coll.value)) return knownResult([], expr.loc);
            const out: WorkflowValue[] = [];
            const reasons: UnknownReason[] = [];
            let allKnown = true;
            for (const el of coll.value) {
              const r = partialEvalLambdaCall(pred, [el as WorkflowValue], env, sourceId);
              if (r.known) {
                if (isTruthy(r.value!)) out.push(el as WorkflowValue);
              } else {
                allKnown = false;
                reasons.push(...r.reasons);
              }
            }
            if (allKnown) return knownResult(out, expr.loc);
            const rFn = partialEvalFnNode(pred, env, sourceId);
            return residualResult(List([head, rFn.expr, coll.expr], expr.loc), reasons);
          }
          const rFn = partialEvalFnNode(pred, env, sourceId);
          return residualResult(
            List([head, rFn.expr, coll.expr], expr.loc),
            mergeReasons(rFn.reasons, coll.reasons),
          );
        }

        case "map": {
          if (args.length !== 2) {
            return residualResult(expr, [
              { kind: "type-error", operation: "map", message: "map expects 2 arguments.", span },
            ]);
          }
          const fnExpr = args[0]!;
          const coll = partialEvalNode(args[1]!, env, sourceId);
          if (coll.known) {
            if (!Array.isArray(coll.value)) return knownResult([], expr.loc);
            const out: WorkflowValue[] = [];
            const reasons: UnknownReason[] = [];
            let allKnown = true;
            for (const el of coll.value) {
              const r = partialEvalLambdaCall(fnExpr, [el as WorkflowValue], env, sourceId);
              if (r.known) {
                out.push(r.value!);
              } else {
                allKnown = false;
                reasons.push(...r.reasons);
              }
            }
            if (allKnown) return knownResult(out, expr.loc);
            const rFn = partialEvalFnNode(fnExpr, env, sourceId);
            return residualResult(List([head, rFn.expr, coll.expr], expr.loc), reasons);
          }
          const rFn = partialEvalFnNode(fnExpr, env, sourceId);
          return residualResult(
            List([head, rFn.expr, coll.expr], expr.loc),
            mergeReasons(rFn.reasons, coll.reasons),
          );
        }

        case "fn": {
          const rFn = partialEvalFnNode(expr, env, sourceId);
          return residualResult(rFn.expr, [
            ...rFn.reasons,
            {
              kind: "non-boolean",
              operation: "fn",
              message: "Standalone fn expression is a closure, not a ground value.",
              span,
            },
          ]);
        }

        default:
          return residualResult(expr, [
            {
              kind: "unsupported-op",
              operation: op,
              message: `Unsupported operation "${op}" in partial evaluator.`,
              span,
            },
          ]);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Public API: partialEval, residualize, judge, evalConcrete
// ---------------------------------------------------------------------------

/**
 * Partially evaluate `expr` under `partialEnv`, returning both the simplified
 * residual `SExpr` and metadata (`known`, `value`, `reasons`).
 */
export function partialEval(
  expr: SExpr,
  partialEnv: PartialEnv,
  options: PartialEvalOptions = {},
): PartialEvalResult {
  return partialEvalNode(expr, partialEnv, options.sourceId);
}

/**
 * Simplify `expr` using known bindings in `partialEnv` and short-circuiting
 * (`and`, `or`, `implies`, `if`, `cond`, `match`, comparisons, arithmetic, etc.),
 * preserving unknown subexpressions cleanly.
 */
export function residualize(
  expr: SExpr,
  partialEnv: PartialEnv,
  options: PartialEvalOptions = {},
): SExpr {
  return partialEvalNode(expr, partialEnv, options.sourceId).expr;
}

/**
 * Three-valued judgment of a boolean predicate `expr` under `partialEnv`.
 *
 * Soundness invariant:
 *   - Returns `True` iff `expr` reduces to concrete boolean `true` regardless of
 *     any unknown bindings.
 *   - Returns `False` iff `expr` reduces to concrete boolean `false` regardless
 *     of any unknown bindings.
 *   - Returns `Unknown` (with structured `reason` and `residual`) otherwise —
 *     including when `expr` reduces to a known non-boolean value (`null`,
 *     `NONE`, number, string, vector, map).
 */
export function judge(
  expr: SExpr,
  partialEnv: PartialEnv,
  options: PartialEvalOptions = {},
): Verdict {
  const result = partialEvalNode(expr, partialEnv, options.sourceId);
  if (result.known) {
    if (result.value === true) return VERDICT_TRUE;
    if (result.value === false) return VERDICT_FALSE;
    const reason: UnknownReason = {
      kind: "non-boolean",
      message: `Expression evaluated to non-boolean value (${result.value === null ? "nil" : typeof result.value}).`,
      span: spanFromSExpr(expr, options.sourceId),
    };
    return {
      _tag: "Unknown",
      reason,
      reasons: [reason],
      residual: result.expr,
    };
  }
  const fallbackReason: UnknownReason = {
    kind: "missing-binding",
    message: "Expression could not be completely evaluated.",
    span: spanFromSExpr(expr, options.sourceId),
  };
  const reasons = result.reasons.length > 0 ? result.reasons : [fallbackReason];
  return {
    _tag: "Unknown",
    reason: reasons[0]!,
    reasons,
    residual: result.expr,
  };
}

/**
 * Independent total concrete evaluator over the same pure decidable subset
 * (matching `bounded-explorer.ts` plus `match` and `Some`/`None`).
 *
 * Implemented independently from `partialEvalNode` so soundness tests can
 * cross-check `evalConcrete(residualize(e, partial), rest) === evalConcrete(e, full)`.
 *
 * Throws `ConcreteEvalError` if any symbol is unbound, an unsupported operation
 * is encountered, or a runtime type/pattern error occurs.
 */
export function evalConcrete(
  expr: SExpr,
  env: Readonly<Record<string, WorkflowValue>>,
  options: PartialEvalOptions = {},
): WorkflowValue {
  return evalConcreteNode(expr, env, options.sourceId);
}

function evalConcreteLambda(
  fnExpr: SExpr,
  argValues: readonly WorkflowValue[],
  env: Readonly<Record<string, WorkflowValue>>,
  sourceId?: string,
): WorkflowValue {
  if (
    fnExpr._tag !== "List" ||
    fnExpr.items[0]?._tag !== "Sym" ||
    fnExpr.items[0].name !== "fn" ||
    fnExpr.items.length !== 3 ||
    fnExpr.items[1]?._tag !== "Vector"
  ) {
    throw new ConcreteEvalError(
      "unsupported-op",
      "Collection combinator expects an inline (fn [x] body) expression.",
      "fn",
      spanFromSExpr(fnExpr, sourceId),
    );
  }
  const params = fnExpr.items[1];
  const body = fnExpr.items[2]!;
  const childEnv: Record<string, WorkflowValue> = { ...env };
  for (let i = 0; i < params.items.length; i++) {
    const p = params.items[i]!;
    if (p._tag === "Sym") {
      childEnv[p.name] = argValues[i] ?? null;
    }
  }
  return evalConcreteNode(body, childEnv, sourceId);
}

function evalConcreteNode(
  expr: SExpr,
  env: Readonly<Record<string, WorkflowValue>>,
  sourceId?: string,
): WorkflowValue {
  switch (expr._tag) {
    case "Bool":
      return expr.value;
    case "Str":
      return expr.value;
    case "Num":
      if (!Number.isSafeInteger(expr.value) || expr.numericKind === "float") {
        throw new ConcreteEvalError(
          "unsupported-op",
          "Non-integer numbers are outside the decidable finite subset.",
          String(expr.value),
          spanFromSExpr(expr, sourceId),
        );
      }
      return expr.value;
    case "Sym": {
      const name = expr.name;
      if (name === "nil") return null;
      if (name === "true") return true;
      if (name === "false") return false;
      if (name === "None" || name === "Option.None") return NONE;
      if (name.startsWith(":")) return name;
      if (Object.prototype.hasOwnProperty.call(env, name)) {
        return env[name]!;
      }
      if (name.includes(".")) {
        const parts = name.split(".");
        const root = parts[0]!;
        if (!Object.prototype.hasOwnProperty.call(env, root)) {
          throw new ConcreteEvalError(
            "missing-binding",
            `Unbound symbol "${root}" in "${name}".`,
            root,
            spanFromSExpr(expr, sourceId),
          );
        }
        let current: WorkflowValue = env[root]!;
        for (let i = 1; i < parts.length; i++) {
          if (current === null || typeof current !== "object" || Array.isArray(current)) {
            return null;
          }
          const field = parts[i]!;
          const rec = current as Readonly<Record<string, WorkflowValue>>;
          current = Object.prototype.hasOwnProperty.call(rec, field)
            ? rec[field]!
            : null;
        }
        return current;
      }
      throw new ConcreteEvalError(
        "missing-binding",
        `Unbound symbol "${name}".`,
        name,
        spanFromSExpr(expr, sourceId),
      );
    }
    case "Vector":
      return expr.items.map((item) => evalConcreteNode(item, env, sourceId));
    case "Map": {
      const out: Record<string, WorkflowValue> = {};
      for (const [kExpr, vExpr] of expr.pairs) {
        const kVal = evalConcreteNode(kExpr, env, sourceId);
        if (typeof kVal !== "string") {
          throw new ConcreteEvalError(
            "type-error",
            `Map keys must evaluate to strings or keywords, got ${typeof kVal}.`,
            "map-key",
            spanFromSExpr(kExpr, sourceId),
          );
        }
        out[stripKeyColon(kVal)] = evalConcreteNode(vExpr, env, sourceId);
      }
      return out;
    }
    case "Set":
      throw new ConcreteEvalError(
        "unsupported-op",
        "Set literals are outside the decidable subset.",
        "set-literal",
        spanFromSExpr(expr, sourceId),
      );
    case "Error":
      throw new ConcreteEvalError(
        "parse-error",
        expr.message,
        "parse-error",
        spanFromSExpr(expr, sourceId),
      );
    case "List": {
      const head = expr.items[0];
      if (!head || head._tag !== "Sym") {
        throw new ConcreteEvalError(
          "unsupported-op",
          "Dynamic or empty call is not supported.",
          "call",
          spanFromSExpr(expr, sourceId),
        );
      }
      const op = head.name;
      const args = expr.items.slice(1);
      const span = spanFromSExpr(expr, sourceId);

      switch (op) {
        case "Some":
        case "Option.Some":
          if (args.length !== 1) {
            throw new ConcreteEvalError("type-error", `${op} expects 1 argument.`, op, span);
          }
          return some(evalConcreteNode(args[0]!, env, sourceId));
        case "not":
          if (args.length !== 1) {
            throw new ConcreteEvalError("type-error", "not expects 1 argument.", "not", span);
          }
          return !isTruthy(evalConcreteNode(args[0]!, env, sourceId));
        case "and": {
          let last: WorkflowValue = true;
          for (const arg of args) {
            last = evalConcreteNode(arg, env, sourceId);
            if (!isTruthy(last)) return last;
          }
          return last;
        }
        case "or": {
          let last: WorkflowValue = false;
          for (const arg of args) {
            last = evalConcreteNode(arg, env, sourceId);
            if (isTruthy(last)) return last;
          }
          return last;
        }
        case "implies": {
          if (args.length !== 2) {
            throw new ConcreteEvalError("type-error", "implies expects 2 arguments.", "implies", span);
          }
          const premise = isTruthy(evalConcreteNode(args[0]!, env, sourceId));
          if (!premise) return true;
          return isTruthy(evalConcreteNode(args[1]!, env, sourceId));
        }
        case "if": {
          if (args.length < 2 || args.length > 3) {
            throw new ConcreteEvalError("type-error", "if expects 2 or 3 arguments.", "if", span);
          }
          const test = isTruthy(evalConcreteNode(args[0]!, env, sourceId));
          if (test) return evalConcreteNode(args[1]!, env, sourceId);
          return args[2] ? evalConcreteNode(args[2], env, sourceId) : null;
        }
        case "cond": {
          if (args.length % 2 !== 0) {
            throw new ConcreteEvalError("type-error", "cond requires even test/branch pairs.", "cond", span);
          }
          for (let i = 0; i + 1 < args.length; i += 2) {
            const testExpr = args[i]!;
            const branchExpr = args[i + 1]!;
            if (testExpr._tag === "Sym" && testExpr.name === ":else") {
              return evalConcreteNode(branchExpr, env, sourceId);
            }
            if (isTruthy(evalConcreteNode(testExpr, env, sourceId))) {
              return evalConcreteNode(branchExpr, env, sourceId);
            }
          }
          return null;
        }
        case "let": {
          const bindings = args[0];
          if (!bindings || bindings._tag !== "Vector" || bindings.items.length % 2 !== 0) {
            throw new ConcreteEvalError("type-error", "let requires an even-length binding vector.", "let", span);
          }
          const localEnv: Record<string, WorkflowValue> = { ...env };
          for (let i = 0; i < bindings.items.length; i += 2) {
            const nameNode = bindings.items[i]!;
            const valNode = bindings.items[i + 1]!;
            if (nameNode._tag !== "Sym") {
              throw new ConcreteEvalError("type-error", "let binding name must be a symbol.", "let", span);
            }
            localEnv[nameNode.name] = evalConcreteNode(valNode, localEnv, sourceId);
          }
          let result: WorkflowValue = null;
          for (let i = 1; i < args.length; i++) {
            result = evalConcreteNode(args[i]!, localEnv, sourceId);
          }
          return result;
        }
        case "match": {
          if (args.length < 3 || (args.length - 1) % 2 !== 0) {
            throw new ConcreteEvalError("type-error", "match requires a scrutinee and pattern/body pairs.", "match", span);
          }
          const sv = evalConcreteNode(args[0]!, env, sourceId);
          for (let i = 1; i + 1 < args.length; i += 2) {
            const outcome = tryMatchPattern(args[i]!, sv, sourceId);
            if (outcome.matched) {
              const armEnv: Record<string, WorkflowValue> = { ...env };
              for (const [k, v] of outcome.bindings) {
                armEnv[k] = v;
              }
              return evalConcreteNode(args[i + 1]!, armEnv, sourceId);
            }
          }
          throw new ConcreteEvalError(
            "unmatched-pattern",
            "No pattern matched the scrutinee value.",
            "match",
            span,
          );
        }
        case "=": {
          if (args.length < 2) return true;
          const first = evalConcreteNode(args[0]!, env, sourceId);
          for (let i = 1; i < args.length; i++) {
            if (!valuesEqual(first, evalConcreteNode(args[i]!, env, sourceId))) {
              return false;
            }
          }
          return true;
        }
        case "!=":
        case "not=": {
          if (args.length !== 2) {
            throw new ConcreteEvalError("type-error", `${op} requires 2 arguments.`, op, span);
          }
          return !valuesEqual(
            evalConcreteNode(args[0]!, env, sourceId),
            evalConcreteNode(args[1]!, env, sourceId),
          );
        }
        case "<":
        case "<=":
        case ">":
        case ">=": {
          if (args.length !== 2) {
            throw new ConcreteEvalError("type-error", `${op} requires 2 arguments.`, op, span);
          }
          const a = evalConcreteNode(args[0]!, env, sourceId);
          const b = evalConcreteNode(args[1]!, env, sourceId);
          if (typeof a !== "number" || typeof b !== "number") {
            throw new ConcreteEvalError("type-error", `${op} requires integer operands.`, op, span);
          }
          if (op === "<") return a < b;
          if (op === "<=") return a <= b;
          if (op === ">") return a > b;
          return a >= b;
        }
        case "+":
        case "-": {
          if (op === "-" && args.length === 0) {
            throw new ConcreteEvalError("type-error", "- requires at least 1 argument.", "-", span);
          }
          const nums = args.map((arg) => {
            const v = evalConcreteNode(arg, env, sourceId);
            if (typeof v !== "number" || !Number.isSafeInteger(v)) {
              throw new ConcreteEvalError("type-error", `${op} requires safe integer operands.`, op, span);
            }
            return v;
          });
          const result =
            op === "+"
              ? nums.reduce((acc, n) => acc + n, 0)
              : nums.length === 1
                ? -nums[0]!
                : nums.slice(1).reduce((acc, n) => acc - n, nums[0]!);
          if (!Number.isSafeInteger(result)) {
            throw new ConcreteEvalError("type-error", `${op} overflowed safe integer range.`, op, span);
          }
          return result;
        }
        case "nil?":
          if (args.length !== 1) throw new ConcreteEvalError("type-error", "nil? expects 1 argument.", "nil?", span);
          return evalConcreteNode(args[0]!, env, sourceId) === null;
        case "some?":
          if (args.length !== 1) throw new ConcreteEvalError("type-error", "some? expects 1 argument.", "some?", span);
          return evalConcreteNode(args[0]!, env, sourceId) !== null;
        case "get": {
          if (args.length < 2 || args.length > 3) {
            throw new ConcreteEvalError("type-error", "get expects 2 or 3 arguments.", "get", span);
          }
          const target = evalConcreteNode(args[0]!, env, sourceId);
          const key = evalConcreteNode(args[1]!, env, sourceId);
          const fallback = args[2] ? evalConcreteNode(args[2], env, sourceId) : null;
          if (target === null || typeof target !== "object") return fallback;
          if (Array.isArray(target)) {
            if (typeof key === "number" && key >= 0 && key < target.length) {
              return target[key]!;
            }
            return fallback;
          }
          if (typeof key !== "string") return fallback;
          const field = stripKeyColon(key);
          const rec = target as Readonly<Record<string, WorkflowValue>>;
          return Object.prototype.hasOwnProperty.call(rec, field) ? rec[field]! : fallback;
        }
        case "assoc": {
          if (args.length < 1 || (args.length - 1) % 2 !== 0) {
            throw new ConcreteEvalError("type-error", "assoc expects target and key/value pairs.", "assoc", span);
          }
          const target = evalConcreteNode(args[0]!, env, sourceId);
          const base: Record<string, WorkflowValue> =
            target !== null && typeof target === "object" && !Array.isArray(target)
              ? { ...(target as Record<string, WorkflowValue>) }
              : {};
          for (let i = 1; i + 1 < args.length; i += 2) {
            const k = evalConcreteNode(args[i]!, env, sourceId);
            const v = evalConcreteNode(args[i + 1]!, env, sourceId);
            if (typeof k !== "string") {
              throw new ConcreteEvalError("type-error", "assoc key must be a string or keyword.", "assoc", span);
            }
            base[stripKeyColon(k)] = v;
          }
          return base;
        }
        case "dissoc": {
          if (args.length < 1) {
            throw new ConcreteEvalError("type-error", "dissoc expects at least 1 argument.", "dissoc", span);
          }
          const target = evalConcreteNode(args[0]!, env, sourceId);
          if (target === null || typeof target !== "object" || Array.isArray(target)) {
            return target;
          }
          const copy: Record<string, WorkflowValue> = {
            ...(target as Record<string, WorkflowValue>),
          };
          for (let i = 1; i < args.length; i++) {
            const k = evalConcreteNode(args[i]!, env, sourceId);
            if (typeof k === "string") {
              delete copy[stripKeyColon(k)];
            }
          }
          return copy;
        }
        case "contains?": {
          if (args.length !== 2) throw new ConcreteEvalError("type-error", "contains? expects 2 arguments.", "contains?", span);
          const coll = evalConcreteNode(args[0]!, env, sourceId);
          const key = evalConcreteNode(args[1]!, env, sourceId);
          if (coll === null || typeof coll !== "object") return false;
          if (Array.isArray(coll)) return coll.some((item) => valuesEqual(item, key));
          if (typeof key !== "string") return false;
          return Object.prototype.hasOwnProperty.call(coll, stripKeyColon(key));
        }
        case "includes?": {
          if (args.length !== 2) throw new ConcreteEvalError("type-error", "includes? expects 2 arguments.", "includes?", span);
          const coll = evalConcreteNode(args[0]!, env, sourceId);
          const item = evalConcreteNode(args[1]!, env, sourceId);
          if (!Array.isArray(coll)) return false;
          return coll.some((el) => valuesEqual(el, item));
        }
        case "keys": {
          if (args.length !== 1) throw new ConcreteEvalError("type-error", "keys expects 1 argument.", "keys", span);
          const target = evalConcreteNode(args[0]!, env, sourceId);
          if (target === null || typeof target !== "object" || Array.isArray(target)) return [];
          return Object.keys(target).sort();
        }
        case "vals": {
          if (args.length !== 1) throw new ConcreteEvalError("type-error", "vals expects 1 argument.", "vals", span);
          const target = evalConcreteNode(args[0]!, env, sourceId);
          if (target === null || typeof target !== "object" || Array.isArray(target)) return [];
          const rec = target as Readonly<Record<string, WorkflowValue>>;
          return Object.keys(rec)
            .sort()
            .map((k) => rec[k]!);
        }
        case "count": {
          if (args.length !== 1) throw new ConcreteEvalError("type-error", "count expects 1 argument.", "count", span);
          const coll = evalConcreteNode(args[0]!, env, sourceId);
          if (Array.isArray(coll) || typeof coll === "string") return coll.length;
          if (coll !== null && typeof coll === "object") return Object.keys(coll).length;
          return 0;
        }
        case "empty?": {
          if (args.length !== 1) throw new ConcreteEvalError("type-error", "empty? expects 1 argument.", "empty?", span);
          const coll = evalConcreteNode(args[0]!, env, sourceId);
          if (coll === null) return true;
          if (Array.isArray(coll) || typeof coll === "string") return coll.length === 0;
          if (typeof coll === "object") return Object.keys(coll).length === 0;
          return false;
        }
        case "conj": {
          if (args.length < 1) throw new ConcreteEvalError("type-error", "conj expects at least 1 argument.", "conj", span);
          const coll = evalConcreteNode(args[0]!, env, sourceId);
          const added = args.slice(1).map((a) => evalConcreteNode(a, env, sourceId));
          if (Array.isArray(coll)) return [...coll, ...added];
          if (coll === null) return added;
          throw new ConcreteEvalError("type-error", "conj expects a vector or nil.", "conj", span);
        }
        case "every?": {
          if (args.length !== 2) throw new ConcreteEvalError("type-error", "every? expects 2 arguments.", "every?", span);
          const pred = args[0]!;
          const coll = evalConcreteNode(args[1]!, env, sourceId);
          if (!Array.isArray(coll)) return false;
          return coll.every((el) => isTruthy(evalConcreteLambda(pred, [el as WorkflowValue], env, sourceId)));
        }
        case "some":
        case "any?": {
          if (args.length !== 2) throw new ConcreteEvalError("type-error", `${op} expects 2 arguments.`, op, span);
          const pred = args[0]!;
          const coll = evalConcreteNode(args[1]!, env, sourceId);
          if (!Array.isArray(coll)) return false;
          return coll.some((el) => isTruthy(evalConcreteLambda(pred, [el as WorkflowValue], env, sourceId)));
        }
        case "filter": {
          if (args.length !== 2) throw new ConcreteEvalError("type-error", "filter expects 2 arguments.", "filter", span);
          const pred = args[0]!;
          const coll = evalConcreteNode(args[1]!, env, sourceId);
          if (!Array.isArray(coll)) return [];
          return coll.filter((el) => isTruthy(evalConcreteLambda(pred, [el as WorkflowValue], env, sourceId)));
        }
        case "map": {
          if (args.length !== 2) throw new ConcreteEvalError("type-error", "map expects 2 arguments.", "map", span);
          const fnExpr = args[0]!;
          const coll = evalConcreteNode(args[1]!, env, sourceId);
          if (!Array.isArray(coll)) return [];
          return coll.map((el) => evalConcreteLambda(fnExpr, [el as WorkflowValue], env, sourceId));
        }
        default:
          throw new ConcreteEvalError(
            "unsupported-op",
            `Unsupported operation "${op}" in concrete evaluator.`,
            op,
            span,
          );
      }
    }
  }
}
