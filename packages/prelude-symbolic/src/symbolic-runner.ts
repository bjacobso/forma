/**
 * Symbolic verification runner, evaluator revalidator, canonical Forma S-expr
 * formatter, and legacy result projection.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import { createFiniteDomainSolverAdapter } from "./symbolic-finite.js";
export { createFiniteDomainSolverAdapter, type FiniteDomainSolverOptions } from "./symbolic-finite.js";
import { classifyVerdict } from "./symbolic-verdict.js";
import { Effect } from "effect";
import { sha256 } from "@forma-language/core/artifact";
import { defaultBuiltins } from "@forma-language/core/builtins";
import type { Diagnostic } from "@forma-language/core/diagnostic";
import {
  evaluate,
  isKMap,
  makePreludeLayer,
  printSExpr,
} from "@forma-language/core/evaluator";
import type { SExpr } from "@forma-language/core/reader";
import type { EvidenceTrustAccount } from "@forma-language/core/store-policies";
import {
  elaborateSymbolicProgram,
  type ElaborateSymbolicOptions,
} from "./symbolic-elaborate.js";
import {
  emitSmtLib2,
  parseSmtModel,
} from "./symbolic-smtlib.js";
import {
  SYMBOLIC_SEMANTICS_VERSION,
  SYMBOLIC_SOURCE_HASH_VERSION,
  isSymbolicAbsent,
  type MissingSemantics,
  type SmtSolverAdapter,
  type SymbolicModel,
  type SymbolicObligation,
  type SymbolicReport,
  type SymbolicResult,
  type SymbolicSort,
  type SymbolicValue,
  type SymbolicVarBinding,
  type SymbolicWitness,
  type WitnessFactValue,
} from "./symbolic-types.js";

// ---------------------------------------------------------------------------
// Canonical Forma S-Expr Formatting
// ---------------------------------------------------------------------------

/**
 * Format a reconstructed `SymbolicValue` as canonical Forma S-expr syntax.
 */
export function formatSymbolicValue(
  value: SymbolicValue,
  sort?: SymbolicSort,
): string {
  if (value === null) {
    return "null";
  }
  if (isSymbolicAbsent(value)) {
    return "absent";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return String(value);
  }
  if (typeof value === "string") {
    const innerSort = sort?.kind === "Presence" ? sort.inner : sort;
    if (innerSort?.kind === "StringLiteralUnion") {
      return JSON.stringify(value);
    }
    // Keywords (":admin") and nullary Tagged constructors ("Admin") print directly.
    return value;
  }
  const recordFields = sort?.kind === "Record" ? sort.fields : undefined;
  const entries = Object.entries(value)
    .map(([k, v]) => `:${k} ${formatSymbolicValue(v, recordFields?.[k])}`)
    .join(" ");
  return `{${entries}}`;
}

function formatReplayValue(
  value: SymbolicValue,
  sort?: SymbolicSort,
): string {
  if (value === null) {
    return ":__forma_null__";
  }
  if (isSymbolicAbsent(value)) {
    return ":__forma_absent__";
  }
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return formatSymbolicValue(value, sort);
  }
  const recordFields = sort?.kind === "Record" ? sort.fields : undefined;
  const entries = Object.entries(value)
    .map(([k, v]) => `:${k} ${formatReplayValue(v, recordFields?.[k])}`)
    .join(" ");
  return `{${entries}}`;
}

function sortUsesPresence(sort: SymbolicSort): boolean {
  if (sort.kind === "Presence") return true;
  if (sort.kind === "Record") {
    return Object.values(sort.fields).some(sortUsesPresence);
  }
  return false;
}

/**
 * Flatten a reconstructed nested `SymbolicModel` into typed JSON assignments
 * keyed by authored dotted fact paths (e.g. `"job.custom_attributes.site_type"`),
 * distinctly preserving `null` vs `SYMBOLIC_ABSENT` (`{ $absent: true }`).
 */
