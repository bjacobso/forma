/**
 * Errors, diagnostics, and source traces.
 *
 * @module Diagnostic
 */

export {
  StepLimitExceeded,
  KernelTypeError,
  ArityError,
  FailError,
  type KernelError,
} from "./diagnostic/errors.js";

export { InferenceError, type Origin } from "./diagnostic/errors.js";
export { SurfaceInputError } from "./surface/errors.js";

// Re-export ParseError for convenience
export { ParseError } from "./reader/types.js";
export { closestName } from "./diagnostic/closest-name.js";

export {
  diagnosticFromUnknown,
  hasDiagnosticCode,
  type Diagnostic,
  type DiagnosticDetails,
  type DiagnosticDetailsMap,
  type HoleDiagnosticDetails,
  type TypedHoleBinding,
  type TypedHoleDiagnosticDetails,
  type DiagnosticTextEdit,
  type RepairConfidence,
  type RepairPlan,
  type DiagnosticPhase,
  type Span,
} from "./diagnostic/diagnostic.js";

export { DiagnosticCatalog, DiagnosticCatalogError, diagnosticCatalog, builtinDiagnosticCatalog, type DiagnosticCatalogEntry } from "./diagnostic/catalog.js";

export { authorNames } from "./diagnostic/diagnostic.js";
export { spanLocator, diagnosticLocator, type LocatedSpan, type LocatedDiagnostic } from "./diagnostic/locations.js";
export {
  computeSourceDigest,
  applyRepairPlan,
  isSafeAutoApply,
  type RepairApplyErrorCode,
  type ApplyRepairPlanResult,
} from "./diagnostic/repair.js";
