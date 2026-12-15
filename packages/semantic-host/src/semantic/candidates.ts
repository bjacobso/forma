/**
 * Atomic in-memory candidate creation (`try` operation) over pinned revisions
 * (RFC 0031, Wave 2 Card 2A).
 *
 * Key properties:
 * - Applies multi-file edits atomically in memory over a pinned base revision.
 * - Rejects stale `expectedSourceDigest` edits with `semantic/stale-revision`.
 * - Preserves the pinned base revision and sibling drafts completely untouched.
 * - Validates every candidate graph via `createSemanticRunner` before pinning;
 *   invalid drafts return structured diagnostics and are NEVER pinned (so they
 *   cannot be executed and cannot evict or poison valid revisions).
 * - Supports cancellation via `AbortSignal` and re-verifies the base revision
 *   before committing to the session store so a concurrent `clearSession` or
 *   `discard` cannot leave an orphan candidate behind.
 *
 * Browser-safe: contains ZERO `node:*` imports.
 */
import type { Diagnostic } from "@forma-language/core/diagnostic";
import { normalizeModuleId } from "@forma-language/core/modules";
import type { TsLanguageHost } from "@forma-language/host/ts-host";
import type { LoadSourceBundleRequest } from "@forma-language/host/types";
import {
  validateSemanticLimits,
  type CapturedGraph,
  type CapturedImportEdge,
  type SemanticCase,
  type SemanticErrorCode,
  type SemanticLimits,
  type SemanticObservation,
  type SemanticRevisionHandle,
  type SemanticValidationIssue,
} from "@forma-language/semantic";
import {
  SemanticRevisionError,
  SemanticRevisionStore,
  buildImmutableCapturedGraph,
  type PinGraphInput,
  type PinModuleInput,
  type PinnedRevisionRecord,
} from "./revisions.js";
import { createSemanticRunner } from "./runner.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface CandidateModuleEdit {
  readonly moduleId: string;
  readonly source: string;
  /**
   * Optional optimistic-concurrency check against the base module's
   * `sourceDigest` (`sha256:<hex>`). Mismatches fail closed with
   * `semantic/stale-revision`.
   */
  readonly expectedSourceDigest?: string | undefined;
  /**
   * Optional updated import edges for this module. When omitted on an existing
   * module, the base module's captured import edges are preserved.
   */
  readonly imports?: readonly CapturedImportEdge[] | undefined;
}

export interface CreateCandidateRequest {
  /** Pinned base revision ID or handle within `sessionId`. */
  readonly baseRevisionId: string | SemanticRevisionHandle;
  /** Non-empty list of atomic multi-file in-memory edits. */
  readonly edits: readonly CandidateModuleEdit[];
  /** Optional human-readable label for the derived candidate revision. */
  readonly label?: string | undefined;
  /**
   * Optional observation to validate explicitly with `createSemanticRunner`.
   * When omitted, the entire candidate graph is still parsed, linked,
   * typechecked, checked for forbidden effects/services, and validated through
   * `createSemanticRunner` against a pure entry export when present.
   */
  readonly observation?: SemanticObservation | undefined;
  /** Optional typed cases to typecheck against `observation`. */
  readonly cases?: readonly SemanticCase[] | undefined;
  /** Optional per-request limits (clamped against the store's configured bounds). */
  readonly limits?: Partial<SemanticLimits> | undefined;
  /** Optional cancellation signal; aborted requests never pin a candidate. */
  readonly signal?: AbortSignal | undefined;
}

export interface CreateCandidateOptions {
  readonly host?: TsLanguageHost | undefined;
}

