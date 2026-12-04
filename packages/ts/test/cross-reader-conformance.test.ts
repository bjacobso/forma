/**
 * Cross-reader adversarial conformance suite (MetaKit Rule-24 inspired).
 *
 * Verifies exact observable agreement across Forma's independent readers:
 *   1. Tree-walk Evaluator (`Evaluator.evaluateCompileTimeExprs`)
 *   2. Bytecode VM (`VM.compileProgram` + `VM.runChunkWithStats`)
 *   3. Bounded-explorer pure decidable evaluator (`exploreWorkflowModel`)
 *
 * All generated cases are deterministically seeded so any divergence prints
 * the exact seed, source expression, and per-reader outcome.
 */

import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { Reader, Evaluator, VM } from "../src/index.js";
import { Env } from "../src/Env.js";
import { defaultBuiltins as builtins } from "../src/builtins/index.js";
import { buildVMGlobals } from "../src/evaluator/vm-bridge.js";
import type { KValue } from "../src/Evaluator.js";
import {
  canonicalizeState,
  exploreWorkflowModel,
  parseWorkflowExpr,
  type WorkflowModelSpec,
  type WorkflowValue,
} from "../src/verification/bounded-explorer.js";

// ---------------------------------------------------------------------------
// Reader Harnesses & Canonical Value Projection
// ---------------------------------------------------------------------------

const preludeEnv = Evaluator.buildKernelExpansionEnv({ builtins });
const MAX_SAFE = Number.MAX_SAFE_INTEGER; // 9007199254740991
const MIN_SAFE = Number.MIN_SAFE_INTEGER; // -9007199254740991

type KernelOutcome =
  | { readonly kind: "value"; readonly printed: string; readonly canonical: string }
  | { readonly kind: "error"; readonly tag: string; readonly message: string };

type ExplorerOutcome =
  | { readonly kind: "value"; readonly canonical: string }
  | { readonly kind: "error"; readonly reason: string; readonly message: string };

function stripLeadingColon(key: string): string {
  return key.startsWith(":") ? key.slice(1) : key;
}

function kValueToWorkflowValue(value: KValue): WorkflowValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return value === 0 ? 0 : value;
  }
  if (Evaluator.isKKeyword(value) || Evaluator.isKSymbol(value)) {
    return value.name;
  }
  if (Evaluator.isKList(value)) {
    return value.map(kValueToWorkflowValue);
  }
  if (Evaluator.isKMap(value)) {
    const out: Record<string, WorkflowValue> = {};
    for (const [k, v] of value) {
      out[stripLeadingColon(k)] = kValueToWorkflowValue(v);
    }
    return out;
  }
  return Evaluator.isKFn(value) ? "<function>" : Evaluator.printKValue(value);
}

function expandSource(source: string) {
  const parsed = Reader.toSExprMany(Reader.parse(source).redTree);
  return Evaluator.expandKernelExprsSync(parsed, { builtins, preludeEnv }).expanded;
}

function evalTreeWalk(source: string): KernelOutcome {
  try {
    const exprs = expandSource(source);
    const result = Effect.runSync(
      Evaluator.evaluateCompileTimeExprs(exprs, { builtins, stepLimit: 20_000 }),
    );
    const printed = Evaluator.isKFn(result.value)
      ? "<function>"
      : Evaluator.printKValue(result.value);
    return {
      kind: "value",
      printed,
      canonical: canonicalizeState(kValueToWorkflowValue(result.value)),
    };
  } catch (error) {
    const err = error as { _tag?: string; name?: string; message?: string };
    return {
      kind: "error",
      tag: err._tag ?? err.name ?? "Error",
      message: err.message ?? String(error),
    };
  }
}

function evalBytecodeVM(source: string): KernelOutcome {
  try {
    const exprs = expandSource(source);
    const env = Env.empty();
    const compiled = VM.compileProgram(exprs, { builtins, env, normalized: true });
    const result = Effect.runSync(
      VM.runChunkWithStats(compiled.chunk, {
        builtins: compiled.builtinRegistry.toArray(builtins),
        builtinLookup: compiled.builtinRegistry.toMap(builtins),
        globals: buildVMGlobals(compiled.globals, env),
        strictGlobals: true,
        globalNames: Array.from({ length: compiled.globals.count }, (_, i) =>
          compiled.globals.nameAt(i),
        ),
        stepLimit: 20_000,
      }),
    );
    const printed = Evaluator.isKFn(result.value)
      ? "<function>"
      : Evaluator.printKValue(result.value);
    return {
      kind: "value",
      printed,
      canonical: canonicalizeState(kValueToWorkflowValue(result.value)),
    };
  } catch (error) {
    const err = error as { _tag?: string; name?: string; message?: string };
    return {
      kind: "error",
      tag: err._tag ?? err.name ?? "Error",
      message: err.message ?? String(error),
    };
  }
}

