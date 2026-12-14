# Proposal: One Rule, Two Interpretations — Forma's Division of Labor Across Lisp, Z3, Lean 4, and Effect 4

> **Status: Proposal / Research Note** · Grounded in the implemented `examples/verified-ledger/` experiment and [RFC 0032](../rfcs/0032-dual-interpretation.md).
>
> **Explicit boundaries:** This note describes a research architecture and an in-memory reference experiment. It is **not** a verified compiler and **not** a production accounting system. Translation correctness between Forma, SMT-LIB 2, Lean 4, and Effect 4 TypeScript is currently **trusted, not mechanically proved**.

---

## 1. The thesis in one sentence

When a domain rule is authored once as a pure, typed Lisp function in Forma, the same source bytes can be interpreted along two independent paths — **operationally** (Forma evaluator + generated Effect 4 TypeScript) and **symbolically** (Z3 SMT + Lean 4 theorems) — so that behavioral changes produce both concrete replayed counterexamples and explicit, non-collapsed per-law evidence without duplicating business logic.

---

## 2. Why four tools, and who owns what

No single tool in this stack does everything well. The experiment in `examples/verified-ledger/` assigns each tool the narrow job it is built for, connected by content-addressed SHA-256 digests and normalized evidence reports (`forma.dual-interpretation.report/v1`):

| Layer | Role in `examples/verified-ledger/` | What it establishes | What it does **not** establish |
| --- | --- | --- | --- |
| **Forma (typed Lisp)** | Single source of truth (`transition.lisp`), Hindley–Milner type checking, pure evaluator, AST-span edits for mutations (`M1`–`M3`) and bounded repair candidates | Deterministic pure execution, exact AST provenance, verbatim composition into `laws.lisp` and `operation.lisp` | Universal quantification over all inputs; runtime storage durability |
| **Z3 (SMT solver)** | Automated refutation and unsatisfiability checking (`forma-smtlib/v1`) over linear integer arithmetic + Booleans | `z3-unsat` when a negated law has no integer model; concrete counterexample models and premise-reachability witnesses | Kernel-checked proof objects (Z3 is trusted as a solver, though every model is independently replayed) |
| **Lean 4 (proof assistant)** | Kernel-checked theorem checking (`forma-lean/v1`) with an explicit axiom check (`propext`, `Classical.choice`, `Quot.sound`) | `lean-checked` evidence independent of SMT solver internals; returns `unknown` when tactics fail on broken revisions | Fast counterexample generation; translation soundness from Forma AST to Lean |
| **Effect 4 (TypeScript)** | Typed operational wrapper (`operation.lisp` → `forma-effect-ts/v1`) executing against an explicit `LedgerHost.post` capability | Typed business failures (`SameAccount`, `InvalidAmount`, `InsufficientFunds`), typed operational fault (`HostRefused`), zero host calls on business refusal, zero partial commits on host refusal | Pure mathematical laws; real database durability, concurrency, or authorization |

### Single source of truth, verbatim composition

A common failure mode in formal-methods demos is hand-translating a specification into a prover while maintaining a separate implementation in application code. In `examples/verified-ledger/`, all transfer arithmetic and guards live once in `transition.lisp`:

- `rejection-code` (`0 = Success`, `1 = SameAccount`, `2 = InvalidAmount`, `3 = InsufficientFunds`)
- `transfer-allowed?`
- `debit-delta`, `credit-delta`
- `next-debit`, `next-credit`

Both `laws.lisp` (symbolic obligations `L1`–`L5`) and `operation.lisp` (Effect 4 service wiring) compose the exact bytes of `transition.lisp` verbatim. `operation.lisp` translates the scalar `rejection-code` into typed Effect errors and invokes `LedgerHost.post`, but never recomputes `a - n`, `b + n`, or a second funds check. Every report records the SHA-256 hashes of `transition.lisp`, `laws.lisp`, and `operation.lisp` inside its canonical `evidenceHash`.

---

## 3. The concrete example: a balanced two-account transfer

The domain is a single-step, single-currency, two-account transfer in integer cents over `(debitBefore, creditBefore, amount, sameAccount)`, abbreviated `(a, b, n, s)`:

- Admitted single-step input bounds: `0 <= a <= 1_000_000`, `0 <= b <= 1_000_000`, `-1_000_000 <= n <= 1_000_000`, `s ∈ {false, true}`.
- Deterministic acceptance corpus: `a ∈ 0..4`, `b ∈ 0..4`, `n ∈ -1..5`, `s ∈ {false, true}` in ascending order (`s` varying fastest) — exactly **350 cases** (50 `Success`, 175 `SameAccount`, 50 `InvalidAmount`, 75 `InsufficientFunds`).
- Independent reference oracle (`examples/verified-ledger/oracle/`): zero imports of Forma, generated TypeScript, or solvers. On the baseline, the oracle, Forma evaluator, and generated Effect 4 TypeScript agree on all **350/350** cases (`0` differences across `4 revisions × 350 cases = 1,400` observations per path).

