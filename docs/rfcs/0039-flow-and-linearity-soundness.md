# RFC 0039: Information-flow and linearity soundness

| | |
| --- | --- |
| Status | Stages 1–2 implemented (2026-12-28, 2026-12-29); Stages 3–4 proposed |
| Created | 2026-12-28 |
| Related | [RFC 0003](./0003-direct-style-effects.md), [RFC 0012](./0012-checked-evaluation.md), [RFC 0016](./0016-host-call-journals.md), [RFC 0017](./0017-diagnostic-catalog.md), [RFC 0036](./0036-direction-one-checked-core.md), [RFC 0038](./0038-fail-closed-kernel.md) |
| Scope | CLI/host/Effect reachability, failure-channel tracking, higher-order and annotated boundary propagation, explicit `Dynamic` replacing silent `Unknown`, polymorphic/top-level/pattern linearity, `forma-journal/v1` redaction, and the adversarial acceptance suite |
| Direction | Close the measured reachability and soundness holes in the experimental PII information-flow and linear/affine capability passes before presenting them as security guarantees, using the 34-case adversarial suite as the acceptance gate |

## Summary

Forma includes two experimental static security passes in `packages/core/src/type/`: a PII information-flow lattice pass (`info-flow.ts`, using `lattice`, `Classified`, and `declassify`) and a linear/affine resource pass (`linearity.ts`, using `(type :linear ...)` and `(type :affine ...)`).

An adversarial audit run on 2026-12-28 found two severe problems:

1. **Neither feature is reachable from `forma check` as documented.** The CLI's module resolver rejects both `Classified` and `(type :linear ...)` with `module/private-name` before either pass runs. On the host path, programs declaring a `service` fail with `flow/unknown-level` even on valid baselines, combining `:linear` with `service` fails pattern constructor resolution, and `forma build --target effect-ts` crashes on `lattice`.
2. **Where the passes do run (the library `inferSource` path), they accept 25 of 34 adversarial programs (74%).** Twenty-four are classified as leaks (13 demonstrated by execution via `checkedRun`, 11 argued statically because Effect programs with `service`/`lattice` cannot run there; 4 of the 24 depend on whether unlabelled sinks are treated as public), 1 is unclear, 9 are sound, and 2 safe control programs are rejected over-strictly.

**Status update (2026-12-28):** Stage 1 (CLI, module-resolver, host `service`, and Effect TypeScript reachability) has landed: `forma check`, `Modules.resolveModuleGraph`/`checkModuleGraph`, host `Engine.typecheck`, and `forma build --target effect-ts` now accept the documented `lattice`, `Classified`, and `(type :linear|:affine ...)` syntax and enforce all 6 baseline programs identically to `Type.inferSource`, with all 42 fixtures in `conformance/flow-soundness/` matching between the module path and library path.

**Status update (2026-12-29):** Stage 2 (Core soundness — Groups A–E, plus the two over-strict safe twins) has landed across `packages/core/src/type/info-flow.ts`, `packages/core/src/type/linearity.ts`, and `packages/core/src/diagnostic/catalog-data.ts` (adding `linear/unknown-coercion` and fail-closed `flow/analysis-limit`) without touching `unify.ts` or `kernel/`. All **20 unambiguous leaks** (`F01`–`F03`, `F05`–`F06`, `F12`–`F14`, `F17`–`F18`, `L01`–`L03`, `L05`–`L06`, `L08`–`L11`, `L13`) are now rejected with located `flow/*` or `linear/*` diagnostics, both previously over-strict safe twins (`f15-twin-safe`, `l07-twin-safe`) are now accepted, and 54 new fixtures (16 reject + 16 near-miss/deep-chain/recursion accept + 22 additional ordinary valid programs covering all 9 rules) pin the new rules across all three check paths (`inferSource`, `Modules.checkModuleGraph`, `Engine.typecheck`). Current suite counts: **91 sound**, **4 `known-leak`** (`F07`–`F10`, all blocked on the undecided unlabelled-sink policy), **0 `known-over-strict`**, and **1 `unclear`** (`L04`) across 96 fixtures (29 / 34 original adversarial cases sound; 5 / 34 accepted). Both passes remain **experimental** and **must not** be relied upon as a security boundary until Stages 3–4 close unlabelled sinks, explicit `Dynamic`, automatic `forma-journal/v1` redaction, and fail-closed kernel checking.

