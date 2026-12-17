import { checkFormula, formaType, formulaInputs, formulaLanguages } from "./formula.js";
import { preludeSource } from "./prelude-source.js";

export { preludeSource } from "./prelude-source.js";
export { checkFormula, formaType, formulaInputs, formulaLanguages };

export const formaManifest = {
  name: "@forma-language/prelude-formula",
  version: "0.0.0",
  exports: {
    ".": "./src/prelude.lisp",
  },
  prelude: "./src/prelude.lisp",
} as const;

export const formulaPrelude = {
  name: "@forma-language/prelude-formula",
  slug: "formula",
  version: "0.0.0",
  description: "Experimental spreadsheet-formula checker for Embedded holes.",
  formaManifest,
  sources: {
    "formula.lisp": preludeSource,
  },
  bootstrapOrder: ["formula.lisp"] as const,
  embeddedLanguages: formulaLanguages,
} as const;
