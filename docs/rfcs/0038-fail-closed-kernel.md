# RFC 0038: Fail-closed trusted kernel

| | |
| --- | --- |
| Status | Proposed; Stage 1 (fail-closed kernel), Stage 2 (elaboration, `Keyword` literals, typeclass dictionary passing, and opt-in experimental `forma check --kernel` wiring) implemented (2026-12-29); default-on Stage 3 gate and Stage 4 planned |
| Created | 2026-12-28 |
| Amends | [RFC 0022 (programmable type system)](./0022-programmable-type-system.md) Stage 1 |
| Related | [RFC 0017](./0017-diagnostic-catalog.md), [RFC 0029](./0029-content-addressed-codebase-store.md), [RFC 0030](./0030-open-polymorphic-variants.md), [RFC 0032](./0032-dual-interpretation.md), [RFC 0036](./0036-direction-one-checked-core.md), [RFC 0039](./0039-flow-and-linearity-soundness.md) |
| Scope | Kernel trust boundary, closed builtin signature table, labelled variant types, fail-closed elaboration and checking, package isolation from `type/`, pipeline wiring, independent second checker, and trust ledger integration |
| Direction | Make the zero-inference core checker a real fail-closed trust boundary with zero imports from inference, no auto-synthesized externals, and no silent `Unit` fallbacks, then wire it into `forma check`, expand coverage, and cross-check it independently |

## Summary

[RFC 0022 (programmable type system)](./0022-programmable-type-system.md) Stage 1 proposed a small, zero-inference trusted kernel that independently re-checks fully elaborated core terms so that untrusted surface forms, macros, and `:type`/`:scope` hooks cannot forge ill-typed artifacts.

An initial kernel checker landed in `packages/core/src/kernel/core-check.ts`, and several repository docs described Stage 1 as shipped. Direct measurement on 2026-12-28 showed that the module is **not yet a trust boundary**: it is called only by two test files (never by `forma check`, the host, the language server, or the website), it accepts fewer than half of valid corpus fixtures as shipped (**46 / 95 = 48.4%**; **63 / 95 = 66.3%** with the final HM substitution applied), and it accepted **3 of 10** planted core elaborator lies (and **11 of 21** lies in an extended suite) because it trusts any elaborator-synthesized entry in `module.externals`, erases variant tag names, silently lowers unsupported constructs to `Unit`, ignores empty `match` and undeclared `fail` payloads, and skips `DefLayer`/`DefClass`/`Instance` bodies altogether.

This RFC amends [RFC 0022](./0022-programmable-type-system.md) Stage 1 to make the kernel **fail closed** and specifies the staged path to wiring it into the checking pipeline, reaching high corpus coverage, adding an independent second checker, and recording kernel/verification evidence in a graded trust ledger.

## Motivation and measured evidence

All measurements below were collected on 2026-12-28 against the pre-Stage-1 `packages/core/src/kernel/core-check.ts` implementation.

### 1. Not called outside tests

`checkKernelModule` and `elaborateToKernelModule` were referenced only inside `packages/core/src/kernel/` and two test files (`packages/core/test/kernel/core-check.test.ts` and `packages/core/test/frontier-integration.test.ts`). No checker, host, CLI, language-server, or website code path called them. In addition, `Type.inferSource` discarded both the lowered `CoreExpr[]` and the final substitution `subst` returned by `checkLoweredProgram`, forcing callers to re-lower the source and rely on node-ID alignment.

### 2. Coverage on valid corpus programs

Across 182 `.lisp` files drawn from `conformance/fixtures/` (115), `conformance/thesis-gate/` (23), `conformance/row-operations/` (34), `conformance/operational-effects/` (1), `examples/targets/` (1), and `docs/snippets/home/` (8), 95 checked cleanly under the normal HM checker and formed the denominator (87 errored, including intentionally negative fixtures and files needing preludes not supplied by the harness).

All 95 valid files elaborated without throwing, with the following kernel acceptance rates — reported both **as shipped** (raw `nodeTypes` from `inferSource`) and **zonked** (a diagnostic variant applying the final HM substitution to every node type):

| Metric | As shipped | Zonked (diagnostic) |
| --- | ---: | ---: |
| Normal checker ok | 95 / 182 | 95 / 182 |
| Elaborated without throwing | 95 / 95 | 95 / 95 |
| **Kernel accepted** | **46 / 95 (48.4%)** | **63 / 95 (66.3%)** |
| Accepted but trivial (no value decl, or bare literals only) | 8 | 8 |
| Kernel accepted, non-trivial files only | 38 / 74 (51.4%) | 55 / 74 (74.3%) |
| Prototype strict allow-table (`builtinScheme` only) | 37 / 95 (38.9%) | 44 / 95 (46.3%) |
| Prototype strict allow-table (+ `__vector`, `succeed`) | 39 / 95 (41.1%) | 48 / 95 (50.5%) |

