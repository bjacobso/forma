---
"@forma-language/forma": minor
---

Generate Effect TypeScript or experimental Blood source with `forma build`.
Use `forma repl --target effect-ts` to edit checked definitions, switch targets,
capture portable results and compare local execution with Blood 0.0.19.
Constructs outside the Blood subset are reported as `target/unsupported` at
their source location, one per definition.
The Blood target now covers `Float`, lists, maps, tuples, tagged unions,
classes, optional fields, the collection and string builtins, error recovery,
stateful and composed layers, `for-each`, `all`, `log` and finalizers. Runs use
Forma's value encoding, so Blood, the interpreter and Effect TypeScript report
options and tagged unions identically.
