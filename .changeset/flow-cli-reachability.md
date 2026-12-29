---
"@forma-language/forma": patch
---

Make the documented syntax for experimental information-flow (`lattice`,
`Classified`) and linear/affine capability types (`(type :linear ...)`,
`(type :affine ...)`, `Opaque`) reachable through `forma check`, file modules,
host `service` typechecking, and `forma build --target effect-ts` (RFC 0039
Stage 1). Programs using these forms that previously failed with
`module/private-name`, `flow/unknown-level`, `typecheck/pattern-constructor`, or
an Effect codegen crash now run both static passes and can be rejected with
author-located `flow/*` or `linear/*` diagnostics instead. Both checks remain
experimental and not a security boundary; no soundness rules changed in this
release.
