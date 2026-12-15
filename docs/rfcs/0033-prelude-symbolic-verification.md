# RFC 0033: Downstream Prelude Symbolic Verification

| | |
| --- | --- |
| Status | Partially implemented (Stage 1 shipped in `@forma-language/prelude-symbolic`, `packages/forma/src/verification.ts`, and `packages/host/src/verification/z3-cli.ts`, including `StringLiteralUnion`, explicit `null`/`absent` with mandatory `:missing-semantics`, consumer prelude hooks + Markdown span remapping, dotted-path JSON witnesses, 4-way verdicts, and single-obligation `symbolic/vacuous-guarantee` checks; structured Markdown heading provenance, module-level `:assume` / unsat-core checks, Lean 4 sort extensions, and Stages 2–6 planned) |
| Created | 2026-12-15 |
| Related | [RFC 0008: typed form results](./0008-typed-form-results.md), [RFC 0012: checked evaluation](./0012-checked-evaluation.md), [RFC 0017: diagnostic catalog](./0017-diagnostic-catalog.md), [RFC 0021: languages as libraries](./0021-languages-as-libraries.md), [RFC 0028: finite workflow laws](./0028-bounded-verification.md), [RFC 0029: content-addressed codebase store](./0029-content-addressed-codebase-store.md) |
| Scope | Downstream prelude verification architecture, symbolic sort boundaries, solver-independent obligation IR, backend trust accounts, evaluator replay, honest 4-way verdicts, and the 6-stage verification roadmap |

## 1. Core thesis: one definition, multiple interpretations

Formal verification routinely fails in production because of **two-artifact drift**: teams write executable rules in an application language (TypeScript, SQL, Python) and separately maintain a specification in a modeling language (TLA+, SMT-LIB, Lean). Once the executable code changes without updating the model—or the model approximates runtime semantics differently—proofs stop describing what actually runs.

Forma's verification architecture is built on a single premise: **one definition, multiple interpretations**. A domain rule is written once as a pure, Hindley–Milner-typed Forma definition, and the same AST is interpreted in multiple modes without hand-translating between languages:

| Interpretation | Question answered | Current status |
| --- | --- | --- |
| **Evaluate** | What does `f` return for concrete input `x`? | **Implemented** (`@forma-language/core/evaluator`, VM) |
| **Verify** | Does invariant `H` hold for all inputs satisfying `W`? | **Implemented** (`prove` in `@forma-language/prelude-symbolic`) |
| **Solve** | Does there exist a concrete input satisfying `C`? | **Implemented** (`solve` in `@forma-language/prelude-symbolic`) |
| **Explain** | Why did `f` produce this verdict or counterexample, traced to authored clauses and domain prose? | **Planned** (span tracking implemented; structured explanation trees planned) |
| **Compare** | Are `f_old` and `f_new` semantically equivalent, or is there an input where they diverge? | **Planned** (Stage 3) |
| **Generate examples** | Produce minimal, distinct, revalidated concrete cases covering branches and boundary laws. | **Partially implemented** (`coverage.ts` / `refinement.ts` sampling; general solver-backed example generation planned) |

[examples/symbolic-policy/src/policy.lisp](../../examples/symbolic-policy/src/policy.lisp) demonstrates this loop end to end. A single closed record type `Employee` and a single pure function `can-complete?` are defined once:

```lisp
(type Employee
  {:review-required? Bool
   :review-done? Bool})

(define can-complete? [emp]
  (or (not emp.review-required?) emp.review-done?))

(prove review-required-blocks-completion
  :description "An employee requiring review cannot complete onboarding until review is done."
  :vars {:emp Employee}
  :when (and emp.review-required? (not emp.review-done?))
  :holds (not (can-complete? emp)))

(solve find-blocked-employee
  :description "Exhibit a concrete employee state that is blocked from completion."
  :vars {:emp Employee}
  :where (not (can-complete? emp)))
```

