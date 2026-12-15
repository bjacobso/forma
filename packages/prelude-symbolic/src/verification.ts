import { sha256 } from "@forma-language/core/artifact";
import type { Diagnostic, Span } from "@forma-language/core/diagnostic";
import {
  elaborateSymbolicProgram,
  type ElaborateSymbolicOptions,
} from "./symbolic-elaborate.js";
import {
  flattenModelToDottedPaths,
  revalidateModelWithEvaluator,
} from "./symbolic-runner.js";
import { emitSmtLib2, parseSmtModel } from "./symbolic-smtlib.js";
import {
  SYMBOLIC_SEMANTICS_VERSION, SYMBOLIC_SOURCE_HASH_VERSION, isSymbolicAbsent,
  type HonestVerdict, type SmtSolverAdapter, type SymbolicModel, type SymbolicObligation,
  type SymbolicSort, type SymbolicValue, type SymbolicWitness, type VerificationBound,
} from "./symbolic-types.js";

/** Backends are trusted host code. A certificate and a solver assertion are distinct evidence. */
export type BackendAnswer = {
  readonly version?: string | undefined;
  readonly artifact?: string | undefined;
  readonly bounds?: readonly VerificationBound[] | undefined;
} & (
  | { readonly status: "checked"; readonly axioms: readonly string[]; readonly artifact: string }
  | { readonly status: "unsat" }
  | { readonly status: "model"; readonly model: SymbolicModel }
  | { readonly status: "unknown" | "unsupported"; readonly reason: string }
);

export interface VerificationBackend {
  readonly name: string;
  readonly translator: string;
  readonly assumptions: readonly string[];
  verify(obligation: SymbolicObligation, timeoutMs: number): Promise<BackendAnswer>;
  /**
   * Optional premise-satisfiability check used to detect vacuous guarantees
   * (unsatisfiable `:when` premise / contradictory assumptions).
   */
  checkPremiseSatisfiable?(
    obligation: SymbolicObligation,
    timeoutMs: number,
  ): Promise<"sat" | "unsat" | "unknown">;
}

export interface VerificationEvidence {
  readonly backend: string;
  readonly translator: string;
  readonly assumptions: readonly string[];
  readonly bounds: readonly VerificationBound[];
  readonly verdict: HonestVerdict;
  readonly vacuous?: boolean | undefined;
  readonly contradictoryAssumptions?: boolean | undefined;
  readonly name: string;
  readonly kind: SymbolicObligation["kind"];
  readonly description?: string | undefined;
  readonly span: Span;
  readonly obligationHash: string;
  readonly answer: Exclude<BackendAnswer, { status: "model" }> | {
    readonly status: "counterexample" | "witness";
    readonly model: SymbolicModel;
    readonly witness: SymbolicWitness;
    readonly revalidated: true;
    readonly version?: string | undefined;
    readonly artifact?: string | undefined;
    readonly bounds?: readonly VerificationBound[] | undefined;
  };
}

export interface VerificationReport {
  readonly sourceHash: string;
  readonly semanticsVersion: string;
  readonly diagnostics: readonly Diagnostic[];
  readonly evidence: readonly VerificationEvidence[];
}

export function smtBackend(solver: SmtSolverAdapter): VerificationBackend {
  return {
    name: solver.name,
    translator: "forma-smtlib/v1",
    assumptions: ["Trusted solver and SMT translation. Integers use mathematical arithmetic."],
    async verify(obligation, timeoutMs) {
      const artifact = emitSmtLib2(obligation);
      const response = await solver.solve(artifact, { timeoutMs });
      const meta = {
        artifact,
        version: response.solverVersion ?? solver.version,
        ...(response.bounds && response.bounds.length > 0 ? { bounds: response.bounds } : {}),
      };
      if (response.unavailable || response.status === "unknown") {
        return { ...meta, status: "unknown", reason: response.reason ?? "Solver unavailable or inconclusive." };
      }
      if (response.status === "unsat") return { ...meta, status: "unsat" };
      const parsed = parseSmtModel(response.rawOutput, obligation);
      return parsed.status === "sat" && parsed.model
        ? { ...meta, status: "model", model: parsed.model }
        : { ...meta, status: "unknown", reason: parsed.reason ?? "Invalid solver model." };
    },
    async checkPremiseSatisfiable(obligation, timeoutMs) {
      if (!obligation.when) return "sat";
      const premiseObligation: SymbolicObligation = {
        ...obligation,
        kind: "solve",
        where: obligation.when,
        when: undefined,
        holds: undefined,
      };
      const artifact = emitSmtLib2(premiseObligation);
      const response = await solver.solve(artifact, { timeoutMs });
      if (response.unavailable) return "unknown";
      return response.status;
    },
  };
}

// Replay formats authored enum constructors as Forma source. Only accept values from the declared domain.
function inDomain(sort: SymbolicSort, value: SymbolicValue | undefined): boolean {
  switch (sort.kind) {
    case "Bool": return typeof value === "boolean";
    case "Int": return Number.isSafeInteger(value);
    case "Enum": return typeof value === "string" && sort.variants.includes(value);
    case "StringLiteralUnion": return typeof value === "string" && sort.literals.includes(value);
    case "Presence":
      if (value === null) return sort.nullable;
      if (isSymbolicAbsent(value)) return sort.optional;
      return inDomain(sort.inner, value);
    case "Record":
      return typeof value === "object" && value !== null && !isSymbolicAbsent(value) &&
        Object.keys(value).length === Object.keys(sort.fields).length &&
        Object.entries(sort.fields).every(([key, field]) => Object.hasOwn(value, key) && inDomain(field, value[key]));
  }
}

