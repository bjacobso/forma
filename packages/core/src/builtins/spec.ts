/**
 * Closed vocabulary shared by the evaluator, checker, kernel and targets.
 * No imports: in particular, looking up a kernel signature must never load
 * an interpreter or the inference engine. Runtime references are registry
 * keys, resolved by the owning interpreter. Aliases share a single record.
 */
export type Variable = "a" | "b" | "e" | "k" | "v";
export type BuiltinType =
  | Variable | "Bool" | "Int" | "Float" | "String" | "Unknown" | "Never"
  | "Keyword" | "Symbol" | "Duration" | "Schedule"
  | { readonly con: "List" | "Option" | "Result" | "Map" | "Effect"; readonly args: readonly BuiltinType[] }
  | FunctionType;

export interface FunctionType {
  readonly params: readonly BuiltinType[];
  readonly result: BuiltinType;
}

export interface Signature extends FunctionType {
  /** Ordered binders paired with their existing diagnostic-facing HM ids. */
  readonly variables?: Partial<Record<Variable, string>>;
  readonly numeric?: Variable;
  /** HM's Unknown rest is intentionally interpreted two ways by the kernel. */
  readonly rest?:
    | { readonly type: "Unknown"; readonly kernel: "any" | "fixed" }
    | { readonly type: "a"; readonly kernel: "homogeneous-list" };
  readonly constant?: true;
}

// Operations are data. Target syntax (including precedence, quoting and
// imports) belongs to the renderer. Only platform-specific choices name a target.
export type BuiltinStrategy =
  // Escape hatch: fresh local binders or an annotated contextual thunk.
  | { readonly kind: "custom"; readonly typescript: "sum"; readonly wrap: "int-range-when-int" }
  | { readonly kind: "custom"; readonly typescript: "lazy-default"; readonly contextualArgs: readonly [1] }
  | { readonly kind: "list"; readonly operation: "copy-reverse" | "concat" | "append" }
  | { readonly kind: "optional"; readonly operation: "first" | "find" }
  | { readonly kind: "reduce" }
  | { readonly kind: "round"; readonly mode: "half-toward-positive"; readonly wrap: "int-range-when-int" }
  | { readonly kind: "receiver"; readonly sequence: "length"; readonly record: "key-count"; readonly testZero: boolean }
  | { readonly kind: "receiver"; readonly sequence: "includes"; readonly record: "own-key"; readonly structuralList: "some-equal" }
  | { readonly kind: "operator"; readonly op: "<" | "<=" | ">" | ">=" | "/" | "not" }
  | { readonly kind: "helper"; readonly helper: "mod" | "quot" }
  | {
      readonly kind: "method";
      readonly operation: "uppercase" | "lowercase" | "trim" | "starts-with" | "ends-with" | "split" | "join" | "map" | "filter" | "any" | "every";
      readonly receiver: 0 | 1;
      readonly args: readonly number[];
    }
  | { readonly kind: "static"; readonly module: "Math"; readonly name: "abs" | "floor" | "ceil" | "sqrt"; readonly wrap?: "int-range-when-int" }
  | { readonly kind: "static"; readonly module: "Record"; readonly name: "keys" | "values" | "remove" | "has" }
  | { readonly kind: "static"; readonly module: "Option"; readonly name: "is-some" | "is-none" }
  | { readonly kind: "static"; readonly module: "Duration"; readonly name: "millis" | "seconds" | "minutes" | "hours" | "days" }
  | { readonly kind: "static"; readonly module: "Schedule"; readonly name: "spaced" | "exponential" | "fixed" | "recurs" | "jittered" }
  | { readonly kind: "convert"; readonly to: "String" };

export interface BuiltinOverload extends FunctionType {
  readonly strategy: BuiltinStrategy;
}

