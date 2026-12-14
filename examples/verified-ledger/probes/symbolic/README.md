# Card 0B · Symbolic Proof Feasibility Probe

This directory holds the W0 falsifiable probe for symbolic verification of the two-account single-step transfer using the public Forma SDK (`@forma-language/forma`, `@forma-language/forma/verification`, `@forma-language/forma/node`) with real native `z3` and `lean` binaries.

## Files

- `transfer-probe.lisp` — Pure transfer helpers (`in-domain?`, `transfer-eligible?`, `debit-after`, `credit-after`) over `(debitBefore, creditBefore, amount, sameAccount)` with linear integer guards, a Boolean `sameAccount` flag, and two `(prove ...)` laws (`transfer-conservation`, `transfer-nonnegative`).
- `probe.mjs` — Exports `runSymbolicProbe(options?)` for Gate G0 (`verify.mjs --gate G0`) and can also be executed directly (`node examples/verified-ledger/probes/symbolic/probe.mjs [--json]`).
- `probe.test.mjs` — `node --test` wrapper asserting all probe invariants.

## Running

Build `@forma-language/forma` first and ensure `z3` and `lean` are on `PATH`:

```sh
export PATH="$HOME/.elan/bin:/opt/homebrew/bin:$PATH"
pnpm turbo build --filter=@forma-language/forma
node examples/verified-ledger/probes/symbolic/probe.mjs
node --test examples/verified-ledger/probes/symbolic/probe.test.mjs
```

Note on package resolution: `probe.mjs` imports `@forma-language/forma`, `@forma-language/forma/verification`, and `@forma-language/forma/node` first, and falls back to `../../../../packages/forma/dist/{index,verification,node}.mjs` when executed directly in a monorepo checkout without an installed `examples/verified-ledger/node_modules` (the same pattern used by `examples/symbolic-policy/index.mjs`).

## Observed Results (Native Solvers)

Measured on base SHA `f0032975934c2ebee1d32760f1f7aff6373577c0`:

- **Z3**: `Z3 version 5.5.0 - 64 bit` (`forma-smtlib/v1`)
- **Lean**: `Lean (version 4.36.0, arm64-apple-darwin24.6.0, commit 611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9, Release)` (`forma-lean/v1`)

| Variant | Obligation | Span (line) | `z3-cli` | `lean` | Notes |
| --- | --- | ---: | --- | --- | --- |
| Baseline (`(+ creditBefore amount)`) | `transfer-conservation` | 31 | `unsat` | `checked` | Lean axioms: `["propext", "Quot.sound"]` |
| Baseline (`(+ creditBefore amount)`) | `transfer-nonnegative` | 40 | `unsat` | `checked` | Lean axioms: `["propext", "Quot.sound"]` |
| One-cent defect (`(- (+ creditBefore amount) 1)`) | `transfer-conservation` | 31 | `counterexample` (`revalidated: true`) | `unknown` | Lean `omega` fails on false theorem; never fabricates `checked` |
| One-cent defect (`(- (+ creditBefore amount) 1)`) | `transfer-nonnegative` | 40 | `unsat` | `checked` | Nonnegativity still holds because `amount > 0` implies `amount - 1 >= 0` |

### Counterexample & Evaluator Replay

On the one-cent defect, Z3 produced the counterexample model:

```json
{ "debitBefore": 1, "creditBefore": 0, "amount": 1, "sameAccount": false }
```

1. `verifyWithBackends` automatically revalidated the model via Forma's internal evaluator (`revalidated: true`).
2. `probe.mjs` independently replayed the same model through `@forma-language/forma`'s public `evaluate()` on both the defective and baseline definitions:
   - **Defect replay**: `eligible: true`, `debitAfter: 0`, `creditAfter: 0`, `sumBefore: 1`, `sumAfter: 0`, `conserved: false` (1-cent loss confirmed).
   - **Baseline replay**: `eligible: true`, `debitAfter: 0`, `creditAfter: 1`, `sumBefore: 1`, `sumAfter: 1`, `conserved: true`.

### Absent-Binary Path

Pointing `createZ3CliAdapter({ binary: "/nonexistent/forma-probe-missing-z3" })` and `createLeanBackend({ binary: "/nonexistent/forma-probe-missing-lean" })` at non-existent executables:

- Neither backend throws an unhandled exception or fabricates `unsat`/`checked`.
- Every obligation returns `status: "unknown"` with a concrete diagnostic reason:
  - `z3-cli`: `SMT solver binary '/nonexistent/forma-probe-missing-z3' is unavailable (ENOENT).`
  - `lean`: `spawn /nonexistent/forma-probe-missing-lean ENOENT`