const EXPLORER_GUARD = parseWorkflowExpr("(= (get state :done) false)");
const EXPLORER_WHEN = parseWorkflowExpr("(= (get state :done) true)");
const EXPLORER_HOLDS = parseWorkflowExpr("false");

function evalBoundedExplorer(source: string): ExplorerOutcome {
  const model: WorkflowModelSpec = {
    name: "CrossReaderProbe",
    domains: {},
    initialStates: [{ done: false }],
    transitions: [
      {
        name: "eval",
        params: [],
        guard: EXPLORER_GUARD,
        update: parseWorkflowExpr(`{:done true :val ${source}}`),
      },
    ],
    laws: [
      {
        name: "capture",
        when: EXPLORER_WHEN,
        holds: EXPLORER_HOLDS,
      },
    ],
    assumptions: [],
  };

  const report = exploreWorkflowModel(model, {
    maxStates: 4,
    maxDepth: 1,
    maxEdges: 4,
  });

  if (report.verdict === "counterexample" && report.counterexample) {
    const violating = report.counterexample.violatingState as Readonly<
      Record<string, WorkflowValue>
    >;
    const value = violating.val ?? null;
    return { kind: "value", canonical: canonicalizeState(value) };
  }

  return {
    kind: "error",
    reason: report.inconclusiveReason ?? report.verdict,
    message:
      report.inconclusiveMessage ??
      report.unsupportedOperations.map((u) => u.reason).join("; "),
  };
}

function assertTwoWayAgreement(
  source: string,
  context: string,
  expectKind?: "value" | "error",
): KernelOutcome {
  const tree = evalTreeWalk(source);
  const vm = evalBytecodeVM(source);

  if (expectKind) {
    expect(tree.kind, `[${context}] tree-walk kind for: ${source}`).toBe(expectKind);
    expect(vm.kind, `[${context}] VM kind for: ${source}`).toBe(expectKind);
  }

  expect(vm.kind, `[${context}] tree-walk vs VM kind mismatch for: ${source}`).toBe(tree.kind);
  if (tree.kind === "value" && vm.kind === "value") {
    expect(vm.printed, `[${context}] tree-walk vs VM printed mismatch for: ${source}`).toBe(
      tree.printed,
    );
    expect(vm.canonical, `[${context}] tree-walk vs VM canonical mismatch for: ${source}`).toBe(
      tree.canonical,
    );
  } else if (tree.kind === "error" && vm.kind === "error") {
    expect(vm.tag, `[${context}] tree-walk vs VM error tag mismatch for: ${source}`).toBe(
      tree.tag,
    );
  }
  return tree;
}

function assertThreeWayAgreement(
  source: string,
  context: string,
): { readonly tree: KernelOutcome; readonly explorer: ExplorerOutcome } {
  const tree = assertTwoWayAgreement(source, context, "value");
  const explorer = evalBoundedExplorer(source);

  expect(
    explorer.kind,
    `[${context}] bounded-explorer failed (${explorer.kind === "error" ? explorer.message : ""}) for: ${source}`,
  ).toBe("value");

  if (tree.kind === "value" && explorer.kind === "value") {
    expect(
      explorer.canonical,
      `[${context}] bounded-explorer vs kernel canonical mismatch for: ${source}`,
    ).toBe(tree.canonical);
  }

  return { tree, explorer };
}

// ---------------------------------------------------------------------------
// Deterministic Seeded PRNG (Mulberry32)
// ---------------------------------------------------------------------------

interface Rng {
  next(): number;
  int(maxExclusive: number): number;
  pick<T>(items: readonly T[]): T;
  chance(probability: number): boolean;
}

function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(maxExclusive: number): number {
      return Math.floor(next() * maxExclusive);
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(next() * items.length)]!;
    },
    chance(probability: number): boolean {
      return next() < probability;
    },
  };
}

