/**
 * Read-only review bundle & stale-proposal rejection for semantic comparisons
 * (RFC 0031, Wave 4a Card 4B).
 *
 * Key properties:
 * - Strictly read-only (`exportOnly: true`): never mutates branches, live
 *   sessions, revision stores, or files on disk, and provides no write shortcut.
 * - Ties every proposal to content-addressed digests for base, candidate,
 *   observation, typed corpus, comparison evidence, runner version, execution
 *   policy, and transitive dependencies.
 * - Separates `proposedImplementationEdits` cleanly from `affectedRequirements`
 *   and `proposedRequirementEdits` (`autoApply: false`). Any attempt to mutate
 *   a requirement/test module inside `proposedImplementationEdits` is rejected
 *   with `semantic/requirement-rewrite-rejected`.
 * - `validateReviewProposal` fails closed on stale base/candidate heads
 *   (`semantic/stale-proposal`), mismatched evidence or tampered digests
 *   (`semantic/mismatched-evidence`), altered transitive dependencies
 *   (`semantic/altered-dependency`), and silent requirement rewrites
 *   (`semantic/requirement-rewrite-rejected`).
 * - Browser-safe: contains ZERO `node:*` imports.
 */
import { normalizeModuleId } from "@forma-language/core/modules";
import { canonicalJson, sha256 } from "@forma-language/core/prelude-sdk";
import {
  SEMANTIC_MAX_HOST_CALLS,
  computeComparisonDigest,
  typedValueToCanonicalJson,
  validateTypedValue,
  type CapturedGraph,
  type CapturedImportEdge,
  type SemanticCase,
  type SemanticCompareReport,
  type SemanticComparisonScope,
  type SemanticComparisonStatus,
  type SemanticObservation,
  type SemanticOutcome,
  type SemanticRevisionHandle,
  type SemanticRow,
  type SemanticTypedValue,
} from "./contract.js";
import { computeSourceDigest } from "./revisions.js";

// ---------------------------------------------------------------------------
// Constants & error codes
// ---------------------------------------------------------------------------

export const SEMANTIC_REVIEW_PROPOSAL_VERSION = 1 as const;
export const SEMANTIC_REVIEW_PROPOSAL_DIGEST_PREFIX = "proposal:v1:" as const;
export const SEMANTIC_CORPUS_DIGEST_PREFIX = "corpus:v1:" as const;
export const SEMANTIC_POLICY_FINGERPRINT_PREFIX = "policy:v1:" as const;

export const SEMANTIC_REVIEW_ERROR_CODES = [
  "semantic/invalid-proposal",
  "semantic/stale-proposal",
  "semantic/mismatched-evidence",
  "semantic/altered-dependency",
  "semantic/requirement-rewrite-rejected",
] as const;

export type SemanticReviewErrorCode =
  (typeof SEMANTIC_REVIEW_ERROR_CODES)[number];

export interface SemanticReviewValidationIssue {
  readonly code: SemanticReviewErrorCode;
  readonly path: string;
  readonly message: string;
}

export class SemanticReviewError extends Error {
  readonly code: SemanticReviewErrorCode;
  readonly issues: readonly SemanticReviewValidationIssue[];

  constructor(options: {
    readonly code: SemanticReviewErrorCode;
    readonly message: string;
    readonly issues?: readonly SemanticReviewValidationIssue[] | undefined;
  }) {
    super(options.message);
    this.name = "SemanticReviewError";
    this.code = options.code;
    this.issues = options.issues ?? [];
  }
}

// ---------------------------------------------------------------------------
// Public data types
// ---------------------------------------------------------------------------

export interface SemanticDependencyDigest {
  readonly moduleId: string;
  readonly sourceDigest: string;
  readonly role: "module" | "prelude";
}

export interface SemanticDistinguishingWitness {
  readonly caseId: string;
  readonly args?: readonly SemanticTypedValue[] | undefined;
  readonly left: SemanticOutcome;
  readonly right: SemanticOutcome;
  readonly source?: "supplied" | "generated" | undefined;
  readonly note?: string | undefined;
}

export interface SemanticAffectedRequirement {
  readonly requirementId: string;
  readonly moduleId: string;
  readonly name: string;
  readonly status: "failed" | "affected" | "unresolved";
  readonly reason: string;
  readonly caseId?: string | undefined;
  readonly expectedSummary?: string | undefined;
  readonly actualSummary?: string | undefined;
}

export interface SemanticCapabilityChange {
  readonly moduleId: string;
  readonly capability: string;
  readonly change: "added" | "removed" | "unchanged";
  readonly detail?: string | undefined;
}

export interface ProposedImplementationEditInput {
  readonly moduleId: string;
  readonly proposedSource: string;
  /** Optional base module digest; derived from `baseGraph` when omitted. */
  readonly baseSourceDigest?: string | undefined;
  readonly summary?: string | undefined;
  readonly imports?: readonly CapturedImportEdge[] | undefined;
}

export interface SemanticProposedEdit {
  readonly moduleId: string;
  readonly baseSourceDigest?: string | undefined;
  readonly proposedSourceDigest: string;
  readonly proposedSource: string;
  readonly summary?: string | undefined;
  readonly imports?: readonly CapturedImportEdge[] | undefined;
}

export interface ProposedRequirementEditInput {
  readonly moduleId: string;
  readonly requirementId?: string | undefined;
  readonly baseSourceDigest?: string | undefined;
  readonly proposedSource: string;
  readonly rationale: string;
}

/**
 * Proposed update to a requirement or regression test module.
 * Kept strictly separate from `proposedImplementationEdits` and NEVER
 * auto-applied (`autoApply: false`).
 */
export interface SemanticProposedRequirementEdit {
  readonly moduleId: string;
  readonly requirementId?: string | undefined;
  readonly baseSourceDigest?: string | undefined;
  readonly proposedSourceDigest: string;
  readonly proposedSource: string;
  readonly rationale: string;
  readonly autoApply: false;
}

export interface SemanticOwnerAnswer {
  readonly answer: string;
  readonly chosenCandidateLabel?: string | undefined;
  readonly decidedBy?: string | undefined;
  readonly scripted?: boolean | undefined;
  readonly rationale?: string | undefined;
}

export interface SemanticComparisonEvidenceSummary {
  readonly scope: SemanticComparisonScope;
  readonly status: SemanticComparisonStatus;
  readonly total: number;
  readonly equal: number;
  readonly changed: number;
  readonly unavailable: number;
  readonly truncated: boolean;
  readonly coverageNote: string;
}

export interface SemanticTransactionHandoffNote {
  readonly mode: "export-only";
  readonly requiresRevalidation: true;
  readonly mutatesStore: false;
  readonly gapSummary: string;
}

/**
 * Read-only review bundle tying a proposed implementation change to pinned
 * base/candidate identities, behavioral comparison evidence, transitive
 * dependencies, affected requirements, capability changes, and optional
 * separate requirement updates.
 */