export type CreateCandidateResult =
  | {
      readonly ok: true;
      readonly revision: PinnedRevisionRecord;
      readonly handle: SemanticRevisionHandle;
      readonly graph: CapturedGraph;
      readonly baseRevisionId: string;
      readonly editedModuleIds: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code: SemanticErrorCode;
      readonly message: string;
      readonly diagnostics: readonly Diagnostic[];
      readonly issues: readonly SemanticValidationIssue[];
    };

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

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
  if (
    diagnostics.some(
      (d) => d.phase === "typecheck" || d.code.startsWith("type/"),
    )
  ) {
    return "semantic/incompatible-types";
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

function cancelledResult(): CreateCandidateResult {
  return {
    ok: false,
    code: "semantic/internal-error",
    message: "Candidate creation cancelled",
    diagnostics: [],
    issues: [],
  };
}

function resolveEffectiveLimits(
  storeLimits: SemanticLimits,
  requested?: Partial<SemanticLimits>,
):
  | { readonly ok: true; readonly value: SemanticLimits }
  | { readonly ok: false; readonly failure: CreateCandidateResult } {
  if (requested === undefined) {
    return { ok: true, value: storeLimits };
  }
  const validated = validateSemanticLimits(requested, "limits");
  if (!validated.ok) {
    const first = validated.issues[0]!;
    return {
      ok: false,
      failure: {
        ok: false,
        code: first.code,
        message: `${first.path}: ${first.message}`,
        diagnostics: [],
        issues: validated.issues,
      },
    };
  }
  // Never let a per-request limit exceed the store's structural caps.
  return {
    ok: true,
    value: {
      ...validated.value,
      maxRevisionsPerSession: Math.min(
        validated.value.maxRevisionsPerSession,
        storeLimits.maxRevisionsPerSession,
      ),
      maxModulesPerGraph: Math.min(
        validated.value.maxModulesPerGraph,
        storeLimits.maxModulesPerGraph,
      ),
      maxModuleBytes: Math.min(
        validated.value.maxModuleBytes,
        storeLimits.maxModuleBytes,
      ),
    },
  };
}

async function validateCandidateWithoutObservation(
  host: TsLanguageHost,
  graph: CapturedGraph,
  editedModuleIds: readonly string[],
  limits: SemanticLimits,
): Promise<
  | { readonly ok: true; readonly discoveredObservation?: SemanticObservation | undefined }
  | { readonly ok: false; readonly failure: CreateCandidateResult }
> {
  const { sessionId } = await host.openSession({
    defaultStepLimit: limits.steps,
  });
  try {
    await host.configureSession({
      sessionId,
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
    if (loaded.diagnostics.some(isErrorDiagnostic)) {
      return {
        ok: false,
        failure: {
          ok: false,
          code: classifyDiagnostics(loaded.diagnostics, "semantic/invalid-request"),
          message: firstDiagnosticMessage(
            loaded.diagnostics,
            "Failed to parse candidate module graph",
          ),
          diagnostics: loaded.diagnostics,
          issues: [],
        },
      };
    }

    // Check the entry module graph and any edited modules that might not be
    // reachable from the entry module.
    const rootsToCheck: string[] = [normalizeModuleId(graph.entryModuleId)];
    const seenRoots = new Set<string>(rootsToCheck);
    for (const editedId of editedModuleIds) {
      if (!seenRoots.has(editedId)) {
        seenRoots.add(editedId);
        rootsToCheck.push(editedId);
      }
    }

    let discoveredObservation: SemanticObservation | undefined;
    for (const rootId of rootsToCheck) {
      const graphResult = await host.moduleGraph({
        sessionId,
        sourceId: rootId,
      });
      if (graphResult.diagnostics.some(isErrorDiagnostic)) {
        return {
          ok: false,
          failure: {
            ok: false,
            code: classifyDiagnostics(
              graphResult.diagnostics,
              "semantic/incompatible-types",
            ),
            message: firstDiagnosticMessage(
              graphResult.diagnostics,
              `Candidate module graph validation failed for "${rootId}"`,
            ),
            diagnostics: graphResult.diagnostics,
            issues: [],
          },
        };
      }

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
              issues: [],
            },
          };
        }
        const effectExport = iface.exports.find(
          (b) => b.kind === "value" && schemeMentionsEffect(b.scheme?.type),
        );
        if (effectExport) {
          return {
            ok: false,
            failure: {
              ok: false,
              code: "semantic/unsupported-effect",
              message: `Export "${effectExport.name}" in module "${iface.moduleId}" has an Effect type, which is not permitted in pure semantic comparison`,
              diagnostics: [],
              issues: [],
            },
          };
        }
      }

      if (
        discoveredObservation === undefined &&
        rootId === normalizeModuleId(graph.entryModuleId)
      ) {
        const entryIface = graphResult.interfaces.find(
          (iface) =>
            normalizeModuleId(iface.moduleId) ===
            normalizeModuleId(graphResult.entry),
        );
        const firstValueExport = entryIface?.exports.find(
          (b) => b.kind === "value",
        );
        if (firstValueExport) {
          discoveredObservation = {
            moduleId: graph.entryModuleId,
            exportName: firstValueExport.name,
          };
        }
      }
    }

    return { ok: true, discoveredObservation };
  } finally {
    await host.closeSession({ sessionId });
  }
}

