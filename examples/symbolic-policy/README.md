# Symbolic Policy Example (`@forma-language/prelude-symbolic`)

Demonstrates writing a pure onboarding completion policy (`can-complete?`) in
Forma, proving its safety invariants and solving for a concrete blocked
employee state with `@forma-language/prelude-symbolic`, and executing the exact same
policy function at runtime with `@forma-language/core/evaluator`.

## Files

- `forma.json` — Forma package manifest declaring `@forma-language/prelude-symbolic`.
- `src/policy.lisp` — `Employee` closed record type, `can-complete?` pure
  policy, two `prove` obligations, and one `solve` obligation.
- `index.mjs` — runs symbolic verification via `SymbolicPreludeService` +
  `SymbolicPreludeLayer` and evaluates `can-complete?` at runtime.
- `index.test.mjs` — Node test asserting proofs, revalidated witness output,
  and runtime evaluation.

## Run

```sh
node index.mjs
node --test index.test.mjs
```