export interface SemanticReviewProposal {
  readonly version: typeof SEMANTIC_REVIEW_PROPOSAL_VERSION;
  readonly proposalDigest: string;
  readonly base: SemanticRevisionHandle;
  readonly candidate: SemanticRevisionHandle;
  readonly observation: SemanticObservation;
  readonly corpusDigest: string;
  readonly comparisonDigest: string;
  readonly comparisonSummary: SemanticComparisonEvidenceSummary;
  readonly runnerVersion: string;
  readonly policyFingerprint: string;
  readonly dependencyDigests: readonly SemanticDependencyDigest[];
  readonly distinguishingWitness?: SemanticDistinguishingWitness | undefined;
  readonly affectedRequirements: readonly SemanticAffectedRequirement[];
  readonly capabilityChanges: readonly SemanticCapabilityChange[];
  readonly proposedImplementationEdits: readonly SemanticProposedEdit[];
  readonly proposedRequirementEdits: readonly SemanticProposedRequirementEdit[];
  readonly ownerQuestion?: string | undefined;
  readonly ownerAnswer?: SemanticOwnerAnswer | undefined;
  readonly exportOnly: true;
  readonly transactionHandoff: SemanticTransactionHandoffNote;
}

export interface BuildReviewProposalInput {
  readonly base: SemanticRevisionHandle;
  readonly candidate: SemanticRevisionHandle;
  /** Optional captured base graph for deriving dependency digests and validating edits. */
  readonly baseGraph?: CapturedGraph | undefined;
  /** Optional captured candidate graph for verifying unedited dependencies did not drift. */
  readonly candidateGraph?: CapturedGraph | undefined;
  /** Optional explicit transitive dependency digests (merged with `baseGraph` dependencies). */
  readonly dependencyDigests?: readonly SemanticDependencyDigest[] | undefined;
  readonly observation: SemanticObservation;
  readonly comparison: SemanticCompareReport;
  readonly cases: readonly SemanticCase[];
  readonly policyFingerprint?: string | undefined;
  readonly policyMetadata?: Readonly<Record<string, string | number | boolean>> | undefined;
  readonly distinguishingWitness?: SemanticDistinguishingWitness | undefined;
  readonly affectedRequirements?: readonly SemanticAffectedRequirement[] | undefined;
  readonly capabilityChanges?: readonly SemanticCapabilityChange[] | undefined;
  readonly proposedImplementationEdits: readonly ProposedImplementationEditInput[];
  readonly proposedRequirementEdits?: readonly ProposedRequirementEditInput[] | undefined;
  readonly requirementModuleIds?: readonly string[] | undefined;
  readonly ownerQuestion?: string | undefined;
  readonly ownerAnswer?: SemanticOwnerAnswer | undefined;
}

export interface SemanticReviewValidationContext {
  /** Current base revision handle or captured graph to revalidate against. */
  readonly currentBase: SemanticRevisionHandle | CapturedGraph;
  /** Optional current candidate revision handle or captured graph. */
  readonly currentCandidate?: SemanticRevisionHandle | CapturedGraph | undefined;
  /** Optional current base graph when `currentBase` is supplied as a handle. */
  readonly currentBaseGraph?: CapturedGraph | undefined;
  /** Optional current candidate graph when `currentCandidate` is supplied as a handle. */
  readonly currentCandidateGraph?: CapturedGraph | undefined;
  /**
   * Optional current transitive dependency digests (e.g. from disk or active
   * session). Checked against `proposal.dependencyDigests`.
   */
  readonly currentDependencyDigests?: readonly SemanticDependencyDigest[] | undefined;
  /** Optional fresh comparison report to revalidate evidence binding. */
  readonly currentComparison?: SemanticCompareReport | undefined;
  /** Optional expected comparison digest. */
  readonly expectedComparisonDigest?: string | undefined;
  /** Optional current typed case corpus to revalidate `corpusDigest`. */
  readonly currentCases?: readonly SemanticCase[] | undefined;
  /** Optional expected corpus digest. */
  readonly expectedCorpusDigest?: string | undefined;
  /** Optional expected runner version. */
  readonly expectedRunnerVersion?: string | undefined;
  /** Optional expected policy fingerprint. */
  readonly expectedPolicyFingerprint?: string | undefined;
  /** Explicit requirement/test module IDs forbidden from `proposedImplementationEdits`. */
  readonly requirementModuleIds?: readonly string[] | undefined;
  /**
   * Reject inconclusive comparison reports (`status !== "complete"`).
   * Defaults to `true`.
   */
  readonly requireCompleteComparison?: boolean | undefined;
}

export type SemanticReviewValidationResult =
  | {
      readonly ok: true;
      readonly proposalDigest: string;
      readonly exportOnly: true;
    }
  | {
      readonly ok: false;
      readonly issues: readonly SemanticReviewValidationIssue[];
    };

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

type JsonPrimitive = string | number | boolean | null;
type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

const DEFAULT_TRANSACTION_HANDOFF_NOTE: SemanticTransactionHandoffNote =
  Object.freeze({
    mode: "export-only",
    requiresRevalidation: true,
    mutatesStore: false,
    gapSummary:
      "Export-only review bundle: current TransactionalStore snapshots do not " +
      "preserve full CapturedGraph imports, exports, standalone signatures, or " +
      "prelude order, and cannot atomically enforce base/candidate graphDigest, " +
      "profileDigest, transitive dependency digests, comparison evidence, and " +
      "separate requirement-edit approval. Run validateReviewProposal against " +
      "live heads before handing off to external review or transaction machinery.",
  });

const REQUIREMENT_MODULE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)[^/]+(?:[-_.]test|[-_.]tests|[-_.]spec|[-_.]specs|[-_.]requirement|[-_.]requirements)\.lisp$/i,
  /(?:^|\/)(?:test|tests|spec|specs|requirement|requirements)\.lisp$/i,
  /(?:^|\/)(?:tests?|specs?|requirements?)\//i,
];

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toStrictJson(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new RangeError(
        `Non-finite number cannot be serialized to canonical JSON: ${value}`,
      );
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toStrictJson(item));
  }
  if (isPlainObject(value)) {
    const out: Record<string, JsonValue> = {};
    for (const key of Object.keys(value).sort(compareStrings)) {
      const entry = value[key];
      if (entry !== undefined) {
        out[key] = toStrictJson(entry);
      }
    }
    return out;
  }
  throw new TypeError(
    `Unsupported value in canonical JSON input: ${typeof value}`,
  );
}

function deepFreezeClone<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => deepFreezeClone(item))) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) {
      out[key] = deepFreezeClone(entry);
    }
  }
  return Object.freeze(out) as T;
}

function isCapturedGraph(
  value: SemanticRevisionHandle | CapturedGraph,
): value is CapturedGraph {
  return (
    isPlainObject(value) &&
    Array.isArray(value.modules) &&
    Array.isArray(value.preludes) &&
    typeof value.entryModuleId === "string"
  );
}

function extractDigests(
  ref: SemanticRevisionHandle | CapturedGraph,
): { readonly graphDigest: string; readonly profileDigest: string } {
  return {
    graphDigest: ref.graphDigest,
    profileDigest: ref.profileDigest,
  };
}

function normalizeDependencyId(dep: SemanticDependencyDigest): string {
  return dep.role === "module" ? normalizeModuleId(dep.moduleId) : dep.moduleId;
}