By directory (kernel accepted / checker ok):

| Directory | Checker ok | As shipped | Zonked |
| --- | ---: | ---: | ---: |
| `conformance/fixtures` | 62 | 30 | 45 |
| `conformance/row-operations` | 17 | 12 | 12 |
| `conformance/thesis-gate` | 10 | 1 | 1 |
| `conformance/operational-effects` | 1 | 0 | 1 |
| `examples/targets` | 1 | 0 | 0 |
| `docs/snippets/home` | 4 | 3 | 4 |

Approximate rejection causes on valid programs (classified via text heuristic over diagnostic messages; accept/reject totals above are exact):

| As shipped | Zonked | Primary cause |
| ---: | ---: | --- |
| 23 | 3 | Unresolved HM metavariables reach the kernel as rigid `KVar` (remaining 3 are polymorphic `let`/`define` bindings used at multiple types with no `typeArgs`) |
| 11 | 12 | Construct erased to `Unit` or missing a node type (keyword literals, destructuring parameters, immediately applied lambdas) |
| 6 | 6 | Descriptor-defined `DSLForm`s have no kernel term (hits `thesis-gate` fixtures) |
| 5 | 5 | Signature type variables (`tN`) mismatch rigid lambda skolems (`#a`), hitting every explicitly polymorphic signature including polymorphic GADT functions |
| 2 | 2 | `Int` literal accepted where `Float` expected; `if` with one pure and one `Effect` branch |
| 1 | 2 | Variadic `str` lowered to a fixed single-parameter signature |
| 1 | 1 | `Some` / `None` not registered as kernel constructors (`kernel/unknown-ctor`) |

### 3. All 72 observed `externals` were synthesized by the elaborator

Across the 95 elaborated modules, **72 `externals` entries** appeared. Every single one was synthesized by `elaborateToKernelModule` from `nodeTypes`; none came from a builtin table:

| Class | As shipped | Zonked |
| --- | ---: | ---: |
| Builtin name matching an instance of real `builtinScheme` | 29 | 38 |
| `__vector` / `succeed` matching checker special-case rules | 12 | 12 |
| Builtin or intrinsic name whose recorded type is **not** an instance of its real scheme | 15 | 6 |
| **Not a builtin at all** | **16** | **16** |

The 16 non-builtins were leaked local pattern binders the elaborator failed to add to `localScope` (`name`, `x`, `xs`, `text`, `radius`), typeclass methods (`fmap`, `eq`, `show`, `compare`), and runtime builtins lacking an HM scheme (`merge`, `select-keys`). Six of the 46 as-shipped passes (and 14 of 63 zonked passes) relied on a non-builtin external, meaning the kernel simply trusted the type the elaborator wrote down for an unresolved symbol.

### 4. Planted lies rejected vs. accepted

Ten core elaborator lies (L01–L10) and eleven additional structural lies (X11–X21) were constructed over passing bases (confirming that the normal HM checker rejects the equivalent ill-typed source).

**Core 10 planted lies (`checkKernelModule` caught 7 / 10):**

| # | Planted lie | `checkKernelModule` | Prototype strict externals guard |
| --- | --- | --- | --- |
| L01 | Wrong return type (`add1 : Int -> String`, body returns `Int`) | Reject (`kernel/type-mismatch`) | Reject |
| L02 | Undefined `ghost` typed `Int -> String` in `externals` | **ACCEPT** | Reject (`strict/unknown-external`) |
| L03 | Dropped declared error `NotFound` | Reject (`kernel/undeclared-error`) | Reject |
| L04 | Dropped service requirement `Repo.load` | Reject (`kernel/undeclared-requirement`) | Reject |
| L05 | Variant tag swapped (`Variant(Ok Int) -> Variant(Err Int)`, identity body) | **ACCEPT** | **ACCEPT** |
| L06 | Wrong record field type (`name : Int`, body builds `String`) | Reject (`kernel/type-mismatch`) | Reject |
| L07 | Wrong arity (`add1(1, 2)`) | Reject (`kernel/arity-mismatch`) | Reject |
| L08 | GADT arm with wrong refinement (`IntLit` arm returns `String`) | Reject (`kernel/type-mismatch`) | Reject |
| L09 | Escaped existential skolem returned from arm | Reject (`kernel/skolem-escape`) | Reject |
| L10 | Forged builtin (`externals["+"] : (Int, Int) -> String`) | **ACCEPT** | Reject (`strict/external-signature-mismatch`) |
| | **Total caught** | **7 / 10** | **9 / 10** |

