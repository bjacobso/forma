---
"@forma-language/forma": patch
---

Harden the independent trusted core kernel (`packages/core/src/kernel/`) to fail
closed: validate module `externals` against a fixed kernel-owned builtin table,
preserve variant tags and open/closed row tails in `KVariant`, reject empty
matches unless the scrutinee is provably uninhabited, require declared module
errors for `fail`/`catch`, reject unsupported constructs/declarations rather
than erasing or skipping them, and register the new `kernel/*` diagnostic codes
(`kernel/unknown-external`, `kernel/external-signature-mismatch`,
`kernel/unknown-error`, `kernel/empty-match`).