export function flattenModelToDottedPaths(
  model: SymbolicModel,
  vars: readonly SymbolicVarBinding[],
): Readonly<Record<string, WitnessFactValue>> {
  const out: Record<string, WitnessFactValue> = {};
  const walk = (path: readonly string[], sort: SymbolicSort, val: SymbolicValue): void => {
    if (sort.kind === "Record" && typeof val === "object" && val !== null && !isSymbolicAbsent(val)) {
      for (const fieldName of Object.keys(sort.fields)) {
        if (Object.hasOwn(val, fieldName)) {
          walk([...path, fieldName], sort.fields[fieldName]!, val[fieldName]!);
        }
      }
      return;
    }
    out[path.join(".")] = val as WitnessFactValue;
  };
  for (const v of vars) {
    if (Object.hasOwn(model, v.name)) {
      walk([v.name], v.sort, model[v.name]!);
    }
  }
  return out;
}

/**
 * Format a witness or counterexample model as canonical Forma S-expr output:
 * - `(counterexample name {:emp {:review-required? true :review-done? false}})`
 * - `(witness name {:x 6 :y 4})`
 */
export function formatSymbolicModel(
  kind: "counterexample" | "witness",
  name: string,
  model: SymbolicModel,
): string {
  return `(${kind} ${name} ${formatSymbolicValue(model)})`;
}

// ---------------------------------------------------------------------------
// Evaluator Revalidation
// ---------------------------------------------------------------------------

function sliceOrPrint(expr: SExpr, source: string, sourceId: string): string {
  if (expr.loc.sourceId === undefined || expr.loc.sourceId === sourceId) {
    const sliced = source.slice(expr.loc.start, expr.loc.end);
    if (sliced.trim().length > 0) return sliced;
  }
  return printSExpr(expr);
}

interface RevalidationOutcome {
  readonly ok: boolean;
  readonly detail?: string | undefined;
}

function desugarDottedPath(
  name: string,
  qualifiedConstructors: ReadonlySet<string>,
): string {
  if (!name.includes(".") || name.startsWith(":")) return name;
  const parts = name.split(".");
  if (parts.length < 2 || parts.some((p) => p.length === 0)) return name;
  if (qualifiedConstructors.has(name)) return name;
  let acc = parts[0]!;
  for (let i = 1; i < parts.length; i++) {
    acc = `(get ${acc} :${parts[i]!})`;
  }
  return acc;
}

function emitStandardReplayExpr(
  expr: SExpr,
  qualifiedConstructors: ReadonlySet<string>,
): string {
  if (expr._tag === "Sym") {
    return desugarDottedPath(expr.name, qualifiedConstructors);
  }
  if (expr._tag === "List") {
    return `(${expr.items.map((item) => emitStandardReplayExpr(item, qualifiedConstructors)).join(" ")})`;
  }
  if (expr._tag === "Vector") {
    return `[${expr.items.map((item) => emitStandardReplayExpr(item, qualifiedConstructors)).join(" ")}]`;
  }
  if (expr._tag === "Map") {
    return `{${expr.pairs.map(([k, v]) => `${emitStandardReplayExpr(k, qualifiedConstructors)} ${emitStandardReplayExpr(v, qualifiedConstructors)}`).join(" ")}}`;
  }
  return printSExpr(expr);
}

