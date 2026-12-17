import { checkLiquid, liquidLanguages, liquidType } from "./liquid.js";
import { preludeSource } from "./prelude-source.js";

export { preludeSource } from "./prelude-source.js";
export { checkLiquid, liquidLanguages, liquidType };

export const formaManifest = {
  name: "@forma-language/prelude-liquid",
  version: "0.0.0",
  exports: {
    ".": "./src/prelude.lisp",
  },
  prelude: "./src/prelude.lisp",
} as const;

export const liquidPrelude = {
  name: "@forma-language/prelude-liquid",
  slug: "liquid",
  version: "0.0.0",
  description: "Experimental Liquid checker for Embedded holes.",
  formaManifest,
  sources: {
    "liquid.lisp": preludeSource,
  },
  bootstrapOrder: ["liquid.lisp"] as const,
  embeddedLanguages: liquidLanguages,
} as const;
