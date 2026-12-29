---
"@forma-language/forma": patch
---

Close RFC 0039 Stage 2 soundness gaps in the experimental PII information-flow (`info-flow.ts`) and linear/affine capability (`linearity.ts`) passes across library, module, and host check paths.

**Behaviour change:** Previously accepted programs that leaked classified data or violated linearity through effect failure channels (`fail`/`catch`/`handle`/`result`/`option`/`or-else-succeed`/`map-error`/`ensuring`), annotated or higher-order function boundaries (`map`/`for-each`/`filter`/`reduce`), record-in-list containers, mutable `Ref` cells, `layer` methods, polymorphic functions or dropping builtins (`count`/`first`/`rest`/`nth`), destructuring or `match` variable patterns, top-level linear `define` bindings, or coercing `:linear`/`:affine` values to `Unknown` (new diagnostic code `linear/unknown-coercion`) are now rejected. Over-strict false rejections on vector destructuring of sibling elements and distinct linear record-field consumption are also fixed. Both passes remain experimental and are not yet a security boundary.
