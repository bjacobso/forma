import { parse, toSExprMany, type SExpr } from "@forma-language/core/reader";
import {
  createFiniteDomainSolverAdapter, smtBackend, verifyWithBackends,
  type VerificationReport, type SymbolicWitness,
} from "@forma-language/prelude-symbolic";

export interface BooleanModel {
  readonly variables: readonly string[];
  readonly when?: string;
  readonly maxAssignments?: number;
}

export type BooleanResult =
  | { status: "unsupported" | "unknown" | "limit" | "unsatisfiable-assumptions"; reason: string; report?: VerificationReport }
  | { status: "proven"; report: VerificationReport }
  | { status: "counterexample"; report: VerificationReport; witness: SymbolicWitness };

function single(source: string, variables: readonly string[]) {
  function supported(expr: SExpr): boolean {
    if (expr._tag === "Bool") return true;
    if (expr._tag === "Sym") return variables.includes(expr.name);
    if (expr._tag !== "List") return false;
    const [op, ...args] = expr.items;
    return op?._tag === "Sym" && (op.name === "not" ? args.length === 1 :
      (op.name === "and" || op.name === "or") && args.length === 2) && args.every(supported);
  }
  const parsed = parse(source);
  const exprs = parsed.errors.length ? [] : toSExprMany(parsed.redTree);
  return exprs.length === 1 && supported(exprs[0]!);
}

/** Exhaustive only for the declared Boolean product. Keep premise evidence even on success. */
export async function proveBoolean(model: BooleanModel, proposition: string): Promise<BooleanResult> {
  const variables = [...model.variables];
  const when = model.when ?? "true";
  const max = model.maxAssignments ?? 65536;
  if (!Number.isSafeInteger(max) || max < 1) throw new RangeError("Expected a positive assignment budget");
  if (!variables.length || new Set(variables).size !== variables.length ||
      variables.some(v => !/^[a-zA-Z][a-zA-Z0-9-]*$/.test(v) || ["true", "false", "nil"].includes(v)) ||
      !single(when, variables) || !single(proposition, variables)) {
    return { status: "unsupported", reason: "Expected distinct Boolean variable names and single Forma expressions" };
  }
  if (2 ** variables.length > max) return { status: "limit", reason: "Boolean product exceeds assignment budget" };
  const vars = variables.map(v => ":" + v + " Bool").join(" ");
  const law = (name: string, holds: string) =>
    `(prove ${name} :vars {${vars}} :when\n${when}\n:holds\n${holds}\n)`;
  const source = law("premise", "false") + "\n" + law("claim", proposition);
  const backend = smtBackend(createFiniteDomainSolverAdapter({ maxCombinations: max }));
  const report = await verifyWithBackends(source, [backend]);
  const [premise, claim] = report.evidence;
  if (report.diagnostics.some(d => d.severity === "error") || report.evidence.length !== 2 ||
      premise?.name !== "premise" || claim?.name !== "claim")
    return { status: "unsupported", reason: "Could not elaborate both obligations", report };
  if (premise.verdict === "proven" && premise.answer.status === "unsat" && !premise.bounds.length)
    return { status: "unsatisfiable-assumptions", reason: "No assignment satisfies the premise", report };
  if (premise.answer.status !== "counterexample" || !premise.answer.revalidated || claim.vacuous || claim.contradictoryAssumptions)
    return { status: "unknown", reason: "Premise lacks a replayed witness", report };
  if (claim.answer.status === "counterexample" && claim.answer.revalidated)
    return { status: "counterexample", witness: claim.answer.witness, report };
  if (claim.verdict === "proven" && claim.answer.status === "unsat" && !claim.bounds.length)
    return { status: "proven", report };
  return { status: claim.answer.status === "unsupported" ? "unsupported" : "unknown",
    reason: "reason" in claim.answer ? claim.answer.reason : "Incomplete verification", report };
}

export async function distinguishBoolean(model: BooleanModel, before: string, after: string) {
  if (!single(before, model.variables) || !single(after, model.variables)) {
    const failure: BooleanResult = { status: "unsupported", reason: "Expected Boolean predicates" };
    return { lost: failure, gained: failure, equivalent: null };
  }
  const fixed = { ...model, variables: [...model.variables] };
  const implication = (a: string, b: string) => `(or (not\n${a}\n)\n${b}\n)`;
  const lost = await proveBoolean(fixed, implication(before, after));
  const gained = await proveBoolean(fixed, implication(after, before));
  return { lost, gained, equivalent: lost.status === "proven" && gained.status === "proven"
    ? true : lost.status === "counterexample" || gained.status === "counterexample" ? false : null };
}