Five law groups (`L1`–`L5`, elaborated into 8 `prove` obligations in `laws.lisp`) specify the pure transition:

- **L1** (`L1-eligibility-if`, `L1-reject-same-account`, `L1-reject-nonpositive`, `L1-reject-insufficient-funds`): success iff `!s && 0 < n && n <= a`, including exact equality `n = a`.
- **L2** (`L2-conservation`): on success, `next-debit + next-credit = a + b` and `debit-delta + credit-delta = 0`.
- **L3** (`L3-exact-amounts`): on success, `next-debit = a - n`, `next-credit = b + n`, `debit-delta = -n`, and `credit-delta = n`.
- **L4** (`L4-bounds`): on success, `0 <= next-debit <= 1_000_000` and `0 <= next-credit <= 2_000_000`.
- **L5** (`L5-rejection-preserves`): on rejection, both balances are unchanged and both posting deltas are `0`.

Every guarded law is also checked for non-vacuity: its premise must be satisfiable (witnessed and replayed) and exercised by at least one case in the 350-case corpus.

---

## 4. The `(1, 0, 1, false)` one-cent loss and mutant comparison

To test whether the pipeline actually catches semantic regressions without touching the laws, oracle, or host, three AST-span mutations are applied in isolation to `transition.lisp`:

| Revision | AST edit in `transition.lisp` | Grid diffs (of 350) | First changed tuple | Conservation (`L2`) | Exactness (`L3`) | Eligibility (`L1`) |
| --- | --- | ---: | --- | --- | --- | --- |
| `base` | Canonical source | 0 | — | `z3-unsat` + `lean-checked` | `z3-unsat` + `lean-checked` | `z3-unsat` + `lean-checked` |
| `M1` | `credit-delta`: `n` → `(- n 1)` | 50 | `(1, 0, 1, false)` | **Refuted** (Z3 + replay); Lean `unknown` | **Refuted** (Z3 + replay); Lean `unknown` | `z3-unsat` + `lean-checked` |
| `M2` | `rejection-code`: `(> n a)` → `(>= n a)` | 20 | `(1, 0, 1, false)` | `z3-unsat` + `lean-checked` | `z3-unsat` + `lean-checked` | **Refuted** (`L1-eligibility-if`, Z3 + replay) |
| `M3` | `debit-delta`: `(- 0 n)` → `(- 0 (- n 1))` and `credit-delta`: `n` → `(- n 1)` | 50 | `(1, 0, 1, false)` | **Holds** (`0` violations) | **Refuted** (Z3 + replay) | `z3-unsat` + `lean-checked` |

### Tracing M1 on `(1, 0, 1, false)`

On `a = 1`, `b = 0`, `n = 1`, `s = false`:

- **Base** accepts the transfer, posts `[-1, +1]`, and ends at `(0, 1)` (sum `1`).
- **M1** accepts the transfer, posts `[-1, 0]`, and ends at `(0, 0)` (sum `0` — one cent vanished).
- **Z3** refutes `L2-conservation` and `L3-exact-amounts`, returning a concrete integer model that Forma replays on both the evaluator and generated Effect 4 TypeScript (`replayed-counterexample`, `revalidated: true`).
- **Lean 4** cannot close the broken theorem and reports `unknown` — it never fabricates a proof.
- **Bounded repair** (`m1-credit-delta-neighbors/v1`) enumerates `(- n 1)`, `n`, `(+ n 1)` against the original laws and dual runtime checks, rejects both neighbors, selects `n`, and recovers `0` differences across all 350 grid cases, the unseen repair evaluation case, `L1`–`L5`, and the `HostRefusal` trace.

### Why M3 matters: conservation is not exactness

`M3` subtracts one cent from *both* the debit magnitude and the credit magnitude on every successful transfer. On `(1, 0, 1, false)`, `M3` succeeds with deltas `[0, 0]` and leaves balances at `(1, 0)`.

- Total money is conserved (`1 + 0 = 1`, `0 + 0 = 0`), so **M3 has 0 conservation violations and `L2-conservation` still passes**.
- Yet the transfer moved the wrong amount on all 50 successful cases, so **`L3-exact-amounts` is refuted and replayed**.

This demonstrates two design rules enforced by RFC 0032:

