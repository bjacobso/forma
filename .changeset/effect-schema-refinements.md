---
"@forma-language/forma": patch
---

Preserve string, numeric and list refinements when generating Effect schemas via `@forma-language/forma/descriptor-codegen`. Regenerate schemas to enforce constraints that were previously dropped. Values outside the declared bounds may now fail decoding.