**Additional holes uncovered (3 / 11 caught by `checkKernelModule`; 10 / 21 total across all lies):**

- **Empty `match` (X11 — ACCEPTED):** `two : String = match 1 {}` with zero arms passed at arbitrary `node.resultType` because `Match` checked neither minimum arm count nor exhaustiveness.
- **Unchecked `fail` payload without an error table (X12 — ACCEPTED):** omitting `module.errors` let `fail NotFound {id: "str"}` pass without validating the error name or payload.
- **Instance / class / layer bodies never reaching the kernel (X21 — ACCEPTED):** `DefLayer`, `DefClass`, and `Instance` emitted no kernel declarations, so mutating an `instance` method body to return `String` produced a byte-identical kernel module.
- **Silent `Unit` and wildcard fallbacks (X20 — ACCEPTED):** unsupported `CoreExpr` nodes (`default: return { _tag: "Unit" }`), non-numeric literals, and missing node types silently became `Unit`; non-constructor patterns silently became wildcards; `TERowOp` silently became `KRecord([])`.
- **Elaborator-side external forging (X14, X15, X16 — ACCEPTED by kernel, caught by strict externals guard):** renaming a callee to `ghost`, forging `(+ x 1)` to `String`, or laundering `Repo.load` into a pure external `load-pure` succeeded because `elaborateToKernelModule` synthesized `externals` directly from call-site node types.
- **Variant tag renaming with identical payloads (X19 — ACCEPTED):** renaming `A, B -> X, Y` passed because `hmTypeToKernelType` and `typeExprToKernelType` erased variant tags to `KApp("Variant", payloads sorted by tag)` and dropped the open/closed tail (X18 with swapped differing payloads was caught only accidentally by positional comparison).

## Design

### 1. Closed external signature table owned by the kernel

Remove unconstrained `module.externals` trust from `checkKernelModule`:

- The kernel owns a fixed, closed table of primitive builtin signatures (`CORE_KERNEL_BUILTINS`), expressed as explicit `KForall` polymorphic kernel types (derived from `builtinScheme` plus explicit entries for special checker forms such as `__vector`, `succeed`, `merge`, `select-keys`, and any declared host boundary signatures explicitly supplied via a typed `OpaqueBoundaryRef` manifest at the host boundary).
- Polymorphic builtin applications carry explicit `typeArgs` checked by the kernel against the builtin's `KForall` signature.
- `elaborateToKernelModule` never synthesizes `externals` for unresolved variables or call sites. Any name not bound in local scope, module declarations, constructors, service operations, or the kernel's closed builtin table fails with `kernel/unbound-var` (or `kernel/unknown-external` / `kernel/external-signature-mismatch` if a module supplies an external declaration outside the allowed table).

### 2. Labelled variant types in the kernel

Add a first-class labelled variant type to `packages/core/src/kernel/types.ts`:

```ts
export interface KVariantCase {
  readonly tag: string;
  readonly payload: KernelType;
}

export interface KVariant {
  readonly _tag: "KVariant";
  readonly cases: readonly KVariantCase[]; // sorted by tag
  readonly tail?: KernelType;              // open row variable or undefined (closed)
}
```

- Both `hmTypeToKernelType` (`TVariant`) and `typeExprToKernelType` (`TEVariant`) emit `KVariant` preserving tag names, payload types, and open/closed tail identity.
- `kernelTypesEqual` compares tag names, payload types, and openness — catching L05 and X19 directly.
- Variant injection (`KVariantIntro`) and variant matching (`KMatch` arms) check tag presence and payload types against `KVariant`.

### 3. Fail closed on unsupported constructs and structural holes

Replace every fail-open fallback with an explicit diagnostic (registered in [RFC 0017](./0017-diagnostic-catalog.md)):

- **`kernel/unsupported-construct`:** Emit at the author span for every `CoreExpr`, literal kind, pattern kind, type expression (`TERowOp`), or top-level declaration (`DefLayer`, `DefClass`, `Instance`, `DSLForm`) that the kernel does not yet model. Remove all three silent `Unit` fallbacks and the pattern-to-wildcard fallback.
- **Non-empty, exhaustive `Match`:** Reject zero-arm `Match` (`kernel/empty-match` or `kernel/non-exhaustive-match`) and check constructor/variant coverage on closed types (closing X11).
- **Declared errors on `Fail` and `Catch`:** Emit `kernel/unknown-error` whenever `Fail` or `Catch` references an error name absent from `module.errors`, and always check `Fail` payloads against the declared error schema (closing X12).

