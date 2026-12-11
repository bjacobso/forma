import {
  bootstrapElmPreludes,
  generateElmProgram,
  type ElmProgramResult,
} from "./elm.js";
import {
  ElmPreludeLayer,
  ElmPreludeService,
  type ElmPreludeServiceShape,
} from "./layer.js";
import { preludeSource } from "./prelude-source.js";

export { preludeSource } from "./prelude-source.js";
export {
  bootstrapElmPreludes,
  generateElmProgram,
  type ElmProgramResult,
};
export {
  ElmPreludeLayer,
  ElmPreludeService,
  type ElmPreludeServiceShape,
};

export const formaManifest = {
  name: "@forma-language/prelude-elm",
  version: "0.3.0",
  exports: {
    ".": "./src/prelude.lisp",
  },
  prelude: "./src/prelude.lisp",
} as const;

export const elmPrelude = {
  name: "@forma-language/prelude-elm",
  slug: "elm",
  version: "0.3.0",
  description:
    "Elm-style MVU application prelude targeting Foldkit and Effect 4.",
  formaManifest,
  sources: {
    "elm.lisp": preludeSource,
  },
  bootstrapOrder: ["elm.lisp"] as const,
  layer: ElmPreludeLayer,
  generate: generateElmProgram,
} as const;
