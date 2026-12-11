/**
 * `@forma-language/prelude-ontology`
 *
 * Dual-manifest Forma domain prelude package providing the ontology, UI,
 * viewspec, system, and protocol vocabularies, browser-safe embedded sources,
 * typed elaboration helpers, and an Effect 4 service Layer.
 *
 * @module @forma-language/prelude-ontology
 */

import {
  bootstrapOntologyPreludes,
  elaborateOntology,
  elaborateSources,
} from "./elaborate-ontology.js";
import {
  OntologyPreludeLayer,
  OntologyPreludeService,
} from "./layer.js";
import {
  ontologyBootstrapOrder,
  ontologySources,
} from "./prelude-sources.js";

export {
  ontologySources,
  ontologyBootstrapOrder,
  type OntologyPreludeName,
} from "./prelude-sources.js";

export {
  bootstrapOntologyPreludes,
  elaborateOntology,
  elaborateSources,
  ontologyScalarTypes,
  parseOntologyType,
  runtimeLiteralsToStrings,
  type ActionDeclaration,
  type ElaborateOntologyOptions,
  type ElaborateOntologyResult,
  type ElaborateOntologySourcesOptions,
  type EntityDeclaration,
  type OntologyDeclaration,
  type OntologyField,
  type OntologyInput,
  type OntologyModel,
  type OntologyType,
  type QueryDeclaration,
  type RelationDeclaration,
} from "./elaborate-ontology.js";

export {
  OntologyPreludeService,
  OntologyPreludeLayer,
  type OntologyPreludeServiceShape,
} from "./layer.js";

export type {
  BootstrapOptions,
  BootstrappedPrelude,
  ElaborateProgramOptions,
  ElaborateProgramResult,
  ElaboratedDeclaration,
  ProgramSource,
} from "@forma-language/core/descriptor";

/** RFC 0020 Forma package manifest for `@forma-language/prelude-ontology`. */
export const formaManifest = {
  name: "@forma-language/prelude-ontology",
  version: "0.3.0",
  exports: {
    ".": "./src/ontology.lisp",
    "./ir": "./src/ontology-ir.lisp",
    "./ui": "./src/ui.lisp",
    "./viewspec": "./src/viewspec.lisp",
    "./system": "./src/system.lisp",
  },
  prelude: "./src/ontology.lisp",
} as const;

export type OntologyFormaManifest = typeof formaManifest;

/**
 * `FormaPreludePackage`-shaped descriptor for `@forma-language/prelude-ontology`.
 */
export const ontologyPrelude = {
  name: "@forma-language/prelude-ontology",
  slug: "ontology",
  version: formaManifest.version,
  description:
    "Forma ontology domain prelude: entity, relation, action, query, UI, viewspec, system, and protocol vocabularies.",
  formaManifest,
  sources: ontologySources,
  bootstrapOrder: ontologyBootstrapOrder,
  layer: OntologyPreludeLayer,
  service: OntologyPreludeService,
  bootstrap: bootstrapOntologyPreludes,
  elaborateOntology,
  elaborateSources,
} as const;
