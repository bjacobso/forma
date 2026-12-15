import { parseSmtSExprs, type SmtSExpr } from "./symbolic-smtlib.js";
import type {
  SmtSolverAdapter, SmtSolverOptions, SmtSolverResponse, VerificationBound,
} from "./symbolic-types.js";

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

// Guard each intermediate operation. Checking just the final result would
// miss rounding followed by cancellation back into the safe range.
function integer(value: FiniteVal): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error("Finite-domain arithmetic requires a safe integer at every step.");
  }
  return value;
}

function evalSmtExpr(
  expr: SmtSExpr,
  env: ReadonlyMap<string, FiniteVal>,
  enumCtors: ReadonlySet<string>,
): FiniteVal {
  if (typeof expr === "string") {
    if (expr === "true") return true;
    if (expr === "false") return false;
    if (/^-?\d+$/.test(expr)) return integer(Number(expr));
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
        sum = integer(sum + integer(evalSmtExpr(expr[i]!, env, enumCtors)));
      }
      return sum;
    }
    case "*": {
      let prod = 1;
      for (let i = 1; i < expr.length; i++) {
        prod = integer(prod * integer(evalSmtExpr(expr[i]!, env, enumCtors)));
      }
      return prod;
    }
    case "-": {
      const first = integer(evalSmtExpr(expr[1]!, env, enumCtors));
      if (expr.length === 2) return first === 0 ? 0 : -first;
      let acc = first;
      for (let i = 2; i < expr.length; i++) {
        acc = integer(acc - integer(evalSmtExpr(expr[i]!, env, enumCtors)));
      }
      return acc;
    }
    case "<":
      return integer(evalSmtExpr(expr[1]!, env, enumCtors)) < integer(evalSmtExpr(expr[2]!, env, enumCtors));
    case "<=":
      return integer(evalSmtExpr(expr[1]!, env, enumCtors)) <= integer(evalSmtExpr(expr[2]!, env, enumCtors));
    case ">":
      return integer(evalSmtExpr(expr[1]!, env, enumCtors)) > integer(evalSmtExpr(expr[2]!, env, enumCtors));
    case ">=":
      return integer(evalSmtExpr(expr[1]!, env, enumCtors)) >= integer(evalSmtExpr(expr[2]!, env, enumCtors));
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
    version: "1.1.0",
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
              solverVersion: "forma-finite-domain/1.1.0",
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
            solverVersion: "forma-finite-domain/1.1.0",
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
            solverVersion: "forma-finite-domain/1.1.0",
            reason: `Finite-domain solver timed out after ${solveOptions?.timeoutMs}ms.`,
          };
        }
        if (!sat) {
          return {
            status: "unsat",
            rawOutput: "unsat\n",
            solverVersion: "forma-finite-domain/1.1.0",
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
          solverVersion: "forma-finite-domain/1.1.0",
          ...(bounds.length > 0 ? { bounds } : {}),
        };
      } catch (error) {
        return {
          status: "unknown",
          rawOutput: "unknown\n",
          solverVersion: "forma-finite-domain/1.1.0",
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
