/** Shared, versioned contract for the TypeScript host and JSON process boundary. */
import { Schema } from "effect";
import * as Engine from "@forma-language/core/engine";
import type { LanguageHost, SemanticCompareReport, SemanticReviewProposal, SemanticTypedValue, SemanticValueDomain } from "./types.js";

import {
  SEMANTIC_ERROR_CODES,
  SEMANTIC_MAX_LIMITS,
  SEMANTIC_REPORT_VERSION,
  validateCompareRequest,
  validateSemanticLimits,
  validateTypedValue,
  type SemanticCase,
} from "@forma-language/semantic";
import { MAX_SHRINK_STEPS } from "@forma-language/semantic";
import { COMPARISON_OPERATORS } from "@forma-language/semantic";
import {
  SEMANTIC_REVIEW_ERROR_CODES,
  SEMANTIC_REVIEW_PROPOSAL_VERSION,
} from "./semantic/review.js";
import {
  decodeSemanticRevisionHandle,
  decodeSemanticValueDomain,
  semanticValidationDiagnostics,
  utf8ByteLength,
} from "./abi-projections.js";

import {
  HOST_ABI_VERSION, JsonResponse, operation,
  diagnostics, span, id, optionalString, optionalIdentity, session, document, editPlace, envelope,
} from "@forma-language/host/contract";

export const SEMANTIC_CAPABILITY = "semantic" as const;

const nonEmptyTrimmedId = Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/\S/u));
const graphDigestSchema = Schema.String.check(Schema.isPattern(/^graph:v1:[0-9a-f]{64}$/u));
const profileDigestSchema = Schema.String.check(Schema.isPattern(/^profile:v1:[0-9a-f]{64}$/u));
const comparisonDigestSchema = Schema.String.check(Schema.isPattern(/^cmp:v1:[0-9a-f]{64}$/u));

export const JsonSemanticErrorCode = Schema.Literals([...SEMANTIC_ERROR_CODES]).annotate({ identifier: "SemanticErrorCode" });

export const JsonSemanticTypedValue: Schema.Codec<SemanticTypedValue> = Schema.suspend(() => Schema.Union([
  Schema.Struct({ kind: Schema.Literal("nil") }),
  Schema.Struct({ kind: Schema.Literal("bool"), value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("int"), value: Schema.Int }),
  Schema.Struct({ kind: Schema.Literal("float"), value: Schema.Finite }),
  Schema.Struct({ kind: Schema.Literal("string"), value: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("keyword"), value: id }),
  Schema.Struct({ kind: Schema.Literal("symbol"), value: id }),
  Schema.Struct({ kind: Schema.Literal("list"), items: Schema.Array(JsonSemanticTypedValue) }),
  Schema.Struct({ kind: Schema.Literal("vector"), items: Schema.Array(JsonSemanticTypedValue) }),
  Schema.Struct({ kind: Schema.Literal("record"), entries: Schema.Array(Schema.Struct({ key: id, value: JsonSemanticTypedValue })) }),
  Schema.Struct({ kind: Schema.Literal("map"), entries: Schema.Array(Schema.Struct({ key: JsonSemanticTypedValue, value: JsonSemanticTypedValue })) }),
  Schema.Struct({ kind: Schema.Literal("none") }),
  Schema.Struct({ kind: Schema.Literal("some"), value: JsonSemanticTypedValue }),
  Schema.Struct({ kind: Schema.Literal("variant"), tag: id, payload: Schema.optionalKey(JsonSemanticTypedValue) }),
])).annotate({ identifier: "SemanticTypedValue" });

export const JsonSemanticRevisionHandle = Schema.Struct({
  id: nonEmptyTrimmedId,
  graphDigest: graphDigestSchema,
  profileDigest: profileDigestSchema,
}).annotate({ identifier: "SemanticRevisionHandle" });

export const JsonSemanticObservation = Schema.Struct({
  moduleId: nonEmptyTrimmedId,
  exportName: nonEmptyTrimmedId,
}).annotate({ identifier: "SemanticObservation" });

export const JsonSemanticCase = Schema.Struct({
  id: nonEmptyTrimmedId,
  args: Schema.Array(JsonSemanticTypedValue),
}).annotate({ identifier: "SemanticCase" });

const boundedLimit = (max: number) =>
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(max));

export const JsonSemanticLimits = Schema.Struct({
  maxCases: boundedLimit(SEMANTIC_MAX_LIMITS.maxCases),
  steps: boundedLimit(SEMANTIC_MAX_LIMITS.steps),
  timeoutMs: boundedLimit(SEMANTIC_MAX_LIMITS.timeoutMs),
  maxExpansionSteps: boundedLimit(SEMANTIC_MAX_LIMITS.maxExpansionSteps),
  maxResultBytes: boundedLimit(SEMANTIC_MAX_LIMITS.maxResultBytes),
  maxWitnesses: boundedLimit(SEMANTIC_MAX_LIMITS.maxWitnesses),
  maxRevisionsPerSession: boundedLimit(SEMANTIC_MAX_LIMITS.maxRevisionsPerSession),
  maxModulesPerGraph: boundedLimit(SEMANTIC_MAX_LIMITS.maxModulesPerGraph),
  maxModuleBytes: boundedLimit(SEMANTIC_MAX_LIMITS.maxModuleBytes),
}).annotate({ identifier: "SemanticLimits" });

