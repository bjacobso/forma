import {
  bootstrapHttpApiPreludes,
  checkHttpApiDeclarations,
  generateHttpApiBuilders,
  generateHttpApiProgram,
  httpApiExtension,
  validateHttpArtifacts,
  type HttpApiProgramResult,
  type HttpDeclaration,
} from "./http-api.js";
import {
  HttpApiPreludeLayer,
  HttpApiPreludeService,
  type HttpApiPreludeServiceShape,
} from "./layer.js";
import { preludeSource } from "./prelude-source.js";

export { preludeSource } from "./prelude-source.js";
export {
  bootstrapHttpApiPreludes,
  checkHttpApiDeclarations,
  generateHttpApiBuilders,
  generateHttpApiProgram,
  httpApiExtension,
  validateHttpArtifacts,
  type HttpApiProgramResult,
  type HttpDeclaration,
};
export {
  HttpApiPreludeLayer,
  HttpApiPreludeService,
  type HttpApiPreludeServiceShape,
};

export const formaManifest = {
  name: "@forma-language/prelude-http-api",
  version: "0.3.0",
  exports: {
    ".": "./src/prelude.lisp",
  },
  prelude: "./src/prelude.lisp",
} as const;

export const httpApiPrelude = {
  name: "@forma-language/prelude-http-api",
  slug: "http-api",
  version: "0.3.0",
  description:
    "Declarative HTTP APIs, groups, endpoints, and handlers prelude targeting Effect 4 HttpApi.",
  formaManifest,
  sources: {
    "http-api.lisp": preludeSource,
  },
  bootstrapOrder: ["http-api.lisp"] as const,
  layer: HttpApiPreludeLayer,
  generate: generateHttpApiProgram,
} as const;
