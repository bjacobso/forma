/**
 * Solver-neutral contract between the unified HM Effect checker
 * (`type/effect-check.ts`) and downstream IR projection / Effect TypeScript /
 * Effect Schema code generation.
 *
 * @module
 */
import type { JsonValue, PackageableDeclaration } from "../artifact/artifact.js";
import { builtinSpecs, type BuiltinType, type BuiltinStrategy } from "../builtins/spec.js";
import { builtinPrecedence, renderBuiltin } from "./builtin-typescript.js";
import {
  arrayItems,
  isRecord,
  prim,
  tString,
  type LayerType,
  type MField,
  type MType,
  type TypeEnvironment,
} from "./types.js";
export { arrowBody, Precedence } from "./builtin-typescript.js";

/** Effect / stdlib module names that builtin emission callbacks may request. */
export type BuiltinImportName = "Duration" | "Option" | "Record" | "Schedule";

/** A translated argument and the precedence of its outermost operator. */
export interface BuiltinEmitArg {
  readonly code: string;
  readonly prec: number;
}

/** Callbacks provided by the Effect TypeScript emitter to a builtin translator. */
export interface BuiltinEmitContext {
  readonly use: (name: BuiltinImportName) => void;
  /** The TypeScript type of the call's result, for translations that need an explicit type argument. */
  readonly resultType: () => string;
  /** An identifier for a binder the translation introduces, distinct from every visible name. */
  readonly fresh: (preferred: string) => string;
}

/** Data carried through overload selection and specialization. */
export interface ProjectedBuiltin {
  readonly params: readonly MType[];
  readonly result: MType;
  readonly strategy: BuiltinStrategy;
  /** Precedence of the emitted expression; calls and member access by default. */
  readonly prec?: number;
  /** Arguments the translation gives a contextual type (for example through an annotated thunk). */
  readonly contextualArgs?: readonly number[];
}

/** Compatibility surface exposed via builtinContracts and CheckedEffectInfo.
 * Only legacy callers accessing `emit` need a bound TypeScript renderer. */
export interface BuiltinEmission extends Omit<ProjectedBuiltin, "strategy"> {
  readonly strategy?: BuiltinStrategy;
  readonly emit: (args: readonly BuiltinEmitArg[], context: BuiltinEmitContext) => string;
}

function legacyEmit(this: ProjectedBuiltin): BuiltinEmission["emit"] {
  return renderBuiltin.bind(null, this.strategy);
}

export function emissionView(plan: ProjectedBuiltin, surface: "checked" | "contract" = "checked"): BuiltinEmission {
  // Checked overloads clone as data. Preserve the old enumerable keys on
  // builtinContracts so that spreading a public lowering still copies emit.
  const view = { ...plan };
  if (surface === "contract") Object.defineProperty(view, "strategy", { enumerable: false });
  return Object.defineProperty(view, "emit", { get: legacyEmit, enumerable: surface === "contract" }) as BuiltinEmission;
}

/** Mechanics type variables have stable positional ids. Map keys are
 * represented by object property names in this projection. */
function projectType(type: BuiltinType): MType {
  if (typeof type === "object") {
    if ("params" in type) return { kind: "function", params: type.params.map(projectType), result: projectType(type.result) };
    const item = projectType(type.args[0]!);
    if (type.con === "List") return { kind: "array", item };
    if (type.con === "Option") return { kind: "option", item };
    if (type.con === "Map") return { kind: "map", value: projectType(type.args[1]!) };
  } else {
    switch (type) {
      case "a": case "v": return { kind: "var", id: 0 };
      case "b": return { kind: "var", id: 1 };
      case "k": return tString;
      case "Bool": case "Int": case "Float": case "String": case "Duration": case "Schedule": return prim(type);
    }
  }
  throw new Error(`Unsupported builtin overload: ${JSON.stringify(type)}`);
}

function* projectedBuiltins(): IterableIterator<[string, readonly ProjectedBuiltin[]]> {
  for (const [name, spec] of builtinSpecs) {
    if (!spec.overloads.length) continue;
    yield [name, spec.overloads.map(({ params, result, strategy }) => {
      const prec = builtinPrecedence(strategy);
      return {
        params: params.map(projectType), result: projectType(result), strategy,
        ...(prec !== undefined && { prec }),
        ...("contextualArgs" in strategy && { contextualArgs: strategy.contextualArgs }),
      };
    })];
  }
}

export const builtinEmissions: ReadonlyMap<string, readonly ProjectedBuiltin[]> = new Map(projectedBuiltins());

/** Variadic numeric operators: `Int` when every operand is `Int`. */
export const builtinArithmeticOperators: ReadonlyMap<string, string> = new Map(
  [...builtinSpecs].flatMap(([name, spec]) => spec.arithmetic ? [[name, spec.arithmetic.op] as const] : []),
);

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
