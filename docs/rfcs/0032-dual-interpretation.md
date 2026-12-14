# RFC 0032: Dual-interpretation trust contract and normalized evidence report

| | |
| --- | --- |
| Status | Proposed (schema validator and synthetic test fixtures implemented in `examples/verified-ledger/fixtures/report/`; end-to-end ledger pipeline proposed) |
| Created | 2026-12-14 |
| Related | [RFC 0012: checked evaluation](./0012-checked-evaluation.md), [RFC 0015: tests in Forma](./0015-tests-in-forma.md), [RFC 0016: host call journals](./0016-host-call-journals.md), [RFC 0022: programmable type system](./0022-programmable-type-system.md), [RFC 0028: bounded verification](./0028-bounded-verification.md), [RFC 0029: content-addressed codebase store](./0029-content-addressed-codebase-store.md) |
| Scope | Trust boundary, domain contract, source composition, execution traces, normalized report schema, evidence grades, and invalidation rules for the dual-interpretation verified-ledger experiment |

## 1. Motivation and scope

Forma can interpret a single pure rule along two independent paths:

1. **Operational interpretation** — evaluating the rule in the Forma evaluator and emitting runnable Effect TypeScript that executes against a typed host capability.
2. **Symbolic interpretation** — elaborating the same pure rule together with explicit laws into SMT-LIB 2 (for Z3) and Lean 4 (for kernel-checked theorems), replaying any solver model back through the operational paths.

This RFC defines the trust contract for the **two-account, single-currency, balanced transfer** research example (`examples/verified-ledger/`). It specifies what the evidence establishes, what it cannot establish, how reports are hashed and invalidated, and where the trusted computing base (TCB) lies.

**Explicit non-goals:** This example uses an in-memory host. It is **not** a production accounting system, a verified compiler, or a model of real money, external storage durability, concurrency, idempotency, exchange rates, or rounding. A passing proof of the pure transition says nothing about storage atomicity, authorization, or external service behavior.

## 2. Admitted domain and host boundary

All monetary values are **integer cents**. Inputs are ordered as the 4-tuple `(debitBefore, creditBefore, amount, sameAccount)`, abbreviated `(a, b, n, s)`.

| Input | Type | Admitted domain | Notes |
| --- | --- | --- | --- |
| `debitBefore` (`a`) | `Int` | `0 <= a <= 1_000_000` | Nonnegative starting debit balance |
| `creditBefore` (`b`) | `Int` | `0 <= b <= 1_000_000` | Nonnegative starting credit balance |
| `amount` (`n`) | `Int` | `-1_000_000 <= n <= 1_000_000` | Signed transfer request; non-positive values are rejected by business rules |
| `sameAccount` (`s`) | `Bool` | `false \| true` | Abstract rejection flag; no account lookup occurs |

### Boundary validation and single-step cap

- **Host boundary validation:** Before entering the pure model, the runtime host boundary validates that `a`, `b`, and `n` are JavaScript safe integers (`Number.isSafeInteger`), within the admitted bounds above, and that `s` is strictly a Boolean (`typeof s === "boolean"`). Malformed, fractional, unsafe-integer, out-of-range, or non-Boolean inputs fail with a `BoundaryDiagnostic` before any transition logic or host call runs.
- **Single-step cap vs. multi-step non-closure:** The input cap (`0..1_000_000`) bounds a **single transfer step**. A valid step with `a = 1_000_000`, `b = 1_000_000`, `n = 1_000_000`, `s = false` produces `(0, 2_000_000)`, which exceeds the single-step input cap for `creditBefore`. This contract **does not assert closure** under repeated transfers; multi-step ledgers require a separate state-space and overflow model.

### Deterministic finite corpus

The finite acceptance grid enumerates `a = 0..4`, `b = 0..4`, `n = -1..5`, `s = false, true` in ascending order with the rightmost dimension (`s`) varying fastest, yielding exactly **350** unique tuples:

- `Success`: **50**
- `SameAccount`: **175**
- `InvalidAmount`: **50**
- `InsufficientFunds`: **75**

Named edge cases outside the 350-case grid (exact upper bounds, credit reaching `2_000_000`, over-limit input, fractional and unsafe integers, invalid Boolean, host refusal, and an unseen valid repair-evaluation amount) are reported separately so the 350 denominator remains invariant.

## 3. Canonical representation and failure precedence

Failure checks follow a strict, total precedence order. The first matching condition determines the canonical outcome:

