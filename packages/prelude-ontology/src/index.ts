/**
 * `@formalang/prelude-ontology`
 *
 * Dual-manifest Forma domain prelude package providing the ontology, UI,
 * viewspec, system, and protocol vocabularies, browser-safe embedded sources,
 * typed elaboration helpers, and an Effect 4 service Layer.
 *
 * @module @formalang/prelude-ontology
 */

import {
  OntologyPreludeLayer,
  OntologyPreludeService,
  bootstrapOntologyPreludes,
  elaborateOntology,
  elaborateSources,
  type ElaborateOntologySourcesOptions,
  type OntologyPreludeServiceShape,
} from "./layer.js";
import {
  ontologyBootstrapOrder,
  ontologySources,
  type OntologyPreludeName,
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
  OntologyPreludeService,
  OntologyPreludeLayer,
  type ElaborateOntologySourcesOptions,
  type OntologyPreludeServiceShape,
} from "./layer.js";

export type {
  ActionDeclaration,
  ElaborateOntologyOptions,
  ElaborateOntologyResult,
  EntityDeclaration,
  OntologyDeclaration,
  OntologyField,
  OntologyInput,
  OntologyModel,
  OntologyType,
  QueryDeclaration,
  RelationDeclaration,
} from "@formalang/ts/ontology";

export type {
  BootstrapOptions,
  BootstrappedPrelude,
  ElaborateProgramOptions,
  ElaborateProgramResult,
  ElaboratedDeclaration,
  ProgramSource,
} from "@formalang/ts/descriptor";

/** RFC 0020 Forma package manifest for `@formalang/prelude-ontology`. */
export const formaManifest = {
  name: "@formalang/prelude-ontology",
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
 * `FormaPreludePackage`-shaped descriptor for `@formalang/prelude-ontology`.
 */
export const ontologyPrelude = {
  name: "@formalang/prelude-ontology",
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