// ---------------------------------------------------------------------------
// Adversarial Compound Expression Generators
// ---------------------------------------------------------------------------

type ValueKind = "int" | "bool" | "map" | "list" | "option" | "any";
interface EnvBinding {
  readonly name: string;
  readonly kind: ValueKind;
}

const MODERATE_INTS = [0, -1, 1, -2, 2, 7, -7, 42, -42, 1000, -1000] as const;
const BOUNDARY_INTS = [
  0,
  -1,
  1,
  -2,
  2,
  42,
  1_000_000,
  -1_000_000,
  MAX_SAFE,
  MIN_SAFE,
] as const;
const KEYS = [":a", ":b", ":c", ":k"] as const;
const VAR_NAMES = ["x", "y", "z", "v", "acc"] as const;

/** Guaranteed runtime failure in all 3 readers if actually evaluated. */
const DECIDABLE_POISONS = ["(+ nil 1)", '(< "bad" 0)', "(- false 1)"] as const;

/** Guaranteed runtime failure in Evaluator + VM if actually evaluated. */
const KERNEL_POISONS = [
  "(first 1)",
  "(mod 1 0)",
  "(quot 1 0)",
  '(fail "untaken-branch")',
  `(+ ${MAX_SAFE} 1)`,
  "(+ nil 1)",
] as const;

function pickBoundVar(rng: Rng, env: readonly EnvBinding[], kind: ValueKind): string | undefined {
  const matches =
    kind === "any" ? env : env.filter((binding) => binding.kind === kind);
  return matches.length > 0 ? rng.pick(matches).name : undefined;
}

/**
 * Generates compound expressions inside the pure decidable subset supported
 * by all 3 readers (Tree-walk Evaluator, Bytecode VM, Bounded-Explorer).
 */
function genDecidableExpr(
  rng: Rng,
  kind: ValueKind,
  depth: number,
  env: readonly EnvBinding[],
): string {
  // Base case or variable reference
  if (depth <= 0) {
    const bound = pickBoundVar(rng, env, kind);
    if (bound && rng.chance(0.45)) return bound;
    return genDecidableAtom(rng, kind);
  }

  // Occasionally reuse an in-scope variable to exercise lexical scoping & shadowing
  const bound = pickBoundVar(rng, env, kind);
  if (bound && rng.chance(0.18)) return bound;

  // Compound let with shadowing (valid for any target kind)
  if (rng.chance(0.22)) {
    const varName = rng.pick(VAR_NAMES);
    const bindKind = rng.pick(["int", "bool", "map", "list"] as const);
    const bindExpr = genDecidableExpr(rng, bindKind, depth - 1, env);
    const nextEnv: EnvBinding[] = [
      ...env.filter((b) => b.name !== varName),
      { name: varName, kind: bindKind },
    ];
    // 50% chance of same-vector sequential binding or shadowing
    if (rng.chance(0.5)) {
      const secondName = rng.chance(0.5) ? varName : rng.pick(VAR_NAMES);
      const secondKind: ValueKind = bindKind === "int" ? "int" : "bool";
      const secondExpr =
        secondKind === "int"
          ? `(+ ${varName} ${rng.pick(MODERATE_INTS)})`
          : `(not (nil? ${varName}))`;
      const finalEnv: EnvBinding[] = [
        ...nextEnv.filter((b) => b.name !== secondName),
        { name: secondName, kind: secondKind },
      ];
      const body = genDecidableExpr(rng, kind, depth - 1, finalEnv);
      return `(let [${varName} ${bindExpr} ${secondName} ${secondExpr}] ${body})`;
    }
    const body = genDecidableExpr(rng, kind, depth - 1, nextEnv);
    return `(let [${varName} ${bindExpr}] ${body})`;
  }

  // Short-circuiting conditional with poison in untaken branch
  if (rng.chance(0.22)) {
    const poison = rng.pick(DECIDABLE_POISONS);
    const live = genDecidableExpr(rng, kind, depth - 1, env);
    const variant = rng.int(4);
    if (variant === 0) {
      // Truthy condition (including non-boolean truthy values: 0, "", [], {})
      const truthyCond = rng.pick([
        "true",
        "0",
        '""',
        "[]",
        "{}",
        `(= ${rng.pick(BOUNDARY_INTS)} ${rng.pick(BOUNDARY_INTS)})`,
      ]);
      if (truthyCond.startsWith("(= ")) {
        const alt = genDecidableExpr(rng, kind, depth - 1, env);
        return `(if ${truthyCond} ${live} ${alt})`;
      }
      return `(if ${truthyCond} ${live} ${poison})`;
    }
    if (variant === 1) {
      // Falsy condition (false or nil) skips the then-branch poison
      const falsyCond = rng.pick(["false", "nil"]);
      return `(if ${falsyCond} ${poison} ${live})`;
    }
    if (variant === 2) {
      // cond with dead first clause and :else fallback
      const condExpr = genDecidableExpr(rng, "bool", depth - 1, env);
      const alt = genDecidableExpr(rng, kind, depth - 1, env);
      return `(cond false ${poison} ${condExpr} ${live} :else ${alt})`;
    }
    // Nested if with boolean predicate
    const condExpr = genDecidableExpr(rng, "bool", depth - 1, env);
    const alt = genDecidableExpr(rng, kind, depth - 1, env);
    return `(if ${condExpr} ${live} ${alt})`;
  }

  switch (kind) {
    case "int":
      return genDecidableInt(rng, depth, env);
    case "bool":
      return genDecidableBool(rng, depth, env);
    case "map":
      return genDecidableMap(rng, depth, env);
    case "list":
      return genDecidableList(rng, depth, env);
    default:
      return genDecidableExpr(
        rng,
        rng.pick(["int", "bool", "map", "list"] as const),
        depth,
        env,
      );
  }
}

