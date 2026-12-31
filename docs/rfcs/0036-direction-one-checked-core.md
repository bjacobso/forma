# RFC 0036: Direction: one checked core, many surfaces, manifest-governed targets

| | |
| --- | --- |
| Status | Proposed (direction) |
| Created | 2026-12-28 |
| Related | [RFC 0003](./0003-direct-style-effects.md), [RFC 0005](./0005-row-operations.md), [RFC 0006](./0006-qualified-rows.md), [RFC 0021](./0021-languages-as-libraries.md), [RFC 0022 (effect hosts)](./0022-effect-hosts.md), [RFC 0022 (programmable type system)](./0022-programmable-type-system.md), [RFC 0023](./0023-effect-polymorphism.md), [RFC 0028](./0028-bounded-verification.md), [RFC 0029](./0029-content-addressed-codebase-store.md), [RFC 0030](./0030-open-polymorphic-variants.md), [RFC 0032](./0032-dual-interpretation.md), [RFC 0037](./0037-target-manifests-and-conformance.md), [RFC 0038](./0038-fail-closed-kernel.md), [RFC 0039](./0039-flow-and-linearity-soundness.md) |
| Scope | Language identity, architectural layering, the three core design bets, target-tier strategy, recommendations for maintainer decisions on features to defer or reconsider, and the RFC amendment map |
| Direction | Focus Forma as a programmable typed core and DSL compiler: untrusted elaborators verified by a small fail-closed kernel, one scoped-label row algebra across records, variants, and effects, and manifest-governed targets with Effect TypeScript as the sole full runtime |

## Summary

Forma has accumulated substantial machinery across its reader, macro expander, unified Hindley–Milner typechecker, form descriptors, Effect TypeScript generator, experimental Blood target, content-addressed store, and verification prototypes. At the same time, prior RFCs pull in conflicting directions — toward retrofitting existing Clojure/Racket/Common Lisp codebases, maintaining several full effect runtimes and Lisp emitters concurrently, adding a bespoke Perceus native runtime, and layering detached post-HM security passes outside the kernel.

This direction RFC synthesizes direct codebase measurements and a review of prior language implementations into one coherent scope:

- **What Forma is:** A **programmable typed core and DSL compiler** — a typed semantic pivot where libraries define domain forms and surface syntaxes on the way in, a small zero-inference kernel checks elaborated core terms in the middle, and manifest-governed emitters produce idiomatic code and contracts on the way out, backed by a content-addressed store that projects losslessly to plain `.lisp` and `.md` files.
- **What Forma is not:**
  - Not a general-purpose application Lisp competing with Clojure, OCaml, Rust, or Go on their native ecosystems.
  - Not a gradual typechecker retrofitted onto existing untyped Clojure, Common Lisp, or Racket codebases.
  - Not a dependent theorem prover running universes or SMT search inside everyday inference.
  - Not a non-file, bespoke-IDE language workbench: plain `.lisp`/`.md` files and Git stay primary.

Three architectural bets anchor the next phase:

1. **Untrusted elaborators over a small, fail-closed kernel** ([RFC 0038](./0038-fail-closed-kernel.md)).
2. **One scoped-label row algebra for records, variants, and effects**, paired with explicit evidence terms and sound, integrated resource/flow checks ([RFC 0039](./0039-flow-and-linearity-soundness.md)).
3. **Manifest-governed targets** with Effect TypeScript as the sole full runtime and non-JS languages scoped to portable logic and contracts ([RFC 0037](./0037-target-manifests-and-conformance.md)).

This RFC also records four recommendations for the maintainers to decide on deferring or reconsidering earlier plans, reconciles a disagreement on secondary target breadth, and maps each recommendation to the existing RFC it affects. Companion RFCs [0037](./0037-target-manifests-and-conformance.md), [0038](./0038-fail-closed-kernel.md), and [0039](./0039-flow-and-linearity-soundness.md) specify the concrete designs and acceptance gates.

## Motivation and measured evidence

Four measurement experiments run against the built TypeScript engine on 2026-12-28, together with direct inspection of `packages/core/src/`, exposed concrete gaps between documented claims and shipped behavior:

1. **The Stage 1 kernel is not yet a trust boundary ([RFC 0038](./0038-fail-closed-kernel.md)).**
   - `checkKernelModule` and `elaborateToKernelModule` in `packages/core/src/kernel/core-check.ts` are called only by two test files; no checker, host, CLI, language-server, or website path invokes them.
   - Across 95 cleanly checking corpus fixtures, only **46 / 95 (48.4%)** elaborated and passed `checkKernelModule` as shipped (**63 / 95 = 66.3%** when the final HM substitution was applied before elaboration).
   - Against 10 planted elaborator lies, `checkKernelModule` rejected only **7 / 10** (and **10 / 21** across an extended 21-lie suite). It accepted undefined externals, forged builtin signatures, swapped variant tags, empty `match` expressions, unchecked `fail` payloads without an error table, silent `Unit` fallbacks on unsupported constructs, and altered `instance` method bodies. All 72 `externals` observed across the 95 valid modules were synthesized by the elaborator from node types rather than read from a fixed builtin table.