| Priority | First matching condition | Canonical outcome | Resulting balances | Postings and host calls |
| ---: | --- | --- | --- | --- |
| 1 | Malformed or out-of-domain input at host boundary | `BoundaryDiagnostic` | Unchanged `(a, b)` | 0 postings, 0 host calls |
| 2 | `s === true` | `SameAccount` | Unchanged `(a, b)` | 0 postings, 0 host calls |
| 3 | `n <= 0` | `InvalidAmount` | Unchanged `(a, b)` | 0 postings, 0 host calls |
| 4 | `n > a` | `InsufficientFunds` | Unchanged `(a, b)` | 0 postings, 0 host calls |
| 5 | Otherwise (`!s && 0 < n && n <= a`) | `Success` | `(a - n, b + n)` | Exactly 2 ordered deltas `[-n, +n]` in 1 atomic post request |

### Separate operational fault: `HostRefusal`

When the pure transition returns `Success` and the operational wrapper submits the single atomic post request `[-n, +n]`, the host layer may refuse the commit (exercised via harness fault injection). `HostRefusal` is a distinct typed operational failure:

- It is **not** part of the pure transition's failure precedence and is **not** proved by pure transition laws.
- Its trace records `attemptedPosts = 1`, `committedDeltas = []`, and `unchangedState = true`.

## 4. Source mapping and composition boundaries

To prevent silent divergence between what is proved and what is executed, the experiment enforces a single source of truth:

1. **Canonical pure source (`examples/verified-ledger/transition.lisp`):** Authors all transfer arithmetic and business guards once.
2. **Symbolic composition (`examples/verified-ledger/laws.lisp`):** Composes the exact bytes of `transition.lisp` verbatim with the law declarations (`L1`–`L5`), preserving source maps back to `transition.lisp` and `laws.lisp`.
3. **Operational composition (`examples/verified-ledger/operation.lisp`):** Composes the exact bytes of `transition.lisp` verbatim with the Effect capability wiring, preserving source maps back to `transition.lisp` and `operation.lisp`.

### Boundary rules

- The operational wrapper may translate the pure transition outcome into typed Effect errors and submit the atomic posting deltas.
- The wrapper **must not** recompute transfer arithmetic (`a - n`, `b + n`, `[-n, +n]`) or maintain a second funds/amount/same-account guard.
- Handwritten TypeScript substitutes for generated Effect execution are **prohibited**. A minimal typed signature shim or deterministic representation adapter is permitted only if Gate G0 demonstrates its necessity and automated drift tests detect any divergence from the canonical source.
- Every report records the SHA-256 digests of `transition.lisp`, `laws.lisp`, and `operation.lisp` (and any composition manifest), binding all downstream observations to the exact source bytes.

## 5. Success, refusal, and pure-law traces

### Operational traces (`effectTraces`)

Every recorded Effect execution produces a normalized trace entry:

| Trace kind | `attemptedPosts` | `committedDeltas` | `unchangedState` | Required invariant |
| --- | ---: | --- | --- | --- |
| `success` | `1` | `[-n, +n]` | `false` (for `n > 0`) | Exact two-delta order `[-n, +n]` in one atomic call; sum is `0` |
| `business-refusal` | `0` | `[]` | `true` | Zero host calls on `SameAccount`, `InvalidAmount`, `InsufficientFunds` |
| `boundary-diagnostic` | `0` | `[]` | `true` | Zero host calls on malformed or out-of-domain input |
| `host-refusal` | `1` | `[]` | `true` | One attempted atomic post, zero partial commits, state unchanged |

### Pure laws (`L1`–`L5`) and non-vacuity

Pure obligations over the admitted domain:

- **L1 (Eligibility iff):** Success if and only if `!s && 0 < n && n <= a` (both directions, including `n === a`).
- **L2 (Conservation):** On success, `debitAfter + creditAfter === a + b` and postings sum to `0`.
- **L3 (Exact deltas):** On success, `debitAfter === a - n`, `creditAfter === b + n`, and the ordered deltas match the respective balance changes.
- **L4 (Range safety):** On success, `0 <= debitAfter <= 1_000_000` and `0 <= creditAfter <= 2_000_000`.
- **L5 (Refusal preservation):** On business refusal, both balances are preserved (`debitAfter === a && creditAfter === b`). Failure-tag precedence is checked in the runtime oracle; proof claims for error tags are permitted only when those tags are represented in the translated symbolic model.

Every guarded law premise must have an explicit satisfiability witness (`premiseSatisfiable: true`) and at least one runtime hit on the finite corpus (`runtimeHits >= 1`) so vacuous implications cannot masquerade as verified laws.

