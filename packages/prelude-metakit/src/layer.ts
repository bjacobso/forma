import { Context, Effect, Layer } from "effect";
import type {
  BootstrapOptions,
  BootstrappedPrelude,
} from "@forma-language/core/descriptor";
import {
  bootstrapMetaKitPreludes,
  checkMachineInvariants,
  compileMetaKitProgram,
  emitMetaKitTypeScript,
  evaluateTransitionCan,
  type MetaKitCanResult,
  type MetaKitCheckOptions,
  type MetaKitCompileResult,
  type MetaKitDomainMap,
  type MetaKitInvariantCheckResult,
  type MetaKitPartialEnvInput,
  type MetaKitProgramIR,
} from "./metakit.js";
import type { PartialEnv } from "./partial-eval.js";
import { preludeSource } from "./prelude-source.js";

export interface MetaKitPreludeServiceShape {
  readonly bootstrap: (
    options?: BootstrapOptions,
  ) => Effect.Effect<BootstrappedPrelude>;
  readonly compileProgram: (
    source: string,
    options?: { readonly sourceId?: string },
  ) => Effect.Effect<MetaKitCompileResult>;
  readonly emitTypeScript: (program: MetaKitProgramIR) => Effect.Effect<string>;
  readonly evaluateTransitionCan: (
    program: MetaKitProgramIR,
    transitionName: string,
    partialEnv?: MetaKitPartialEnvInput | PartialEnv,
  ) => Effect.Effect<MetaKitCanResult>;
  readonly checkMachineInvariants: (
    program: MetaKitProgramIR,
    domains?: MetaKitDomainMap,
    options?: MetaKitCheckOptions,
  ) => Effect.Effect<MetaKitInvariantCheckResult>;
}

/**
 * Effect 4 service tag for the `@forma-language/prelude-metakit` state-machine
 * verification and `@doeixd/metakit` codegen prelude.
 */
export class MetaKitPreludeService extends Context.Service<
  MetaKitPreludeService,
  MetaKitPreludeServiceShape
>()("@forma-language/prelude-metakit/MetaKitPreludeService") {}

/**
 * Default Effect 4 Layer providing `MetaKitPreludeService`.
 */
export const MetaKitPreludeLayer: Layer.Layer<MetaKitPreludeService> =
  /*#__PURE__*/ Layer.succeed(MetaKitPreludeService, {
    bootstrap: (options) =>
      Effect.sync(() => bootstrapMetaKitPreludes(preludeSource, options)),
    compileProgram: (source, options) =>
      Effect.sync(() => compileMetaKitProgram(source, options)),
    emitTypeScript: (program) =>
      Effect.sync(() => emitMetaKitTypeScript(program)),
    evaluateTransitionCan: (program, transitionName, partialEnv) =>
      Effect.sync(() =>
        evaluateTransitionCan(program, transitionName, partialEnv),
      ),
    checkMachineInvariants: (program, domains, options) =>
      Effect.sync(() => checkMachineInvariants(program, domains, options)),
  });