// Request limits accept any integer per known key so `validateSemanticLimits`
// can report precise `semantic/invalid-limits` vs `semantic/limit-exceeded` diagnostics.
export const JsonPartialSemanticLimits = Schema.Struct({
  maxCases: Schema.optionalKey(Schema.Int),
  steps: Schema.optionalKey(Schema.Int),
  timeoutMs: Schema.optionalKey(Schema.Int),
  maxExpansionSteps: Schema.optionalKey(Schema.Int),
  maxResultBytes: Schema.optionalKey(Schema.Int),
  maxWitnesses: Schema.optionalKey(Schema.Int),
  maxRevisionsPerSession: Schema.optionalKey(Schema.Int),
  maxModulesPerGraph: Schema.optionalKey(Schema.Int),
  maxModuleBytes: Schema.optionalKey(Schema.Int),
}).annotate({ identifier: "PartialSemanticLimits" });

const JsonSemanticGenerationOptions = Schema.Struct({
  strategy: nonEmptyTrimmedId,
  seed: Schema.optionalKey(Schema.Int),
  maxGeneratedCases: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  shrink: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "SemanticGenerationOptions" });

const JsonSemanticOutcome = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("value"), value: JsonSemanticTypedValue }),
  Schema.Struct({ kind: Schema.Literal("domain-error"), error: JsonSemanticTypedValue }),
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.String,
    code: Schema.optionalKey(JsonSemanticErrorCode),
    diagnostics,
  }),
]).annotate({ identifier: "SemanticOutcome" });

const JsonSemanticRow = Schema.Struct({
  caseId: nonEmptyTrimmedId,
  left: JsonSemanticOutcome,
  right: JsonSemanticOutcome,
}).annotate({ identifier: "SemanticRow" });

export const JsonSemanticCompareReport = Schema.Struct({
  version: Schema.Literal(SEMANTIC_REPORT_VERSION),
  comparisonDigest: comparisonDigestSchema,
  left: JsonSemanticRevisionHandle,
  right: JsonSemanticRevisionHandle,
  observation: JsonSemanticObservation,
  scope: Schema.Literals(["supplied", "generated"]),
  status: Schema.Literals(["complete", "inconclusive"]),
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  equal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  changed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  unavailable: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  witnesses: Schema.Array(JsonSemanticRow),
  truncated: Schema.Boolean,
  effectiveLimits: JsonSemanticLimits,
  runnerVersion: Schema.String,
  coverageNote: Schema.String,
  generationOptions: Schema.optionalKey(JsonSemanticGenerationOptions),
}).annotate({ identifier: "SemanticCompareReport" });

const semanticEditOpSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("replace"), target: id, text: Schema.String }),
  Schema.Struct({ op: Schema.Literal("insert"), at: editPlace, text: Schema.String }),
  Schema.Struct({ op: Schema.Literal("delete"), target: id }),
  Schema.Struct({ op: Schema.Literal("wrap"), targets: Schema.Array(id), head: id }),
  Schema.Struct({ op: Schema.Literal("splice"), target: id }),
  Schema.Struct({ op: Schema.Literal("unwrap"), target: id }),
  Schema.Struct({ op: Schema.Literal("raise"), target: id }),
  Schema.Struct({ op: Schema.Literal("move"), target: id, to: editPlace }),
  Schema.Struct({ op: Schema.Literal("rename"), target: id, to: id }),
  Schema.Struct({ op: Schema.Literal("extract"), target: id, name: id }),
]).annotate({ identifier: "SemanticEditOp" });

const semanticEditScriptSchema = Schema.Struct({
  version: Schema.Literal(1),
  description: optionalString,
  ops: Schema.Array(semanticEditOpSchema),
}).annotate({ identifier: "SemanticEditScript" });

const semanticModuleEditSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("replace-source"),
    moduleId: nonEmptyTrimmedId,
    expectedSourceDigest: Schema.optionalKey(nonEmptyTrimmedId),
    source: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("edit-script"),
    moduleId: nonEmptyTrimmedId,
    expectedSourceDigest: Schema.optionalKey(nonEmptyTrimmedId),
    identity: optionalIdentity,
    script: semanticEditScriptSchema,
  }),
]).annotate({ identifier: "SemanticModuleEdit" });

const semanticErrorResult = Schema.Struct({
  ok: Schema.Literal(false),
  code: JsonSemanticErrorCode,
  message: Schema.String,
  diagnostics,
});

const semanticPinResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    revision: JsonSemanticRevisionHandle,
    entryModuleId: nonEmptyTrimmedId,
    moduleIds: Schema.Array(Schema.String),
    preludeIds: Schema.Array(Schema.String),
    diagnostics,
  }),
  semanticErrorResult,
]);

const semanticInspectDefinitionSchema = Schema.Struct({
  name: Schema.String,
  qualifiedName: Schema.String,
  moduleId: Schema.String,
  kind: Schema.String,
  signature: optionalString,
  directDependents: Schema.Array(Schema.String),
  span: Schema.optionalKey(span),
  evidence: Schema.Struct({
    status: Schema.Literals(["available", "unavailable", "none"]),
    kinds: Schema.optionalKey(Schema.Array(Schema.String)),
    summary: optionalString,
  }),
}).annotate({ identifier: "SemanticInspectDefinition" });

const semanticInspectResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    revision: JsonSemanticRevisionHandle,
    definitions: Schema.Array(semanticInspectDefinitionSchema),
    ambiguous: Schema.optionalKey(Schema.Array(Schema.String)),
    truncated: Schema.Boolean,
    diagnostics,
  }),
  semanticErrorResult,
]);

const semanticTryResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    revision: JsonSemanticRevisionHandle,
    base: JsonSemanticRevisionHandle,
    modifiedModuleIds: Schema.Array(Schema.String),
    diagnostics,
  }),
  semanticErrorResult,
]);

const semanticCompareResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    report: JsonSemanticCompareReport,
    diagnostics,
  }),
  semanticErrorResult,
]);

const semanticDiscardResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    revisionId: nonEmptyTrimmedId,
    discarded: Schema.Boolean,
    diagnostics,
  }),
  semanticErrorResult,
]);

export const JsonSemanticValueDomain: Schema.Codec<SemanticValueDomain> = Schema.suspend(() => Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("int"),
    min: Schema.optionalKey(Schema.Int),
    max: Schema.optionalKey(Schema.Int),
    seeds: Schema.optionalKey(Schema.Array(Schema.Int)),
    useExtractedBoundaries: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("finite"),
    values: Schema.Array(JsonSemanticTypedValue),
  }),
  Schema.Struct({
    kind: Schema.Literal("const"),
    value: JsonSemanticTypedValue,
  }),
  Schema.Struct({
    kind: Schema.Literal("record"),
    fields: Schema.Array(Schema.Struct({
      key: id,
      domain: JsonSemanticValueDomain,
    })),
  }),
  Schema.Struct({
    kind: Schema.Literals(["list", "vector"]),
    elements: Schema.Array(JsonSemanticValueDomain),
  }),
  Schema.Struct({
    kind: Schema.Literal("option"),
    inner: JsonSemanticValueDomain,
    includeNone: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("variant"),
    tag: id,
    payload: Schema.optionalKey(JsonSemanticValueDomain),
  }),
])).annotate({ identifier: "SemanticValueDomain" });

const JsonComparisonOperator = Schema.Literals([...COMPARISON_OPERATORS]);

const JsonObservedWitness = Schema.Struct({
  caseId: nonEmptyTrimmedId,
  originalCaseId: nonEmptyTrimmedId,
  args: Schema.Array(JsonSemanticTypedValue),
  left: JsonSemanticOutcome,
  right: JsonSemanticOutcome,
  shrunk: Schema.Boolean,
  shrinkSteps: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}).annotate({ identifier: "ObservedWitness" });

const JsonExtractedBoundary = Schema.Struct({
  value: Schema.Int,
  leftOperators: Schema.Array(JsonComparisonOperator),
  rightOperators: Schema.Array(JsonComparisonOperator),
  moduleIds: Schema.Array(Schema.String),
  source: Schema.Literals(["left", "right", "both"]),
  differsBetweenRevisions: Schema.Boolean,
  viaBindings: Schema.Array(Schema.String),
}).annotate({ identifier: "ExtractedBoundary" });

const JsonModuleParseNote = Schema.Struct({
  side: Schema.Literals(["left", "right"]),
  moduleId: Schema.String,
  message: Schema.String,
}).annotate({ identifier: "ModuleParseNote" });

export const JsonSemanticDistinguishReport = Schema.Struct({
  version: Schema.Literal(SEMANTIC_REPORT_VERSION),
  scope: Schema.Literal("generated"),
  status: Schema.Literals(["complete", "inconclusive"]),
  report: JsonSemanticCompareReport,
  smallestObservedWitness: Schema.Union([JsonObservedWitness, Schema.Null]),
  extractedBoundaries: Schema.Array(JsonExtractedBoundary),
  generatedCases: Schema.Array(JsonSemanticCase),
  totalCandidateSpace: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  budgetExhausted: Schema.Boolean,
  nonIntegerComparisons: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  parseErrors: Schema.Array(JsonModuleParseNote),
  disclaimer: Schema.String,
}).annotate({ identifier: "SemanticDistinguishReport" });

const semanticDistinguishResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    report: JsonSemanticDistinguishReport,
    diagnostics,
  }),
  semanticErrorResult,
]);

export const JsonSemanticReviewErrorCode = Schema.Literals([...SEMANTIC_REVIEW_ERROR_CODES]).annotate({ identifier: "SemanticReviewErrorCode" });
export const JsonSemanticProposeErrorCode = Schema.Literals([...SEMANTIC_ERROR_CODES, ...SEMANTIC_REVIEW_ERROR_CODES]).annotate({ identifier: "SemanticProposeErrorCode" });

const JsonSemanticReviewValidationIssue = Schema.Struct({
  code: JsonSemanticReviewErrorCode,
  path: Schema.String,
  message: Schema.String,
}).annotate({ identifier: "SemanticReviewValidationIssue" });

export const JsonSemanticReviewValidationResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    proposalDigest: nonEmptyTrimmedId,
    exportOnly: Schema.Literal(true),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    issues: Schema.Array(JsonSemanticReviewValidationIssue),
  }),
]).annotate({ identifier: "SemanticReviewValidationResult" });

const JsonCapturedImportEdge = Schema.Struct({
  specifier: Schema.String,
  resolvedModuleId: Schema.String,
}).annotate({ identifier: "CapturedImportEdge" });

const JsonSemanticDependencyDigest = Schema.Struct({
  moduleId: nonEmptyTrimmedId,
  sourceDigest: nonEmptyTrimmedId,
  role: Schema.Literals(["module", "prelude"]),
}).annotate({ identifier: "SemanticDependencyDigest" });

const JsonSemanticDistinguishingWitness = Schema.Struct({
  caseId: nonEmptyTrimmedId,
  args: Schema.optionalKey(Schema.Array(JsonSemanticTypedValue)),
  left: JsonSemanticOutcome,
  right: JsonSemanticOutcome,
  source: Schema.optionalKey(Schema.Literals(["supplied", "generated"])),
  note: optionalString,
}).annotate({ identifier: "SemanticDistinguishingWitness" });

const JsonSemanticAffectedRequirement = Schema.Struct({
  requirementId: nonEmptyTrimmedId,
  moduleId: nonEmptyTrimmedId,
  name: nonEmptyTrimmedId,
  status: Schema.Literals(["failed", "affected", "unresolved"]),
  reason: Schema.String,
  caseId: optionalString,
  expectedSummary: optionalString,
  actualSummary: optionalString,
}).annotate({ identifier: "SemanticAffectedRequirement" });

const JsonSemanticCapabilityChange = Schema.Struct({
  moduleId: nonEmptyTrimmedId,
  capability: nonEmptyTrimmedId,
  change: Schema.Literals(["added", "removed", "unchanged"]),
  detail: optionalString,
}).annotate({ identifier: "SemanticCapabilityChange" });

const JsonSemanticProposedEdit = Schema.Struct({
  moduleId: nonEmptyTrimmedId,
  baseSourceDigest: optionalString,
  proposedSourceDigest: nonEmptyTrimmedId,
  proposedSource: Schema.String,
  summary: optionalString,
  imports: Schema.optionalKey(Schema.Array(JsonCapturedImportEdge)),
}).annotate({ identifier: "SemanticProposedEdit" });

const JsonProposedRequirementEditInput = Schema.Struct({
  moduleId: nonEmptyTrimmedId,
  requirementId: optionalString,
  baseSourceDigest: optionalString,
  proposedSource: Schema.String,
  rationale: Schema.String,
}).annotate({ identifier: "ProposedRequirementEditInput" });

const JsonSemanticProposedRequirementEdit = Schema.Struct({
  moduleId: nonEmptyTrimmedId,
  requirementId: optionalString,
  baseSourceDigest: optionalString,
  proposedSourceDigest: nonEmptyTrimmedId,
  proposedSource: Schema.String,
  rationale: Schema.String,
  autoApply: Schema.Literal(false),
}).annotate({ identifier: "SemanticProposedRequirementEdit" });

const JsonSemanticOwnerAnswer = Schema.Struct({
  answer: Schema.String,
  chosenCandidateLabel: optionalString,
  decidedBy: optionalString,
  scripted: Schema.optionalKey(Schema.Boolean),
  rationale: optionalString,
}).annotate({ identifier: "SemanticOwnerAnswer" });

const JsonSemanticComparisonEvidenceSummary = Schema.Struct({
  scope: Schema.Literals(["supplied", "generated"]),
  status: Schema.Literals(["complete", "inconclusive"]),
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  equal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  changed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  unavailable: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  truncated: Schema.Boolean,
  coverageNote: Schema.String,
}).annotate({ identifier: "SemanticComparisonEvidenceSummary" });

const JsonSemanticTransactionHandoffNote = Schema.Struct({
  mode: Schema.Literal("export-only"),
  requiresRevalidation: Schema.Literal(true),
  mutatesStore: Schema.Literal(false),
  gapSummary: Schema.String,
}).annotate({ identifier: "SemanticTransactionHandoffNote" });