2. **The two already-shipped execution backends disagree on nine semantic classes ([RFC 0037](./0037-target-manifests-and-conformance.md)).**
   - Running an 84-case semantic-trap suite across the shipped in-process interpreter (`packages/core/src/mechanics/effect-runner.ts`) and shipped Effect TypeScript emitter (`packages/core/src/mechanics/effect-typescript.ts`) produced **23 divergences out of 84 cases** on programs that passed checking with zero diagnostics: `Int` negative zero breaking `(even -4)`, unchecked `Int` overflow in the interpreter (plus a bug where direct-style lifting dropped `__formaInt` in `effect-ts`), `quot` by zero returning `Infinity` typed as `Int`, structural vs. reference equality on records and `Option`, `Object.is` vs. IEEE `===` on `Float`, `str` on `Unit`, first-class builtins crashing the interpreter, nullary `(and)` emitting invalid `return ;`, and differing call-stack depth limits.
   - Prototyping Python 3 and Go emitters over `CheckedEffectProgram` confirmed that per-language emitters are small (273 and 339 lines), but required a **419-line** shared normalizer and statement lowerer to work around TypeScript-specific assumptions in `CheckedEffectProgram`.
3. **Experimental linearity and PII information-flow passes are unreachable from `forma check` and leak on most adversarial cases ([RFC 0039](./0039-flow-and-linearity-soundness.md)).**
   - `forma check`, `forma run`, and `forma file typecheck` reject every program using the documented `Classified` or `(type :linear ...)` syntax at module resolution (`module/private-name`) before either pass runs. On the host path, files declaring a `service` fail with `flow/unknown-level` even on valid baselines, and `forma build --target effect-ts` crashes on `lattice`.
   - On the library `inferSource` path where both passes do run, **25 of 34** adversarial programs were accepted (**24 leaks**, of which 13 were demonstrated by execution and 4 depend on whether unlabelled sinks are treated as public; 1 unclear; 9 sound; 2 safe control twins over-strictly rejected). Both passes ignore the `Effect` failure channel (`fail`/`catch`/`handle`), and `unify.ts` silently unifies `Unknown` with any type, stripping linear qualifiers.
4. **Evidence-passing plain JS is fast on synchronous tail-resumptive loops, with sharp boundaries ([RFC 0003](./0003-direct-style-effects.md)).**
   - A 639-line prototype emitter achieved 90 / 90 correctness agreement with the interpreter and Effect 4 TypeScript, flat O(1) handler-depth scaling from 0 to 10 unrelated provided services (+0.1% to +0.7% on `ev-throw`), and **231x–594x** speedup over Forma's current generated Effect 4 TypeScript on a 1,000-call synchronous service loop.
   - However, **26.7x–34.2x** of that headline ratio comes from loop-codegen inefficiency in Forma's current `Effect.gen` emitter (allocating a generator and service lookup per tail-recursive iteration). Against hand-written idiomatic Effect 4, the speedup is **8.16x–21.0x**. Evidence-passing JS is within 2x of unchecked hand-written JS on Node 24 (`1.85x`) and Deno 2.8 (`1.73x`), but not on Bun 1.4 (`5.20x`, due to safe-integer check cost in JSC), and it cannot replace Effect for async I/O, structured concurrency, interruption, dynamic scopes, or tracing.
5. **Internal type-checker representations are fragmented (direct codebase inspection).**
   - Record rows (`flattenRow` in `packages/core/src/type/types.ts` uses `Map`, silently overwriting duplicate labels), latent effect rows (`flattenERow` uses `Set`), and operational effects (`ErrorSet`/`RequirementSet` in `packages/core/src/type/effect-sets.ts`) use three distinct representations.
   - `packages/core/src/type/typeclass.ts` uses a global mutable `instanceRegistry` with untabled depth-20 DFS, skips `TRow` and `TVariant`, and emits nothing to the kernel — conflicting with the open content-addressed store ([RFC 0029](./0029-content-addressed-codebase-store.md)).

## Evidence and its limits

This direction RFC draws on three kinds of input, with different levels of certainty:

- **Measured repository evidence:** The four prototypes and direct source audits above were run against the repository's built TypeScript engine on 2026-12-28. Each prototype was a bounded measurement experiment, not production code; its specific methodological limits (such as approximate text-heuristic rejection categorization in the kernel run, target manifests authored alongside the 84-case Rosetta suite rather than tested blindly on unseen code, unexecuted Effect cases in the flow audit, and trivial synchronous handlers in the evidence-JS benchmark) are stated directly in [RFC 0003](./0003-direct-style-effects.md), [RFC 0037](./0037-target-manifests-and-conformance.md), [RFC 0038](./0038-fail-closed-kernel.md), and [RFC 0039](./0039-flow-and-linearity-soundness.md).
- **Automated literature survey:** A ten-report survey of prior language designs was produced by automated research agents from papers, technical reports, and official documentation. Not every citation or secondary figure in that survey was independently verified. This RFC and its companions cite only primary works whose text was inspected or well-known primary papers cited by title, and do not base architectural commitments on unverified vendor benchmarks or search-snippet claims.
- **Architectural inference:** Choices about layering, target tiers, and what to defer are engineering judgments inferred from the measurements and prior art. Where two analyses reached different conclusions (notably on secondary target scope below), both positions are presented explicitly so maintainers can judge the tradeoff.

## Design

### Architectural layering

```text
  SURFACES (.lisp, .forma.md, domain preludes)
    Lossless Green/Red CST · Fixed grammar / lexical profiles (no reader macros, no #?)
    Declarative `form` descriptors (:types, :scope, :check, :ir, :print)
      |
      v
  UNTRUSTED ELABORATOR & SOLVER (packages/core/src/{expander,surface,type}/)
    HM inference · Unified scoped-label row solver (records, variants, effects + `without`)
    Lexical tabled implicit dictionaries (proposed) · Typed holes & repair plans
    Sound flow & linearity checks (RFC 0039)
      | emits explicit KernelModule
      v
  FAIL-CLOSED TRUSTED KERNEL (packages/core/src/kernel/ — zero imports from type/)
    Zero-inference checker · Closed builtin table · Labelled KVariant · No Unit fallbacks
    Wired into check path & RFC 0029 store · Later: independent 2nd checker + trust ledger
      |
      v
  TARGET-NEUTRAL CORE IR & MANIFEST CHECK (RFC 0037)
    Single-shape ANF / join-point IR · Explicit Int->Float & nominal types · No WeakMaps
    Pre-emission `TargetManifest` capability & divergence check (located diagnostics)
      |
      v
  TARGETS & CONFORMANCE
    Tier 1 (Full Effect Runtime): Effect 4 TypeScript (+ optional evidence-JS sync mode)
    Tier 2 (Portable Logic & Contracts): Experimental Blood (proving ground); future targets gated
    One language-neutral conformance suite: match / declared / UNDECLARED / rejected
```

### Read-only analyses alongside the pipeline

[RFC 0040](./0040-one-checked-core-many-analyses.md) proposes a branch from
the checked program to independent analyses. Project policy can block a build
when required evidence is missing. Only the checked program flows into lowering.
For programs admitted under both policies, changing analyses must preserve
the executable artifact, result, failure behavior and order of host calls.
The first experiment uses finite workflow laws and keeps the three bets below
on their existing rollout schedules.

### Bet 1: Untrusted elaborators over a small, fail-closed kernel

Giving library preludes power over surface syntax, domain checks, and typing rules is only safe if a buggy prelude cannot forge a well-typed program. Following the LCF discipline and the de Bruijn criterion — exemplified by Lean 4 (*The Lean 4 Theorem Prover and Programming Language*, CADE 2021) and Metamath Zero (`mm0-c`, <3,000 LOC C checking `set.mm` in ~195 ms) — Forma separates untrusted elaboration from a small, zero-inference kernel:

- **Fail closed first ([RFC 0038](./0038-fail-closed-kernel.md)):** Remove auto-synthesized `externals`, retain variant tag names in `KernelType`, reject unsupported constructs and empty `match` expressions instead of emitting `Unit`, and move elaboration out of `packages/core/src/kernel/` so the kernel has zero imports from `type/`.
- **Wire and cross-check:** Once elaboration zonks metavariables and covers the conformance corpus, run `checkKernelModule` in the real checking path (`forma check --kernel`, then default-on) and eventually cross-check serialized `KernelModule`s with a tiny independent checker in another language. Lean 4's July–August 2026 release notes (v4.32.1–v4.33.0) and Coq's `critical-bugs.md` show that soundness bugs cluster around performance shortcuts, universes, and nested inductives — and that an independent external checker (`nanoda`) caught bugs that Lean's own `comparator` accepted. Keeping universes, SMT, and general type-level computation out of Forma's kernel keeps the TCB auditable.
- **Declarative, postponable elaboration:** As `form` hooks grow toward RFC 0022 Stage 2, replace eager untrusted `:type`/`:scope` trust with declarative binding/grammar specs (informed by `syntax-parse`, `syntax-spec`, SDF3, and Statix scope graphs) and Klister-style stuck/postponable elaboration tasks (TyDe 2020) so type-directed forms cannot change meaning under `let`-refactoring or traversal order.
- **Graded trust ledger:** Promote [RFC 0032](./0032-dual-interpretation.md)'s 9-grade evidence model (`lean-checked`, `z3-unsat`, `replayed-counterexample`, `sampled-agreement`, etc.) globally into [RFC 0029](./0029-content-addressed-codebase-store.md)'s `EvidenceTrustAccount` so kernel checking, bounded exploration, solver outputs, and unverified hooks are never collapsed into one boolean.

