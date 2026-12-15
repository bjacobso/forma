/**
 * Checked pure semantic runner (Wave 1A, RFC 0031).
 *
 * Loads immutable `CapturedGraph` revisions into isolated ephemeral `TsLanguageHost`
 * sessions, validates graphs and target observations before executing any case,
 * evaluates each `SemanticCase` via `checkedRun` with `grants: []`, `hostCalls: 0`,
 * and explicit paired budgets (`steps`, `timeoutMs`, `maxExpansionSteps`,
 * `maxResultBytes`), reuses checked module definitions per revision where sound,
 * resets mutable execution state between cases, and ALWAYS closes ephemeral
 * sessions in `finally`.
 *
 * Browser-safe: contains ZERO `node:*` imports.
 */
import type { Diagnostic } from "@forma-language/core/diagnostic";
import { normalizeModuleId } from "@forma-language/core/modules";
import type { TsLanguageHost } from "@forma-language/host/ts-host";
import type {
  CheckedRunLimits,
  CheckedRunState,
  LoadSourceBundleRequest,
} from "@forma-language/host/types";
import {
  SEMANTIC_MAX_HOST_CALLS,
  SEMANTIC_RUNNER_VERSION,
  validateSemanticLimits,
  type CapturedGraph,
  type SemanticCase,
  type SemanticErrorCode,
  type SemanticLimits,
  type SemanticObservation,
  type SemanticOutcome,
  type SemanticRevisionHandle,
  type SemanticRunner,
  type SemanticRunnerCaseResult,
  type SemanticRunnerEvaluateRequest,
  type SemanticRunnerEvaluateResult,
  type SemanticRunnerValidationResult,
} from "@forma-language/semantic";
import {
  isSafeFormaIdentifier,
  outcomeFromValueProjection,
  serializeStringLiteral,
  serializeTypedValueToSource,
} from "./inputs.js";

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

/**
 * Resolves a session-local `SemanticRevisionHandle` to its server-side immutable
 * `CapturedGraph`. Returning `undefined` fails closed with `semantic/unknown-revision`.
 */
export type CapturedGraphResolver = (
  handle: SemanticRevisionHandle,
) => CapturedGraph | undefined;

export interface SemanticGraphValidationRequest {
  readonly graph: CapturedGraph;
  readonly observation: SemanticObservation;
  readonly cases: readonly SemanticCase[];
  readonly limits: SemanticLimits;
}

export interface SemanticGraphEvaluateRequest {
  readonly graph: CapturedGraph;
  readonly observation: SemanticObservation;
  readonly cases: readonly SemanticCase[];
  readonly limits: SemanticLimits;
  readonly signal?: AbortSignal | undefined;
}

