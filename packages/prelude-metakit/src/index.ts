/**
 * `@forma-language/prelude-metakit`
 *
 * Dual-manifest Forma MetaKit prelude package providing the `metakit.lisp`
 * state-machine invariant and guarded-transition DSL, browser-safe embedded
 * source, 3-valued partial evaluator, bounded invariant checker,
 * `@doeixd/metakit` Effect 4 code generator, and Effect 4 service Layer.
 *
 * @module @forma-language/prelude-metakit
 */

import { MetaKitPreludeLayer, MetaKitPreludeService } from "./layer.js";
import {
  bootstrapMetaKitPreludes,
  checkMachineInvariants,
  compileMetaKitProgram,
  emitMetaKitTypeScript,
  evaluateTransitionCan,
  type MetaKitCompileResult,
} from "./metakit.js";
import { preludeSource } from "./prelude-source.js";

export { preludeSource } from "./prelude-source.js";

export {
  MetaKitPreludeService,
  MetaKitPreludeLayer,
  type MetaKitPreludeServiceShape,
} from "./layer.js";

export {
  bootstrapMetaKitPreludes,
  checkMachineInvariants,
  compileMetaKitProgram,
  emitMetaKitTypeScript,
  evaluateTransitionCan,
  formatMetaKitSExpr,
  type MetaKitCanResult,
  type MetaKitCheckOptions,
  type MetaKitCompileResult,
  type MetaKitCounterexample,
  type MetaKitDomainMap,
  type MetaKitEntityIR,
  type MetaKitFieldIR,
  type MetaKitFieldWriteIR,
  type MetaKitInvariantCheckResult,
  type MetaKitInvariantIR,
  type MetaKitMachineIR,
  type MetaKitPartialEnvInput,
  type MetaKitProgramIR,
  type MetaKitTransitionCheckSummary,
  type MetaKitTransitionIR,
  type MetaKitTypeAliasIR,
  type MetaKitTypeExpr,
} from "./metakit.js";

export {
  ConcreteEvalError,
  NONE,
  PARTIAL_EVAL_SUPPORTED_OPS,
  SUPPORTED_DECIDABLE_OPS,
  VERDICT_FALSE,
  VERDICT_TRUE,
  bindKnown,
  bindUnknown,
  emptyPartialEnv,
  evalConcrete,
  isKnownBinding,
  isOptionNone,
  isOptionSome,
  isVerdictFalse,
  isVerdictTrue,
  isVerdictUnknown,
  judge,
  known,
  lookupBinding,
  partialEnvFromEntries,
  partialEnvFromRecord,
  partialEval,
  residualize,
  some,
  unknownBinding,
  valueToSExpr,
  valuesEqual,
  type OptionNone,
  type OptionSome,
  type OptionValue,
  type PartialBinding,
  type PartialEnv,
  type PartialEvalOptions,
  type PartialEvalResult,
  type UnknownReason,
  type UnknownReasonKind,
  type Verdict,
  type WorkflowValue,
} from "./partial-eval.js";

export type {
  BootstrapOptions,
  BootstrappedPrelude,
} from "@forma-language/core/descriptor";

/** RFC 0020 Forma package manifest for `@forma-language/prelude-metakit`. */
export const formaManifest = {
  name: "@forma-language/prelude-metakit",
  version: "0.3.0",
  exports: {
    ".": "./src/prelude.lisp",
  },
  prelude: "./src/prelude.lisp",
} as const;

export type MetaKitFormaManifest = typeof formaManifest;

/**
 * `FormaPreludePackage` descriptor for `@forma-language/prelude-metakit`.
 */
export const metakitPrelude = {
  name: "@forma-language/prelude-metakit",
  slug: "metakit",
  version: formaManifest.version,
  description:
    "Forma MetaKit prelude: declarative state-machine invariants, guarded transitions, 3-valued partial evaluation, bounded invariant checking, and @doeixd/metakit Effect 4 codegen.",
  formaManifest,
  sources: {
    "metakit.lisp": preludeSource,
  },
  bootstrapOrder: ["metakit.lisp"] as const,
  layer: MetaKitPreludeLayer,
  service: MetaKitPreludeService,
  bootstrap: bootstrapMetaKitPreludes,
  generate: (source: string, options?: Record<string, unknown>): MetaKitCompileResult =>
    compileMetaKitProgram(
      source,
      typeof options?.["sourceId"] === "string"
        ? { sourceId: options["sourceId"] }
        : {},
    ),
  compileMetaKitProgram,
  emitMetaKitTypeScript,
  evaluateTransitionCan,
  checkMachineInvariants,
} as const;
