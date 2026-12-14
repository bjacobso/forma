# Real-World Domain Examples Ladder

Four progressively richer Forma domains illustrating how to define, validate, repair, compile, and formally verify domain languages using Forma's current authoring surface.

| Tier | Directory | Domain | Key Forma Features |
| --- | --- | --- | --- |
| **1** | [`01-feature-flags/`](./01-feature-flags/) | Feature flags & progressive rollouts | Single-file prelude, `:types`, `:examples`, `:check` hooks with `:repair` clamping & honest no-fix, `:rejects` `:repair`/`:becomes` round-trips, `--catalog` diagnostics |
| **2** | [`02-calisthenics-dose/`](./02-calisthenics-dose/) | Calisthenics progression ladders (`dose`) | Multi-form relational cross-references (`Declares`/`Refers`), variadic `(List rung)` with `:slot :rung :index i` list-element spans, multi-option `:repairs` (`:likely` + `:speculative` `:insert-before`), honest no-fix |
| **3** | [`03-order-workflow/`](./03-order-workflow/) | Order fulfillment & SLA workflow | Stacked multi-file preludes (`prelude/types.lisp` + `prelude/workflow.lisp`), `package.json#forma` manifest, `createLanguageFromPackage`, `:emit`, companion Effect 4 service module (`runtime.lisp`) |
| **4** | [`04-api-quota-policy/`](./04-api-quota-policy/) | API rate-limiter & tenant quota budgets | Dual interpretation: one pure `policy.lisp` driving Forma evaluation, Effect 4 TypeScript (`operation.lisp`), and live Z3 + Lean 4 proofs (`laws.lisp`) with off-by-one counterexample replay |

## Run All Tiers

```sh
pnpm turbo build --filter=@forma-language/forma
node examples/domains/verify-all.mjs
```

> Tier 4 requires `z3` and `lean` on `PATH` to run live native proofs (Tiers 1–3 run with Node only).