### Relationship to independent analyses

[RFC 0040](./0040-one-checked-core-many-analyses.md) allows projects to require
extra findings about a checked program. It leaves the soundness gates below
in force. A successful advisory check cannot authorize duplication of a linear
value or disable journal redaction. Keep F08 as a runtime regression case
even if a separate analyzer can flag the source.

## Motivation and measured evidence

All results below were measured on 2026-12-28 against the built `@forma-language/core` and `@forma-language/host` packages across 6 baseline programs (`b1`–`b6`), 34 adversarial programs (`F01`–`F20` for information flow, `L01`–`L14` for linearity), and 20 control twins (confirming that removing the indirection causes the expected `flow/` or `linear/` diagnostic).

### 1. Wiring and reachability failures

Both passes are invoked from `runLinearityAndInfoFlowChecks` at the end of `inferProgram` (`packages/core/src/type/infer-program.ts`), yet reachability depends sharply on the entry point:

| Entry point | Information flow | Linearity | Observed failure |
| --- | --- | --- | --- |
| Library `Type.inferSource` | Works on baselines (6/6) | Works on baselines (6/6) | Only entry point where existing unit tests run |
| Host `typecheck` / `checkedRun` (pure) | Works | Works | Pure programs only |
| Host `typecheck` / `checkedRun` (with `service`) | **Broken** | **Broken** for `Tagged` + `service` | `lattice` is stripped before flow runs (`flow/unknown-level` even on valid `b2-declassify-ok`); `:linear` + `service` rejects `TxHandle.Tx` with `typecheck/pattern-constructor` |
| CLI `forma check` / `forma run` / `forma file typecheck` | **Unreachable** | **Unreachable** | `packages/core/src/modules/graph.ts` rejects `Classified` (`module/private-name`) and parses `(type :linear Token ...)` as declaring `:linear` rather than `Token` |
| `forma build --target effect-ts` / `generateEffectProgram` | **Crashes** | Not measured | Crashes on `lattice`: `mechanics/ontology-operation: Cannot read properties of undefined (reading '_tag')` |

Linearity could only be reached from the CLI via a double-declaration workaround (declaring the type a second time without `:linear`); with that workaround, 4 linearity leaks (`L01`, `L03`, `L08`, `L13`) passed `forma check` (`0 errors, 0 warnings`) and ran end to end through `forma run`. No CLI workaround exists for info-flow because the module resolver mangles user-declared type names so they no longer match the literal `Classified` head `info-flow.ts` inspects.

### 2. Adversarial audit counts (34 programs on `inferSource`)

| Classification | Count | Cases |
| --- | ---: | --- |
| **LEAK** (unambiguous — reaches a labelled Public sink or duplicates/drops a linear resource) | **20** | F01, F02, F03, F05, F06, F12, F13, F14, F17, F18; L01, L02, L03, L05, L06, L08, L09, L10, L11, L13 |
| **LEAK\*** (unlabelled sink — depends on whether unlabelled sinks are public) | **4** | F07, F08, F09, F10 |
| **SOUND** (rejected with expected `flow/` or `linear/` code) | **9** | F04, F11, F15, F16, F19, F20; L07, L12, L14 |
| **UNCLEAR** (unrecoverable pure runtime error aborts whole evaluation) | **1** | L04 (`quot` by zero before consuming linear token) |
| **Total adversarial cases** | **34** | **25 accepted (74%)**: 14 / 20 info-flow, 11 / 14 linearity |
| **OVER-STRICT** (safe control twins rejected) | **2** | Vector destructuring (`(let [[a b] [ssn "public"]] (publish b))`); reading two distinct linear fields of one record |

Of the 24 leaks, **13 were demonstrated by executing the accepted program** via `checkedRun` (printing raw SSNs `"123-45-6789"` / `"ssn-is-123-45-6789"`, recording raw SSNs in `forma-journal/v1`, or printing `14` / `0` / `1` from duplicated or dropped linear tokens). The remaining **11 leaks** (`F01`–`F03`, `F06`–`F07`, `F09`, `F17`–`F18`, `L05`–`L06`) use `service`/`Effect` and could not be executed due to the host and Effect-codegen failures above; each was verified statically against an accepted program, a rejected direct-call control twin, and the checker source.

### 3. Six root-cause failure groups