/** Variadic calls and equality have dedicated resolution paths. */
export type ArithmeticStrategy =
  | { readonly kind: "fold"; readonly op: "+" | "-" | "*" | "/"; readonly wrap: "int-range-when-int" | "never" }
  | { readonly kind: "extremum"; readonly op: "min" | "max"; readonly wrap: "int-range-when-int" };
interface EqualityStrategy {
  readonly op: "=" | "!=";
  readonly scalar: "strict";
  readonly composite: "structural";
}

/** Fixed count, or minimum with an optional upper bound or repeating group. */
export type Arity = number | { readonly min: number; readonly max?: number; readonly step?: number };

export function acceptsArity(arity: Arity, count: number): boolean {
  if (typeof arity === "number") return count === arity;
  return count >= arity.min && (arity.max === undefined || count <= arity.max) &&
    (arity.step === undefined || (count - arity.min) % arity.step === 0);
}

type Failure = "int-range" | "div-zero" | "callback" | "fail" | "validation" | "syntax" | "host";
type Narrowing = { readonly argument: 0; readonly proves: "Unit" | "Float" | "String" | "Bool" };

/** A non-default evaluator is a reason for no runtime function: constants
 * and intrinsics bypass dispatch, macros expand first, hooks need a host,
 * and legacy HM spellings and Effect-only operations have no VM binding. */
type Evaluator = "default" | "macro" | "constant" | "intrinsic" | "host" | "hm-only" | "effect-only";
/** Effect registrations also identify why an implementation is separate:
 * callback calling convention, live library objects, or value representation.
 * Syntax/access/IR nodes own their own lowering. Remaining functions are
 * explicitly limited to a particular phase instead of silently missing. */
type Runner =
  | "shared" | "callback" | "option" | "object" | "duration" | "schedule" | "stringify"
  | "special" | "access" | "constant" | "effect-node" | "normalized" | "combinator"
  | "core-only" | "expansion" | "schema" | "host" | "hm-only";
/** Only core and effect have ordinary schemes. Row/IR operations need call
 * syntax, and expansion and schema functions run outside ordinary HM. */
type Checking = "core" | "effect" | "collection" | "intrinsic" | "syntax" | "unchecked" | "expansion" | "schema";
type CallRule = "numeric" | "collection" | "apply" | "lookup" | "dictionary" | "intrinsic";

export interface BuiltinSpec {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly runtime: { readonly evaluator: Evaluator; readonly runner: Runner };
  readonly checking: Checking;
  readonly signature?: Signature;
  /** Direct calls may be wider than the first-class (and kernel) signature. */
  readonly arity: Arity;
  readonly uncheckedArity?: Arity;
  /** Most evaluator functions raise ArityError. Two predicates return false. */
  readonly onArityMismatch?: "return-false";
  /** Row inference can accept more arguments than a first-class Effect scheme. */
  readonly collectionArity?: Arity;
  /** An unrelated operation under the same name in Effect syntax, e.g. `some`. */
  readonly effectArity?: Arity;
  readonly call?: CallRule;
  readonly kernel: "builtin-scheme" | "core-intrinsic" | "outside-core";
  readonly purity: "pure" | "callback" | "stateful" | "host" | "effect";
  /** Semantic failures, excluding malformed argument types and arities. */
  readonly failures: readonly Failure[];
  readonly narrows?: Narrowing;
  readonly overloads: readonly BuiltinOverload[];
  readonly arithmetic?: ArithmeticStrategy;
  readonly equality?: EqualityStrategy;
  /** Only the six contracts with checked cross-pass fixtures have displays. */
  readonly checked?: true | "Float";
}

const fn = (params: readonly BuiltinType[], result: BuiltinType): FunctionType => ({ params, result });
const list = (item: BuiltinType): BuiltinType => ({ con: "List", args: [item] });
const option = (item: BuiltinType): BuiltinType => ({ con: "Option", args: [item] });
const dict: BuiltinType = { con: "Map", args: ["k", "v"] };
const result: BuiltinType = { con: "Result", args: ["a", "e"] };
const many = (min: number): Arity => ({ min });
const unary = (input: BuiltinType, output: BuiltinType) => fn([input], output);
const poly = (id: string, params: readonly BuiltinType[], result: BuiltinType): Signature =>
  ({ variables: { a: id }, params, result });