## 6. Normalized report schema (`forma.dual-interpretation.report/v1`)

Reports are serialized as JSON conforming to `schemaVersion: "forma.dual-interpretation.report/v1"`. The reference validator and synthetic fixtures live in `examples/verified-ledger/fixtures/report/`.

### Top-level fields

| Field | Required | Included in `evidenceHash`? | Description |
| --- | --- | --- | --- |
| `schemaVersion` | Yes | Yes | Must be `"forma.dual-interpretation.report/v1"`. |
| `sources` | Yes | Yes | `{ transitionHash, lawsHash, operationHash, compositionManifestHash? }`, each `"sha256:<64 hex>"`. |
| `revision` | Yes | Yes | `{ id, parentId, mutationId? }` identifying the revision (`"base"`, `"M1"`, `"repair-1"`, etc.) and its parent. |
| `tools` | Yes | Yes | Recorded versions (`node`, `pnpm?`, `forma`, `z3?`, `lean?`, `translators: Record<string, string>`). |
| `domain` | Yes | Yes | Admitted bounds, `sameAccount: "boolean"`, `singleStepOnly: true`, `corpusDigest`, `gridCases`, `namedCases`. |
| `outcomesByInterpreter` | Yes | Yes | Map from interpreter name (`oracle`, `evaluator`, `effect`, …) to `{ caseCount, counts, cases }`. |
| `lawEvidence` | Yes | Yes | Non-empty array of per-law backend evidence rows (`lawId`, `obligationHash`, `span`, `backend`, `translator`, `assumptions`, `grade`, `axioms?`, `reason?`, `revalidated?`, `model?`, `premiseSatisfiable?`, `runtimeHits?`). |
| `effectTraces` | Yes | Yes | Array of normalized operational trace entries (`caseKey`, `kind`, `attemptedPosts`, `committedDeltas`, `outcome`, `unchangedState`). |
| `modelReplay` | Yes | Yes | Array of solver model replays across evaluator and generated Effect paths (`lawId`, `obligationHash`, `model`, `evaluatorOutcome`, `effectOutcome`, `agreed`). |
| `repairAttempts` | Yes | Yes | Array of bounded repair search records (`grammar`, `limits`, `candidatesEvaluated`, `status`, `selectedCandidate`, `boundSourceHash`, `boundLawsHash`). |
| `unresolvedAssumptions` | Yes | Yes | Explicit list of trust assumptions and claims outside the model. |
| `evidenceHash` | Yes | No (output) | `"sha256:<64 hex>"` computed over the canonical semantic payload. |
| `approval` | No | No | `{ approvedBy, evidenceHash, scope }`; valid only when `approval.evidenceHash === report.evidenceHash`. |
| `volatile` | No | No | Non-semantic run metadata (`timestamp`, `elapsedMs`, `runDir`, `hostMachine`, etc.). |
| `fixture` / `fixtureNote` | No | No | Explicitly marks synthetic test fixtures (`fixture: true`). Rejected by live acceptance gates. |

### Canonical semantic identity

`evidenceHash` is computed as:

```text
evidenceHash = "sha256:" + sha256(canonicalJson(extractCanonicalPayload(report)))
```

where `canonicalJson` serializes object keys in lexicographical order with no extraneous whitespace, and `extractCanonicalPayload` strips `evidenceHash`, `approval`, `volatile`, `fixture`, `fixtureNote`, and `expectedErrorCode`.

**Volatile-field exclusion rule:** Volatile fields (`timestamp`, `createdAt`, `startedAt`, `finishedAt`, `elapsedMs`, `durationMs`, `absolutePath`, `absolutePaths`, `runDir`, `cwd`, `hostMachine`, `hostname`, `pid`) and absolute filesystem paths must live exclusively under `volatile` (outside the canonical payload). Re-running the same semantic inputs at a different time or directory must produce the identical `evidenceHash`. Conversely, any volatile key or absolute path appearing inside the canonical semantic payload is a schema violation.

## 7. Comparison semantics, evidence grades, and invalidation rules

### Comparison semantics

- **Cross-interpreter parity:** For every tuple in the corpus, the oracle, Forma evaluator, and generated Effect execution must agree deeply on `outcome`, `balances`, ordered `postings`, and `hostCalls`. Any discrepancy is a gate failure.
- **Cross-revision diffing:** Comparing a mutated revision against `base` reports the total changed count, per-branch deltas, and the **deterministic first differing tuple** in ascending `(a, b, n, s)` order. For mutants `M1` (credit `n - 1`), `M2` (`>=` funds guard), and `M3` (both deltas `n - 1`), the first differing tuple is `(1, 0, 1, false)`. Solvers are not required to choose this tuple; solver models are replayed independently.
- **Conservation vs. exactness:** `M3` preserves conservation (`L2`) while violating exactness (`L3`). Evidence must keep each law's outcome separate so a passing conservation check never masks an exactness failure.