export interface VerifyWithBackendsOptions extends ElaborateSymbolicOptions {
  readonly timeoutMs?: number | undefined;
}

function computeHonestVerdict(
  kind: SymbolicObligation["kind"],
  answer: VerificationEvidence["answer"],
  bounds: readonly VerificationBound[],
): HonestVerdict {
  if (answer.status === "unknown" || answer.status === "unsupported") {
    return "unknown";
  }
  if (answer.status === "checked") {
    return bounds.length > 0 ? "bounded" : "proven";
  }
  if (answer.status === "unsat") {
    if (bounds.length > 0) return "bounded";
    return kind === "prove" ? "proven" : "refuted";
  }
  if (answer.status === "counterexample") {
    return "refuted";
  }
  // answer.status === "witness" (revalidated solve witness)
  return "proven";
}

/** Elaborate once. Each backend gets the same authored obligation and its own evidence row. */
export async function verifyWithBackends(
  source: string,
  backends: readonly VerificationBackend[],
  options: VerifyWithBackendsOptions = {},
): Promise<VerificationReport> {
  const timeoutMs = options.timeoutMs ?? 5000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError("Expected a positive 32-bit timeout in milliseconds.");
  }
  const program = elaborateSymbolicProgram(source, options);
  const replaySource = program.virtualSource ?? source;
  const sourceHash = SYMBOLIC_SOURCE_HASH_VERSION + ":" + sha256(source);
  const evidence: VerificationEvidence[] = [];
  const diagnostics: Diagnostic[] = [...program.diagnostics];
  const report = { sourceHash, semanticsVersion: SYMBOLIC_SEMANTICS_VERSION, diagnostics, evidence };
  if (!program.ok) return report;

  const reportedVacuous = new Set<string>();

  for (const obligation of program.obligations) {
    const obligationHash = sha256(JSON.stringify([SYMBOLIC_SEMANTICS_VERSION, sourceHash, obligation]));
    for (const backend of backends) {
      let answer: VerificationEvidence["answer"];
      let vacuous: boolean | undefined;
      let contradictoryAssumptions: boolean | undefined;
      try {
        // A plugin must not change a later translation or the expressions used for replay.
        const result = await backend.verify(structuredClone(obligation), timeoutMs);
        if (result.status === "model") {
          const valid = obligation.vars.every(v => Object.hasOwn(result.model, v.name) && inDomain(v.sort, result.model[v.name]));
          const replay = valid
            ? revalidateModelWithEvaluator(obligation, result.model, program.moduleExprs, replaySource, program.sourceId)
            : { ok: false, detail: "Model outside declared domain." };
          answer = replay.ok
            ? {
                ...result,
                status: obligation.kind === "prove" ? "counterexample" : "witness",
                witness: {
                  assignments: flattenModelToDottedPaths(result.model, obligation.vars),
                  span: obligation.span,
                  revalidated: true,
                },
                revalidated: true,
              }
            : { status: "unknown", version: result.version, artifact: result.artifact, reason: replay.detail ?? "Replay failed." };
        } else if (result.status === "checked" && obligation.kind !== "prove") {
          answer = { status: "unknown", reason: "A solve query needs a model or an unsatisfiability result." };
        } else {
          answer = result;
        }

        // Detect vacuous guarantees (unsatisfiable :when premise / contradictory assumptions).
        if (
          obligation.kind === "prove" &&
          obligation.when !== undefined &&
          (answer.status === "unsat" || answer.status === "checked") &&
          backend.checkPremiseSatisfiable
        ) {
          try {
            const premiseStatus = await backend.checkPremiseSatisfiable(
              structuredClone(obligation),
              timeoutMs,
            );
            if (premiseStatus === "unsat") {
              vacuous = true;
              contradictoryAssumptions = true;
              if (!reportedVacuous.has(obligationHash)) {
                reportedVacuous.add(obligationHash);
                diagnostics.push({
                  code: "symbolic/vacuous-guarantee",
                  phase: "evaluate",
                  severity: "warning",
                  message: `Guarantee '${obligation.name}' holds vacuously: its :when premise (or assumptions) is unsatisfiable.`,
                  span: obligation.span,
                });
              }
            }
          } catch {
            // If backend cannot answer premise satisfiability, do not fail the primary verdict.
          }
        }
      } catch (error) {
        answer = { status: "unknown", reason: error instanceof Error ? error.message : String(error) };
      }

      const bounds = answer.bounds ?? [];
      const verdict = computeHonestVerdict(obligation.kind, answer, bounds);
      const assumptions = [
        ...backend.assumptions,
        ...(obligation.missingSemantics
          ? [`Missing-fact semantics: :${obligation.missingSemantics}.`]
          : []),
      ];

      evidence.push({
        backend: backend.name, translator: backend.translator, assumptions,
        bounds, verdict,
        ...(vacuous !== undefined ? { vacuous } : {}),
        ...(contradictoryAssumptions !== undefined ? { contradictoryAssumptions } : {}),
        name: obligation.name, kind: obligation.kind, description: obligation.description,
        span: obligation.span, obligationHash, answer,
      });
    }
  }
  return report;
}