const numeric = (params: readonly BuiltinType[], result: BuiltinType): Signature =>
  ({ ...poly("__numeric", params, result), numeric: "a" });
const mapSignature = (id: string, params: readonly BuiltinType[], result: BuiltinType): Signature =>
  ({ variables: { k: `__${id}_k`, v: `__${id}_v` }, params, result });

type Options = Partial<Pick<BuiltinSpec,
  "aliases" | "arity" | "uncheckedArity" | "onArityMismatch" | "collectionArity" | "effectArity" | "call" | "purity" | "failures" |
  "narrows" | "checked" | "arithmetic" | "equality"
>> & {
  readonly evaluator?: Evaluator;
  readonly runner?: Runner;
  readonly emit?: BuiltinStrategy;
  /** Only needed when the checked target has a different view of the signature. */
  readonly variants?: readonly FunctionType[];
};

const specs = new Map<string, BuiltinSpec>();

/** Project numeric binders to the concrete overloads expected downstream.
 * Only operations preserving their numeric input need two result choices. */
function overloadTypes(signature: Signature): readonly FunctionType[] {
  const { numeric, params, result } = signature;
  if (!numeric) return [signature];
  const specialize = (atom: "Int" | "Float"): FunctionType => {
    const replace = (type: BuiltinType): BuiltinType => {
      if (typeof type === "string") return type === numeric ? atom : type;
      if ("con" in type) return { con: type.con, args: type.args.map(replace) };
      return fn(type.params.map(replace), replace(type.result));
    };
    return fn(params.map(replace), replace(result));
  };
  return result === numeric ? [specialize("Int"), specialize("Float")] : [specialize("Float")];
}

function define(
  name: string, checking: Checking, kernel: BuiltinSpec["kernel"],
  signature: Signature | undefined, options: Options,
): void {
  const { evaluator = "default", runner: implementation, aliases = [], emit, variants, ...metadata } = options;
  const runner = implementation ?? (checking === "expansion" || checking === "schema" ? checking
    : evaluator === "host" || evaluator === "hm-only" ? evaluator : "core-only");
  const arity = options.arity ?? (signature?.rest ? many(signature.params.length) : signature?.params.length);
  if (arity === undefined) throw new Error(`Missing arity for ${name}`);
  const spec: BuiltinSpec = {
    name, aliases, checking, kernel, runtime: { evaluator, runner }, arity,
    overloads: emit ? (variants ?? overloadTypes(signature!)).map(({ params, result }) => ({ params, result, strategy: emit })) : [],
    purity: "pure", failures: [], ...(signature && { signature }), ...metadata,
  };
  for (const key of [name, ...aliases]) {
    if (specs.has(key)) throw new Error(`Duplicate builtin ${key}`);
    specs.set(key, spec);
  }
}

// Only these two constructors admit externals to the kernel. Preserve the
// original declaration order and the explicit boundary around intrinsics.
const trusted = (name: string, signature: Signature, options: Options = {}) =>
  define(name, "core", "builtin-scheme", signature, options);
const intrinsic = (name: string, signature: Signature, runner: Runner) =>
  define(name, "intrinsic", "core-intrinsic", signature, { evaluator: "intrinsic", runner, call: "intrinsic" });

trusted("Some", poly("__option", ["a"], option("a")), { aliases: ["Option.Some"], runner: "normalized" });
trusted("None", { ...poly("__option", [], option("a")), constant: true },
  { aliases: ["Option.None"], evaluator: "constant", runner: "normalized" });
