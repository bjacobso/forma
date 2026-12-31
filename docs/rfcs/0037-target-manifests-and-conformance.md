# RFC 0037: Target manifests, target-neutral core IR, and cross-backend conformance

| | |
| --- | --- |
| Status | Proposed; Stage 1 (cross-backend conformance suite and parity fixes between the interpreter and Effect TypeScript) in this change |
| Created | 2026-12-28 |
| Related | [RFC 0003](./0003-direct-style-effects.md), [RFC 0017](./0017-diagnostic-catalog.md), [RFC 0021](./0021-languages-as-libraries.md), [RFC 0022 (effect hosts)](./0022-effect-hosts.md), [RFC 0036](./0036-direction-one-checked-core.md), [RFC 0038](./0038-fail-closed-kernel.md) |
| Scope | Machine-readable per-target semantic manifests, pre-emission capability and divergence diagnostics, language-neutral cross-backend conformance suite, target-neutral core IR above emitters, and the two-tier target model |
| Direction | Declare every cross-target semantic axis as data, reject unsupported constructs with author source locations before emission, pin backend parity with one language-neutral conformance suite allowing zero undeclared divergences, and lower emitters from a target-neutral core IR |

## Summary

Forma currently ships two execution paths for Effect programs — the in-process Effect interpreter (`packages/core/src/mechanics/effect-runner.ts`) and the Effect 4 TypeScript emitter (`packages/core/src/mechanics/effect-typescript.ts`) — plus an experimental Blood emitter (`packages/core/src/mechanics/blood.ts`). Until now, semantic boundaries between targets were documented only in prose ([Effect and Blood targets](../targets.md)), `blood.ts` threw `Error` mid-codegen on unsupported constructs, and no systematic semantic-trap suite checked whether the interpreter and Effect TypeScript actually agreed.

A multi-target conformance prototype run on 2026-12-28 uncovered **nine distinct classes of silent runtime disagreement between the two already-shipped backends** (affecting 23 of 84 test cases), and showed why lowering `CheckedEffectProgram` directly to non-JS targets forces every emitter to re-implement hundreds of lines of normalization and statement spilling.

This RFC specifies four pieces:

1. **Machine-readable per-target manifests (`TargetManifest`)** declaring native and effective semantics on every axis that can differ across hosts, plus each target's supported construct set.
2. **A pre-emission capability and divergence check** that walks the checked program *before* code generation and emits located `file:line:column` diagnostics for unsupported constructs and declared semantic divergences.
3. **A language-neutral cross-backend conformance suite** classifying every `(case, target)` pair as `match`, `declared` divergence, `UNDECLARED` divergence (CI failure), or `rejected` before emission (with `emitter-crash` as a hard failure).
4. **A target-neutral core IR** between the checked program and emitters, supporting a two-tier target model (Tier 1 full Effect runtime = Effect TypeScript only; Tier 2 portable-logic targets).

**Prototype scope note:** The Python 3 and Go emitters built to measure this design were standalone prototypes and **are not included in this repository**. Stage 1 of this RFC fixes the measured disagreements between the shipped Forma interpreter and Effect TypeScript backend and adds a cross-backend conformance suite in-tree.

## Motivation and measured evidence

### Prototype conformance matrix (84 cases)

On 2026-12-28, an 84-case semantic-trap suite covering checked Forma programs (numeric overflow, negative division/modulo, negative zero, float formatting and equality, Unicode length/case/trim/surrogates, nested `Option`, record updates and equality, left-to-right evaluation order, typed failures, layers, `provide`, `catch`, `retry`, recursion depth, and unsupported-construct probes) was executed against Node `v24.13.0`, Python `3.14.6`, and Go `1.27.4`, comparing `effect-ts` and prototype `python` and `go` emitters against the Forma in-process interpreter (`runElaboratedEffectProgram`) across **252 `(case, target)` cells**:

| Target | `match` | `declared` divergence | `UNDECLARED` divergence | `rejected` before emission | `emitter-crash` | Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `effect-ts` (shipped) | 61 | 23 | 0 | 0 | 0 | 84 |
| `python` (prototype, not in repo) | 57 | 19 | 0 | 8 | 0 | 84 |
| `go` (prototype, not in repo) | 55 | 21 | 0 | 8 | 0 | 84 |
| **Total** | **173** | **63** | **0** | **16** | **0** | **252** |

Observations were compared strictly as canonical JSON (`{exit: "success", value}`, `{exit: "failure", error: {_tag, ...}}`, or matching structured defect kind `stack-overflow` / `int-range` / `div-zero`). A divergence counted as `declared` only when pre-emission `checkTarget` emitted a located `divergence` diagnostic whose `explains(ref, obs)` predicate matched the observed difference. All 8 pre-emission rejections on Python and Go (16 cells total, covering 7 distinct unsupported constructs: lone UTF-16 surrogates, list `map` with lambda, `Tagged` union, `Ref` state, `cond`, first-class builtin/operator values, and `max` on `Float`) reported exact `file:line:column` locations without invoking the emitter.

**Honest accounting of emitter sizes and manifest evidence:**

- **Emitter size vs. shared normalizer:** The prototype backend files were **273 lines** (`emit-python.mjs`) and **339 lines** (`emit-go.mjs`) — comparable to `packages/core/src/mechanics/blood.ts` (300 lines). However, lowering `CheckedEffectProgram` to statement-oriented hosts required a **419-line shared front end** (`core.mjs`: ~225 lines IR normalizer, ~130 lines ANF/statement lowerer, ~64 lines mangler and literal helpers), plus **259 lines** for target manifests and `checkTarget` (`manifest.mjs`). If the 419-line normalizer is charged in full to a single standalone emitter, each emitter is **692 lines** (Python) or **758 lines** (Go); amortized across two or more statement-oriented targets, the marginal cost per new target is ~270–340 lines. That 419-line normalizer is a direct measurement of the target-neutral lowering missing from `CheckedEffectProgram`.
- **What "zero undeclared divergences" does and does not prove:** The prototype manifests were written alongside the 84-case suite. Reaching `0` undeclared divergences therefore demonstrates that the **manifest + pre-emission check + `explains` classification mechanism works end-to-end**, *not* that the prototype manifest has independent predictive power over unseen programs. Static `divergence` warnings are also conservative: `checkTarget` flags any program that uses a diverging operation (such as `+` on `Int` or recursion) even if a given input stays inside the agreeing region; runtime classification counts `declared` only when observations actually differ.

### All nine measured disagreements between the Forma interpreter and Effect TypeScript

Every case below passed Forma's checker with zero diagnostics yet produced different runtime results between `packages/core/src/mechanics/effect-runner.ts` and `packages/core/src/mechanics/effect-typescript.ts` before Stage 1 fixes:

1. **`Int` negative zero breaks `even` and leaks into `Float` (`int.negative-zero`)**
   ```lisp
   (: even (-> Int Bool))
   (define even [n] (= (mod n 2) 0))
   (even -4)
   ```
   - *Interpreter:* `false`. `Int` is an unnormalized JS double, so `-4 % 2` yields `-0`, and `deepEquals` uses `Object.is(-0, 0) === false`. The same occurred for `(* 0 -1)`, `(quot -1 2)`, `(- 0)`, `(ceil -0.5)`, and `(floor (* 0.0 -1.0))`. Widening `(* 0 -1)` to `Float` yielded `-0.0`, so `(/ 1.0 (* 0 -1))` returned `"-Infinity"` in the interpreter vs. `"Infinity"` in `effect-ts`.
   - *Effect TypeScript:* `true` (and `"Infinity"`), because `__formaInt` normalizes `-0` to `0` and JS `===` equates `-0 === 0`.