export const JsonSemanticReviewProposal = Schema.Struct({
  version: Schema.Literal(SEMANTIC_REVIEW_PROPOSAL_VERSION),
  proposalDigest: nonEmptyTrimmedId,
  base: JsonSemanticRevisionHandle,
  candidate: JsonSemanticRevisionHandle,
  observation: JsonSemanticObservation,
  corpusDigest: nonEmptyTrimmedId,
  comparisonDigest: nonEmptyTrimmedId,
  comparisonSummary: JsonSemanticComparisonEvidenceSummary,
  runnerVersion: Schema.String,
  policyFingerprint: nonEmptyTrimmedId,
  dependencyDigests: Schema.Array(JsonSemanticDependencyDigest),
  distinguishingWitness: Schema.optionalKey(JsonSemanticDistinguishingWitness),
  affectedRequirements: Schema.Array(JsonSemanticAffectedRequirement),
  capabilityChanges: Schema.Array(JsonSemanticCapabilityChange),
  proposedImplementationEdits: Schema.Array(JsonSemanticProposedEdit),
  proposedRequirementEdits: Schema.Array(JsonSemanticProposedRequirementEdit),
  ownerQuestion: optionalString,
  ownerAnswer: Schema.optionalKey(JsonSemanticOwnerAnswer),
  exportOnly: Schema.Literal(true),
  transactionHandoff: JsonSemanticTransactionHandoffNote,
}).annotate({ identifier: "SemanticReviewProposal" });

const semanticProposeErrorResult = Schema.Struct({
  ok: Schema.Literal(false),
  code: JsonSemanticProposeErrorCode,
  message: Schema.String,
  validation: Schema.optionalKey(JsonSemanticReviewValidationResult),
  diagnostics,
});

const semanticProposeResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    proposal: Schema.optionalKey(JsonSemanticReviewProposal),
    validation: JsonSemanticReviewValidationResult,
    diagnostics,
  }),
  semanticProposeErrorResult,
]);

const unsupportedSemantic = (host: LanguageHost, opName: string): JsonResponse => ({
  ok: false,
  diagnostics: [
    {
      code: "abi/unsupported",
      severity: "error",
      message: `Host "${host.name}" does not support semantic operation "${opName}".`,
    },
  ],
});

const semanticEnvelope = <
  R extends {
    readonly ok: boolean;
    readonly diagnostics: readonly Engine.Diagnostic[];
    readonly code?: string;
    readonly message?: string;
  },
>(
  result: R,
): JsonResponse => {
  if (result.ok) {
    return envelope(result, result.diagnostics);
  }
  const diags = result.diagnostics.some(d => d.severity === "error")
    ? result.diagnostics
    : [
        ...result.diagnostics,
        {
          code: result.code ?? "semantic/internal-error",
          severity: "error" as const,
          message: result.message ?? "Semantic operation failed.",
        },
      ];
  return { ok: false, value: result, diagnostics: diags };
};

function checkCases(cases: readonly SemanticCase[] | undefined, field: "cases" | "seedCases") {
  const seen = new Set<string>();
  for (const [index, test] of (cases ?? []).entries()) {
    const path = `${field}[${index}]`;
    if (seen.has(test.id)) {
      return semanticValidationDiagnostics([{
        code: "semantic/duplicate-case-id",
        path: path + ".id",
        message: `Duplicate case id "${test.id}"`,
      }]);
    }
    seen.add(test.id);
    for (const [arg, value] of test.args.entries()) {
      const result = validateTypedValue(value, `${path}.args[${arg}]`);
      if (!result.ok) return semanticValidationDiagnostics(result.issues);
    }
  }
}

