---
"@forma-language/forma": patch
---

Align pure evaluator/VM, in-process Effect interpreter, and generated Effect TypeScript on shared builtins and schema decoding:

- `count` and `empty?` now return the entry count and emptiness of records and typed `Map`s in the Effect interpreter and generated Effect TypeScript (matching the pure evaluator and type checker).
- Both spelling pairs (`upper`/`upcase`, `lower`/`downcase`, `contains?`/`includes?`) are now registered across the pure evaluator, Effect interpreter, type checker, kernel builtin table, and Effect TypeScript emitter, served by shared definitions; `join` and `sum` are now also available in the pure evaluator and core type checker, and `includes?`/`contains?` check own keys on records and `Map`s across all runtimes.
- `+` on `Float` negative zero (`(+ -0.0)`, `(+ -0.0 -0.0)`, `(+ -0.0 -0.0 -0.0)`) now preserves IEEE 754 `-0.0` in the pure VM and compile-time tree evaluator instead of folding from `0` to `+0.0`, while nullary `(+)` and `(*)` continue to return `0` and `1`.
- `(decode Schema input)` in the in-process Effect interpreter now validates and decodes against live Effect `Schema` codecs built from the module's schema declarations, failing on the typed `SchemaError` channel like generated Effect TypeScript.