function dependencyKey(dep: SemanticDependencyDigest): string {
  return `${dep.role}:${normalizeDependencyId(dep)}`;
}

function outcomeToCanonicalJson(outcome: SemanticOutcome): JsonValue {
  switch (outcome.kind) {
    case "value":
      return {
        kind: "value",
        value: typedValueToCanonicalJson(outcome.value),
      };
    case "domain-error":
      return {
        kind: "domain-error",
        error: typedValueToCanonicalJson(outcome.error),
      };
    case "unavailable":
      return {
        kind: "unavailable",
        reason: outcome.reason,
        ...(outcome.code !== undefined ? { code: outcome.code } : {}),
      };
  }
}

/**
 * Returns `true` when a logical module ID matches standard Forma test or
 * requirement module naming conventions (e.g. `policy-test.lisp`,
 * `tests/rules.lisp`, `requirements.lisp`).
 */
export function isRequirementOrTestModuleId(moduleId: string): boolean {
  const normalized = normalizeModuleId(moduleId);
  return REQUIREMENT_MODULE_PATTERNS.some((pattern) => pattern.test(normalized));
}

// ---------------------------------------------------------------------------
// Deterministic digest helpers
// ---------------------------------------------------------------------------

/**
 * Compute a deterministic `corpus:v1:<sha256>` digest over a typed case corpus.
 */
export function computeCorpusDigest(cases: readonly SemanticCase[]): string {
  const payload = {
    version: SEMANTIC_REVIEW_PROPOSAL_VERSION,
    cases: cases.map((c) => ({
      id: c.id,
      args: c.args.map(typedValueToCanonicalJson),
    })),
  };
  return `${SEMANTIC_CORPUS_DIGEST_PREFIX}${sha256(canonicalJson(payload))}`;
}

export interface PolicyFingerprintInput {
  readonly baseProfileDigest: string;
  readonly candidateProfileDigest: string;
  readonly policyMetadata?: Readonly<Record<string, string | number | boolean>> | undefined;
}

/**
 * Compute a deterministic `policy:v1:<sha256>` fingerprint binding the zero-
 * capability execution policy, base/candidate execution profiles, and optional
 * policy metadata.
 */
export function computePolicyFingerprint(input: PolicyFingerprintInput): string {
  const payload: Record<string, JsonValue> = {
    version: SEMANTIC_REVIEW_PROPOSAL_VERSION,
    baseProfileDigest: input.baseProfileDigest,
    candidateProfileDigest: input.candidateProfileDigest,
    executionPolicy: {
      grants: [],
      hostCalls: SEMANTIC_MAX_HOST_CALLS,
      exportOnly: true,
      autoApplyRequirementEdits: false,
    },
  };
  if (input.policyMetadata !== undefined) {
    payload.policyMetadata = toStrictJson(input.policyMetadata);
  }
  return `${SEMANTIC_POLICY_FINGERPRINT_PREFIX}${sha256(canonicalJson(payload))}`;
}

/**
 * Compute a deterministic `proposal:v1:<sha256>` digest over a review
 * proposal's semantic payload. Excludes session-local opaque revision `id`s so
 * identical proposals built in different sessions produce identical digests.
 */
export function computeProposalDigest(
  proposal: Omit<SemanticReviewProposal, "proposalDigest">,
): string {
  const payload: Record<string, JsonValue> = {
    version: proposal.version,
    exportOnly: proposal.exportOnly,
    base: {
      graphDigest: proposal.base.graphDigest,
      profileDigest: proposal.base.profileDigest,
    },
    candidate: {
      graphDigest: proposal.candidate.graphDigest,
      profileDigest: proposal.candidate.profileDigest,
    },
    observation: {
      moduleId: proposal.observation.moduleId,
      exportName: proposal.observation.exportName,
    },
    corpusDigest: proposal.corpusDigest,
    comparisonDigest: proposal.comparisonDigest,
    comparisonSummary: toStrictJson(proposal.comparisonSummary),
    runnerVersion: proposal.runnerVersion,
    policyFingerprint: proposal.policyFingerprint,
    dependencyDigests: [...proposal.dependencyDigests]
      .map((dep) => ({
        role: dep.role,
        moduleId: normalizeDependencyId(dep),
        sourceDigest: dep.sourceDigest,
      }))
      .sort(
        (a, b) =>
          compareStrings(a.role, b.role) ||
          compareStrings(a.moduleId, b.moduleId),
      ),
    affectedRequirements: proposal.affectedRequirements.map((req) =>
      toStrictJson({
        ...req,
        moduleId: normalizeModuleId(req.moduleId),
      }),
    ),
    capabilityChanges: proposal.capabilityChanges.map((cap) =>
      toStrictJson({
        ...cap,
        moduleId: normalizeModuleId(cap.moduleId),
      }),
    ),
    proposedImplementationEdits: proposal.proposedImplementationEdits.map(
      (edit) =>
        toStrictJson({
          moduleId: normalizeModuleId(edit.moduleId),
          ...(edit.baseSourceDigest !== undefined
            ? { baseSourceDigest: edit.baseSourceDigest }
            : {}),
          proposedSourceDigest: edit.proposedSourceDigest,
          ...(edit.summary !== undefined ? { summary: edit.summary } : {}),
          ...(edit.imports !== undefined ? { imports: edit.imports } : {}),
        }),
    ),
    proposedRequirementEdits: proposal.proposedRequirementEdits.map((edit) =>
      toStrictJson({
        moduleId: normalizeModuleId(edit.moduleId),
        ...(edit.requirementId !== undefined
          ? { requirementId: edit.requirementId }
          : {}),
        ...(edit.baseSourceDigest !== undefined
          ? { baseSourceDigest: edit.baseSourceDigest }
          : {}),
        proposedSourceDigest: edit.proposedSourceDigest,
        rationale: edit.rationale,
        autoApply: edit.autoApply,
      }),
    ),
  };

  if (proposal.distinguishingWitness !== undefined) {
    const w = proposal.distinguishingWitness;
    payload.distinguishingWitness = {
      caseId: w.caseId,
      ...(w.args !== undefined
        ? { args: w.args.map(typedValueToCanonicalJson) }
        : {}),
      left: outcomeToCanonicalJson(w.left),
      right: outcomeToCanonicalJson(w.right),
      ...(w.source !== undefined ? { source: w.source } : {}),
      ...(w.note !== undefined ? { note: w.note } : {}),
    };
  }
  if (proposal.ownerQuestion !== undefined) {
    payload.ownerQuestion = proposal.ownerQuestion;
  }
  if (proposal.ownerAnswer !== undefined) {
    payload.ownerAnswer = toStrictJson(proposal.ownerAnswer);
  }

  return `${SEMANTIC_REVIEW_PROPOSAL_DIGEST_PREFIX}${sha256(canonicalJson(payload))}`;
}

/**
 * Helper to create a `SemanticDistinguishingWitness` from a comparison row and
 * optional case arguments.
 */
