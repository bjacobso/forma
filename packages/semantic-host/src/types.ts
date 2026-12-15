import type { PackageTable } from "@forma-language/core/modules";
import type { LanguageHost as BaseHost, Diagnostic, SourceDocument, Span, EditScript, SyntaxIdentity } from "@forma-language/host/types";
import type {
  SemanticCase,
  SemanticCompareReport,
  SemanticComparisonScope,
  SemanticErrorCode,
  SemanticGenerationOptions,
  SemanticLimits,
  SemanticObservation,
  SemanticRevisionHandle,
} from "@forma-language/semantic";
import type { SemanticDistinguishReport } from "@forma-language/semantic";
import type { SemanticValueDomain } from "@forma-language/semantic";
import type {
  ProposedRequirementEditInput,
  SemanticAffectedRequirement,
  SemanticCapabilityChange,
  SemanticOwnerAnswer,
  SemanticReviewErrorCode,
  SemanticReviewProposal,
  SemanticReviewValidationResult,
} from "./semantic/review.js";
export type {
  CapturedGraph,
  SemanticCase,
  SemanticCompareReport,
  SemanticComparisonScope,
  SemanticComparisonStatus,
  SemanticErrorCode,
  SemanticGenerationOptions,
  SemanticLimits,
  SemanticObservation,
  SemanticOutcome,
  SemanticRevisionHandle,
  SemanticRow,
  SemanticTypedValue,
} from "@forma-language/semantic";
export type { SemanticDistinguishReport } from "@forma-language/semantic";
export type { SemanticValueDomain } from "@forma-language/semantic";
export type {
  ProposedRequirementEditInput,
  SemanticAffectedRequirement,
  SemanticCapabilityChange,
  SemanticOwnerAnswer,
  SemanticReviewErrorCode,
  SemanticReviewProposal,
  SemanticReviewValidationResult,
} from "./semantic/review.js";

export interface LanguageHost extends BaseHost {
  semanticPin?(request: SemanticPinRequest): Promise<SemanticPinResult>;
  semanticInspect?(request: SemanticInspectRequest): Promise<SemanticInspectResult>;
  semanticTry?(request: SemanticTryRequest): Promise<SemanticTryResult>;
  semanticCompare?(request: SemanticCompareOpRequest): Promise<SemanticCompareOpResult>;
  semanticDiscard?(request: SemanticDiscardRequest): Promise<SemanticDiscardResult>;
  semanticDistinguish?(request: SemanticDistinguishOpRequest): Promise<SemanticDistinguishOpResult>;
  semanticPropose?(request: SemanticProposeOpRequest): Promise<SemanticProposeOpResult>;
}

export interface SemanticPinRequest {
  readonly sessionId: string;
  /** Logical entry module ID to pin from the session (or explicit `modules`). */
  readonly entryModuleId: string;
  /** Optional explicit module documents to capture in place of session sources. */
  readonly modules?: readonly SourceDocument[] | undefined;
  /** Optional explicit preludes in exact load order. */
  readonly preludes?: readonly SourceDocument[] | undefined;
  /** Optional explicit package table for this pin (avoids mutating session packages). */
  readonly packages?: PackageTable | undefined;
  readonly label?: string | undefined;
  readonly limits?: Partial<SemanticLimits> | undefined;
}

export type SemanticPinResult =
  | {
      readonly ok: true;
      readonly revision: SemanticRevisionHandle;
      readonly entryModuleId: string;
      readonly moduleIds: readonly string[];
      readonly preludeIds: readonly string[];
      readonly diagnostics: readonly Diagnostic[];
    }
  | {
      readonly ok: false;
      readonly code: SemanticErrorCode;
      readonly message: string;
      readonly diagnostics: readonly Diagnostic[];
    };

export interface SemanticInspectRequest {
  readonly sessionId: string;
  readonly revision: SemanticRevisionHandle;
  /** Optional definition name, qualified name, or module filter. */
  readonly target?: string | undefined;
  /** Optional module ID to disambiguate or scope reflection. */
  readonly moduleId?: string | undefined;
  /** Optional byte budget for bounded reflection output. */
  readonly maxBytes?: number | undefined;
}

export interface SemanticInspectEvidence {
  /** Distinguishes available evidence from unavailable (unmeasured/missing) and explicitly empty. */
  readonly status: "available" | "unavailable" | "none";
  readonly kinds?: readonly string[] | undefined;
  readonly summary?: string | undefined;
}

export interface SemanticInspectDefinition {
  readonly name: string;
  readonly qualifiedName: string;
  readonly moduleId: string;
  readonly kind: string;
  readonly signature?: string | undefined;
  readonly directDependents: readonly string[];
  readonly span?: Span | undefined;
  readonly evidence: SemanticInspectEvidence;
}

export type SemanticInspectResult =
  | {
      readonly ok: true;
      readonly revision: SemanticRevisionHandle;
      readonly definitions: readonly SemanticInspectDefinition[];
      /** Present when `target` matched multiple definitions across modules. */
      readonly ambiguous?: readonly string[] | undefined;
      readonly truncated: boolean;
      readonly diagnostics: readonly Diagnostic[];
    }
  | {
      readonly ok: false;
      readonly code: SemanticErrorCode;
      readonly message: string;
      readonly diagnostics: readonly Diagnostic[];
    };

