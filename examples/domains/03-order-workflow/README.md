# Tier 3 · Order Fulfillment & SLA Workflow

A multi-file stacked prelude domain for e-commerce order fulfillment and approval workflows, paired with an Effect 4 TypeScript operational runtime module.

## What This Example Demonstrates

- **Ordered multi-file prelude stack**:
  - [`prelude/types.lisp`](./prelude/types.lisp) declares shared IR types (`RoleIR`, `StageIR`) and base forms (`role`, `stage`) introducing `RoleDecl` and `StageDecl`.
  - [`prelude/workflow.lisp`](./prelude/workflow.lisp) stacks on top, declaring `transition` and `sla` forms that reference `StageDecl` and `RoleDecl` across prelude files.
- **Forma 0.8+ `package.json#forma` manifest**:
  - [`package.json`](./package.json) lists `"prelude": ["prelude/types.lisp", "prelude/workflow.lisp"]` and `"diagnostics": "diagnostics.json"`, so `createLanguageFromPackage` and bundling tools discover the ordered stack automatically.
- **Validation hooks, repairs, examples, rejects, and emission**:
  - `:check` hooks enforce `orders/invalid-role-level`, `orders/self-transition`, and `orders/nonpositive-sla`.
  - Numeric bound violations attach `:repair` edits (`Clamp level to 1`, `Clamp level to 5`, `Set max-hours to 1`, `Set target-hours to 1`) verified by `:rejects`.
  - `:emit` hooks lower declarations to clean IR/TS record expressions.
  - [`diagnostics.json`](./diagnostics.json) documents every `orders/*` code and is verified by `forma prelude check --catalog`.
- **Effect 4 TypeScript emission**:
  - [`runtime.lisp`](./runtime.lisp) defines typed errors (`SameStage`, `InvalidSla`, `OrderStoreFailure`), an `OrderStore` service, and `advance-order`, compiling cleanly through `Mechanics.generateEffectProgram`.

## Files

- `prelude/types.lisp` — `role` and `stage` forms (`Declares RoleDecl`, `Declares StageDecl`, `Refers RoleDecl`)
- `prelude/workflow.lisp` — `transition` and `sla` forms (`Refers StageDecl`, `Refers RoleDecl`)
- `diagnostics.json` — Diagnostic catalog for all `orders/*` codes
- `package.json` — Package manifest with `forma.prelude` array and `forma.diagnostics`
- `orders.lisp` — Fulfillment workflow (`ops`, `finance`, `vp`; `received` → `verified` → `packed` → `shipped`)
- `runtime.lisp` — Companion Effect 4 operational module (`OrderStore`, `advance-order`)
- `test.mjs` — `node:test` verification suite

## Running Tests

From the repository root (after `pnpm turbo build --filter=@forma-language/forma`):

```sh
node --test examples/domains/03-order-workflow/test.mjs
```
