import { Context, Effect, Layer } from "effect";
import type {
  BootstrapOptions,
  BootstrappedPrelude,
} from "@forma-language/core/descriptor";
import {
  bootstrapTensorExprPreludes,
  evaluateTensorFn,
  generateTensorProgram,
  type CheckedTensorFn,
  type EvaluatedTensor,
  type NestedNumberArray,
  type TensorProgramOptions,
  type TensorProgramResult,
} from "./tensor-expr.js";

export interface TensorExprPreludeServiceShape {
  readonly bootstrap: (
    options?: BootstrapOptions,
  ) => Effect.Effect<BootstrappedPrelude>;
  readonly generate: (
    source: string,
    options?: TensorProgramOptions,
  ) => Effect.Effect<TensorProgramResult>;
  readonly evaluate: (
    fn: CheckedTensorFn,
    inputs: Readonly<Record<string, NestedNumberArray>>,
  ) => Effect.Effect<EvaluatedTensor>;
}

/**
 * Effect 4 service tag for the `@forma-language/prelude-tensor-expr` declarative
 * tensor expression prelude.
 */
export class TensorExprPreludeService extends Context.Service<
  TensorExprPreludeService,
  TensorExprPreludeServiceShape
>()("@forma-language/prelude-tensor-expr/TensorExprPreludeService") {}

/**
 * Default Effect 4 Layer providing `TensorExprPreludeService`.
 */
export const TensorExprPreludeLayer: Layer.Layer<TensorExprPreludeService> =
  /*#__PURE__*/ Layer.succeed(TensorExprPreludeService, {
    bootstrap: (options) =>
      Effect.sync(() => bootstrapTensorExprPreludes(undefined, options)),
    generate: (source, options) =>
      Effect.sync(() => generateTensorProgram(source, options)),
    evaluate: (fn, inputs) =>
      Effect.sync(() => evaluateTensorFn(fn, inputs)),
  });
