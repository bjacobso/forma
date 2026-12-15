import { TsLanguageHost } from "@forma-language/host/ts-host";
import type { ResetSessionRequest, CloseSessionRequest } from "@forma-language/host/types";
import * as Modules from "@forma-language/core/modules";
import * as Editor from "@forma-language/core/editor";
import { decodeSemanticRevisionHandle, semanticReviewValidationDiagnostics } from "./abi-projections.js";
import { semanticCapabilitiesFor } from "./host-contract.js";
import { SessionEvidence } from "./semantic/evidence.js";
import { compareRevisions, SemanticCompareError } from "@forma-language/semantic";
import { createCandidate, type CandidateModuleEdit } from "./semantic/candidates.js";
import { validateSemanticLimits } from "@forma-language/semantic";
import { distinguishRevisions } from "@forma-language/semantic";
import { inspectCapturedGraph, SemanticInspectError } from "./semantic/inspect.js";
import {
  buildReviewProposal,
  distinguishingWitnessFromRow,
  SemanticReviewError,
  validateReviewProposal,
  type ProposedImplementationEditInput,
} from "./semantic/review.js";
import {
  buildImmutableCapturedGraph,
  SemanticRevisionError,
  SemanticRevisionStore,
  type PinGraphInput,
  type PinModuleInput,
} from "./semantic/revisions.js";
import { createSemanticRunner } from "./semantic/runner.js";
import type {
  SemanticCompareOpRequest,
  SemanticCompareOpResult,
  SemanticDiscardRequest,
  SemanticDiscardResult,
  SemanticDistinguishOpRequest,
  SemanticDistinguishOpResult,
  SemanticInspectDefinition,
  SemanticInspectRequest,
  SemanticInspectResult,
  SemanticPinRequest,
  SemanticPinResult,
  SemanticProposeOpRequest,
  SemanticProposeOpResult,
  SemanticTryRequest,
  SemanticTryResult,
} from "./types.js";

function unknownSemanticSession(sessionId: string) {
  return {
    ok: false, code: "semantic/invalid-request",
    message: `Unknown language session: ${sessionId}`,
    diagnostics: [],
  } as const;
}

function semanticFailure(error: unknown) {
  if (error instanceof SemanticRevisionError || error instanceof SemanticInspectError ||
      error instanceof SemanticCompareError) {
    return { ok: false, code: error.code, message: error.message, diagnostics: error.diagnostics } as const;
  }
  throw error;
}

export class SemanticHost extends TsLanguageHost {
  readonly #semanticRevisions = new SemanticRevisionStore();
  readonly #evidence = new Map<string, SessionEvidence>();

  /** Read a digest-checked standalone module without exposing the revision store. */
  standaloneRevision(sessionId: string, revision: import("@forma-language/semantic").SemanticRevisionHandle) {
    const decoded = decodeSemanticRevisionHandle(revision);
    if (!decoded.ok) throw new TypeError("Expected a complete semantic revision handle");
    const { graph, handle } = this.#semanticRevisions.get(sessionId, decoded.value);
    const entry = graph.modules[0];
    if (!entry || graph.modules.length !== 1 || entry.moduleId !== graph.entryModuleId ||
        entry.imports.length || graph.preludes.length || graph.projects?.length || graph.packages || graph.typePolicy) {
      throw new Error("Verification requires a standalone module without imports, preludes or custom execution settings");
    }
    return { revision: { ...handle }, source: entry.source, sourceId: entry.moduleId };
  }

  override async version() {
    const version = await super.version();
    return { ...version, capabilities: [...version.capabilities, ...semanticCapabilitiesFor(this)] };
  }

  override resetSession(request: ResetSessionRequest) {
    this.#semanticRevisions.clearSession(request.sessionId);
    this.#evidence.delete(request.sessionId);
    return super.resetSession(request);
  }

  override closeSession(request: CloseSessionRequest) {
    this.#semanticRevisions.clearSession(request.sessionId);
    this.#evidence.delete(request.sessionId);
    return super.closeSession(request);
  }

