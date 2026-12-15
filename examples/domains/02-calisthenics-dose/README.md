# Tier 2 · Calisthenics Progression (`dose`)

A multi-form relational Forma domain prelude for modeling calisthenics movements and progression ladders.

## What Tier 2 Demonstrates

- **Cross-form references (`Declares` / `Refers`):** `(move name category difficulty)` declares a `MoveDecl`, `(rung move difficulty sets per-set unit)` references a declared `MoveDecl`, and `(ladder name rung ...)` declares a `LadderDecl` over a repeated `(List rung)` slot.
- **List-element diagnostic spans (`:slot :rung :index i`):** `dose/ladder-order` highlights only the offending `(rung ...)` element in a ladder rather than the entire `(ladder ...)` form.
- **Multi-option structured repairs (`:repairs`):** `dose/ladder-order` offers both a `:likely` replacement repair (renumbering the offending rung) and a `:speculative` `:insert-before` edit (inserting a template rung for the skipped level).
- **Honest no-fix diagnostics:** `dose/short-ladder` intentionally emits no repair plan because the compiler cannot invent a meaningful second progression rung for the author.
- **Catalog & round-trip verification:** Every `dose/*` diagnostic is documented in `diagnostics.json`, and every hook-authored repair is verified end-to-end via `:rejects` `:repair` / `:becomes` assertions in `prelude.lisp`.

## Files

- `forma.json` — Forma package manifest pointing at `prelude.lisp` and `diagnostics.json`.
- `prelude.lisp` — `MoveIR`, `RungIR`, `LadderIR` types, `move` / `rung` / `ladder` forms, `:check` hooks, `:examples`, and `:rejects`.
- `diagnostics.json` — Complete diagnostic catalog covering all four `dose/*` codes.
- `program.lisp` — Sample progression program (pushup and hip mobility ladders across 7 declared moves).
- `test.mjs` — `node:test` verification suite.

## Running

```sh
# Check the prelude and diagnostic catalog
forma prelude check examples/domains/02-calisthenics-dose/prelude.lisp \
  --catalog examples/domains/02-calisthenics-dose/diagnostics.json

# Run the verification suite
node --test examples/domains/02-calisthenics-dose/test.mjs
```
