import { Context, Effect, Layer } from "effect";
import type {
  BootstrapOptions,
  BootstrappedPrelude,
} from "@forma-language/core/descriptor";
import {
  bootstrapSymbolicPrelude,
  elaborateSymbolicProgram,
  type ElaborateSymbolicOptions,
  type ElaboratedSymbolicProgram,
} from "./symbolic-elaborate.js";
import { preludeSource } from "./prelude-source.js";
import {
  verifySymbolicProgram,
  type VerifySymbolicOptions,
} from "./symbolic-runner.js";
import type { SymbolicReport } from "./symbolic-types.js";

/**
 * Bootstrap the `symbolic.lisp` verification prelude on top of `compiler.lisp`.
 * Each call returns fresh registries.
 */
export function bootstrapSymbolicPreludes(
  options: BootstrapOptions = {},
): BootstrappedPrelude {
  return bootstrapSymbolicPrelude(preludeSource, options);
}

export interface SymbolicPreludeServiceShape {
  readonly bootstrap: (
    options?: BootstrapOptions,
  ) => Effect.Effect<BootstrappedPrelude>;
  readonly elaborateSymbolicProgram: (
    source: string,
    options?: ElaborateSymbolicOptions,
  ) => Effect.Effect<ElaboratedSymbolicProgram>;
  readonly verifySymbolicProgram: (
    source: string,
    options?: VerifySymbolicOptions,
  ) => Effect.Effect<SymbolicReport>;
}

/**
 * Effect 4 service tag for the `@forma-language/prelude-symbolic` verification
 * prelude.
 */
export class SymbolicPreludeService extends Context.Service<
  SymbolicPreludeService,
  SymbolicPreludeServiceShape
>()("@forma-language/prelude-symbolic/SymbolicPreludeService") {}

/**
 * Default Effect 4 Layer providing `SymbolicPreludeService`.
 */
export const SymbolicPreludeLayer: Layer.Layer<SymbolicPreludeService> =
  /*#__PURE__*/ Layer.succeed(SymbolicPreludeService, {
    bootstrap: (options) =>
      Effect.sync(() => bootstrapSymbolicPreludes(options)),
    elaborateSymbolicProgram: (source, options) =>
      Effect.sync(() => elaborateSymbolicProgram(source, options)),
    verifySymbolicProgram: (source, options) =>
      Effect.promise(() => verifySymbolicProgram(source, options)),
  });
