---
"@forma-language/forma": minor
---

Check and emit `distinct` and `rest` for lists in Effect programs. The evaluator now deduplicates boxed floats by numeric value and retains the first occurrence in input order.

Effect programs check `first` and `nth` as Option-valued reads. Functions declaring a bare element result for `first` now need to handle absence, for example with `get-or-else`. An unsupported Effect `contains?` call now produces a located diagnostic.

Reject duplicate local type declarations in Effect programs at the second declaration. Previously type checking could accept a different record from the one emitted in TypeScript.

Check recursive record children against the declared structure when passing them to a visitor. Propagate a declared list element type into inline map callbacks so literal unions in returned records retain their expected types.

Add `parse-number` to Effect programs for finite numeric conversion of nonblank strings with an explicit Option result.

Add immutable `sort-with` and locale-independent `compare-text` for ordering data in Effect programs. Symbolic verification also resolves finite string unions declared on inlined functions and constants.

Propagate contextual list types through concat and list reductions, including nested maps. The interpreter now follows the emitter when copying optional fields, omitting None and preserving explicitly stored Options.

Optional record fields updated by `assoc` now match constructor behavior. A present Option sets the field, absence removes it and nested Option values are preserved.

Effect programs can run a bounded pure state transition with `iterate-while` and render a finite decimal with `fixed-decimal`.

Emit anonymous unused Lean let bindings after record projection and try `grind` when `omega` cannot discharge an equality. The kernel and axiom checks still apply.

Add `iso-instant` and `parse-instant` for UTC formatting and explicit-zone date-time parsing in Effect programs.

Add `map-indexed` and `filter-indexed` to Effect programs for position-aware list operations without building intermediate arrays by repeated copying.

Preserve discriminant literals of nested tagged constructors inside inferred records, including records in conditional lists bound by `let`.

Symbolic model replay now preserves qualified tagged constructors in module constants even when the proof itself uses only primitive types. This fixes spurious unknown verdicts while retaining evaluator revalidation.

Narrow optional record fields by their Option tag on construction and update. This keeps both payloads when branches return different tagged constructors under exact optional property types.

Fix duplicate TypeScript object literals when a returned record fits on one line only after removing indentation.

Generate structural equality for composite data in Effect programs. Independently decoded records, maps and lists now compare by content, including nested tags and omitted fields.

Honor optional record keys on list insertion and keep array results such as map in plain optional fields. This avoids leaking Option wrappers into list items or silently omitting computed lists.

Preserve declared Option results when a nested record update supplies a plain contextual type. Optional keys now receive the payload or are removed.

Add `encode-uri-component` for percent encoding individual URI components in interpreted and generated Effect programs.

Add typed JSON folding, JSON string quoting, text slicing and first-match string replacement to interpreted and generated Effect programs.

Match the interpreter's structural equality for list `includes?` in generated TypeScript.

Add `sha256-hex` for UTF-8 text. Generated programs using this builtin require `@noble/hashes` 2.x.

Add optional finite exponentiation and base-ten logarithms to Effect programs.

Revalidate symbolic witnesses and counterexamples using the definitions referenced by the law, so unrelated Effect initializers cannot prevent replay.
