import { sha256 } from "@forma-language/core/artifact";
import type { Diagnostic, Span } from "@forma-language/core/diagnostic";
import { elaborateSymbolicProgram } from "./symbolic-elaborate.js";
import { revalidateModelWithEvaluator } from "./symbolic-runner.js";
import { emitSmtLib2, parseSmtModel } from "./symbolic-smtlib.js";
import {
  SYMBOLIC_SEMANTICS_VERSION, SYMBOLIC_SOURCE_HASH_VERSION,
  type SmtSolverAdapter, type SymbolicModel, type SymbolicObligation,
  type SymbolicSort, type SymbolicValue,
} from "./symbolic-types.js";

/** Backends are trusted host code. A certificate and a solver assertion are distinct evidence. */
export type BackendAnswer = {
  readonly version?: string | undefined;
  readonly artifact?: string | undefined;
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
}

export interface VerificationEvidence {
  readonly backend: string;
  readonly translator: string;
  readonly assumptions: readonly string[];
  readonly name: string;
  readonly kind: SymbolicObligation["kind"];
  readonly description?: string | undefined;
  readonly span: Span;
  readonly obligationHash: string;
  readonly answer: Exclude<BackendAnswer, { status: "model" }> | {
    readonly status: "counterexample" | "witness";
    readonly model: SymbolicModel;
    readonly revalidated: true;
    readonly version?: string | undefined;
    readonly artifact?: string | undefined;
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
      const meta = { artifact, version: response.solverVersion ?? solver.version };
      if (response.unavailable || response.status === "unknown") {
        return { ...meta, status: "unknown", reason: response.reason ?? "Solver unavailable or inconclusive." };
      }
      if (response.status === "unsat") return { ...meta, status: "unsat" };
      const parsed = parseSmtModel(response.rawOutput, obligation);
      return parsed.status === "sat" && parsed.model
        ? { ...meta, status: "model", model: parsed.model }
        : { ...meta, status: "unknown", reason: parsed.reason ?? "Invalid solver model." };
    },
  };
}

// Replay formats authored enum constructors as Forma source. Only accept values from the declared domain.
function inDomain(sort: SymbolicSort, value: SymbolicValue | undefined): boolean {
  switch (sort.kind) {
    case "Bool": return typeof value === "boolean";
    case "Int": return Number.isSafeInteger(value);
    case "Enum": return typeof value === "string" && sort.variants.includes(value);
    case "Record":
      return typeof value === "object" && value !== null &&
        Object.keys(value).length === Object.keys(sort.fields).length &&
        Object.entries(sort.fields).every(([key, field]) => Object.hasOwn(value, key) && inDomain(field, value[key]));
  }
}

/** Elaborate once. Each backend gets the same authored obligation and its own evidence row. */
export async function verifyWithBackends(
  source: string,
  backends: readonly VerificationBackend[],
  options: { readonly sourceId?: string; readonly timeoutMs?: number } = {},
): Promise<VerificationReport> {
  const timeoutMs = options.timeoutMs ?? 5000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError("Expected a positive 32-bit timeout in milliseconds.");
  }
  const program = elaborateSymbolicProgram(source, options);
  const sourceHash = SYMBOLIC_SOURCE_HASH_VERSION + ":" + sha256(source);
  const evidence: VerificationEvidence[] = [];
  const report = { sourceHash, semanticsVersion: SYMBOLIC_SEMANTICS_VERSION, diagnostics: program.diagnostics, evidence };
  if (!program.ok) return report;

  for (const obligation of program.obligations) {
    const obligationHash = sha256(JSON.stringify([SYMBOLIC_SEMANTICS_VERSION, sourceHash, obligation]));
    for (const backend of backends) {
      let answer: VerificationEvidence["answer"];
      try {
        // A plugin must not change a later translation or the expressions used for replay.
        const result = await backend.verify(structuredClone(obligation), timeoutMs);
        if (result.status === "model") {
          const valid = obligation.vars.every(v => Object.hasOwn(result.model, v.name) && inDomain(v.sort, result.model[v.name]));
          const replay = valid
            ? revalidateModelWithEvaluator(obligation, result.model, program.moduleExprs, source, program.sourceId)
            : { ok: false, detail: "Model outside declared domain." };
          answer = replay.ok
            ? { ...result, status: obligation.kind === "prove" ? "counterexample" : "witness", revalidated: true }
            : { status: "unknown", version: result.version, artifact: result.artifact, reason: replay.detail ?? "Replay failed." };
        } else if (result.status === "checked" && obligation.kind !== "prove") {
          answer = { status: "unknown", reason: "A solve query needs a model or an unsatisfiability result." };
        } else {
          answer = result;
        }
      } catch (error) {
        answer = { status: "unknown", reason: error instanceof Error ? error.message : String(error) };
      }
      evidence.push({
        backend: backend.name, translator: backend.translator, assumptions: backend.assumptions,
        name: obligation.name, kind: obligation.kind, description: obligation.description,
        span: obligation.span, obligationHash, answer,
      });
    }
  }
  return report;
}
