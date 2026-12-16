---
"@forma-language/forma": minor
---

Harden `generateFormBuilders` (`@forma-language/forma/descriptor-codegen`) for prelude-driven TypeScript DSL generation:
- Report unsupported lowering expressions with `codegen/unsupported-lowering` (including form name and authored source span) and decline to emit broken builders instead of silently emitting `undefined` or raw symbol strings (`throwOnUnsupported: true` throws `FormBuilderCodegenError`).
- Lower lexical `let` bindings, `map` / `mapcat` / `filter` / `reduce`, `assoc` / `dissoc` / `merge`, `get`, and Forma truthiness/presence operators (`some?`, `nil?`, `not`, `or`, `and`, `if`, `when`, `cond`) without TypeScript `TS2367` errors on optional non-boolean values (such as `(or yes [])`) while distinguishing omitted `undefined` from `false`.
- Automatically lower reusable pure `(define ...)` prelude helper functions and constants supplied via `sources` / `typeSources`, with cycle detection for recursive helpers and explicit `adapters` overrides for domain helpers such as `expr->rule`.
- Retain named types (`namedTypes`, `typeSources`), literal unions, and list cardinality refinements (`:min-length 1` / `NonEmptyList` -> non-empty readonly tuples).
- Complete migration of remaining host CLI commands onto the zero-dependency Effect 4 `CliRuntime` service and replace `node:crypto` in the language server with pure TypeScript SHA-256.
