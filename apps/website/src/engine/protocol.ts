import type {
  AstNode,
  Diagnostic,
  EvaluateResult,
  ExpandResult,
  ParseResult,
  PassName,
  Span,
  TypecheckResult,
} from "@forma-language/core/engine";

export type EnginePassName = PassName;
/** Dialects compiled by a whole-program generator instead of the pass pipeline. */
export type EngineDialect = "effect" | "email" | "metakit";

export interface MetaKitPartialEvalCase {
  readonly label: string;
  readonly transition: string;
  readonly stateSummary: string;
  readonly inputSummary: string;
  readonly verdict: "True" | "False" | "Unknown";
  readonly residualSource: string;
  readonly missingBindings: readonly string[];
}

export interface MetaKitCounterexampleSummary {
  readonly transition: string;
  readonly before: Readonly<Record<string, unknown>>;
  readonly input: Readonly<Record<string, unknown>>;
  readonly after: Readonly<Record<string, unknown>>;
  readonly violated: string;
}

export interface MetaKitMachineCheckSummary {
  readonly machine: string;
  readonly entity: string;
  readonly verdict: "holds-in-model" | "counterexample" | "inconclusive";
  readonly validStatesChecked: number;
  readonly totalTransitionsChecked: number;
  readonly totalFiredTransitions: number;
  readonly perTransition: readonly {
    readonly transition: string;
    readonly status: "holds-in-model" | "counterexample" | "vacuous";
    readonly firedPairs: number;
  }[];
  readonly counterexample?: MetaKitCounterexampleSummary | undefined;
  readonly reason?: string | undefined;
}

export interface MetaKitRunSummary {
  readonly partialEval: readonly MetaKitPartialEvalCase[];
  readonly machines: readonly MetaKitMachineCheckSummary[];
}
export type { AstNode, Diagnostic, Span };

export type TimedPassResult =
  | (ParseResult & { readonly durationMs: number })
  | (ExpandResult & { readonly durationMs: number })
  | (TypecheckResult & { readonly durationMs: number })
  | (EvaluateResult & { readonly durationMs: number });

export interface RunRequest {
  readonly id: number;
  readonly sourceId: string;
  readonly source: string;
  readonly passes: readonly EnginePassName[];
  readonly dialect?: EngineDialect;
  readonly prelude?: string;
}

export interface RunResult {
  readonly id: number;
  readonly sourceId: string;
  readonly passResults: readonly TimedPassResult[];
  readonly diagnostics: readonly Diagnostic[];
  readonly stoppedAt?: EnginePassName | undefined;
  readonly generatedCode?: string;
  readonly declarations?: unknown;
  readonly preludeDebug?: {
    readonly preludeSyntax: ParseResult;
    readonly forms: readonly { readonly name: string; readonly definition: unknown }[];
    readonly declarations: readonly {
      readonly name: string;
      readonly resultType: string;
      readonly origin: unknown;
      readonly sourceMap: readonly { readonly path: string; readonly span: Span }[];
    }[];
    readonly timings: readonly { readonly phase: string; readonly durationMs: number }[];
  };
  readonly contracts?: readonly { readonly name: string; readonly declared: string; readonly inferred: string }[];
  readonly metakit?: MetaKitRunSummary | undefined;
}

export type WorkerRequest = RunRequest;

export type WorkerResponse =
  | { readonly kind: "ready" }
  | { readonly kind: "result"; readonly result: RunResult }
  | {
      readonly kind: "fatal";
      readonly id: number;
      readonly message: string;
      readonly stack?: string | undefined;
    };

export function hasErrors(result: { readonly diagnostics: readonly Diagnostic[] }): boolean {
  return result.diagnostics.some((diagnostic) => diagnostic.severity === "error");
}

export function serializablePassResult(result: TimedPassResult): TimedPassResult {
  const { env: _env, ...withoutEnv } = result as TimedPassResult & { readonly env?: unknown };
  if (withoutEnv.pass !== "evaluate") return withoutEnv as TimedPassResult;
  return {
    ...withoutEnv,
    value: cloneableValue(withoutEnv.value),
  } as TimedPassResult;
}

export function timeoutRunResult(request: WorkerRequest, timeoutMs: number): RunResult {
  const pass = request.passes.at(-1) ?? "evaluate";
  const diagnostic: Diagnostic = {
    code: "WorkerTimeout",
    severity: "error",
    phase: pass,
    message: `${pass} timed out after ${formatTimeout(timeoutMs)}.`,
    details: { timeoutMs },
  };
  const timed = timeoutPassResult(pass, request.sourceId, diagnostic, timeoutMs);
  return {
    id: request.id,
    sourceId: request.sourceId,
    passResults: [timed],
    diagnostics: [diagnostic],
    stoppedAt: pass,
  };
}

function timeoutPassResult(
  pass: EnginePassName,
  sourceId: string,
  diagnostic: Diagnostic,
  durationMs: number,
): TimedPassResult {
  const base = {
    pass,
    sourceId,
    diagnostics: [diagnostic],
    durationMs,
  };
  switch (pass) {
    case "parse":
    case "expand":
      return { ...base, pass, ast: [] };
    case "typecheck":
      return { ...base, pass, display: "Timed out" };
    case "evaluate":
      return { ...base, pass, value: null, printed: "Evaluation timed out." };
  }
}

function formatTimeout(timeoutMs: number): string {
  if (timeoutMs % 1000 === 0) return `${timeoutMs / 1000} seconds`;
  return `${timeoutMs}ms`;
}

function cloneableValue(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    return null;
  }
}
