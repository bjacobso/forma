/**
 * Differential agreement suite for every builtin in `sharedBuiltins`.
 *
 * Evaluates each case through:
 *   1. The pure evaluator (both bytecode VM and compile-time tree evaluator), and
 *   2. The in-process Effect interpreter (`runEffectProgram`).
 *
 * Legitimate / known pre-existing differences are recorded in `DECLARED_DIFFERENCES`
 * under a two-directional contract (matching `conformance/backend-parity`):
 *   - an undeclared disagreement fails, and
 *   - a declared difference whose interpreters now agree fails and instructs removal.
 */
import { isDeepStrictEqual } from "node:util";
import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import { Builtins, Evaluator, Mechanics, Reader } from "../../src/index.js";
import { sharedBuiltins } from "../../src/builtins/shared.js";
import { isKFloat, isKKeyword, isKMap, isKSymbol, type KValue } from "../../src/evaluator/types.js";

type FailureKind = "int-range" | "div-zero" | "unbound" | "other";

export type InterpreterObservation =
  | { readonly exit: "success"; readonly value: unknown }
  | { readonly exit: "error"; readonly kind: FailureKind; readonly message: string };

interface DeclaredOutcome {
  readonly exit: "success" | "error";
  readonly value?: unknown;
  readonly kind?: FailureKind;
}

export interface DeclaredDifference {
  readonly id: string;
  readonly builtin: string;
  readonly reason: string;
  readonly pureVm: DeclaredOutcome;
  readonly pureTree?: DeclaredOutcome;
  readonly effect: DeclaredOutcome;
}

interface AgreementCase {
  readonly id: string;
  readonly builtin: string;
  readonly type: string;
  readonly expr: string;
}

function canonicalJson(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return null;
      return Object.is(value, -0) ? 0 : value;
    }
    return value ?? null;
  }
  if (Array.isArray(value)) return value.map(canonicalJson);
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, canonicalJson(record[key])]),
  );
}

function kValueToJson(value: KValue): unknown {
  if (value === null) return null;
  if (isKFloat(value)) {
    if (!Number.isFinite(value.value)) return null;
    return Object.is(value.value, -0) ? 0 : value.value;
  }
  if (typeof value === "number") return Object.is(value, -0) ? 0 : value;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (isKKeyword(value)) return value.name.slice(1);
  if (isKSymbol(value)) return value.name;
  if (Array.isArray(value)) return value.map((item) => kValueToJson(item));
  if (isKMap(value)) {
    const entries: [string, unknown][] = [];
    for (const [k, v] of value) {
      const bare = k.startsWith("\0str:") ? k.slice(5) : k.startsWith("\0sym:") ? k.slice(5) : k.startsWith(":") ? k.slice(1) : k;
      entries.push([bare, kValueToJson(v)]);
    }
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries);
  }
  return String(value);
}

function classifyFailure(message: string): FailureKind {
  if (/safe integer range/u.test(message)) return "int-range";
  if (/divi(de|sion) by zero|nonzero divisor/iu.test(message)) return "div-zero";
  if (/Unbound symbol/u.test(message)) return "unbound";
  return "other";
}

