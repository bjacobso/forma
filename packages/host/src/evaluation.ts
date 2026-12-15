import { Effect } from "effect";
import { KernelTypeError } from "@forma-language/core/diagnostic";
import { Env } from "@forma-language/core/env";
import * as Evaluator from "@forma-language/core/evaluator";
import type { BuiltinFn } from "@forma-language/core/evaluator";
import * as Expander from "@forma-language/core/expander";
import * as Reader from "@forma-language/core/reader";
import * as VM from "@forma-language/core/vm";
import { JournalRuntime } from "./journal.js";
import type { Diagnostic, EvaluationState, HostCall } from "./types.js";
import { type TsSession, type CheckedRunContext, type TsPendingEvaluation } from "./sessions.js";

export const DEFAULT_MAX_HOST_CALLS = 1_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_EXPANSION_STEPS = 10_000;
const DEFAULT_MAX_RESULT_BYTES = 1_048_576;
const utf8Encoder = new TextEncoder();

export function mapCheckedRunDiagnostic(
  diagnostic: Diagnostic,
  locate: (d: Diagnostic) => Diagnostic,
): readonly Diagnostic[] {
  const details = diagnostic.details as { readonly hostDiagnostics?: readonly Diagnostic[]; readonly limit?: number } | undefined;
  if (Array.isArray(details?.hostDiagnostics) && details.hostDiagnostics.length > 0) {
    return details.hostDiagnostics.map((d) => locate(d.span ? d : (diagnostic.span ? { ...d, span: diagnostic.span } : d)));
  }
  if (diagnostic.code === "StepLimitExceeded") {
    return [locate({
      ...diagnostic,
      code: "limit/steps",
    })];
  }
  return [locate(diagnostic)];
}

export function checkedRunFailureStage(diagnostics: readonly Diagnostic[]): "evaluate" | "limit" | "denied" | "aborted" {
  if (diagnostics.some((d) => d.code.startsWith("limit/") || d.code === "StepLimitExceeded")) return "limit";
  if (diagnostics.some((d) => d.code === "capability/denied")) return "denied";
  if (diagnostics.some((d) => d.code === "evaluation/aborted")) return "aborted";
  return "evaluate";
}

export function failedEvaluation(code: string, message: string): EvaluationState {
  return {
    status: "failed",
    diagnostics: [
      {
        code,
        severity: "error",
        message,
        phase: code.startsWith("host-effect/") ? "host-effect" : "evaluate",
      },
    ],
  };
}

interface BudgetLimits {
  readonly timeoutMs?: number | undefined;
  readonly maxExpansionSteps?: number | undefined;
  readonly maxResultBytes?: number | undefined;
}

export interface ResolvedBudget {
  readonly timeoutMs?: number | undefined;
  /** Wall-clock deadline (epoch ms) counted from when the run started. */
  readonly deadlineMs?: number | undefined;
  readonly maxExpansionSteps?: number | undefined;
  readonly maxResultBytes: number;
}

/** Resolve limits; `defaults` applies the RFC 0012 defaults to omitted budgets. */
export function resolveBudget(limits: BudgetLimits | undefined, defaults: boolean): ResolvedBudget {
  const timeoutMs = limits?.timeoutMs ?? (defaults ? DEFAULT_TIMEOUT_MS : undefined);
  return {
    timeoutMs,
    deadlineMs: timeoutMs !== undefined ? Date.now() + timeoutMs : undefined,
    maxExpansionSteps: limits?.maxExpansionSteps ?? (defaults ? DEFAULT_MAX_EXPANSION_STEPS : undefined),
    maxResultBytes: limits?.maxResultBytes ?? (defaults ? DEFAULT_MAX_RESULT_BYTES : Number.POSITIVE_INFINITY),
  };
}

export function expansionBudget(budget: ResolvedBudget): Expander.ExpansionBudget {
  return {
    maxExpansionSteps: budget.maxExpansionSteps,
    deadlineMs: budget.deadlineMs,
    timeoutMs: budget.timeoutMs,
  };
}

export function applyBudget(evaluation: TsPendingEvaluation, budget: ResolvedBudget): void {
  evaluation.deadlineMs = budget.deadlineMs;
  evaluation.timeoutMs = budget.timeoutMs;
}

