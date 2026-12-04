import { Context, Effect, Layer } from "effect";
import {
  bootstrapFromSources,
  elaborateSources as elaborateDescriptorSources,
  type BootstrapOptions,
  type BootstrappedPrelude,
  type ElaborateProgramOptions,
  type ElaborateProgramResult,
  type ProgramSource,
} from "@formalang/ts/descriptor";
import {
  elaborateOntology as elaborateOntologyBase,
  type ElaborateOntologyOptions,
  type ElaborateOntologyResult,
} from "@formalang/ts/ontology";
import { preludeSource as corePreludeSource } from "@formalang/ts/preludes";
import { ontologyBootstrapOrder, ontologySources } from "./prelude-sources.js";

export type ElaborateOntologySourcesOptions = Omit<
  ElaborateProgramOptions,
  "sourceId" | "prelude"
> & {
  readonly prelude?: BootstrappedPrelude;
};

let sharedOntologyPrelude: BootstrappedPrelude | undefined;

/**
 * Bootstrap the ontology domain prelude stack (`compiler.lisp` followed by
 * `ontology.lisp`, `ui.lisp`, and `viewspec.lisp`).
 *
 * Each call returns fresh registries so callers may extend them freely.
 */
export function bootstrapOntologyPreludes(
  options: BootstrapOptions = {},
): BootstrappedPrelude {
  const compiler = corePreludeSource("compiler.lisp");
  const [domain, ...additional] = ontologyBootstrapOrder.map(
    (name) => ontologySources[name],
  );
  if (domain === undefined) {
    throw new TypeError("ontologyBootstrapOrder must include at least one domain prelude");
  }
  return bootstrapFromSources(compiler, domain, ...additional, options);
}

const defaultOntologyPrelude = (): BootstrappedPrelude =>
  (sharedOntologyPrelude ??= bootstrapOntologyPreludes());

/**
 * Elaborate ontology source into typed declarations (`Entity`, `Relation`,
 * `Action`, `Mutation`, `Query`) with located diagnostics.
 */
export function elaborateOntology(
  source: string | readonly ProgramSource[],
  options: ElaborateOntologyOptions = {},
): ElaborateOntologyResult {
  const prelude = options.prelude ?? defaultOntologyPrelude();
  return elaborateOntologyBase(source, { ...options, prelude });
}

/**
 * Elaborate one or more ontology program sources into raw descriptor
 * declarations using the ontology prelude stack.
 */
export function elaborateSources(
  sources: readonly ProgramSource[],
  options: ElaborateOntologySourcesOptions = {},
): ElaborateProgramResult {
  const prelude = options.prelude ?? defaultOntologyPrelude();
  return elaborateDescriptorSources(sources, {
    ...options,
    prelude,
  });
}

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
 * Effect 4 service tag for the `@formalang/prelude-ontology` domain prelude.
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