export type SemanticModuleEdit =
  | {
      readonly kind: "replace-source";
      readonly moduleId: string;
      /** Optional expected digest of the base module source; fails closed with `semantic/stale-revision` on mismatch. */
      readonly expectedSourceDigest?: string | undefined;
      readonly source: string;
    }
  | {
      readonly kind: "edit-script";
      readonly moduleId: string;
      readonly expectedSourceDigest?: string | undefined;
      readonly identity?: SyntaxIdentity | undefined;
      readonly script: EditScript;
    };

export interface SemanticTryRequest {
  readonly sessionId: string;
  readonly base: SemanticRevisionHandle;
  readonly edits: readonly SemanticModuleEdit[];
  readonly label?: string | undefined;
  readonly limits?: Partial<SemanticLimits> | undefined;
}

export type SemanticTryResult =
  | {
      readonly ok: true;
      readonly revision: SemanticRevisionHandle;
      readonly base: SemanticRevisionHandle;
      readonly modifiedModuleIds: readonly string[];
      readonly diagnostics: readonly Diagnostic[];
    }
  | {
      readonly ok: false;
      readonly code: SemanticErrorCode;
      readonly message: string;
      readonly diagnostics: readonly Diagnostic[];
    };

export interface SemanticCompareOpRequest {
  readonly sessionId: string;
  readonly left: SemanticRevisionHandle;
  readonly right: SemanticRevisionHandle;
  readonly observation: SemanticObservation;
  readonly cases: readonly SemanticCase[];
  readonly limits?: Partial<SemanticLimits> | undefined;
  readonly scope?: SemanticComparisonScope | undefined;
  readonly generationOptions?: SemanticGenerationOptions | undefined;
}

export type SemanticCompareOpResult =
  | {
      readonly ok: true;
      readonly report: SemanticCompareReport;
      readonly diagnostics: readonly Diagnostic[];
    }
  | {
      readonly ok: false;
      readonly code: SemanticErrorCode;
      readonly message: string;
      readonly diagnostics: readonly Diagnostic[];
    };

export interface SemanticDiscardRequest {
  readonly sessionId: string;
  readonly revision: SemanticRevisionHandle;
}

export type SemanticDiscardResult =
  | {
      readonly ok: true;
      readonly revisionId: string;
      readonly discarded: boolean;
      readonly diagnostics: readonly Diagnostic[];
    }
  | {
      readonly ok: false;
      readonly code: SemanticErrorCode;
      readonly message: string;
      readonly diagnostics: readonly Diagnostic[];
    };

export type SemanticArgDomain = SemanticValueDomain;

export interface SemanticDistinguishOpRequest {
  readonly sessionId: string;
  readonly left: SemanticRevisionHandle;
  readonly right: SemanticRevisionHandle;
  readonly observation: SemanticObservation;
  readonly argDomains: readonly SemanticArgDomain[];
  readonly seedCases?: readonly SemanticCase[] | undefined;
  readonly limits?: Partial<SemanticLimits> | undefined;
  readonly maxGeneratedCases?: number | undefined;
  readonly shrink?: boolean | undefined;
  readonly maxShrinkSteps?: number | undefined;
}

export type SemanticDistinguishOpResult =
  | {
      readonly ok: true;
      readonly report: SemanticDistinguishReport;
      readonly diagnostics: readonly Diagnostic[];
    }
  | {
      readonly ok: false;
      readonly code: SemanticErrorCode;
      readonly message: string;
      readonly diagnostics: readonly Diagnostic[];
    };

export type SemanticProposeErrorCode = SemanticErrorCode | SemanticReviewErrorCode;

export interface SemanticProposeOpRequest {
  readonly sessionId: string;
  readonly base: SemanticRevisionHandle;
  readonly candidate: SemanticRevisionHandle;
  /** Session-local comparison digest returned by semanticCompare. */
  readonly evidence?: string | undefined;
  /** Legacy clients may send the full report, observation and cases instead. */
  readonly observation?: SemanticObservation | undefined;
  readonly comparison?: SemanticCompareReport | undefined;
  readonly cases?: readonly SemanticCase[] | undefined;
  readonly distinguishingCaseId?: string | undefined;
  readonly affectedRequirements?: readonly SemanticAffectedRequirement[] | undefined;
  readonly proposedRequirementEdits?: readonly ProposedRequirementEditInput[] | undefined;
  readonly requirementModuleIds?: readonly string[] | undefined;
  readonly capabilityChanges?: readonly SemanticCapabilityChange[] | undefined;
  readonly ownerQuestion?: string | undefined;
  readonly ownerAnswer?: SemanticOwnerAnswer | undefined;
  /**
   * When supplied, validates this proposal against the session's live pinned
   * `base`/`candidate` graphs (export-only, zero writes) instead of building a
   * new proposal.
   */
  readonly validateProposal?: SemanticReviewProposal | undefined;
}

export type SemanticProposeOpResult =
  | {
      readonly ok: true;
      /** Present when building a new proposal; omitted in validate-only mode. */
      readonly proposal?: SemanticReviewProposal | undefined;
      readonly validation: SemanticReviewValidationResult;
      readonly diagnostics: readonly Diagnostic[];
    }
  | {
      readonly ok: false;
      readonly code: SemanticProposeErrorCode;
      readonly message: string;
      /** Present when `validateReviewProposal` rejected a proposal with structured issues. */
      readonly validation?: SemanticReviewValidationResult | undefined;
      readonly diagnostics: readonly Diagnostic[];
    };
