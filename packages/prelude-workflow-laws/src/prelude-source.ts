import { preludeSource as source } from "@forma-language/core/preludes";

// Share the canonical browser-safe embedding with other prelude consumers.
export const preludeSource: string = source("workflow-laws.lisp");
