# Verified Ledger — Dual-Interpretation Research Example

A self-contained, two-account, single-currency, balanced transfer written once in Forma (`transition.lisp`) and interpreted along two independent paths:

1. **Operational path** — Forma's pure evaluator and generated Effect 4 TypeScript (`operation.lisp`), checked against an independent 350-case reference oracle and an in-memory host layer with fault injection.
2. **Symbolic path** — Z3 SMT and Lean 4 theorems (`laws.lisp`), checking five pure invariants (`L1`–`L5`), replaying concrete counterexamples back through both execution paths, and driving a bounded repair search.

For the full trust contract and report schema (`forma.dual-interpretation.report/v1`), see [RFC 0032](../../docs/rfcs/0032-dual-interpretation.md). For the architectural research note behind this example, see [docs/proposals/forma-thesis.md](../../docs/proposals/forma-thesis.md).

---

## Prerequisites

- **Node.js 24** and **pnpm 10.20** (matching `packageManager` in the root `package.json`).
- From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm turbo build --filter=@forma-language/forma
```

- **Optional native solvers for live proofs:**
  - `z3` on `PATH` (tested with Z3 5.5.0)
  - `lean` on `PATH` (tested with Lean 4.36.0)
- **Without `z3` or `lean` installed:** pass `--offline` to run deterministic evaluator, oracle, Effect, and fixture checks without invoking native solver binaries (note: full live acceptance gates require both `z3` and `lean`).

---

## One-command demo

Run the full dual-interpretation experiment (baseline, `M1`–`M3` mutations, Z3 + Lean proofs, counterexample replay, M1 repair, and the `x = 100` CEGIS search control):

```sh
node examples/verified-ledger/verify.mjs
```

Expected semantic summary (tool versions and report paths are printed alongside):

```text
Baseline        350 cases    50 accepted    300 rejected
Runtime parity  0 differences across 4 revisions × 350 cases
M1 lost cent    50 changes   conservation refuted and replayed
M2 equality     20 changes   eligibility refuted and replayed
M3 wrong amount 50 changes   conservation holds, exact amount refuted
Repair          0 differences from the original on 350 cases
Search control  1 sampled survivor, 0 after replay at x = 100
Solvers         z3=Z3 version ... | lean=Lean (version ...)
Evidence        .context/dual-interpretation/... (sha256:...)
```

### Useful flags

| Command | What it runs |
| --- | --- |
| `node examples/verified-ledger/verify.mjs` | Default full experiment (equivalent to `--gate G3`; requires live `z3` and `lean`) |
| `node examples/verified-ledger/verify.mjs --json` | Machine-readable JSON output |
| `node examples/verified-ledger/verify.mjs --offline --gate G1` | Deterministic oracle, Forma evaluator, and sampling-gap checks without native solvers |
| `node examples/verified-ledger/verify.mjs --offline --gate G4` | Read-only SDK, MCP, and REPL parity checks against the frozen `fixtures/report/recorded-run.json` |
| `node examples/verified-ledger/verify.mjs --gate G0` … `G4` | Run a specific verification stage (`G0` probes/schema, `G1` oracle/evaluator, `G2` Effect + Z3/Lean + mutations, `G3` refinement + repair + adversarial, `G4` SDK/MCP/REPL parity) |

---

## Walkthrough

### 1. Single source of truth: `transition.lisp`, `laws.lisp`, `operation.lisp`

All transfer arithmetic and business guards are authored once in [`transition.lisp`](./transition.lisp) over integer cents `(a = debitBefore, b = creditBefore, n = amount, s = sameAccount)`:

- `rejection-code` checks failure precedence in strict order: `1` (`SameAccount` if `s`), `2` (`InvalidAmount` if `n <= 0`), `3` (`InsufficientFunds` if `n > a`), `0` (`Success` otherwise).
- `transfer-allowed?`, `debit-delta`, `credit-delta`, `next-debit`, and `next-credit` compute the pure state transition.

Both downstream files compose the exact bytes of `transition.lisp` verbatim:

- [`laws.lisp`](./laws.lisp) adds the admitted single-step domain predicate (`0 <= a, b <= 1_000_000`, `-1_000_000 <= n <= 1_000_000`) and eight `prove` obligations grouped into `L1` (eligibility iff), `L2` (conservation), `L3` (exact deltas), `L4` (single-step result bounds), and `L5` (rejection preserves balances).
- [`operation.lisp`](./operation.lisp) wraps `transition.lisp` in a typed Effect 4 service (`LedgerHost.post`) and typed errors (`SameAccount`, `InvalidAmount`, `InsufficientFunds`, `HostRefused`). It translates `rejection-code` into typed failures and posts `[debit-delta, credit-delta]` atomically without duplicating any arithmetic or guards.

### 2. The `(1, 0, 1, false)` counterexample

Three AST-span mutations (`revisions/index.mjs`) perturb `transition.lisp` in isolation while keeping `laws.lisp`, `operation.lisp`, the oracle, and the host fixed:

- **M1 (one-cent loss):** changes `credit-delta` from `n` to `(- n 1)`. On `(1, 0, 1, false)`:
  - `base` ends at `(0, 1)` with postings `[-1, +1]`.
  - `M1` ends at `(0, 0)` with postings `[-1, 0]` — **1 cent lost**.
  - Z3 refutes `L2-conservation` and `L3-exact-amounts`; the concrete model is replayed through both the Forma evaluator and generated Effect 4 TypeScript (`replayed-counterexample`, `revalidated: true`). Lean 4 reports `unknown`.
- **M2 (equality bug):** changes `(> n a)` to `(>= n a)`, rejecting exact-balance transfers (`20` changed cases, first diff `(1, 0, 1, false)`), refuting `L1-eligibility-if`.
- **M3 (balanced wrong amount):** changes both posting magnitudes to `(- n 1)` (`50` changed cases, first diff `(1, 0, 1, false)` ending at `(1, 0)` with deltas `[0, 0]`). **Conservation (`L2`) still holds with 0 violations**, while **exactness (`L3`) is refuted and replayed** — demonstrating why conservation alone is not enough.

### 3. The host refusal trace

Pure laws do not cover storage or external-service failures. The operational harness (`effect/index.mjs`) exercises two independent `LedgerHost` layers:

- On business refusal (e.g., `(1, 0, 1, true)` → `SameAccount`), `attemptedPosts = 0`, `committedDeltas = []`, `unchangedState = true`.
- On injected host refusal (e.g., `(100, 50, 25, false)` with a refusing `LedgerHost`), the pure transition succeeds and submits one atomic post, the host refuses with typed `HostRefused`, and the trace records `outcome: "HostRefusal"`, `attemptedPosts: 1`, `committedDeltas: []`, `unchangedState: true` (zero partial commits).

### 4. M1 bounded repair search

`repair/index.mjs` takes the broken `M1` source and enumerates a fixed 3-candidate AST grammar (`m1-credit-delta-neighbors/v1`) for `credit-delta`: `(- n 1)`, `n`, and `(+ n 1)`.

- Candidates are ranked solely from law evidence and dual execution (no access to the original source, oracle, or unseen test case during ranking).
- Both neighbors fail `L2-conservation` and `L3-exact-amounts`; `n` passes all checks, recovers `0` differences across all 350 grid cases, passes the unseen valid transfer case, passes `L1`–`L5`, and passes the host-refusal check.
- A separate exhausted-grammar test omits `n` and verifies that no candidate is falsely accepted.

### 5. Inspecting the same run via SDK, MCP, REPL, and Reader

All four clients inspect the same RFC 0032 report schema (`fixtures/report/recorded-run.json`) with read-only, zero-capability semantics:

- **SDK (`examples/verified-ledger/sdk/index.mjs`):** `createLedgerInspectionClient()` exposes `openReport`, `selectRevision`, `inspectLaw`, `replayCase`, `compareRevisions`, and `closeSession` with schema validation, source-digest pinning, and bounded session TTLs.
- **MCP (`forma mcp`):** exposes the six read-only `lab_*` tools (`lab_open_report`, `lab_select_revision`, `lab_inspect_law`, `lab_replay_case`, `lab_compare_revisions`, `lab_close_session`) confined to the workspace root, with zero file writes and zero host capabilities.
- **REPL (`:lab`):** exposes matching `:lab open`, `:lab rev`, `:lab law`, `:lab replay`, `:lab compare`, `:lab close`, and `:lab help` commands returning deterministic JSON with MCP parity.
- **Browser Reader:** open `/playground/read?example=ledger` (or `https://forma-lang.com/playground/read?example=ledger`) to inspect the `(1, 0, 1, false)` one-cent loss, postings, laws, source, and recorded native Z3/Lean evidence alongside live in-browser Forma replay. Live browser replay and recorded native solver evidence are always labeled separately, and edits invalidate recorded evidence immediately.