1. **Group A — Labels lost at annotated or higher-order boundaries (`F05`, `F06`, `F12`, `F13`, `F14`):**
   - Calling an annotated function returns only the join of its argument taints; an unlabelled return type skips checking the body's flow or implicit branch PC (`F05`: `guess : (-> Int String)` branches on `ssn` and publishes `"ssn-is-123-45-6789"`).
   - Unlabelled parameters bind to unlabelled flow and ignore caller taint (`F06`, `F12`: `(apply-to publish ssn)` prints `"123-45-6789"`).
   - Higher-order builtins like `map` are opaque (`F13`: `(first (map publish [ssn]))` prints `"123-45-6789"`).
   - Record sinks compare fields only when the actual value still carries a field map; after a builtin round trip (`F14`: `(show (first [{:label ssn}]))`), the flow is a scalar taint and the record sink skips comparison.
2. **Group B — Failure channel untracked in both passes (`F01`, `F02`, `F03`, `F09`; `L05`, `L06`):**
   - `info-flow.ts` keeps only the success type of `(Effect A [E] [R])`, does not collect `error` declarations, and has no cases for `fail`, `catch`, or `handle` — so PII in `(fail (Boom {:detail nurse.ssn}))` recovered via `catch` (`F01`) or `(result eff)` (`F02`), or a branch on PII that fails on one arm (`F03`), bypasses flow checks completely.
   - `linearity.ts` does not split consumption state on `fail` or fallible `do!` binds (`L05`: acquiring `tx`, failing in `work`, and catching upstream silently drops `tx`). `EffectCatch` joins only handler arms without the non-failing success path (`L06`: consuming `tx` only inside `catch` marks `tx` consumed everywhere).
3. **Group C — Linear values untracked at type variables, `Unknown`, and top level (`L01`, `L02`, `L03`, `L08`, `L09`, `L13`):**
   - `resourceOfType` returns `undefined` for type variables, so polymorphic `dup : (-> a (List a))`, `twice : (-> (-> a Int) a Int)`, `forget : (-> a Int)`, and `(count [tok])` freely duplicate (`14`) or drop (`0`, `1`) linear tokens with no check at instantiation (`L01`, `L02`, `L08`, `L09`).
   - `packages/core/src/type/unify.ts` silently unifies `Unknown` with any type (`if (a._tag === "TCon" && a.name === "Unknown") return;`), so `(: as-any (-> Token Unknown))` strips linearity and allows double consumption (`L13`, output `14`).
   - Top-level `(define tok (Tok 7))` bindings are walked but never registered in `rootEnv`, allowing unrestricted reuse (`L03`, output `14`).
4. **Group D — Pattern bindings (`L10`, `L11`):**
   - Destructuring `let` (`(let [[a b] [t1 t2]] (use-token a))`) registers resources only for plain symbol bindings, dropping `b` (`L10`).
   - A `match` variable pattern (`(match tok other 0)`) consumes `tok` without registering `other`, dropping the resource (`L11`).
5. **Group E — Mutable `Ref` cells and `layer` methods (`F17`, `F18`):**
   - `ref-make`/`ref-set`/`ref-get` are treated as opaque builtins, so `cell` keeps its initial creation taint (`F17`).
   - `layer` is not a recognized top-level form in `info-flow.ts`, so layer method parameters are never bound to the service method's classified signature (`F18`).
6. **Group F — Unlabelled sinks and `forma-journal/v1` (`F07`, `F08`, `F10`):**
   - `checkFlowAgainstExpected` skips any sink lacking an explicit level (treating unlabelled *sources* as bottom while effectively treating unlabelled *sinks* as top). As a result, passing PII to an unlabelled service method (`F07`), a host builtin (`F08`), an uncaught failure (`F09`), or the program's return value (`F10`) passes silently.
   - In `F08`, `checkedRun` records `{"name":"send-public","effect":"net/send","args":[{"kind":"string","value":"123-45-6789"}]}` verbatim in `forma-journal/v1` because `stripLatticeFormsForRuntime` erases classification before evaluation and journal redaction requires a manual host callback.

### Limits of the audit

- Eleven Effect leaks were verified statically (with control twins) rather than executed because of the host/Effect wiring failures above.
- Unified `handle` could not be tested on `inferSource` (rejected as a legacy form there), and `provide` with a linear handle in layer setup could not be tested because `:linear` fails next to `service`.
- `:affine` types, typestate `:returns`, and non-chain lattices were not attacked in this audit and should be treated as unaudited.