function genDecidableAtom(rng: Rng, kind: ValueKind): string {
  switch (kind) {
    case "int":
      return String(rng.pick(MODERATE_INTS));
    case "bool":
      return rng.pick(["true", "false"]);
    case "map": {
      if (rng.chance(0.4)) return "{}";
      const k1 = rng.pick(KEYS);
      const k2 = rng.pick(KEYS.filter((k) => k !== k1));
      return `{${k1} ${rng.pick(MODERATE_INTS)} ${k2} ${rng.pick(["nil", "false", "true", "0"])}}`;
    }
    case "list":
      return rng.chance(0.4)
        ? "[]"
        : `[${rng.pick(MODERATE_INTS)} ${rng.pick(MODERATE_INTS)}]`;
    default:
      return rng.pick(["nil", "true", "false", "0", "-1", '""', "[]", "{}"]);
  }
}

function genDecidableInt(rng: Rng, depth: number, env: readonly EnvBinding[]): string {
  const choice = rng.int(6);
  if (choice === 0) {
    return `(+ ${genDecidableExpr(rng, "int", depth - 1, env)} ${genDecidableExpr(rng, "int", depth - 1, env)})`;
  }
  if (choice === 1) {
    return `(- ${genDecidableExpr(rng, "int", depth - 1, env)} ${genDecidableExpr(rng, "int", depth - 1, env)})`;
  }
  if (choice === 2) {
    return `(- ${genDecidableExpr(rng, "int", depth - 1, env)})`;
  }
  if (choice === 3) {
    const coll = genDecidableExpr(rng, rng.chance(0.5) ? "list" : "map", depth - 1, env);
    return `(count ${coll})`;
  }
  if (choice === 4) {
    // Map lookup with integer fallback (exercises present vs missing vs nil-valued key)
    const m = genDecidableExpr(rng, "map", depth - 1, env);
    const k = rng.pick(KEYS);
    const fallback = String(rng.pick(MODERATE_INTS));
    return `(let [v (get ${m} ${k} ${fallback})] (if (nil? v) ${fallback} (if (= v false) -1 (if (= v true) 1 v))))`;
  }
  return String(rng.pick(MODERATE_INTS));
}