export interface SemanticRunnerWithRegistry extends SemanticRunner {
  /** Register an immutable `CapturedGraph` for a revision handle. */
  registerGraph(handle: SemanticRevisionHandle, graph: CapturedGraph): void;
  /** Unregister a previously registered revision handle by id. */
  unregisterGraph(handleId: string): boolean;
  /** Validate a single immutable `CapturedGraph` before running any case. */
  validateGraph(
    request: SemanticGraphValidationRequest,
  ): Promise<SemanticRunnerValidationResult>;
  /** Evaluate a corpus directly against an immutable `CapturedGraph`. */
  evaluateGraph(
    request: SemanticGraphEvaluateRequest,
  ): Promise<SemanticRunnerEvaluateResult>;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const VALIDATION_WRAPPER_MIN_RESULT_BYTES = 64;

const textEncoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function checkedRunLimitsFrom(limits: SemanticLimits): CheckedRunLimits {
  return {
    steps: limits.steps,
    hostCalls: SEMANTIC_MAX_HOST_CALLS,
    timeoutMs: limits.timeoutMs,
    maxExpansionSteps: limits.maxExpansionSteps,
    maxResultBytes: limits.maxResultBytes,
  };
}

function isErrorDiagnostic(d: Diagnostic): boolean {
  return d.severity === "error";
}

function classifyDiagnostics(
  diagnostics: readonly Diagnostic[],
  fallback: SemanticErrorCode = "semantic/incompatible-types",
): SemanticErrorCode {
  if (
    diagnostics.some(
      (d) =>
        d.code === "module/effect-runtime" ||
        d.code.startsWith("capability/"),
    )
  ) {
    return "semantic/unsupported-effect";
  }
  if (
    diagnostics.some(
      (d) => d.code.startsWith("limit/") || d.code === "StepLimitExceeded",
    )
  ) {
    return "semantic/limit-exceeded";
  }
  if (
    diagnostics.some(
      (d) =>
        d.phase === "parse" ||
        d.code === "read/syntax" ||
        d.code.startsWith("module/resolve") ||
        d.code.startsWith("module/import") ||
        d.code.startsWith("module/cycle") ||
        d.code.startsWith("module/missing"),
    )
  ) {
    return "semantic/invalid-request";
  }
  return fallback;
}

function firstDiagnosticMessage(
  diagnostics: readonly Diagnostic[],
  fallback: string,
): string {
  const err = diagnostics.find(isErrorDiagnostic) ?? diagnostics[0];
  return err?.message ?? fallback;
}

function schemeMentionsEffect(typeExpr: unknown): boolean {
  if (typeExpr === "Effect") return true;
  if (Array.isArray(typeExpr)) {
    return typeExpr.some((item) => schemeMentionsEffect(item));
  }
  if (typeExpr && typeof typeExpr === "object") {
    return Object.values(typeExpr).some((v) => schemeMentionsEffect(v));
  }
  return false;
}

function isFunctionScheme(typeExpr: unknown): boolean {
  return Array.isArray(typeExpr) && typeExpr[0] === "->";
}

interface WrapperPlacement {
  readonly normalizedTargetId: string;
  readonly importSpecifier: string;
  readonly dir: string;
  readonly existingIds: ReadonlySet<string>;
}

function computeWrapperPlacement(
  graph: CapturedGraph,
  observation: SemanticObservation,
): WrapperPlacement | { readonly error: SemanticRunnerValidationResult } {
  if (!isSafeFormaIdentifier(observation.exportName)) {
    return {
      error: {
        ok: false,
        code: "semantic/unknown-export",
        message: `Invalid observation export name "${observation.exportName}"`,
        diagnostics: [],
      },
    };
  }

  const normalizedTargetId = normalizeModuleId(observation.moduleId);
  const existingIds = new Set(graph.modules.map((m) => normalizeModuleId(m.moduleId)));
  if (!existingIds.has(normalizedTargetId)) {
    return {
      error: {
        ok: false,
        code: "semantic/unknown-export",
        message: `Observation module "${observation.moduleId}" is not present in the captured graph`,
        diagnostics: [],
      },
    };
  }

  const lastSlash = normalizedTargetId.lastIndexOf("/");
  const dir = lastSlash >= 0 ? normalizedTargetId.slice(0, lastSlash + 1) : "";
  const basename = lastSlash >= 0 ? normalizedTargetId.slice(lastSlash + 1) : normalizedTargetId;
  const importSpecifier = `./${basename}`;

  return {
    normalizedTargetId,
    importSpecifier,
    dir,
    existingIds,
  };
}

function uniqueWrapperSourceId(placement: WrapperPlacement, tag: string): string {
  let candidate = `${placement.dir}__semantic_${tag}__.lisp`;
  let counter = 0;
  while (placement.existingIds.has(normalizeModuleId(candidate))) {
    counter += 1;
    candidate = `${placement.dir}__semantic_${tag}_${counter}__.lisp`;
  }
  return candidate;
}

interface SerializedCaseCall {
  readonly caseId: string;
  readonly argSources: readonly string[];
}

function serializeCases(
  cases: readonly SemanticCase[],
):
  | { readonly ok: true; readonly calls: readonly SerializedCaseCall[] }
  | { readonly ok: false; readonly failure: SemanticRunnerValidationResult } {
  const calls: SerializedCaseCall[] = [];
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]!;
    const argSources: string[] = [];
    for (let j = 0; j < c.args.length; j++) {
      const serialized = serializeTypedValueToSource(
        c.args[j]!,
        `cases[${i}].args[${j}]`,
      );
      if (!serialized.ok) {
        return {
          ok: false,
          failure: {
            ok: false,
            code: serialized.code,
            message: `${serialized.path}: ${serialized.message}`,
            diagnostics: [],
          },
        };
      }
      argSources.push(serialized.source);
    }
    calls.push({ caseId: c.id, argSources });
  }
  return { ok: true, calls };
}