export const SEMANTIC_OPERATIONS = [
  operation(
    "semantic_pin",
    {
      ...session,
      entryModuleId: nonEmptyTrimmedId,
      modules: Schema.optionalKey(Schema.Array(document)),
      preludes: Schema.optionalKey(Schema.Array(document)),
      label: optionalString,
      limits: Schema.optionalKey(JsonPartialSemanticLimits),
    },
    async ({ host }, request) => {
      const limitsRes = validateSemanticLimits(request.limits, "limits");
      if (!limitsRes.ok) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(limitsRes.issues) };
      }
      if (request.modules) {
        if (request.modules.length > limitsRes.value.maxModulesPerGraph) {
          return {
            ok: false,
            diagnostics: semanticValidationDiagnostics([
              {
                code: "semantic/limit-exceeded",
                path: "modules",
                message: `Module count (${request.modules.length}) exceeds maxModulesPerGraph (${limitsRes.value.maxModulesPerGraph})`,
              },
            ]),
          };
        }
        for (let i = 0; i < request.modules.length; i++) {
          const mod = request.modules[i]!;
          const bytes = utf8ByteLength(mod.source);
          if (bytes > limitsRes.value.maxModuleBytes) {
            return {
              ok: false,
              diagnostics: semanticValidationDiagnostics([
                {
                  code: "semantic/limit-exceeded",
                  path: `modules[${i}].source`,
                  message: `Module "${mod.sourceId}" (${bytes} bytes) exceeds maxModuleBytes (${limitsRes.value.maxModuleBytes})`,
                },
              ]),
            };
          }
        }
      }
      const semanticHost: LanguageHost = host;
      if (typeof semanticHost.semanticPin !== "function") {
        return unsupportedSemantic(semanticHost, "semantic_pin");
      }
      const result = await semanticHost.semanticPin({
        ...request,
        limits: limitsRes.value,
      });
      return semanticEnvelope(result);
    },
    semanticPinResult,
  ),
  operation(
    "semantic_inspect",
    {
      ...session,
      revision: JsonSemanticRevisionHandle,
      target: optionalString,
      moduleId: optionalString,
      maxBytes: Schema.optionalKey(Schema.Int),
    },
    async ({ host }, request) => {
      const revRes = decodeSemanticRevisionHandle(request.revision, "revision");
      if (!revRes.ok) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(revRes.issues) };
      }
      if (request.maxBytes !== undefined) {
        if (request.maxBytes < 1) {
          return {
            ok: false,
            diagnostics: semanticValidationDiagnostics([
              {
                code: "semantic/invalid-limits",
                path: "maxBytes",
                message: "maxBytes must be a positive safe integer",
              },
            ]),
          };
        }
        if (request.maxBytes > SEMANTIC_MAX_LIMITS.maxResultBytes) {
          return {
            ok: false,
            diagnostics: semanticValidationDiagnostics([
              {
                code: "semantic/limit-exceeded",
                path: "maxBytes",
                message: `maxBytes (${request.maxBytes}) exceeds maximum (${SEMANTIC_MAX_LIMITS.maxResultBytes})`,
              },
            ]),
          };
        }
      }
      const semanticHost: LanguageHost = host;
      if (typeof semanticHost.semanticInspect !== "function") {
        return unsupportedSemantic(semanticHost, "semantic_inspect");
      }
      const result = await semanticHost.semanticInspect({
        ...request,
        revision: revRes.value,
      });
      return semanticEnvelope(result);
    },
    semanticInspectResult,
  ),
  operation(
    "semantic_try",
    {
      ...session,
      base: JsonSemanticRevisionHandle,
      edits: Schema.Array(semanticModuleEditSchema).check(Schema.isMinLength(1)),
      label: optionalString,
      limits: Schema.optionalKey(JsonPartialSemanticLimits),
    },
    async ({ host }, request) => {
      const baseRes = decodeSemanticRevisionHandle(request.base, "base");
      if (!baseRes.ok) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(baseRes.issues) };
      }
      const limitsRes = validateSemanticLimits(request.limits, "limits");
      if (!limitsRes.ok) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(limitsRes.issues) };
      }
      for (let i = 0; i < request.edits.length; i++) {
        const edit = request.edits[i]!;
        if (edit.kind === "replace-source") {
          const bytes = utf8ByteLength(edit.source);
          if (bytes > limitsRes.value.maxModuleBytes) {
            return {
              ok: false,
              diagnostics: semanticValidationDiagnostics([
                {
                  code: "semantic/limit-exceeded",
                  path: `edits[${i}].source`,
                  message: `Edit source for "${edit.moduleId}" (${bytes} bytes) exceeds maxModuleBytes (${limitsRes.value.maxModuleBytes})`,
                },
              ]),
            };
          }
        }
      }
      const semanticHost: LanguageHost = host;
      if (typeof semanticHost.semanticTry !== "function") {
        return unsupportedSemantic(semanticHost, "semantic_try");
      }
      const result = await semanticHost.semanticTry({
        ...request,
        base: baseRes.value,
        limits: limitsRes.value,
      });
      return semanticEnvelope(result);
    },
    semanticTryResult,
  ),
  operation(
    "semantic_compare",
    {
      ...session,
      left: JsonSemanticRevisionHandle,
      right: JsonSemanticRevisionHandle,
      observation: JsonSemanticObservation,
      cases: Schema.Array(JsonSemanticCase),
      limits: Schema.optionalKey(JsonPartialSemanticLimits),
      scope: Schema.optionalKey(Schema.Literals(["supplied", "generated"])),
      generationOptions: Schema.optionalKey(JsonSemanticGenerationOptions),
    },
    async ({ host }, request) => {
      const validated = validateCompareRequest(request);
      if (!validated.ok) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(validated.issues) };
      }
      const leftRes = decodeSemanticRevisionHandle(validated.value.left, "left");
      const rightRes = decodeSemanticRevisionHandle(validated.value.right, "right");
      const handleIssues = [
        ...(leftRes.ok ? [] : leftRes.issues),
        ...(rightRes.ok ? [] : rightRes.issues),
      ];
      if (handleIssues.length > 0) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(handleIssues) };
      }
      const semanticHost: LanguageHost = host;
      if (typeof semanticHost.semanticCompare !== "function") {
        return unsupportedSemantic(semanticHost, "semantic_compare");
      }
      const result = await semanticHost.semanticCompare({
        sessionId: request.sessionId,
        left: validated.value.left,
        right: validated.value.right,
        observation: validated.value.observation,
        cases: validated.value.cases,
        limits: validated.value.limits,
        scope: validated.value.scope,
        ...(validated.value.generationOptions !== undefined
          ? { generationOptions: validated.value.generationOptions }
          : {}),
      });
      return semanticEnvelope(result);
    },
    semanticCompareResult,
  ),
  operation(
    "semantic_discard",
    {
      ...session,
      revision: JsonSemanticRevisionHandle,
    },
    async ({ host }, request) => {
      const revRes = decodeSemanticRevisionHandle(request.revision, "revision");
      if (!revRes.ok) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(revRes.issues) };
      }
      const semanticHost: LanguageHost = host;
      if (typeof semanticHost.semanticDiscard !== "function") {
        return unsupportedSemantic(semanticHost, "semantic_discard");
      }
      const result = await semanticHost.semanticDiscard({
        sessionId: request.sessionId,
        revision: revRes.value,
      });
      return semanticEnvelope(result);
    },
    semanticDiscardResult,
  ),
  operation(
    "semantic_distinguish",
    {
      ...session,
      left: JsonSemanticRevisionHandle,
      right: JsonSemanticRevisionHandle,
      observation: JsonSemanticObservation,
      argDomains: Schema.Array(JsonSemanticValueDomain),
      seedCases: Schema.optionalKey(Schema.Array(JsonSemanticCase)),
      limits: Schema.optionalKey(JsonPartialSemanticLimits),
      maxGeneratedCases: Schema.optionalKey(Schema.Int),
      shrink: Schema.optionalKey(Schema.Boolean),
      maxShrinkSteps: Schema.optionalKey(Schema.Int),
    },
    async ({ host }, request) => {
      const leftRes = decodeSemanticRevisionHandle(request.left, "left");
      const rightRes = decodeSemanticRevisionHandle(request.right, "right");
      if (!leftRes.ok || !rightRes.ok) {
        const handleIssues = [
          ...(leftRes.ok ? [] : leftRes.issues),
          ...(rightRes.ok ? [] : rightRes.issues),
        ];
        return { ok: false, diagnostics: semanticValidationDiagnostics(handleIssues) };
      }
      const limitsRes = validateSemanticLimits(request.limits, "limits");
      if (!limitsRes.ok) {
        return { ok: false, diagnostics: semanticValidationDiagnostics(limitsRes.issues) };
      }
      for (const [path, min, max] of [
        ["maxGeneratedCases", 1, SEMANTIC_MAX_LIMITS.maxCases],
        ["maxShrinkSteps", 0, MAX_SHRINK_STEPS],
      ] as const) {
        const value = request[path];
        if (value === undefined || (value >= min && value <= max)) continue;
        return {
          ok: false,
          diagnostics: semanticValidationDiagnostics([{
            code: value < min ? "semantic/invalid-limits" : "semantic/limit-exceeded",
            path,
            message: `${path} (${value}) must be between ${min} and ${max}`,
          }]),
        };
      }
      const validatedDomains: SemanticValueDomain[] = [];
      for (let i = 0; i < request.argDomains.length; i++) {
        const domRes = decodeSemanticValueDomain(request.argDomains[i], `argDomains[${i}]`);
        if (!domRes.ok) {
          return { ok: false, diagnostics: semanticValidationDiagnostics(domRes.issues) };
        }
        validatedDomains.push(domRes.value);
      }
      const diagnostics = checkCases(request.seedCases, "seedCases");
      if (diagnostics) return { ok: false, diagnostics };
      const semanticHost: LanguageHost = host;
      if (typeof semanticHost.semanticDistinguish !== "function") {
        return unsupportedSemantic(semanticHost, "semantic_distinguish");
      }
      const result = await semanticHost.semanticDistinguish({
        sessionId: request.sessionId,
        left: leftRes.value,
        right: rightRes.value,
        observation: request.observation,
        argDomains: validatedDomains,
        ...(request.seedCases !== undefined ? { seedCases: request.seedCases } : {}),
        limits: limitsRes.value,
        ...(request.maxGeneratedCases !== undefined ? { maxGeneratedCases: request.maxGeneratedCases } : {}),
        ...(request.shrink !== undefined ? { shrink: request.shrink } : {}),
        ...(request.maxShrinkSteps !== undefined ? { maxShrinkSteps: request.maxShrinkSteps } : {}),
      });
      return semanticEnvelope(result);
    },
    semanticDistinguishResult,
  ),
  operation(
    "semantic_propose",
    {
      ...session,
      base: JsonSemanticRevisionHandle,
      candidate: JsonSemanticRevisionHandle,
      observation: Schema.optionalKey(JsonSemanticObservation),
      evidence: Schema.optionalKey(Schema.String),
      comparison: Schema.optionalKey(JsonSemanticCompareReport),
      cases: Schema.optionalKey(Schema.Array(JsonSemanticCase)),
      distinguishingCaseId: optionalString,
      affectedRequirements: Schema.optionalKey(Schema.Array(JsonSemanticAffectedRequirement)),
      proposedRequirementEdits: Schema.optionalKey(Schema.Array(JsonProposedRequirementEditInput)),
      requirementModuleIds: Schema.optionalKey(Schema.Array(nonEmptyTrimmedId)),
      capabilityChanges: Schema.optionalKey(Schema.Array(JsonSemanticCapabilityChange)),
      ownerQuestion: optionalString,
      ownerAnswer: Schema.optionalKey(JsonSemanticOwnerAnswer),
      validateProposal: Schema.optionalKey(JsonSemanticReviewProposal),
    },
    async ({ host }, request) => {
      const baseRes = decodeSemanticRevisionHandle(request.base, "base");
      const candRes = decodeSemanticRevisionHandle(request.candidate, "candidate");
      if (!baseRes.ok || !candRes.ok) {
        const handleIssues = [
          ...(baseRes.ok ? [] : baseRes.issues),
          ...(candRes.ok ? [] : candRes.issues),
        ];
        return { ok: false, diagnostics: semanticValidationDiagnostics(handleIssues) };
      }
      if (request.validateProposal === undefined && request.evidence === undefined) {
        const missingIssues = [];
        if (request.observation === undefined) {
          missingIssues.push({
            code: "semantic/invalid-request" as const,
            path: "observation",
            message: "observation is required when building a review proposal",
          });
        }
        if (request.comparison === undefined) {
          missingIssues.push({
            code: "semantic/invalid-request" as const,
            path: "comparison",
            message: "comparison is required when building a review proposal",
          });
        }
        if (request.cases === undefined) {
          missingIssues.push({
            code: "semantic/invalid-request" as const,
            path: "cases",
            message: "cases is required when building a review proposal",
          });
        }
        if (missingIssues.length > 0) {
          return { ok: false, diagnostics: semanticValidationDiagnostics(missingIssues) };
        }
      }
      const diagnostics = checkCases(request.cases, "cases");
      if (diagnostics) return { ok: false, diagnostics };
      const semanticHost: LanguageHost = host;
      if (typeof semanticHost.semanticPropose !== "function") {
        return unsupportedSemantic(semanticHost, "semantic_propose");
      }
      const result = await semanticHost.semanticPropose({
        ...request,
        base: baseRes.value,
        candidate: candRes.value,
        comparison: request.comparison as SemanticCompareReport | undefined,
        validateProposal: request.validateProposal as SemanticReviewProposal | undefined,
      });
      return semanticEnvelope(result);
    },
    semanticProposeResult,
  ),
] as const;