### 4. Decouple `kernel/` from the inference engine

- Move `elaborateToKernelModule` and all HM-to-kernel translation helpers out of `packages/core/src/kernel/` into `packages/core/src/type/` (for example, `packages/core/src/type/elaborate-kernel.ts`).
- Enforce (via TypeScript project boundaries / CI import check) that `packages/core/src/kernel/` has **zero imports** from `../type/`, `../expander/`, `../surface/`, or `../mechanics/`.
- Follow the LCF pattern: mint an opaque `CheckedKernelModule` capability only from `checkKernelModule` on zero diagnostics, so no elaborator or hook can construct one directly.
- Test inference independence with a fixed serialized module. Submit it directly
  and through the normal elaborator path, then compare kernel verdicts. Repeat
  with a forged dictionary argument once dictionary terms exist. Both paths
  must reject it even if an [RFC 0040](./0040-one-checked-core-many-analyses.md)
  analyzer reports success. Analyzer reports stay outside the kernel inputs.

### 5. Coverage, pipeline wiring, independent checker, and trust ledger (Stages 2–4)

- **Zonked elaboration & coverage (Stage 2):** Expose one internal/public helper returning `{ core, nodeTypes, subst }` with `subst` already applied (zonked) — eliminating the single largest source of valid-program rejections (23 -> 3 files). Add destructuring and `match`-pattern binders to `localScope`, emit explicit `typeArgs` at uses of generalized bindings, align declaration rigid variables with lambda skolems, register `Some`/`None`, and model `Handle` and keyword literals.
- **Check-path integration (opt-in `--kernel`, then Stage 3 default-on):** Opt-in experimental `forma check <entry> --kernel` runs `checkKernelModule` over each checked single-file or multi-module unit (including literate `.md` sources) after the normal checker succeeds, reusing the captured lowered `CoreExpr[]` and already-zonked `NodeTypeMap` from the same inference pass (loaded lazily via dynamic `import()` so default `forma check` and the browser host bundle do not load the kernel or elaborator). Diagnostics are reported at author source spans with their exact `kernel/*` codes and partitioned by a single exhaustive table (`KERNEL_DIAGNOSTIC_PARTITION` in `packages/host/src/cli/kernel-check.ts`):
  - **Coverage gap (`warning`, exit 0):** `kernel/unsupported-construct` only — constructs explicitly marked outside the kernel's modeled IR (`KUnsupported`, `Unsupported`, `PUnsupported`, `KUnsupportedDecl`, plus adapter-stripped effect-library forms).
  - **Disagreement (`error`, exit 1):** all other 15 `KernelDiagnosticCode` values (`kernel/type-mismatch`, `kernel/undeclared-error`, `kernel/undeclared-requirement`, `kernel/skolem-escape`, `kernel/unbound-var`, `kernel/unknown-ctor`, `kernel/unknown-service-op`, `kernel/unknown-external`, `kernel/external-signature-mismatch`, `kernel/unknown-error`, `kernel/empty-match`, `kernel/arity-mismatch`, `kernel/missing-field`, `kernel/rejected-elaboration`, `kernel/invalid-equation`). Neither kind is hidden: even when a module contains an unsupported construct warning, any disagreement diagnostic in the same module stays an error so a lying elaborator cannot smuggle an ill-typed term past `--kernel` by adding one unsupported construct.
  Enabling `checkKernelModule` by default in `forma check` remains gated on Stage 3 coverage.
