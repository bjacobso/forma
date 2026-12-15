---
"@forma-language/forma": minor
---

Add downstream prelude symbolic verification support on `@forma-language/forma/verification`:

- Consumer prelude contributor hook (`SymbolicPreludeContributor` / `ContributedObligationSpec`) and custom prelude form obligations with remapped literate Markdown source spans.
- Finite `StringLiteralUnion` sorts (with explicit rejection of open `String`), explicit `Optional`/`Nullable` presence modeling (`null` vs `SYMBOLIC_ABSENT` `{ $absent: true }`), and required `:missing-semantics` (`:mismatch` or `:three-valued`).
- Arbitrary-depth dotted fact paths over nested closed records with revalidated typed JSON `SymbolicWitness` assignments keyed by authored dotted paths.
- Honest 4-way verdicts (`proven`, `refuted`, `bounded`, `unknown`), explicit bounds and assumptions reporting, and vacuous guarantee detection (`symbolic/vacuous-guarantee`).
- Finite verification returns `unknown` for unsafe integer arithmetic. Bounded searches cannot certify a decision or establish contradictory assumptions, and unchecked models carry no replayed witness.