export const SEMANTIC_CAPABILITIES = SEMANTIC_OPERATIONS.map(operation => operation.name);
export const SemanticJsonRequest = Schema.Union(SEMANTIC_OPERATIONS.map(operation => operation.request));
export type SemanticJsonRequest = typeof SemanticJsonRequest.Type;

const SEMANTIC_METHOD_MAP = [
  ["semantic_pin", "semanticPin"],
  ["semantic_inspect", "semanticInspect"],
  ["semantic_try", "semanticTry"],
  ["semantic_compare", "semanticCompare"],
  ["semantic_discard", "semanticDiscard"],
  ["semantic_distinguish", "semanticDistinguish"],
  ["semantic_propose", "semanticPropose"],
] as const;

/**
 * Inspect an adapter to discover which optional semantic capabilities it implements.
 * Returns per-operation capability names plus `"semantic"` when all 7 are supported.
 */
export function semanticCapabilitiesFor(host: LanguageHost): readonly string[] {
  const supported: string[] = [];
  for (const [opName, methodName] of SEMANTIC_METHOD_MAP) {
    if (typeof host[methodName] === "function") {
      supported.push(opName);
    }
  }
  if (supported.length === SEMANTIC_METHOD_MAP.length) {
    return [SEMANTIC_CAPABILITY, ...supported];
  }
  return supported;
}

/** JSON Schema document for the optional semantic REPL & comparison capability. */
export function semanticAbiSchema() {
  return {
    abiVersion: HOST_ABI_VERSION,
    capability: SEMANTIC_CAPABILITY,
    requests: Schema.toJsonSchemaDocument(SemanticJsonRequest, { onExcessProperty: "error" }),
    responses: Object.fromEntries(SEMANTIC_OPERATIONS.map(operation => [operation.name, Schema.toJsonSchemaDocument(operation.response)])),
    operations: SEMANTIC_OPERATIONS.map(({name, sessionScope}) => ({ name, sessionScope })),
  };
}