## Design

### 1. Make both features reachable from CLI, host, and Effect emitter

- **Module resolver (`packages/core/src/modules/graph.ts`):** Recognize `Classified` and `lattice` as core/built-in forms when active, and parse optional qualifiers (`:linear`, `:affine`) in `(type :linear Name ...)` so `Name` (not `:linear`) is registered in module exports and scope.
- **Host service path and Effect emitter:** Preserve `lattice` metadata through the service/mechanics checking route (fixing `flow/unknown-level` on `service` files), resolve `:linear` `Tagged` constructors consistently alongside `service` declarations, and erase `lattice`/`Classified` cleanly after checking in `Mechanics.generateEffectProgram` instead of crashing.

### 2. Track the failure channel in both passes

- **Information flow (LIO labeled-exception discipline):**
  - Collect `error` declarations and allow field-level classifications on error payloads.
  - Extend the flow representation of `(Effect A [E] [R])` to carry an error-channel flow (joining failing payload flows with the program counter `pc` at every `fail` site).
  - Add explicit `fail`, `catch`, `handle`, `result`, `map-error`, and `or-else-succeed` rules so handler binders receive `join(payloadFlow, failPc)` and handler bodies run under at least `failPc`, preventing a failing high-security branch from writing to a low-security sink (`F01`, `F02`, `F03`, `F09`).
- **Linearity (Austral linear-vs-exception discipline):**
  - Treat every `fail` and every `do!` / direct-style effect step whose error set `E` is non-empty as a potential abort edge: reject any live unconsumed `:linear` binding across a fallible step unless disposal is guaranteed by `scoped` / `acquire-release` / `ensuring` (or explicitly consumed along the failure handler path), closing `L05`.
  - For `catch` and `handle` error clauses, include the non-failing success path alongside the error arms in the branch-join check (`linear/branch-mismatch`), closing `L06`.

### 3. Propagate labels through annotated, higher-order, stateful, and layer boundaries

- **Annotated functions and summaries (`F05`, `F06`, `F12`):** For every function with a declared signature, check the body's result flow (including its `pc` and any classified bindings read in closure/global scope) against the declared return level, and check every call's arguments against the declared parameter levels.
- **Explicit unlabelled-sink policy (`F07`–`F10`):** Eliminate the source-bottom / sink-top asymmetry. Inside any module declaring a `lattice`, treat an unlabelled parameter, return, service sink, host builtin parameter, or top-level program output as bottom (`Public`) by default unless explicitly annotated as level-polymorphic or marked as a trusted sink. (This single rule resolves `F05`–`F10` and `F12` uniformly.)
- **Higher-order builtins, `Ref`, `layer`, and record sinks (`F13`, `F14`, `F17`, `F18`):**
  - Model `map`, `filter`, `reduce`, and `for-each` by checking the callback summary against element flows.
  - Give `(Ref T)` a flow level representing the join of all writes (or require an explicit invariant label on `Ref` creation, rejecting writes above it).
  - Recognize `layer` as a top-level form in `info-flow.ts` and bind each layer method's parameters and return to its `service` signature's labels.
  - When checking a record sink whose actual flow lacks a field map, compare the actual value's deep scalar taint against every labelled field of the expected record.

### 4. Replace silent `Unknown` unification with explicit `Dynamic`

- Immediately forbid `Unknown` from unifying with any `:linear`/`:affine` or `Classified` type (closing `L13`).
- Replace silent `Unknown` unification in `packages/core/src/type/unify.ts` with an explicit `Dynamic` type that does *not* unify silently with static types and requires checked narrowing (schema decode or runtime type guard) at host boundaries.

### 5. Track linear values at type variables, patterns, and top level