function genDecidableBool(rng: Rng, depth: number, env: readonly EnvBinding[]): string {
  const choice = rng.int(8);
  if (choice === 0) {
    const op = rng.pick(["<", "<=", ">", ">=", "=", "!="] as const);
    // Include boundary safe ints in comparisons
    const lhs = rng.chance(0.35)
      ? String(rng.pick(BOUNDARY_INTS))
      : genDecidableExpr(rng, "int", depth - 1, env);
    const rhs = rng.chance(0.35)
      ? String(rng.pick(BOUNDARY_INTS))
      : genDecidableExpr(rng, "int", depth - 1, env);
    return `(${op} ${lhs} ${rhs})`;
  }
  if (choice === 1) {
    // Short-circuiting and with poison after false/nil
    if (rng.chance(0.45)) {
      return `(not (not (and false ${rng.pick(DECIDABLE_POISONS)})))`;
    }
    return `(and ${genDecidableExpr(rng, "bool", depth - 1, env)} ${genDecidableExpr(rng, "bool", depth - 1, env)})`;
  }
  if (choice === 2) {
    // Short-circuiting or with poison after true
    if (rng.chance(0.45)) {
      return `(or true ${rng.pick(DECIDABLE_POISONS)})`;
    }
    return `(or ${genDecidableExpr(rng, "bool", depth - 1, env)} ${genDecidableExpr(rng, "bool", depth - 1, env)})`;
  }
  if (choice === 3) {
    return `(not ${genDecidableExpr(rng, "bool", depth - 1, env)})`;
  }
  if (choice === 4) {
    const coll = genDecidableExpr(rng, rng.chance(0.5) ? "list" : "map", depth - 1, env);
    return `(empty? ${coll})`;
  }
  if (choice === 5) {
    const m = genDecidableExpr(rng, "map", depth - 1, env);
    return `(contains? ${m} ${rng.pick(KEYS)})`;
  }
  if (choice === 6) {
    // every? with inline fn (possibly shadowing an outer binding)
    const param = rng.pick(["x", "v"] as const);
    const lst = genDecidableExpr(rng, "list", depth - 1, env);
    const fnEnv: EnvBinding[] = [
      ...env.filter((b) => b.name !== param),
      { name: param, kind: "int" },
    ];
    const predBody = genDecidableExpr(rng, "bool", depth - 1, fnEnv);
    return `(every? (fn [${param}] ${predBody}) ${lst})`;
  }
  return `(nil? (get ${genDecidableExpr(rng, "map", depth - 1, env)} ${rng.pick(KEYS)}))`;
}

function genDecidableMap(rng: Rng, depth: number, env: readonly EnvBinding[]): string {
  const choice = rng.int(4);
  if (choice === 0) {
    const base = genDecidableExpr(rng, "map", depth - 1, env);
    const k = rng.pick(KEYS);
    const v = rng.chance(0.25) ? "nil" : genDecidableExpr(rng, "int", depth - 1, env);
    return `(assoc ${base} ${k} ${v})`;
  }
  if (choice === 1) {
    const base = genDecidableExpr(rng, "map", depth - 1, env);
    return `(dissoc ${base} ${rng.pick(KEYS)})`;
  }
  if (choice === 2) {
    // Nested record/map
    const inner = genDecidableExpr(rng, "map", depth - 1, env);
    const countVal = genDecidableExpr(rng, "int", depth - 1, env);
    return `{:nested ${inner} :n ${countVal} :empty {}}`;
  }
  return "{}";
}

function genDecidableList(rng: Rng, depth: number, env: readonly EnvBinding[]): string {
  const choice = rng.int(5);
  if (choice === 0) {
    const base = genDecidableExpr(rng, "list", depth - 1, env);
    const item = genDecidableExpr(rng, "int", depth - 1, env);
    return `(conj ${base} ${item})`;
  }
  if (choice === 1) {
    const param = rng.pick(["x", "y"] as const);
    const base = genDecidableExpr(rng, "list", depth - 1, env);
    const fnEnv: EnvBinding[] = [
      ...env.filter((b) => b.name !== param),
      { name: param, kind: "int" },
    ];
    const body = genDecidableExpr(rng, "int", depth - 1, fnEnv);
    return `(map (fn [${param}] ${body}) ${base})`;
  }
  if (choice === 2) {
    const param = rng.pick(["x", "y"] as const);
    const base = genDecidableExpr(rng, "list", depth - 1, env);
    const fnEnv: EnvBinding[] = [
      ...env.filter((b) => b.name !== param),
      { name: param, kind: "int" },
    ];
    const body = genDecidableExpr(rng, "bool", depth - 1, fnEnv);
    return `(filter (fn [${param}] ${body}) ${base})`;
  }
  if (choice === 3) {
    return `[${genDecidableExpr(rng, "int", depth - 1, env)} ${genDecidableExpr(rng, "int", depth - 1, env)}]`;
  }
  return "[]";
}

