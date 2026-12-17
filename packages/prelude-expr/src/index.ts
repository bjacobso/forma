import { celLanguages, celType, checkCel, formaType } from "./cel.js";
import { preludeSource } from "./prelude-source.js";

export { preludeSource } from "./prelude-source.js";
export { celLanguages, celType, checkCel, formaType };

export const formaManifest = {
  name: "@forma-language/prelude-expr",
  version: "0.0.0",
  exports: {
    ".": "./src/prelude.lisp",
  },
  prelude: "./src/prelude.lisp",
} as const;

export const celPrelude = {
  name: "@forma-language/prelude-expr",
  slug: "cel",
  version: "0.0.0",
  description: "Experimental CEL checker for Embedded holes.",
  formaManifest,
  sources: {
    "cel.lisp": preludeSource,
  },
  bootstrapOrder: ["cel.lisp"] as const,
  embeddedLanguages: celLanguages,
} as const;