function emitPresenceReplayExpr(
  expr: SExpr,
  mode: MissingSemantics,
  qualifiedConstructors: ReadonlySet<string>,
): string {
  if (expr._tag === "Sym") {
    return desugarDottedPath(expr.name, qualifiedConstructors);
  }
  if (expr._tag === "List" && expr.items.length > 0 && expr.items[0]?._tag === "Sym") {
    const op = expr.items[0].name;
    const args = expr.items.slice(1);
    const sub = (e: SExpr) => emitPresenceReplayExpr(e, mode, qualifiedConstructors);

    if (op === "null?" || op === "absent?" || op === "present?") {
      const inner = `(${op} ${args.map(sub).join(" ")})`;
      return mode === "three-valued" ? `(__k_known ${inner})` : inner;
    }
    if ((op === "=" || op === "!=" || op === "not=") && args.length >= 2) {
      if (args.length === 2) {
        const isNull = (e: SExpr) => e._tag === "Sym" && (e.name === "nil" || e.name === "null");
        const isAbsent = (e: SExpr) => e._tag === "Sym" && e.name === "absent";
        if (isNull(args[0]!) || isNull(args[1]!)) {
          const other = isNull(args[0]!) ? args[1]! : args[0]!;
          const check = `(null? ${sub(other)})`;
          const inner = op === "=" ? check : `(not ${check})`;
          return mode === "three-valued" ? `(__k_known ${inner})` : inner;
        }
        if (isAbsent(args[0]!) || isAbsent(args[1]!)) {
          const other = isAbsent(args[0]!) ? args[1]! : args[0]!;
          const check = `(absent? ${sub(other)})`;
          const inner = op === "=" ? check : `(not ${check})`;
          return mode === "three-valued" ? `(__k_known ${inner})` : inner;
        }
        if (op === "=") {
          return mode === "three-valued"
            ? `(__k_eq ${sub(args[0]!)} ${sub(args[1]!)})`
            : `(__m_eq ${sub(args[0]!)} ${sub(args[1]!)})`;
        }
        return mode === "three-valued"
          ? `(__k_not (__k_eq ${sub(args[0]!)} ${sub(args[1]!)}))`
          : `(not (__m_eq ${sub(args[0]!)} ${sub(args[1]!)}))`;
      }
      if (op === "=") {
        const pairs: string[] = [];
        for (let i = 0; i < args.length - 1; i++) {
          pairs.push(
            mode === "three-valued"
              ? `(__k_eq ${sub(args[i]!)} ${sub(args[i + 1]!)})`
              : `(__m_eq ${sub(args[i]!)} ${sub(args[i + 1]!)})`,
          );
        }
        return mode === "three-valued"
          ? pairs.reduce((acc, cur) => `(__k_and ${acc} ${cur})`)
          : `(and ${pairs.join(" ")})`;
      }
    }
    if ((op === "<" || op === "<=" || op === ">" || op === ">=") && args.length >= 2) {
      const fnName = { "<": "lt", "<=": "lte", ">": "gt", ">=": "gte" }[op];
      const pairs: string[] = [];
      for (let i = 0; i < args.length - 1; i++) {
        pairs.push(
          mode === "three-valued"
            ? `(__k_${fnName} ${sub(args[i]!)} ${sub(args[i + 1]!)})`
            : `(__m_${fnName} ${sub(args[i]!)} ${sub(args[i + 1]!)})`,
        );
      }
      if (pairs.length === 1) return pairs[0]!;
      return mode === "three-valued"
        ? pairs.reduce((acc, cur) => `(__k_and ${acc} ${cur})`)
        : `(and ${pairs.join(" ")})`;
    }
    if (mode === "three-valued") {
      if (op === "not" && args.length === 1) {
        return `(__k_not ${sub(args[0]!)})`;
      }
      if (op === "and") {
        if (args.length === 0) return `(__k_known true)`;
        return args.map(sub).reduce((acc, cur) => `(__k_and ${acc} ${cur})`);
      }
      if (op === "or") {
        if (args.length === 0) return `(__k_known false)`;
        return args.map(sub).reduce((acc, cur) => `(__k_or ${acc} ${cur})`);
      }
      if ((op === "implies" || op === "=>") && args.length === 2) {
        return `(__k_or (__k_not ${sub(args[0]!)}) ${sub(args[1]!)})`;
      }
      if (op === "if" && args.length === 3) {
        return `(if (__k_holds? ${sub(args[0]!)}) ${sub(args[1]!)} ${sub(args[2]!)})`;
      }
      if (op === "cond" && args.length >= 2 && args.length % 2 === 0) {
        const rendered: string[] = [];
        for (let i = 0; i < args.length; i += 2) {
          const testExpr = args[i]!;
          const bodyExpr = args[i + 1]!;
          const isDefault =
            testExpr._tag === "Sym" && (testExpr.name === ":else" || testExpr.name === "else");
          rendered.push(isDefault ? sub(testExpr) : `(__k_holds? ${sub(testExpr)})`);
          rendered.push(sub(bodyExpr));
        }
        return `(cond ${rendered.join(" ")})`;
      }
    } else {
      if (op === "not" && args.length === 1) {
        return `(not (__m_bool ${sub(args[0]!)}))`;
      }
      if (op === "and") {
        if (args.length === 0) return "true";
        return `(and ${args.map((a) => `(__m_bool ${sub(a)})`).join(" ")})`;
      }
      if (op === "or") {
        if (args.length === 0) return "false";
        return `(or ${args.map((a) => `(__m_bool ${sub(a)})`).join(" ")})`;
      }
      if ((op === "implies" || op === "=>") && args.length === 2) {
        return `(implies (__m_bool ${sub(args[0]!)}) (__m_bool ${sub(args[1]!)}))`;
      }
      if (op === "if" && args.length === 3) {
        return `(if (__m_bool ${sub(args[0]!)}) ${sub(args[1]!)} ${sub(args[2]!)})`;
      }
      if (op === "cond" && args.length >= 2 && args.length % 2 === 0) {
        const rendered: string[] = [];
        for (let i = 0; i < args.length; i += 2) {
          const testExpr = args[i]!;
          const bodyExpr = args[i + 1]!;
          const isDefault =
            testExpr._tag === "Sym" && (testExpr.name === ":else" || testExpr.name === "else");
          rendered.push(isDefault ? sub(testExpr) : `(__m_bool ${sub(testExpr)})`);
          rendered.push(sub(bodyExpr));
        }
        return `(cond ${rendered.join(" ")})`;
      }
    }
    return `(${op} ${args.map(sub).join(" ")})`;
  }
  if (expr._tag === "Vector") {
    return `[${expr.items.map((item) => emitPresenceReplayExpr(item, mode, qualifiedConstructors)).join(" ")}]`;
  }
  if (expr._tag === "Map") {
    return `{${expr.pairs.map(([k, v]) => `${emitPresenceReplayExpr(k, mode, qualifiedConstructors)} ${emitPresenceReplayExpr(v, mode, qualifiedConstructors)}`).join(" ")}}`;
  }
  return printSExpr(expr);
}