const resultVars = { a: "__result", e: "__error" };
trusted("Ok", { ...unary("a", result), variables: resultVars }, { aliases: ["Result.Ok"], runner: "normalized" });
trusted("Err", { ...unary("e", result), variables: resultVars }, { aliases: ["Result.Err"], runner: "normalized" });

const shared = { runner: "shared" } as const;
const range = { ...shared, failures: ["int-range"] } as const;
const legacy = { evaluator: "hm-only" } as const;
const callback = { purity: "callback", failures: ["callback"] } as const;
const higherOrder = { ...callback, runner: "callback" } as const;
const method = (
  operation: Extract<BuiltinStrategy, { kind: "method" }>["operation"], receiver: 0 | 1, ...args: number[]
): BuiltinStrategy => ({ kind: "method", operation, receiver, args });
const binaryNumeric = numeric(["a", "a"], "a");
for (const name of ["+", "-", "*", "/", "min", "max"] as const) {
  trusted(name, name === "/" ? numeric(["a", "a"], "Float") : binaryNumeric, {
    ...(name === "/" ? shared : range), call: "numeric", arity: many(name === "+" || name === "*" ? 0 : 1),
    arithmetic: name === "min" || name === "max"
      ? { kind: "extremum", op: name, wrap: "int-range-when-int" }
      : { kind: "fold", op: name, wrap: name === "/" ? "never" : "int-range-when-int" },
    // Division also has an ordinary binary entry in the public contract.
    ...(name === "/" && { emit: { kind: "operator", op: name } }),
  });
}
const division = { ...shared, failures: ["int-range", "div-zero"] } as const;
trusted("mod", fn(["Int", "Int"], "Int"), { ...division, call: "numeric", emit: { kind: "helper", helper: "mod" } });
trusted("quot", fn(["Int", "Int"], "Int"), { ...division, checked: true, emit: { kind: "helper", helper: "quot" } });
trusted("pow", numeric(["a", "a"], "Float"), { ...legacy, call: "numeric" });
const checkedMath = (name: "abs" | "floor" | "ceil"): BuiltinStrategy =>
  ({ kind: "static", module: "Math", name, wrap: "int-range-when-int" });
trusted("abs", numeric(["a"], "a"), { ...range, call: "numeric", emit: checkedMath("abs") });
trusted("sqrt", numeric(["a"], "Float"), {
  ...shared, call: "numeric", checked: "Float", emit: { kind: "static", module: "Math", name: "sqrt" },
});
for (const name of ["floor", "ceil"] as const) {
  trusted(name, numeric(["a"], "Int"), { ...range, call: "numeric", emit: checkedMath(name) });
}
trusted("round", numeric(["a"], "Int"), {
  ...range, call: "numeric", emit: { kind: "round", mode: "half-toward-positive", wrap: "int-range-when-int" },
});
trusted("sum", { ...poly("__sum_a", [list("a")], "a"), numeric: "a" }, {
  ...range, emit: { kind: "custom", typescript: "sum", wrap: "int-range-when-int" },
});
for (const op of ["<", "<=", ">", ">="] as const) {
  trusted(op, numeric(["a", "a"], "Bool"), { ...shared, call: "numeric", emit: { kind: "operator", op } });
}
const comparison = poly("__cmp_a", ["a", "a"], "Bool");
for (const op of ["=", "!="] as const) {
  trusted(op, comparison, {
    ...shared, equality: { op, scalar: "strict", composite: "structural" },
    ...(op === "=" && { uncheckedArity: many(2) }),
  });
}
trusted("subset-match?", { ...fn(["a", "b"], "Bool"), variables: { a: "__sub_a", b: "__sub_b" } });