In [examples/symbolic-policy/index.mjs](../../examples/symbolic-policy/index.mjs), `SymbolicPreludeService` proves both `prove` obligations, finds and revalidates the witness `(witness find-blocked-employee {:emp {:review-required? true :review-done? false}})`, and executes the exact same `can-complete?` definition through `@forma-language/core/evaluator`. There is no separate model file to drift out of sync.

## 2. Prelude authors own domain semantics

Forma core knows nothing about onboarding policies, workforce operations, access control, expense limits, or placement rules. Domain vocabulary belongs strictly in preludes and descriptors, not hardcoded compiler passes.

The architecture separates responsibilities into four layers:

```text
Consumer Domain Prelude (downstream)
  Defines domain forms (e.g. policy, rule, placement-law, eligibility)
  Lowers domain semantics -> SymbolicObligation IR (preserving authored spans & Markdown provenance)
        │
        ▼
@forma-language/prelude-symbolic  (re-exported via packages/forma/src/verification.ts)
  Browser-safe: prove/solve forms, SymbolicObligation/SymbolicTerm IR,
  HM-backed elaborator, SMT-LIB2 & Lean 4 emitters, finite-domain solver, evaluator replay
        │
        ▼
@forma-language/core
  Reader (spans), HM typechecker, descriptor/form elaboration, evaluator/VM,
  content hashing (sha256), EvidenceTrustAccount
        │
        ▼
Host Verification Adapters (e.g. packages/host/src/verification/z3-cli.ts)
  External solver/prover processes (Z3 CLI, Lean 4 CLI) supplied by the Node host
```

### How consumer preludes emit obligations

A consumer prelude owns the domain's surface forms and decides what obligations a domain module implies (for example: "no two priority rules conflict", "a placement never violates a license constraint", or "every terminal state is reachable"). Rather than building a custom solver pipeline, the consumer prelude lowers its domain forms into `SymbolicObligation` values—or into `prove` / `solve` forms—while preserving two forms of provenance:

1. **Authored source spans & Markdown span remapping (implemented):** Every `SymbolicTerm`, `SymbolicVarBinding`, and `SymbolicObligation` carries an authored `Span` (`sourceId`, `startOffset`, `endOffset`, `startLine`, `startColumn`), and every diagnostic is anchored through `diagnosticLocator` to the author's source rather than to generated SMT-LIB2 or Lean text. Both descriptor `form` hooks and programmatic `SymbolicPreludeContributor` hooks preserve authored spans, and Markdown fenced-block extraction remaps `obligation.span`, `vars[*].span`, `witness.span`, and `diagnostics[*].span` back to exact Markdown line/column positions.
2. **Structured Markdown document provenance (planned):** Downstream preludes frequently author policies inside literate Markdown documents or specification bundles where prose sections define business intent. Planned structured provenance metadata on `SymbolicObligation` (e.g., `provenance: { documentId, headingPath, blockRange, ruleId }`) will travel unchanged through elaboration and backend execution so counterexamples, vacuous-law warnings, and audit evidence link directly back to the governing Markdown heading and authored clause.

Keeping domain semantics in consumer preludes also keeps the browser bundle clean: `@forma-language/prelude-symbolic` and `packages/forma/src/verification.ts` contain zero `node:*` imports, so elaboration, finite-domain verification, and evaluator replay run identically in the browser playground and in Node.

## 3. Symbolic sort boundaries

Soundness requires an explicit, enforced boundary between what the symbolic elaborator accepts and what it rejects. Unsupported constructs must fail at elaboration time with a precise `symbolic/*` diagnostic—never silently approximate or drop constraints.

### Currently implemented sorts

As defined in [packages/prelude-symbolic/src/symbolic-types.ts](../../packages/prelude-symbolic/src/symbolic-types.ts) and elaborated in [packages/prelude-symbolic/src/symbolic-elaborate.ts](../../packages/prelude-symbolic/src/symbolic-elaborate.ts), the shipped fragment supports:

- **`Bool` (`SymbolicBoolSort`):** Standard two-valued booleans with `not`, `and`, `or`, `implies`/`=>`, `=`, `!=`/`not=`, `if`, `cond` (requiring an `:else` / `true` default), and `match`.
- **`Int` (`SymbolicIntSort`):** Unbounded mathematical integers in SMT-LIB2 and Lean 4, with `+`, `-`, `*`, `abs`, `min`, `max`, `<`, `<=`, `>`, `>=`, `=`, `!=`. Non-linear division (`/`, `mod`, `rem`), floats, and unsafe integers (`!Number.isSafeInteger`) are rejected with `symbolic/unsupported-op` or `symbolic/unsupported-type`. Because JavaScript evaluation uses IEEE-754 safe integers while SMT/Lean use mathematical `Int`, replay validates `Number.isSafeInteger` on every integer in a returned model and records mathematical integer semantics in `assumptions`.
- **Nullary `Enum`s (`SymbolicEnumSort`):** Both finite keyword unions (`(Union :a :b :c)`, `representation: "keyword"`) and nullary nominal ADTs (`(Tagged Admin Member Guest)`, `representation: "tagged"`). Both lower to SMT-LIB2 `declare-datatypes` with collision-free sanitized constructor names and round-trip back to authored Forma syntax (`:a` or `Admin`). Parameterized ADTs and payload-carrying constructors are rejected with `symbolic/unsupported-type`.
- **Finite `StringLiteralUnion`s (`SymbolicStringLiteralUnionSort`):** Closed unions of string literals (e.g., `(Union "US" "CA" "GB")` or `(Union "commercial" "residential")`), lowering to the same finite `declare-datatypes` encoding and finite-domain enumeration as keyword `Union`s while formatting values as quoted strings during evaluator replay and JSON witness emission. Open `String` is rejected with `symbolic/open-string-unsupported`.
- **Explicit `Nullable` / `Optional` presence (`SymbolicPresenceSort`):** Distinct `present(v)`, `null`, and `absent` states over scalar sorts, with explicit `null?`, `absent?`, `present?`, `(= x null)` / `(!= x null)`, `(= x absent)` / `(!= x absent)`, and mandatory `:missing-semantics` (`:mismatch` or `:three-valued`) for value comparisons and boolean-position uses.
- **Closed `Record`s with multi-hop dotted paths (`SymbolicRecordSort`):** Nested closed records (`{:a Bool :nested {:x Int}}`) are recursively flattened into scalar `FlattenedVar` entries (`rootVar` + `fieldPath`, e.g., `emp__profile__tier`). The elaborator supports arbitrary-depth dotted traversal (`job.custom_attributes.site_type`), `(get r :field)`, `(:field r)`, `(assoc r :k v ...)`, structural record equality (conjunction of field equalities), conditional record merging, and `{:keys [...] :as ...}` destructuring. On model parsing, flattened scalar assignments are reconstructed into nested Forma record maps and typed dotted-path JSON witnesses (`SymbolicWitness`). Open records (`{:a Int & r}`) are rejected with `symbolic/unsupported-type`.
- **Pure acyclic `define`s:** Top-level pure constants and functions are inlined with alpha-renaming (`Let` bindings). Effectful forms (`do`, `perform`, `handle`, service calls, `Effect`/`IO` types) are rejected with `symbolic/effectful-call`; recursive definitions are rejected with `symbolic/recursive-call`.

### Design rationale for string and missing-value boundaries

#### `StringLiteralUnion` — and why open `String` is rejected rather than approximated

Many downstream domains consume JSON or external schemas where finite vocabularies are represented as string literals (e.g., ISO country codes `"US" | "CA" | "GB"` or status strings `"open" | "closed"`).