const PRESENCE_REPLAY_PRELUDE = `
(define null :__forma_null__)
(define absent :__forma_absent__)
(define null? [x] (= x :__forma_null__))
(define absent? [x] (= x :__forma_absent__))
(define present? [x] (and (not (= x :__forma_null__)) (not (= x :__forma_absent__))))
(define __m_bool [x] (if (or (null? x) (absent? x)) false x))
(define __m_eq [a b] (and (present? a) (present? b) (= a b)))
(define __m_lt [a b] (and (present? a) (present? b) (< a b)))
(define __m_lte [a b] (and (present? a) (present? b) (<= a b)))
(define __m_gt [a b] (and (present? a) (present? b) (> a b)))
(define __m_gte [a b] (and (present? a) (present? b) (>= a b)))
(define __k_known [v] {:__k true :__v v})
(define __k_unknown {:__k false :__v false})
(define __k_lift [x] (if (or (= x true) (= x false)) {:__k true :__v x} (if (or (null? x) (absent? x)) __k_unknown x)))
(define __k_not [a] (let [ka (__k_lift a)] {:__k (get ka :__k) :__v (not (get ka :__v))}))
(define __k_and [a b]
  (let [ka (__k_lift a) kb (__k_lift b)
        af (and (get ka :__k) (not (get ka :__v)))
        bf (and (get kb :__k) (not (get kb :__v)))
        bt (and (get ka :__k) (get ka :__v) (get kb :__k) (get kb :__v))]
    {:__k (or af bf bt) :__v bt}))
(define __k_or [a b]
  (let [ka (__k_lift a) kb (__k_lift b)
        at (and (get ka :__k) (get ka :__v))
        bt (and (get kb :__k) (get kb :__v))
        bf (and (get ka :__k) (not (get ka :__v)) (get kb :__k) (not (get kb :__v)))]
    {:__k (or at bt bf) :__v (or at bt)}))
(define __k_eq [a b] (if (and (present? a) (present? b)) {:__k true :__v (= a b)} __k_unknown))
(define __k_lt [a b] (if (and (present? a) (present? b)) {:__k true :__v (< a b)} __k_unknown))
(define __k_lte [a b] (if (and (present? a) (present? b)) {:__k true :__v (<= a b)} __k_unknown))
(define __k_gt [a b] (if (and (present? a) (present? b)) {:__k true :__v (> a b)} __k_unknown))
(define __k_gte [a b] (if (and (present? a) (present? b)) {:__k true :__v (>= a b)} __k_unknown))
(define __k_holds? [x] (let [kx (__k_lift x)] (and (get kx :__k) (get kx :__v))))
`;

