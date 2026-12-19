/**
 * Solver-neutral contract between the unified HM Effect checker
 * (`type/effect-check.ts`) and downstream IR projection / Effect TypeScript /
 * Effect Schema code generation.
 *
 * @module
 */
import type { JsonValue, PackageableDeclaration } from "../artifact/artifact.js";
import {
  arrayItems,
  isAssignable,
  resolve,
  isRecord,
  prim,
  tBool,
  tInt,
  tNumber,
  tString,
  type LayerType,
  type MField,
  type MType,
  type TypeEnvironment,
} from "./types.js";

/** Only admit standard ECMAScript date-time strings with explicit zones.
 * Bare dates, local clock readings and implementation-defined formats are excluded. */
export const instantPattern = /^(?:\d{4}|[+-]\d{6})-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?(?:Z|[+-]\d\d:\d\d)$/;

/** Effect / stdlib module names that builtin emission callbacks may request. */
export type BuiltinImportName = "Duration" | "Option" | "Record" | "Schedule";

/** TypeScript operator precedences used by expression and builtin emission. */
export const Precedence = {
  Arrow: 2,
  Conditional: 3,
  Or: 4,
  And: 5,
  Equality: 9,
  Relational: 10,
  Additive: 12,
  Multiplicative: 13,
  Unary: 15,
  Postfix: 20,
} as const;

/** A translated argument and the precedence of its outermost operator. */
export interface BuiltinEmitArg {
  readonly code: string;
  readonly prec: number;
}

/** Callbacks provided by the Effect TypeScript emitter to a builtin translator. */
export interface BuiltinEmitContext {
  readonly useEquality: () => void;
  readonly use: (name: BuiltinImportName) => void;
  /** The TypeScript type of the call's result, for translations that need an explicit type argument. */
  readonly resultType: () => string;
  /** An identifier for a binder the translation introduces, distinct from every visible name. */
  readonly fresh: (preferred: string) => string;
}

/** Solver-neutral emission contract for a resolved builtin overload. */
export interface BuiltinEmission {
  readonly params: readonly MType[];
  readonly result: MType;
  readonly emit: (args: readonly BuiltinEmitArg[], context: BuiltinEmitContext) => string;
  /** Precedence of the emitted expression; calls and member access by default. */
  readonly prec?: number;
  /** Arguments the translation gives a contextual type (for example through an annotated thunk). */
  readonly contextualArgs?: readonly number[];
}

/** An arrow function body; object literals need parentheses. */
export function arrowBody(code: string): string {
  return code.startsWith("{") ? `(${code})` : code;
}

const emitArg = (value: BuiltinEmitArg | undefined): string => value?.code ?? "undefined";
const emitOperand = (value: BuiltinEmitArg | undefined, prec: number): string =>
  value === undefined ? "undefined" : value.prec < prec ? `(${value.code})` : value.code;
const emitReceiver = (value: BuiltinEmitArg | undefined): string => emitOperand(value, Precedence.Postfix);
const bVar = (id: number): MType => ({ kind: "var", id });
const bArray = (item: MType): MType => ({ kind: "array", item });
const bOption = (item: MType): MType => ({ kind: "option", item });
const bMap = (value: MType): MType => ({ kind: "map", value });
const bFn = (params: readonly MType[], result: MType): MType => ({ kind: "function", params, result });
const emitCall = (callee: string, ...args: readonly (BuiltinEmitArg | undefined)[]): string =>
  `${callee}(${args.map(emitArg).join(", ")})`;
const optionFromUndefined = (expression: string, context: BuiltinEmitContext): string => {
  context.use("Option");
  return `Option.fromUndefinedOr(${expression})`;
};
const recordCall = (name: string) => (args: readonly BuiltinEmitArg[], context: BuiltinEmitContext): string => {
  context.use("Record");
  return emitCall(`Record.${name}`, ...args);
};
const binaryEmit = (operator: string, prec: number) => ([a, b]: readonly BuiltinEmitArg[]): string =>
  `${emitOperand(a, prec)} ${operator} ${emitOperand(b, prec + 1)}`;

/** Solver-neutral builtin emission overloads for Effect TypeScript codegen. */
export const builtinEmissions: ReadonlyMap<string, readonly BuiltinEmission[]> = new Map<
  string,
  readonly BuiltinEmission[]