const formatting: Signature = { params: [], rest: { type: "Unknown", kernel: "any" }, result: "String" };
trusted("format", formatting, { uncheckedArity: many(1) });
trusted("str", formatting, { runner: "special" });
const stringFn = unary("String", "String");
const stringTest = fn(["String", "String"], "Bool");
trusted("upcase", stringFn, { ...shared, aliases: ["upper"], emit: method("uppercase", 0) });
trusted("downcase", stringFn, { ...shared, aliases: ["lower"], emit: method("lowercase", 0) });
trusted("uppercase", stringFn, legacy);
trusted("lowercase", stringFn, legacy);
trusted("trim", stringFn, { ...shared, emit: method("trim", 0) });
trusted("length", unary("String", "Int"), legacy);
trusted("starts-with?", stringTest, { ...shared, emit: method("starts-with", 0, 1) });
trusted("starts-with", stringTest, legacy);
trusted("ends-with?", stringTest, { ...shared, emit: method("ends-with", 0, 1) });
trusted("ends-with", stringTest, legacy);
trusted("contains", stringTest, legacy);
trusted("substring", fn(["String", "Int", "Int"], "String"), { ...legacy, aliases: ["subs"] });
trusted("index-of", fn(["String", "String"], "Int"), legacy);
trusted("replace", fn(["String", "String", "String"], "String"), legacy);
trusted("split", fn(["String", "String"], list("String")), { ...shared, emit: method("split", 0, 1) });
// Effect position also has the unrelated unary Fiber.join combinator.
trusted("join", fn([list("String"), "String"], "String"), { ...shared, emit: method("join", 0, 1), effectArity: 1 });

const predicate = poly("__pred_a", ["a"], "Bool");
trusted("keyword?", predicate, { onArityMismatch: "return-false" });
trusted("symbol?", predicate, { onArityMismatch: "return-false" });
trusted("is-nil", predicate, { ...legacy, narrows: { argument: 0, proves: "Unit" } });
trusted("is-string", predicate, { ...legacy, narrows: { argument: 0, proves: "String" } });
trusted("is-number", predicate, { ...legacy, narrows: { argument: 0, proves: "Float" } });
trusted("is-boolean", predicate, { ...legacy, narrows: { argument: 0, proves: "Bool" } });
trusted("is-list", predicate, legacy);
trusted("is-map", predicate, legacy);
trusted("type", poly("__type_a", ["a"], "String"), legacy);
trusted("id", poly("__id_a", ["a"], "String"));

const xs = list("a");
const pred = unary("a", "Bool");
// The evaluator returns a raw element or nil; Effect wraps an optional lookup.
trusted("first", poly("__first_a", [xs], "a"), {
  runner: "option", emit: { kind: "optional", operation: "first" }, variants: [unary(xs, option("a"))],
});
trusted("rest", poly("__rest_a", [xs], xs));
const count = poly("__count_a", [xs], "Int");
const sizeOf = (testZero: boolean): BuiltinStrategy =>
  ({ kind: "receiver", sequence: "length", record: "key-count", testZero });
trusted("count", count, {
  ...shared, call: "collection", emit: sizeOf(false), variants: [count, unary("String", count.result)],
});
trusted("reverse", poly("__rev_a", [xs], xs), {
  ...shared, checked: true, emit: { kind: "list", operation: "copy-reverse" },
});
trusted("concat", poly("__concat_a", [xs, xs], xs), {
  ...shared, checked: true, uncheckedArity: many(0), emit: { kind: "list", operation: "concat" },
});
trusted("conj", poly("__conj_a", [xs, "a"], xs), {
  ...shared, checked: true, uncheckedArity: many(2), emit: { kind: "list", operation: "append" },
});
trusted("reduce", {
  variables: { a: "__reduce_a", b: "__reduce_b" }, params: [fn(["b", "a"], "b"), "b", xs], result: "b",
}, { ...higherOrder, checked: true, emit: { kind: "reduce" } });
trusted("nth", poly("__nth_a", [xs, "Int"], "a"));
trusted("map", {
  variables: { a: "__map_a", b: "__map_b" }, params: [unary("a", "b"), xs], result: list("b"),
}, { ...higherOrder, emit: method("map", 1, 0) });
trusted("filter", poly("__filter_a", [pred, xs], xs), { ...higherOrder, emit: method("filter", 1, 0) });
trusted("__not", unary("Bool", "Bool"), { evaluator: "intrinsic" });