// Revalidate the original clauses and all definitions they reference. Unrelated
// Effect initializers may require builtins unavailable in the core evaluator.
// Over-approximate dependencies (including shadowed names) and preserve source
// order. Type/constructor declarations and other top-level forms stay intact.
function replayModule(obligation: SymbolicObligation, moduleExprs: readonly SExpr[]): readonly SExpr[] {
  const definitions = new Map<string, SExpr[]>();
  const pending: SExpr[] = [];
  const declaration = (expr: SExpr) => {
    if (expr._tag !== "List" || expr.items[0]?._tag !== "Sym" ||
        expr.items[1]?._tag !== "Sym") return undefined;
    const head = expr.items[0].name;
    return head === "define" || head === ":" ? expr.items[1].name : undefined;
  };
  for (const expr of moduleExprs) {
    const name = declaration(expr);
    if (name === undefined) pending.push(expr);
    else {
      const group = definitions.get(name) ?? [];
      group.push(expr);
      definitions.set(name, group);
    }
  }
  for (const clause of [obligation.rawWhen, obligation.rawHolds, obligation.rawWhere]) {
    if (clause) pending.push(clause);
  }
  const needed = new Set<string>();
  function include(name: string) {
    const group = definitions.get(name);
    if (!group || needed.has(name)) return;
    needed.add(name);
    pending.push(...group);
  }
  while (pending.length) {
    const expr = pending.pop()!;
    if (expr._tag === "Sym") {
      include(expr.name);
      const dot = expr.name.indexOf(".");
      if (dot > 0) include(expr.name.slice(0, dot));
    } else if (expr._tag === "Map") {
      for (const [key, value] of expr.pairs) pending.push(key, value);
    } else if (expr._tag === "List" || expr._tag === "Vector" || expr._tag === "Set") {
      for (const item of expr.items) pending.push(item);
    }
  }
  return moduleExprs.filter(expr => {
    const name = declaration(expr);
    return name === undefined || needed.has(name);
  });
}

