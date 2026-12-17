---
"@forma-language/forma": minor
---

Add experimental `(Embedded "name" T)` form holes: a host registers a checker per language name with `createLanguage({ embeddedLanguages })`, and each checker receives the hole's text, its `:scope` names with their Forma types, and the expected result type, and returns diagnostics located inside the string literal, an inferred result type, and the paths the text reads. Hooks read these with `(embedded/type :hole)` and `(embedded/paths :hole)`. The hole type, builtins, and checker contract may change.