### Bet 2: One scoped-label row algebra for records, variants, and effects

Today records, open variants, latent effects, and operational effects are split across incompatible representations (`Map`, `Set`, `ErrorSet`/`RequirementSet`), while linearity and information flow run as detached post-passes outside the kernel.

- **Single scoped-label row theory:** Adopt Leijen's scoped-label rows (*Extensible Records with Scoped Labels*, TFP 2005; *Algebraic Effects for Functional Programming*, MSR-TR-2016) across records (`TRow`), open polymorphic variants (`TVariant`, [RFC 0030](./0030-open-polymorphic-variants.md)), and operational effects ([RFC 0003](./0003-direct-style-effects.md), [RFC 0023](./0023-effect-polymorphism.md)). Distinct labels commute; duplicate labels preserve outer-first shadowing so nested handlers of the same effect and independent preludes reusing field or error labels compose with principal HM types and no `lacks` predicates.
- **Explicit `without` subtraction, not Boolean unification:** Complete [RFC 0023](./0023-effect-polymorphism.md) Stages 4 and 6 using explicit row subtraction (`without`) and closed-row assertions at handler and policy boundaries, avoiding the higher-rank and solver complexity of full Boolean-unification effect algebras inside HM. Canonicalize and elide unconstrained tail variables in hover/diagnostics so inferred rows stay readable.
- **Tail-resumptive `handle` as the permanent core:** Keep `handle` tail-resumptive and abortive. Both published evidence (*Effect Handlers, Evidently*, ICFP 2020; *Generalized Evidence Passing*, ICFP 2021; *Lexa*, OOPSLA 2024) and our local benchmark confirm that tail-resumptive handlers compile cleanly to direct calls or constant-offset evidence lookups without continuation capture.
- **Sound flow and linearity checks before claiming security properties ([RFC 0039](./0039-flow-and-linearity-soundness.md)):** Fix CLI/host/Effect reachability, track the failure channel in both passes, propagate labels across annotated and higher-order boundaries, replace silent `Unknown` unification with explicit `Dynamic`, redact classified values in `forma-journal/v1`, and eventually move both disciplines into the kernel.

### Bet 3: Manifest-governed targets with Effect TypeScript as the sole full runtime

Multi-target compilers fail either by silently inheriting host defaults (overflow, division sign rules, string encoding, reference vs. structural equality) or by building sprawling per-target rewriters over a union IR (Norman Ramsey, *Pragmatic Aspects of Reusable Program Generators*, SAIG 2000).