const hook = { evaluator: "host", purity: "host", failures: ["host"] } as const;
const query = unary("Unknown", "Unknown");
const lookup = fn(["Unknown", "Unknown"], "Unknown");
const optionalDefault = { min: 2, max: 3 };
trusted("meta", fn(["Unknown", "Unknown", "Unknown"], "Unknown"));
trusted("attribute-type", query, hook);
trusted("meta/get", lookup, { uncheckedArity: optionalDefault });
trusted("declaration-hole", lookup, hook);
trusted("type/kind", query, hook);
trusted("type/base", query);
trusted("keyword/name", unary("Unknown", "String"));
trusted("keyword", { ...unary("Unknown", "Keyword"), rest: { type: "Unknown", kernel: "fixed" } },
  { uncheckedArity: { min: 1, max: 2 } });
trusted("sym", unary("String", "Symbol"));
trusted("fail", unary("String", "Never"), { runner: "effect-node", failures: ["fail"] });
intrinsic("__vector", { ...poly("__element", [], xs), rest: { type: "a", kernel: "homogeneous-list" } }, "normalized");
intrinsic("succeed", { ...unary("a", { con: "Effect", args: ["a"] }), variables: { a: "__success" } }, "effect-node");
intrinsic("__float", numeric(["a"], "Float"), "normalized");

// Effect-only schemes are a fallback *after* the caller's core provider.
// No kernel external is introduced by a new Effect overload.
const effect = (name: string, signature: Signature, runner: Runner, options: Options = {}) =>
  define(name, "effect", "outside-core", signature, { evaluator: "effect-only", ...options, runner });
const collection = { evaluator: "default", call: "collection" } as const;
effect("not", unary("Bool", "Bool"), "shared", { evaluator: "macro", emit: { kind: "operator", op: "not" } });
effect("empty?", poly("__empty_a", [xs], "Bool"), "shared", { ...collection, emit: sizeOf(true) });
effect("any?", poly("__quant_a", [pred, xs], "Bool"), "callback", { ...callback, emit: method("any", 1, 0) });
effect("every?", poly("__quant_a", [pred, xs], "Bool"), "callback",
  { ...callback, evaluator: "default", emit: method("every", 1, 0) });
effect("find", poly("__find_a", [pred, xs], option("a")), "callback",
  { ...callback, emit: { kind: "optional", operation: "find" } });
effect("includes?", {
  variables: { a: "__inc_a", b: "__inc_b" }, params: ["a", "b"], result: "Bool",
}, "shared", {
  ...collection, aliases: ["contains?"], variants: [stringTest, fn([xs, "a"], "Bool")],
  emit: { kind: "receiver", sequence: "includes", record: "own-key", structuralList: "some-equal" },
});
const recordCall = (name: "keys" | "values" | "remove" | "has"): BuiltinStrategy =>
  ({ kind: "static", module: "Record", name });
effect("keys", mapSignature("keys", [dict], list("k")), "object", { ...collection, emit: recordCall("keys") });
effect("vals", mapSignature("vals", [dict], list("v")), "object", { ...collection, emit: recordCall("values") });
effect("dissoc", mapSignature("dissoc", [dict, "k"], dict), "object",
  { ...collection, uncheckedArity: many(2), collectionArity: many(1), emit: recordCall("remove") });
effect("has-key?", mapSignature("haskey", [dict, "k"], "Bool"), "object", { emit: recordCall("has") });
const keyValuePairs = { min: 3, step: 2 };
effect("assoc", mapSignature("assoc", [dict, "k", "v"], dict), "access",
  { ...collection, uncheckedArity: keyValuePairs, collectionArity: keyValuePairs });