>([
  ["mod", [{ params: [tInt, tInt], result: tInt, emit: binaryEmit("%", Precedence.Multiplicative), prec: Precedence.Multiplicative }]],
  ["/", [{ params: [tNumber, tNumber], result: tNumber, emit: binaryEmit("/", Precedence.Multiplicative), prec: Precedence.Multiplicative }]],
  ["quot", [{ params: [tInt, tInt], result: tInt, emit: (args) => `Math.trunc(${binaryEmit("/", Precedence.Multiplicative)(args)})` }]],
  ...(["<", "<=", ">", ">="] as const).map(
    (op): [string, readonly BuiltinEmission[]] => [
      op,
      [{ params: [tNumber, tNumber], result: tBool, emit: binaryEmit(op, Precedence.Relational), prec: Precedence.Relational }],
    ],
  ),
  ["not", [{ params: [tBool], result: tBool, emit: ([a]) => `!${emitOperand(a, Precedence.Unary)}`, prec: Precedence.Unary }]],
  [
    "count",
    [
      { params: [bArray(bVar(0))], result: tInt, emit: ([a]) => `${emitReceiver(a)}.length` },
      { params: [tString], result: tInt, emit: ([a]) => `${emitReceiver(a)}.length` },
    ],
  ],
  ["empty?", [{ params: [bArray(bVar(0))], result: tBool, emit: ([a]) => `${emitReceiver(a)}.length === 0`, prec: Precedence.Equality }]],
  ["map", [{ params: [bFn([bVar(0)], bVar(1)), bArray(bVar(0))], result: bArray(bVar(1)), emit: ([f, xs]) => emitCall(`${emitReceiver(xs)}.map`, f) }]],
  ["map-indexed", [{ params: [bFn([bVar(0), tInt], bVar(1)), bArray(bVar(0))], result: bArray(bVar(1)), emit: ([f, xs]) => emitCall(`${emitReceiver(xs)}.map`, f) }]],
  ["filter", [{ params: [bFn([bVar(0)], tBool), bArray(bVar(0))], result: bArray(bVar(0)), emit: ([f, xs]) => emitCall(`${emitReceiver(xs)}.filter`, f) }]],
  ["filter-indexed", [{ params: [bFn([bVar(0), tInt], tBool), bArray(bVar(0))], result: bArray(bVar(0)), emit: ([f, xs]) => emitCall(`${emitReceiver(xs)}.filter`, f) }]],
  ["rest", [{ params: [bArray(bVar(0))], result: bArray(bVar(0)), emit: ([xs]) => `${emitReceiver(xs)}.slice(1)` }]],
  ["distinct", [{
    params: [bArray(bVar(0))], result: bArray(bVar(0)),
    emit: ([xs]) => emitCall("__formaDistinct", xs),
  }]],
  ["reverse", [{ params: [bArray(bVar(0))], result: bArray(bVar(0)), emit: ([xs]) => `[...${emitReceiver(xs)}].reverse()` }]],
  ["sqrt", [{ params: [tNumber], result: tNumber, emit: ([x]) => emitCall("Math.sqrt", x) }]],
  [
    "reduce",
    [
      {
        params: [bFn([bVar(1), bVar(0)], bVar(1)), bVar(1), bArray(bVar(0))],
        result: bVar(1),
        emit: ([f, init, xs], context) => emitCall(`${emitReceiver(xs)}.reduce<${context.resultType()}>`, f, init),
      },
    ],
  ],
  [
    "find",
    [
      {
        params: [bFn([bVar(0)], tBool), bArray(bVar(0))],
        result: bOption(bVar(0)),
        emit: ([f, xs], context) => optionFromUndefined(emitCall(`${emitReceiver(xs)}.find`, f), context),
      },
    ],
  ],
  ["any?", [{ params: [bFn([bVar(0)], tBool), bArray(bVar(0))], result: tBool, emit: ([f, xs]) => emitCall(`${emitReceiver(xs)}.some`, f) }]],
  ["every?", [{ params: [bFn([bVar(0)], tBool), bArray(bVar(0))], result: tBool, emit: ([f, xs]) => emitCall(`${emitReceiver(xs)}.every`, f) }]],
  [
    "concat",
    [
      { params: [bArray(bVar(0)), bArray(bVar(0))], result: bArray(bVar(0)), emit: ([a, b]) => `[...${emitReceiver(a)}, ...${emitReceiver(b)}]` },
    ],
  ],
  ["conj", [{ params: [bArray(bVar(0)), bVar(0)], result: bArray(bVar(0)), emit: ([xs, x]) => `[...${emitReceiver(xs)}, ${emitArg(x)}]` }]],
  [
    "first",
    [{ params: [bArray(bVar(0))], result: bOption(bVar(0)), emit: ([xs], context) => optionFromUndefined(`${emitReceiver(xs)}[0]`, context) }],
  ],
  [
    "nth",
    [{ params: [bArray(bVar(0)), tInt], result: bOption(bVar(0)), emit: ([xs, i], context) => optionFromUndefined(`${emitReceiver(xs)}[${emitArg(i)}]`, context) }],
  ],
  ["keys", [{ params: [bMap(bVar(0))], result: bArray(tString), emit: recordCall("keys") }]],
  ["vals", [{ params: [bMap(bVar(0))], result: bArray(bVar(0)), emit: recordCall("values") }]],
  ["dissoc", [{ params: [bMap(bVar(0)), tString], result: bMap(bVar(0)), emit: recordCall("remove") }]],
  ["has-key?", [{ params: [bMap(bVar(0)), tString], result: tBool, emit: recordCall("has") }]],
  ["upcase", [{ params: [tString], result: tString, emit: ([s]) => `${emitReceiver(s)}.toUpperCase()` }]],
  ["downcase", [{ params: [tString], result: tString, emit: ([s]) => `${emitReceiver(s)}.toLowerCase()` }]],
  ["trim", [{ params: [tString], result: tString, emit: ([s]) => `${emitReceiver(s)}.trim()` }]],
  ["starts-with?", [{ params: [tString, tString], result: tBool, emit: ([s, p]) => emitCall(`${emitReceiver(s)}.startsWith`, p) }]],
  ["ends-with?", [{ params: [tString, tString], result: tBool, emit: ([s, p]) => emitCall(`${emitReceiver(s)}.endsWith`, p) }]],
  [
    "includes?",
    [
      { params: [tString, tString], result: tBool, emit: ([s, p]) => emitCall(`${emitReceiver(s)}.includes`, p) },
      {
        params: [bArray(bVar(0)), bVar(0)],
        result: tBool,
        emit: ([xs, x], context) => {
          context.useEquality();
          // Evaluate both operands once, in order, even for an empty list.
          return `(<A, B>(items: ReadonlyArray<A>, value: B) => items.some(item => __formaEqual(item, value)))(${emitArg(xs)}, ${emitArg(x)})`;
        },
      },
    ],
  ],
  ["split", [{ params: [tString, tString], result: bArray(tString), emit: ([s, sep]) => emitCall(`${emitReceiver(s)}.split`, sep) }]],
  ["join", [{ params: [bArray(tString), tString], result: tString, emit: ([xs, sep]) => emitCall(`${emitReceiver(xs)}.join`, sep) }]],
  [
    "get-or-else",
    [
      {
        params: [bOption(bVar(0)), bVar(0)],
        result: bVar(0),
        contextualArgs: [1],
        emit: ([o, d], context) => {
          context.use("Option");
          return `Option.getOrElse(${emitArg(o)}, (): ${context.resultType()} => ${arrowBody(emitArg(d))})`;
        },
      },
    ],
  ],
  ...(["is-some", "is-none"] as const).map(
    (name): [string, readonly BuiltinEmission[]] => [
      name,
      [
        {
          params: [bOption(bVar(0))],
          result: tBool,
          // Presence depends only on the tag. Inferring A from Option<A> |
          // Option<B> can select the first branch and reject the other.
          emit: ([o]) => `${emitReceiver(o)}._tag === "${name === "is-some" ? "Some" : "None"}"`,
          prec: Precedence.Equality,
        },
      ],
    ],
  ),
  ...(["millis", "seconds", "minutes"] as const).map(
    (unit): [string, readonly BuiltinEmission[]] => [
      unit,
      [
        {
          params: [tNumber],
          result: prim("Duration"),
          emit: ([n], context) => {
            context.use("Duration");
            return emitCall(`Duration.${unit}`, n);
          },
        },
      ],
    ],
  ),
  ...(["spaced", "exponential", "fixed"] as const).map(
    (name): [string, readonly BuiltinEmission[]] => [
      name,
      [tNumber, prim("Duration")].map((param) => ({
        params: [param],
        result: prim("Schedule"),
        emit: ([duration]: readonly BuiltinEmitArg[], context: BuiltinEmitContext) => {
          context.use("Schedule");
          return emitCall(`Schedule.${name}`, duration);
        },
      })),
    ],
  ),
  ...(["recurs", "jittered"] as const).map(
    (name): [string, readonly BuiltinEmission[]] => [
      name,
      [
        {
          params: [name === "recurs" ? tInt : prim("Schedule")],
          result: prim("Schedule"),
          emit: ([value], context) => {
            context.use("Schedule");
            return emitCall(`Schedule.${name}`, value);
          },
        },
      ],
    ],
  ),
  ["iterate-while", [{
    params: [tInt, bVar(0), bFn([bVar(0)], tBool), bFn([bVar(0)], bVar(0))], result: bVar(0),
    emit: ([limit, initial, test, step], context) => {
      const state = context.resultType();
      const loop = `(<S,>(limit: number, state: S, test: (s: S) => boolean, step: (s: S) => S) => { for (let i = 0; Number.isSafeInteger(limit) && i < limit && test(state); i++) state = step(state); return state; })<${state}>`;
      return emitCall(loop, limit, initial, test, step);
    },
  }]],
  ["sha256-hex", [{ params: [tString], result: tString, emit: ([s]) => emitCall("__formaSha256Hex", s) }]],
  ["json-quote", [{ params: [tString], result: tString, emit: ([s]) => emitCall("JSON.stringify", s) }]],
  ["replace-first", [{ params: [tString, tString, tString], result: tString, emit: ([s, key, value]) => emitCall(`${emitReceiver(s)}.replace`, key, value) }]],
  ["regex-scan", [{
    params: [tString, tString, tString], result: bOption(bArray(tString)),
    emit: (args, context) => {
      context.use("Option");
      return emitCall(`((pattern: string, flags: string, text: string) => {
        try {
          const re = new globalThis.RegExp(pattern, flags.includes("g") ? flags : flags + "g");
          return Option.some<ReadonlyArray<string>>(text.match(re) ?? []);
        } catch { return Option.none<ReadonlyArray<string>>(); }
      })`, ...args);
    },
  }]],
  ["regex-test", [{
    params: [tString, tString, tString], result: bOption(tBool),
    emit: (args, context) => {
      context.use("Option");
      return emitCall("((pattern: string, flags: string, text: string) => { try { return Option.some(new globalThis.RegExp(pattern, flags).test(text)); } catch { return Option.none<boolean>(); } })", ...args);
    },
  }]],
  ["slice-text", [{ params: [tString, tInt, tInt], result: tString, emit: ([s, start, end]) => emitCall(`${emitReceiver(s)}.slice`, start, end) }]],
  ...(["language", "region"] as const).map((part): [string, readonly BuiltinEmission[]] => [
    "locale-" + part, [{
      params: [tString], result: bOption(tString),
      emit: ([s], context) => {
        context.use("Option");
        return emitCall(`((s: string) => { try { return Option.fromUndefinedOr(new globalThis.Intl.Locale(s).${part}); } catch { return Option.none<string>(); } })`, s);
      },
    }],
  ]),
  ["canonical-json", [{
    params: [bVar(0)], result: bOption(tString),
    emit: ([v], context) => {
      context.use("Option");
      return emitCall("__formaCanonicalJson", v);
    },
  }]],
  ["fold-json", [{
    params: [tString, bVar(0), bFn([tString], bVar(0)), bFn([tNumber], bVar(0)), bFn([tBool], bVar(0)),
      bFn([bArray(bVar(0))], bVar(0)), bFn([bMap(bVar(0))], bVar(0))],
    result: bOption(bVar(0)),
    emit: (args, context) => {
      context.use("Option");
      const fold = `(<A,>(source: string, nil: A, text: (v: string) => A, num: (v: number) => A, flag: (v: boolean) => A, list: (v: ReadonlyArray<A>) => A, obj: (v: { readonly [key: string]: A }) => A) => {
        type Tree = null | boolean | number | string | Tree[] | { [key: string]: Tree };
        let tree: Tree;
        try { tree = JSON.parse(source); } catch { return Option.none<A>(); }
        let valid = true;
        const visit = (v: Tree, depth: number): A => {
          if (depth > 512) { valid = false; return nil; }
          if (v === null) return nil;
          if (typeof v === "string") return text(v);
          if (typeof v === "boolean") return flag(v);
          if (typeof v === "number") {
            if (!Number.isFinite(v)) { valid = false; return nil; }
            return num(v);
          }
          return Array.isArray(v) ? list(v.map(x => visit(x, depth + 1))) : obj(Object.fromEntries(Object.entries(v).map(([k, x]) => [k, visit(x, depth + 1)])));
        };
        const result = visit(tree, 0);
        return valid ? Option.some(result) : Option.none<A>();
      })`;
      return emitCall(`${fold}<Option.Option.Value<${context.resultType()}>>`, ...args);
    },
  }]],
  ["encode-uri-component", [{
    params: [tString], result: bOption(tString),
    emit: ([value], context) => {
      context.use("Option");
      return emitCall("((s: string) => { try { return Option.some(encodeURIComponent(s)); } catch { return Option.none<string>(); } })", value);
    },
  }]],
  ["parse-instant", [{
    params: [tString], result: bOption(tNumber),
    emit: ([value], context) => {
      context.use("Option");
      return emitCall(`((s: string) => { const n = ${instantPattern}.test(s) ? Date.parse(s) : NaN; return Number.isFinite(n) ? Option.some(n) : Option.none<number>(); })`, value);
    },
  }]],
  ["iso-instant", [{
    params: [tNumber], result: bOption(tString),
    emit: ([value], context) => {
      context.use("Option");
      return emitCall("((n: number) => Math.abs(n) <= 8640000000000000 ? Option.some(new Date(n).toISOString()) : Option.none<string>())", value);
    },
  }]],
  ["finite-power", [{
    params: [tNumber, tNumber], result: bOption(tNumber),
    emit: ([base, exponent], context) => {
      context.use("Option");
      return emitCall("((n: number) => Number.isFinite(n) ? Option.some(n) : Option.none<number>())", { code: emitCall("Math.pow", base, exponent), prec: Precedence.Postfix });
    },
  }]],
  ["finite-log10", [{
    params: [tNumber], result: bOption(tNumber),
    emit: ([value], context) => {
      context.use("Option");
      return emitCall("((n: number) => Number.isFinite(n) && n > 0 ? Option.some(Math.log10(n)) : Option.none<number>())", value);
    },
  }]],
  ["fixed-decimal", [{
    params: [tNumber, tInt], result: bOption(tString),
    emit: ([value, digits], context) => {
      context.use("Option");
      return emitCall("((n: number, d: number) => Number.isFinite(n) && Number.isInteger(d) && d >= 0 && d <= 100 ? Option.some(n.toFixed(d)) : Option.none<string>())", value, digits);
    },
  }]],
  ["compare-text", [{
    params: [tString, tString], result: tInt,
    emit: ([a, b]) => emitCall("((a: string, b: string) => a < b ? -1 : a > b ? 1 : 0)", a, b),
  }]],
  ["sort-with", [{
    params: [bFn([bVar(0), bVar(0)], tInt), bArray(bVar(0))], result: bArray(bVar(0)),
    emit: ([compare, xs]) => emitCall(`[...${emitReceiver(xs)}].sort`, compare),
  }]],
  ["parse-number", [{
    params: [tString], result: bOption(tNumber),
    emit: ([s], context) => {
      context.use("Option");
      return `((text: string) => { const n = Number(text); return text.trim() !== "" && Number.isFinite(n) ? Option.some(n) : Option.none<number>(); })(${emitArg(s)})`;
    },
  }]],
  ["to-string", [{ params: [bVar(0)], result: tString, emit: ([a]) => emitCall("String", a) }]],
  [
    "abs",
    [
      { params: [tInt], result: tInt, emit: ([a]) => emitCall("Math.abs", a) },
      { params: [tNumber], result: tNumber, emit: ([a]) => emitCall("Math.abs", a) },
    ],
  ],
  ["round", [{ params: [tNumber], result: tInt, emit: ([a]) => `Math.floor(${emitArg(a)} + 0.5)` }]],
  ["ceil", [{ params: [tNumber], result: tInt, emit: ([a]) => emitCall("Math.ceil", a) }]],
  ["floor", [{ params: [tNumber], result: tInt, emit: ([a]) => emitCall("Math.floor", a) }]],
  [
    "sum",
    [tInt, tNumber].map((item) => ({
      params: [bArray(item)],
      result: item,
      emit: ([xs]: readonly BuiltinEmitArg[], context: BuiltinEmitContext) => {
        const total = context.fresh("total");
        const value = context.fresh("item");
        return `${emitReceiver(xs)}.reduce((${total}, ${value}) => ${total} + ${value}, 0)`;
      },
    })),
  ],
]);