- **Machine-readable target manifests and pre-emission capability checks ([RFC 0037](./0037-target-manifests-and-conformance.md)):** Every backend publishes a data manifest declaring its native and effective semantics on each axis that can differ, plus its supported construct set. A pre-emission check validates the checked program against the selected manifest and emits located diagnostics *before* codegen runs — following Scala.js's explicit Semantics contract, Gleam's per-expression target tracking, MoonBit's `supported_targets`, Kotlin Multiplatform K2's separation of common metadata checking from `IRActualizer`, and jsii's explicit portable subset.
- **Shared target-neutral core IR + typed per-target syntax ASTs:** Lower checked programs once into a single-shape, serializable, direct-style ANF / join-point IR (informed by GHC's *Compiling without Continuations*, PLDI 2017, and V8's 2025 retreat from Sea of Nodes to CFG-based Turboshaft) with explicit `Int -> Float` conversions and resolved nominal types. Replace raw string concatenation and `ts/code` templates with small typed per-target ASTs and precedence-aware printers.
- **One shared conformance oracle:** Execute one language-neutral conformance suite across backends (following jsii's Standard Compliance Suite and MongoDB's *The Polyglot's Dilemma*), classifying every cell as `match`, `declared` divergence, `UNDECLARED` divergence (CI failure), or `rejected` before emission.

### Target-tier strategy: resolving the secondary-target disagreement

Two independent architectural syntheses of the research diverged on how many non-JavaScript targets Forma should pursue:

- **Position A (one flagship + one proving-ground target):** Own Effect TypeScript completely and keep *exactly one* non-JS proving-ground target (such as Blood or Clojure `.cljc`) solely to prevent JS assumptions from contaminating the core IR, freezing a small Shen-style core contract so any further target is externally maintained. This position emphasizes the historical failure rate of small-team multi-backend compilers (Lux's five backends, PureScript's abandoned alternate backends, ClojureCLR's initial abandonment) and adoption studies showing incumbent-ecosystem depth and tooling coherence dominate (ReScript's BuckleScript postmortem; Gleam's 2024 survey).
- **Position B (two explicit target tiers):** Keep Effect TypeScript as the sole **Tier 1 (Full Effect Runtime)** target, and define **Tier 2 (Portable Logic & Contract Targets)** — pure functions, named records, `Option`, tagged failures, and tail-resumptive service interfaces lowered from the shared core IR without a fiber runtime — enabling multiple host languages (such as Blood, Python, Go, Rust, or Clojure) at ~270–340 marginal lines per emitter once shared lowering exists.

**Recommended position:** Combine **Position B's two-tier architecture** with **Position A's maintenance cap**:

1. **Tier 1 (Full Effect Runtime):** **Effect 4 TypeScript only** (plus an optional evidence-passing plain-JS lowering mode for closed synchronous tail-resumptive subgraphs, [RFC 0003](./0003-direct-style-effects.md) Stage 3). Do not build async fiber runtimes in Go, Rust, Python, or Wasm.
2. **Tier 2 (Portable Logic & Contract Targets):** Architect the core IR and `TargetManifest` machinery ([RFC 0037](./0037-target-manifests-and-conformance.md)) cleanly for Tier 2 targets, **while keeping at most one Tier 2 proving-ground target maintained in-tree by the core team** (currently experimental Blood) until Tier 1, the wired kernel, the target-neutral core IR, and cross-backend conformance are stable.
3. **Promotion gate for any additional Tier 2 target:** A new language backend enters the repository only when it has a concrete consumer, a named owner, a complete `TargetManifest`, and a green conformance suite with zero undeclared divergences. The prototype Python and Go emitters from the conformance experiment are *not* added to the repository.

## Recommendations to stop, defer, or reconsider (for maintainer decision)

The items below are **recommendations for the maintainers to decide — not decisions already taken**. Existing RFC statuses are left unchanged until maintainers decide on each item.

1. **Reconsider [RFC 0022](./0022-programmable-type-system.md) Stage 5 (typechecking existing Clojure, Common Lisp, or Racket codebases via `Dynamic` boundaries).**
   - *Evidence:* Bonnaire-Sergeant's empirical study of CircleCI's production `core.typed` codebase found only 407 of 1,834 `def`s (22%) were checked while 78% bypassed checking via `:no-check`/`tc-ignore`, and CircleCI abandoned it over rechecking cost and reverse-engineering unannotated libraries; `core.typed` was later deprecated after Clojure 1.11 changed destructuring macroexpansion. *Is Sound Gradual Typing Dead?* (POPL 2016) measured up to 105x slowdowns at mixed typed/untyped boundaries. Elixir's set-theoretic type system (*The Design Principles of the Elixir Type System*, 2023) illustrates that soundly typing an existing dynamic language is a multi-year research program. By contrast, Coalton succeeded in production (the ~50k-LOC QUILC compiler) as a strictly typed island with explicit host boundaries.
   - *Recommendation:* Restore [RFC 0021](./0021-languages-as-libraries.md)'s original non-goal: keep Lisp dialects as typed surfaces over Forma's own semantics, and restrict `Dynamic` strictly to narrow, schema-validated edge host interop (replacing today's silent `Unknown` unification in `packages/core/src/type/unify.ts`).
2. **Defer the Perceus-FBIP native/Wasm runtime ([RFC 0003](./0003-direct-style-effects.md) Stage 4).**
   - *Evidence:* *Perceus* (PLDI 2021), *Counting Immutable Beans* (Lean 4, IFL 2019), and *Reference Counting with Frame Limited Reuse* (2021) show that reuse gains depend heavily on low data sharing (Lean 4's shared-tree `rbmap_1` degrades 4.72x), naive reuse is fragile under inlining and can retain unbounded peak heap without frame-limited drop-guided reuse or static `fip` credit checks (*FP²*, ICFP 2023), and building a custom linear-memory allocator/runtime is a large ongoing maintenance commitment.
   - *Recommendation:* Defer a bespoke Perceus native/Wasm runtime. If native or Wasm targets are prioritized later, evaluate a small static borrow-inference pass on the core IR (benefiting ownership-aware source targets like Blood or Rust) and WasmGC before building a custom RC runtime.
3. **Move from a global type-class instance registry to lexically scoped, tabled implicit dictionaries.**
   - *Evidence:* `packages/core/src/type/typeclass.ts` currently maintains a global `instanceRegistry`, runs untabled DFS (`MAX_RESOLUTION_DEPTH = 20`), skips `TRow` and `TVariant`, and emits nothing to `KernelModule`. Rust RFC 2451 shows global `(Trait, Type)` coherence relies on crate orphan rules that do not exist in an open content-addressed store ([RFC 0029](./0029-content-addressed-codebase-store.md)), where adding a global instance can silently drift already-hashed definitions or make meaning depend on load order. *Tabled Typeclass Resolution* (Lean 4, 2020) shows untabled DFS blows up exponentially on diamonds and loops on cycles; Koka v3.2 replaced qualified types with lexically scoped implicit parameters (and rewrote its resolver twice in 2025 to fix exponential search); COCHIS (JFP 2019) and OCaml's Modular Implicits/Explicits formalize coherent lexical elaboration to explicit dictionary records.
   - *Recommendation:* Replace the global registry with lexically scoped, head-indexed, tabled dictionary resolution that elaborates explicit dictionary record arguments into `KernelModule` and pins resolved instance `DefHash`es into the caller's hash (with canonical instances optionally defined alongside a type in its prelude).
4. **Keep general multi-shot continuations out of `handle` ([RFC 0003](./0003-direct-style-effects.md)).**
   - *Evidence:* *Generalized Evidence Passing* (ICFP 2021) measured a 10x slowdown when tail-resumption optimization is disabled and ~2x overhead for generalized (`Mp.Eff`) over restricted (`Ev.Eff`) evidence passing. *Lexa* (OOPSLA 2024) showed CPS lowering of handlers blows up on deep stacks and prevents monomorphization in backends like MLton. *Affect* (POPL 2025) showed multi-shot continuations require copying and break reasoning with mutable state and linear capabilities unless tracked by affine continuation types. Both OCaml 5 and WasmFX core are single-shot.
   - *Recommendation:* Keep `handle` permanently tail-resumptive and abortive. If multi-shot search/nondeterminism is ever needed, introduce it as a separate opt-in form and explicit target capability rather than generalizing `handle`.

Keep checks that justify runtime behavior inside the trust boundary. Independent
analyses may report additional properties under RFC 0040. Keep `#if`/`#?`
parse-time target conditionals and reader macros out of the language, keep raw
string templates (`ts/code`) from spreading across multi-target codegen, and
keep `.lisp`/`.md` files and Git as first-class store projections (noting
Darklang's 2024 move away from a bespoke hosted editor and Unison's file/Git
adoption friction).

## Mapping recommendations to existing RFCs

| Recommendation | Existing RFC | Current status in existing RFC | Proposed disposition / follow-up |
| --- | --- | --- | --- |
| Fail-closed kernel, closed builtin table, labelled `KVariant`, decoupled from `type/`, wired into check path | [RFC 0022 (programmable type system)](./0022-programmable-type-system.md) Stage 1 | Proposed (stage 0 implemented) | Amended by [RFC 0038](./0038-fail-closed-kernel.md); Stage 1 hardening in this change |
| Reconsider typechecking existing Clojure/Racket/CL via `Dynamic` boundaries | [RFC 0022 (programmable type system)](./0022-programmable-type-system.md) Stage 5 | Proposed (gated stage) | Maintainer decision recommended to drop Stage 5 and restore [RFC 0021](./0021-languages-as-libraries.md)'s boundary |
| Machine-readable `TargetManifest`, pre-emission capability check, shared target-neutral core IR, cross-backend conformance, two-tier targets | [RFC 0022 (effect hosts)](./0022-effect-hosts.md) and [RFC 0021](./0021-languages-as-libraries.md) Stage 6 | Deferred (off critical path) | Refined and scoped by [RFC 0037](./0037-target-manifests-and-conformance.md); Stage 1 parity fixes and conformance suite in this change |
| Record evidence-passing JS benchmark + caveats; defer Perceus-FBIP native/Wasm; keep multi-shot out of `handle` | [RFC 0003](./0003-direct-style-effects.md) Stages 3–4 | Stage 1 implemented; Stages 2–4 planned | Measurement added to RFC 0003; maintainer decision recommended to defer Stage 4 and keep `handle` tail-resumptive |
| Consolidate records, open variants, and effects on one scoped-label row algebra + `without` | [RFC 0005](./0005-row-operations.md), [RFC 0006](./0006-qualified-rows.md), [RFC 0023](./0023-effect-polymorphism.md) Stages 4 & 6, [RFC 0030](./0030-open-polymorphic-variants.md) | RFC 0005/0030 implemented; RFC 0023 Stages 1–3, 5 implemented; RFC 0006 & 0023 Stages 4, 6 deferred/proposed | Unify `TRow`, `TVariant`, `ERow`, and `EffectSet` on scoped labels before adding further row operators |
| Replace global `instanceRegistry` with lexically scoped tabled dictionaries; include active hooks/dictionaries in store `SemanticsHash` | [RFC 0029](./0029-content-addressed-codebase-store.md) | Stages 0–3 implemented on branch | Maintainer decision recommended; separate implementation RFC if approved |
| Fix CLI/host reachability and soundness holes in linear/affine types and PII information flow; explicit `Dynamic` | Experimental passes (no prior RFC) | Shipped experimentally (#210), documented ahead of soundness | Specified in [RFC 0039](./0039-flow-and-linearity-soundness.md); no code lands in this change |
| Promote 9-grade trust ledger globally; keep SMT/totality explicit and outside the kernel | [RFC 0028](./0028-bounded-verification.md), [RFC 0032](./0032-dual-interpretation.md) | Experimental / schema validator implemented | Integrate 9-grade ledger into [RFC 0029](./0029-content-addressed-codebase-store.md) `EvidenceTrustAccount` and [RFC 0038](./0038-fail-closed-kernel.md) Stage 4 |

## Staged rollout and acceptance criteria

| Stage | Scope | Pass / fail acceptance criteria |
| --- | --- | --- |
| **Stage 0 (this change)** | Publish RFCs 0036–0039; correct over-stated maturity claims in `docs/roadmap.md`, `docs/agents.md`, `docs/spec.md`, and `docs/targets.md`; land Stage 1 of [RFC 0037](./0037-target-manifests-and-conformance.md) (interpreter vs. Effect TS parity fixes and cross-backend conformance suite) and Stage 1 of [RFC 0038](./0038-fail-closed-kernel.md) (fail-closed kernel hardening). | **Pass:** `pnpm check` passes; cross-backend conformance suite reports 0 undeclared divergences between the interpreter and Effect TypeScript; hardened kernel rejects all planted lies in its Stage 1 suite and has zero imports from `../type/`. **Fail:** any undocumented divergence between shipped backends or any planted lie still accepted by `checkKernelModule`. |
| **Stage 1 (kernel wired + scoped rows)** | Complete [RFC 0038](./0038-fail-closed-kernel.md) Stage 2 (zonked elaboration, `forma check --kernel`) and consolidate `TRow`, `TVariant`, and effect rows onto one scoped-label solver with `without` ([RFC 0023](./0023-effect-polymorphism.md) Stages 4 & 6). | **Pass:** >=90% of in-scope conformance fixtures elaborate and pass `checkKernelModule` with 0 auto-synthesized externals and <=15% median checking overhead; nested same-effect `handle` and `without` subtraction pass conformance without breaking existing row/effect goldens. **Fail:** kernel requires inference/unification to accept valid fixtures or scoped rows break principal typing on existing fixtures. |
| **Stage 2 (target-neutral core IR + manifests + flow/linearity soundness)** | Complete [RFC 0037](./0037-target-manifests-and-conformance.md) Stages 2–3 (`TargetManifest` pre-emission checks and shared target-neutral core IR for Effect TS and Blood) and [RFC 0039](./0039-flow-and-linearity-soundness.md) Stages 1–2 (CLI/host reachability and core soundness fixes). | **Pass:** 0 mid-codegen throws on unsupported Blood constructs (all rejected pre-emission with author spans); 0 undeclared divergences across `forma`, `effect-ts`, and `blood`; all 6 flow/linearity baselines work on `forma check`; all 20 unambiguous adversarial leaks in RFC 0039 are rejected. **Fail:** any silent fallback, mid-codegen crash, or bypass across failure/higher-order/polymorphic boundaries. |
| **Stage 3 (maintainer decisions & independent checker)** | Maintainers record decisions on the four recommendations above (RFC 0022 Stage 5, RFC 0003 Stage 4 Perceus, lexical dictionaries, multi-shot exclusion); complete [RFC 0038](./0038-fail-closed-kernel.md) Stage 4 (independent second checker + global trust ledger). | **Pass:** Affected RFC statuses updated to reflect maintainer decisions; independent second kernel checker (<=700 LOC) agrees 100% with TS `checkKernelModule` across conformance and corrupted-module suites. **Fail:** second checker requires duplicating Forma-specific heuristics (>200 LOC of ad-hoc rules) to agree with TS. |

## Non-goals

- This RFC does not unilaterally change the status of any existing RFC; maintainers decide on the four recommendations in Section 6.
- This RFC does not add Python, Go, Rust, or Clojure emitters to the repository.
- This RFC does not propose a new surface syntax, a new package layout, a bespoke editor, or abandoning `.lisp`/`.md` files and Git.
- This RFC does not commit to dependent type universes, general type-level computation, or in-kernel SMT solving.

## Alternatives considered

- **Retrofitting existing dynamic Lisps first (Typed Racket, Typed Clojure, Elixir):** Typed Racket (*The Design and Implementation of Typed Scheme*, POPL 2008; *Languages as Libraries*, PLDI 2011) and Typed Clojure (*core.typed*, Bonnaire-Sergeant thesis) demonstrate the cost of typing unannotated host standard libraries, host macroexpansion drift, and mixed-boundary contract cliffs (*Is Sound Gradual Typing Dead?*, POPL 2016). Elixir's set-theoretic type system (*The Design Principles of the Elixir Type System*, 2023) avoids cast slowdowns via erasure gradual typing, but represents a multi-year effort specific to one host VM. Forma instead follows Coalton's typed-island approach: own the core semantics and cross host boundaries explicitly.
- **Trusted macro-defined typing rules (Turnstile / Turnstile+):** *Type Systems as Macros* (POPL 2017) and *Dependent Type Systems as Macros* (POPL 2020) make rule definitions concise, but grant library macros full checker authority (allowing a buggy library to prove `(= false true)` via `assign`). Forma adopts declarative rule/binding ergonomics (*Fortifying Macros*, ICFP 2010; `syntax-spec`, OOPSLA 2020; Klister, TyDe 2020) strictly on the *untrusted* elaborator side of an LCF/de Bruijn kernel (Lean 4; Metamath Zero).
- **Global coherent typeclasses (Haskell, Rust RFC 2451) or no ad-hoc polymorphism (Unison):** Global coherence requires a closed package/crate boundary for orphan rules that conflicts with Forma's open content-addressed store ([RFC 0029](./0029-content-addressed-codebase-store.md)). Dropping ad-hoc polymorphism completely avoids coherence issues (Unison's current choice) at the cost of manual dictionary threading everywhere. Lexically scoped, tabled implicit dictionaries (Koka v3.2; COCHIS, JFP 2019; OCaml Modular Implicits/Explicits; Lean 4 *Tabled Typeclass Resolution*, 2020) preserve store hermeticity and kernel simplicity.
- **Universal superset IR or parse-time target conditionals (Haxe `#if`, Clojure `.cljc` `#?`, Ramsey's union IR):** Parse-time target conditionals leave inactive branches unchecked and break IDE tooling; union IRs accumulate fragile per-target rewriters (Ramsey, *Pragmatic Aspects of Reusable Program Generators*, SAIG 2000). Manifest-governed checking over a small direct-style core IR (Scala.js, Gleam, MoonBit, Kotlin K2, Fable, jsii, Morphir, UniFFI) keeps portability static and testable.
- **Multi-shot handlers and custom Perceus native runtime in the core (Koka, Unison):** High runtime complexity and interaction hazards with mutable/linear resources (*Affect*, POPL 2025; *Lexa*, OOPSLA 2024; *Reference Counting with Frame Limited Reuse*, 2021). Keeping `handle` tail-resumptive and Effect TypeScript as the sole full runtime focuses effort where Forma has real consumers today.

## Open questions

1. **Proving-ground Tier 2 target:** Should experimental Blood remain Forma's sole in-tree Tier 2 proving-ground target (requiring an external Blood 0.0.19 binary for execution), or should a target whose toolchain is universally available in CI fill that role?
2. **Numeric width policy across tiers:** Should all targets enforce JavaScript's checked 53-bit `Int` range (`strict-forma`), or should core types distinguish explicit widths (`Int53`, `Int64`, `BigInt`) with a `host-native` profile for Tier 2 targets?
3. **Replacing `Unknown` in builtins:** Pure builtins such as `str` and `format` currently rely on `Unknown` in `packages/core/src/type/builtin-schemes.ts`. What polymorphic or explicit `Dynamic` signature replaces `Unknown` cleanly without breaking existing preludes?
4. **Sequencing RFC 0021 vs. Gate 3:** Should declarative binding/syntax specs (moving `surface/core.ts` into library descriptors) wait until after the Gate 3 multi-agent Effect TypeScript benchmark ([Roadmap](../roadmap.md)), or are binding spaces and stuck elaboration needed earlier for consumer preludes?