2. **`Int` safe-range overflow unchecked in interpreter, trapped in `effect-ts` — except when `effect-ts` drops `__formaInt` (`int.overflow`)**
   ```lisp
   (+ (id 9007199254740991) 1)     ; interpreter: 9007199254740992, effect-ts: RangeError
   (floor (f 1e300))               ; interpreter: 1e+300, effect-ts: RangeError
   ```
   - *Interpreter:* silently computed in IEEE-754 double (`(= (+ big 1) (+ big 2))` evaluated to `true`).
   - *Effect TypeScript:* trapped with `RangeError: Int outside the safe integer range` via `__formaInt`.
   - *Sub-bug inside `effect-ts`:* when direct-style effect lifting rewrote `(+ x (S.get 1))` into `(do! [__eff_1 (S.get 1)] (succeed (+ x __eff_1)))`, the checker stored `{ kind: "effect", success: Int }` in `info.valueTypes` on the pure `List` node `(+ x __eff_1)`. Because `effect-typescript.ts` tested `widenLiteral(resultType).kind === "prim"` (false for `effect`), it **omitted `__formaInt`** and returned `9007199254740992`. The same bug affected `+`/`-`/`*` passed as first-class values.

3. **`quot` by zero returns `Infinity` typed as `Int` in the interpreter (`int.quot-by-zero`)**
   ```lisp
   (quot (id 7) (id 0))
   ```
   - *Interpreter:* evaluated `Math.trunc(7 / 0)` = `Infinity` (serialized as `null` in JSON) with static type `Int` (`mod` checked for zero; `quot` did not).
   - *Effect TypeScript:* trapped via `__formaInt` (`RangeError: Int outside the safe integer range`).

4. **Structural vs. reference equality on records, `Option`, and `includes?` (`equality.composite`)**
   ```lisp
   (type Point {:x Int :y Int})
   (= {:x 1 :y 2} (assoc {:x 0 :y 2} :x 1))
   (= (Some 1) (Some 1))
   ```
   - Despite [Effect reference](../effect/reference.md) stating that `=` and `includes?` compare only primitives, enums, and brands, the checker accepted `=` on records and `Option`s (and `includes?` on `[{:x 1}]`).
   - *Interpreter:* `true` (`deepEquals`).
   - *Effect TypeScript:* `false` (emitted raw `===` on objects and `Array.prototype.includes` on lists).

5. **`Float` equality: `Object.is` vs. IEEE `===` (`float.equality`)**
   ```lisp
   (= (sqrt -1.0) (sqrt -1.0))     ; NaN = NaN
   (= (* 0.0 -1.0) 0.0)            ; -0.0 = 0.0
   ```
   - *Interpreter:* `true` and `false` (`Object.is`).
   - *Effect TypeScript:* `false` and `true` (`===`).
   - (In the Python and Go prototypes, top-level float equality matched the reference via helper functions, but composite equality on `{:v NaN}` still diverged on `float.equality.nested` because dataclass `__eq__` and Go struct `==` use host IEEE `==` on fields.)

6. **`str` on `Unit` renders `""` vs. `"undefined"` (`str.unit`)**
   ```lisp
   (str "a" nil "b")               ; interpreter: "ab", effect-ts: "aundefinedb"
   (to-string nil)                 ; both: "undefined"
   ```
   - *Interpreter:* `str` special-cased `undefined` to `""`, while `to-string` called `String(undefined)`.
   - *Effect TypeScript:* `str` emitted template literal `` `a${undefined}b` `` producing `"aundefinedb"`.

7. **First-class builtins and operators crash the interpreter (`builtin.first-class`)**
   ```lisp
   (reduce + 0 [1 2 3])
   (map upcase ["a" "b"])
   ```
   - *Interpreter:* threw `Unbound variable '+'` / `Unbound variable 'upcase'` because `effect-runner.ts`'s `evalVar` did not consult `info.calls`.
   - *Effect TypeScript:* wrapped them in arrow functions and returned `6` / `["A", "B"]`.

8. **Nullary `(and)` emits invalid `return ;` in Effect TypeScript (`bool.nullary-and`)**
   ```lisp
   (: main (Effect Bool [] []))
   (define main (and))
   ```
   - *Interpreter:* `true`.
   - *Effect TypeScript:* joined an empty argument list with `" && "`, emitting `return ;` inside `Effect.gen` and returning `undefined` (violating `Effect.Effect<boolean>`).

