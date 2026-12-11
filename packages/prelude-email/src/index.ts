import {
  bootstrapEmailPreludes,
  generateEmailProgram,
  type EmailProgramResult,
} from "./email.js";
import {
  EmailPreludeLayer,
  EmailPreludeService,
  type EmailPreludeServiceShape,
} from "./layer.js";
import { preludeSource } from "./prelude-source.js";

export { preludeSource } from "./prelude-source.js";
export {
  bootstrapEmailPreludes,
  generateEmailProgram,
  type EmailProgramResult,
};
export {
  EmailPreludeLayer,
  EmailPreludeService,
  type EmailPreludeServiceShape,
};

export const formaManifest = {
  name: "@forma-language/prelude-email",
  version: "0.3.0",
  exports: {
    ".": "./src/prelude.lisp",
  },
  prelude: "./src/prelude.lisp",
} as const;

export const emailPrelude = {
  name: "@forma-language/prelude-email",
  slug: "email",
  version: "0.3.0",
  description:
    "Typed email automation rules and lane routing prelude targeting Effect 4.",
  formaManifest,
  sources: {
    "email.lisp": preludeSource,
  },
  bootstrapOrder: ["email.lisp"] as const,
  layer: EmailPreludeLayer,
  generate: generateEmailProgram,
} as const;