function runPure(expr: string, mode: "vm" | "tree"): InterpreterObservation {
  try {
    const forms = Reader.toSExprMany(Reader.parse(expr).redTree);
    const expanded = Evaluator.expandKernelExprsSync(forms, { builtins: Builtins.defaultBuiltins }).expanded;
    const result = Effect.runSync(
      mode === "vm"
        ? Evaluator.evaluateExpandedExprs(expanded, { builtins: Builtins.defaultBuiltins, stepLimit: 100_000 })
        : Evaluator.evaluateCompileTimeExprs(expanded, { builtins: Builtins.defaultBuiltins, stepLimit: 100_000 }),
    );
    return { exit: "success", value: canonicalJson(kValueToJson(result.value)) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { exit: "error", kind: classifyFailure(message), message };
  }
}

async function runEffect(type: string, expr: string): Promise<InterpreterObservation> {
  const source = `(: main (Effect ${type} [] []))\n(define main (succeed ${expr}))`;
  const result = await Mechanics.runEffectProgram(source, { entry: "main" });
  if (result.exit === "success") {
    return { exit: "success", value: canonicalJson(result.value) };
  }
  const message = String(
    (result.exit === "failure" ? (result.defects[0] ?? result.errors[0]) : result.defects[0]) ?? result.exit,
  );
  return { exit: "error", kind: classifyFailure(message), message };
}

export function sameObservation(left: InterpreterObservation, right: InterpreterObservation): boolean {
  if (left.exit !== right.exit) return false;
  if (left.exit === "error" && right.exit === "error") {
    return left.kind === right.kind && left.kind !== "other";
  }
  return isDeepStrictEqual(left, right);
}

function matchesDeclared(actual: InterpreterObservation, declared: DeclaredOutcome): boolean {
  if (actual.exit !== declared.exit) return false;
  if (actual.exit === "success" && "value" in declared) {
    return isDeepStrictEqual(actual.value, canonicalJson(declared.value));
  }
  if (actual.exit === "error" && declared.kind !== undefined) {
    return actual.kind === declared.kind;
  }
  return true;
}

export function assertAgreement(
  id: string,
  pureVmObs: InterpreterObservation,
  pureTreeObs: InterpreterObservation,
  effectObs: InterpreterObservation,
  declared: DeclaredDifference | undefined,
): void {
  const allAgree = sameObservation(pureVmObs, pureTreeObs) && sameObservation(pureVmObs, effectObs);
  if (declared) {
    if (allAgree) {
      throw new Error(
        `Stale declared difference for '${id}' (${declared.builtin}): pure VM, pure tree evaluator, and Effect interpreter now agree (${JSON.stringify(pureVmObs)}). Remove this entry from DECLARED_DIFFERENCES.`,
      );
    }
    if (!matchesDeclared(pureVmObs, declared.pureVm)) {
      throw new Error(
        `Declared pure VM outcome mismatch for '${id}': expected ${JSON.stringify(declared.pureVm)}, got ${JSON.stringify(pureVmObs)}.`,
      );
    }
    const expectedTree = declared.pureTree ?? declared.pureVm;
    if (!matchesDeclared(pureTreeObs, expectedTree)) {
      throw new Error(
        `Declared pure tree outcome mismatch for '${id}': expected ${JSON.stringify(expectedTree)}, got ${JSON.stringify(pureTreeObs)}.`,
      );
    }
    if (!matchesDeclared(effectObs, declared.effect)) {
      throw new Error(
        `Declared Effect outcome mismatch for '${id}': expected ${JSON.stringify(declared.effect)}, got ${JSON.stringify(effectObs)}.`,
      );
    }
    return;
  }
  if (!allAgree) {
    throw new Error(
      `Undeclared interpreter disagreement in '${id}':\n  pureVm:   ${JSON.stringify(pureVmObs)}\n  pureTree: ${JSON.stringify(pureTreeObs)}\n  effect:   ${JSON.stringify(effectObs)}`,
    );
  }
}

const CASES: readonly AgreementCase[] = [
  // Slice (a): Numeric & arithmetic
  { id: "add-basic", builtin: "+", type: "Int", expr: "(+ 20 22)" },
  { id: "add-nullary", builtin: "+", type: "Int", expr: "(+)" },
  { id: "add-variadic", builtin: "+", type: "Int", expr: "(+ 1 2 3 4)" },
  { id: "add-boundary-ok", builtin: "+", type: "Int", expr: "(+ 9007199254740990 1)" },
  { id: "add-overflow", builtin: "+", type: "Int", expr: "(+ 9007199254740991 1)" },
  { id: "add-overflow-then-back", builtin: "+", type: "Int", expr: "(+ 9007199254740991 1 -1)" },
  { id: "add-neg-zero-1", builtin: "+", type: "Bool", expr: "(< (/ 1.0 (+ -0.0)) 0.0)" },
  { id: "add-neg-zero-2", builtin: "+", type: "Bool", expr: "(< (/ 1.0 (+ -0.0 -0.0)) 0.0)" },
  { id: "add-neg-zero-3", builtin: "+", type: "Bool", expr: "(< (/ 1.0 (+ -0.0 -0.0 -0.0)) 0.0)" },

  { id: "sub-basic", builtin: "-", type: "Int", expr: "(- 10 3 2)" },
  { id: "sub-unary-int-zero", builtin: "-", type: "Bool", expr: "(< (/ 1.0 (- 0)) 0.0)" },
  { id: "sub-unary-float-zero", builtin: "-", type: "Bool", expr: "(< (/ 1.0 (- 0.0)) 0.0)" },
  { id: "sub-underflow", builtin: "-", type: "Int", expr: "(- -9007199254740991 1)" },

  { id: "mul-basic", builtin: "*", type: "Int", expr: "(* 2 3 4)" },
  { id: "mul-nullary", builtin: "*", type: "Int", expr: "(*)" },
  { id: "mul-int-neg-zero", builtin: "*", type: "Bool", expr: "(< (/ 1.0 (* 0 -1)) 0.0)" },
  { id: "mul-float-neg-zero", builtin: "*", type: "Bool", expr: "(< (/ 1.0 (* 0.0 -1.0)) 0.0)" },
  { id: "mul-overflow", builtin: "*", type: "Int", expr: "(* 9007199254740991 2)" },

  { id: "div-basic", builtin: "/", type: "Float", expr: "(/ 12 2 3)" },
  { id: "div-unary", builtin: "/", type: "Float", expr: "(/ 2)" },
  { id: "div-by-zero-pos", builtin: "/", type: "Bool", expr: "(> (/ 1.0 0.0) 1e300)" },
  { id: "div-by-zero-neg", builtin: "/", type: "Bool", expr: "(< (/ -1.0 0.0) -1e300)" },
  { id: "div-zero-by-zero-nan", builtin: "/", type: "Bool", expr: "(!= (/ 0.0 0.0) (/ 0.0 0.0))" },

  { id: "min-variadic", builtin: "min", type: "Int", expr: "(min 5 2 8 -1)" },
  { id: "min-signed-zero", builtin: "min", type: "Bool", expr: "(< (/ 1.0 (min -0.0 0.0)) 0.0)" },
  { id: "min-nan", builtin: "min", type: "Bool", expr: "(!= (min 1.0 (sqrt -1.0)) (min 1.0 (sqrt -1.0)))" },

  { id: "max-variadic", builtin: "max", type: "Int", expr: "(max 5 2 8 -1)" },
  { id: "max-signed-zero", builtin: "max", type: "Bool", expr: "(< (/ 1.0 (max -0.0 0.0)) 0.0)" },
  { id: "max-nan", builtin: "max", type: "Bool", expr: "(!= (max 1.0 (sqrt -1.0)) (max 1.0 (sqrt -1.0)))" },

  { id: "mod-pos", builtin: "mod", type: "Int", expr: "(mod 7 3)" },
  { id: "mod-neg-dividend", builtin: "mod", type: "Int", expr: "(mod -7 3)" },
  { id: "mod-neg-divisor", builtin: "mod", type: "Int", expr: "(mod 7 -3)" },
  { id: "mod-both-neg", builtin: "mod", type: "Int", expr: "(mod -7 -3)" },
  { id: "mod-neg-zero", builtin: "mod", type: "Bool", expr: "(< (/ 1.0 (mod -4 2)) 0.0)" },
  { id: "mod-zero-divisor", builtin: "mod", type: "Int", expr: "(mod 7 0)" },

  { id: "quot-pos", builtin: "quot", type: "Int", expr: "(quot 7 3)" },
  { id: "quot-neg-dividend", builtin: "quot", type: "Int", expr: "(quot -7 3)" },
  { id: "quot-neg-divisor", builtin: "quot", type: "Int", expr: "(quot 7 -3)" },
  { id: "quot-both-neg", builtin: "quot", type: "Int", expr: "(quot -7 -3)" },
  { id: "quot-neg-zero", builtin: "quot", type: "Bool", expr: "(< (/ 1.0 (quot -1 2)) 0.0)" },
  { id: "quot-zero-divisor", builtin: "quot", type: "Int", expr: "(quot 7 0)" },

  { id: "sqrt-pos", builtin: "sqrt", type: "Float", expr: "(sqrt 2.25)" },
  { id: "sqrt-neg-zero", builtin: "sqrt", type: "Bool", expr: "(< (/ 1.0 (sqrt -0.0)) 0.0)" },
  { id: "sqrt-neg-nan", builtin: "sqrt", type: "Bool", expr: "(!= (sqrt -1.0) (sqrt -1.0))" },

  { id: "abs-int", builtin: "abs", type: "Int", expr: "(abs -9007199254740991)" },
  { id: "abs-float-neg-zero", builtin: "abs", type: "Bool", expr: "(< (/ 1.0 (abs -0.0)) 0.0)" },

  { id: "round-half-up", builtin: "round", type: "Int", expr: "(round 2.5)" },
  { id: "round-neg-half", builtin: "round", type: "Int", expr: "(round -1.5)" },
  { id: "round-neg-zero", builtin: "round", type: "Bool", expr: "(< (/ 1.0 (round -0.5)) 0.0)" },
  { id: "round-overflow", builtin: "round", type: "Int", expr: "(round 9007199254740991.0)" },
  { id: "round-nan", builtin: "round", type: "Int", expr: "(round (sqrt -1.0))" },

  { id: "ceil-pos", builtin: "ceil", type: "Int", expr: "(ceil 2.1)" },
  { id: "ceil-neg-zero", builtin: "ceil", type: "Bool", expr: "(< (/ 1.0 (ceil -0.5)) 0.0)" },
  { id: "ceil-overflow", builtin: "ceil", type: "Int", expr: "(ceil 1e300)" },

  { id: "floor-neg", builtin: "floor", type: "Int", expr: "(floor -1.1)" },
  { id: "floor-neg-zero", builtin: "floor", type: "Bool", expr: "(< (/ 1.0 (floor -0.0)) 0.0)" },
  { id: "floor-overflow", builtin: "floor", type: "Int", expr: "(floor 1e300)" },
  { id: "floor-nan", builtin: "floor", type: "Int", expr: "(floor (sqrt -1.0))" },

  { id: "sum-empty", builtin: "sum", type: "Int", expr: "(sum (: [] (List Int)))" },
  { id: "sum-ints", builtin: "sum", type: "Int", expr: "(sum [1 2 3])" },
  { id: "sum-overflow", builtin: "sum", type: "Int", expr: "(sum [9007199254740991 1])" },

  // Slice (b): Comparison, equality & logic
  { id: "eq-int-float", builtin: "=", type: "Bool", expr: "(= 2 2.0)" },
  { id: "eq-signed-zero", builtin: "=", type: "Bool", expr: "(= -0.0 0.0)" },
  { id: "eq-nan", builtin: "=", type: "Bool", expr: "(= (sqrt -1.0) (sqrt -1.0))" },
  { id: "eq-nested-records", builtin: "=", type: "Bool", expr: "(= {:a {:b [1 2]} :c :ok} {:c :ok :a {:b [1 2]}})" },
  { id: "eq-nested-record-nan", builtin: "=", type: "Bool", expr: "(= {:a {:b (sqrt -1.0)}} {:a {:b (sqrt -1.0)}})" },
  { id: "eq-nested-option", builtin: "=", type: "Bool", expr: "(= (Some {:x 1}) (Some {:x 1}))" },
  { id: "eq-nested-option-nan", builtin: "=", type: "Bool", expr: "(= (Some (sqrt -1.0)) (Some (sqrt -1.0)))" },

  { id: "neq-equal", builtin: "!=", type: "Bool", expr: "(!= {:a [1 2]} {:a [1 2]})" },
  { id: "neq-diff", builtin: "!=", type: "Bool", expr: "(!= {:a [1 2]} {:a [1 3]})" },
  { id: "neq-nan", builtin: "!=", type: "Bool", expr: "(!= (sqrt -1.0) (sqrt -1.0))" },
  { id: "neq-signed-zero", builtin: "!=", type: "Bool", expr: "(!= -0.0 0.0)" },

  { id: "lt-basic", builtin: "<", type: "Bool", expr: "(< -2 3)" },
  { id: "lt-signed-zero", builtin: "<", type: "Bool", expr: "(< -0.0 0.0)" },
  { id: "lt-nan", builtin: "<", type: "Bool", expr: "(< (sqrt -1.0) 1.0)" },

  { id: "lte-equal", builtin: "<=", type: "Bool", expr: "(<= -0.0 0.0)" },
  { id: "lte-nan", builtin: "<=", type: "Bool", expr: "(<= (sqrt -1.0) 1.0)" },

  { id: "gt-basic", builtin: ">", type: "Bool", expr: "(> 3 -2)" },
  { id: "gt-nan", builtin: ">", type: "Bool", expr: "(> (sqrt -1.0) 1.0)" },

  { id: "gte-equal", builtin: ">=", type: "Bool", expr: "(>= -0.0 0.0)" },
  { id: "gte-nan", builtin: ">=", type: "Bool", expr: "(>= (sqrt -1.0) 1.0)" },

  { id: "not-true", builtin: "not", type: "Bool", expr: "(not true)" },
  { id: "not-false", builtin: "not", type: "Bool", expr: "(not false)" },

  // Slice (c): Strings
  { id: "trim-empty", builtin: "trim", type: "String", expr: '(trim "")' },
  { id: "trim-unicode-ws", builtin: "trim", type: "String", expr: '(trim "\\u00A0 😀 \\t\\n")' },

  { id: "starts-with-empty", builtin: "starts-with?", type: "Bool", expr: '(starts-with? "abc" "")' },
  { id: "starts-with-non-bmp", builtin: "starts-with?", type: "Bool", expr: '(starts-with? "😀abc" "😀")' },
  { id: "starts-with-false", builtin: "starts-with?", type: "Bool", expr: '(starts-with? "abc" "bc")' },

  { id: "ends-with-empty", builtin: "ends-with?", type: "Bool", expr: '(ends-with? "" "")' },
  { id: "ends-with-non-bmp", builtin: "ends-with?", type: "Bool", expr: '(ends-with? "abc😀" "😀")' },
  { id: "ends-with-false", builtin: "ends-with?", type: "Bool", expr: '(ends-with? "abc" "ab")' },

  { id: "split-empty", builtin: "split", type: "(List String)", expr: '(split "" "")' },
  { id: "split-non-bmp-sep", builtin: "split", type: "(List String)", expr: '(split "a😀b😀" "😀")' },
  { id: "split-surrogate-units", builtin: "split", type: "(List String)", expr: '(split "a😀b" "")' },
  { id: "split-no-match", builtin: "split", type: "(List String)", expr: '(split "abc" ",")' },

  { id: "upcase-unicode", builtin: "upcase", type: "String", expr: '(upcase "straße 😀")' },
  { id: "downcase-unicode", builtin: "downcase", type: "String", expr: '(downcase "STRASSE 😀")' },
  { id: "join-strings", builtin: "join", type: "String", expr: '(join ["a" "😀" "b"] "-")' },

  // Slice (d): First-order collections
  { id: "count-empty-list", builtin: "count", type: "Int", expr: "(count (: [] (List Int)))" },
  { id: "count-list", builtin: "count", type: "Int", expr: "(count [1 2 3])" },
  { id: "count-empty-string", builtin: "count", type: "Int", expr: '(count "")' },
  { id: "count-non-bmp-string", builtin: "count", type: "Int", expr: '(count "a😀b")' },
  { id: "count-record", builtin: "count", type: "Int", expr: "(count {:a 1 :b 2})" },

  { id: "empty-list-true", builtin: "empty?", type: "Bool", expr: "(empty? (: [] (List Int)))" },
  { id: "empty-list-false", builtin: "empty?", type: "Bool", expr: "(empty? [1])" },
  { id: "empty-string-true", builtin: "empty?", type: "Bool", expr: '(empty? "")' },
  { id: "empty-record", builtin: "empty?", type: "Bool", expr: "(empty? {})" },

  { id: "reverse-empty", builtin: "reverse", type: "(List Int)", expr: "(reverse (: [] (List Int)))" },
  { id: "reverse-nested-records", builtin: "reverse", type: "(List {:a {:b Int}})", expr: "(reverse [{:a {:b 1}} {:a {:b 2}}])" },

  { id: "concat-empty", builtin: "concat", type: "(List Int)", expr: "(concat (: [] (List Int)) (: [] (List Int)))" },
  { id: "concat-nested", builtin: "concat", type: "(List {:k String})", expr: '(concat [{:k "a"}] [{:k "😀"}])' },

  { id: "conj-empty", builtin: "conj", type: "(List Int)", expr: "(conj (: [] (List Int)) 1)" },
  { id: "conj-nested-record", builtin: "conj", type: "(List {:x Int :y {:z String}})", expr: '(conj [{:x 1 :y {:z "a"}}] {:x 2 :y {:z "😀"}})' },

  { id: "includes-string", builtin: "includes?", type: "Bool", expr: '(includes? "a😀b" "😀")' },
  { id: "includes-list-record", builtin: "includes?", type: "Bool", expr: "(includes? [{:a 1} {:a 2}] {:a 2})" },
  { id: "includes-list-nan", builtin: "includes?", type: "Bool", expr: "(includes? [(sqrt -1.0)] (sqrt -1.0))" },
];

const DECLARED_DIFFERENCES: readonly DeclaredDifference[] = [
  {
    id: "add-neg-zero-1",
    builtin: "+",
    reason:
      "Known bug in pure defaultBuiltins['+']: folds from initial 0 so 0 + (-0.0) yields +0.0, whereas Effect interpreter starts from args[0] (-0.0).",
    pureVm: { exit: "success", value: false },
    effect: { exit: "success", value: true },
  },
  {
    id: "add-neg-zero-2",
    builtin: "+",
    reason:
      "Known bug in pure defaultBuiltins['+']: pure VM inlines 2-arg + to Op.ADD (-0.0 + -0.0 = -0.0, matching Effect), while compile-time tree evaluator calls defaultBuiltins['+'] which folds from 0 (+0.0).",
    pureVm: { exit: "success", value: true },
    pureTree: { exit: "success", value: false },
    effect: { exit: "success", value: true },
  },
  {
    id: "add-neg-zero-3",
    builtin: "+",
    reason:
      "Known bug in pure defaultBuiltins['+']: 3-arg + invokes defaultBuiltins['+'] in both VM and tree evaluator, folding from 0 (+0.0), whereas Effect interpreter starts from args[0] (-0.0).",
    pureVm: { exit: "success", value: false },
    effect: { exit: "success", value: true },
  },
  {
    id: "quot-zero-divisor",
    builtin: "quot",
    reason:
      "Pure evaluator rejects zero divisor in quot as nonzero-divisor (div-zero); Effect interpreter delegates to checkFormaInt(Math.trunc(a / 0)) -> safe-integer range (int-range) to match generated Effect TypeScript (pinned in backend-parity).",
    pureVm: { exit: "error", kind: "div-zero" },
    effect: { exit: "error", kind: "int-range" },
  },
  {
    id: "count-record",
    builtin: "count",
    reason:
      "Known gap: pure evaluator returns Map.size (2) for records; Effect interpreter evaluates plain-object .length -> undefined (null) to match generated Effect TypeScript.",
    pureVm: { exit: "success", value: 2 },
    effect: { exit: "success", value: null },
  },
  {
    id: "empty-record",
    builtin: "empty?",
    reason:
      "Known gap: pure evaluator returns true for empty Map {}; Effect interpreter evaluates plain-object .length === 0 -> false to match generated Effect TypeScript.",
    pureVm: { exit: "success", value: true },
    effect: { exit: "success", value: false },
  },
  {
    id: "upcase-unicode",
    builtin: "upcase",
    reason:
      "Legacy spelling split (recorded in builtins/contracts.ts): defaultBuiltins registers `upper` instead of `upcase`, so `upcase` is unbound in the pure evaluator.",
    pureVm: { exit: "error", kind: "unbound" },
    effect: { exit: "success", value: "STRASSE 😀" },
  },
  {
    id: "downcase-unicode",
    builtin: "downcase",
    reason:
      "Legacy spelling split (recorded in builtins/contracts.ts): defaultBuiltins registers `lower` instead of `downcase`, so `downcase` is unbound in the pure evaluator.",
    pureVm: { exit: "error", kind: "unbound" },
    effect: { exit: "success", value: "strasse 😀" },
  },
  {
    id: "join-strings",
    builtin: "join",
    reason:
      "Legacy gap (recorded in builtins/contracts.ts): `join` is absent from defaultBuiltins and unbound in the pure evaluator.",
    pureVm: { exit: "error", kind: "unbound" },
    effect: { exit: "success", value: "a-😀-b" },
  },
  {
    id: "sum-empty",
    builtin: "sum",
    reason: "Effect-only builtin (recorded in builtins/contracts.ts): `sum` is absent from defaultBuiltins.",
    pureVm: { exit: "error", kind: "unbound" },
    effect: { exit: "success", value: 0 },
  },
  {
    id: "sum-ints",
    builtin: "sum",
    reason: "Effect-only builtin (recorded in builtins/contracts.ts): `sum` is absent from defaultBuiltins.",
    pureVm: { exit: "error", kind: "unbound" },
    effect: { exit: "success", value: 6 },
  },
  {
    id: "sum-overflow",
    builtin: "sum",
    reason: "Effect-only builtin (recorded in builtins/contracts.ts): `sum` is absent from defaultBuiltins.",
    pureVm: { exit: "error", kind: "unbound" },
    effect: { exit: "error", kind: "int-range" },
  },
  {
    id: "includes-string",
    builtin: "includes?",
    reason:
      "Legacy spelling split (recorded in builtins/contracts.ts): defaultBuiltins registers `contains?` instead of `includes?`.",
    pureVm: { exit: "error", kind: "unbound" },
    effect: { exit: "success", value: true },
  },
  {
    id: "includes-list-record",
    builtin: "includes?",
    reason:
      "Legacy spelling split (recorded in builtins/contracts.ts): defaultBuiltins registers `contains?` instead of `includes?`.",
    pureVm: { exit: "error", kind: "unbound" },
    effect: { exit: "success", value: true },
  },
  {
    id: "includes-list-nan",
    builtin: "includes?",
    reason:
      "Legacy spelling split (recorded in builtins/contracts.ts): defaultBuiltins registers `contains?` instead of `includes?`.",
    pureVm: { exit: "error", kind: "unbound" },
    effect: { exit: "success", value: false },
  },
];

const declaredById = new Map<string, DeclaredDifference>();
for (const entry of DECLARED_DIFFERENCES) {
  declaredById.set(entry.id, entry);
}

describe("interpreter agreement on shared builtins", () => {
  test("every shared builtin has differential test coverage and declared differences are well-formed", () => {
    const covered = new Set(CASES.map((c) => c.builtin));
    for (const name of sharedBuiltins.keys()) {
      expect(covered.has(name), `shared builtin '${name}' is missing differential test cases`).toBe(true);
    }

    const caseIds = new Set(CASES.map((c) => c.id));
    expect(caseIds.size).toBe(CASES.length);
    for (const diff of DECLARED_DIFFERENCES) {
      expect(caseIds.has(diff.id), `declared difference references unknown case '${diff.id}'`).toBe(true);
      expect(diff.reason.length, `declared difference '${diff.id}' must state a reason`).toBeGreaterThan(0);
    }
  });

  test.each(CASES)("$id ($builtin)", async (item) => {
    const vmObs = runPure(item.expr, "vm");
    const treeObs = runPure(item.expr, "tree");
    const effectObs = await runEffect(item.type, item.expr);

    // Compare pure VM, pure compile-time tree evaluator, and Effect interpreter under two-directional guard.
    assertAgreement(item.id, vmObs, treeObs, effectObs, declaredById.get(item.id));
  });

  describe("two-directional guard", () => {
    test("fails on an undeclared disagreement", () => {
      expect(() =>
        assertAgreement(
          "synthetic-undeclared",
          { exit: "success", value: 1 },
          { exit: "success", value: 1 },
          { exit: "success", value: 2 },
          undefined,
        ),
      ).toThrow(/Undeclared interpreter disagreement/);
    });

    test("fails on a stale declared difference that now agrees", () => {
      const stale: DeclaredDifference = {
        id: "synthetic-stale",
        builtin: "+",
        reason: "example stale entry",
        pureVm: { exit: "success", value: 1 },
        effect: { exit: "success", value: 2 },
      };
      expect(() =>
        assertAgreement(
          stale.id,
          { exit: "success", value: 1 },
          { exit: "success", value: 1 },
          { exit: "success", value: 1 },
          stale,
        ),
      ).toThrow(/Stale declared difference/);
    });
  });
});