function formatCallExpression(
  exportName: string,
  argSources: readonly string[],
  isCallable: boolean,
): string {
  if (argSources.length === 0) {
    return isCallable ? `(${exportName})` : exportName;
  }
  return `(${exportName} ${argSources.join(" ")})`;
}

function buildImportHeader(importSpecifier: string, exportName: string): string {
  return `(import ${serializeStringLiteral(importSpecifier)} [${exportName}])`;
}

function buildCaseWrapperSource(
  importSpecifier: string,
  exportName: string,
  argSources: readonly string[],
  isCallable: boolean,
): string {
  return `${buildImportHeader(importSpecifier, exportName)}\n${formatCallExpression(exportName, argSources, isCallable)}\n`;
}

function buildValidationWrapperSource(
  importSpecifier: string,
  exportName: string,
  calls: readonly SerializedCaseCall[],
  isCallable: boolean,
): string {
  const header = buildImportHeader(importSpecifier, exportName);
  if (calls.length === 0) {
    return `${header}\nnil\n`;
  }
  const bodyCalls = calls
    .map((c) => `    ${formatCallExpression(exportName, c.argSources, isCallable)}`)
    .join("\n");
  // Define a thunk so `checkedRun` typechecks every case call and initializes
  // imported module definitions (rejecting service/layer/Effect) without
  // executing any case.
  return `${header}\n(define __semantic_validate__ []\n  (do\n${bodyCalls}\n    nil))\nnil\n`;
}

function checkGraphBounds(
  graph: CapturedGraph,
  cases: readonly SemanticCase[],
  limits: SemanticLimits,
): SemanticRunnerValidationResult | undefined {
  const limitsRes = validateSemanticLimits(limits);
  if (!limitsRes.ok) {
    const first = limitsRes.issues[0]!;
    return {
      ok: false,
      code: first.code,
      message: `${first.path}: ${first.message}`,
      diagnostics: [],
    };
  }
  if (graph.modules.length > limits.maxModulesPerGraph) {
    return {
      ok: false,
      code: "semantic/limit-exceeded",
      message: `Module count (${graph.modules.length}) exceeds maxModulesPerGraph (${limits.maxModulesPerGraph})`,
      diagnostics: [],
    };
  }
  for (const mod of graph.modules) {
    const bytes = utf8ByteLength(mod.source);
    if (bytes > limits.maxModuleBytes) {
      return {
        ok: false,
        code: "semantic/limit-exceeded",
        message: `Module "${mod.moduleId}" size (${bytes} bytes) exceeds maxModuleBytes (${limits.maxModuleBytes})`,
        diagnostics: [],
      };
    }
  }
  for (const prelude of graph.preludes) {
    const bytes = utf8ByteLength(prelude.source);
    if (bytes > limits.maxModuleBytes) {
      return {
        ok: false,
        code: "semantic/limit-exceeded",
        message: `Prelude "${prelude.id}" size (${bytes} bytes) exceeds maxModuleBytes (${limits.maxModuleBytes})`,
        diagnostics: [],
      };
    }
  }
  if (cases.length > limits.maxCases) {
    return {
      ok: false,
      code: "semantic/limit-exceeded",
      message: `Case count (${cases.length}) exceeds maxCases (${limits.maxCases})`,
      diagnostics: [],
    };
  }
  return undefined;
}

interface LoadedSessionResult {
  readonly sessionId: string;
  readonly loadDiagnostics: readonly Diagnostic[];
}

async function openAndLoadGraph(
  host: TsLanguageHost,
  graph: CapturedGraph,
  limits: SemanticLimits,
): Promise<LoadedSessionResult> {
  const { sessionId } = await host.openSession({
    defaultStepLimit: limits.steps,
  });
  try {
    await host.configureSession({
      sessionId,
      // Explicitly zero host builtins: semantic evaluation never permits host calls.
      hostBuiltins: [],
      ...(graph.packages !== undefined ? { packages: graph.packages } : {}),
      ...(graph.projects !== undefined
        ? {
            projects: graph.projects.map((p) => ({
              id: p.id,
              base: p.base,
              ...(p.prelude !== undefined ? { prelude: p.prelude } : {}),
              ...(p.modules !== undefined ? { modules: p.modules } : {}),
            })),
          }
        : {}),
      ...(graph.typePolicy !== undefined ? { typePolicy: graph.typePolicy } : {}),
    });

    const sources: LoadSourceBundleRequest["sources"] = [
      // Preludes MUST load in exact captured order before source modules.
      ...graph.preludes.map((p) => ({
        sourceId: p.id,
        source: p.source,
        kind: "prelude" as const,
      })),
      ...graph.modules.map((m) => ({
        sourceId: normalizeModuleId(m.moduleId),
        source: m.source,
        kind: "source" as const,
      })),
    ];

    const loaded = await host.loadSourceBundle({ sessionId, sources });
    return { sessionId, loadDiagnostics: loaded.diagnostics };
  } catch (error) {
    await host.closeSession({ sessionId }).catch(() => undefined);
    throw error;
  }
}