// ---------------------------------------------------------------------------
// Public `try` operation
// ---------------------------------------------------------------------------

/**
 * Derive an immutable, validated candidate revision from a pinned base revision
 * in `store` by applying multi-file in-memory edits atomically.
 *
 * - Rejects stale `expectedSourceDigest` with `semantic/stale-revision`.
 * - Rejects unknown/evicted/foreign base revisions with `semantic/unknown-revision`.
 * - Validates the candidate graph with `createSemanticRunner`; invalid drafts
 *   return structured diagnostics and are NEVER pinned into `store`.
 * - Leaves the base revision and all sibling drafts completely untouched.
 */
export async function createCandidate(
  store: SemanticRevisionStore,
  sessionId: string,
  request: CreateCandidateRequest,
  options: { readonly host: TsLanguageHost },
): Promise<CreateCandidateResult> {
  if (request?.signal?.aborted) {
    return cancelledResult();
  }

  if (!request || typeof request !== "object") {
    return {
      ok: false,
      code: "semantic/invalid-request",
      message: "Expected candidate request object",
      diagnostics: [],
      issues: [
        {
          code: "semantic/invalid-request",
          path: "request",
          message: "Expected candidate request object",
        },
      ],
    };
  }

  const limitsRes = resolveEffectiveLimits(store.limits, request.limits);
  if (!limitsRes.ok) {
    return limitsRes.failure;
  }
  const effectiveLimits = limitsRes.value;

  // Resolve the pinned base revision strictly within `sessionId`.
  let base: PinnedRevisionRecord;
  try {
    base = store.get(sessionId, request.baseRevisionId);
  } catch (error) {
    if (error instanceof SemanticRevisionError) {
      return {
        ok: false,
        code: error.code,
        message: error.message,
        diagnostics: error.diagnostics,
        issues: error.issues,
      };
    }
    throw error;
  }

  // Validate the edit batch atomically before constructing any candidate graph.
  if (!Array.isArray(request.edits) || request.edits.length === 0) {
    return {
      ok: false,
      code: "semantic/invalid-request",
      message: "Candidate request must include at least one module edit",
      diagnostics: [],
      issues: [
        {
          code: "semantic/invalid-request",
          path: "edits",
          message: "Expected non-empty edits array",
        },
      ],
    };
  }

  const baseModulesById = new Map(
    base.graph.modules.map((m) => [normalizeModuleId(m.moduleId), m]),
  );
  const editsById = new Map<string, CandidateModuleEdit>();
  const editedModuleIds: string[] = [];

  for (let i = 0; i < request.edits.length; i++) {
    const edit = request.edits[i];
    if (
      !edit ||
      typeof edit !== "object" ||
      typeof edit.moduleId !== "string" ||
      edit.moduleId.trim().length === 0 ||
      typeof edit.source !== "string"
    ) {
      return {
        ok: false,
        code: "semantic/invalid-request",
        message: `Invalid edit entry at index ${i}`,
        diagnostics: [],
        issues: [
          {
            code: "semantic/invalid-request",
            path: `edits[${i}]`,
            message: "Expected edit with non-empty string moduleId and string source",
          },
        ],
      };
    }

    const normalizedId = normalizeModuleId(edit.moduleId);
    if (editsById.has(normalizedId)) {
      return {
        ok: false,
        code: "semantic/invalid-request",
        message: `Duplicate edit for module "${normalizedId}" in atomic candidate request`,
        diagnostics: [],
        issues: [
          {
            code: "semantic/invalid-request",
            path: `edits[${i}].moduleId`,
            message: `Duplicate edit for module "${normalizedId}"`,
          },
        ],
      };
    }

    const existing = baseModulesById.get(normalizedId);
    if (edit.expectedSourceDigest !== undefined) {
      if (!existing) {
        return {
          ok: false,
          code: "semantic/stale-revision",
          message: `Module "${normalizedId}" does not exist in base revision "${base.handle.id}" (expectedSourceDigest mismatch)`,
          diagnostics: [],
          issues: [
            {
              code: "semantic/stale-revision",
              path: `edits[${i}].expectedSourceDigest`,
              message: `Module "${normalizedId}" not found in base revision`,
            },
          ],
        };
      }
      if (existing.sourceDigest !== edit.expectedSourceDigest) {
        return {
          ok: false,
          code: "semantic/stale-revision",
          message: `Stale source digest for module "${normalizedId}": expected "${edit.expectedSourceDigest}", actual "${existing.sourceDigest}"`,
          diagnostics: [],
          issues: [
            {
              code: "semantic/stale-revision",
              path: `edits[${i}].expectedSourceDigest`,
              message: `Expected "${edit.expectedSourceDigest}" but base has "${existing.sourceDigest}"`,
            },
          ],
        };
      }
    }

    editsById.set(normalizedId, edit);
    editedModuleIds.push(normalizedId);
  }

  // Construct the candidate module list atomically without mutating base.
  const candidateModules: PinModuleInput[] = [];
  for (const baseMod of base.graph.modules) {
    const normalizedId = normalizeModuleId(baseMod.moduleId);
    const edit = editsById.get(normalizedId);
    if (edit) {
      candidateModules.push({
        moduleId: normalizedId,
        source: edit.source,
        imports: edit.imports ?? baseMod.imports,
      });
    } else {
      candidateModules.push({
        moduleId: normalizedId,
        source: baseMod.source,
        imports: baseMod.imports,
      });
    }
  }
  for (const [normalizedId, edit] of editsById.entries()) {
    if (!baseModulesById.has(normalizedId)) {
      candidateModules.push({
        moduleId: normalizedId,
        source: edit.source,
        imports: edit.imports ?? [],
      });
    }
  }

  const candidateInput: PinGraphInput = {
    entryModuleId: base.graph.entryModuleId,
    modules: candidateModules,
    preludes: base.graph.preludes.map((p) => ({ id: p.id, source: p.source })),
    ...(base.graph.packages !== undefined ? { packages: base.graph.packages } : {}),
    ...(base.graph.projects !== undefined ? { projects: base.graph.projects } : {}),
    ...(base.graph.typePolicy !== undefined
      ? { typePolicy: base.graph.typePolicy }
      : {}),
    languageProfile: base.graph.languageProfile,
    engineVersion: base.graph.engineVersion,
    toolchainDigest: base.graph.toolchainDigest,
  };

  let candidateGraph: CapturedGraph;
  try {
    candidateGraph = buildImmutableCapturedGraph(candidateInput, effectiveLimits);
  } catch (error) {
    if (error instanceof SemanticRevisionError) {
      return {
        ok: false,
        code: error.code,
        message: error.message,
        diagnostics: error.diagnostics,
        issues: error.issues,
      };
    }
    throw error;
  }

  if (request.signal?.aborted) {
    return cancelledResult();
  }

  // Validate the candidate graph with `createSemanticRunner` BEFORE pinning.
  const { host } = options;
  const runner = createSemanticRunner(host);

  let targetObservation = request.observation;
  if (targetObservation === undefined) {
    const precheck = await validateCandidateWithoutObservation(
      host,
      candidateGraph,
      editedModuleIds,
      effectiveLimits,
    );
    if (!precheck.ok) {
      return precheck.failure;
    }
    targetObservation = precheck.discoveredObservation;
  }

  if (request.signal?.aborted) {
    return cancelledResult();
  }

  if (targetObservation !== undefined) {
    const validation = await runner.validateGraph({
      graph: candidateGraph,
      observation: targetObservation,
      cases: request.cases ?? [],
      limits: effectiveLimits,
    });
    if (!validation.ok) {
      return {
        ok: false,
        code: validation.code ?? "semantic/incompatible-types",
        message: validation.message ?? "Candidate graph validation failed",
        diagnostics: validation.diagnostics,
        issues: [],
      };
    }
  }

  if (request.signal?.aborted) {
    return cancelledResult();
  }

  // Re-verify the base revision is still live in `sessionId` (e.g. session was
  // not cleared or base discarded while async validation was running).
  try {
    store.get(sessionId, base.handle);
  } catch (error) {
    if (error instanceof SemanticRevisionError) {
      return {
        ok: false,
        code: error.code,
        message: error.message,
        diagnostics: error.diagnostics,
        issues: error.issues,
      };
    }
    throw error;
  }

  const revision = store.pinCapturedGraph(sessionId, candidateGraph, {
    ...(request.label !== undefined ? { label: request.label } : {}),
    parentRevisionId: base.handle.id,
  });

  return {
    ok: true,
    revision,
    handle: revision.handle,
    graph: revision.graph,
    baseRevisionId: base.handle.id,
    editedModuleIds: Object.freeze(editedModuleIds),
  };
}