---

## Supported fragment and trust assumptions

- **Supported fragment:** pure linear integer arithmetic (`+`, `-`, comparisons), Booleans, conditionals, and `let` bindings over `Int` and `Bool`; single-step balances `0..1_000_000` and amounts `-1_000_000..1_000_000` (single-step credit result up to `2_000_000`).
- **Trusted components:**
  - The Forma → SMT-LIB 2 (`forma-smtlib/v1`), Forma → Lean 4 (`forma-lean/v1`), and Forma → Effect 4 TypeScript (`forma-effect-ts/v1`) translators are trusted, not mechanically proved.
  - Z3 and Lean 4 reason over unbounded mathematical integers; runtime boundary checks restrict inputs to JavaScript safe integers within the single-step domain.
  - External binaries (`z3`, `lean`, Node.js 24) and the Lean standard axioms (`propext`, `Classical.choice`, `Quot.sound`) are part of the TCB.

---

## What this example does NOT claim

- It is **not** a verified compiler (translation preservation is assumed and cross-checked empirically, not proved in Lean).
- It is **not** a production accounting system or real-money ledger.
- It does **not** model multi-step closure (a valid single step can produce a credit balance of `2_000_000`, above the single-step input cap of `1_000_000`).
- It does **not** provide storage durability, database transactions, concurrency isolation, idempotency keys, authorization, exchange rates, or rounding.
- Passing pure laws on `transition.lisp` says **nothing** about external service behavior or storage atomicity.
- Sampled agreement is **never** a proof; browser replay never masquerades as a live native solver proof.
