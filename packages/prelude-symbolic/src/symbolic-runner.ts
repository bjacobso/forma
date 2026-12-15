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
  isSymbolicAbsent,
  type HonestVerdict,
  type MissingSemantics,
  type SmtSolverAdapter,
  type SmtSolverOptions,
  type SmtSolverResponse,
  type SymbolicModel,
  type SymbolicObligation,
  type SymbolicReport,
  type SymbolicResult,
  type SymbolicSort,
  type SymbolicValue,
  type SymbolicVarBinding,
  type SymbolicWitness,
  type VerificationBound,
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
// Browser-Safe Finite-Domain Solver Adapter (Bool + Enum)
// ---------------------------------------------------------------------------

export interface FiniteDomainSolverOptions {
  /** Maximum total combinations to enumerate before returning `unknown`. Default: 65_536. */
  readonly maxCombinations?: number | undefined;
  /**
   * Optional finite window for `Int` variables. When supplied, `unsat` results
   * on formulas declaring `Int` variables carry explicit `bounds` and yield a
   * `"bounded"` verdict rather than `"proven"`.
   */
  readonly intBounds?: { readonly min: number; readonly max: number } | undefined;
}

type FiniteVal = boolean | number | string;

function evalSmtExpr(
  expr: SmtSExpr,
  env: ReadonlyMap<string, FiniteVal>,
  enumCtors: ReadonlySet<string>,
): FiniteVal {
  if (typeof expr === "string") {
    if (expr === "true") return true;
    if (expr === "false") return false;
    if (/^-?\d+$/.test(expr)) return Number.parseInt(expr, 10);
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
    case "+": {
      let sum = 0;
      for (let i = 1; i < expr.length; i++) {
        sum += Number(evalSmtExpr(expr[i]!, env, enumCtors));
      }
      return sum;
    }
    case "*": {
      let prod = 1;
      for (let i = 1; i < expr.length; i++) {
        prod *= Number(evalSmtExpr(expr[i]!, env, enumCtors));
      }
      return prod;
    }
    case "-": {
      const first = Number(evalSmtExpr(expr[1]!, env, enumCtors));
      if (expr.length === 2) return first === 0 ? 0 : -first;
      let acc = first;
      for (let i = 2; i < expr.length; i++) {
        acc -= Number(evalSmtExpr(expr[i]!, env, enumCtors));
      }
      return acc;
    }
    case "<":
      return Number(evalSmtExpr(expr[1]!, env, enumCtors)) < Number(evalSmtExpr(expr[2]!, env, enumCtors));
    case "<=":
      return Number(evalSmtExpr(expr[1]!, env, enumCtors)) <= Number(evalSmtExpr(expr[2]!, env, enumCtors));
    case ">":
      return Number(evalSmtExpr(expr[1]!, env, enumCtors)) > Number(evalSmtExpr(expr[2]!, env, enumCtors));
    case ">=":
      return Number(evalSmtExpr(expr[1]!, env, enumCtors)) >= Number(evalSmtExpr(expr[2]!, env, enumCtors));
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
 * Bool, finite Enum, StringLiteralUnion, Presence, and optionally bounded Int
 * SMT-LIB2 formulas.
 *
 * Returns `unknown` whenever an unbounded `Int` variable is declared (without
 * `intBounds`), the search space exceeds `maxCombinations`, or `timeoutMs` expires.
 */
export function createFiniteDomainSolverAdapter(
  options: FiniteDomainSolverOptions = {},
): SmtSolverAdapter {
  const maxCombinations = options.maxCombinations ?? 65_536;
  const intBounds = options.intBounds;

  return {
    name: "forma-finite-domain",
    version: "1.0.0",
    deterministic: true,
    async solve(smtLib2: string, solveOptions?: SmtSolverOptions): Promise<SmtSolverResponse> {
      const forms = parseSmtSExprs(smtLib2);
      const enumDomains = new Map<string, readonly string[]>();
      const enumCtors = new Set<string>();
      const vars: { readonly name: string; readonly sort: string; readonly domain: readonly FiniteVal[] }[] = [];
      const assertions: SmtSExpr[] = [];
      const bounds: VerificationBound[] = [];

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
          } else if (sort === "Int" && intBounds && Number.isSafeInteger(intBounds.min) && Number.isSafeInteger(intBounds.max) && intBounds.min <= intBounds.max) {
            const domain: number[] = [];
            for (let n = intBounds.min; n <= intBounds.max; n++) {
              domain.push(n);
              if (domain.length > maxCombinations) break;
            }
            vars.push({ name, sort, domain });
            bounds.push({
              kind: "int-window",
              variable: name,
              min: intBounds.min,
              max: intBounds.max,
              description: `Int variable '${name}' bounded to [${intBounds.min}, ${intBounds.max}].`,
            });
          } else if (enumDomains.has(sort)) {
            vars.push({ name, sort, domain: enumDomains.get(sort)! });
          } else {
            return {
              status: "unknown",
              rawOutput: "unknown\n",
              solverVersion: "forma-finite-domain/1.0.0",
              reason: `Finite-domain solver does not support unbounded sort '${sort}' (variable '${name}'); use an SMT solver such as Z3 or supply explicit intBounds.`,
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

      const deadline =
        solveOptions?.timeoutMs !== undefined
          ? Date.now() + solveOptions.timeoutMs
          : undefined;
      let steps = 0;
      let timedOut = false;

      const env = new Map<string, FiniteVal>();
      const search = (idx: number): boolean => {
        if (timedOut) return false;
        if (idx === vars.length) {
          steps++;
          if (deadline !== undefined && (steps & 4095) === 0 && Date.now() > deadline) {
            timedOut = true;
            return false;
          }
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
          if (timedOut) return false;
        }
        return false;
      };

      try {
        const sat = search(0);
        if (timedOut) {
          return {
            status: "unknown",
            rawOutput: "unknown\n",
            solverVersion: "forma-finite-domain/1.0.0",
            reason: `Finite-domain solver timed out after ${solveOptions?.timeoutMs}ms.`,
          };
        }
        if (!sat) {
          return {
            status: "unsat",
            rawOutput: "unsat\n",
            solverVersion: "forma-finite-domain/1.0.0",
            ...(bounds.length > 0 ? { bounds } : {}),
          };
        }
        const modelLines = ["sat", "(model"];
        for (const v of vars) {
          const val = env.get(v.name)!;
          const printed =
            typeof val === "boolean"
              ? val
                ? "true"
                : "false"
              : typeof val === "number"
                ? val < 0
                  ? `(- ${Math.abs(val)})`
                  : String(val)
                : val;
          modelLines.push(`  (define-fun ${v.name} () ${v.sort} ${printed})`);
        }
        modelLines.push(")");
        return {
          status: "sat",
          rawOutput: modelLines.join("\n") + "\n",
          solverVersion: "forma-finite-domain/1.0.0",
          ...(bounds.length > 0 ? { bounds } : {}),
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
  taggedEnumNames: ReadonlySet<string>,
): string {
  if (!name.includes(".") || name.startsWith(":")) return name;
  const parts = name.split(".");
  if (parts.length < 2 || parts.some((p) => p.length === 0)) return name;
  if (parts.length === 2 && taggedEnumNames.has(parts[0]!)) return name;
  let acc = parts[0]!;
  for (let i = 1; i < parts.length; i++) {
    acc = `(get ${acc} :${parts[i]!})`;
  }
  return acc;
}

function emitStandardReplayExpr(
  expr: SExpr,
  taggedEnumNames: ReadonlySet<string>,
): string {
  if (expr._tag === "Sym") {
    return desugarDottedPath(expr.name, taggedEnumNames);
  }
  if (expr._tag === "List") {
    return `(${expr.items.map((item) => emitStandardReplayExpr(item, taggedEnumNames)).join(" ")})`;
  }
  if (expr._tag === "Vector") {
    return `[${expr.items.map((item) => emitStandardReplayExpr(item, taggedEnumNames)).join(" ")}]`;
  }
  if (expr._tag === "Map") {
    return `{${expr.pairs.map(([k, v]) => `${emitStandardReplayExpr(k, taggedEnumNames)} ${emitStandardReplayExpr(v, taggedEnumNames)}`).join(" ")}}`;
  }
  return printSExpr(expr);
}

function emitPresenceReplayExpr(
  expr: SExpr,
  mode: MissingSemantics,
  taggedEnumNames: ReadonlySet<string>,
): string {
  if (expr._tag === "Sym") {
    return desugarDottedPath(expr.name, taggedEnumNames);
  }
  if (expr._tag === "List" && expr.items.length > 0 && expr.items[0]?._tag === "Sym") {
    const op = expr.items[0].name;
    const args = expr.items.slice(1);
    const sub = (e: SExpr) => emitPresenceReplayExpr(e, mode, taggedEnumNames);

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
    return `[${expr.items.map((item) => emitPresenceReplayExpr(item, mode, taggedEnumNames)).join(" ")}]`;
  }
  if (expr._tag === "Map") {
    return `{${expr.pairs.map(([k, v]) => `${emitPresenceReplayExpr(k, mode, taggedEnumNames)} ${emitPresenceReplayExpr(v, mode, taggedEnumNames)}`).join(" ")}}`;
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

export function revalidateModelWithEvaluator(
  obligation: SymbolicObligation,
  model: SymbolicModel,
  moduleExprs: readonly SExpr[],
  source: string,
  sourceId: string,
): RevalidationOutcome {
  const usesPresence = obligation.vars.some((v) => sortUsesPresence(v.sort));
  const taggedEnumNames = new Set(
    obligation.enums
      .filter((e) => e.representation === "tagged")
      .map((e) => e.name),
  );
  const mode: MissingSemantics = obligation.missingSemantics ?? "mismatch";
  const parts: string[] = [
    "(define implies [a b] (or (not a) b))",
  ];
  if (usesPresence) {
    parts.push(PRESENCE_REPLAY_PRELUDE);
  }
  for (const expr of moduleExprs) {
    if (
      expr._tag === "List" &&
      expr.items[0]?._tag === "Sym" &&
      expr.items[0].name === "define"
    ) {
      parts.push(
        usesPresence
          ? emitPresenceReplayExpr(expr, mode, taggedEnumNames)
          : emitStandardReplayExpr(expr, taggedEnumNames),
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
    if (!usesPresence) return emitStandardReplayExpr(expr, taggedEnumNames);
    const emitted = emitPresenceReplayExpr(expr, mode, taggedEnumNames);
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
      const bounds = response.bounds ?? [];
      const honestVerdict: HonestVerdict =
        bounds.length > 0
          ? "bounded"
          : obligation.kind === "prove"
            ? "proven"
            : "refuted";
      results.push({
        name: obligation.name,
        kind: obligation.kind,
        ...(obligation.description !== undefined
          ? { description: obligation.description }
          : {}),
        verdict,
        honestVerdict,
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
        elaborated.virtualSource ?? source,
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
      model: parsed.model,
      ...(witness !== undefined ? { witness } : {}),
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