interface ValidatedSessionGraph {
  readonly ok: true;
  readonly placement: WrapperPlacement;
  readonly isCallable: boolean;
}

type ValidateLoadedSessionResult =
  | ValidatedSessionGraph
  | { readonly ok: false; readonly failure: SemanticRunnerValidationResult };

async function validateLoadedSession(
  host: TsLanguageHost,
  sessionId: string,
  loadDiagnostics: readonly Diagnostic[],
  graph: CapturedGraph,
  observation: SemanticObservation,
  calls: readonly SerializedCaseCall[],
  limits: SemanticLimits,
): Promise<ValidateLoadedSessionResult> {
  if (loadDiagnostics.some(isErrorDiagnostic)) {
    const code = classifyDiagnostics(loadDiagnostics, "semantic/invalid-request");
    return {
      ok: false,
      failure: {
        ok: false,
        code,
        message: firstDiagnosticMessage(loadDiagnostics, "Failed to load captured module graph"),
        diagnostics: loadDiagnostics,
      },
    };
  }

  const placement = computeWrapperPlacement(graph, observation);
  if ("error" in placement) {
    return { ok: false, failure: placement.error };
  }

  const graphResult = await host.moduleGraph({
    sessionId,
    sourceId: placement.normalizedTargetId,
  });
  if (graphResult.diagnostics.some(isErrorDiagnostic)) {
    const code = classifyDiagnostics(graphResult.diagnostics, "semantic/incompatible-types");
    return {
      ok: false,
      failure: {
        ok: false,
        code,
        message: firstDiagnosticMessage(
          graphResult.diagnostics,
          "Module graph validation failed",
        ),
        diagnostics: graphResult.diagnostics,
      },
    };
  }

  // Reject any module exporting a `service` binding before execution.
  for (const iface of graphResult.interfaces) {
    const serviceExport = iface.exports.find((b) => b.kind === "service");
    if (serviceExport) {
      return {
        ok: false,
        failure: {
          ok: false,
          code: "semantic/unsupported-effect",
          message: `Module "${iface.moduleId}" exports service "${serviceExport.name}", which is not permitted in pure semantic comparison`,
          diagnostics: [],
        },
      };
    }
  }

  const targetInterface = graphResult.interfaces.find(
    (iface) => normalizeModuleId(iface.moduleId) === normalizeModuleId(graphResult.entry),
  );
  const exportBinding = targetInterface?.exports.find(
    (b) => b.name === observation.exportName,
  );
  if (!exportBinding) {
    return {
      ok: false,
      failure: {
        ok: false,
        code: "semantic/unknown-export",
        message: `Export "${observation.exportName}" was not found in module "${observation.moduleId}"`,
        diagnostics: [],
      },
    };
  }
  if (exportBinding.kind !== "value") {
    return {
      ok: false,
      failure: {
        ok: false,
        code: "semantic/unknown-export",
        message: `Export "${observation.exportName}" in module "${observation.moduleId}" is a ${exportBinding.kind}, not a value export`,
        diagnostics: [],
      },
    };
  }
  if (schemeMentionsEffect(exportBinding.scheme?.type)) {
    return {
      ok: false,
      failure: {
        ok: false,
        code: "semantic/unsupported-effect",
        message: `Export "${observation.exportName}" in module "${observation.moduleId}" has an Effect type, which is not permitted in pure semantic comparison`,
        diagnostics: [],
      },
    };
  }

  const isCallable = isFunctionScheme(exportBinding.scheme?.type);

  // Run a single zero-execution validation wrapper through `checkedRun` with
  // `grants: []` to typecheck all cases' argument types, check the capability
  // manifest, and initialize imported pure module definitions (which also
  // rejects `service`, `layer`, and `Effect` annotations with author spans).
  const validationSourceId = uniqueWrapperSourceId(placement, "validate");
  const validationSource = buildValidationWrapperSource(
    placement.importSpecifier,
    observation.exportName,
    calls,
    isCallable,
  );
  const checked = await host.checkedRun({
    sessionId,
    sourceId: validationSourceId,
    source: validationSource,
    grants: [],
    limits: {
      ...checkedRunLimitsFrom(limits),
      // The validation wrapper returns dummy `nil` ({"kind":"nil"}, 14 bytes)
      // after typechecking and initializing module definitions; floor the
      // validation-only result budget so tiny per-case `maxResultBytes` values
      // (e.g. 8 bytes) still validate and fail per-case during evaluation.
      maxResultBytes: Math.max(
        limits.maxResultBytes,
        VALIDATION_WRAPPER_MIN_RESULT_BYTES,
      ),
    },
    retainValues: "none",
  });

  if (checked.status === "completed") {
    if (checked.hostCalls > SEMANTIC_MAX_HOST_CALLS) {
      return {
        ok: false,
        failure: {
          ok: false,
          code: "semantic/unsupported-effect",
          message: `Module initialization attempted ${checked.hostCalls} host call(s); pure semantic comparison requires 0`,
          diagnostics: [],
        },
      };
    }
    return { ok: true, placement, isCallable };
  }

  if (checked.status === "host-call") {
    return {
      ok: false,
      failure: {
        ok: false,
        code: "semantic/unsupported-effect",
        message: `Module initialization requested host capability "${checked.call.name}"`,
        diagnostics: [],
      },
    };
  }

  if (checked.status === "rejected") {
    const code: SemanticErrorCode =
      checked.stage === "grant"
        ? "semantic/unsupported-effect"
        : checked.stage === "typecheck"
          ? "semantic/incompatible-types"
          : classifyDiagnostics(checked.diagnostics, "semantic/invalid-request");
    return {
      ok: false,
      failure: {
        ok: false,
        code,
        message: firstDiagnosticMessage(
          checked.diagnostics,
          `Validation rejected at stage "${checked.stage}"`,
        ),
        diagnostics: checked.diagnostics,
      },
    };
  }

  const code: SemanticErrorCode =
    checked.stage === "limit"
      ? "semantic/limit-exceeded"
      : checked.stage === "denied"
        ? "semantic/unsupported-effect"
        : classifyDiagnostics(checked.diagnostics, "semantic/internal-error");
  return {
    ok: false,
    failure: {
      ok: false,
      code,
      message: firstDiagnosticMessage(
        checked.diagnostics,
        `Validation failed at stage "${checked.stage}"`,
      ),
      diagnostics: checked.diagnostics,
    },
  };
}