1. A superficially balanced implementation (like `M3`) cannot pass as a repair when exactness is checked separately.
2. Per-law evidence grades (`sampled-agreement`, `z3-unsat`, `lean-checked`, `replayed-counterexample`, `replayed-witness`, `unknown`, `unsupported`, `timeout`, `unavailable`) are never collapsed into a single boolean "verified" flag.

---

## 5. Closing the sampling gap: the `#243` `x = 100` CEGIS control

Finite sampling is fast and browser-safe, but it can miss edge cases outside the sampled grid. The `#243` regression pins this exact failure mode:

```lisp
(define f [x] (?decision x))
(prove small :vars {:x Int}
  :when (<= x 5)
  :holds (not (f x)))
(prove special :vars {:x Int}
  :when (or (= x 0) (= (+ x 3) 103))
  :holds (not (f x)))
```

With threshold list `[5]`:

1. **Sample-only synthesis (`synthesizeDecision`)** evaluates 11 grid rows (7 applicable to `small`, 1 applicable to `special`). The candidate `(> x 5)` survives every sampled row — even though it violates `special` at `x = 100`.
2. **Solver-guided refinement (`refineDecisionSearch`)** takes each sampled survivor, checks its laws with the configured backend (Z3), receives the counterexample `x = 100`, replays it in the Forma evaluator, adds `{ x: 100 }` to the shared deduplicated corpus, and re-evaluates remaining candidates.
3. With `{ x: 100 }` in the corpus, `(> x 5)` is refuted, leaving **0 survivors** (`status: "exhausted"`). When no solver backend is available, the search reports `unresolved` rather than promoting a sample-only survivor to a proof.

---

## 6. Supported fragment and trust assumptions

### Supported symbolic fragment

- Pure scalar functions over `Int` and `Bool` with linear integer arithmetic (`+`, `-`, comparisons), Boolean connectives (`and`, `or`, `not`), `if` conditionals, `let` bindings, and flattened record fields.
- `prove` obligations with explicit `:vars`, `:when`, and `:holds` clauses.
- Single-step transfer domain (`0..1_000_000` input balances, `-1_000_000..1_000_000` amount, up to `2_000_000` single-step credit result).

### Trust assumptions (explicitly recorded in every report)

Every generated report carries `unresolvedAssumptions` and binds its `evidenceHash` to its exact source digests and tool versions:

1. **Trusted translation:** `forma-smtlib/v1`, `forma-lean/v1`, and `forma-effect-ts/v1` are trusted to preserve the semantics of `transition.lisp`, `laws.lisp`, and `operation.lisp`. Dual execution and model replay cross-check them empirically, but do not formally prove translation preservation.
2. **Mathematical `Int` vs. JavaScript safe integers:** Z3 and Lean 4 reason over unbounded mathematical integers; the JavaScript/Effect runtime uses IEEE-754 safe integers (`±(2^53 - 1)`), guarded by explicit host-boundary validation on the admitted single-step domain.
3. **External toolchains:** Z3, the Lean 4 kernel (with `propext`, `Classical.choice`, `Quot.sound`), and the Node.js / V8 runtime are part of the trusted computing base.
4. **In-memory host:** `LedgerHost.post` is an in-memory test layer. A passing pure proof says nothing about storage durability, transaction isolation, authorization, or network behavior.

---

## 7. Unsolved questions and future work

These questions are deliberately out of scope for the current experiment and tracked as separate work:

1. **Formalizing translation preservation in Lean 4:** Mechanize the pure Forma core semantics `Eval(e, env, v)` in Lean 4, express the Lean and SMT-LIB 2 translators as verified relations over that AST, prove range-safety side conditions for JS safe integers, and either reconstruct Z3 proof certificates in Lean or restrict soundness-critical claims to Lean-checked theorems (see [RFC 0032 §9](../rfcs/0032-dual-interpretation.md#9-what-would-be-needed-to-formally-prove-translation-correctness)).
2. **Multi-step ledgers and state-space closure:** A valid single step `(1_000_000, 1_000_000, 1_000_000, false)` produces `(0, 2_000_000)`, which exits the single-step input cap. Modeling multi-step sequences requires an explicit state invariant and overflow/cap policy.
3. **Durability, idempotency, and concurrency:** Extending beyond an in-memory host requires modeling idempotency keys, crash recovery, serializability, and authorization boundaries.
4. **Generalizing synthesis and repair:** The M1 repair search intentionally uses a tiny 3-candidate AST grammar (`(- n 1)`, `n`, `(+ n 1)`), and `refineDecisionSearch` covers bounded comparison sketches (`>`, `>=`). Scaling to richer grammars without sacrificing sound refutation and finite budgets remains open.
5. **Recovering general semantic REPL/store operations:** Integrating the narrow read-only `:lab` / `lab_*` inspection layer with a general content-addressed revision store (RFC 0029) is deferred to a separate track.
