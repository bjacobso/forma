/**
 * `@forma-language/prelude-tensor-expr`
 *
 * Dual-manifest Forma prelude package providing the `tensor-expr.lisp`
 * declarative tensor expression DSL, browser-safe embedded source, static
 * shape & dtype checker, pure JS reference evaluator, `@effect-torch/core`
 * Effect 4 TypeScript code generator, and Effect 4 service Layer.
 *
 * @module @forma-language/prelude-tensor-expr
 */

import {
  TensorExprPreludeLayer,
  TensorExprPreludeService,
} from "./layer.js";
import { preludeSource } from "./prelude-source.js";
import {
  bootstrapTensorExprPreludes,
  evaluateTensorFn,
  generateTensorProgram,
} from "./tensor-expr.js";

export { preludeSource } from "./prelude-source.js";

export {
  TensorExprPreludeService,
  TensorExprPreludeLayer,
  type TensorExprPreludeServiceShape,
} from "./layer.js";

export {
  bootstrapTensorExprPreludes,
  broadcastShapes,
  defaultTensorExprPreludeSource,
  evaluateTensorFn,
  formatDim,
  formatShape,
  formatTensorType,
  generateTensorProgram,
  type CheckedTensorExpr,
  type CheckedTensorFn,
  type EvaluatedTensor,
  type NestedNumberArray,
  type TensorBinaryOp,
  type TensorDim,
  type TensorDtype,
  type TensorInputSpec,
  type TensorProgramOptions,
  type TensorProgramResult,
  type TensorReduceOp,
  type TensorType,
  type TensorUnaryOp,
} from "./tensor-expr.js";

export type {
  BootstrapOptions,
  BootstrappedPrelude,
} from "@forma-language/core/descriptor";

/** RFC 0020 Forma package manifest for `@forma-language/prelude-tensor-expr`. */
export const formaManifest = {
  name: "@forma-language/prelude-tensor-expr",
  version: "0.3.0",
  exports: {
    ".": "./src/prelude.lisp",
  },
  prelude: "./src/prelude.lisp",
} as const;

export type TensorExprFormaManifest = typeof formaManifest;

/**
 * `FormaPreludePackage`-shaped descriptor for `@forma-language/prelude-tensor-expr`.
 */
export const tensorExprPrelude = {
  name: "@forma-language/prelude-tensor-expr",
  slug: "tensor-expr",
  version: formaManifest.version,
  description:
    "Declarative tensor expression prelude with static shape & dtype checking, pure JS reference evaluation, and @effect-torch/core Effect 4 codegen.",
  formaManifest,
  sources: {
    "tensor-expr.lisp": preludeSource,
  },
  bootstrapOrder: ["tensor-expr.lisp"] as const,
  layer: TensorExprPreludeLayer,
  service: TensorExprPreludeService,
  bootstrap: bootstrapTensorExprPreludes,
  generate: generateTensorProgram,
  evaluate: evaluateTensorFn,
} as const;