/** Variadic numeric operators: `Int` when every operand is `Int`. */
export const builtinArithmeticOperators: ReadonlyMap<string, string> = new Map([
  ["+", "+"],
  ["-", "-"],
  ["*", "*"],
  ["/", "/"],
  ["max", "max"],
  ["min", "min"],
]);

/** Errors that Effect itself can raise from the combinators Forma exposes. */
export const builtinErrors: ReadonlyMap<string, string> = new Map([
  ["TimeoutError", "Cause.TimeoutError"],
  ["ConfigError", "Config.ConfigError"],
  ["SchemaError", "Schema.SchemaError"],
]);

export interface CheckedEffectSourceSpan {
  readonly sourceId: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface CheckedEffectDiagnostic {
  readonly details?: Readonly<Record<string, unknown>> | undefined;
  readonly code: string;
  readonly message: string;
  readonly severity: "error" | "warning" | "info";
  readonly span?: CheckedEffectSourceSpan | undefined;
  readonly help?: string | undefined;
  readonly fix?: readonly { readonly span: CheckedEffectSourceSpan; readonly newText: string }[] | undefined;
}

export type EffectType = MType & { readonly kind: "effect" };

/** How a value-position application was resolved by the checker. */
export type ResolvedCall =
  | { readonly kind: "builtin"; readonly name: string; readonly overload: BuiltinEmission }
  | { readonly kind: "arithmetic"; readonly operator: string }
  | { readonly kind: "equality"; readonly operator: "=" | "!=" }
  | { readonly kind: "special"; readonly name: string }
  | { readonly kind: "get"; readonly access: "field" | "optional-field" | "map" }
  | { readonly kind: "assoc"; readonly access: "field" | "map" | "class" }
  | { readonly kind: "class"; readonly name: string }
  | { readonly kind: "stream"; readonly name: string }
  | { readonly kind: "error"; readonly name: string }
  | { readonly kind: "brand"; readonly name: string }
  | { readonly kind: "construct"; readonly name: string }
  | { readonly kind: "tagged-constructor"; readonly owner: string; readonly name: string; readonly nullary: boolean }
  | { readonly kind: "function"; readonly name: string }
  | { readonly kind: "operation"; readonly name: string }
  | { readonly kind: "service"; readonly service: string; readonly method: string }
  | { readonly kind: "local"; readonly name: string };

export type MatchShape =
  | { readonly kind: "option" }
  | { readonly kind: "result" }
  | { readonly kind: "literal" }
  | { readonly kind: "tagged"; readonly discriminator: string };

export interface ServiceMethodSignature {
  readonly value?: boolean;
  readonly name: string;
  readonly params: readonly { readonly name: string; readonly type: MType }[];
  readonly effect: EffectType;
}

export interface CallableSignature {
  readonly params: readonly { readonly name: string; readonly type: MType; readonly dependentName?: string }[];
  readonly result: MType;
}

export type CheckedOperationSignature = CallableSignature & { readonly result: EffectType };

export interface LayerInfo {
  readonly type: LayerType;
  /** Services that operation calls inside methods need from the captured context. */
  readonly contextServices: readonly string[];
}

/**
 * Checked metadata tables needed by Effect TypeScript codegen.
 * WeakMap/WeakSet keys are the IR nodes inside `CheckedEffectProgram.declarations`.
 */
export interface CheckedEffectInfo {
  readonly env: TypeEnvironment;
  readonly errorFields: ReadonlyMap<string, readonly MField[]>;
  readonly services: ReadonlyMap<string, ReadonlyMap<string, ServiceMethodSignature>>;
  readonly operations: ReadonlyMap<string, CheckedOperationSignature>;
  readonly functions: ReadonlyMap<string, CallableSignature>;
  readonly constants: ReadonlyMap<string, MType>;
  readonly layers: ReadonlyMap<string, LayerInfo>;
  readonly valueTypes: WeakMap<object, MType>;
  readonly effectTypes: WeakMap<object, EffectType>;
  readonly calls: WeakMap<object, ResolvedCall>;
  readonly matches: WeakMap<object, MatchShape>;
  /** Record literals checked against an expected record type. */
  readonly recordTargets: WeakMap<object, MType>;
  /** Literal syntax (strings, numbers, booleans, keywords, records, vectors) checked against a type with literal types. */
  readonly literalTargets: WeakMap<object, MType>;
  /** Operation calls inside layer methods that must be given the layer's captured context. */
  readonly contextCalls: WeakSet<object>;
}

export function isNilLiteral(value: JsonValue | undefined): boolean {
  if (!isRecord(value)) return false;
  if (value["kind"] === "Var" && value["name"] === "nil") return true;
  if (value["kind"] === "Literal" && value["value"] === null) return true;
  const source = value["source"];
  return value["kind"] === "Expr" && isRecord(source) && source["kind"] === "Nil";
}

export function isJsonNull(info: CheckedEffectInfo, value: JsonValue | undefined): boolean {
  if (!isRecord(value) || !isNilLiteral(value)) return false;
  const type = info.valueTypes.get(value);
  return type?.kind === "prim" && type.name === "Null";
}

/** Optional fields omit None and unwrap Some unless the field itself stores an Option. */
export function unwrapOptionalField(info: CheckedEffectInfo, node: object, key: string, value: JsonValue | undefined): boolean {
  const target = info.recordTargets.get(node);
  const field = target?.kind === "struct" ? target.fields.find(field => field.name === key) : undefined;
  const type = isRecord(value) ? info.valueTypes.get(value) : undefined;
  return !!field?.optional && !!type && resolve(type, info.env).kind === "option" && !isAssignable(type, field.type, info.env);
}

/**
 * Solver-neutral checked Effect program passed into Effect TypeScript and
 * Effect Schema code generators.
 */
export interface CheckedEffectProgram {
  readonly ok: boolean;
  readonly declarations: readonly PackageableDeclaration[];
  readonly diagnostics: readonly CheckedEffectDiagnostic[];
  readonly info: CheckedEffectInfo;
}

/** Creates an empty `CheckedEffectInfo` with optional table overrides. */
export function createCheckedEffectInfo(overrides: Partial<CheckedEffectInfo> = {}): CheckedEffectInfo {
  return {
    env: overrides.env ?? { schemas: new Map(), errors: new Set(builtinErrors.keys()), classes: new Map() },
    errorFields: overrides.errorFields ?? new Map([...builtinErrors.keys()].map((name) => [name, []])),
    services: overrides.services ?? new Map(),
    operations: overrides.operations ?? new Map(),
    functions: overrides.functions ?? new Map(),
    constants: overrides.constants ?? new Map(),
    layers: overrides.layers ?? new Map(),
    valueTypes: overrides.valueTypes ?? new WeakMap(),
    effectTypes: overrides.effectTypes ?? new WeakMap(),
    calls: overrides.calls ?? new WeakMap(),
    matches: overrides.matches ?? new WeakMap(),
    recordTargets: overrides.recordTargets ?? new WeakMap(),
    literalTargets: overrides.literalTargets ?? new WeakMap(),
    contextCalls: overrides.contextCalls ?? new WeakSet(),
  };
}

/**
 * Adapts a checker output (`{ info }` or `{ check }` from `checkMechanicsProgram`)
 * into a `CheckedEffectProgram`.
 */
export function toCheckedEffectProgram(
  input:
    | {
        readonly ok: boolean;
        readonly declarations: readonly PackageableDeclaration[];
        readonly diagnostics: readonly CheckedEffectDiagnostic[];
        readonly info: CheckedEffectInfo;
      }
    | {
        readonly ok: boolean;
        readonly declarations: readonly PackageableDeclaration[];
        readonly diagnostics: readonly CheckedEffectDiagnostic[];
        readonly check: CheckedEffectInfo;
      },
): CheckedEffectProgram {
  return {
    ok: input.ok,
    declarations: input.declarations,
    diagnostics: input.diagnostics,
    info: "info" in input ? input.info : input.check,
  };
}

// ---------------------------------------------------------------------------
// Solver-neutral IR query helpers
// ---------------------------------------------------------------------------

/**
 * The constants each constant needs while the module loads: those it names
 * directly and those named by any function it can reach (functions run when
 * called, so a constant that calls `scale` needs what `scale` reads).
 */
export function constantDependencies(
  declarations: readonly PackageableDeclaration[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const constants = new Map<string, JsonValue | undefined>();
  const functions = new Map<string, JsonValue | undefined>();
  for (const declaration of declarations) {
    const payload = declaration.payload;
    if (!isRecord(payload) || typeof payload["name"] !== "string") continue;
    if (payload["kind"] === "ValueDef") constants.set(payload["name"], payload["value"]);
    if (payload["kind"] === "FunctionDef") functions.set(payload["name"], payload["body"]);
  }
  const mentioned = (node: JsonValue | undefined, names = new Set<string>()): Set<string> => {
    if (Array.isArray(node)) node.forEach((item) => mentioned(item, names));
    else if (isRecord(node)) {
      if (node["kind"] === "Var" && typeof node["name"] === "string") names.add(node["name"]);
      for (const [key, value] of Object.entries(node)) if (key !== "span" && key !== "effect") mentioned(value, names);
    }
    return names;
  };
  const result = new Map<string, ReadonlySet<string>>();
  for (const [name, value] of constants) {
    const needed = new Set<string>();
    const visitedFunctions = new Set<string>();
    const queue = [...mentioned(value)];
    while (queue.length > 0) {
      const next = queue.pop()!;
      if (constants.has(next)) needed.add(next);
      if (functions.has(next) && !visitedFunctions.has(next)) {
        visitedFunctions.add(next);
        queue.push(...mentioned(functions.get(next)));
      }
    }
    result.set(name, needed);
  }
  return result;
}

export function keywordName(node: JsonValue | undefined): string | undefined {
  if (!isRecord(node) || node["kind"] !== "Expr") return undefined;
  const source = node["source"];
  if (isRecord(source) && source["kind"] === "Symbol" && typeof source["name"] === "string" && source["name"].startsWith(":")) {
    return source["name"].slice(1);
  }
  return undefined;
}

export function isElseCondition(node: JsonValue | undefined): boolean {
  return keywordName(node) === "else" || (isRecord(node) && node["kind"] === "Literal" && node["value"] === true);
}

export function recordKey(node: JsonValue | undefined): string | undefined {
  if (!isRecord(node)) return undefined;
  const keyword = keywordName(node);
  if (keyword !== undefined) return keyword;
  if (node["kind"] === "Literal" && typeof node["value"] === "string") return node["value"].replace(/^:/, "");
  return undefined;
}

export interface Pattern {
  /** The case it names, as text (`"some"`, `"admin"`, `"1"`, `"true"`). */
  readonly tag: string;
  /** For literal patterns, the literal itself. */
  readonly value?: string | number | boolean;
  readonly binding?: string;
}

export function parsePattern(pattern: JsonValue | undefined, kind?: string): Pattern | undefined {
  const parsed = parseRawPattern(pattern);
  if (!parsed) return undefined;
  const standard: Record<string, string> =
    kind === "option"
      ? { Some: "some", None: "none", "Option.Some": "some", "Option.None": "none" }
      : kind === "result"
        ? { Ok: "success", Err: "failure", "Result.Ok": "success", "Result.Err": "failure" }
        : {};
  if (standard[parsed.tag]) return { ...parsed, tag: standard[parsed.tag]! };
  return parsed;
}

function parseRawPattern(pattern: JsonValue | undefined): Pattern | undefined {
  if (!isRecord(pattern)) return undefined;
  switch (pattern["kind"]) {
    case "Var": {
      const name = String(pattern["name"]);
      if (name === "true" || name === "false") return { tag: name, value: name === "true" };
      return { tag: name, value: name };
    }
    case "Literal": {
      const value = pattern["value"];
      return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
        ? { tag: String(value), value }
        : undefined;
    }
    case "Expr": {
      const keyword = keywordName(pattern);
      return keyword === undefined ? undefined : { tag: keyword, value: keyword };
    }
    case "List": {
      const items = arrayItems(pattern["items"]);
      const head = items[0];
      const binding = items[1];
      if (items.length !== 2 || !isRecord(head) || !isRecord(binding) || binding["kind"] !== "Var") return undefined;
      const tag = head["kind"] === "Var" ? String(head["name"]) : keywordName(head);
      return tag === undefined ? undefined : { tag, binding: String(binding["name"]) };
    }
    default:
      return undefined;
  }
}