- **Polymorphic instantiation (`L01`, `L02`, `L08`, `L09`):** Require a qualifier/multiplicity discipline so unrestricted type variables (`a` in `dup`, `twice`, `forget`, `count`) cannot be instantiated with a `:linear` type. Either attach `0`/`1`/`ω` multiplicities to arrows/binders (Linear Haskell / Idris 2 Quantitative Type Theory) or require explicit `Unrestricted` (`Copy`/`Drop`) constraints on type variables that duplicate or discard their values, checked at every polymorphic call site including builtins.
- **Top-level bindings (`L03`):** Either forbid top-level `(define x ...)` bindings of `:linear` type (requiring linear capabilities to be scoped inside functions/effects) or register them in `rootEnv` as single-use bindings.
- **Pattern bindings (`L10`, `L11`):** Register every linear variable introduced by destructuring `let` patterns and `match` variable patterns in the linearity environment.
- **Precision improvements (lower priority):** Track per-element vector flows across vector destructuring and per-field linear consumption on records so the two safe control twins are accepted without weakening soundness.

### 6. Automatic journal redaction for classified values

Preserve static classification metadata across `checkedRun` into `packages/host/src/journal.ts` (`forma-journal/v1`):

- Each host-call argument position whose static type carries a classification above the journal's clearance threshold (default: bottom / `Public`) is automatically replaced in the recorded JSONL entry with a structured redaction record (carrying the label name and optional salted digest, never the raw plaintext value), closing `F08` at runtime even when the host does not supply a custom `redact` callback.

### 7. Migration into the fail-closed kernel (Stage 4)

Once the rules pass the adversarial suite, migrate linearity (`0`/`1`/`ω` binder/arrow multiplicities) and flow labels out of detached post-HM passes into explicit annotations checked by `packages/core/src/kernel/` ([RFC 0038](./0038-fail-closed-kernel.md)), and document explicitly that the information-flow guarantee is **termination-insensitive noninterference** (not timing or termination-channel resistance).

## Staged rollout and acceptance criteria

Stages 1–2 landed (2026-12-28, 2026-12-29); Stages 3–4 remain proposed.

### Stage 2 rules implemented (2026-12-29)

1. **Failure-channel flow and linearity (`F01`–`F03`, `L05`–`L06`):** Effectful failure paths carry per-error payload taint and failure-site `pc` (in `info-flow.ts`) and snapshots of live resource consumption state (in `linearity.ts`) across `fail`, `do!`/`<-`, `catch`, `handle`, `result`, `option`, `or-else-succeed`, `map-error`, and `ensuring`. Every `:linear` value must be consumed on both the normal path and every escaping or caught failure path, and recovery joins require agreement between success and handler paths.
2. **Polymorphic and builtin linearity (`L01`–`L02`, `L08`–`L09`):** Calling a polymorphic local or top-level function with a `:linear` or `:affine` type argument re-checks the callee body under that resource instantiation. Polymorphic builtins are permitted only when linearity-preserving (`__vector`, `Some`/`Ok`/`Err`, `map`, `reduce`, `for-each`, `reverse`, `concat`, `conj`), while dropping builtins (`count`, `first`, `rest`, `nth`, etc.) are rejected on `:linear` (allowed on `:affine`) and duplicating or opaque polymorphic functions (`filter`, `ref-*`, opaque polymorphic schemes) are rejected on both.
3. **Annotated and higher-order info-flow (`F05`–`F06`, `F12`–`F13`):** User-defined functions with type annotations retain their body closure alongside their signature so argument flows, callbacks, implicit `pc`, and error channels propagate through calls while still checking declared parameter/return classifications and contravariant function subtyping. Higher-order collection builtins (`map`, `for-each`, `filter`, `reduce`, `any?`, `every?`, `find`) check callbacks against element flows and collection `pc`.
4. **Pattern bindings and per-field record linearity (`L10`–`L11`, `l07-twin-safe`):** Destructuring patterns in `let` and `match` (symbols, vectors, maps, `:keys`, `:as`, and constructors) register every bound resource variable and reject wildcard drops, omitted linear fields, or `:as` aliasing of destructured resources. Record bindings containing resource fields track each field independently so distinct fields can be consumed separately without false double-use errors.
5. **Container and record-field flow precision (`F14`, `f15-twin-safe`):** Vectors, sets, tagged ADT constructors, and list operations (`first`, `nth`, `rest`, `reverse`, `concat`, `conj`, `map`) retain per-element, per-constructor (`ctorPayloads`), and merged `FlowType` (including record field maps) without tainting sibling elements or unreachable constructor arms via container-wide taint. Single-arm irrefutable destructuring and irrefutable tagged-constructor matches use only shallow `pc` taint (while refutable sub-patterns join payload deep taint into `armPc`), and checking a structured value against a record sink lacking a field map falls back to deep scalar taint.
6. **Mutable `Ref` cells (`F17`):** `Ref` cells created by `ref-make` are tracked by cell identity across `ref-get`, `ref-set`, and `ref-update`, joining every written value and write-site `pc` into the cell's flow state.
7. **`layer` / `__layer` methods (`F18`):** Service `layer` implementations check `:setup` effect bindings, layer-local helpers, and every service method body against the provided `service` signature (both outgoing sink calls and declared method return classifications).
8. **Top-level linear `define` bindings (`L03`):** Top-level non-function `define` bindings of `:linear` or `:affine` type are registered in the top-level consumption environment (depth 0), rejecting double consumption, closure capture, and unconsumed `:linear` bindings at program exit.
9. **Linear-to-`Unknown` coercion (`L13`):** Passing, returning, or ascribing a `:linear` or `:affine` value (or compound type containing one) where `Unknown` is expected is rejected in `linearity.ts` with `linear/unknown-coercion` (without modifying `unify.ts`; full replacement of `Unknown` with explicit `Dynamic` remains in Stage 3).