### Evidence grades

Every `lawEvidence` row carries an explicit `grade`. Grades are **never** collapsed into a single boolean "verified" flag:

| Grade | Meaning | Trust basis | Can pass a required proof gate? |
| --- | --- | --- | --- |
| `sampled-agreement` | Finite corpus or sampled inputs agreed with the law | Finite observation only; never a proof | No (sampling evidence only) |
| `z3-unsat` | Z3 returned `unsat` for the negated proposition | Trusted Z3 solver + `forma-smtlib/v1` translation + mathematical `Int` | Yes (as solver-backed SMT evidence) |
| `lean-checked` | Lean 4 kernel accepted the generated theorem | Trusted Lean kernel + `forma-lean/v1` translation + recorded `axioms` | Yes (as kernel-checked Lean evidence) |
| `replayed-counterexample` | Solver model validated in domain and replayed through evaluator | Concrete execution witness (`revalidated: true`, `model` required) | Refutes the law |
| `replayed-witness` | Satisfiability witness validated in domain and replayed | Concrete execution witness (`revalidated: true`, `model` required) | Establishes premise reachability |
| `unknown` | Solver inconclusive or model replay failed | None; requires `reason` | No |
| `unsupported` | Construct outside backend's supported fragment | None; requires `reason` | No |
| `timeout` | Backend exceeded time budget | None; requires `reason` | No |
| `unavailable` | Required binary absent or failed to launch | None; requires `reason` | No |

### Invalidation rules

The schema validator (`examples/verified-ledger/fixtures/report/schema.mjs`) and acceptance runner enforce the following hard invalidation rules:

| Error code | Trigger | Gate action |
| --- | --- | --- |
| `CONTRADICTORY_EVIDENCE` | Same `(lawId, obligationHash)` has both a proof grade (`z3-unsat` or `lean-checked`) and `replayed-counterexample` | **Stops the gate immediately** (indicates translator, solver, or harness soundness bug) |
| `MISSING_EVIDENCE_HASH` / `INVALID_EVIDENCE_HASH` | `evidenceHash` is missing or not a valid `sha256:` digest | Reject report |
| `EVIDENCE_HASH_MISMATCH` | Recomputed canonical semantic hash differs from `report.evidenceHash` (tampered or stale payload) | Reject report |
| `APPROVAL_HASH_MISMATCH` | `approval.evidenceHash` does not strictly equal `report.evidenceHash` | Reject approval / report |
| `STALE_SOURCE_HASH` | `sources.{transitionHash,lawsHash,operationHash}` disagrees with pinned expected digests | Reject stale artifact |
| `VOLATILE_IN_CANONICAL_PAYLOAD` | Volatile key (e.g. `timestamp`, `elapsedMs`) or absolute path appears inside hashed semantic payload | Reject report |
| `EMPTY_EVIDENCE` | `lawEvidence` is empty or missing | Reject report (empty evidence never passes) |
| `UNKNOWN_EVIDENCE_GRADE` | `grade` is not in the closed set of 9 grades above | Reject report |
| `UNREVALIDATED_COUNTEREXAMPLE` | `replayed-counterexample` or `replayed-witness` lacks `revalidated: true` or a `model` object | Reject report |
| `FIXTURE_NOT_ALLOWED` | Report has `fixture: true` when validated with `requireLiveEvidence: true` | Reject test fixture at live gates |

## 8. Capability status

Per `AGENTS.md`, this table separates what is implemented in the repository today from what is proposed for the verified-ledger experiment and what relies on external binaries.

