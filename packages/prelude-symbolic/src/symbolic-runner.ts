/**
 * Symbolic verification runner, evaluator revalidator, canonical Forma S-expr
 * formatter, and browser-safe finite-domain SMT-LIB2 solver adapter.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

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
  parseSmtSExprs,
  type SmtSExpr,
} from "./symbolic-smtlib.js";
import {
  SYMBOLIC_SEMANTICS_VERSION,
  SYMBOLIC_SOURCE_HASH_VERSION,
  type SmtSolverAdapter,
  type SmtSolverResponse,
  type SymbolicModel,
  type SymbolicObligation,
  type SymbolicReport,
  type SymbolicResult,
  type SymbolicValue,
} from "./symbolic-types.js";

// ---------------------------------------------------------------------------
// Canonical Forma S-Expr Formatting
// ---------------------------------------------------------------------------

/**
 * Format a reconstructed `SymbolicValue` as canonical Forma S-expr syntax.
 */
export function formatSymbolicValue(value: SymbolicValue): string {
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return String(value);
  }
  if (typeof value === "string") {
    // Keywords (":admin") and nullary Tagged constructors ("Admin") print directly.
    return value;
  }
  const entries = Object.entries(value)
    .map(([k, v]) => `:${k} ${formatSymbolicValue(v)}`)
    .join(" ");
  return `{${entries}}`;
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
// Browser-Safe Finite-Domain Solver Adapter (Bool + Enum)
// ---------------------------------------------------------------------------

export interface FiniteDomainSolverOptions {
  /** Maximum total combinations to enumerate before returning `unknown`. Default: 65_536. */
  readonly maxCombinations?: number | undefined;
}

type FiniteVal = boolean | string;

function evalSmtExpr(
  expr: SmtSExpr,
  env: ReadonlyMap<string, FiniteVal>,
  enumCtors: ReadonlySet<string>,
): FiniteVal {
  if (typeof expr === "string") {
    if (expr === "true") return true;
    if (expr === "false") return false;
    if (enumCtors.has(expr)) return expr;
    const bound = env.get(expr);
    if (bound !== undefined) return bound;
    throw new Error(`Unbound SMT symbol '${expr}' in finite-domain solver.`);
  }

  if (expr.length === 0) {
    throw new Error("Empty SMT-LIB2 list in finite-domain solver.");
  }

  const head = expr[0];
  if (typeof head !== "string") {
    throw new Error("Non-symbol operator in SMT-LIB2 expression.");
  }

  switch (head) {
    case "not":
      return !Boolean(evalSmtExpr(expr[1]!, env, enumCtors));
    case "and":
      return expr.slice(1).every((a) => Boolean(evalSmtExpr(a, env, enumCtors)));
    case "or":
      return expr.slice(1).some((a) => Boolean(evalSmtExpr(a, env, enumCtors)));
    case "=>": {
      const a = Boolean(evalSmtExpr(expr[1]!, env, enumCtors));
      const b = Boolean(evalSmtExpr(expr[2]!, env, enumCtors));
      return !a || b;
    }
    case "=": {
      const first = evalSmtExpr(expr[1]!, env, enumCtors);
      for (let i = 2; i < expr.length; i++) {
        if (evalSmtExpr(expr[i]!, env, enumCtors) !== first) return false;
      }
      return true;
    }
    case "distinct": {
      const seen = new Set<FiniteVal>();
      for (let i = 1; i < expr.length; i++) {
        const v = evalSmtExpr(expr[i]!, env, enumCtors);
        if (seen.has(v)) return false;
        seen.add(v);
      }
      return true;
    }
    case "ite": {
      const c = Boolean(evalSmtExpr(expr[1]!, env, enumCtors));
      return evalSmtExpr(c ? expr[2]! : expr[3]!, env, enumCtors);
    }
    case "let": {
      const bindings = expr[1];
      if (!Array.isArray(bindings)) {
        throw new Error("Malformed SMT-LIB2 let bindings.");
      }
      const nextEnv = new Map(env);
      for (const b of bindings) {
        if (!Array.isArray(b) || b.length !== 2 || typeof b[0] !== "string") {
          throw new Error("Malformed SMT-LIB2 let binding entry.");
        }
        nextEnv.set(b[0], evalSmtExpr(b[1]!, env, enumCtors));
      }
      return evalSmtExpr(expr[2]!, nextEnv, enumCtors);
    }
    default:
      throw new Error(`Unsupported SMT-LIB2 operator '${head}' in finite-domain solver.`);
  }
}