export function resultSizeDiagnostic(text: string, limit: number): Diagnostic | undefined {
  if (!Number.isFinite(limit)) return undefined;
  const actual = utf8Encoder.encode(text).length;
  if (actual <= limit) return undefined;
  return {
    code: "limit/result-size",
    severity: "error",
    message: `Result size (${actual} bytes) exceeds the limit of ${limit} bytes.`,
    phase: "evaluate",
    details: { limit, actual },
  };
}

/**
 * Expand under the expansion budget, then evaluate with cooperative deadline and
 * abort control checked inside the VM loop. Rejects (never throws) on failure.
 */
export function runBudgeted(
  expressions: readonly Reader.SExpr[],
  options: { readonly stepLimit: number; readonly builtins: Record<string, BuiltinFn>; readonly env: Env },
  evaluation: TsPendingEvaluation,
  budget: ResolvedBudget,
): Promise<Evaluator.KernelResult> {
  try {
    const gensym = { next: 0 };
    const expanded = Expander.withExpansionBudget(expansionBudget(budget), () =>
      Effect.runSync(
        Evaluator.expandExprs(expressions, options).pipe(Effect.provideService(Evaluator.GensymScope, gensym)),
      ),
    );
    const control: VM.VMExecutionControl = {
      get deadlineMs() { return evaluation.deadlineMs; },
      timeoutMs: budget.timeoutMs,
      shouldAbort: () => (evaluation.aborted ? (evaluation.abortReason ?? true) : undefined),
      yieldToEventLoop: true,
    };
    return Effect.runPromise(
      Evaluator.evaluateExpandedExprs(expanded, options).pipe(
        Effect.provideService(VM.VMExecutionControlScope, control),
      ),
    );
  } catch (error) {
    return Promise.reject(error);
  }
}

export function createPendingEvaluation(
  session: TsSession,
  evaluationId: string,
  sourceId: string,
  sourceText?: string,
  checkedRun?: CheckedRunContext,
  journalRuntime?: JournalRuntime,
  evaluationPath: readonly number[] = [],
): TsPendingEvaluation {
  return {
    session,
    evaluationId,
    sourceId,
    ...(sourceText !== undefined ? { sourceText } : {}),
    ...(checkedRun !== undefined ? { checkedRun } : {}),
    ...(journalRuntime !== undefined ? { journalRuntime } : {}),
    evaluationPath,
    nextChildIndex: 0,
    completed: false,
    aborted: false,
    callQueue: [],
    callWaiters: [],
    completion: Promise.resolve(
      failedEvaluation("evaluation/not-started", "TS evaluation has not started"),
    ),
  };
}

export function enqueueHostCall(evaluation: TsPendingEvaluation, call: HostCall): void {
  const waiter = evaluation.callWaiters.shift();
  if (waiter) {
    waiter(call);
  } else {
    evaluation.callQueue.push(call);
  }
}

export function waitForHostCall(evaluation: TsPendingEvaluation): Promise<HostCall> {
  const queued = evaluation.callQueue.shift();
  if (queued) return Promise.resolve(queued);
  return new Promise((resolve) => {
    evaluation.callWaiters.push(resolve);
  });
}

export function hostCallDiagnosticsError(code: string, message: string): KernelTypeError {
  return new KernelTypeError({
    message,
    expected: "successful host call",
    got: code,
  });
}

/** A failed resume keeps the host's first code and every diagnostic it returned. */
export function hostCallDiagnosticsErrorFromDiagnostics(
  diagnostics: readonly Diagnostic[],
): KernelTypeError {
  const first = diagnostics[0];
  const code = first?.code ?? "host-effect/failed";
  return new KernelTypeError({
    message: first?.message ?? "Host call failed",
    expected: "successful host call",
    got: code,
    ...(first?.span
      ? {
          loc: {
            sourceId: first.span.sourceId,
            start: first.span.startOffset,
            end: first.span.endOffset,
            line: first.span.startLine ?? 1,
            col: first.span.startColumn ?? 1,
          },
        }
      : {}),
    details: { ...(first?.details ?? {}), code, hostDiagnostics: diagnostics },
  });
}