effect("get-or-else", poly("__goe_a", [option("a"), "a"], "a"), "option",
  { emit: { kind: "custom", typescript: "lazy-default", contextualArgs: [1] } });
const optionTest = poly("__opt_a", [option("a")], "Bool");
for (const name of ["is-some", "is-none"] as const) {
  effect(name, optionTest, "option", { emit: { kind: "static", module: "Option", name } });
}
for (const name of ["millis", "seconds", "minutes", "hours", "days"] as const) {
  effect(name, { ...poly("__dur_a", ["a"], "Duration"), numeric: "a" }, "duration",
    { emit: { kind: "static", module: "Duration", name } });
}
for (const name of ["spaced", "exponential", "fixed"] as const) {
  // HM permits a generic argument; the target distinguishes numbers and durations.
  effect(name, poly("__sched_a", ["a"], "Schedule"), "schedule", {
    emit: { kind: "static", module: "Schedule", name },
    variants: [unary("Float", "Schedule"), unary("Duration", "Schedule")],
  });
}
effect("recurs", unary("Int", "Schedule"), "schedule", { emit: { kind: "static", module: "Schedule", name: "recurs" } });
effect("jittered", unary("Schedule", "Schedule"), "schedule", { emit: { kind: "static", module: "Schedule", name: "jittered" } });
effect("to-string", poly("__tostr_a", ["a"], "String"), "stringify", { emit: { kind: "convert", to: "String" } });

// These have no first-class scheme. Keep the distinction between a call
// rule (e.g. row surgery), syntax, and an unchecked runtime function.
function other(names: string, checking: Checking, arity: Arity, options: Options = {}): void {
  for (const name of names.split(" ")) define(name, checking, "outside-core", undefined, { arity, ...options });
}
other("merge", "collection", many(0), collection);
other("select-keys", "collection", 2, collection);
other("values", "collection", 1, { ...collection, evaluator: "hm-only" });
other("get", "intrinsic", 2, { call: "lookup", runner: "access", uncheckedArity: optionalDefault });
other("__map-get", "intrinsic", 2, { call: "lookup", runner: "normalized", uncheckedArity: optionalDefault });
other("__dictionary", "intrinsic", 1, { call: "dictionary" });
other("apply", "intrinsic", many(2), { ...callback, call: "apply" });
other("and or", "syntax", many(0), { evaluator: "macro", runner: "special" });
other("none", "syntax", 0, { evaluator: "effect-only", runner: "constant" });
other("list", "unchecked", many(0));
other("sort-by group-by flat-map", "unchecked", 2, callback);
// `some` in Effect syntax is the unary Option constructor, unrelated to search.
other("some", "unchecked", 2, { ...callback, runner: "special", effectArity: 1 });
other("distinct into nil? string? number? boolean? list? map? fn?", "unchecked", 1);
other("get-in", "unchecked", optionalDefault);
other("path", "unchecked", many(1));
other("pipe", "unchecked", many(2), callback);
other("gensym", "expansion", { min: 0, max: 1 }, { purity: "stateful" });
other("sexpr-list? sexpr-vector? sexpr-items sexpr-sym-name", "expansion", 1);
other("syntax-error", "expansion", optionalDefault, { failures: ["syntax"] });
other("schema/any schema/string schema/number schema/boolean schema/nil", "schema", 0);
other("schema/literal schema/optional schema/list schema/map schema/strict type/metadata", "schema", 1);
other("schema/transform", "schema", 3);
// Validating a transformed value may invoke an encoder. validate returns
// validation issues as data; assert-valid raises them.
other("validate", "schema", 2, { purity: "callback" });
other("assert-valid", "schema", 2, { purity: "callback", failures: ["validation"] });
other("encode", "schema", 2, { ...callback, failures: ["callback", "validation"] });
other("decode", "schema", 2, { ...callback, runner: "combinator", failures: ["callback", "validation"] });

export const builtinSpecs: ReadonlyMap<string, BuiltinSpec> = specs;
