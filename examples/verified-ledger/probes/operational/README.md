# Card 0A — Operational Source Feasibility Probe

Falsifiable probe testing whether a single pure Forma source file (`shared-transition.lisp`) can drive **both** the Forma evaluator and a compiled, strict-typechecked Effect 4 TypeScript operational wrapper without duplicating arithmetic or guard logic.

## Running the probe

Ensure `@forma-language/forma` is built first (`pnpm turbo build --filter=@forma-language/forma`), then run:

```sh
node examples/verified-ledger/probes/operational/probe.mjs
node --test examples/verified-ledger/probes/operational/probe.test.mjs
```

For G0 integration (`verify.mjs --gate G0`), import `runOperationalProbe` from `./probes/operational/probe.mjs`. It returns a machine-readable JSON object with `{ probe, ok, versions, hashes, passing, incompatible, constantEdit }`. An optional `{ artifactsDir }` parameter writes generated `.ts` / `.mjs` files into a caller-managed directory instead of an ephemeral cleaned-up temp folder.

## Files

- `shared-transition.lisp` — Pure scalar transfer helpers (`rejection-code`, `transfer-allowed?`, `debit-delta`, `credit-delta`, `next-debit`, `next-credit`) with `(: ...)` signatures, `if`, `<=`, `>`, `=`, `+`, and `-` over `(a, b, n, s)`.
- `effect-wrapper.lisp` — Typed Effect 4 wrapper (`SameAccount`, `InvalidAmount`, `InsufficientFunds`, `HostRefused`, `Posting`, `TransferResult`, `LedgerHost`, and `execute-transfer`) composed directly with the verbatim bytes of `shared-transition.lisp`.
- `incompatible.lisp` — Intentionally incompatible negative control (`bad-guard` uses an `Int` as an `if` condition).
- `probe.mjs` — Runs the Forma evaluator, Effect 4 TypeScript generator, strict `tsc` typecheck + `any`-escape check + emit, Node/Effect execution, incompatible-input check, and single-constant edit propagation check.
- `probe.test.mjs` — `node:test` assertions over `runOperationalProbe()`.

## Shared syntax & type compatibility

Empirical checks against `@forma-language/forma` (`evaluate`) and `@forma-language/forma/mechanics` (`generateEffectProgram`) establish that the following subset is accepted **verbatim** by both pipelines (and also passes `@forma-language/forma/verification` `elaborateSymbolicProgram`):

| Construct | Example | Evaluator | Effect generator | Notes |
| --- | --- | --- | --- | --- |
| Explicit signatures | `(: next-debit (-> Int Int Bool Int))` | Accepted | **Required** | Omitting `(: ...)` passes evaluator but fails Effect projection (`mechanics/top-level-form`). |
| Scalar types | `Int`, `Bool` | JS `number`, `boolean` | TS `number`, `boolean` | Generated TS wraps `Int` arithmetic in `__formaInt` (safe-integer range check + `-0` normalization). |
| Conditionals | `(if c a b)`, `(cond c a ... :else z)` | Accepted | Accepted | Condition must be `Bool` in Effect; evaluator allows truthiness. |
| Arithmetic & comparisons | `+`, `-` (binary & unary), `<=`, `>`, `=` | Accepted | Accepted | Integer-only in `Int`-typed functions. |
| Boolean logic | `and` (binary & n-ary), `or`, `not` | Accepted | Accepted | Compiles to JS `&&`, `||`, `!`. |
| Local bindings | `(let [x e] body)` | Accepted | Accepted | Compiles to `const` bindings. |
| Tuples & records | `(Tuple Int Int)`, `(type Pair {:x Int :y Int})` | Accepted | Accepted | Representation differs at JS boundary (see below). |

## Representation & composition findings

1. **No business-logic duplication or syntax adapter needed for pure scalar helpers.** Because `evaluate` (and `elaborateSymbolicProgram`) accept `(: ...)` signatures, `shared-transition.lisp` can carry its signatures directly and be concatenated verbatim with `effect-wrapper.lisp` for `Mechanics.generateEffectProgram`.
2. **JS value representation differences at the boundary:**
   - **Scalars (`Int`, `Bool`):** identical JS `number` and `boolean` values on both paths.
   - **Records:** `evaluate` returns a JS `Map` with colon-prefixed string keys (e.g. `Map { ':debit-after' => 7 }`), whereas generated Effect TS returns a plain JS object with string keys (`{ "debit-after": 7 }`). Callers normalizing outputs across both paths should convert evaluator `Map` keys by stripping the leading `:`.
   - **Generated TS identifier mapping:** kebab-case Forma names become camelCase (`next-credit` -> `nextCredit`), and `?`-suffixed predicates receive an `is` prefix (`transfer-allowed?` -> `isTransferAllowed`).
3. **Single-constant edit sensitivity:** Replacing `(- n 0)` with `(- n 1)` in `shared-transition.lisp` changes both the evaluator output (`next-credit 1 0 1 false`: `1 -> 0`) and the compiled Effect TS output (`executeTransfer(1, 0, 1, false)["credit-after"]`: `1 -> 0`) identically, with distinct generated TypeScript SHA-256 hashes.

## Limitations & incompatibilities discovered

- **Projection phase vs check phase:** If a top-level `define` lacks a `(: ...)` signature, `generateEffectProgram` stops at `phase: "project"` with `mechanics/top-level-form` before running `phase: "check"`.
- **Evaluator truthiness vs strict `Bool`:** `incompatible.lisp` (`(if a (- a n) a)` where `a: Int`) evaluates to `3` in the Forma evaluator with zero diagnostics, but is rejected by `generateEffectProgram` at `phase: "check"` with `typecheck/type-mismatch` (`Expected Bool, found Int`) at the exact source span, emitting no code.
- **Float literals in `Int` functions:** `(+ x 1.5)` evaluates to `KFloat(3.5)` in the evaluator but is rejected by the Effect checker with `typecheck/type-mismatch` (`Expected Int, found Float`).
- **Bounded integer semantics:** Generated TypeScript enforces JS `Number.isSafeInteger` via `__formaInt` at runtime; host boundary validation for the experiment's admitted domain (`[0, 1_000_000]` balances, `[-1_000_000, 1_000_000]` amounts) must still happen before entering the model.
- **ESM resolution of compiled temp modules:** Dynamically importing compiled `.mjs` output that imports `"effect"` requires the emitted file to live inside a directory whose ancestor chain contains `node_modules/effect` (not `/tmp`). `probe.mjs` uses an ephemeral temp directory under its own folder and removes it in `finally`.