| Capability | Status | Location / notes |
| --- | --- | --- |
| Forma evaluator and Effect TypeScript emitter | **Implemented** | `packages/core/`, `conformance/effect-typescript/` |
| Symbolic elaboration (`prove` / `solve`), SMT-LIB 2 emission, Lean emission, evaluator model replay | **Implemented** | `packages/prelude-symbolic/src/{symbolic-elaborate,symbolic-smtlib,lean,symbolic-runner,verification}.ts`, `packages/forma/src/verification.ts` |
| Finite-grid coverage analysis and bounded decision synthesis | **Implemented** | `packages/prelude-symbolic/src/{coverage,synthesis}.ts` |
| Node Z3 and Lean CLI adapters | **Implemented** | `packages/host/src/verification/`, `packages/forma/src/node.ts` |
| RFC 0032 report schema validator and synthetic valid/invalid fixtures | **Implemented** | `examples/verified-ledger/fixtures/report/{schema.mjs,schema.test.mjs,*.fixture.json}` |
| Single-source ledger transition (`transition.lisp`) composed into `laws.lisp` and `operation.lisp` | **Proposed** | Waves W0–W2 (`examples/verified-ledger/`) |
| Independent 350-case oracle and M1–M3 AST mutation harness | **Proposed** | Waves W1–W2 (`examples/verified-ledger/{oracle,revisions,compare}/`) |
| Solver-guided counterexample refinement loop and bounded ledger repair search | **Proposed** | Wave W3 (`packages/prelude-symbolic/src/refinement.ts`, `examples/verified-ledger/repair/`) |
| Read-only SDK, MCP, REPL, and Reader ledger inspection | **Proposed** | Wave W4 (`examples/verified-ledger/sdk/`, `packages/host/`, `apps/website/`) |
| Formal translation-correctness proof in Lean | **Proposed** (backlog) | Out of scope for the initial experiment; see Section 9 |
| Z3 SMT solver (`z3`) | **External** | Native CLI binary; version recorded in `tools.z3` |
| Lean 4 proof assistant (`lean`) | **External** | Native CLI binary; version recorded in `tools.lean` |
| Node.js 24 / Effect runtime | **External** | Execution host; version recorded in `tools.node` |

## 9. What would be needed to formally prove translation correctness

In this experiment, **translation correctness is trusted, not proved**. Even when Z3 returns `unsat` and Lean's kernel accepts the generated theorem with zero axioms, the result rests on the following trusted components:

1. **Forma AST -> SMT-LIB 2 translator (`forma-smtlib/v1`)** and **Forma AST -> Lean 4 translator (`forma-lean/v1`)** faithfully preserving the meaning of `transition.lisp` and `laws.lisp`.
2. **Forma -> Effect TypeScript emitter (`forma-effect-ts/v1`)** faithfully preserving the operational meaning of `transition.lisp` and `operation.lisp`.
3. **Arithmetic correspondence** between mathematical unbounded integers (`Int` in SMT-LIB 2 / Lean) and IEEE-754 double-precision safe integers (`±(2^53 - 1)`) in JavaScript/Effect.
4. **External checkers** (Z3 solver, Lean 4 kernel, Node.js V8 runtime).

Replacing trust in the translators with a machine-checked proof of translation correctness would require a separate formalization project with five concrete deliverables:

1. **Mechanized Forma core semantics in Lean:** Define the abstract syntax, typing judgment, and deterministic big-step (or small-step) operational semantics `Eval(e, env, v)` for the pure Forma fragment used by `transition.lisp` inside Lean 4.
2. **Verified translation relations:** Express the Lean emitter and SMT-LIB 2 emitter as pure functions (or inductive relations) over the mechanized Forma core AST, rather than unverified TypeScript string templates.
3. **Semantic preservation theorems:** Prove in Lean that for every well-typed pure expression `e` and environment `env` in the admitted domain:
   - *Lean preservation:* if `Eval(e, env, v)`, then `denoteLean(translateLean(e), denoteEnv(env)) = denoteVal(v)`.
   - *SMT soundness:* if `translateSmt(obligation)` is unsatisfiable in the standard integer theory, then no environment in the admitted domain violates `Eval(obligation)`.
   - *Operational preservation:* prove (or validate via a verified IR) that the emitted Effect TypeScript evaluates to the same pure value `v` and invokes the posting capability iff `v` is `Success`.
4. **Bounded-arithmetic side conditions:** Prove an explicit range-safety lemma showing that every intermediate arithmetic expression in `transition.lisp` over the admitted domain stays strictly within `[-2^53 + 1, 2^53 - 1]`, closing the gap between mathematical integers and JavaScript safe integers.
5. **Independent proof-certificate checking for SMT:** Either replay Z3's proof objects (e.g. Alethe / LFSC certificates) inside Lean (via a Lean proof-reconstructing tactic) or restrict trusted claims to Lean-checked theorems, removing Z3 from the soundness-critical TCB.

Until those steps are completed, every report generated under this RFC must retain its `unresolvedAssumptions` entry stating that translation correctness is assumed and cross-checked empirically via dual execution and model replay rather than formally proved.