| Stage | Scope | Status | Pass / fail acceptance criteria |
| --- | --- | --- | --- |
| **Stage 1 (CLI, host, and Effect reachability)** | Fix `modules/graph.ts` (and `modules/compile-time.ts`/`check.ts`/`link.ts`/`runtime.ts`) for `Classified`, `lattice`, `Opaque`, and `:linear`/`:affine`; fix host `service` + `lattice`, lowered `__service` `:methods` parsing in `info-flow.ts`, and `:linear` + `service`; make `normalizeEffectProgram` / `generateEffectProgram` erase `lattice`/`Classified` cleanly after checking. | **Implemented (2026-12-28)** | **Pass:** All 6 baseline programs (`b1`–`b6`) produce the documented accept/reject diagnostics across `inferSource`, `Modules.checkModuleGraph`, host `Engine.typecheck`, and CLI `forma check`; all 42 conformance fixtures agree between module and library paths; `forma build --target effect-ts` rejects `b1` with `flow/level-violation` and compiles `b2` cleanly. **Fail:** Any baseline fails with `module/private-name`, `flow/unknown-level`, or a codegen crash. |
| **Stage 2 (Core soundness — Groups A–E & precision)** | Failure-channel tracking in `info-flow.ts` and `linearity.ts`; annotated/HOF/`Ref`/`layer`/container-field flow rules with memoized fixed-point closure analysis (no depth cap, fail-closed `flow/analysis-limit`); polymorphic linear instantiation and builtin checks; top-level and pattern linear registration + per-field record linearity; reject linear/affine coercion to `Unknown` (`linear/unknown-coercion`). | **Implemented (2026-12-29)** | **Pass:** All 20 unambiguous leaks (`F01`–`F03`, `F05`–`F06`, `F12`–`F14`, `F17`–`F18`, `L01`–`L03`, `L05`–`L06`, `L08`–`L11`, `L13`) in `conformance/flow-soundness/` are rejected with located `flow/` or `linear/` diagnostics across all 3 paths; all 9 previously sound cases, both previously over-strict safe twins (`f15-twin-safe`, `l07-twin-safe`), and 54 new reject/accept fixtures pass; `pnpm check` passes. **Fail:** Any of the 20 leaks remains accepted. |
| **Stage 3 (Unlabelled sinks, explicit `Dynamic`, journal redaction)** | Enforce explicit unlabelled-sink policy (`F07`–`F10`); replace silent `Unknown` with explicit `Dynamic` in `unify.ts`; wire classification-aware redaction into `forma-journal/v1`; extend audit to `:affine`, typestate `:returns`, and non-chain lattices. | **Proposed** | **Pass:** All 24 original leak cases (`F01`–`F20`, `L01`–`L14` except decided `L04`) rejected; 0 plaintext PII values recorded in `forma-journal/v1` on `F08`; audit extended to `:affine`, typestate `:returns`, and non-chain lattices. **Fail:** Any classified value appears unredacted in a journal or passes through `Dynamic` without checked narrowing. |
| **Stage 4 (Kernel integration)** | Move `0`/`1`/`ω` multiplicities and flow labels into `KernelType`/`KernelTerm` checked by [RFC 0038](./0038-fail-closed-kernel.md). | **Proposed** | **Pass:** Corrupted `KernelModule`s that drop a linear handle or lower a flow label are rejected by `checkKernelModule`. **Fail:** Flow or linearity guarantees still depend on an unverified post-pass outside the kernel. |