- **Implemented (`StringLiteralUnion`):** Closed unions of string literals (e.g., `(Union "US" "CA" "GB")`) are modeled as a finite enumeration sort, sharing the same `declare-datatypes` encoding and finite-domain enumeration as keyword `Union`s, while formatting values as quoted strings during evaluator replay.
- **Why open `String` is rejected rather than approximated:** General string theories (`QF_S` / `QF_SLIA`) are semi-decidable or undecidable when combined with length/concatenation/regex constraints, behave unpredictably across solver versions, cannot be enumerated by the browser finite-domain solver, and cannot be discharged by Lean's `omega`/`simp_all` tactics. Approximating an open `String` as a small finite pool or an uninterpreted sort is worse than rejecting it: it can produce false `proven` verdicts (missing a counterexample outside the pool) or spurious counterexamples (ignoring string operations). Rejecting open `String` at elaboration time with `symbolic/open-string-unsupported` forces domain authors to model finite vocabularies explicitly as enums or `StringLiteralUnion`s, keeping verification honest.

#### Explicit `null` vs `absent` and consumer-chosen `:missing-semantics`

Downstream policy and data-integration preludes frequently operate on partial records where a field may be:

1. **Present with a value** (e.g., `:tier :gold`),
2. **Explicitly `null`** (the field is present and deliberately cleared/empty), or
3. **Structurally `absent`** (the field was not supplied or not yet collected).

Conflating `null` with `absent`—or silently choosing how predicates treat them—is a classic source of policy bugs. For example, consider `(not (= user.role :admin))` when `user.role` is `absent`: under two-valued mismatch semantics, `(= user.role :admin)` is `false`, so its negation silently evaluates to `true`. Under three-valued logic, `(= user.role :admin)` is `unknown`, and `(not unknown)` remains `unknown`.

For `Nullable` and `Optional` facts, the elaborator models `present(v)`, `null`, and `absent` as distinct states and **requires an explicit `:missing-semantics` choice from the consumer prelude or obligation—with no silent default**:

- **`:mismatch` (two-valued, fail-closed equality):** Comparisons or predicates over `null` or `absent` evaluate to `false` (unless explicitly testing `null?` / `absent?` / `present?` or `=`/`!=` against `null`/`absent`). Negation is classical boolean negation.
- **`:three-valued` (Kleene three-valued logic):** Comparisons over `null` or `absent` yield `unknown`, which propagates through `and`, `or`, `implies`, and `not` according to Kleene tables (`(and false unknown) = false`, `(or true unknown) = true`, `(not unknown) = unknown`), requiring explicit guards before a boolean decision boundary.

Omitting `:missing-semantics` when any comparison or boolean-position expression uses a nullable or optional sort fails elaboration with `symbolic/missing-semantics-required`. The chosen `:missing-semantics` value is hashed into `obligationHash` and recorded in `VerificationEvidence.assumptions`, so verification evidence always states which missing-data semantics was proved.

## 4. Solver-independent obligation IR, backend tradeoffs, and evaluator replay

### Solver-independent obligation IR

`elaborateSymbolicProgram` runs once per module and produces a list of `SymbolicObligation` records ([symbolic-types.ts](../../packages/prelude-symbolic/src/symbolic-types.ts)). Each obligation contains:

- Metadata: `kind` (`"prove"` | `"solve"`), `name`, optional `description`, and authored `span`.
- Variable declarations: `vars` (authored `SymbolicVarBinding`s) and `flattenedVars` (scalar leaves for solver backends), plus `enums` (only those referenced by the obligation).
- Typed terms: `when`, `holds`, or `where` as pure `SymbolicTerm` trees with per-node spans.
- Replay syntax: `rawWhen`, `rawHolds`, or `rawWhere` (`SExpr` slices from the original source).