9. **Recursion depth and absence of tail-call elimination (`recursion.depth`)**
   ```lisp
   (: is-even (-> Int Bool))
   (define is-even [n] (if (= n 0) true (is-odd (- n 1))))
   (: is-odd (-> Int Bool))
   (define is-odd [n] (if (= n 0) false (is-even (- n 1))))
   (is-even 5000)
   ```
   - *Interpreter:* tree-walking evaluator overflowed the JS call stack around depth ~700 (600 succeeded, 900 overflowed; default `stepLimit: 100_000` also caps deep runs unless raised).
   - *Effect TypeScript:* direct JS recursion overflowed around depth ~9,000 (7,000 succeeded, 10,000 overflowed). Neither JS path eliminated self-tail calls.

Additional non-JS host traps surfaced by the Python and Go prototypes confirmed why semantic axes must be explicit data: Python flooring `//` and divisor-sign `%`; Python `repr` and Go `strconv` float formatting (`1.0` vs `"1"`, `1e-07` vs `"1e-7"`, exponent thresholds); Python raising on `x / 0.0` and `sqrt(-1.0)`; Go compile-time rational constant folding making `0.1 + 0.2 == 0.3` evaluate to `true` unless prevented; Go `int64` multiplication wrapping `2^32 * 2^32` silently back to `0` (inside safe `Int` range!); UTF-16 code units vs. Unicode code points (Python) vs. UTF-8 bytes (Go); ECMAScript whitespace vs. Unicode `White_Space` in `trim`; `Option[Option[T]]` collapse under Python `T | None`; Go simple rune-by-rune `ToUpper`/`ToLower` (`"straße"` -> `"STRAßE"`, final sigma) vs. full Unicode `SpecialCasing`; and lone UTF-16 surrogates being unrepresentable in Go UTF-8 `string`s.

### What in `CheckedEffectProgram` was TypeScript-specific or awkward

Building non-JS emitters directly on `CheckedEffectProgram` exposed six concrete coupling points:

1. **Duplicate value-position vs. effect-position IR representations.** The same Forma constructs appear in two different AST shapes: `If` vs. `List(Var("if"), ...)`, `Let`/`Do` vs. `List(Var("let"), ...)`, `Match` vs. `List(Var("match"), ...)`, `OperationCall` vs. `List(Var(op), ...)`, and `ServiceCall` vs. `List`. Every non-JS emitter must collapse both shapes (roughly half of the 419-line `core.mjs`).
2. **TypeScript-coupled `BuiltinEmission` contract (`packages/core/src/mechanics/checked-contract.ts`).** `info.calls.get(node)` returns an `overload.emit(args, context)` closure producing raw TypeScript strings with JS `Precedence`, `Option.fromUndefinedOr`, and `Record.remove`. Non-JS emitters must discard `overload.emit` and re-dispatch on `call.name` and operand types.
3. **Non-serializable `WeakMap` side-tables with inconsistent type tags.**
   - Types and metadata live in five `WeakMap`s (`info.valueTypes`, `info.effectTypes`, `info.recordTargets`, `info.calls`, `info.matches`) keyed by AST object identity — preventing JSON serialization and cross-process reuse.
   - Direct-style lifting writes `{ kind: "effect", success: T }` into `info.valueTypes` on pure `List` nodes (causing the `int-08-lifted-overflow` bug in `effect-typescript.ts` itself).
   - Unannotated record literals carry anonymous structural `{ kind: "struct", fields }` instead of resolving to a nominal schema name, forcing nominal targets (Blood, Go, Python dataclasses) to guess or reject when two schemas share field names.
   - `(let [x None] x)` leaves an uninstantiated type variable `{ kind: "var", id }` in `info.valueTypes`, blocking monomorphic codegen.