- **Typeclass dictionary passing (Stage 2, zero new kernel constructs):** HM typeclass resolution (`packages/core/src/type/typeclass.ts`, `scheme-ops.ts`, `infer-typedef.ts`, `infer-program.ts`) records an untrusted `EvidenceMap` keyed by `CoreExpr.id` alongside `nodeTypes` (`sites`, `bindings`, and `instanceSupers`). `packages/core/src/type/elaborate-kernel.ts` lowers classes, instances, and constrained `Def`/`Let` bindings into ordinary kernel records, functions, applications, and projections unified with `$Numeric` dictionary passing:
  - A `typeclass` defines a closed `KRecord` schema containing a nominal `$class_<ClassName>: Unit` marker (so distinct classes with identical method names and signatures are never interchangeable), one `$super_<Super>` field per direct `:extends` superclass, and one field per declared method.
  - Each `(instance ...)` elaborates to a top-level `KValueDecl` dictionary record (or a `Lam` from context dictionaries when the instance has a context, quantified over its head type variables). Ground higher-kinded instances such as `(instance (Functor List) ...)` specialize the class method template against the concrete constructor `List`, requiring zero new kernel constructs; abstract higher-kinded constrained polymorphic functions (`TApp(TVar, ...)`) remain fail-closed (`kernel/unsupported-construct`).
  - Constrained `Def`/`Let` bindings accept explicit dictionary parameters (unified with `$Numeric` dictionaries), and every method reference or constrained call projects from or passes the dictionary term built from the recorded evidence tree.
  - **What the kernel does and does not guarantee about type classes:** The kernel verifies that the elaborated program is well typed given the dictionaries it was handed — rejecting wrong method types, missing methods, wrong instance types, cross-class dictionary confusion, dropped dictionary parameters, wrong superclass dictionaries, and omitted context dictionaries using ordinary record/function/application rules, with zero access to the global instance registry. Because Forma still uses a global mutable `instanceRegistry`, the kernel **cannot** establish global coherence (uniqueness of instances, absence of overlapping/orphan instances, or that HM selected the author's intended instance); lexically scoped instances remain a separate future design ([RFC 0036](./0036-direction-one-checked-core.md)).
  - **Instance coherence within a compilation unit:** `inferInstance` now calls `checkCoherence` before registration. HM rejects a second visible instance of the same class whose head unifies with the first (`typecheck/overlapping-instance`), including prelude instances and regardless of context. A later REPL cell may replace the same head from an earlier cell. The kernel checks the resulting dictionaries without establishing coherence itself. File modules can declare private instances, but each module starts with the core registries; instances are not exported or imported, and the module graph disallows type class imports and exports. Cross-module coherence and orphan rules remain open if instance imports are added.
- **Independent second checker (Stage 4):** Freeze deterministic JSON serialization for `KernelModule` and build a standalone second checker (<700 LOC in Rust or OCaml, sharing zero code with TypeScript) run in CI over the corpus plus mutated modules — following Lean 4's external `nanoda` / Lean4Lean practice and Metamath Zero's multiple-verifier discipline.
- **Graded trust ledger (Stage 4):** Promote [RFC 0032](./0032-dual-interpretation.md)'s graded evidence ledger into [RFC 0029](./0029-content-addressed-codebase-store.md)'s `EvidenceTrustAccount` and CLI reports, recording per definition and law the exact evidence grade (e.g., `hm-only`, `kernel-checked`, `dual-kernel-checked`, `holds-in-model`, `z3-unsat`, `lean-checked`, `replayed-counterexample`) plus any unverified hooks, external oracles, or axioms.

## Staged rollout and acceptance criteria

| Stage | Scope | Pass / fail acceptance criteria |
| --- | --- | --- |
| **Stage 1 (implemented)** | Replace trusted `module.externals` with a kernel-owned fixed builtin table and remove auto-synthesis; add labelled `KVariant` retaining tag names and open/closed tails; fail closed with `kernel/unsupported-construct` on unmodeled expressions/literals/patterns/declarations; reject empty `Match` and undeclared `Fail`/`Catch` errors; move elaboration out of `packages/core/src/kernel/` so `kernel/` has zero imports from `type/`. | **Pass:** All 10 core planted lies (L01–L10) and structural lies (X11, X12, X14–X16, X19–X21) are rejected by `checkKernelModule` with specific diagnostics; `packages/core/src/kernel/` has 0 imports from `../type/`; all remaining valid-corpus rejections are recorded by gap category in `conformance/kernel-coverage/`. **Fail:** Any planted lie passes `checkKernelModule`, any `Unit` fallback remains on unsupported constructs, or `kernel/` imports `type/`. |
| **Stage 2 (implemented, including typeclass dictionaries and opt-in `forma check --kernel`, 2026-12-29)** | Automatically zonk `nodeTypes` and `evidence` and expose `core` + zonked `nodeTypes` + `evidence` from `Type.inferSource` / `inferSourceAll` / `checkLoweredProgram` / `checkEffectProgram`; add checked `Keyword` literals (`KKeyword`, `KLiteral("keyword", ...)`, `Keyword`); close elaboration gaps (pattern/destructuring desugaring, let-polymorphism, polymorphic builtin `typeArgs`, signature skolem alignment, unified `$Numeric` + typeclass dictionary passing with superclasses, conditional contexts, and ground HKT specialization, closed-record `merge`/`select-keys`, builtin `Option`/`Result` ADTs, literal unions, variadic lambdas, `DefLayer`, pure-to-Effect `If` lifting, and declarative-slot `DSLForm`s); wire opt-in experimental `forma check --kernel` over single-file and multi-module graphs (`Modules.checkModuleGraph`, `analyzeLsp`, `checkEffectForms`) with coverage-gap warnings vs. disagreement errors. | **Pass:** >=90% of in-scope pure and Effect conformance fixtures elaborate and pass `checkKernelModule` with 0 auto-synthesized externals; 100% of planted lies rejected; median checking overhead <=15%. **Fail:** Kernel requires running HM unification to accept valid fixtures or overhead exceeds 15%. |
| **Stage 3 (Default-on kernel gate & DSL forms; opt-in `--kernel` CLI wiring landed)** | Model remaining hook-typed `DSLForm`s, `:type`/`:scope` hook outputs, and `FormDecl` in `KernelModule`; turn `checkKernelModule` on by default in `forma check` and [RFC 0029](./0029-content-addressed-codebase-store.md) `EvidenceCache`. | **Pass:** >=98% of conformance fixtures pass kernel checking; lying `:type` and `:scope` hook regression fixtures fail with `kernel/rejected-elaboration` at author spans; `EvidenceCache` pins kernel digest in `toolchainDigest`. **Fail:** Any lying prelude hook produces an accepted artifact. |
| **Stage 4 (Independent second checker & trust ledger)** | Freeze `KernelModule` JSON format; add independent second checker (<=700 LOC in Rust or OCaml) to CI; integrate global multi-grade trust ledger across store and verification reports. | **Pass:** Second checker is <=700 LOC, checks the full conformance corpus plus >=100 mutated modules in <100 ms with 100% accept/reject agreement with TS `checkKernelModule`; no verification output collapses distinct evidence grades into a single boolean. **Fail:** Second checker requires >200 LOC of ad-hoc Forma heuristics (indicating an under-specified `KernelModule`). |

## Known gaps and expected failures

Making the kernel fail closed in Stage 1 intentionally reduces acceptance on unmodeled constructs until Stage 2–3 elaboration support lands. Every valid corpus fixture that the fail-closed kernel currently rejects is recorded in `conformance/kernel-coverage/` — organized by gap category together with a per-folder summary.

- **Measured after Stage 1 (2026-12-28):** All 21 planted lies rejected (10 of 21 before); **47 / 95 (49.5%)** cleanly checking fixtures accepted with the final substitution applied (38 without it), down from 63 (46) before, because 7 fixtures were previously accepted only through untrusted externals or skipped declarations; none of the accepted fixtures uses an external outside the kernel's builtin table. 48 rejections remained.
- **Measured after Stage 2 elaboration (2026-12-28):** All **43 / 43** planted lies rejected (the original 21 unchanged plus 22 new lies covering every added construct and elaboration path); **75 / 95 (78.9%)** cleanly checking fixtures accepted with automatic zonking (`checkLoweredProgram` / `Type.inferSource` / `inferSourceAll` / `checkEffectProgram` apply the final substitution automatically and expose `core`, with zero auto-synthesized externals outside `KERNEL_BUILTINS`), closing 10 of 14 gap categories completely (`conformance/row-operations` 17/17, `examples/targets` 1/1, `conformance/operational-effects` 1/1, `conformance/fixtures` 48/62, `conformance/thesis-gate` 5/10, `docs/snippets/home` 3/4).
- **Measured after keyword literals + opt-in `forma check --kernel` wiring (2026-12-29):**
  - **Acceptance & lies:** All **46 / 46** planted lies rejected (X20 updated with maintainer approval from `kernel/unsupported-construct` to `kernel/type-mismatch` on forged keyword types; X34a–c added for keyword-as-`String`, keyword-keyed record `get` staying on `Field` rather than bypassing field checking, and singleton/union keyword mismatches). **79 / 95 (83.2%)** cleanly checking fixtures accepted across 183 corpus files (`conformance/fixtures` 52/62, `conformance/row-operations` 17/17, `conformance/thesis-gate` 5/10, `docs/snippets/home` 3/4, `conformance/operational-effects` 1/1, `examples/targets` 1/1), closing `unsupported-literal` (4/4) so **11 of 14** gap categories are now closed and **16 rejections** remain across 3 categories (`typeclass-and-instance`: 10, hook-typed `dsl-form`: 5, `form-declaration`: 1).
  - **CLI `--kernel` corpus parity & disagreements:** Running the `--kernel` verification pipeline over all 95 valid fixtures (`packages/host/test/kernel-cli.test.ts`, exercising both `verifyCapturedKernelUnits` over all 95 fixtures and `checkFileWithKernel` over all 64 file-module-resolvable fixtures) matches `conformance/kernel-coverage/known-rejections.json` with **zero CLI-vs-library drift**: 79 agree (`ok: true`), 7 emit only `kernel/unsupported-construct` warnings (`ok: true`, exit 0: `typeclass-hkt-signature-success`, 5 hook-typed `thesis-gate` fixtures, `docs/snippets/home/library.lisp`), and **9** `typeclass-*` fixtures that call a typeclass method (`typeclass-method-success`, `typeclass-multiple-methods-success`, `typeclass-superclass-success`, `typeclass-polymorphic-no-instance-success`, `typeclass-instance-success`, `typeclass-multiple-instances-success`, `typeclass-hkt-instance-success`, `typeclass-hkt-instance-direct-builtin-success`, `typeclass-hkt-instance-string-success`) report `kernel/unsupported-construct` warnings **plus** `kernel/unbound-var` and `kernel/type-mismatch` errors (exit 1). Ground constraints with no matching instance are now rejected by the HM checker (`typecheck/missing-instance`, turning `typeclass-deferred-no-instance-success` into negative `typeclass-no-instance-error`), so **0** HM soundness deferrals remain and all 9 method-call rejections are unbound-method cascades from unmodeled `DefClass`/`Instance` declarations (pinned by Stage 1 lie X21). **Zero** unexpected disagreements occur anywhere in the 95-fixture corpus.
  - **Measured overhead (2026-12-29, Node.js 24, macOS, alternating baseline vs. `--kernel` runs over the conformance corpus):**
    - In-process CLI file path (`file(abi, "typecheck")` vs. `checkFileWithKernel(abi)`, 64 CLI-passing fixtures, median of 7 runs after 1 warmup): **150.8 ms -> 154.1 ms (+3.3 ms, +2.19%)**.
    - In-process Engine path (`Engine.typecheck` vs. `Engine.typecheck` + `verifyCapturedKernelUnits`, all 95 fixtures, median of 7 runs after 1 warmup): **60.6 ms -> 62.4 ms (+1.7 ms, +2.85%)**.
    - Cold-subprocess CLI (`node packages/forma/dist/cli.mjs check` vs. `check --kernel`, 64 CLI-passing fixtures, median of 5 runs): **13,323.5 ms -> 14,945.2 ms (+1,621.8 ms, +12.17%)**, dominated by ~25 ms/process to dynamically `import()` the lazy `kernel-check` chunk per cold Node invocation (~0.05 ms/file actual checking). All three are within the <=15% target.
  - **Default browser host bundle (`scripts/check-distribution.mjs`):** `577,353 -> 578,023` gzip bytes (+670 bytes / +0.12%, well within the 1% budget); `kernel-check.ts` and `@forma-language/core/kernel` are dynamically imported only when `--kernel` is passed and do not appear in the default browser host bundle.
- **Measured after typeclass dictionary passing (2026-12-29):**
  - **Acceptance & lies:** All **54 / 54** planted lies rejected (X21 updated with maintainer approval from `kernel/unsupported-construct` + `kernel/unbound-var` to `kernel/type-mismatch` on a mutated instance method body; X35a–h added covering wrong method type, missing method, wrong instance dictionary of the same class, different class with same-named method, dropped dictionary parameter, wrong superclass dictionary, omitted conditional-instance context dictionary, forged `Functor List` method, and fail-closed abstract higher-kinded constrained functions). **89 / 95 (93.7%)** cleanly checking fixtures accepted across 183 corpus files (`conformance/fixtures` **62/62 = 100%**, `conformance/row-operations` 17/17, `conformance/thesis-gate` 5/10, `docs/snippets/home` 3/4, `conformance/operational-effects` 1/1, `examples/targets` 1/1), closing `typeclass-and-instance` (10/10) with **zero new kernel constructs** so **12 of 14** gap categories are closed and only **6 rejections** remain across 2 categories (hook-typed `dsl-form`: 5, `form-declaration`: 1).
  - **CLI `--kernel` corpus parity & disagreements:** Across all 95 valid corpus fixtures (`packages/host/test/kernel-cli.test.ts`), **89** agree (`ok: true`, exit 0), **6** emit only `kernel/unsupported-construct` coverage-gap warnings (`ok: true`, exit 0), and **0** disagree (**0** CLI-vs-library drift across all 64 file-module-resolvable fixtures).
  - **Measured overhead (2026-12-29, Node.js 24, macOS, alternating baseline vs. `--kernel` runs over the conformance corpus):**
    - In-process CLI file path (`file(abi, "typecheck")` vs. `checkFileWithKernel(abi)`, 64 CLI-passing fixtures, median of 7 runs after 1 warmup): **156.0 ms -> 160.0 ms (+3.9 ms, +2.50%)**.
    - In-process Engine path (`Engine.typecheck` vs. `Engine.typecheck` + `verifyCapturedKernelUnits`, all 95 fixtures, median of 7 runs after 1 warmup): **64.6 ms -> 70.7 ms (+6.1 ms, +9.38%)**.
    - Cold-subprocess CLI (`node packages/forma/dist/cli.mjs check` vs. `check --kernel`, 64 CLI-passing fixtures, median of 5 runs): **13,173.2 ms -> 13,545.9 ms (+372.7 ms, +2.83%)**. All three are well within the <=15% Stage 2 pass criterion.
  - **Default browser host bundle (`scripts/check-distribution.mjs`):** `579,332 -> 581,330` gzip bytes (+1,998 bytes / +0.34% from additive HM evidence recording in `type/`; the kernel and elaborator remain excluded from the default browser host bundle).

After adding the instance coherence fixtures, the kernel accepts **91 / 97 (93.8%)** valid files across 189 corpus files (`conformance/fixtures` **64/64**). The disjoint instances and the test prelude both pass. The six coverage gaps are unchanged, with zero `--kernel` disagreements.

The kernel-coverage test enforces a **two-directional check**:

- **No silent regressions:** Any valid fixture *not* listed as a known gap must elaborate and pass `checkKernelModule` with zero diagnostics; a new rejection fails CI immediately.
- **No stale gap entries:** Any fixture listed as a known gap *must* currently fail with its recorded gap category; when a Stage 2 or Stage 3 fix makes a fixture pass, CI fails until that fixture is removed from the known-gaps list and the per-folder summary is updated.

## Non-goals

- This RFC does not add dependent type universes, general type-level computation, or SMT queries to the kernel.
- Kernel acceptance proves a core term satisfies the kernel's typing and effect rules; it does not prove that the VM, Effect TypeScript emitter, or host runtime implement those rules correctly (addressed by [RFC 0037](./0037-target-manifests-and-conformance.md) and [RFC 0032](./0032-dual-interpretation.md)).
- This RFC does not require a machine-verified proof of the kernel implementation itself (in the style of CakeML/Candle or Coq Coq Correct!) during Stages 1–4.

## Alternatives considered

- **Keep HM inference as the sole trusted checker:** Simpler, but puts every macro, form hook (`:type`, `:scope`), and future dialect elaborator inside the trusted computing base.
- **Trusted macro-defined typing rules (Turnstile / Turnstile+):** *Type Systems as Macros* (POPL 2017) and *Dependent Type Systems as Macros* (POPL 2020) show how expressive rule macros are, but also show that trusting library rules lets a buggy library prove `(= false true)` via `assign`.
- **Single checker sharing frontend logic (Lean's `comparator` vs. `nanoda` / Lean4Lean / Metamath Zero):** Lean 4's v4.32.2 and v4.33.0 release notes documented soundness bugs in nested inductives and level normalization that bypassed `comparator` as well as the C++ kernel, while the independent Rust checker `nanoda` rejected them. Lean4Lean (Carneiro, 2024) showed independent re-checking of all of Mathlib adds only 20–50% overhead, and Metamath Zero (`mm0-c`, <3,000 LOC C, ~17 independent verifiers) demonstrates that a tiny specification-driven checker is practical insurance.
- **Post-hoc external allow-table wrapper only (prototype `strictCheck`):** Caught L02, L10, and X14–X16 without touching `core-check.ts`, but could not catch erased variant tags (L05, X19), empty `match` (X11), unchecked `fail` payloads (X12), silent `Unit` fallbacks (X20), or skipped `instance` bodies (X21). Fixing the kernel itself is cleaner and strictly stronger.

## Open questions

1. **Kernel representation for pure-IR `DSLForm`s:** Forms like `(entity ...)` in `preludes/ontology.lisp` elaborate to canonical IR records rather than runtime functions. Should they lower to ordinary kernel record declarations (`KDef` of `:ir` type) or a dedicated `KArtifactDecl` node?
2. **Host-supplied capabilities in the closed builtin table:** `createLanguage` hosts register typed capabilities at runtime. Should those enter `checkKernelModule` as an explicit, caller-signed `hostCapabilities` table separate from `CORE_KERNEL_BUILTINS` and recorded in the trust ledger?
3. **Second-checker implementation language and cadence:** Should Stage 4's independent checker be written in Rust (`nanoda`-style) or OCaml, and should it run on every PR or on a release/nightly CI job?
4. **Effect-pipeline bridge:** `checkEffectProgram` currently zonks its own node types for mechanics lowering without building a `KernelModule`. Should Stage 2 unify `inferSource` and `checkEffectProgram` onto one zonked elaboration bridge feeding both `checkKernelModule` and [RFC 0037](./0037-target-manifests-and-conformance.md)'s core IR?
