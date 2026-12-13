---
"@forma-language/forma": minor
---

Add `:rejects` rejection examples, domain diagnostic codes & repairs from `:check` hooks, `forma explain` for prelude codes, and REPL `:prelude` / `:doc` fixes:

- **Gate `:check` behind slot `:types`:** Skip running `:check` hooks when declared `:types` or reference validation already errored, preventing prelude lambda crashes on ill-typed slot values.
- **Domain diagnostic codes, `:at` spans & `:fix` repairs:** Default `:check` failures to `elaborate/check-failed` (instead of `elaborate/hole-type`), and extend `diag/error` and `:check` hook returns with `:code` (string or keyword like `:dose/skipped-level`), `:at` (slot keyword, nested path like `[:rungs 1]`, or datum/loc), and `:fix` edits (with optional `:confidence`).
- **Rejection examples (`:rejects`):** Support `:rejects [[source expected-code] ...]` on `(form ...)` descriptors, validated by both `forma prelude check` and REPL `:prelude <name> <src>` (`prelude/reject-unexpected-pass`, `prelude/reject-wrong-code`).
- **`forma explain` for domain codes:** Resolve prelude-defined diagnostic codes from `package.json#forma.diagnostics`, `preludeBundle`, `--diagnostics`, or `--prelude`.
- **REPL `:prelude` & `:doc` ergonomics:** Validate `:examples` and `:rejects` on `:prelude <name> <src>`, return a concise load summary instead of echoing full source, and prioritize core special forms (`form`, `define`, `type`, `macro`, `fn`, `let`, `match`) ahead of bundled domain preludes in `:doc`.