function outcomeFromCheckedRunState(state: CheckedRunState): {
  readonly outcome: SemanticOutcome;
  readonly steps?: number | undefined;
} {
  switch (state.status) {
    case "completed": {
      if (state.hostCalls > SEMANTIC_MAX_HOST_CALLS) {
        return {
          outcome: {
            kind: "unavailable",
            code: "semantic/unsupported-effect",
            reason: `Evaluation attempted ${state.hostCalls} host call(s); pure semantic comparison requires 0`,
            diagnostics: state.result.diagnostics,
          },
          steps: state.result.steps,
        };
      }
      return {
        outcome: outcomeFromValueProjection(
          state.result.value,
          state.type,
          state.result.diagnostics,
        ),
        steps: state.result.steps,
      };
    }

    case "host-call":
      return {
        outcome: {
          kind: "unavailable",
          code: "semantic/unsupported-effect",
          reason: `Evaluation requested ungranted host capability "${state.call.name}"`,
          diagnostics: [],
        },
      };

    case "rejected": {
      const code: SemanticErrorCode =
        state.stage === "grant"
          ? "semantic/unsupported-effect"
          : state.stage === "typecheck"
            ? "semantic/incompatible-types"
            : classifyDiagnostics(state.diagnostics, "semantic/invalid-request");
      return {
        outcome: {
          kind: "unavailable",
          code,
          reason: firstDiagnosticMessage(
            state.diagnostics,
            `Case rejected at stage "${state.stage}"`,
          ),
          diagnostics: state.diagnostics,
        },
      };
    }

    case "failed": {
      const code: SemanticErrorCode =
        state.stage === "limit"
          ? "semantic/limit-exceeded"
          : state.stage === "denied"
            ? "semantic/unsupported-effect"
            : classifyDiagnostics(state.diagnostics, "semantic/internal-error");
      return {
        outcome: {
          kind: "unavailable",
          code,
          reason: firstDiagnosticMessage(
            state.diagnostics,
            `Case failed at stage "${state.stage}"`,
          ),
          diagnostics: state.diagnostics,
        },
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Runner factory
// ---------------------------------------------------------------------------

/**
 * Create a checked pure `SemanticRunner` backed by `TsLanguageHost`.
 *
 * Callers can either pass an external `resolveGraph` function (e.g. bound to a
 * session-local revision registry in Wave 2) or register `CapturedGraph`s via
 * `runner.registerGraph(handle, graph)` for standalone / Wave 1 use.
 */
export function createSemanticRunner(
  host: TsLanguageHost,
  resolveGraph?: CapturedGraphResolver,
): SemanticRunnerWithRegistry {
  const registeredGraphs = new Map<string, CapturedGraph>();

  function lookupGraph(
    handle: SemanticRevisionHandle,
  ):
    | { readonly ok: true; readonly graph: CapturedGraph }
    | { readonly ok: false; readonly failure: SemanticRunnerValidationResult } {
    const graph = resolveGraph?.(handle) ?? registeredGraphs.get(handle.id);
    if (!graph) {
      return {
        ok: false,
        failure: {
          ok: false,
          code: "semantic/unknown-revision",
          message: `Unknown revision handle "${handle.id}"`,
          diagnostics: [],
        },
      };
    }
    if (
      graph.graphDigest !== handle.graphDigest ||
      graph.profileDigest !== handle.profileDigest
    ) {
      return {
        ok: false,
        failure: {
          ok: false,
          code: "semantic/stale-revision",
          message: `Revision handle "${handle.id}" digests do not match the captured graph`,
          diagnostics: [],
        },
      };
    }
    return { ok: true, graph };
  }

  async function validateGraph(
    request: SemanticGraphValidationRequest,
  ): Promise<SemanticRunnerValidationResult> {
    const boundsFailure = checkGraphBounds(
      request.graph,
      request.cases,
      request.limits,
    );
    if (boundsFailure) return boundsFailure;

    const serialized = serializeCases(request.cases);
    if (!serialized.ok) return serialized.failure;

    const placementCheck = computeWrapperPlacement(request.graph, request.observation);
    if ("error" in placementCheck) return placementCheck.error;

    const { sessionId, loadDiagnostics } = await openAndLoadGraph(
      host,
      request.graph,
      request.limits,
    );
    try {
      const validation = await validateLoadedSession(
        host,
        sessionId,
        loadDiagnostics,
        request.graph,
        request.observation,
        serialized.calls,
        request.limits,
      );
      if (!validation.ok) return validation.failure;
      return { ok: true, diagnostics: [] };
    } finally {
      await host.closeSession({ sessionId });
    }
  }

  async function evaluateGraph(
    request: SemanticGraphEvaluateRequest,
  ): Promise<SemanticRunnerEvaluateResult> {
    const unavailableAll = (
      code: SemanticErrorCode,
      reason: string,
      diagnostics: readonly Diagnostic[] = [],
    ): SemanticRunnerEvaluateResult => ({
      runnerVersion: SEMANTIC_RUNNER_VERSION,
      results: request.cases.map((c) => ({
        caseId: c.id,
        outcome: { kind: "unavailable", code, reason, diagnostics },
      })),
    });

    const boundsFailure = checkGraphBounds(
      request.graph,
      request.cases,
      request.limits,
    );
    if (boundsFailure) {
      return unavailableAll(
        boundsFailure.code ?? "semantic/invalid-request",
        boundsFailure.message ?? "Graph or limits validation failed",
        boundsFailure.diagnostics,
      );
    }

    const serialized = serializeCases(request.cases);
    if (!serialized.ok) {
      return unavailableAll(
        serialized.failure.code ?? "semantic/invalid-value",
        serialized.failure.message ?? "Invalid case input value",
        serialized.failure.diagnostics,
      );
    }

    if (request.signal?.aborted) {
      return unavailableAll("semantic/internal-error", "Evaluation cancelled before start");
    }

    const { sessionId, loadDiagnostics } = await openAndLoadGraph(
      host,
      request.graph,
      request.limits,
    );

    try {
      // Validate graph, target export, pure subset, and case argument types
      // before running any case. This also initializes and caches pure imported
      // module definitions once for the revision in `ModuleRuntime.instances`.
      const validation = await validateLoadedSession(
        host,
        sessionId,
        loadDiagnostics,
        request.graph,
        request.observation,
        serialized.calls,
        request.limits,
      );
      if (!validation.ok) {
        return unavailableAll(
          validation.failure.code ?? "semantic/incompatible-types",
          validation.failure.message ?? "Validation failed",
          validation.failure.diagnostics,
        );
      }

      const runLimits = checkedRunLimitsFrom(request.limits);
      const results: SemanticRunnerCaseResult[] = [];

      for (let i = 0; i < serialized.calls.length; i++) {
        const call = serialized.calls[i]!;
        if (request.signal?.aborted) {
          results.push({
            caseId: call.caseId,
            outcome: {
              kind: "unavailable",
              code: "semantic/internal-error",
              reason: "Evaluation cancelled",
              diagnostics: [],
            },
          });
          continue;
        }

        const wrapperId = uniqueWrapperSourceId(validation.placement, `case_${i}`);
        const wrapperSource = buildCaseWrapperSource(
          validation.placement.importSpecifier,
          request.observation.exportName,
          call.argSources,
          validation.isCallable,
        );

        try {
          const state = await host.checkedRun({
            sessionId,
            sourceId: wrapperId,
            source: wrapperSource,
            grants: [],
            limits: runLimits,
            retainValues: "none",
          });
          const mapped = outcomeFromCheckedRunState(state);
          results.push({
            caseId: call.caseId,
            outcome: mapped.outcome,
            ...(mapped.steps !== undefined ? { steps: mapped.steps } : {}),
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          results.push({
            caseId: call.caseId,
            outcome: {
              kind: "unavailable",
              code: "semantic/internal-error",
              reason: `Unexpected evaluation error: ${message}`,
              diagnostics: [],
            },
          });
        }
      }

      return {
        runnerVersion: SEMANTIC_RUNNER_VERSION,
        results,
      };
    } finally {
      await host.closeSession({ sessionId });
    }
  }

  return {
    runnerVersion: SEMANTIC_RUNNER_VERSION,

    registerGraph(handle: SemanticRevisionHandle, graph: CapturedGraph): void {
      registeredGraphs.set(handle.id, graph);
    },

    unregisterGraph(handleId: string): boolean {
      return registeredGraphs.delete(handleId);
    },

    validateGraph,

    evaluateGraph,

    async validatePair(request): Promise<SemanticRunnerValidationResult> {
      const leftLookup = lookupGraph(request.left);
      if (!leftLookup.ok) return leftLookup.failure;

      const rightLookup = lookupGraph(request.right);
      if (!rightLookup.ok) return rightLookup.failure;

      const leftVal = await validateGraph({
        graph: leftLookup.graph,
        observation: request.observation,
        cases: request.cases,
        limits: request.limits,
      });
      if (!leftVal.ok) return leftVal;

      const rightVal = await validateGraph({
        graph: rightLookup.graph,
        observation: request.observation,
        cases: request.cases,
        limits: request.limits,
      });
      if (!rightVal.ok) return rightVal;

      return { ok: true, diagnostics: [] };
    },

    async evaluateCases(
      request: SemanticRunnerEvaluateRequest,
    ): Promise<SemanticRunnerEvaluateResult> {
      const lookup = lookupGraph(request.revision);
      if (!lookup.ok) {
        return {
          runnerVersion: SEMANTIC_RUNNER_VERSION,
          results: request.cases.map((c) => ({
            caseId: c.id,
            outcome: {
              kind: "unavailable",
              code: lookup.failure.code ?? "semantic/unknown-revision",
              reason: lookup.failure.message ?? "Unknown revision",
              diagnostics: lookup.failure.diagnostics,
            },
          })),
        };
      }
      return evaluateGraph({
        graph: lookup.graph,
        observation: request.observation,
        cases: request.cases,
        limits: request.limits,
      });
    },
  };
}
