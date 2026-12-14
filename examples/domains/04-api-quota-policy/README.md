# Tier 4 · API Rate-Limiter & Tenant Quota Policy

Demonstrates **dual interpretation** from one pure scalar source of truth (`policy.lisp`) composed verbatim across four targets:

1. **Forma Evaluator** (`@forma-language/forma`) — executes `deny-code`, `request-allowed?`, and `next-remaining` directly.
2. **Effect 4 TypeScript** (`operation.lisp` + `Mechanics.generateEffectProgram`) — translates scalar deny codes into typed failures (`TenantSuspended`, `InvalidCost`, `BurstLimitExceeded`, `QuotaExhausted`, `MeterUnavailable`) and calls `QuotaMeter.consume` only on admitted requests.
3. **Z3 SMT Solver** (`laws.lisp`) — discharges all 4 safety laws (`unsat`) and refutes an off-by-one burst defect (`(> cost burstLimit)` -> `(> cost (+ burstLimit 1))`) with a concrete counterexample replayed in the Forma evaluator.
4. **Lean 4 Prover** (`laws.lisp`) — independently checks all 4 safety laws (`checked`) using standard axioms only (`propext`, `Quot.sound`, `Classical.choice`).

## Files

- `policy.lisp` — pure scalar quota admission and deduction logic (`deny-code`, `request-allowed?`, `next-remaining`).
- `laws.lisp` — 4 symbolic invariants (`quota-nonnegative`, `quota-exact-deduction`, `burst-cap-enforced`, `denial-preserves-quota`) over admitted integer bounds.
- `operation.lisp` — Effect 4 operational wrapper (`QuotaMeter`, `admit-request`).
- `test.mjs` — `node:test` verification suite covering evaluator, Z3, Lean 4, defect refutation + replay, and Effect 4 codegen.

## Run

```sh
export PATH="$HOME/.elan/bin:/opt/homebrew/bin:$PATH"
node --test examples/domains/04-api-quota-policy/test.mjs
```