[packages/prelude-symbolic/src/verification.ts](../../packages/prelude-symbolic/src/verification.ts) exposes `verifyWithBackends(source, backends, options)` (re-exported by [packages/forma/src/verification.ts](../../packages/forma/src/verification.ts)). It elaborates the module once, computes a content-addressed `obligationHash` over `[SYMBOLIC_SEMANTICS_VERSION, sourceHash, obligation]`, passes a `structuredClone(obligation)` to each `VerificationBackend` so backends cannot mutate shared state, and emits an independent `VerificationEvidence` row per `(obligation, backend)` pair.

### Backend tradeoffs

Because the IR is solver-independent, different backends can discharge the same obligation with different cost, environment, and trust profiles:

| Backend | Implementation | Supported fragment | Strengths | Limitations & trust boundary |
| --- | --- | --- | --- | --- |
| **Finite-domain exhaustive solver** | `createFiniteDomainSolverAdapter` ([symbolic-runner.ts](../../packages/prelude-symbolic/src/symbolic-runner.ts)) | Pure `Bool`, finite `Enum`, `StringLiteralUnion`, `Nullable`/`Optional` presence, closed records, and optional bounded `Int` (`intBounds`) | Zero native deps, browser-safe, deterministic, exact up to `maxCombinations` (default `65_536`). | Returns `unknown` on unbounded `Int` (without `intBounds`) or when the Cartesian product exceeds `maxCombinations`; bounded `Int` windows report `bounded`, never `proven`. |
| **SMT solver (Z3)** | `smtBackend` ([verification.ts](../../packages/prelude-symbolic/src/verification.ts)) + `z3-cli.ts` ([packages/host/src/verification/z3-cli.ts](../../packages/host/src/verification/z3-cli.ts)) | Full implemented fragment (`Bool`, `Int`, finite `Enum`, `StringLiteralUnion`, `Nullable`/`Optional`, closed records, `let`, `if`, `cond`, arithmetic) | Handles unbounded integers and large boolean/enum spaces; fast counterexample/witness generation. | Requires Node host `z3` binary; trusts Z3 and `forma-smtlib/v1` translation (`unsat` is not independently certificate-checked); subject to wall-clock timeouts (`unknown`). |
| **Theorem prover (Lean 4)** | `emitLean` ([lean.ts](../../packages/prelude-symbolic/src/lean.ts)) + external Lean host adapter | `prove` obligations over `Bool` and linear `Int` (`+`, `-`, comparisons, `let`, `if`, boolean ops) | Emits a sanitized theorem (`formaLaw`) with no source names or user tactics, checked by Lean's kernel (`simp_all` + `omega`) with `#print axioms formaLaw` audited into `BackendAnswer.checked.axioms`. | Does not yet support `Enum`, `StringLiteralUnion`, `Nullable`/`Optional`, `Mul`, `Abs`, `Min`, `Max`, or `solve` queries; still assumes correctness of the `Forma -> SymbolicObligation -> Lean` translation. |

### Mandatory evaluator replay for every witness and counterexample

Solvers can have bugs, and translations can have subtle mismatches (such as integer overflow or operator precedence). Therefore, **every `sat` model returned by any backend is revalidated against `@forma-language/core/evaluator`** before it is accepted as a `counterexample` or `witness`:

1. `inDomain(sort, value)` verifies that every bound variable is present and lies within its declared domain (`boolean`, `Number.isSafeInteger`, declared enum variant, or exact closed record shape).
2. `revalidateModelWithEvaluator` reconstructs canonical Forma S-expression literals for each variable binding, splices them into a `let` around the original authored module definitions and raw `:when`/`:holds`/`:where` expressions, and evaluates them in `@forma-language/core/evaluator`.
3. For `prove`, replay must produce `{:when true :holds false}`; for `solve`, replay must produce `true`.
4. If domain validation or evaluator replay fails, the verdict is downgraded to `unknown` (with `symbolic/revalidation-mismatch` in `verifySymbolicProgram`), never reported as a valid counterexample or witness.

