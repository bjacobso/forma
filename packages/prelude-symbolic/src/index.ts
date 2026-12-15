/**
 * `@forma-language/prelude-symbolic`
 *
 * Dual-manifest Forma symbolic verification prelude package providing the
 * `symbolic.lisp` prove/solve DSL, browser-safe embedded source, HM-backed
 * symbolic elaboration, canonical SMT-LIB2 emission & Z3 model parsing,
 * Forma evaluator revalidation, browser-safe finite-domain solver, and an
 * Effect 4 service Layer.
 *
 * @module @forma-language/prelude-symbolic
 */

import type { FormaPreludePackage } from "@forma-language/core/prelude-package";
import {
  SymbolicPreludeLayer,
  SymbolicPreludeService,
  bootstrapSymbolicPreludes,
} from "./layer.js";
import { preludeSource } from "./prelude-source.js";
import {
  elaborateSymbolicProgram,
  bootstrapSymbolicPrelude,
} from "./symbolic-elaborate.js";
import { emitSmtLib2, parseSmtModel } from "./symbolic-smtlib.js";
import {
  createFiniteDomainSolverAdapter,
  verifySymbolicProgram,
} from "./symbolic-runner.js";

export { preludeSource } from "./prelude-source.js";

export {
  bootstrapSymbolicPreludes,
  SymbolicPreludeService,
  SymbolicPreludeLayer,
  type SymbolicPreludeServiceShape,
} from "./layer.js";

export {
  bootstrapSymbolicPrelude,
  elaborateSymbolicProgram,
  type ElaborateSymbolicOptions,
  type ElaboratedSymbolicProgram,
} from "./symbolic-elaborate.js";

export {
  emitSmtLib2,
  parseSmtModel,
  parseSmtSExprs,
  type ParsedSmtModel,
  type SmtSExpr,
} from "./symbolic-smtlib.js";

export {
  createFiniteDomainSolverAdapter,
  flattenModelToDottedPaths,
  formatSymbolicModel,
  formatSymbolicValue,
  verifySymbolicProgram,
  type FiniteDomainSolverOptions,
  type VerifySymbolicOptions,
} from "./symbolic-runner.js";

export {
  SYMBOLIC_ABSENT,
  SYMBOLIC_SEMANTICS_VERSION,
  SYMBOLIC_SOURCE_HASH_VERSION,
  isSymbolicAbsent,
  type ContributedObligationSpec,
  type FlattenedVar,
  type HonestVerdict,
  type MissingSemantics,
  type SmtCheckSatStatus,
  type SmtSolverAdapter,
  type SmtSolverOptions,
  type SmtSolverResponse,
  type SymbolicAbsentValue,
  type SymbolicBoolSort,
  type SymbolicEnumDecl,
  type SymbolicEnumSort,
  type SymbolicIntSort,
  type SymbolicModel,
  type SymbolicObligation,
  type SymbolicPreludeContributor,
  type SymbolicPreludeInput,
  type SymbolicPresenceSort,
  type SymbolicRecordSort,
  type SymbolicReport,
  type SymbolicResult,
  type SymbolicScalarSort,
  type SymbolicSort,
  type SymbolicStringLiteralUnionSort,
  type SymbolicTerm,
  type SymbolicValue,
  type SymbolicVarBinding,
  type SymbolicVerdict,
  type SymbolicWitness,
  type VerificationBound,
  type WitnessFactValue,
} from "./symbolic-types.js";

export type {
  BootstrapOptions,
  BootstrappedPrelude,
} from "@forma-language/core/descriptor";

/** RFC 0020 Forma package manifest for `@forma-language/prelude-symbolic`. */
export const formaManifest = {
  name: "@forma-language/prelude-symbolic",
  version: "0.3.0",
  exports: {
    ".": "./src/prelude.lisp",
  },
  prelude: "./src/prelude.lisp",
} as const;

export type SymbolicFormaManifest = typeof formaManifest;

/**
 * `FormaPreludePackage`-shaped descriptor for `@forma-language/prelude-symbolic`.
 */
export const symbolicPrelude = {
  name: "@forma-language/prelude-symbolic",
  slug: "symbolic",
  version: formaManifest.version,
  description:
    "Forma symbolic verification prelude: prove/solve obligations, SMT-LIB2 elaboration, model revalidation, and finite-domain solver.",
  formaManifest,
  sources: {
    "symbolic.lisp": preludeSource,
  },
  bootstrapOrder: ["symbolic.lisp"] as const,
  layer: SymbolicPreludeLayer,
  service: SymbolicPreludeService,
  bootstrap: bootstrapSymbolicPreludes,
  elaborateSymbolicProgram,
  emitSmtLib2,
  parseSmtModel,
  verifySymbolicProgram,
  createFiniteDomainSolverAdapter,
} as const satisfies FormaPreludePackage<SymbolicPreludeService> & {
  readonly service: typeof SymbolicPreludeService;
  readonly bootstrap: typeof bootstrapSymbolicPreludes;
  readonly elaborateSymbolicProgram: typeof elaborateSymbolicProgram;
  readonly emitSmtLib2: typeof emitSmtLib2;
  readonly parseSmtModel: typeof parseSmtModel;
  readonly verifySymbolicProgram: typeof verifySymbolicProgram;
  readonly createFiniteDomainSolverAdapter: typeof createFiniteDomainSolverAdapter;
};

export * from "./verification.js";
export { emitLean } from "./lean.js";
export { analyzeCoverage, type CoverageEdit, type CoverageMutation, type CoverageReport, type LawSample } from "./coverage.js";
export * from "./synthesis.js";
export * from "./refinement.js";