4. **Implicit `Int -> Float` subtyping.** Forma allows `Int` to flow silently into `Float` in arguments, branches, comparisons, and arithmetic. JS/TS ignores this because both are `number`, but statically typed targets (`int64` vs. `float64`) require an explicit conversion node at every widening boundary.
5. **Expression-nested control flow and impure subexpressions.** `If`, `Let`, `Match`, `Catch`, `Provide`, `Retry`, and `Fail` can occur inside arbitrary operand positions. JS emits ternaries or IIFEs and Blood is expression-oriented, whereas statement-oriented targets require ANF / statement lowering with explicit left-to-right operand spilling and short-circuit statement hoisting.
6. **Raw byte offsets on inner spans.** Top-level declarations carry `startLine`/`startColumn`, while inner expression nodes carry only `startOffset`/`endOffset`, forcing emitters and `checkTarget` to carry raw source text solely to format `line:column` diagnostics.

## Design

### 1. Machine-readable target manifests (`TargetManifest`)

Each backend publishes a static data manifest declaring:

- **Target tier and identity:** `id`, `title`, `tier` (`"tier-1-runtime" | "tier-2-portable-logic"`), and `reference?: true` (for the canonical reference semantics).
- **Supported construct set:** explicit lists of supported types, declarations, expressions, and builtins, plus per-overload exclusions (for example, `prim:max:float` if a host's `max` differs on `NaN`/`-0`).
- **Semantic axes:** a closed dictionary covering every axis that can differ across runtimes. Each axis entry specifies `{ native, effective, via? }`, where `native` documents what unassisted host code does, `effective` is a canonical semantic token compared against the reference target, and `via` names the emitter helper or encoding bridging `native` to `effective`:

| Axis group | Axes |
| --- | --- |
| Integers | `int.range`, `int.overflow`, `int.division`, `int.modulo`, `int.quot-by-zero`, `int.mod-by-zero`, `int.negative-zero` |
| Floats | `float.arithmetic`, `float.format`, `float.equality`, `float.equality.nested` |
| Strings & formatting | `string.length`, `string.indexing`, `string.well-formed`, `string.ordering`, `string.case`, `string.trim`, `str.unit` |
| Equality & data | `equality.composite`, `record.update`, `option.nesting` |
| Control & evaluation | `bool.short-circuit`, `bool.nullary-and`, `eval.order`, `recursion.depth`, `recursion.tail-calls`, `builtin.first-class` |

Axes that Forma's checked language cannot currently express (such as `string.indexing` and `string.ordering`, where the checker rejects `<` on `String` and exposes no index builtin) are recorded explicitly as `not-expressible` alongside the host's native unit so future builtins cannot introduce silent divergence unnoticed.

### 2. Pre-emission capability and divergence checking

Before any emitter runs (in `forma build`, `forma repl --target`, and the host ABI), `checkTarget(program, targetId)` validates the lowered program against `TARGETS[targetId]`:

- **Unsupported constructs (`target/unsupported-construct`):** Any type, declaration, expression, builtin overload, or literal value (such as a lone UTF-16 surrogate on a UTF-8 target) outside the target's manifest fails *before emission* with a located `file:line:column` diagnostic naming the target, the construct, and the reason. Emitters never throw mid-codegen `Error`s on valid Forma programs.
- **Declared divergences (`target/semantic-divergence`):** Whenever the target's `effective` token on an axis differs from the reference semantics and the program uses an operation governed by that axis, `checkTarget` emits a located `divergence` diagnostic carrying the axis name, the reference vs. target tokens, and (for conformance testing) an `explains(ref, obs)` predicate.
- **Strict portability mode (optional):** Callers building cross-target libraries can treat `divergence` diagnostics as errors (or restrict to a declared allowlist of axes), replacing ad-hoc `#if` conditionals with checked static metadata.

### 3. Language-neutral cross-backend conformance suite

One shared corpus of Forma test programs (stored as `.lisp` sources with structured expectations, independent of any target language) runs against every shipped backend and classifies each `(case, target)` cell into one of five outcomes:

| Classification | Condition | CI status |
| --- | --- | --- |
| `match` | Canonical JSON exit (`success` value, typed `failure` error, or structured defect kind `int-range` / `div-zero` / `stack-overflow`) matches the reference | Pass |
| `declared` divergence | Observations differ, **and** pre-emission `checkTarget` emitted a located `divergence` diagnostic whose `explains(ref, obs)` predicate matches `(ref, obs)` | Pass (tracked in matrix) |
| `rejected` before emission | Pre-emission `checkTarget` emitted a located `unsupported` diagnostic; emitter was not invoked | Pass (for documented subset boundaries) |
| `UNDECLARED` divergence | Observations differ without a matching pre-emission `divergence` diagnostic | **Fail** |
| `emitter-crash` | Emitter threw, emitted code failed host compilation, or execution failed with an unclassified crash | **Fail** |

Expected values for critical cases are also pinned independently (not solely by interpreter agreement) so a bug shared by both interpreter and emitter cannot hide as a `match` (for example, `int-08-lifted-overflow` where both backends initially returned `9007199254740992` before checking against the safe-integer spec).

### 4. Target-neutral core IR (Stage 3)

Insert a small, serializable, target-neutral core IR between checking and emission (aligned with [RFC 0038](./0038-fail-closed-kernel.md)'s `KernelModule` once kernel coverage includes Effect programs):

- **Single unified expression representation:** Eliminate the duplicate value-position vs. effect-position AST forms (`If`, `Let`, `Match`, `Call`, `ServiceCall`, `Fail`, `Catch`, `Handle`, `Provide`, `Retry` each have one node kind with an explicit effect tag).
- **Inline types and resolved nominal targets:** Attach monomorphic or explicitly instantiated types directly to every node, resolve nominal record/schema targets and `None` instantiations during lowering, and eliminate all `WeakMap` side-tables.
- **Explicit optional fields:** Resolve conditional inclusion during lowering.
  Use the [RFC 0040 record cases](./0040-one-checked-core-many-analyses.md#a-concrete-lowering-test)
  to distinguish an omitted field from a present field containing an option.
  Verify each target emits the same executable with observational analyses on
  and off.
- **Explicit coercions and primitive operations:** Materialize every `Int -> Float` widening as an explicit `IntToFloat` node, and represent builtins as typed core primitive operations (`PrimOp`) rather than TypeScript emission closures (`overload.emit`).
- **Direct-style ANF with explicit join points:** Keep direct-style control flow with explicit join points (`LetJoin`/`Jump`, avoiding CPS closures and Sea-of-Nodes scheduling complexity) and a shared statement-spilling pass for statement-oriented targets so left-to-right evaluation order is preserved once for all backends.
- **Line/column spans on every node:** Store `{ sourceId, startLine, startColumn, endLine, endColumn }` directly on lowered nodes so pre-emission diagnostics and emitters never re-scan source text.
- **Per-target typed syntax ASTs + precedence-aware printer:** Emitters map the core IR to a small target-specific syntax AST rendered by a precedence-aware printer (with Rev3 source maps on JS/TS), replacing string concatenation and `ts/code` templates.

### 5. Two target tiers

Consistent with [RFC 0036](./0036-direction-one-checked-core.md):

- **Tier 1 — Full Effect Runtime:** **Effect 4 TypeScript** only. Supports the complete Effect surface (async, structured concurrency, interruption, dynamic resource scopes, streams, schedules, tracing, stateful layers), plus an optional evidence-passing plain-JS lowering mode for closed synchronous tail-resumptive subgraphs ([RFC 0003](./0003-direct-style-effects.md) Stage 3).
- **Tier 2 — Portable Logic & Contract Targets:** Pure functions, named records, `Option`, tagged failures, stateless layers, `provide`, bounded `retry`, and tail-resumptive service interfaces lowered from the target-neutral core IR with zero fiber runtime. Experimental Blood (`packages/core/src/mechanics/blood.ts`) is the sole in-tree Tier 2 proving-ground target today. Additional Tier 2 targets enter the repository only with a concrete consumer, a named owner, a complete `TargetManifest`, and a green conformance suite.

## Staged rollout and acceptance criteria

| Stage | Scope | Pass / fail acceptance criteria |
| --- | --- | --- |
| **Stage 1 (in this change)** | Fix the measured parity bugs between `effect-runner.ts` and `effect-typescript.ts` (`Int` safe-range checking in the interpreter and lifted-overflow fix in `effect-ts`, `-0` normalization on `Int`, `quot` by zero, composite and float equality alignment, `str` on `Unit`, first-class builtins in `effect-runner.ts`, nullary `(and)` in `effect-typescript.ts`) and add an in-tree cross-backend conformance suite comparing both shipped backends. | **Pass:** Cross-backend conformance suite passes in `pnpm check` with **0 undeclared divergences** between `effect-runner.ts` and `effect-typescript.ts` across all parity categories (`int`, `div`, `float`, `str`, `bool`, `opt`, `rec`, `fail`, `layer`, `order`, `retry`), and any remaining axis difference (such as `recursion.depth`) is explicitly declared. **Fail:** Any fixed parity case still diverges silently or breaks existing conformance goldens without reviewed updates. |
| **Stage 2 (`TargetManifest` & pre-emission checks)** | Add machine-readable `TargetManifest` data for `forma`, `effect-ts`, and `blood`; run `checkTarget` before emission in `forma build`, `forma repl --target`, and `Mechanics.generate*`; register `target/unsupported-construct` and `target/semantic-divergence` in the diagnostic catalog ([RFC 0017](./0017-diagnostic-catalog.md)). | **Pass:** 100% of unsupported Blood constructs in the conformance suite are rejected *before* emission with `file:line:column` diagnostics (0 mid-codegen `Error` throws); Blood conformance matrix records 0 `UNDECLARED` divergences and 0 `emitter-crash`es. **Fail:** Any valid checked Forma program triggers an uncaught emitter error or silently miscompiles on Blood. |
| **Stage 3 (Target-neutral core IR)** | Introduce the serializable, single-shape, inline-typed core IR (with explicit `IntToFloat`, `PrimOp`, join points, and ANF spilling); migrate `effect-typescript.ts` and `blood.ts` onto it with typed target syntax ASTs and zero `WeakMap` side-tables. | **Pass:** All existing `conformance/effect-typescript/` goldens and cross-backend conformance tests pass; `blood.ts` and `effect-typescript.ts` emit with zero `WeakMap` lookups and zero `overload.emit` string closures; core IR round-trips cleanly through JSON. **Fail:** Target-specific branches leak back into shared lowering or golden output regresses in readability. |

## Known gaps and expected failures

Known remaining disagreements between the Forma Effect interpreter (`packages/core/src/mechanics/effect-runner.ts`) and the Effect TypeScript emitter (`packages/core/src/mechanics/effect-typescript.ts`) are recorded as data rather than silently skipped, in `conformance/backend-parity/` alongside a data file of declared divergences.

The parity test runner enforces a **two-directional contract** on every entry in that directory:

- **No silent regressions:** A case that is expected to match fails CI if the interpreter and Effect TypeScript diverge (or if a divergence occurs without a matching declared entry).
- **No stale gap entries:** A case listed in the declared-divergences file *also* fails CI if the two backends now agree — so fixing a remaining gap (such as tail-call stack depth or any unfixed Stage 1 divergence) requires deleting its entry from the declared-divergences file in the same change.

Measured on the 80 committed cases: before Stage 1 the two backends agreed on 53, with 25 undeclared disagreements; after Stage 1 they agree on 78 with 0 undeclared. Two divergences remain declared in `conformance/backend-parity/divergences.json`: `recursion.depth` (undecided semantics: the tree-walking interpreter overflows the JS call stack on mutual recursion at depth 5,000 where generated Effect TypeScript does not, and neither eliminates tail calls) and `decode.validation` (a known bug not fixed here: the interpreter's `decode` returns its input without running schema validation, while Effect TypeScript fails with a `SchemaError`).

## Non-goals

- This RFC does **not** add the prototype Python or Go emitters to the repository.
- This RFC does **not** require Tier 2 targets to implement async fibers, streams, interruption, or dynamic `Scope` (those stay Tier 1 / Effect TypeScript only).
- This RFC does **not** add parse-time target conditionals (`#if` / `#?`).
- This RFC does **not** force identical call-stack limits across hosts with different native stack models; stack limits are declared on `recursion.depth`.

## Alternatives considered

- **Parse-time target conditionals (Haxe `#if`, Clojure `.cljc` `#?`):** Haxe's `#if` discards inactive branches during parsing without typechecking them, hiding errors and breaking IDE tooling. Manifest-checked portable code keeps every branch typed.
- **Prose-only divergence documentation (current `docs/targets.md`):** Prose drifts from code — as shown by [Effect reference](../effect/reference.md) stating `=` rejects records while the checker accepted them and the two shipped backends returned opposite answers. Machine-readable manifests paired with an executable conformance suite make drift a test failure.
- **Union superset IR or intersection IR (Ramsey, *Pragmatic Aspects of Reusable Program Generators*, SAIG 2000):** A union IR accumulates sprawling per-target rewrite passes; a least-common-denominator intersection IR (such as ASDL) produces unidiomatic output. Pairing a small direct-style core IR with explicit per-target syntax ASTs and printers follows Ramsey's recommendation as well as Fable (`Fable AST -> Target AST -> Printer`), UniFFI (`General IR -> Language-Specific IR`), and Kiota (`CodeDOM -> minimal Refiner -> LanguageWriter`).
- **Floating-graph / CPS-soup IRs (Sea of Nodes, Thorin):** V8's 2025 Turboshaft migration documented effect/control-chain bugs and 2x compile-time overhead in Sea of Nodes; GHC's *Compiling without Continuations* (PLDI 2017) shows direct-style IR with explicit join points gets loop/branch optimization without CPS closure overhead.
- **Multi-target manifest and conformance precedents adopted here:** Scala.js (*Semantics of Scala.js* explicit divergence contract), Gleam (v0.34 expression-level target tracking), MoonBit (`supported_targets` metadata), Kotlin Multiplatform K2 (common metadata checking separated from `IRActualizer`), jsii (explicit portable subset + Standard Compliance Suite), Morphir (minimal typed core with explicit IR semantics), and MongoDB (*The Polyglot's Dilemma*, 2026: one language-neutral YAML spec suite with per-language runners).

## Open questions

1. **`=` semantics on `Float` (resolved in Stage 1):** `docs/language.md` and `docs/design-decisions.md` already state that NaN does not equal itself, so Stage 1 moved the interpreter from `Object.is` to IEEE 754 equality (`NaN != NaN`, `-0.0 = 0.0`), matching generated Effect TypeScript. Tier 2 targets must declare how they meet the same rule.
2. **`=` and `includes?` on records and `Option` (resolved in Stage 1, open to review):** the checker accepts composite equality and the pure evaluator and interpreter compare structurally, so Stage 1 made generated Effect TypeScript compare structurally too (a `__formaEq` helper over `Equal.equals`). The alternative, rejecting composite `=` in the checker, remains available if maintainers prefer it.
3. **Strict-Forma vs. Host-Native numeric profiles:** For Tier 2 targets, should Forma keep checked 53-bit `Int` everywhere (`strict-forma`, preserving exact cross-target parity at the cost of runtime range wrappers) or introduce explicit core integer widths (`Int53`, `Int64`, `BigInt`) with a selectable `host-native` profile?
4. **`String` length unit:** Forma currently inherits JavaScript's UTF-16 code-unit `count` (requiring helper functions on UTF-8 and code-point hosts). Should `string.length` remain UTF-16 code units for Effect TypeScript parity, or should a future breaking change standardize on Unicode scalar values or UTF-8 bytes?
5. **Direct-style evaluation order vs. pure traps:** Because direct-style lifting hoists effectful subexpressions ahead of pure sibling operands (e.g., `(+ (mod 1 zero) (Probe.bad 1))` observes `Boom` rather than division by zero), should the specification document lifted evaluation order explicitly or require left-to-right operand spilling before lifted effects?