Replay creates a deliberate asymmetry in the trust account: **false counterexamples and false witnesses are eliminated by construction** (the runtime evaluator itself confirms them), whereas **proof verdicts (`unsat` / `checked`) still depend on translation soundness** (and solver soundness for SMT, or kernel + axiom audit for Lean). Making that distinction explicit in `VerificationEvidence` is central to Forma's honesty model.

## 5. Honest 4-way verification results and sanity checks

### The 4-way verification result model

Low-level backend answers (`BackendAnswer`: `"checked" | "unsat" | "counterexample" | "witness" | "unknown" | "unsupported"`) are mapped in `verifyWithBackends` to an **honest 4-way verification result** (`HonestVerdict`) on every `VerificationEvidence` record:

| Verdict | Meaning | Required evidence |
| --- | --- | --- |
| **`proven`** | The obligation holds for *all* inputs in the declared domain under the recorded assumptions. | Unbounded solver `unsat` or kernel `checked` certificate. |
| **`refuted`** | The obligation fails on at least one concrete input. | A concrete model (and typed dotted-path `SymbolicWitness`) that passed `inDomain` and `@forma-language/core/evaluator` replay. |
| **`bounded`** | No violation was found within explicit finite bounds (e.g., integer intervals such as `intBounds`, fixed-point exploration over finite entity domains, or bounded step depth). | Explicit `bounds` metadata (domains, intervals, or budgets). **Never promoted to `proven`.** |
| **`unknown`** | Verification could not reach a definitive conclusion (solver unavailable, timeout, combination limit exceeded, unsupported fragment, or replay mismatch). | Explicit machine-readable `reason` and diagnostic span. **Never treated as success.** |

*(Note: `solve` obligations remain existential queries yielding a revalidated `witness`, `unsat`, `bounded` exhaustion, or `unknown`.)*

The finite solver checks each integer literal and intermediate arithmetic
result against the JavaScript safe integer range. A value outside that range
returns `unknown`, even when later operations would bring it back into range.

Both verification entry points use the same classification. The legacy
`verifySymbolicProgram` result has no bounded status in its original vocabulary.
For bounded exhaustion it reports `verdict: "unknown"`, `honestVerdict: "bounded"`,
the inspected bounds and `ok: false`. A model returned with `skipRevalidation`
is available for inspection with `revalidated: false` and no witness. Decision
refinement requires proof from every requested backend before it marks a
candidate supported.

### Explicit assumptions and bounds

Every verification report carries its trust account alongside its verdicts rather than hiding it in documentation:

- **Implemented today:** `sourceHash` (`symbolic-source:v1:<sha256>`), `semanticsVersion` (`symbolic-semantics/v2`), `obligationHash` (including `:missing-semantics`), `EvidenceTrustAccount` (`producer`, `version`, `profile`, `deterministic`, `assumptions`), and per-backend `verdict`, `bounds`, `translator`, `assumptions`, `vacuous`, `contradictoryAssumptions`, and `axioms` in `VerificationEvidence`.
- **Planned:** Inclusion of structured Markdown heading provenance in `obligationHash` and `assumptions`.

### Vacuous guarantee detection (implemented for single-obligation `:when`; module-level `:assume` planned)

In a conditional proof obligation `(prove name :vars ... :when W :holds H)`, the solver checks unsatisfiability of `W ∧ ¬H`. If `W` itself is unsatisfiable (`UNSAT(W)`), then `W ∧ ¬H` is trivially `unsat` for *every* `H`—including `:holds false`. A policy author who accidentally writes a typo in `:when` (e.g., `(and emp.active? (not emp.active?))`) would receive a vacuous result that proves nothing.

`verifyWithBackends` runs a premise satisfiability check (`checkPremiseSatisfiable`) for conditional `prove` obligations when the backend supports it: if `W` is unsatisfiable, `VerificationEvidence` records `vacuous: true` and `contradictoryAssumptions: true`, and emits the registered warning diagnostic `symbolic/vacuous-guarantee` anchored to the obligation's authored span.