export function revalidateModelWithEvaluator(
  obligation: SymbolicObligation,
  model: SymbolicModel,
  moduleExprs: readonly SExpr[],
  source: string,
  sourceId: string,
): RevalidationOutcome {
  const usesPresence = obligation.vars.some((v) => sortUsesPresence(v.sort));
  const qualifiedConstructors = new Set(
    obligation.enums
      .filter((e) => e.representation === "tagged")
      .flatMap((e) => e.variants.map((variant) => `${e.name}.${variant}`)),
  );
  // Preserve declared constructors outside the symbolic fragment so
  // ordinary dotted record reads still desugar to get.
  for (const expr of moduleExprs) {
    if (expr._tag !== "List" || expr.items[0]?._tag !== "Sym" || expr.items[0].name !== "type") continue;
    const [, declaration, rhs] = expr.items;
    const owner = declaration?._tag === "List" ? declaration.items[0] : declaration;
    if (owner?._tag !== "Sym" || rhs?._tag !== "List" ||
        rhs.items[0]?._tag !== "Sym" || rhs.items[0].name !== "Tagged") continue;
    for (let i = 1; i < rhs.items.length; i++) {
      const arm = rhs.items[i]!;
      if (arm._tag === "Sym" && arm.name === ":tag") { i++; continue; }
      const ctor = arm._tag === "List" ? arm.items[0] : arm;
      if (ctor?._tag === "Sym") qualifiedConstructors.add(`${owner.name}.${ctor.name}`);
    }
  }
  const mode: MissingSemantics = obligation.missingSemantics ?? "mismatch";
  const parts: string[] = [
    "(define implies [a b] (or (not a) b))",
  ];
  if (usesPresence) {
    parts.push(PRESENCE_REPLAY_PRELUDE);
  }
  for (const expr of replayModule(obligation, moduleExprs)) {
    if (
      expr._tag === "List" &&
      expr.items[0]?._tag === "Sym" &&
      expr.items[0].name === "define"
    ) {
      parts.push(
        usesPresence
          ? emitPresenceReplayExpr(expr, mode, qualifiedConstructors)
          : emitStandardReplayExpr(expr, qualifiedConstructors),
      );
    } else if (
      expr._tag === "List" &&
      expr.items[0]?._tag === "Sym" &&
      expr.items[0].name === "type"
    ) {
      // Only Tagged ADT declarations create runtime constructor bindings;
      // symbolic type aliases (e.g. Optional/Nullable/StringLiteralUnion) are compile-time only.
      const rhs = expr.items[2];
      if (
        rhs?._tag === "List" &&
        rhs.items[0]?._tag === "Sym" &&
        rhs.items[0].name === "Tagged"
      ) {
        parts.push(sliceOrPrint(expr, source, sourceId));
      }
    } else {
      parts.push(sliceOrPrint(expr, source, sourceId));
    }
  }

  const letBindings = obligation.vars
    .map((v) => `${v.name} ${formatReplayValue(model[v.name]!, v.sort)}`)
    .join(" ");

  const formatClause = (expr: SExpr): string => {
    if (!usesPresence) return emitStandardReplayExpr(expr, qualifiedConstructors);
    const emitted = emitPresenceReplayExpr(expr, mode, qualifiedConstructors);
    return mode === "three-valued" ? `(__k_holds? ${emitted})` : `(__m_bool ${emitted})`;
  };

  if (obligation.kind === "prove") {
    const whenSrc = obligation.rawWhen
      ? formatClause(obligation.rawWhen)
      : "true";
    const holdsSrc = formatClause(obligation.rawHolds!);
    parts.push(`(let [${letBindings}] {:when ${whenSrc} :holds ${holdsSrc}})`);
  } else {
    const whereSrc = formatClause(obligation.rawWhere!);
    parts.push(`(let [${letBindings}] ${whereSrc})`);
  }

  const evalSource = parts.join("\n");
  try {
    const preludeLayer = makePreludeLayer(defaultBuiltins);
    const result = Effect.runSync(
      Effect.provide(
        evaluate(evalSource, {
          builtins: defaultBuiltins,
          stepLimit: 100_000,
          sourceId: `${sourceId}#revalidate:${obligation.name}`,
        }),
        preludeLayer,
      ),
    );

    if (obligation.kind === "prove") {
      if (!isKMap(result.value)) {
        return {
          ok: false,
          detail: "Revalidation harness did not return a {:when :holds} map.",
        };
      }
      const whenVal = result.value.get(":when");
      const holdsVal = result.value.get(":holds");
      if (whenVal === true && holdsVal === false) {
        return { ok: true };
      }
      return {
        ok: false,
        detail: `Expected :when=true and :holds=false for counterexample, got :when=${String(whenVal)} :holds=${String(holdsVal)}.`,
      };
    } else {
      if (result.value === true) {
        return { ok: true };
      }
      return {
        ok: false,
        detail: `Expected :where=true for witness, got ${String(result.value)}.`,
      };
    }
  } catch (error) {
    return {
      ok: false,
      detail: `Evaluator threw during revalidation: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Runner Orchestration
// ---------------------------------------------------------------------------

export interface VerifySymbolicOptions extends ElaborateSymbolicOptions {
  /** SMT solver adapter. Defaults to browser-safe `createFiniteDomainSolverAdapter()`. */
  readonly solver?: SmtSolverAdapter | undefined;
  /** Per-obligation timeout passed to the solver adapter. */
  readonly timeoutMs?: number | undefined;
  /** Skip runtime evaluator revalidation (default: false; always revalidates). */
  readonly skipRevalidation?: boolean | undefined;
}

/**
 * Full symbolic verification pipeline:
 * `elaborate -> emitSmtLib2 -> solver.solve -> parseSmtModel -> revalidate`.
 */
export async function verifySymbolicProgram(
  source: string,
  options: VerifySymbolicOptions = {},
): Promise<SymbolicReport> {
  const sourceId = options.sourceId ?? "symbolic.lisp";
  const solver = options.solver ?? createFiniteDomainSolverAdapter();
  const sourceHash = `${SYMBOLIC_SOURCE_HASH_VERSION}:${sha256(source)}`;

  const elaborated = elaborateSymbolicProgram(source, options);
  const allDiagnostics: Diagnostic[] = [...elaborated.diagnostics];
  const results: SymbolicResult[] = [];
  let solverVersion = solver.version ?? "unknown";

  for (const obligation of elaborated.obligations) {
    const obligationDiagnostics: Diagnostic[] = [];
    const smtLib2 = emitSmtLib2(obligation);
    const response = await solver.solve(smtLib2, {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });

    if (response.solverVersion) {
      solverVersion = response.solverVersion;
    }

    if (response.unavailable) {
      const diag: Diagnostic = {
        code: "symbolic/solver-unavailable",
        phase: "evaluate",
        severity: "error",
        message:
          response.reason ??
          `SMT solver '${solver.name}' is unavailable.`,
        span: obligation.span,
      };
      obligationDiagnostics.push(diag);
      allDiagnostics.push(diag);
      results.push({
        name: obligation.name,
        kind: obligation.kind,
        ...(obligation.description !== undefined
          ? { description: obligation.description }
          : {}),
        verdict: "unknown",
        honestVerdict: "unknown",
        smtLib2,
        reason: diag.message,
        diagnostics: obligationDiagnostics,
        span: obligation.span,
      });
      continue;
    }

    if (response.status === "unknown") {
      results.push({
        name: obligation.name,
        kind: obligation.kind,
        ...(obligation.description !== undefined
          ? { description: obligation.description }
          : {}),
        verdict: "unknown",
        honestVerdict: "unknown",
        smtLib2,
        reason: response.reason ?? "Solver returned unknown.",
        diagnostics: obligationDiagnostics,
        span: obligation.span,
      });
      continue;
    }

    if (response.status === "unsat") {
      const bounds = response.bounds ?? [];
      const honestVerdict = classifyVerdict(obligation.kind, "unsat", bounds);
      // The legacy contract has no bounded outcome. Fail closed for callers
      // that only inspect verdict or report.ok.
      const verdict = honestVerdict === "bounded" ? "unknown"
        : obligation.kind === "prove" ? "valid" : "unsat";
      results.push({
        name: obligation.name,
        kind: obligation.kind,
        ...(obligation.description !== undefined
          ? { description: obligation.description }
          : {}),
        verdict,
        honestVerdict,
        ...(honestVerdict === "bounded" ? { reason: "No model found within the searched bounds." } : {}),
        ...(bounds.length > 0 ? { bounds } : {}),
        smtLib2,
        diagnostics: obligationDiagnostics,
        span: obligation.span,
      });
      continue;
    }

    // status === "sat": parse model and revalidate with Forma evaluator!
    const parsed = parseSmtModel(response.rawOutput, obligation);
    if (parsed.status !== "sat" || !parsed.model) {
      results.push({
        name: obligation.name,
        kind: obligation.kind,
        ...(obligation.description !== undefined
          ? { description: obligation.description }
          : {}),
        verdict: "unknown",
        honestVerdict: "unknown",
        smtLib2,
        reason: parsed.reason ?? "Failed to parse solver model.",
        diagnostics: obligationDiagnostics,
        span: obligation.span,
      });
      continue;
    }

    let revalidated = false;
    if (!options.skipRevalidation) {
      const check = revalidateModelWithEvaluator(
        obligation,
        parsed.model,
        elaborated.moduleExprs,
        elaborated.virtualSource ?? source,
        sourceId,
      );
      revalidated = check.ok;
      if (!check.ok) {
        const diag: Diagnostic = {
          code: "symbolic/revalidation-mismatch",
          phase: "evaluate",
          severity: "error",
          message: `Solver model for '${obligation.name}' disagreed with Forma runtime evaluation: ${check.detail ?? "mismatch"}`,
          span: obligation.span,
        };
        obligationDiagnostics.push(diag);
        allDiagnostics.push(diag);
      }
    }

    const resultKind =
      obligation.kind === "prove" ? "counterexample" : "witness";
    const formatted = formatSymbolicModel(
      resultKind,
      obligation.name,
      parsed.model,
    );

    const witness: SymbolicWitness | undefined = revalidated
      ? {
          assignments: flattenModelToDottedPaths(parsed.model, obligation.vars),
          span: obligation.span,
          revalidated: true,
        }
      : undefined;

    results.push({
      name: obligation.name,
      kind: obligation.kind,
      ...(obligation.description !== undefined
        ? { description: obligation.description }
        : {}),
      verdict: revalidated ? resultKind : "unknown",
      honestVerdict: classifyVerdict(obligation.kind, revalidated ? resultKind : "unknown", response.bounds),
      ...(response.bounds?.length ? { bounds: response.bounds } : {}),
      model: parsed.model,
      ...(witness !== undefined ? { witness } : {}),
      formatted,
      smtLib2,
      revalidated,
      ...(revalidated
        ? {}
        : { reason: options.skipRevalidation ? "Evaluator replay skipped." : "Revalidation mismatch against Forma evaluator." }),
      diagnostics: obligationDiagnostics,
      span: obligation.span,
    });
  }

  const trust: EvidenceTrustAccount = {
    producer: `@forma-language/prelude-symbolic:${solver.name}`,
    version: solverVersion,
    profile: SYMBOLIC_SEMANTICS_VERSION,
    deterministic: solver.deterministic ?? true,
    assumptions: [
      "Decidable pure fragment (Bool, Int, finite enums, closed records, acyclic pure defines).",
      options.skipRevalidation ? "Evaluator replay disabled. Models are unverified."
        : "Every witness and counterexample is revalidated by @forma-language/core/evaluator.",
    ],
  };

  const ok =
    allDiagnostics.length === 0 &&
    results.every((r) => r.verdict === "valid" || r.verdict === "witness");

  return {
    ok,
    results,
    diagnostics: allDiagnostics,
    sourceHash,
    semanticsVersion: SYMBOLIC_SEMANTICS_VERSION,
    trust,
  };
}
