import { Context, Effect, Layer } from "effect";
import type {
  BootstrapOptions,
  BootstrappedPrelude,
  ElaborateProgramResult,
  ProgramSource,
} from "@forma-language/core/descriptor";
import {
  bootstrapOntologyPreludes,
  elaborateOntology,
  elaborateSources,
  type ElaborateOntologyOptions,
  type ElaborateOntologyResult,
  type ElaborateOntologySourcesOptions,
} from "./elaborate-ontology.js";

export {
  bootstrapOntologyPreludes,
  elaborateOntology,
  elaborateSources,
  type ElaborateOntologySourcesOptions,
} from "./elaborate-ontology.js";

export interface OntologyPreludeServiceShape {
  readonly bootstrap: (
    options?: BootstrapOptions,
  ) => Effect.Effect<BootstrappedPrelude>;
  readonly elaborateOntology: (
    source: string | readonly ProgramSource[],
    options?: ElaborateOntologyOptions,
  ) => Effect.Effect<ElaborateOntologyResult>;
  readonly elaborateSources: (
    sources: readonly ProgramSource[],
    options?: ElaborateOntologySourcesOptions,
  ) => Effect.Effect<ElaborateProgramResult>;
}

/**
 * Effect 4 service tag for the `@forma-language/prelude-ontology` domain prelude.
 */
export class OntologyPreludeService extends Context.Service<
  OntologyPreludeService,
  OntologyPreludeServiceShape
>()("@forma-language/prelude-ontology/OntologyPreludeService") {}

/**
 * Default Effect 4 Layer providing `OntologyPreludeService`.
 */
export const OntologyPreludeLayer: Layer.Layer<OntologyPreludeService> =
  /*#__PURE__*/ Layer.succeed(OntologyPreludeService, {
    bootstrap: (options) => Effect.sync(() => bootstrapOntologyPreludes(options)),
    elaborateOntology: (source, options) =>
      Effect.sync(() => elaborateOntology(source, options)),
    elaborateSources: (sources, options) =>
      Effect.sync(() => elaborateSources(sources, options)),
  });
