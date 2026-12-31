# Roadmap

## Current foundation

- One public distribution, `@forma-language/forma`, published on npm at
  `0.8.0` (#173; install with `npm install @forma-language/forma effect`). See
  [Publishing](/publishing).
- One TypeScript engine: lossless reader, formatter, macros, Hindley–Milner
  inference, descriptor-aware checking, evaluation, and a VM. An internal
  [RFC 0022](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0022-programmable-type-system.md)
  Stage 1 kernel module (`packages/core/src/kernel/`, hardened to fail closed in
  [RFC 0038](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0038-fail-closed-kernel.md)
  Stages 1–2) is available behind opt-in, experimental `forma check --kernel`
  (warnings on unmodeled coverage gaps, exit 1 on kernel disagreements), but is
  not on by default and is not yet a full trust boundary. Linear/affine
  capability types (`packages/core/src/type/linearity.ts`) and the PII
  information-flow lattice (`packages/core/src/type/info-flow.ts`, #210) are
  **experimental** passes, now reachable from `forma check` (Stage 1) with Stage
  2 core soundness fixes landed, while unlabelled sinks, explicit `Dynamic`,
  journal redaction, and kernel integration remain open
  ([RFC 0039](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0039-flow-and-linearity-soundness.md)).
- Type-system extensions in the unified HM checker: direct-style algebraic
  effects and unified tail-resumptive `handle` (RFC 0003 Stage 1, #207),
  structural open polymorphic variants (`(Variant ...)` / `(variant :Tag val)`,
  RFC 0030, #207), native GADTs and existential types (#201), first-class
  intersection types (#205), and lightweight finite-domain Pi types (#206).
- A human CLI: `check`, `run`, `test`, `fmt`, `repl`, `explain`, `describe`,
  `bundle-prelude`, and `store`; `forma mcp` exposes language tools to agents.
  JSON commands and the daemon remain available for automation.
- Packaging, prelude distribution, and symmetric codegen:
  - `package.json#forma` manifests, upward `node_modules/` Forma package
    discovery, and declarative `:emit` Effect imports (#216).
  - Universal `PreludeBundle` and pure-JS portable prelude snapshots
    (`PortablePreludeSnapshot`), runtime-neutral literate Markdown extraction
    (`extractLiterateForma`), batch `checkMany`/`emitMany`, and the
    `forma bundle-prelude` CLI (#218).
  - Symmetric `emitFormLisp` (`:print` hook + auto-inversion), browser-safe
    `generateTypeSchemas`, relaxed `generateFormBuilders` (`mode: "ir"`,
    `allowCheckedForms`), and the `@forma-language/forma/descriptor-codegen`
    subpath export (#219).
- Content-addressed codebase store (RFC 0029 Stages 0–3, #196, #197, #208):
  `DefHash` index, `exec:v1` executable-vs-contract hash separation, evidence
  cache, transactional snapshots, `.lisp` and literate `.md` projections, branch
  policies, MCP writes, and the browser store demo (#199).
- `createLanguage` is the embedding facade, with typed capabilities, `onHostCall`
  approval hooks with author spans, typed holes, and diagnostics that carry
  source spans, help, and repair information.
- Structured diagnostic `RepairPlan`s (`confidence`, SHA-256 `sourceDigest`,
  atomic `applyRepairPlan`, MCP `apply_repair`, and LSP code actions) and
  RFC 0026 Stages 1–3 typed holes (revision-scoped `goalId`, lexical `bindings`
  with `origin`, Effect error/requirement allowance filtering, closed record and
  exhaustive `match` skeletons, and bounded 1-step application plans).
- `checkedRun` and `CapabilityManifest` inspect reachable typed capabilities and
  source/prelude SHA-256 digests before execution, paired with cooperative
  resource budgets (`steps`, `timeoutMs`, `hostCalls`, `maxExpansionSteps`,
  `maxResultBytes`) and `node:worker_threads` isolation recipes
  (`examples/worker-isolation/`, `examples/flagship/`).
- Host-call journals (`forma-journal/v1`, RFC 0016 stages 2–3) record live host
  calls to JSONL and deterministically replay them with zero live host calls,
  detecting program mismatches and call divergence.
- Operational Effect inference, Effect signature polymorphism (RFC 0023 stages
  1–3 and 5), `forma:effect` lowering (`class`, `layer`, `catch`), portable
  artifacts, editor services, a multi-file language server (resolving local
  imports, `forma:*` libraries, and `forma.json` / `package.json#forma`
  packages), closed-SCC HM memoization per workspace document, and the browser
  playground. Conformance fixtures pin observable behavior.
- Native unary RPC/group generation through the [RPC prelude](./effect/rpc.md).
- Prototype Effect Cluster entities with in-memory state and checked delivery
  rules through the [cluster prelude](./effect/cluster.md).
- An output-neutral linker for the RPC, HTTP API, Cluster, and file-module form
  families, emitting one module and a [system graph](./effect/system.md) from a
  mixed program.

## Critical path

Forma's active roadmap focuses on one end-to-end path: **Forma → Effect
TypeScript + Content-Addressed Transactional Store + Verification/Contracts**.
Each item below distinguishes shipped milestones on `main` from remaining
proposed or in-progress work (planned items are not compatibility commitments).

### 1. Content-addressed store, contract evolution, workflow laws, and cacheable Effect tests

- **Content-addressed transactional store & CLI**
  ([RFC 0029](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0029-content-addressed-codebase-store.md),
  Stages 0–3 shipped; remote sync planned): `DefHash` indexing, `exec:v1`
  executable-vs-contract hash separation, evidence caching, optimistic
  transactional snapshots, `.lisp`/`.md` projections, branch policies, and MCP
  writes have shipped (#196, #197, #208). Remote sync, distributed caches, and
  multi-repo federation remain planned.
- **Directional contract evolution**
  ([RFC 0027](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0027-contract-evolution.md),
  proposed; not merged to `main`): comparable contract snapshots, directional
  wire-compatibility diffs, and explicit pure payload migrations beyond raw
  contract hashes.
- **Finite workflow laws**
  ([RFC 0028](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0028-bounded-verification.md),
  proposed; not merged to `main`): validate domain workflow and evidence safety
  laws with bounded exploration and counterexamples before investing in
  solver-backed verification.
- **Cacheable Effect tests**
  ([RFC 0014](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0014-local-providers.md),
  [RFC 0015](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0015-tests-in-forma.md),
  [RFC 0023](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0023-effect-polymorphism.md)):
  build seeded property/fault-schedule Effect testing and reusable test doubles
  on top of `forma test` and shipped Effect polymorphism (RFC 0023 stages 1–3
  and 5 are implemented; RFCs 0014 and 0015 remain proposed).

### 2. Independent fail-closed kernel, backend parity, & live browser store demo

- **Direction synthesis**
  ([RFC 0036](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0036-direction-one-checked-core.md),
  proposed): defines the three core architectural bets (untrusted elaborators
  over a small fail-closed kernel, one scoped-label row algebra across records,
  variants, and effects, and manifest-governed targets with Effect TypeScript
  as the sole full runtime) plus recommendations for maintainer decisions on
  deferring or reconsidering earlier proposals.
- **Independent fail-closed core checker**
  ([RFC 0022: programmable type system, Stage 1](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0022-programmable-type-system.md),
  amended by [RFC 0038](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0038-fail-closed-kernel.md),
  Stage 1 hardening, Stage 2 elaboration, and opt-in experimental `forma check --kernel` implemented; default-on gate and later stages planned):
  an initial kernel module exists in `packages/core/src/kernel/` (#210),
  Stage 1 of RFC 0038 hardens it to fail closed (fixed builtin table, labelled
  variant types, rejection of unsupported constructs, isolation from `type/`),
  Stage 2 elaboration adds automatic zonking on `Type.inferSource` /
  `checkLoweredProgram`, checked `Keyword` literals, pattern/collection/variadic
  and unified `$Numeric`/typeclass dictionary elaboration (including superclasses,
  conditional contexts, and ground higher-kinded instances with zero new kernel
  constructs), let-polymorphism, literal unions, builtin `Option`/`Result` ADTs,
  `KLayerDecl`, and declarative-slot `Declare` terms, and opt-in experimental
  `forma check --kernel` runs the kernel over single-file and multi-module graphs
  (reporting `kernel/unsupported-construct` coverage gaps as warnings with exit 0
  and any other `kernel/*` disagreement as an error with exit 1).
  It is **not on by default and is not yet a full trust boundary**; default-on
  gating, hook-form and `form`-declaration coverage, lexically scoped coherent
  instances, an independent second checker, and end-to-end verification of
  surface/prelude hooks remain planned.
- **Target manifests and cross-backend conformance**
  ([RFC 0037](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0037-target-manifests-and-conformance.md),
  proposed; Stage 1 parity fixes and `conformance/backend-parity/` suite in
  this change): pins semantic parity between the
  Effect interpreter and Effect TypeScript, then adds machine-readable target
  manifests, pre-emission capability diagnostics, and a shared target-neutral
  core IR.
- **Runtime value representation** ([RFC 0042](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0042-runtime-value-representation.md), proposed): share data operations across the evaluators, VM and generated Effect TypeScript.
- **Live browser store demo** (shipped, #199; ongoing): the browser playground
  includes the Effect Meta-IDE store demo exercising the content-addressed
  transactional store, evidence, and Effect TypeScript compilation directly in
  the browser; deeper interactive workflows remain ongoing.

### 3. Multi-agent Effect TypeScript benchmark (Gate 3) & npm publication

- **Multi-agent Effect TypeScript benchmark (Gate 3)** (planned): target agent
  repair on the hard tier of **at least 7 of 8 tasks**, with a **median of at
  most 2 repair rounds**. These are acceptance targets, not reported results.
  Typed holes ([RFC 0026](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0026-typed-holes.md)),
  located diagnostics ([RFC 0017](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0017-diagnostic-catalog.md)),
  `forma test`, and MCP provide the repair loop; the benchmark must measure
  whether that loop works.
- **`@forma-language/forma` npm publication**
  ([RFC 0025](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0025-single-npm-distribution.md),
  shipped at `0.8.0`, #173): `@forma-language/forma@0.8.0` is published on npm
  with `package.json#forma` / `node_modules/` discovery (#216), universal
  `PreludeBundle` and portable snapshots (#218), and symmetric
  `@forma-language/forma/descriptor-codegen` exports (#219). Stabilizing the
  host ABI and artifact schema toward 1.0 remains ongoing.

Agent execution safety belongs to
[RFC 0012](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0012-checked-evaluation.md)'s
existing checked-run/host boundary, not a new sandbox language. Durable
workflows belong to checked IR plus native Effect activities and persistent
recovery tests
([RFC 0016](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0016-host-call-journals.md)),
not a new execution kernel. Contract hashes, static types, and bounded laws do
not authenticate evidence or secure an in-process native host.

## Active supporting work

### Trust work in progress

Shared data-type relations, numeric branch-join coercion, and VM fallback
retirement have landed. An initial Stage 1 kernel module exists in
`packages/core/src/kernel/` (#210) and was made fail closed in
[RFC 0038](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0038-fail-closed-kernel.md)
Stages 1–2 (and wired behind opt-in experimental `forma check --kernel`), while
default-on kernel gating, remaining raw throw
boundaries, the full elaborator protocol, end-to-end kernel verification of all
surface hooks, and soundness fixes for the experimental linear/affine and PII
information-flow passes ([RFC 0039](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0039-flow-and-linearity-soundness.md))
remain active or planned work. They are not claims of a fully verified language.
Cross-file persistent caching remains future work beyond per-document SCC
memoization; a VS Code extension is on hold.

### Experimental flow and linearity soundness

Linear/affine capability types (`packages/core/src/type/linearity.ts`) and the
PII information-flow lattice (`packages/core/src/type/info-flow.ts`) are
**experimental** and must not be treated as security guarantees today. Stages
1–2 of [RFC 0039](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0039-flow-and-linearity-soundness.md)
made both checks reachable from `forma check`, host `service` files, and
`forma build --target effect-ts` and closed all 20 unambiguous adversarial leaks
plus both over-strict safe twins. Four unlabelled-sink leaks (`f07`–`f10`) and
one unclear pure-trap case (`l04`) remain across the original 34 adversarial
cases; Stages 3–4 propose unlabelled-sink policy, explicit `Dynamic`, automatic
journal redaction, and kernel integration.

### One checked core, many analyses (proposed)

[RFC 0040](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0040-one-checked-core-many-analyses.md)
proposes letting projects require additional evidence without changing what
accepted programs do. The next steps are to

1. Pin optional record field behavior in the interpreter and Effect TypeScript
   before moving the decision to omit a field into explicit lowering.
2. Adapt the experimental finite workflow checker to a read-only input. Compare
   its verdicts and traces with the existing checker and verify that running it
   leaves program output and host calls unchanged.
3. Try contract evolution as a second consumer before designing a public API.
   Test that required checks block on missing or inconclusive evidence.

These experiments leave the kernel rollout and flow soundness work in place.
Analysis profiles and third-party analyzers are future proposals.

### Everyday checker gaps

[RFC 0019](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0019-everyday-checker-gaps.md)
collects gaps found while writing the
[SICP-style guide](./structure-and-interpretation.md) and the
[domain modeling guide](./domain-modeling.md). The evaluator and the unified
Hindley–Milner typechecker (which now checks pure, DSL, and Effect programs)
share checked contracts and cross-pass fixtures for `reverse`, `sqrt`,
`reduce`, `conj`, list `concat`, and `quot`. The builtin inventory records
remaining pass-specific names and legacy gaps; it does not claim complete
builtin parity. Stage 2 is also implemented: non-exhaustive closed-constructor
matches are errors across pure and Effect code (PR #141). Stage 3 preserves
qualified constructor types through local bindings and collection joins, and
lets optional record fields accept existing options. Named callbacks and
compile-time literal refinement checks are now implemented in the unified
checker, and the legacy `mechanics/check.ts` solver has been retired. Local
definitions and zero-argument functions still have gaps, and unannotated
arithmetic infers `Float`. The guides document today's workarounds. The
remaining fixes are otherwise proposed, not implemented or scheduled.

### Effect polymorphism

[RFC 0023](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0023-effect-polymorphism.md)
adds error-set and requirement-set variables in Effect signatures, so that
user-written higher-order operations, such as wrappers and reusable test
doubles, pass their callbacks' effects through without over-approximating them.
Stages 1–3 and Stage 5 (single HM checker parity) are implemented. Stages 4 and
6 remain proposed. It does not add continuations.

### Effect UI application prototype

The [Effect UI prelude prototype](/effect-ui) generates Effect UI TypeScript (targeting Foldkit, now merged into Effect) with
exhaustive message updates, typed command recovery, and pure Hiccup views. It
has a strict golden and headless conformance harness. Command arguments,
subscriptions, richer views, language-server integration, and shared HttpApi
server/client declarations remain proposed work. There is no
production-readiness claim.

## Known gaps

Known failures measured on 2026-12-28 are tracked directly in code and
conformance data rather than hidden or skipped silently. Where a conformance
directory exists, its test fails in **both directions** (a new failure fails
CI, and a recorded gap that starts passing also fails CI until its entry is
removed).

### Backend parity

Before Stage 1 fixes, an 84-case semantic-trap suite surfaced **23 / 84**
divergences across nine causes between the shipped Forma Effect interpreter
(`packages/core/src/mechanics/effect-runner.ts`) and Effect TypeScript emitter
(`packages/core/src/mechanics/effect-typescript.ts`): `Int` negative zero,
unchecked `Int` overflow in the interpreter (plus a dropped `__formaInt` on
direct-style lifted ops in `effect-ts`), `quot` by zero returning `Infinity`,
structural vs. reference equality on records and `Option`, `Object.is` vs.
IEEE `===` on `Float`, `str` on `Unit`, first-class builtins crashing the
interpreter, nullary `(and)` emitting `return ;`, and differing recursion stack
limits (~700 vs. ~9,000 frames, with no tail-call elimination). Stage 1 fixes
the concrete parity bugs: on the first 80 committed cases the backends agreed
on 53 before and 78 after. The interpreter's `decode` now validates against the
schema, so of the 91 cases committed today 90 agree with 0 undeclared
disagreements. The 1 remaining divergence (mutual-recursion depth) is declared
in `conformance/backend-parity/` under a two-directional test.
Proposed full fix (machine-readable target manifests, pre-emission checks, and
shared lowering):
[RFC 0037](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0037-target-manifests-and-conformance.md).

### Kernel coverage

`packages/core/src/kernel/core-check.ts` is now reachable through opt-in,
experimental `forma check --kernel` (off by default). Before
Stage 1 fail-closed hardening, only **46 / 95 (48.4%)** of cleanly checking
corpus fixtures passed `checkKernelModule` as shipped (**63 / 95 = 66.3%** with
the final HM substitution applied), only **7 / 10** planted core lies
(**10 / 21** extended) were rejected, and all 72 observed `externals` were
synthesized by the elaborator. Stage 1 made the kernel fail closed (all 21
planted lies rejected; **47 / 95** valid fixtures accepted with the final
substitution applied, 38 without, none through an external outside the kernel's
builtin table). Stage 2 elaboration applies the final substitution automatically
on `Type.inferSource` / `checkLoweredProgram`, adds checked `Keyword` literals
and dictionary-passing elaboration for type classes (with zero new kernel
constructs), and raises acceptance to **91 / 97 (93.8%)** valid fixtures across
189 corpus files (with **54 / 54** planted lies rejected, **0** corpus
disagreements under `--kernel`, and zero auto-synthesized externals outside
`KERNEL_BUILTINS`), closing 12 of 14 gap categories completely (including
`conformance/fixtures` 64 / 64). The 6 valid fixtures it still rejects
(hook-typed `dsl-form`: 5, `form-declaration`: 1) are recorded by gap category
with a per-folder summary in `conformance/kernel-coverage/` under a
two-directional test (and verified for parity against the `--kernel` CLI path). Under `forma check --kernel`,
`kernel/unsupported-construct` coverage gaps warn with exit 0 while any other
`kernel/*` disagreement fails with exit 1. Default-on gating and later stages
remain planned:
[RFC 0038](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0038-fail-closed-kernel.md).

### Flow and linearity soundness

The experimental PII information-flow (`packages/core/src/type/info-flow.ts`)
and linear/affine (`packages/core/src/type/linearity.ts`) passes are **not a
security boundary**. Stage 1 fixed reachability across `forma check`,
`Modules.checkModuleGraph`, host `Engine.typecheck`, and
`forma build --target effect-ts`. Stage 2 (2026-12-29) closed all **20**
unambiguous leaks (failure channels, annotated/higher-order boundaries,
container/record fields, mutable `Ref` cells, `layer` methods, polymorphic and
builtin linearity, pattern bindings, top-level linear definitions, and
linear-to-`Unknown` coercion) and both over-strict safe twins across all three
check paths. Across the 96-fixture `conformance/flow-soundness/` suite under a
two-directional test, **91** cases are `sound` (including **29 / 34** original
adversarial cases and all 40 safe twins/valid programs), **4** remain `known-leak`
(`f07`–`f10`, depending on undecided unlabelled-sink policy), **0** are
over-strict, and **1** remains `unclear` (`l04`). Remaining work:
[RFC 0039](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0039-flow-and-linearity-soundness.md)
Stages 3–4.

### Target-neutral IR

`CheckedEffectProgram` couples codegen to TypeScript through duplicate
value-position vs. effect-position AST shapes, TypeScript-only
`overload.emit` string closures in `checked-contract.ts` (since reduced to three
custom emissions by the builtin spec table), five non-serializable
`WeakMap` side-tables (where direct-style lifting mis-tagged pure `List` nodes
as `effect` and broke `effect-typescript.ts` itself), implicit `Int -> Float`
widening, expression-nested control flow, and byte-offset inner spans.
Prototyping Python (273 LOC) and Go (339 LOC) emitters required a **419-line**
shared normalizer and statement lowerer to bridge those gaps, and `blood.ts`
still throws mid-codegen on unsupported constructs. Tracked across
`conformance/backend-parity/` and the Effect/Blood
suites; proposed fix:
[RFC 0037](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0037-target-manifests-and-conformance.md)
Stages 2–3.

### Effect emitter loop codegen

On a 1,000-call synchronous service loop benchmark (2026-12-28), Forma's
generated Effect 4 TypeScript ran **26.7x–34.2x slower** than hand-written
idiomatic Effect 4 (`1,179` vs. `44.1` ns/op on Node 24; `896` vs. `31.6` on
Bun 1.4; `1,141` vs. `33.4` on Deno 2.8) because `effect-typescript.ts` lowers
tail-recursive loops to a fresh `Effect.gen` plus `yield*` service lookup on
every iteration and wraps trivial layer methods in `Effect.gen` instead of
`Effect.succeed`. Recorded in the 2026-12-28 measurement section of
[RFC 0003](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0003-direct-style-effects.md)
(which also evaluates the planned Stage 3 evidence-passing JS fast path for
closed synchronous subgraphs).

## Deferred sidequests

The following RFCs are **Deferred (off critical path)** while Forma focuses on
the critical path above. Already-shipped prerequisites (such as closed-shape
row operations in
[RFC 0005](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0005-row-operations.md),
FX2 authored-syntax retention, and stage 0 [Clojure spellings](./clojure.md))
remain supported as-is; the remaining proposal work is parked.

| RFC | Topic | Shipped baseline | Deferral reason |
| --- | --- | --- | --- |
| [RFC 0003](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0003-direct-style-effects.md) | Direct-style effects | Stage 1 direct-style effect bodies and unified tail-resumptive `handle` on Effect 4 TS (#207) | General multi-shot continuations and evidence-passing/native backends remain planned. |
| [RFC 0006](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0006-qualified-rows.md) | Qualified rows and generic record programs | Closed-shape `Pick`/`Omit`/`Merge` ([RFC 0005](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0005-row-operations.md)) | Parked until after Milestones A–C. |
| [RFC 0007](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0007-type-normalization.md) | Shared type normalization for record consumers | None | Parked until after Milestones A–C. |
| [RFC 0008](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0008-typed-form-results.md) | Typed declaration reflection and form result templates | FX2 authored-syntax retention | Typed result templates parked until after Milestones A–C. |
| [RFC 0009](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0009-field-names-and-row-map.md) | Bounded field names, key sets, and row mapping | None | Parked until after Milestones A–C. |
| [RFC 0018](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0018-type-generics.md) | Type generics and collection inference | Built-in HM polymorphism | Author-facing contract expansion parked until after Milestones A–C. |
| [RFC 0021](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0021-languages-as-libraries.md) | Languages as libraries | Stage 0 [Clojure spellings](./clojure.md) (`preludes/modules/clojure.lisp`) | Multi-dialect surfaces and `.cljc`/Racket/Scheme/Common Lisp emitters deferred. |
| [RFC 0022 (effect hosts)](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0022-effect-hosts.md) | Effect hosts (TypeScript, Go, Rust) | Effect TypeScript only | Go/Rust Effect hosts deferred while owning Effect TypeScript completely first. |
| [RFC 0024](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0024-inspectable-grammar-descriptions.md) | Inspectable grammar descriptions | None | Evaluation-only grammar descriptions deferred. |

Other deferred work:

- General-purpose application-language positioning.
- A stable package or wire-format compatibility promise.
- Automatic registry publication or website deployment.
- Additional backends without a concrete consumer and conformance target.

## Review baseline and corrected claims

This review used shared main
[`38b3da9`](https://github.com/bjacobso/forma/commit/38b3da9bdcca99cdbcbb2a88ab5f761b9d472316)
on 2026-11-11, not open PRs or another thread's local edits:

| Review claim | Verified disposition and owner |
| --- | --- |
| Two checker representations remain | Resolved for solving: pure, DSL, and Effect programs now check through the single HM checker (`packages/core/src/type/`), and `mechanics/check.ts` is retired. `mechanics/types.ts` remains only as the IR/codegen projection representation; RFC 0022 owns independent core re-checking. |
| Hooks can supply unjustified types/scope | Yes: `surface/form.ts` resolves hook-returned type syntax and scope; no independent core re-checker validates the claimed term. Projection IR is validated separately. RFC 0008 adds proposed static hook contracts. |
| Optional hook inputs are raw, not Options | Yes: the current hook ABI is documented in Writing a form; do not silently change it. |
| Numeric, generic-row and Effect-wrapper gaps remain | Numeric argument inference in `type/infer-core.ts` can widen unannotated arguments to Float; RFCs 0018/0019 own that choice. Existing open record inference is not RFC 0006's qualified operations. Mechanics operation signatures still use closed sets; RFC 0023 owns polymorphism. |
| LSP workspace parity is incomplete | Confirmed, but not absent Effect support: `analysis/workspace.ts` already consumes mechanics diagnostics/types; `language-server/src/workspace.ts` still lacks file/package graph resolution. |
| Standalone CLI and consumer SDK | The single package contains the human CLI, MCP and `createLanguage`; first npm publication and remaining consumer workflow work are separate gates. |
| Typed holes | Named `?name` holes and their goals ship; broader synthesis remains separate work. |
| A hash proves wire compatibility or shared behavior | No: `artifact/contract-identity.ts` hashes root/reachable definitions, including metadata. Directional codec compatibility needs RFC 0027. |
| Signatures enumerate every fault path | No: they constrain shapes/sets, not call occurrences, scheduling, recovery or business laws. RFC 0015 requires explicit generators and postconditions. |
| Journals, multi-target lenses and an agent sandbox already work | No: RFCs 0016/0021/0012 remain proposals or partial foundations. Go/Rust are not shipped executable targets. RPC generation is merged, but a full-stack linker is not. |
| A tiny kernel guarantees runtime safety and refinements | Rejected: no arbitrary line budget; independent checking, execution conformance, native policy enforcement and solver trust are separate obligations. Brands are not authority boundaries. |

Direct probes against the built baseline confirm `square` infers `Float -> Float`,
an incomplete closed-constructor match fails with error severity, an optional
record field rejects an existing `Option String`, a let-bound tagged constructor
loses its nominal type, a named `for-each` callback is rejected, and an out-of-range
refined constant is accepted. Generic Effect-set signatures report unknown
error/requirement names; `?body` is an unbound symbol, not a goal. These observations
are a dated baseline, not promises that the gaps remain forever. Comparative
claims that other Lisps lack all capability mechanisms or that no other platform
can support these ideas are not established by this repository review.

The RFC directory has pre-existing duplicate 0022 and 0023 numbers. Keep those
filenames stable and use descriptive links. Newer proposals use unique 0026–0029;
0024 is occupied (deferred) and 0025 is accepted with amendments; implementation
is in progress. The existing qualified-row and host-target designs are
extended/referenced, not replaced by parallel RFCs.