An integer search over `[0, 1]` cannot settle whether `(= n 2)` is satisfiable.
The SMT adapter treats bounded exhaustion of the premise search as `unknown`
and emits no contradiction warning. A model found in a wider window can
still establish reachability and, after replay, refute the guarantee.

### Module-level contradictory assumption detection (planned)

Downstream preludes often attach shared domain assumptions (e.g., `:assume` clauses on a policy module or composed invariants across rules). If the conjunction of assumptions `A_1 ∧ A_2 ∧ ... ∧ A_n` is unsatisfiable, *every* obligation in the module becomes vacuously provable.

Planned module-level assumption checking will run a joint satisfiability check on the module's active assumption set before discharging obligations, reporting contradictory assumptions with an unsat core mapped back to authored spans and Markdown provenance where the backend supports cores.

## 6. Implemented behavior vs. planned 6-stage roadmap

To preserve a strict boundary between shipped capabilities and future work, the table below summarizes current implementation status:

| Capability | Status | Location |
| --- | --- | --- |
| `prove` / `solve` prelude forms, consumer prelude hooks (`form` / `SymbolicPreludeContributor`), Markdown span remapping, & `SymbolicObligation` IR | **Implemented** | [packages/prelude-symbolic/src/prelude.lisp](../../packages/prelude-symbolic/src/prelude.lisp), [symbolic-types.ts](../../packages/prelude-symbolic/src/symbolic-types.ts), [symbolic-elaborate.ts](../../packages/prelude-symbolic/src/symbolic-elaborate.ts), [symbolic-presence.ts](../../packages/prelude-symbolic/src/symbolic-presence.ts), [symbolic-contributors.ts](../../packages/prelude-symbolic/src/symbolic-contributors.ts) |
| HM-backed elaboration (`Bool`, `Int`, keyword `Union`, `StringLiteralUnion`, open `String` rejection via `symbolic/open-string-unsupported`, nullary `Tagged`, `Nullable`/`Optional` + mandatory `:missing-semantics`, arbitrary-depth closed records & dotted paths, pure acyclic `define`) | **Implemented** | [packages/prelude-symbolic/src/symbolic-elaborate.ts](../../packages/prelude-symbolic/src/symbolic-elaborate.ts), [symbolic-presence.ts](../../packages/prelude-symbolic/src/symbolic-presence.ts), [symbolic-contributors.ts](../../packages/prelude-symbolic/src/symbolic-contributors.ts) |
| Browser-safe finite-domain solver (including optional bounded `Int`), SMT-LIB2 emission/parsing, evaluator replay (including `:mismatch` / `:three-valued` presence), typed dotted-path JSON witnesses, `EvidenceTrustAccount` | **Implemented** | [packages/prelude-symbolic/src/symbolic-runner.ts](../../packages/prelude-symbolic/src/symbolic-runner.ts), [symbolic-finite.ts](../../packages/prelude-symbolic/src/symbolic-finite.ts), [symbolic-smtlib.ts](../../packages/prelude-symbolic/src/symbolic-smtlib.ts) |
| Pluggable `VerificationBackend` (`verifyWithBackends`, `smtBackend`), honest 4-way verdicts (`proven`/`refuted`/`bounded`/`unknown`), explicit `bounds`/`assumptions`, single-obligation vacuous-guarantee detection (`symbolic/vacuous-guarantee`), Lean 4 emitter (`emitLean` for `Bool` + linear `Int`) | **Implemented** | [packages/prelude-symbolic/src/verification.ts](../../packages/prelude-symbolic/src/verification.ts), [symbolic-verdict.ts](../../packages/prelude-symbolic/src/symbolic-verdict.ts), [lean.ts](../../packages/prelude-symbolic/src/lean.ts), [packages/forma/src/verification.ts](../../packages/forma/src/verification.ts) |
| Node Z3 CLI adapter (`z3 -in -smt2`) & end-to-end policy example | **Implemented** | [packages/host/src/verification/z3-cli.ts](../../packages/host/src/verification/z3-cli.ts), [examples/symbolic-policy](../../examples/symbolic-policy/README.md) |
| Bounded decision coverage mutation analysis & threshold synthesis/refinement prototypes | **Implemented (experimental)** | [packages/prelude-symbolic/src/coverage.ts](../../packages/prelude-symbolic/src/coverage.ts), [refinement.ts](../../packages/prelude-symbolic/src/refinement.ts), [synthesis.ts](../../packages/prelude-symbolic/src/synthesis.ts) |
| Structured Markdown heading provenance (`headingPath`/`ruleId`), module-level `:assume` & unsat-core contradictory-assumption detection, Lean 4 support for `Enum`/`StringLiteralUnion`/`Presence` | **Planned** | Stage 1 follow-ups |