/**
 * Generates richer compound expressions for the 2-way Evaluator vs. VM sweep,
 * adding Option (`Some` / `None`), `match`, inline `fn` application, closures
 * over shadowed bindings, and full integer arithmetic (`*`, `mod`, `quot`).
 */
function genKernelExpr(
  rng: Rng,
  kind: ValueKind,
  depth: number,
  env: readonly EnvBinding[],
): string {
  if (depth <= 0) {
    if (kind === "option") {
      return rng.chance(0.45) ? "None" : `(Some ${rng.pick(BOUNDARY_INTS)})`;
    }
    return genDecidableExpr(rng, kind, 0, env);
  }

  // Option + match with untaken poison branch
  if (kind === "option") {
    const variant = rng.int(4);
    if (variant === 0) return "None";
    if (variant === 1) {
      return `(Some ${genKernelExpr(rng, rng.pick(["int", "bool", "map", "list"] as const), depth - 1, env)})`;
    }
    if (variant === 2) {
      return `(Some ${rng.pick(["nil", "false", "0", "[]", "{}"])})`;
    }
    const cond = genKernelExpr(rng, "bool", depth - 1, env);
    return `(if ${cond} (Some ${genKernelExpr(rng, "int", depth - 1, env)}) None)`;
  }

  // Exercise match on Option with untaken poison arm
  if (rng.chance(0.24)) {
    const optExpr = genKernelExpr(rng, "option", depth - 1, env);
    const binder = rng.pick(VAR_NAMES);
    const someBody = genKernelExpr(rng, kind, depth - 1, [
      ...env.filter((b) => b.name !== binder),
      { name: binder, kind: "any" },
    ]);
    const noneBody = genKernelExpr(rng, kind, depth - 1, env);
    if (rng.chance(0.35)) {
      const poison = rng.pick(KERNEL_POISONS);
      return rng.chance(0.5)
        ? `(match (Some ${genKernelExpr(rng, "int", depth - 1, env)}) (Some ${binder}) ${someBody} None ${poison})`
        : `(match None (Some ${binder}) ${poison} None ${noneBody})`;
    }
    return `(match ${optExpr} (Some ${binder}) ${someBody} None ${noneBody})`;
  }

  // Exercise inline fn application & closure capture across shadowing
  if (rng.chance(0.22)) {
    const p1 = rng.pick(["x", "y"] as const);
    const p2 = p1 === "x" ? "y" : "x";
    const arg1 = genKernelExpr(rng, "int", depth - 1, env);
    const arg2 = genKernelExpr(rng, "int", depth - 1, env);
    const fnEnv: EnvBinding[] = [
      ...env.filter((b) => b.name !== p1 && b.name !== p2),
      { name: p1, kind: "int" },
      { name: p2, kind: "int" },
    ];
    const body = genKernelExpr(rng, kind, depth - 1, fnEnv);
    if (rng.chance(0.5)) {
      // Closure captures p1 before p1 is shadowed in the same let
      return `(let [${p1} ${arg1} __f (fn [${p2}] ${body}) ${p1} ${rng.pick(BOUNDARY_INTS)}] (__f ${arg2}))`;
    }
    return `((fn [${p1} ${p2}] ${body}) ${arg1} ${arg2})`;
  }

  // Exercise full integer ops (*, mod, quot, abs, min, max)
  if (kind === "int" && rng.chance(0.45)) {
    const a = genKernelExpr(rng, "int", depth - 1, env);
    const b = genKernelExpr(rng, "int", depth - 1, env);
    const op = rng.pick(["+", "-", "*", "mod", "quot", "min", "max"] as const);
    if (op === "mod" || op === "quot") {
      // Ensure nonzero divisor while exercising negative/positive divisors
      const divisor = rng.pick([-7, -3, -1, 1, 2, 3, 7] as const);
      return `(${op} ${a} ${divisor})`;
    }
    if (op === "*") {
      // Keep multiplication within safe int range
      const smallA = rng.pick([-100, -7, -1, 0, 1, 7, 100] as const);
      const smallB = rng.pick([-100, -7, -1, 0, 1, 7, 100] as const);
      return `(* ${smallA} ${smallB})`;
    }
    return `(${op} ${a} ${b})`;
  }

  return genDecidableExpr(rng, kind, depth, env);
}