  async semanticPin(request: SemanticPinRequest): Promise<SemanticPinResult> {
    const session = this.sessionInputs(request.sessionId);
    if (!session) return unknownSemanticSession(request.sessionId);

    let effectiveLimits = this.#semanticRevisions.limits;
    if (request.limits !== undefined) {
      const limitsRes = validateSemanticLimits(request.limits, "limits");
      if (!limitsRes.ok) {
        const first = limitsRes.issues[0]!;
        return {
          ok: false,
          code: first.code,
          message: `${first.path}: ${first.message}`,
          diagnostics: [],
        };
      }
      effectiveLimits = {
        ...limitsRes.value,
        maxRevisionsPerSession: Math.min(
          limitsRes.value.maxRevisionsPerSession,
          this.#semanticRevisions.limits.maxRevisionsPerSession,
        ),
        maxModulesPerGraph: Math.min(
          limitsRes.value.maxModulesPerGraph,
          this.#semanticRevisions.limits.maxModulesPerGraph,
        ),
        maxModuleBytes: Math.min(
          limitsRes.value.maxModuleBytes,
          this.#semanticRevisions.limits.maxModuleBytes,
        ),
      };
    }

    const modulesById = new Map<string, PinModuleInput>();
    if (request.modules !== undefined) {
      for (const doc of request.modules) {
        const id = Modules.normalizeModuleId(doc.sourceId);
        modulesById.set(id, { moduleId: id, source: doc.source });
      }
    } else {
      for (const src of session.language.orderedSources("source")) {
        const id = Modules.normalizeModuleId(src.id);
        modulesById.set(id, { moduleId: id, source: src.text });
      }
    }

    const preludes =
      request.preludes !== undefined
        ? request.preludes.map((p) => ({ id: p.sourceId, source: p.source }))
        : session.language.orderedSources("prelude").map((p) => ({ id: p.id, source: p.text }));

    const rawPackages =
      request.packages !== undefined
        ? request.packages
        : session.language.packages;
    const packages =
      rawPackages &&
      (rawPackages.packages.length > 0 || (rawPackages.dependencies?.length ?? 0) > 0)
        ? rawPackages
        : undefined;
    const projects =
      session.language.projects.length > 0
        ? session.language.projects.map((p) => ({
            id: p.id,
            base: p.base,
            ...(p.prelude !== undefined ? { prelude: p.prelude } : {}),
            ...(p.modules !== undefined ? { modules: p.modules } : {}),
          }))
        : undefined;

    const graphInput: PinGraphInput = {
      entryModuleId: request.entryModuleId,
      modules: [...modulesById.values()],
      preludes,
      ...(packages !== undefined ? { packages } : {}),
      ...(projects !== undefined ? { projects } : {}),
      ...(session.typePolicy !== undefined ? { typePolicy: session.typePolicy } : {}),
      ...(request.label !== undefined ? { label: request.label } : {}),
    };

    try {
      const graph = buildImmutableCapturedGraph(graphInput, effectiveLimits);
      const record = this.#semanticRevisions.pinCapturedGraph(request.sessionId, graph, {
        ...(request.label !== undefined ? { label: request.label } : {}),
      });
      return {
        ok: true,
        revision: record.handle,
        entryModuleId: record.graph.entryModuleId,
        moduleIds: record.graph.modules.map((m) => m.moduleId),
        preludeIds: record.graph.preludes.map((p) => p.id),
        diagnostics: [],
      };
    } catch (error) {
      return semanticFailure(error);
    }
  }

  async semanticInspect(request: SemanticInspectRequest): Promise<SemanticInspectResult> {
    const session = this.sessionInputs(request.sessionId);
    if (!session) return unknownSemanticSession(request.sessionId);

    try {
      const record = this.#semanticRevisions.get(request.sessionId, request.revision);
      const report = await inspectCapturedGraph(record.graph, record.handle, {
        host: this,
        ...(request.target !== undefined ? { symbol: request.target } : {}),
        ...(request.moduleId !== undefined ? { moduleId: request.moduleId } : {}),
        ...(request.maxBytes !== undefined ? { maxBytes: request.maxBytes } : {}),
      });

      const definitions: SemanticInspectDefinition[] = report.definitions.map((def) => ({
        name: def.name,
        qualifiedName: def.qualifiedName,
        moduleId: def.moduleId,
        kind: def.kind,
        ...(def.typeSignature !== undefined ? { signature: def.typeSignature } : {}),
        directDependents: def.directDependents,
        ...(def.span !== undefined &&
        def.span.startOffset !== undefined &&
        def.span.endOffset !== undefined
          ? {
              span: {
                sourceId: def.span.sourceId,
                startOffset: def.span.startOffset,
                endOffset: def.span.endOffset,
                startLine: def.span.startLine,
                startColumn: def.span.startColumn,
                endLine: def.span.endLine,
                endColumn: def.span.endColumn,
              },
            }
          : {}),
        evidence:
          def.evidence.status === "available"
            ? {
                status: "available",
                kinds: def.evidence.kinds,
                summary: `${def.evidence.count} record(s)`,
              }
            : {
                status: "unavailable",
                summary: def.evidence.reason,
              },
      }));

      return {
        ok: true,
        revision: report.revision,
        definitions,
        ...(report.ambiguousMatches !== undefined ? { ambiguous: report.ambiguousMatches } : {}),
        truncated: report.truncated,
        diagnostics: report.diagnostics,
      };
    } catch (error) {
      return semanticFailure(error);
    }
  }

  async semanticTry(request: SemanticTryRequest): Promise<SemanticTryResult> {
    const session = this.sessionInputs(request.sessionId);
    if (!session) return unknownSemanticSession(request.sessionId);

    let baseRecord;
    try {
      baseRecord = this.#semanticRevisions.get(request.sessionId, request.base);
    } catch (error) {
      return semanticFailure(error);
    }

    const baseModulesById = new Map(
      baseRecord.graph.modules.map((m) => [Modules.normalizeModuleId(m.moduleId), m]),
    );
    const candidateEdits: CandidateModuleEdit[] = [];

    for (const edit of request.edits) {
      if (edit.kind === "replace-source") {
        candidateEdits.push({
          moduleId: edit.moduleId,
          source: edit.source,
          ...(edit.expectedSourceDigest !== undefined
            ? { expectedSourceDigest: edit.expectedSourceDigest }
            : {}),
        });
      } else {
        const normalizedId = Modules.normalizeModuleId(edit.moduleId);
        const baseMod = baseModulesById.get(normalizedId);
        if (!baseMod) {
          return {
            ok: false,
            code:
              edit.expectedSourceDigest !== undefined
                ? "semantic/stale-revision"
                : "semantic/invalid-request",
            message: `Cannot apply edit-script to missing module "${normalizedId}" in base revision "${baseRecord.handle.id}"`,
            diagnostics: [],
          };
        }
        if (
          edit.expectedSourceDigest !== undefined &&
          baseMod.sourceDigest !== edit.expectedSourceDigest
        ) {
          return {
            ok: false,
            code: "semantic/stale-revision",
            message: `Stale source digest for module "${normalizedId}": expected "${edit.expectedSourceDigest}", actual "${baseMod.sourceDigest}"`,
            diagnostics: [],
          };
        }
        const applied = Editor.applyEditScript({
          sourceId: baseMod.moduleId,
          source: baseMod.source,
          script: edit.script,
          ...(edit.identity !== undefined ? { identity: edit.identity } : {}),
          documents: baseRecord.graph.modules.map((m) => ({
            sourceId: m.moduleId,
            source: m.source,
          })),
        });
        if (!applied.ok) {
          return {
            ok: false,
            code: "semantic/invalid-request",
            message:
              applied.errors[0]?.message ??
              `Edit script failed for module "${normalizedId}"`,
            diagnostics: applied.errors.map((err) => ({
              code: err.code,
              severity: "error" as const,
              phase: "parse" as const,
              message: err.message,
            })),
          };
        }
        candidateEdits.push({
          moduleId: baseMod.moduleId,
          source: applied.source,
          ...(edit.expectedSourceDigest !== undefined
            ? { expectedSourceDigest: edit.expectedSourceDigest }
            : {}),
        });
      }
    }

    const created = await createCandidate(
      this.#semanticRevisions,
      request.sessionId,
      {
        baseRevisionId: request.base,
        edits: candidateEdits,
        ...(request.label !== undefined ? { label: request.label } : {}),
        ...(request.limits !== undefined ? { limits: request.limits } : {}),
      },
      { host: this },
    );

    if (!created.ok) {
      return {
        ok: false,
        code: created.code,
        message: created.message,
        diagnostics: created.diagnostics,
      };
    }

    return {
      ok: true,
      revision: created.handle,
      base: baseRecord.handle,
      modifiedModuleIds: created.editedModuleIds,
      diagnostics: [],
    };
  }

  async semanticCompare(request: SemanticCompareOpRequest): Promise<SemanticCompareOpResult> {
    const session = this.sessionInputs(request.sessionId);
    if (!session) return unknownSemanticSession(request.sessionId);

    const runner = createSemanticRunner(
      this,
      this.#semanticRevisions.createResolver(request.sessionId),
    );
    try {
      // Snapshot before the first await so SDK callers cannot change inputs mid-run.
      const input = structuredClone(request);
      const evidence = this.#evidence.get(request.sessionId) ?? new SessionEvidence();
      this.#evidence.set(request.sessionId, evidence);
      const report = await compareRevisions(input, runner);
      evidence.remember(report, input.cases);
      return {
        ok: true,
        report,
        diagnostics: [],
      };
    } catch (error) {
      return semanticFailure(error);
    }
  }

  async semanticDiscard(request: SemanticDiscardRequest): Promise<SemanticDiscardResult> {
    const session = this.sessionInputs(request.sessionId);
    if (!session) return unknownSemanticSession(request.sessionId);

    try {
      const discarded = this.#semanticRevisions.discard(request.sessionId, request.revision);
      return {
        ok: true,
        revisionId: request.revision.id,
        discarded,
        diagnostics: [],
      };
    } catch (error) {
      return semanticFailure(error);
    }
  }

  async semanticDistinguish(
    request: SemanticDistinguishOpRequest,
  ): Promise<SemanticDistinguishOpResult> {
    const session = this.sessionInputs(request.sessionId);
    if (!session) return unknownSemanticSession(request.sessionId);

    try {
      const leftRecord = this.#semanticRevisions.get(request.sessionId, request.left);
      const rightRecord = this.#semanticRevisions.get(request.sessionId, request.right);
      const runner = createSemanticRunner(
        this,
        this.#semanticRevisions.createResolver(request.sessionId),
      );
      const report = await distinguishRevisions(
        {
          left: leftRecord.handle,
          right: rightRecord.handle,
          leftGraph: leftRecord.graph,
          rightGraph: rightRecord.graph,
          observation: request.observation,
          argDomains: request.argDomains,
          ...(request.seedCases !== undefined ? { suppliedCases: request.seedCases } : {}),
          ...(request.limits !== undefined ? { limits: request.limits } : {}),
          ...(request.maxGeneratedCases !== undefined
            ? { maxGeneratedCases: request.maxGeneratedCases }
            : {}),
          ...(request.shrink !== undefined ? { shrink: request.shrink } : {}),
          ...(request.maxShrinkSteps !== undefined
            ? { maxShrinkSteps: request.maxShrinkSteps }
            : {}),
        },
        runner,
      );
      return {
        ok: true,
        report,
        diagnostics: [],
      };
    } catch (error) {
      return semanticFailure(error);
    }
  }

  async semanticPropose(
    request: SemanticProposeOpRequest,
  ): Promise<SemanticProposeOpResult> {
    const session = this.sessionInputs(request.sessionId);
    if (!session) return unknownSemanticSession(request.sessionId);

    let baseRecord;
    let candidateRecord;
    try {
      baseRecord = this.#semanticRevisions.get(request.sessionId, request.base);
      candidateRecord = this.#semanticRevisions.get(request.sessionId, request.candidate);
    } catch (error) {
      return semanticFailure(error);
    }

    const evidence = this.#evidence.get(request.sessionId)?.resolve(request);
    if (!evidence) {
      return {
        ok: false,
        code: "semantic/mismatched-evidence",
        message: "Comparison evidence is missing, expired or inconsistent. Compare again in this session.",
        diagnostics: [],
      };
    }
    const { comparison, cases } = evidence;
    const validate = (proposal: Parameters<typeof validateReviewProposal>[0], building: boolean): SemanticProposeOpResult => {
      const validation = validateReviewProposal(proposal, {
        currentBase: baseRecord.graph,
        currentCandidate: candidateRecord.graph,
        currentComparison: comparison,
        currentCases: cases,
        requirementModuleIds: request.requirementModuleIds,
      });
      if (!validation.ok) {
        const first = validation.issues[0];
        return {
          ok: false,
          code: first?.code ?? "semantic/invalid-proposal",
          message: first?.message ?? "Review proposal validation failed",
          validation,
          diagnostics: semanticReviewValidationDiagnostics(validation.issues),
        };
      }
      return { ok: true, ...(building ? { proposal } : {}), validation, diagnostics: [] };
    };
    if (request.validateProposal) return validate(request.validateProposal, false);

    // Derive proposedImplementationEdits by diffing pinned base vs candidate module sources.
    const baseModulesById = new Map(
      baseRecord.graph.modules.map((m) => [Modules.normalizeModuleId(m.moduleId), m]),
    );
    const proposedImplementationEdits: ProposedImplementationEditInput[] = [];
    for (const candMod of candidateRecord.graph.modules) {
      const normalizedId = Modules.normalizeModuleId(candMod.moduleId);
      const baseMod = baseModulesById.get(normalizedId);
      if (baseMod === undefined || baseMod.sourceDigest !== candMod.sourceDigest) {
        proposedImplementationEdits.push({
          moduleId: normalizedId,
          proposedSource: candMod.source,
          ...(baseMod !== undefined ? { baseSourceDigest: baseMod.sourceDigest } : {}),
          ...(candMod.imports.length > 0 ? { imports: candMod.imports } : {}),
        });
      }
    }

    let distinguishingWitness;
    if (request.distinguishingCaseId !== undefined) {
      const matchedRow = comparison.witnesses.find(
        (row) => row.caseId === request.distinguishingCaseId,
      );
      if (!matchedRow) {
        return {
          ok: false,
          code: "semantic/invalid-proposal",
          message: `Distinguishing case "${request.distinguishingCaseId}" was not found in comparison.witnesses`,
          diagnostics: [],
        };
      }
      const matchedCase = cases.find((c) => c.id === request.distinguishingCaseId);
      distinguishingWitness = distinguishingWitnessFromRow(matchedRow, {
        ...(matchedCase !== undefined ? { args: matchedCase.args } : {}),
        source: comparison.scope,
      });
    }

    try {
      const proposal = buildReviewProposal({
        base: baseRecord.handle,
        candidate: candidateRecord.handle,
        baseGraph: baseRecord.graph,
        candidateGraph: candidateRecord.graph,
        observation: comparison.observation,
        comparison,
        cases,
        proposedImplementationEdits,
        distinguishingWitness,
        affectedRequirements: request.affectedRequirements,
        proposedRequirementEdits: request.proposedRequirementEdits,
        requirementModuleIds: request.requirementModuleIds,
        capabilityChanges: request.capabilityChanges,
        ownerQuestion: request.ownerQuestion,
        ownerAnswer: request.ownerAnswer,
      });
      return validate(proposal, true);
    } catch (error) {
      if (error instanceof SemanticReviewError) {
        return {
          ok: false,
          code: error.code,
          message: error.message,
          diagnostics: semanticReviewValidationDiagnostics(error.issues),
        };
      }
      throw error;
    }
  }
}