### 6-stage verification roadmap

1. **Stage 1 — Symbolic verification preludes *(implemented; follow-ups noted above)***
   Establish the browser-safe `SymbolicObligation` IR, pure fragment elaborator (`Bool`, `Int`, `Enum`, `StringLiteralUnion`, explicit `null`/`absent` with mandatory `:missing-semantics`, arbitrary-depth closed records), consumer prelude hooks with Markdown span remapping, pluggable finite-domain / Z3 / Lean 4 backends, evaluator replay, typed dotted-path witnesses, single-obligation vacuous-guarantee detection (`symbolic/vacuous-guarantee`), `EvidenceTrustAccount`, and the unified 4-way (`proven` / `refuted` / `bounded` / `unknown`) result surface for downstream consumer preludes. Follow-ups cover structured Markdown heading provenance, module-level `:assume` unsat cores, and extending `emitLean` beyond `Bool` + linear `Int`.

2. **Stage 2 — First-class counterexample repair loops *(early prototype in `coverage.ts` / `refinement.ts`; general loop planned)***
   Turn revalidated counterexamples and surviving law mutations into structured repair candidates and minimal disambiguating questions. Integrate directly with Forma's `RepairPlan` / typed-hole tooling (CLI, LSP, MCP) so authors and agents can iteratively repair a policy and immediately re-verify until every obligation is discharged.

3. **Stage 3 — Semantic program comparison *(planned)***
   Add first-class equivalence, behavioral diff, and refinement/subsumption checks (`compare`) between two versions of a pure Forma definition (e.g., policy v1 vs. policy v2). Emit either a proof of semantic equivalence or a concrete, evaluator-revalidated input exhibiting how and where the two definitions diverge.

4. **Stage 4 — Declarative state machines & temporal properties *(planned; builds on [RFC 0028](./0028-bounded-verification.md))***
   Extend downstream verification from single-step pure functions to multi-step transition systems: declarative state/event preludes, reachability, inductive invariants, and bounded/unbounded temporal safety properties, reporting shortest revalidated counterexample traces linked to authored transitions.

5. **Stage 5 — Proof-carrying preludes *(planned; builds on [RFC 0029](./0029-content-addressed-codebase-store.md) and `emitLean`)***
   Allow preludes and packages to bundle machine-checkable proof certificates (such as Lean 4 proof artifacts or independently checkable SMT proof objects) bound to content-addressed `sourceHash` and `obligationHash` identifiers. Downstream consumers verify certificates against a small trusted kernel without re-running solver heuristics or trusting the publisher's build environment.

6. **Stage 6 — Constraint-based synthesis *(early threshold prototype in `synthesis.ts` / `refinement.ts`; general CEGIS planned)***
   Generalize bounded decision-hole synthesis into counterexample-guided inductive synthesis (CEGIS) over prelude-defined grammars: authors write domain laws and typed holes, and the verifier synthesizes pure Forma definitions that satisfy all obligations, asking disambiguating concrete questions whenever multiple inequivalent candidates survive.