export function distinguishingWitnessFromRow(
  row: SemanticRow,
  options?: {
    readonly args?: readonly SemanticTypedValue[] | undefined;
    readonly source?: "supplied" | "generated" | undefined;
    readonly note?: string | undefined;
  },
): SemanticDistinguishingWitness {
  return deepFreezeClone({
    caseId: row.caseId,
    ...(options?.args !== undefined ? { args: options.args } : {}),
    left: row.left,
    right: row.right,
    ...(options?.source !== undefined ? { source: options.source } : {}),
    ...(options?.note !== undefined ? { note: options.note } : {}),
  });
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

function collectDependencyDigests(params: {
  readonly baseGraph?: CapturedGraph | undefined;
  readonly candidateGraph?: CapturedGraph | undefined;
  readonly explicitDependencies?: readonly SemanticDependencyDigest[] | undefined;
  readonly editedModuleIds: ReadonlySet<string>;
}): readonly SemanticDependencyDigest[] {
  const byKey = new Map<string, SemanticDependencyDigest>();

  if (params.baseGraph !== undefined) {
    for (const mod of params.baseGraph.modules) {
      const normalizedId = normalizeModuleId(mod.moduleId);
      if (params.editedModuleIds.has(normalizedId)) {
        continue;
      }
      const entry: SemanticDependencyDigest = {
        moduleId: normalizedId,
        sourceDigest: mod.sourceDigest,
        role: "module",
      };
      byKey.set(dependencyKey(entry), entry);
    }
    for (const prelude of params.baseGraph.preludes) {
      const entry: SemanticDependencyDigest = {
        moduleId: prelude.id,
        sourceDigest: prelude.digest,
        role: "prelude",
      };
      byKey.set(dependencyKey(entry), entry);
    }
  }

  if (params.explicitDependencies !== undefined) {
    for (const raw of params.explicitDependencies) {
      const normalizedId = normalizeDependencyId(raw);
      if (raw.role === "module" && params.editedModuleIds.has(normalizedId)) {
        continue;
      }
      const entry: SemanticDependencyDigest = {
        moduleId: normalizedId,
        sourceDigest: raw.sourceDigest,
        role: raw.role,
      };
      const key = dependencyKey(entry);
      const existing = byKey.get(key);
      if (existing !== undefined && existing.sourceDigest !== entry.sourceDigest) {
        throw new SemanticReviewError({
          code: "semantic/altered-dependency",
          message: `Conflicting digest for ${entry.role} dependency "${entry.moduleId}"`,
          issues: [
            {
              code: "semantic/altered-dependency",
              path: `dependencyDigests.${entry.moduleId}`,
              message: `Conflicting digest for ${entry.role} dependency "${entry.moduleId}"`,
            },
          ],
        });
      }
      byKey.set(key, entry);
    }
  }

  // If both baseGraph and candidateGraph are provided, verify unedited
  // transitive dependencies did not silently drift in the candidate graph.
  if (params.baseGraph !== undefined && params.candidateGraph !== undefined) {
    const candidateModules = new Map(
      params.candidateGraph.modules.map((m) => [
        normalizeModuleId(m.moduleId),
        m.sourceDigest,
      ]),
    );
    const candidatePreludes = new Map(
      params.candidateGraph.preludes.map((p) => [p.id, p.digest]),
    );

    for (const dep of byKey.values()) {
      const candidateDigest =
        dep.role === "module"
          ? candidateModules.get(dep.moduleId)
          : candidatePreludes.get(dep.moduleId);
      if (
        candidateDigest !== undefined &&
        candidateDigest !== dep.sourceDigest
      ) {
        throw new SemanticReviewError({
          code: "semantic/altered-dependency",
          message: `Unedited ${dep.role} dependency "${dep.moduleId}" differs between base and candidate graphs`,
          issues: [
            {
              code: "semantic/altered-dependency",
              path: `dependencyDigests.${dep.moduleId}`,
              message: `Unedited ${dep.role} dependency "${dep.moduleId}" differs between base and candidate graphs`,
            },
          ],
        });
      }
    }
  }

  return [...byKey.values()].sort(
    (a, b) =>
      compareStrings(a.role, b.role) || compareStrings(a.moduleId, b.moduleId),
  );
}

/**
 * Build a read-only, content-addressed `SemanticReviewProposal` from a
 * completed behavioral comparison and candidate implementation edits.
 *
 * Rejects:
 * - incomplete/inconclusive comparisons or mismatched comparison evidence
 *   (`semantic/mismatched-evidence`),
 * - stale base/candidate graphs or base source digests (`semantic/stale-proposal`),
 * - unedited transitive dependency drift (`semantic/altered-dependency`),
 * - any attempt to edit a requirement/test module inside
 *   `proposedImplementationEdits` (`semantic/requirement-rewrite-rejected`).
 */
export function buildReviewProposal(
  input: BuildReviewProposalInput,
): SemanticReviewProposal {
  if (!isPlainObject(input)) {
    throw new SemanticReviewError({
      code: "semantic/invalid-proposal",
      message: "Expected review proposal input object",
      issues: [
        {
          code: "semantic/invalid-proposal",
          path: "input",
          message: "Expected review proposal input object",
        },
      ],
    });
  }

  if (
    !Array.isArray(input.proposedImplementationEdits) ||
    input.proposedImplementationEdits.length === 0
  ) {
    throw new SemanticReviewError({
      code: "semantic/invalid-proposal",
      message: "proposedImplementationEdits must contain at least one edit",
      issues: [
        {
          code: "semantic/invalid-proposal",
          path: "proposedImplementationEdits",
          message: "Expected at least one implementation edit",
        },
      ],
    });
  }

  if (!Array.isArray(input.cases) || input.cases.length === 0) {
    throw new SemanticReviewError({
      code: "semantic/invalid-proposal",
      message: "cases must contain at least one typed case",
      issues: [
        {
          code: "semantic/invalid-proposal",
          path: "cases",
          message: "Expected at least one typed case",
        },
      ],
    });
  }

  // Validate base/candidate graph handles match provided graphs.
  if (input.baseGraph !== undefined) {
    if (
      input.baseGraph.graphDigest !== input.base.graphDigest ||
      input.baseGraph.profileDigest !== input.base.profileDigest
    ) {
      throw new SemanticReviewError({
        code: "semantic/stale-proposal",
        message: "baseGraph digests do not match base revision handle",
        issues: [
          {
            code: "semantic/stale-proposal",
            path: "base",
            message: "baseGraph digests do not match base revision handle",
          },
        ],
      });
    }
  }
  if (input.candidateGraph !== undefined) {
    if (
      input.candidateGraph.graphDigest !== input.candidate.graphDigest ||
      input.candidateGraph.profileDigest !== input.candidate.profileDigest
    ) {
      throw new SemanticReviewError({
        code: "semantic/stale-proposal",
        message: "candidateGraph digests do not match candidate revision handle",
        issues: [
          {
            code: "semantic/stale-proposal",
            path: "candidate",
            message:
              "candidateGraph digests do not match candidate revision handle",
          },
        ],
      });
    }
  }

  // Validate comparison evidence matches base, candidate, observation, and corpus.
  const cmp = input.comparison;
  if (cmp.status !== "complete") {
    throw new SemanticReviewError({
      code: "semantic/mismatched-evidence",
      message: `Cannot build review proposal from ${cmp.status} comparison report`,
      issues: [
        {
          code: "semantic/mismatched-evidence",
          path: "comparison.status",
          message: `Expected complete comparison report, received "${cmp.status}"`,
        },
      ],
    });
  }

  if (
    cmp.left.graphDigest !== input.base.graphDigest ||
    cmp.left.profileDigest !== input.base.profileDigest ||
    cmp.right.graphDigest !== input.candidate.graphDigest ||
    cmp.right.profileDigest !== input.candidate.profileDigest ||
    normalizeModuleId(cmp.observation.moduleId) !==
      normalizeModuleId(input.observation.moduleId) ||
    cmp.observation.exportName !== input.observation.exportName
  ) {
    throw new SemanticReviewError({
      code: "semantic/mismatched-evidence",
      message:
        "Comparison report does not match proposal base, candidate, and observation",
      issues: [
        {
          code: "semantic/mismatched-evidence",
          path: "comparison",
          message:
            "Comparison report left/right handles or observation do not match proposal inputs",
        },
      ],
    });
  }

  const recomputedComparisonDigest = computeComparisonDigest({
    left: input.base,
    right: input.candidate,
    observation: cmp.observation,
    cases: input.cases,
    scope: cmp.scope,
    runnerVersion: cmp.runnerVersion,
    effectiveLimits: cmp.effectiveLimits,
    ...(cmp.generationOptions !== undefined
      ? { generationOptions: cmp.generationOptions }
      : {}),
  });
  if (recomputedComparisonDigest !== cmp.comparisonDigest) {
    throw new SemanticReviewError({
      code: "semantic/mismatched-evidence",
      message:
        "Comparison digest does not match supplied cases, handles, observation, and limits",
      issues: [
        {
          code: "semantic/mismatched-evidence",
          path: "comparison.comparisonDigest",
          message:
            "Comparison digest mismatch against supplied corpus and comparison parameters",
        },
      ],
    });
  }

  // Build normalized requirement/test module guard set.
  const requirementModuleSet = new Set<string>();
  for (const id of input.requirementModuleIds ?? []) {
    requirementModuleSet.add(normalizeModuleId(id));
  }
  const affectedRequirements: SemanticAffectedRequirement[] = (
    input.affectedRequirements ?? []
  ).map((req) => {
    const normalizedModuleId = normalizeModuleId(req.moduleId);
    requirementModuleSet.add(normalizedModuleId);
    return {
      ...req,
      moduleId: normalizedModuleId,
    };
  });
  const proposedRequirementEdits: SemanticProposedRequirementEdit[] = (
    input.proposedRequirementEdits ?? []
  ).map((edit) => {
    const normalizedModuleId = normalizeModuleId(edit.moduleId);
    requirementModuleSet.add(normalizedModuleId);
    return {
      moduleId: normalizedModuleId,
      ...(edit.requirementId !== undefined
        ? { requirementId: edit.requirementId }
        : {}),
      ...(edit.baseSourceDigest !== undefined
        ? { baseSourceDigest: edit.baseSourceDigest }
        : {}),
      proposedSourceDigest: computeSourceDigest(edit.proposedSource),
      proposedSource: edit.proposedSource,
      rationale: edit.rationale,
      autoApply: false,
    };
  });

  // Validate implementation edits and reject any silent requirement/test rewrite.
  const baseModulesById = new Map(
    (input.baseGraph?.modules ?? []).map((m) => [
      normalizeModuleId(m.moduleId),
      m,
    ]),
  );
  const seenEditedModuleIds = new Set<string>();
  const proposedImplementationEdits: SemanticProposedEdit[] = [];

  for (let i = 0; i < input.proposedImplementationEdits.length; i++) {
    const rawEdit = input.proposedImplementationEdits[i]!;
    const normalizedId = normalizeModuleId(rawEdit.moduleId);

    if (seenEditedModuleIds.has(normalizedId)) {
      throw new SemanticReviewError({
        code: "semantic/invalid-proposal",
        message: `Duplicate implementation edit for module "${normalizedId}"`,
        issues: [
          {
            code: "semantic/invalid-proposal",
            path: `proposedImplementationEdits[${i}].moduleId`,
            message: `Duplicate implementation edit for module "${normalizedId}"`,
          },
        ],
      });
    }
    seenEditedModuleIds.add(normalizedId);

    if (
      requirementModuleSet.has(normalizedId) ||
      isRequirementOrTestModuleId(normalizedId)
    ) {
      throw new SemanticReviewError({
        code: "semantic/requirement-rewrite-rejected",
        message:
          `Module "${normalizedId}" is a requirement/test module and cannot be ` +
          `mutated inside proposedImplementationEdits; use proposedRequirementEdits instead`,
        issues: [
          {
            code: "semantic/requirement-rewrite-rejected",
            path: `proposedImplementationEdits[${i}].moduleId`,
            message: `Silent requirement rewrite rejected for module "${normalizedId}"`,
          },
        ],
      });
    }

    const baseMod = baseModulesById.get(normalizedId);
    if (
      baseMod !== undefined &&
      rawEdit.baseSourceDigest !== undefined &&
      rawEdit.baseSourceDigest !== baseMod.sourceDigest
    ) {
      throw new SemanticReviewError({
        code: "semantic/stale-proposal",
        message: `baseSourceDigest for "${normalizedId}" does not match pinned base graph`,
        issues: [
          {
            code: "semantic/stale-proposal",
            path: `proposedImplementationEdits[${i}].baseSourceDigest`,
            message: `Stale baseSourceDigest for module "${normalizedId}"`,
          },
        ],
      });
    }

    const baseSourceDigest = rawEdit.baseSourceDigest ?? baseMod?.sourceDigest;
    proposedImplementationEdits.push({
      moduleId: normalizedId,
      ...(baseSourceDigest !== undefined ? { baseSourceDigest } : {}),
      proposedSourceDigest: computeSourceDigest(rawEdit.proposedSource),
      proposedSource: rawEdit.proposedSource,
      ...(rawEdit.summary !== undefined ? { summary: rawEdit.summary } : {}),
      ...(rawEdit.imports !== undefined ? { imports: rawEdit.imports } : {}),
    });
  }

  // Validate distinguishing witness args if supplied.
  if (input.distinguishingWitness?.args !== undefined) {
    for (let i = 0; i < input.distinguishingWitness.args.length; i++) {
      const argRes = validateTypedValue(
        input.distinguishingWitness.args[i],
        `distinguishingWitness.args[${i}]`,
      );
      if (!argRes.ok) {
        throw new SemanticReviewError({
          code: "semantic/invalid-proposal",
          message: `Invalid distinguishing witness argument at index ${i}`,
          issues: argRes.issues.map((issue) => ({
            code: "semantic/invalid-proposal",
            path: issue.path,
            message: issue.message,
          })),
        });
      }
    }
  }

  const dependencyDigests = collectDependencyDigests({
    baseGraph: input.baseGraph,
    candidateGraph: input.candidateGraph,
    explicitDependencies: input.dependencyDigests,
    editedModuleIds: seenEditedModuleIds,
  });

  const corpusDigest = computeCorpusDigest(input.cases);
  const policyFingerprint =
    input.policyFingerprint ??
    computePolicyFingerprint({
      baseProfileDigest: input.base.profileDigest,
      candidateProfileDigest: input.candidate.profileDigest,
      ...(input.policyMetadata !== undefined
        ? { policyMetadata: input.policyMetadata }
        : {}),
    });

  const capabilityChanges: SemanticCapabilityChange[] = (
    input.capabilityChanges ?? []
  ).map((cap) => ({
    ...cap,
    moduleId: normalizeModuleId(cap.moduleId),
  }));

  const proposalBody: Omit<SemanticReviewProposal, "proposalDigest"> = {
    version: SEMANTIC_REVIEW_PROPOSAL_VERSION,
    base: {
      id: input.base.id,
      graphDigest: input.base.graphDigest,
      profileDigest: input.base.profileDigest,
    },
    candidate: {
      id: input.candidate.id,
      graphDigest: input.candidate.graphDigest,
      profileDigest: input.candidate.profileDigest,
    },
    observation: {
      moduleId: normalizeModuleId(input.observation.moduleId),
      exportName: input.observation.exportName,
    },
    corpusDigest,
    comparisonDigest: cmp.comparisonDigest,
    comparisonSummary: {
      scope: cmp.scope,
      status: cmp.status,
      total: cmp.total,
      equal: cmp.equal,
      changed: cmp.changed,
      unavailable: cmp.unavailable,
      truncated: cmp.truncated,
      coverageNote: cmp.coverageNote,
    },
    runnerVersion: cmp.runnerVersion,
    policyFingerprint,
    dependencyDigests,
    ...(input.distinguishingWitness !== undefined
      ? { distinguishingWitness: input.distinguishingWitness }
      : {}),
    affectedRequirements,
    capabilityChanges,
    proposedImplementationEdits,
    proposedRequirementEdits,
    ...(input.ownerQuestion !== undefined
      ? { ownerQuestion: input.ownerQuestion }
      : {}),
    ...(input.ownerAnswer !== undefined
      ? { ownerAnswer: input.ownerAnswer }
      : {}),
    exportOnly: true,
    transactionHandoff: DEFAULT_TRANSACTION_HANDOFF_NOTE,
  };

  const proposalDigest = computeProposalDigest(proposalBody);

  return deepFreezeClone({
    ...proposalBody,
    proposalDigest,
  });
}

// ---------------------------------------------------------------------------
// Revalidator (stale-proposal, evidence, dependency, requirement-rewrite gates)
// ---------------------------------------------------------------------------

/**
 * Revalidate a `SemanticReviewProposal` against the current live base/candidate
 * heads, transitive dependencies, comparison evidence, and requirement-separation
 * invariants.
 *
 * Strictly read-only — never mutates any store, branch, or file.
 */
export function validateReviewProposal(
  proposal: SemanticReviewProposal,
  currentContext: SemanticReviewValidationContext,
): SemanticReviewValidationResult {
  const issues: SemanticReviewValidationIssue[] = [];

  if (!isPlainObject(proposal)) {
    return {
      ok: false,
      issues: [
        {
          code: "semantic/invalid-proposal",
          path: "proposal",
          message: "Expected review proposal object",
        },
      ],
    };
  }

  if (proposal.version !== SEMANTIC_REVIEW_PROPOSAL_VERSION) {
    issues.push({
      code: "semantic/invalid-proposal",
      path: "version",
      message: `Unsupported proposal version ${String(proposal.version)} (expected ${SEMANTIC_REVIEW_PROPOSAL_VERSION})`,
    });
  }

  if (proposal.exportOnly !== true) {
    issues.push({
      code: "semantic/invalid-proposal",
      path: "exportOnly",
      message: "Review proposals must be strictly read-only (`exportOnly: true`)",
    });
  }

  if (
    !Array.isArray(proposal.proposedImplementationEdits) ||
    proposal.proposedImplementationEdits.length === 0
  ) {
    issues.push({
      code: "semantic/invalid-proposal",
      path: "proposedImplementationEdits",
      message: "Proposal must contain at least one implementation edit",
    });
  }

  // 1. Verify requirement-edit separation & reject silent requirement rewrites.
  const requirementModuleSet = new Set<string>();
  for (const id of currentContext.requirementModuleIds ?? []) {
    requirementModuleSet.add(normalizeModuleId(id));
  }
  for (const req of proposal.affectedRequirements ?? []) {
    requirementModuleSet.add(normalizeModuleId(req.moduleId));
  }
  for (let i = 0; i < (proposal.proposedRequirementEdits ?? []).length; i++) {
    const reqEdit = proposal.proposedRequirementEdits[i]!;
    requirementModuleSet.add(normalizeModuleId(reqEdit.moduleId));
    if (reqEdit.autoApply !== false) {
      issues.push({
        code: "semantic/requirement-rewrite-rejected",
        path: `proposedRequirementEdits[${i}].autoApply`,
        message: `Requirement edit for "${reqEdit.moduleId}" must have autoApply: false`,
      });
    }
    if (
      computeSourceDigest(reqEdit.proposedSource) !==
      reqEdit.proposedSourceDigest
    ) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: `proposedRequirementEdits[${i}].proposedSourceDigest`,
        message: `Proposed requirement edit digest mismatch for "${reqEdit.moduleId}"`,
      });
    }
  }

  const seenEditedIds = new Set<string>();
  for (let i = 0; i < (proposal.proposedImplementationEdits ?? []).length; i++) {
    const edit = proposal.proposedImplementationEdits[i]!;
    const normalizedId = normalizeModuleId(edit.moduleId);
    if (seenEditedIds.has(normalizedId)) {
      issues.push({
        code: "semantic/invalid-proposal",
        path: `proposedImplementationEdits[${i}].moduleId`,
        message: `Duplicate implementation edit for "${normalizedId}"`,
      });
    }
    seenEditedIds.add(normalizedId);

    if (
      requirementModuleSet.has(normalizedId) ||
      isRequirementOrTestModuleId(normalizedId)
    ) {
      issues.push({
        code: "semantic/requirement-rewrite-rejected",
        path: `proposedImplementationEdits[${i}].moduleId`,
        message:
          `Rejected silent requirement/test rewrite for module "${normalizedId}" ` +
          `inside proposedImplementationEdits`,
      });
    }

    if (computeSourceDigest(edit.proposedSource) !== edit.proposedSourceDigest) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: `proposedImplementationEdits[${i}].proposedSourceDigest`,
        message: `Proposed implementation edit digest mismatch for "${normalizedId}"`,
      });
    }
  }

  // 2. Verify proposalDigest integrity.
  try {
    const { proposalDigest: recordedDigest, ...body } = proposal;
    const expectedDigest = computeProposalDigest(body);
    if (recordedDigest !== expectedDigest) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: "proposalDigest",
        message: "Proposal digest does not match canonical proposal contents",
      });
    }
  } catch (err) {
    issues.push({
      code: "semantic/invalid-proposal",
      path: "proposalDigest",
      message: `Failed to compute canonical proposal digest: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 3. Revalidate base and candidate heads (`graphDigest` + `profileDigest`).
  const currentBaseDigests = extractDigests(currentContext.currentBase);
  if (proposal.base.graphDigest !== currentBaseDigests.graphDigest) {
    issues.push({
      code: "semantic/stale-proposal",
      path: "base.graphDigest",
      message:
        `Stale proposal: base graphDigest (${proposal.base.graphDigest}) ` +
        `does not match current base (${currentBaseDigests.graphDigest})`,
    });
  }
  if (proposal.base.profileDigest !== currentBaseDigests.profileDigest) {
    issues.push({
      code: "semantic/stale-proposal",
      path: "base.profileDigest",
      message:
        `Stale proposal: base profileDigest (${proposal.base.profileDigest}) ` +
        `does not match current base (${currentBaseDigests.profileDigest})`,
    });
  }

  if (currentContext.currentCandidate !== undefined) {
    const currentCandidateDigests = extractDigests(
      currentContext.currentCandidate,
    );
    if (
      proposal.candidate.graphDigest !== currentCandidateDigests.graphDigest
    ) {
      issues.push({
        code: "semantic/stale-proposal",
        path: "candidate.graphDigest",
        message:
          `Stale proposal: candidate graphDigest (${proposal.candidate.graphDigest}) ` +
          `does not match current candidate (${currentCandidateDigests.graphDigest})`,
      });
    }
    if (
      proposal.candidate.profileDigest !==
      currentCandidateDigests.profileDigest
    ) {
      issues.push({
        code: "semantic/stale-proposal",
        path: "candidate.profileDigest",
        message:
          `Stale proposal: candidate profileDigest (${proposal.candidate.profileDigest}) ` +
          `does not match current candidate (${currentCandidateDigests.profileDigest})`,
      });
    }
  }

  const baseGraph = isCapturedGraph(currentContext.currentBase)
    ? currentContext.currentBase
    : currentContext.currentBaseGraph;

  if (baseGraph !== undefined) {
    const baseModulesById = new Map(
      baseGraph.modules.map((m) => [normalizeModuleId(m.moduleId), m]),
    );
    for (let i = 0; i < (proposal.proposedImplementationEdits ?? []).length; i++) {
      const edit = proposal.proposedImplementationEdits[i]!;
      if (edit.baseSourceDigest === undefined) continue;
      const normalizedId = normalizeModuleId(edit.moduleId);
      const currentMod = baseModulesById.get(normalizedId);
      if (
        currentMod === undefined ||
        currentMod.sourceDigest !== edit.baseSourceDigest
      ) {
        issues.push({
          code: "semantic/stale-proposal",
          path: `proposedImplementationEdits[${i}].baseSourceDigest`,
          message: `Stale base source for edited module "${normalizedId}"`,
        });
      }
    }
  }

  // 4. Revalidate transitive dependency digests.
  const currentDepsByKey = new Map<string, SemanticDependencyDigest>();
  if (baseGraph !== undefined) {
    for (const mod of baseGraph.modules) {
      const normalizedId = normalizeModuleId(mod.moduleId);
      if (seenEditedIds.has(normalizedId)) continue;
      const dep: SemanticDependencyDigest = {
        moduleId: normalizedId,
        sourceDigest: mod.sourceDigest,
        role: "module",
      };
      currentDepsByKey.set(dependencyKey(dep), dep);
    }
    for (const prelude of baseGraph.preludes) {
      const dep: SemanticDependencyDigest = {
        moduleId: prelude.id,
        sourceDigest: prelude.digest,
        role: "prelude",
      };
      currentDepsByKey.set(dependencyKey(dep), dep);
    }
  }
  if (currentContext.currentDependencyDigests !== undefined) {
    for (const raw of currentContext.currentDependencyDigests) {
      const normalizedId = normalizeDependencyId(raw);
      const dep: SemanticDependencyDigest = {
        moduleId: normalizedId,
        sourceDigest: raw.sourceDigest,
        role: raw.role,
      };
      currentDepsByKey.set(dependencyKey(dep), dep);
    }
  }

  if (currentDepsByKey.size > 0) {
    const pinnedDepKeys = new Set<string>();
    for (const pinned of proposal.dependencyDigests ?? []) {
      const key = dependencyKey(pinned);
      pinnedDepKeys.add(key);
      const current = currentDepsByKey.get(key);
      if (current === undefined) {
        issues.push({
          code: "semantic/altered-dependency",
          path: `dependencyDigests.${pinned.moduleId}`,
          message: `Pinned ${pinned.role} dependency "${pinned.moduleId}" is missing in current context`,
        });
      } else if (current.sourceDigest !== pinned.sourceDigest) {
        issues.push({
          code: "semantic/altered-dependency",
          path: `dependencyDigests.${pinned.moduleId}`,
          message:
            `Altered ${pinned.role} dependency "${pinned.moduleId}": ` +
            `pinned ${pinned.sourceDigest}, current ${current.sourceDigest}`,
        });
      }
    }

    // If the caller supplied a current base graph or explicit dependency set,
    // detect newly introduced or omitted unpinned dependencies too.
    for (const [key, current] of currentDepsByKey.entries()) {
      if (!pinnedDepKeys.has(key)) {
        issues.push({
          code: "semantic/altered-dependency",
          path: `dependencyDigests.${current.moduleId}`,
          message: `Unpinned ${current.role} dependency "${current.moduleId}" appeared in current context`,
        });
      }
    }
  }

  // Also check candidateGraph unedited dependencies if supplied.
  const candidateGraph =
    currentContext.currentCandidate !== undefined &&
    isCapturedGraph(currentContext.currentCandidate)
      ? currentContext.currentCandidate
      : currentContext.currentCandidateGraph;
  if (candidateGraph !== undefined) {
    const candModules = new Map(
      candidateGraph.modules.map((m) => [
        normalizeModuleId(m.moduleId),
        m.sourceDigest,
      ]),
    );
    const candPreludes = new Map(
      candidateGraph.preludes.map((p) => [p.id, p.digest]),
    );
    for (let i = 0; i < (proposal.proposedImplementationEdits ?? []).length; i++) {
      const edit = proposal.proposedImplementationEdits[i]!;
      const normalizedId = normalizeModuleId(edit.moduleId);
      const candDigest = candModules.get(normalizedId);
      if (candDigest === undefined) {
        issues.push({
          code: "semantic/mismatched-evidence",
          path: `proposedImplementationEdits[${i}].moduleId`,
          message: `Edited module "${normalizedId}" is not present in current candidate graph`,
        });
      } else if (candDigest !== edit.proposedSourceDigest) {
        issues.push({
          code: "semantic/mismatched-evidence",
          path: `proposedImplementationEdits[${i}].proposedSourceDigest`,
          message:
            `Proposed implementation edit for "${normalizedId}" does not match ` +
            `current candidate graph (edit ${edit.proposedSourceDigest}, candidate ${candDigest})`,
        });
      }
    }
    for (const pinned of proposal.dependencyDigests ?? []) {
      const normalizedId = normalizeDependencyId(pinned);
      const candDigest =
        pinned.role === "module"
          ? candModules.get(normalizedId)
          : candPreludes.get(normalizedId);
      if (candDigest !== undefined && candDigest !== pinned.sourceDigest) {
        issues.push({
          code: "semantic/altered-dependency",
          path: `candidate.dependencyDigests.${normalizedId}`,
          message:
            `Candidate graph altered unedited ${pinned.role} dependency "${normalizedId}"`,
        });
      }
    }
  }

  // 5. Revalidate comparison evidence, corpus, runner version, and policy fingerprint.
  const requireComplete = currentContext.requireCompleteComparison ?? true;
  if (requireComplete && proposal.comparisonSummary.status !== "complete") {
    issues.push({
      code: "semantic/mismatched-evidence",
      path: "comparisonSummary.status",
      message: `Comparison evidence is "${proposal.comparisonSummary.status}" (must be "complete")`,
    });
  }

  if (currentContext.expectedComparisonDigest !== undefined) {
    if (proposal.comparisonDigest !== currentContext.expectedComparisonDigest) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: "comparisonDigest",
        message:
          `Comparison digest (${proposal.comparisonDigest}) does not match ` +
          `expected (${currentContext.expectedComparisonDigest})`,
      });
    }
  }

  if (currentContext.currentComparison !== undefined) {
    const cmp = currentContext.currentComparison;
    if (cmp.comparisonDigest !== proposal.comparisonDigest) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: "comparisonDigest",
        message:
          `Comparison digest (${proposal.comparisonDigest}) does not match ` +
          `current comparison (${cmp.comparisonDigest})`,
      });
    }
    if (
      cmp.left.graphDigest !== proposal.base.graphDigest ||
      cmp.left.profileDigest !== proposal.base.profileDigest ||
      cmp.right.graphDigest !== proposal.candidate.graphDigest ||
      cmp.right.profileDigest !== proposal.candidate.profileDigest
    ) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: "comparison",
        message:
          "Current comparison handles do not match proposal base and candidate",
      });
    }
    if (
      normalizeModuleId(cmp.observation.moduleId) !==
        normalizeModuleId(proposal.observation.moduleId) ||
      cmp.observation.exportName !== proposal.observation.exportName
    ) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: "observation",
        message: "Current comparison observation does not match proposal",
      });
    }
    if (cmp.runnerVersion !== proposal.runnerVersion) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: "runnerVersion",
        message: `Runner version mismatch: proposal "${proposal.runnerVersion}" vs current "${cmp.runnerVersion}"`,
      });
    }
    if (requireComplete && cmp.status !== "complete") {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: "currentComparison.status",
        message: `Current comparison status is "${cmp.status}" (must be "complete")`,
      });
    }
    if (proposal.comparisonSummary.scope !== cmp.scope) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: "comparisonSummary.scope",
        message: `Comparison summary scope "${proposal.comparisonSummary.scope}" does not match current comparison "${cmp.scope}"`,
      });
    }
    if (proposal.comparisonSummary.status !== cmp.status) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: "comparisonSummary.status",
        message: `Comparison summary status "${proposal.comparisonSummary.status}" does not match current comparison "${cmp.status}"`,
      });
    }
    if (proposal.comparisonSummary.total !== cmp.total) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: "comparisonSummary.total",
        message: `Comparison summary total (${proposal.comparisonSummary.total}) does not match current comparison (${cmp.total})`,
      });
    }
    if (proposal.comparisonSummary.equal !== cmp.equal) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: "comparisonSummary.equal",
        message: `Comparison summary equal (${proposal.comparisonSummary.equal}) does not match current comparison (${cmp.equal})`,
      });
    }
    if (proposal.comparisonSummary.changed !== cmp.changed) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: "comparisonSummary.changed",
        message: `Comparison summary changed (${proposal.comparisonSummary.changed}) does not match current comparison (${cmp.changed})`,
      });
    }
    if (proposal.comparisonSummary.unavailable !== cmp.unavailable) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: "comparisonSummary.unavailable",
        message: `Comparison summary unavailable (${proposal.comparisonSummary.unavailable}) does not match current comparison (${cmp.unavailable})`,
      });
    }
    if (proposal.comparisonSummary.truncated !== cmp.truncated) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: "comparisonSummary.truncated",
        message: `Comparison summary truncated (${String(proposal.comparisonSummary.truncated)}) does not match current comparison (${String(cmp.truncated)})`,
      });
    }
    if (proposal.distinguishingWitness !== undefined) {
      const w = proposal.distinguishingWitness;
      const matchedRow = cmp.witnesses.find((row) => row.caseId === w.caseId);
      if (matchedRow === undefined) {
        issues.push({
          code: "semantic/mismatched-evidence",
          path: "distinguishingWitness.caseId",
          message: `Distinguishing witness case "${w.caseId}" was not found in current comparison`,
        });
      } else {
        const expectedLeft = canonicalJson(outcomeToCanonicalJson(matchedRow.left));
        const actualLeft = canonicalJson(outcomeToCanonicalJson(w.left));
        if (actualLeft !== expectedLeft) {
          issues.push({
            code: "semantic/mismatched-evidence",
            path: "distinguishingWitness.left",
            message: `Distinguishing witness left outcome for "${w.caseId}" does not match current comparison`,
          });
        }
        const expectedRight = canonicalJson(outcomeToCanonicalJson(matchedRow.right));
        const actualRight = canonicalJson(outcomeToCanonicalJson(w.right));
        if (actualRight !== expectedRight) {
          issues.push({
            code: "semantic/mismatched-evidence",
            path: "distinguishingWitness.right",
            message: `Distinguishing witness right outcome for "${w.caseId}" does not match current comparison`,
          });
        }
      }
    }
  }

  if (currentContext.currentCases !== undefined) {
    const actualCorpusDigest = computeCorpusDigest(currentContext.currentCases);
    if (actualCorpusDigest !== proposal.corpusDigest) {
      issues.push({
        code: "semantic/mismatched-evidence",
        path: "corpusDigest",
        message: "Proposal corpusDigest does not match current case corpus",
      });
    }
  }

  if (
    currentContext.expectedCorpusDigest !== undefined &&
    proposal.corpusDigest !== currentContext.expectedCorpusDigest
  ) {
    issues.push({
      code: "semantic/mismatched-evidence",
      path: "corpusDigest",
      message: "Proposal corpusDigest does not match expected corpusDigest",
    });
  }

  if (
    currentContext.expectedRunnerVersion !== undefined &&
    proposal.runnerVersion !== currentContext.expectedRunnerVersion
  ) {
    issues.push({
      code: "semantic/mismatched-evidence",
      path: "runnerVersion",
      message: `Proposal runnerVersion "${proposal.runnerVersion}" does not match expected "${currentContext.expectedRunnerVersion}"`,
    });
  }

  if (
    currentContext.expectedPolicyFingerprint !== undefined &&
    proposal.policyFingerprint !== currentContext.expectedPolicyFingerprint
  ) {
    issues.push({
      code: "semantic/mismatched-evidence",
      path: "policyFingerprint",
      message:
        "Proposal policyFingerprint does not match expected policyFingerprint",
    });
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    proposalDigest: proposal.proposalDigest,
    exportOnly: true,
  };
}
