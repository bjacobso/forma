---
"@forma-language/forma": patch
---

Align `quot` zero-divisor errors across all runtimes and make in-process `decode` schema building fail loudly on unrecognised schema kinds and primitive names:

- `(quot x 0)` now throws a zero-divisor error (`"quot requires a nonzero divisor"`) consistently across the pure evaluator/VM, in-process Effect interpreter (`ZeroDivisorError`), and generated Effect TypeScript (via an on-demand `__formaQuot` helper mirroring `__formaMod`), instead of reporting an Int-range overflow in the Effect backends.
- The in-process Effect interpreter's `decode` schema builder now shares exhaustive schema-kind (`MECHANICS_SCHEMA_KINDS`) and primitive-name (`MECHANICS_SCHEMA_PRIMITIVES`) tables with `mechanics/effect-schema.ts` and fails loudly with a `RunnerCrash` on any unrecognised schema kind, unrecognised primitive name, malformed schema node, or undeclared schema reference instead of silently falling back to `Schema.Unknown`.
- Generated Effect TypeScript for `(decode ...)` now preserves `Schema.Class` and `Intersect` schema references instead of falling back to `Schema.decodeUnknownEffect(Schema.Unknown)`.
