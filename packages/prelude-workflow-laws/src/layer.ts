import { Context, Effect, Layer } from "effect";
import type {
  BootstrapOptions,
  BootstrappedPrelude,
} from "@forma-language/core/descriptor";
import {
  bootstrapWorkflowLawsPrelude,
  exploreWorkflowModel,
  parseWorkflowModelFromSource,
  verifyWorkflowSource,
  type BoundedExplorationOptions,
  type BoundedVerificationReport,
  type ParseWorkflowModelOptions,
  type ParseWorkflowModelResult,
  type VerifyWorkflowSourceOptions,
  type WorkflowModelSpec,
} from "./bounded-explorer.js";
import { preludeSource } from "./prelude-source.js";

/**
 * Bootstrap the `workflow-laws.lisp` verification prelude on top of
 * `compiler.lisp`. Each call returns fresh registries.
 */
export function bootstrapWorkflowLawsPreludes(
  options: BootstrapOptions = {},
): BootstrappedPrelude {
  return bootstrapWorkflowLawsPrelude(preludeSource, options);
}

export interface WorkflowLawsPreludeServiceShape {
  readonly bootstrap: (
    options?: BootstrapOptions,
  ) => Effect.Effect<BootstrappedPrelude>;
  readonly parseWorkflowModel: (
    source: string,
    options?: ParseWorkflowModelOptions,
  ) => Effect.Effect<ParseWorkflowModelResult>;
  readonly exploreWorkflowModel: (
    model: WorkflowModelSpec,
    options?: BoundedExplorationOptions,
  ) => Effect.Effect<BoundedVerificationReport>;
  readonly verifyWorkflowSource: (
    source: string,
    options?: VerifyWorkflowSourceOptions,
  ) => Effect.Effect<BoundedVerificationReport>;
}

/**
 * Effect 4 service tag for the `@forma-language/prelude-workflow-laws` verification
 * prelude.
 */
export class WorkflowLawsPreludeService extends Context.Service<
  WorkflowLawsPreludeService,
  WorkflowLawsPreludeServiceShape
>()("@forma-language/prelude-workflow-laws/WorkflowLawsPreludeService") {}

/**
 * Default Effect 4 Layer providing `WorkflowLawsPreludeService`.
 */
export const WorkflowLawsPreludeLayer: Layer.Layer<WorkflowLawsPreludeService> =
  /*#__PURE__*/ Layer.succeed(WorkflowLawsPreludeService, {
    bootstrap: (options) =>
      Effect.sync(() => bootstrapWorkflowLawsPreludes(options)),
    parseWorkflowModel: (source, options) =>
      Effect.sync(() => parseWorkflowModelFromSource(source, options)),
    exploreWorkflowModel: (model, options) =>
      Effect.sync(() => exploreWorkflowModel(model, options)),
    verifyWorkflowSource: (source, options) =>
      Effect.sync(() => verifyWorkflowSource(source, options)),
  });
