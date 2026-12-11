---
"@forma-language/forma": minor
---

Add symmetric descriptor codegen and reverse-printing primitives and expose them from `@forma-language/forma/descriptor-codegen`:

- Add `:print` hooks, `emitFormLisp`, and `printFormSExpr` (with `options.printers` overrides, authored `:print` hooks, and automatic projection inversion for simple declarative forms).
- Add `generateTypeSchemas` to compile Forma `(type Name ...)` declarations directly into Effect v4 `Schema` TypeScript modules.
- Relax `generateFormBuilders` with `mode: "ir"`, `allowCheckedForms`, and `returnTypeOverrides` for generating typed IR builders without requiring `:emit` hooks.
- Export `./descriptor-codegen` from `@forma-language/forma` (browser-safe, zero `node:*` imports) and re-export the new primitives from `DescriptorCodegen` and `PreludeSdk`.