/**
 * Browser-safe exact enumerator implementing `SmtSolverAdapter` for pure
 * Bool and finite Enum SMT-LIB2 formulas.
 *
 * Returns `unknown` whenever any `Int` (or unbounded) variable is declared or
 * the search space exceeds `maxCombinations`.
 */
export function createFiniteDomainSolverAdapter(
  options: FiniteDomainSolverOptions = {},
): SmtSolverAdapter {
  const maxCombinations = options.maxCombinations ?? 65_536;

  return {
    name: "forma-finite-domain",
    version: "1.0.0",
    deterministic: true,
    async solve(smtLib2: string): Promise<SmtSolverResponse> {
      const forms = parseSmtSExprs(smtLib2);
      const enumDomains = new Map<string, readonly string[]>();
      const enumCtors = new Set<string>();
      const vars: { readonly name: string; readonly sort: string; readonly domain: readonly FiniteVal[] }[] = [];
      const assertions: SmtSExpr[] = [];

      for (const form of forms) {
        if (!Array.isArray(form) || form.length === 0) continue;
        const head = form[0];
        if (head === "declare-datatypes") {
          // (declare-datatypes ((EnumName 0)) (((C1) (C2))))
          const sortDecls = form[1];
          const ctorGroups = form[2];
          if (Array.isArray(sortDecls) && Array.isArray(ctorGroups)) {
            for (let i = 0; i < sortDecls.length; i++) {
              const sortDecl = sortDecls[i];
              const group = ctorGroups[i];
              if (
                Array.isArray(sortDecl) &&
                typeof sortDecl[0] === "string" &&
                Array.isArray(group)
              ) {
                const ctors: string[] = [];
                for (const ctorDecl of group) {
                  if (Array.isArray(ctorDecl) && typeof ctorDecl[0] === "string") {
                    ctors.push(ctorDecl[0]);
                    enumCtors.add(ctorDecl[0]);
                  }
                }
                enumDomains.set(sortDecl[0], ctors);
              }
            }
          }
        } else if (head === "declare-const" && typeof form[1] === "string" && typeof form[2] === "string") {
          const name = form[1];
          const sort = form[2];
          if (sort === "Bool") {
            vars.push({ name, sort, domain: [false, true] });
          } else if (enumDomains.has(sort)) {
            vars.push({ name, sort, domain: enumDomains.get(sort)! });
          } else {
            return {
              status: "unknown",
              rawOutput: "unknown\n",
              solverVersion: "forma-finite-domain/1.0.0",
              reason: `Finite-domain solver does not support unbounded sort '${sort}' (variable '${name}'); use an SMT solver such as Z3.`,
            };
          }
        } else if (head === "assert" && form.length >= 2) {
          assertions.push(form[1]!);
        }
      }

      // Compute total search space size.
      let total = 1;
      for (const v of vars) {
        total *= v.domain.length;
        if (total > maxCombinations) {
          return {
            status: "unknown",
            rawOutput: "unknown\n",
            solverVersion: "forma-finite-domain/1.0.0",
            reason: `Finite-domain search space exceeds limit of ${maxCombinations} assignments; use an SMT solver such as Z3.`,
          };
        }
      }

      const env = new Map<string, FiniteVal>();
      const search = (idx: number): boolean => {
        if (idx === vars.length) {
          for (const assertion of assertions) {
            if (!Boolean(evalSmtExpr(assertion, env, enumCtors))) {
              return false;
            }
          }
          return true;
        }
        const v = vars[idx]!;
        for (const val of v.domain) {
          env.set(v.name, val);
          if (search(idx + 1)) return true;
        }
        return false;
      };

      try {
        const sat = search(0);
        if (!sat) {
          return {
            status: "unsat",
            rawOutput: "unsat\n",
            solverVersion: "forma-finite-domain/1.0.0",
          };
        }
        const modelLines = ["sat", "(model"];
        for (const v of vars) {
          const val = env.get(v.name)!;
          const printed = typeof val === "boolean" ? (val ? "true" : "false") : val;
          modelLines.push(`  (define-fun ${v.name} () ${v.sort} ${printed})`);
        }
        modelLines.push(")");
        return {
          status: "sat",
          rawOutput: modelLines.join("\n") + "\n",
          solverVersion: "forma-finite-domain/1.0.0",
        };
      } catch (error) {
        return {
          status: "unknown",
          rawOutput: "unknown\n",
          solverVersion: "forma-finite-domain/1.0.0",
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Evaluator Revalidation
// ---------------------------------------------------------------------------

function sliceOrPrint(expr: SExpr, source: string): string {
  const sliced = source.slice(expr.loc.start, expr.loc.end);
  if (sliced.trim().length > 0) return sliced;
  return printSExpr(expr);
}

interface RevalidationOutcome {
  readonly ok: boolean;
  readonly detail?: string | undefined;
}

export function revalidateModelWithEvaluator(
  obligation: SymbolicObligation,
  model: SymbolicModel,
  moduleExprs: readonly SExpr[],
  source: string,
  sourceId: string,
): RevalidationOutcome {
  const parts: string[] = [
    "(define implies [a b] (or (not a) b))",
  ];
  for (const expr of moduleExprs) {
    parts.push(sliceOrPrint(expr, source));
  }

  const letBindings = obligation.vars
    .map((v) => `${v.name} ${formatSymbolicValue(model[v.name]!)}`)
    .join(" ");

  if (obligation.kind === "prove") {
    const whenSrc = obligation.rawWhen
      ? sliceOrPrint(obligation.rawWhen, source)
      : "true";
    const holdsSrc = sliceOrPrint(obligation.rawHolds!, source);
    parts.push(`(let [${letBindings}] {:when ${whenSrc} :holds ${holdsSrc}})`);
  } else {
    const whereSrc = sliceOrPrint(obligation.rawWhere!, source);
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
        smtLib2,
        reason: response.reason ?? "Solver returned unknown.",
        diagnostics: obligationDiagnostics,
        span: obligation.span,
      });
      continue;
    }

    if (response.status === "unsat") {
      const verdict = obligation.kind === "prove" ? "valid" : "unsat";
      results.push({
        name: obligation.name,
        kind: obligation.kind,
        ...(obligation.description !== undefined
          ? { description: obligation.description }
          : {}),
        verdict,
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
        smtLib2,
        reason: parsed.reason ?? "Failed to parse solver model.",
        diagnostics: obligationDiagnostics,
        span: obligation.span,
      });
      continue;
    }

    let revalidated = true;
    if (!options.skipRevalidation) {
      const check = revalidateModelWithEvaluator(
        obligation,
        parsed.model,
        elaborated.moduleExprs,
        source,
        sourceId,
      );
      if (!check.ok) {
        revalidated = false;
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

    results.push({
      name: obligation.name,
      kind: obligation.kind,
      ...(obligation.description !== undefined
        ? { description: obligation.description }
        : {}),
      verdict: revalidated ? resultKind : "unknown",
      model: parsed.model,
      formatted,
      smtLib2,
      revalidated,
      ...(revalidated
        ? {}
        : { reason: "Revalidation mismatch against Forma evaluator." }),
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
      "Every witness and counterexample is revalidated by @forma-language/core/evaluator.",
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