// ---------------------------------------------------------------------------
// 1. Targeted Regression Assertions: 3-Way (Evaluator, VM, Bounded-Explorer)
// ---------------------------------------------------------------------------

describe("cross-reader targeted regressions (3-way: Evaluator, VM, bounded-explorer)", () => {
  test.each([
    [
      "boundary safe integers and comparisons",
      `{:zero 0
        :neg-zero (- 0)
        :neg-one -1
        :one 1
        :max ${MAX_SAFE}
        :min ${MIN_SAFE}
        :max-eq (= ${MAX_SAFE} (+ (- ${MAX_SAFE} 1) 1))
        :min-lt (< ${MIN_SAFE} ${MAX_SAFE})
        :neg-lt (< -1 0)
        :zero-lte (<= 0 0)}`,
    ],
    [
      "nil vs false vs 0 vs empty string vs empty collections truthiness",
      `{:if-nil (if nil :t :f)
        :if-false (if false :t :f)
        :if-zero (if 0 :t :f)
        :if-empty-str (if "" :t :f)
        :if-empty-vec (if [] :t :f)
        :if-empty-map (if {} :t :f)
        :nil-q-nil (nil? nil)
        :nil-q-false (nil? false)
        :nil-q-zero (nil? 0)
        :nil-q-empty-map (nil? {})}`,
    ],
    [
      "get with nil-valued key vs missing key fallback",
      `(let [m {:a nil :b false :c 0}]
         {:present-nil (get m :a 99)
          :present-false (get m :b 99)
          :present-zero (get m :c 99)
          :missing (get m :missing 99)
          :missing-no-default (get m :missing)
          :contains-nil-val (contains? m :a)
          :contains-missing (contains? m :missing)})`,
    ],
    [
      "empty collections and nested record/map operations",
      `{:empty-vec-count (count [])
        :empty-map-count (count {})
        :empty-vec-q (empty? [])
        :empty-map-q (empty? {})
        :empty-nil-q (empty? nil)
        :conj-empty (conj [] 1 2)
        :dissoc-to-empty (dissoc (assoc {} :a 1) :a)
        :nested (assoc {:a {:b [] :c nil}} :a (assoc {:b [] :c nil} :b (conj [] 0)))
        :map-empty (map (fn [x] (+ x 1)) [])
        :filter-empty (filter (fn [x] (> x 0)) [])
        :every-empty (every? (fn [x] (> x 0)) [])}`,
    ],
    [
      "short-circuiting and untaken branches with poison expressions",
      `{:if-true (if true 1 (+ nil 1))
        :if-false (if false (< "bad" 0) 2)
        :if-zero-truthy (if 0 3 (+ nil 1))
        :if-nil-falsy (if nil (+ nil 1) 4)
        :and-false (and false (+ nil 1))
        :and-nil (and nil (< "bad" 0))
        :or-true (or true (+ nil 1))
        :or-zero (or 0 (< "bad" 0))
        :or-nil-then-val (or nil false 5)
        :cond-skip (cond false (+ nil 1) true 6 :else (< "bad" 0))
        :cond-else (cond nil (+ nil 1) false (< "bad" 0) :else 7)}`,
    ],
    [
      "variable shadowing across nested let, same-vector let, and inline fn",
      `(let [x 10
             y (+ x 5)
             x (+ y 1)]
         {:outer-shadowed x
          :inner-shadow (let [x -1] (+ x 2))
          :outer-restored x
          :fn-param-shadow (map (fn [x] (+ x 100)) [0 1 2])
          :fn-body-shadow (map (fn [y] (let [x (+ x y)] x)) [1 2])
          :filter-shadow (filter (fn [x] (> x 0)) [-2 -1 0 1 2])
          :every-shadow (every? (fn [x] (not (nil? x))) [0 false "" [] {}])})`,
    ],
  ])("%s", (label, source) => {
    assertThreeWayAgreement(source, `3-way regression: ${label}`);
  });
});

// ---------------------------------------------------------------------------
// 2. Targeted Regression Assertions: 2-Way (Evaluator vs. VM)
// ---------------------------------------------------------------------------

