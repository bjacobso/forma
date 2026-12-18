---
"@forma-language/forma": minor
---

Preserve string, numeric and list refinements when generating Effect schemas via `@forma-language/forma/descriptor-codegen`. Regenerate schemas to enforce constraints that were previously dropped. Values outside the declared bounds may now fail decoding.

Bind named types to host Effect schemas with the optional `bindings` argument of `generateTypeSchemas` from `@forma-language/forma/mechanics`. This affects both TypeScript outputs and leaves the authored JSON Schema intact.