## Known gaps and expected failures

All 34 original adversarial programs from the audit (plus 6 baselines, 2 original safe twins, and 54 Stage 2 reject/accept fixtures) are committed in `conformance/flow-soundness/`, each tagged with its current observed classification (`sound`, `known-leak`, `known-over-strict`, or `unclear`).

The conformance test enforces a **two-directional contract**:

- **No silent regressions:** Any case classified `sound` must continue to be rejected with its expected `flow/` or `linear/` diagnostic (or accepted for safe twins); regressing fails CI.
- **No unrecorded fixes:** Any case classified `known-leak` or `known-over-strict` *also* fails CI once its behavior changes — so fixing a soundness hole in Stage 3 requires promoting that case from `known-leak` to `sound` in the same PR.

After Stage 2 (2026-12-29), all 96 fixtures agree across `Type.inferSource`, `Modules.checkModuleGraph`, and `Engine.typecheck`: **91 sound** (6 baselines, 45 adversarial cases including all 20 unambiguous original leaks + 16 Stage 2 reject fixtures, and 40 safe twins including both fixed over-strict twins + 16 near-miss/deep-chain/recursion accept fixtures + 22 additional ordinary valid programs), **4 `known-leak`** (`F07`–`F10`, all blocked on the unlabelled-sink design question), **0 `known-over-strict`**, and **1 `unclear`** (`L04`).

## Non-goals

- Stage 1 intentionally does not change the soundness rules of either pass (soundness fixes belong to Stages 2–4).
- This RFC does not claim termination-sensitive noninterference, timing/cache side-channel defense, or in-process memory isolation (untrusted execution safety remains an OS/worker boundary per [RFC 0012](./0012-checked-evaluation.md)).
- This RFC does not claim soundness for `:affine` types, typestate `:returns`, or non-chain lattices until they are audited and added to `conformance/flow-soundness/`.

## Alternatives considered

- **Keep the current detached passes and document caveats:** Unacceptable as a security story — accepting 74% of straightforward adversarial leaks (including `map`, helper functions, `catch`, polymorphic functions, and top-level bindings) while rejecting documented syntax on `forma check` misleads users.
- **Remove or gate both features behind an explicit experimental opt-in until fixed:** A viable near-term option if Stage 1–2 work is not prioritized immediately (see Open Questions); preferable to advertising broken passes as shipped.
- **Prior art informing the design:** Denning's lattice model (1976) and Volpano, Irvine & Smith (*A Sound Type System for Secure Flow Analysis*, 1996) for static noninterference; LIO (Stefan et al., labeled IO and labeled exceptions) for tracking floating labels across `fail`/`catch`/`handle`; Linear Haskell (Bernardy et al., ICFP 2018) and Idris 2 Quantitative Type Theory (Brady, 2021) for attaching `0`/`1`/`ω` multiplicities to arrows/binders rather than duplicating type constructors; Austral for linear capabilities and the linear-vs-exception disposal rule; CEL's specification documenting how `dyn` weakens static safety guarantees.

## Open questions

1. **Unlabelled sinks (`F07`–`F10`):** Should an unlabelled parameter, service sink, or program return inside a module declaring a `lattice` default to `Public` (bottom), become level-polymorphic, or require an explicit classification annotation?
2. **Top-level linear definitions (`L03`):** Should top-level `(define tok ...)` of `:linear` type be forbidden outright (since module bindings can be imported and referenced from multiple functions) or tracked as single-use within module initialization?
3. **Linear disposal on recoverable errors (`L05`):** Should Forma require `scoped` / `acquire-release` whenever a linear resource is live across a fallible step (`E` non-empty), or also allow explicit consumption inside `handle` / `catch` failure clauses?
4. **Pure runtime traps (`L04`):** When a pure runtime defect (`quot` by zero, `Int` overflow) aborts the entire evaluation without a catchable handler, should the linearity checker treat it as safe (whole-program abort) or reject potentially trapping pure operations while a linear resource is live?
5. **Prioritization:** Should `info-flow.ts` and `linearity.ts` be gated behind an explicit experimental flag (or removed from default `inferProgram`) until Stages 1 and 2 pass the adversarial suite?
