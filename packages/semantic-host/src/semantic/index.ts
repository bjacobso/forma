/**
 * Public entry point for Forma semantic comparison (RFC 0031, Gate G1).
 *
 * Browser-safe: contains ZERO `node:*` imports.
 */
import type { Diagnostic } from "@forma-language/core/diagnostic";
import { TsLanguageHost } from "@forma-language/host/ts-host";
import { compareRevisions, SemanticCompareError } from "@forma-language/semantic";
import type {
  CapturedGraph,
  SemanticCase,
  SemanticCompareReport,
  SemanticComparisonScope,
  SemanticErrorCode,
  SemanticGenerationOptions,
  SemanticLimits,
  SemanticObservation,
  SemanticRevisionHandle,
  SemanticValidationIssue,
} from "@forma-language/semantic";
import { createSemanticRunner as bindRunner, type CapturedGraphResolver } from "./runner.js";
import { createCandidate as buildCandidate, type CreateCandidateOptions } from "./candidates.js";

import { inspectCapturedGraph as inspect, type SemanticInspectOptions } from "./inspect.js";

// Only the SDK convenience functions construct hosts. The implementation
// receives its execution environment explicitly from the owning session.
export function createSemanticRunner(host = new TsLanguageHost(), resolve?: CapturedGraphResolver) {
  return bindRunner(host, resolve);
}

export function inspectCapturedGraph(
  graph: CapturedGraph,
  handle: SemanticRevisionHandle,
  options?: SemanticInspectOptions,
) {
  return inspect(graph, handle, { ...options, host: options?.host ?? new TsLanguageHost() });
}

export function createCandidate(
  store: Parameters<typeof buildCandidate>[0],
  sessionId: string,
  request: Parameters<typeof buildCandidate>[2],
  options?: CreateCandidateOptions,
) {
  return buildCandidate(store, sessionId, request, { host: options?.host ?? new TsLanguageHost() });
}

export * from "@forma-language/semantic";
export * from "./inputs.js";
export * from "./runner.js";
export * from "./revisions.js";
export * from "./candidates.js";
export * from "./inspect.js";
export * from "./review.js";

export interface CapturedRevisionInput {
  readonly handle: SemanticRevisionHandle;
  readonly graph: CapturedGraph;
}

export interface CompareCapturedGraphsInput {
  readonly left: CapturedRevisionInput;
  readonly right: CapturedRevisionInput;
  readonly observation: SemanticObservation;
  readonly cases: readonly SemanticCase[];
  readonly limits?: Partial<SemanticLimits> | undefined;
  readonly scope?: SemanticComparisonScope | undefined;
  readonly generation?: SemanticGenerationOptions | undefined;
}

export interface CompareCapturedGraphsOptions {
  readonly host?: TsLanguageHost | undefined;
}

export interface SemanticCompareErrorPayload {
  readonly code: SemanticErrorCode;
  readonly message: string;
  readonly issues?: readonly SemanticValidationIssue[];
  readonly diagnostics?: readonly Diagnostic[];
}

export type SemanticCompareResult =
  | { readonly ok: true; readonly report: SemanticCompareReport }
  | { readonly ok: false; readonly error: SemanticCompareErrorPayload };

/**
 * Compare two immutable `CapturedGraph` revisions end-to-end using the checked
 * pure semantic runner and return a discriminated `SemanticCompareResult`.
 *
 * Separates rejected requests (`ok: false`) from partial/inconclusive execution
 * (`ok: true`, `report.status === "inconclusive"`). Always unregisters temporary
 * graphs in `finally`.
 */
export async function compareCapturedGraphs(
  input: CompareCapturedGraphsInput,
  options?: CompareCapturedGraphsOptions,
): Promise<SemanticCompareResult> {
  const runner = createSemanticRunner(options?.host);
  const leftId = input.left?.handle?.id;
  const rightId = input.right?.handle?.id;

  if (input.left?.handle && input.left?.graph) {
    runner.registerGraph(input.left.handle, input.left.graph);
  }
  if (input.right?.handle && input.right?.graph) {
    runner.registerGraph(input.right.handle, input.right.graph);
  }

  try {
    const report = await compareRevisions(
      {
        left: input.left.handle,
        right: input.right.handle,
        observation: input.observation,
        cases: input.cases,
        ...(input.limits !== undefined ? { limits: input.limits } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.generation !== undefined
          ? { generationOptions: input.generation }
          : {}),
      },
      runner,
    );
    return { ok: true, report };
  } catch (error) {
    if (error instanceof SemanticCompareError) {
      return {
        ok: false,
        error: {
          code: error.code,
          message: error.message,
          ...(error.issues.length > 0 ? { issues: error.issues } : {}),
          ...(error.diagnostics.length > 0
            ? { diagnostics: error.diagnostics }
            : {}),
        },
      };
    }
    throw error;
  } finally {
    if (typeof leftId === "string" && leftId.length > 0) {
      runner.unregisterGraph(leftId);
    }
    if (
      typeof rightId === "string" &&
      rightId.length > 0 &&
      rightId !== leftId
    ) {
      runner.unregisterGraph(rightId);
    }
  }
}
