---
"@forma-language/forma": minor
---

Complete native TypeScript builder generation for real-world Forma preludes (`@forma-language/forma/descriptor-codegen`):
- Lower `meta/entries`, `keys`, `vals`, `keyword/name`, tuple destructuring (`[key value]` / `[value _]`), computed keys in `assoc`, and typed `reduce` record accumulators (including `compact` omitting `nil` while preserving `false`, `0`, `""`, `[]`, `{}`).
- Preserve nested literal discriminants through helper and `let` intermediate bindings (`as const`), allowing generated builder outputs to assign directly to independently declared discriminated unions under `strict: true`.
- Lower `conj`, `nth`, `split`, and type predicates (`list?`, `string?`, `number?`, `boolean?`, `symbol?`), plus unary builtins as first-class callbacks in `map`, `mapcat`, and `filter` (e.g. `(map str xs)`) without leaking JavaScript callback index arguments.
- Emit deduplicated module-level private TypeScript functions for recursive pure prelude helpers (such as `formula/print` and `flow->graph`).
- Add optional `emitOptionTypes`, `optionKeyStyle: "camelCase"` (with collision detection), and `emitUnifiedConstructors` to `GenerateFormBuildersOptions`, plus the new `analyzeFormBuilders` capability analysis API.
