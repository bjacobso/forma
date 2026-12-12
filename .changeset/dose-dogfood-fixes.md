---
"@forma-language/forma": patch
---

Fix descriptor `:check` slot-type gating, diagnostic codes, sub-form spans/repairs, and REPL `:prelude` / `:doc` ergonomics:

- **Gate `:check` behind slot `:types`:** Skip running `:check` hooks when declared `:types` or reference validation already errored, preventing prelude lambda crashes on ill-typed slot values.
- **Accurate `:check` diagnostic code:** Emit `elaborate/check-failed` by default for `:check` failures instead of `elaborate/hole-type`.
- **Sub-form `:at` spans & `:fix` repairs from `:check` hooks:** Support structured map returns with `:at` (slot keyword, nested path like `[:rungs 1]`, or datum/loc) and `:fix` edits.
- **REPL `:prelude` & `:doc` fixes:** Validate prelude `:examples` on `:prelude <name> <src>`, return a concise load summary instead of echoing full source, and prioritize core special forms (`form`, `define`, `type`, `macro`, `fn`, `let`, `match`) ahead of bundled domain preludes in `:doc`.