## Discarded Diagnostics, Fragment Limits, and Arithmetic Mismatches

### 1. Discarded Diagnostics in Symbolic Elaboration

`packages/prelude-symbolic/src/symbolic-elaborate.ts` currently suppresses two classes of diagnostics:

- **HM typechecker diagnostics are discarded**: `analyzeModule()` calls `Type.inferProgramAll(core)` inside a `try { ... } catch {}` block and neither inspects its returned diagnostics nor surfaces thrown errors. Empirically verified in `fragmentProbes.discardedHmDiagnostic`: a module containing `(define bad-helper [x] (+ x true))` alongside a valid `(prove ...)` elaborates with `ok: true` and `diagnostics: []`.
- **Descriptor elaboration diagnostics are discarded**: `elaborateSymbolicProgram()` invokes `elaborateProgram(source, { prelude, sourceId })` inside a `try { ... } catch {}` and drops its return value and exceptions.

**Implication for W1/W2**: Do not rely on `verifyWithBackends` / `elaborateSymbolicProgram` alone to validate module-wide well-typedness of `transition.lisp` or auxiliary definitions. Always run Forma's typechecker on the authored source as a separate check.

### 2. Supported vs. Unsupported Constructs (Empirically Verified)

| Construct | Symbolic Elaborator | SMT-LIB2 (`z3-cli`) | Lean 4 (`lean`) | Observed Behavior |
| --- | --- | --- | --- | --- |
| Linear `Int` + `Bool` + `if` + pure `define` | Supported | Supported | Supported | Inlined and proved by both Z3 and Lean `omega` |
| Sequential `let` bindings | Supported | Supported | Supported | Emitted as nested `let` in both SMT-LIB2 and Lean |
| Closed `Int`/`Bool` records | Supported | Supported | Supported | Flattened to scalar `Int`/`Bool` vars before emission |
| Keyword `Union` / nullary `Tagged` enums | Supported | Supported | **Unsupported** | `emitLean` returns `undefined` -> Lean reports `status: "unsupported"` |
| `(solve ...)` witness queries | Supported | Supported | **Unsupported** | `emitLean` only accepts `kind === "prove"` -> Lean reports `status: "unsupported"` |
| Multiplication (`*`), `abs`, `min`, `max` | Supported | Supported | **Unsupported** | `emitLean` throws `TypeError` (caught) -> `undefined` -> `status: "unsupported"` |
| Non-nullary `Tagged` ADTs (with payloads) | **Rejected** | N/A | N/A | `symbolic/unsupported-type` |
| Vector / tuple / list / set literals (`[a b]`) | **Rejected** | N/A | N/A | `symbolic/unsupported-type` |
| `/`, `mod`, `rem`, strings, lambdas, recursion, effects | **Rejected** | N/A | N/A | `symbolic/unsupported-op` / effect rejection |

**Implication for W1/W2**: To obtain both Z3 and Lean evidence on L1–L5, keep the shared transition helpers and Lean-checked laws in the `Bool` + linear `Int` (+ optional `let` / closed `Int`/`Bool` record) fragment. Use Z3 `(solve ...)` queries for premise-reachability witnesses (expecting Lean to report `unsupported` on `solve`), and keep tagged error unions or posting vectors outside the Lean theorem statements (or represent failure tags as separate Z3-only obligations / runtime oracle checks).

### 3. Unbounded Mathematical Integers vs. Bounded Runtime Arithmetic

- **Prover model**: Both Z3 (`Int`) and Lean (`Int`) reason over unbounded mathematical integers ($\mathbb{Z}$).
- **Runtime model**: Forma's JavaScript evaluator and generated Effect TypeScript execute integers as IEEE-754 `number` values, which are exact only in `[Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]` (`[-(2^53 - 1), 2^53 - 1]`).
- **Mismatch**: Without domain bounds, Z3 and Lean prove conservation for inputs such as `debitBefore = 9007199254740991`, `creditBefore = 9007199254740991`, `amount = 1`, where JS arithmetic loses precision. Conversely, `verifyWithBackends` rejects any solver model outside `Number.isSafeInteger`, and `emitLean` rejects unsafe integer literals.
- **Mitigation**: The shared contract restricts a single step to `0 <= debitBefore, creditBefore <= 1_000_000` and `-1_000_000 <= amount <= 1_000_000`, so the maximum intermediate balance is `2_000_000` (well below `2^53 - 1`). Soundness of the bridge between mathematical proofs and runtime execution depends on (1) enforcing safe-integer and domain validation at the host boundary before entering the model, and (2) stating `in-domain?` explicitly in the laws.