describe("cross-reader targeted regressions (2-way: Evaluator vs. VM)", () => {
  test.each([
    [
      "Option Some / None with nil, false, 0, and empty collections",
      `{:none None
        :some-nil (Some nil)
        :some-false (Some false)
        :some-zero (Some 0)
        :some-empty-vec (Some [])
        :some-empty-map (Some {})
        :nested-some (Some (Some 42))
        :eq-none (= None None)
        :neq-some-none (!= (Some nil) None)}`,
    ],
    [
      "match on Option with untaken poison arms and shadowed binders",
      `(let [v 999]
         {:match-some (match (Some 0) (Some v) (+ v 1) None (fail "untaken"))
          :match-none (match None (Some v) (mod 1 0) None v)
          :match-nested (match (Some (Some -1)) (Some (Some v)) (- v) _ (first 1))
          :match-nil-payload (match (Some nil) (Some v) (nil? v) None (fail "untaken"))
          :outer-v-intact v})`,
    ],
    [
      "match on empty/nested collections and maps with untaken poison arms",
      `{:empty-vec (match [] [] :empty _ (fail "untaken"))
        :vec-destructure (match [1 2 3] [a b & rest] {:a a :b b :rest rest} _ (first 1))
        :map-destructure (match {:a nil :b []} {:a x :b y} [(nil? x) (empty? y)] _ (fail "untaken"))
        :literal-zero (match 0 0 :zero -1 (fail "untaken") _ (mod 1 0))}`,
    ],
    [
      "closure capture across shadowing and inline fn application",
      `(let [x 1
             f (fn [y] (+ x y))
             x 100]
         {:captured (f 5)
          :inline-app ((fn [a b] (+ (* a 10) b)) 3 4)
          :shadow-builtin (let [+ (fn [a b] (- a b))] (+ 10 3))
          :restored-builtin (+ 10 3)
          :higher-order-shadow (let [x 7] ((fn [x] (let [f (fn [] x) x 99] (f))) 42))})`,
    ],
    [
      "short-circuiting skips kernel-level errors (overflow, div-by-zero, fail)",
      `{:if-overflow (if true 1 (+ ${MAX_SAFE} 1))
        :and-div0 (and false (mod 1 0))
        :or-fail (or 0 (fail "untaken"))
        :when-nil (when nil (first 1))
        :unless-truthy (unless [] (quot 1 0))}`,
    ],
  ])("%s", (label, source) => {
    assertTwoWayAgreement(source, `2-way regression: ${label}`, "value");
  });

  test.each([
    ["safe-int overflow on +", `(+ ${MAX_SAFE} 1)`],
    ["safe-int underflow on -", `(- ${MIN_SAFE} 1)`],
    ["mod by zero", "(mod 10 0)"],
    ["quot by zero", "(quot 10 0)"],
    ["first on non-list", "(first 42)"],
    ["explicit fail", '(fail "boom")'],
  ])("agrees on runtime error: %s", (label, source) => {
    assertTwoWayAgreement(source, `2-way error regression: ${label}`, "error");
  });
});

// ---------------------------------------------------------------------------
// 3. Deterministic Seeded Adversarial Sweeps
// ---------------------------------------------------------------------------

describe("cross-reader seeded adversarial sweeps", () => {
  test("3-way agreement across 150 seeded compound decidable expressions", () => {
    const TOTAL = 150;
    const kinds: readonly ValueKind[] = ["int", "bool", "map", "list"];

    for (let seed = 1; seed <= TOTAL; seed++) {
      const rng = createRng(seed * 2654435761);
      const targetKind = kinds[seed % kinds.length]!;
      const depth = 2 + (seed % 3); // depth 2..4
      const source = genDecidableExpr(rng, targetKind, depth, []);
      assertThreeWayAgreement(source, `3-way seed=${seed} kind=${targetKind} depth=${depth}`);
    }
  });

  test("2-way agreement across 250 seeded compound kernel expressions (Option, match, closures, shadowing)", () => {
    const TOTAL = 250;
    const kinds: readonly ValueKind[] = ["int", "bool", "map", "list", "option"];

    for (let i = 0; i < TOTAL; i++) {
      const seed = 1001 + i;
      const rng = createRng(seed * 2654435761);
      const targetKind = kinds[i % kinds.length]!;
      const depth = 2 + (i % 3); // depth 2..4
      const source = genKernelExpr(rng, targetKind, depth, []);
      assertTwoWayAgreement(
        source,
        `2-way seed=${seed} kind=${targetKind} depth=${depth}`,
        "value",
      );
    }
  });
});
