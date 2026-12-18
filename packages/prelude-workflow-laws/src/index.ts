/**
 * `@forma-language/prelude-workflow-laws`
 *
 * Dual-manifest Forma verification prelude package providing the
 * `workflow-laws.lisp` finite workflow safety-law DSL, browser-safe embedded
 * source, bounded fixed-point exploration, and an Effect 4 service Layer.
 *
 * @module @forma-language/prelude-workflow-laws
 */

import {
  exploreWorkflowModel,
  parseWorkflowModelFromSource,
  replayWorkflowModel,
  verifyWorkflowSource,
} from "./bounded-explorer.js";
import {
  WorkflowLawsPreludeLayer,
  WorkflowLawsPreludeService,
  bootstrapWorkflowLawsPreludes,
} from "./layer.js";
import { preludeSource } from "./prelude-source.js";

export { preludeSource } from "./prelude-source.js";

export {
  bootstrapWorkflowLawsPreludes,
  WorkflowLawsPreludeService,
  WorkflowLawsPreludeLayer,
  type WorkflowLawsPreludeServiceShape,
} from "./layer.js";

export {
  DEFAULT_TRUSTED_COMPONENTS,
  MODEL_HASH_VERSION,
  SOURCE_HASH_VERSION,
  SUPPORTED_DECIDABLE_OPS,
  TRANSITION_SEMANTICS_VERSION,
  bootstrapWorkflowLawsPrelude,
  canonicalizeState,
  defaultVerificationTrustAccount,
  exploreWorkflowModel,
  parseWorkflowExpr,
  parseWorkflowModelFromSource,
  replayWorkflowModel,
  toVerificationEvidencePayload,
  verifyWorkflowSource,
  type BoundedExplorationBounds,
  type BoundedExplorationOptions,
  type BoundedExplorationStats,
  type BoundedVerificationReport,
  type BoundedVerificationVerdict,
  type CounterexampleStep,
  type CounterexampleTrace,
  type InconclusiveReason,
  type ParseWorkflowModelOptions,
  type ParseWorkflowModelResult,
  type UnreachableTransitionReport,
  type UnsupportedOperationDetail,
  type VacuousLawReport,
  type VerifyWorkflowSourceOptions,
  type WorkflowLawSpec,
  type WorkflowBinding,
  type WorkflowEvent,
  type WorkflowObservation,
  type WorkflowProposal,
  type WorkflowModelSpec,
  type WorkflowParamBinding,
  type WorkflowTransitionSpec,
  type WorkflowValue,
} from "./bounded-explorer.js";

export type {
  BootstrapOptions,
  BootstrappedPrelude,
} from "@forma-language/core/descriptor";

/** RFC 0020 Forma package manifest for `@forma-language/prelude-workflow-laws`. */
export const formaManifest = {
  name: "@forma-language/prelude-workflow-laws",
  version: "0.3.0",
  exports: {
    ".": "./src/prelude.lisp",
  },
  prelude: "./src/prelude.lisp",
} as const;

export type WorkflowLawsFormaManifest = typeof formaManifest;

/**
 * `FormaPreludePackage`-shaped descriptor for `@forma-language/prelude-workflow-laws`.
 */
export const workflowLawsPrelude = {
  name: "@forma-language/prelude-workflow-laws",
  slug: "workflow-laws",
  version: formaManifest.version,
  description:
    "Forma workflow-laws verification prelude: finite workflow safety laws and bounded fixed-point exploration.",
  formaManifest,
  sources: {
    "workflow-laws.lisp": preludeSource,
  },
  bootstrapOrder: ["workflow-laws.lisp"] as const,
  layer: WorkflowLawsPreludeLayer,
  service: WorkflowLawsPreludeService,
  bootstrap: bootstrapWorkflowLawsPreludes,
  exploreWorkflowModel,
  parseWorkflowModelFromSource,
  replayWorkflowModel,
  verifyWorkflowSource,
} as const;
