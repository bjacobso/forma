# Builtin Inventory (Snapshot: 2026-12-28)

> Working document. Snapshot of all builtin definitions across `packages/core/src/` as of **2026-12-28**, before introducing the shared builtin semantics module.

## The Five Layers

1. **`defaultBuiltins`** (`packages/core/src/builtins/*.ts` — 106 names): runtime `BuiltinFn` implementations used by both the compile-time tree-walking evaluator (`evaluator/eval-core.ts`) and the bytecode VM (`vm/vm.ts` via `Op.CALL_BUILTIN` and `KBuiltin`). In addition, `vm/compile-core.ts` inlines 2-argument calls to 10 binary operators (`+`, `-`, `*`, `/`, `mod`, `=`, `<`, `>`, `<=`, `>=`) into dedicated opcodes (`Op.ADD`, `Op.SUB`, `Op.MUL`, `Op.DIV`, `Op.MOD`, `Op.EQ`, `Op.LT`, `Op.GT`, `Op.LTE`, `Op.GTE`) when unshadowed, and both evaluator and VM special-case `None`/`Option.None` and `__float`. Core macros in `preludes/kernel.lisp` expand `not`, `and`, `or`, `when`, `unless`, `cond`, `->`, `->>` before VM execution. Note: `dataBuiltins["contains?"]` overwrites `stringBuiltins["contains?"]` in `builtins/index.ts`.
2. **`effect-runner`** (`packages/core/src/mechanics/effect-runner.ts`): in-process Effect interpreter with:
   - `evalBuiltin` (50 cases, matching `builtinEmissions` 1-to-1)
   - `evalArithmetic` (6 cases: `+`, `-`, `*`, `/`, `max`, `min`, matching `builtinArithmeticOperators` 1-to-1; `/` appears in both `evalArithmetic` and `evalBuiltin`, though `checked.ts` resolves `/` via `builtinArithmeticOperators` first)
   - Dedicated `ResolvedCall` kinds in `evalApplication`: `equality` (`=`, `!=`), `get`, `assoc`, `stream` (9 `stream-*` ops)
   - `evalSpecial` value forms: `str`, `some`, `and`, `or` (plus control/binding forms `fn`, `if`, `cond`, `let`, `match`, `:`)
   - `evalVar` constants: `None`/`none` (plus `nil`, `true`, `false`)
   - `evalCombinator`: 27 Effect combinators (`provide`, `log`, `ref-*`, `all`, `for-each`, `race`, `fork`, `join`, `interrupt`, `sleep`, `timeout`, `retry`, `repeat`, `map-error`, `or-else-succeed`, `or-die`, `option`, `result`, `scoped`, `acquire-release`, `ensuring`, `add-finalizer`, `config`, `decode`)
   - `surface/effect.ts` normalizes `Some`/`Option.Some` → `some`, `None`/`Option.None` → `none`, `Ok`/`Result.Ok` → `success`, `Err`/`Result.Err` → `failure`, `__map-get` → `get`.
3. **Effect TypeScript emission** (`packages/core/src/mechanics/checked-contract.ts` + `packages/core/src/mechanics/effect-typescript.ts`):
   - `builtinEmissions` (50 entries) with TypeScript-emitting `overload.emit` closures
   - `builtinArithmeticOperators` (6 entries: `+`, `-`, `*`, `/`, `max`, `min`)
   - Special-cased wrappers/emissions in `effect-typescript.ts`: `__formaMod` (overrides `mod`), `__formaEq` (used for composite `=`, `!=`, and composite/float-array `includes?`), `__formaInt` (wraps Int-typed `+`, `-`, `*`, `min`, `max`, `abs`, `floor`, `ceil`, `round`, `quot`, `sum`), plus dedicated emissions for `=`, `!=`, `get`, `assoc`, `str`, `some`, `none`, `and`, `or`, `stream-*`, and combinators.
4. **HM type schemes** (`packages/core/src/type/builtin-schemes.ts` — 79 cases): core `builtinScheme`. In addition:
   - `packages/core/src/type/infer-effect.ts` (`effectBuiltinScheme`) adds 24 Effect-mode schemes (`any?`, `assoc`, `dissoc`, `empty?`, `every?`, `exponential`, `find`, `fixed`, `get-or-else`, `has-key?`, `includes?`, `is-none`, `is-some`, `jittered`, `keys`, `millis`, `minutes`, `not`, `recurs`, `seconds`, `spaced`, `sum`, `to-string`, `vals`), covering every name in `builtinEmissions` + `builtinArithmeticOperators` when combined with `builtinScheme`.
   - `packages/core/src/type/infer-collections.ts` (`collectionOperations`) provides row/dictionary-aware typing for `assoc`, `dissoc`, `select-keys`, `merge`, `keys`, `vals`, `values`, `count`, `empty?`, `contains?`.
5. **`KERNEL_BUILTINS`** (`packages/core/src/kernel/builtins.ts` — 82 entries): the 79 names in `builtin-schemes.ts` plus 3 core HM intrinsics (`__vector`, `succeed`, `__float`).

## Value Representations: Pure Evaluator / VM (`KValue`) vs. Effect Interpreter (`effect-runner.ts`)

| Forma type | Pure evaluator & VM (`KValue`) | Effect interpreter (`effect-runner.ts`) | Sharing implication |
| --- | --- | --- | --- |
| **Int** | Plain JS `number`, checked with `Number.isSafeInteger` and `-0 → 0` (`checkedInt`, throws `TypeCheckError` → `KernelTypeError`). | Plain JS `number`, checked with `Number.isSafeInteger` and `-0 → 0` (`formaInt`, throws `RangeError`), selected via static `intResult: boolean`. | **Directly shareable** via shared safe-int helpers (interpreters map error class at the boundary: `TypeCheckError` vs `RangeError`). |
| **Float** | Boxed `new KFloat(n)` (`{ _tag: "KFloat", value: number }`) so `1.0` stays distinct from `1` at runtime (typeclass dispatch, printing, `match`). | Unboxed plain JS `number` (matching native JS / Effect TypeScript; `Int` vs `Float` is erased at runtime). | **Shareable** via small numeric unwrap/rebox at the `defaultBuiltins` boundary (`asNumber` / `numericResult`), while core math operates on JS `number` + `intResult: boolean`. |
| **Bool** | JS `boolean`. Truthiness: `v !== null && v !== false`. | JS `boolean`. Truthiness: `v !== false && v !== null && v !== undefined`. | **Directly shareable.** |
| **String** | Plain JS `string` (UTF-16 code units). | Plain JS `string` (UTF-16 code units). | **Directly shareable** (except `str` formatting of non-strings). |
| **nil / Unit** | `null`. | `undefined` at runtime (`evalVar("nil") => undefined`; serialized to `null` on exit by `toJsonValue`). | Affects `str`, `to-string`, `first` (missing element), truthiness. |
| **Keyword** (`:admin`) | Frozen `KKeyword` object `{ _tag: "KKeyword", name: ":admin" }` (retains leading `:`). | Bare JS `string` without leading `:` (`"admin"`). | Causes divergence in `str` (`":admin"` vs `"admin"`) and `keys` on records (`[:a]` vs `["a"]`). |
| **Symbol** (`'foo`) | Frozen `KSymbol` object `{ _tag: "KSymbol", name: "foo" }`. | Not a runtime value in Effect programs. | Pure-only. |
| **List / Vector** | JS `Array` (`readonly KValue[]`; VM freezes literals). | JS `Array` (`unknown[]`). | **Directly shareable** for first-order list ops (`reverse`, `concat`, `conj`, `count`/`empty?` on lists). |
| **Record / Map** | `ReadonlyMap<string, KValue>` with `mapKey` key encoding (`":k"`, `"\0str::k"`, `"\0sym:s"`). Typed `(Map K V)` uses `class KDictionary extends Map`. | Plain JS object `Record<string, unknown>` with bare string keys (`Object.keys`, `Object.values`, `Object.hasOwn`, spread/delete). | **Cannot share directly without an adapter** for `get`, `assoc`, `dissoc`, `keys`, `vals`, `has-key?`; `count`/`empty?` diverge on maps/records today (see below). |
| **Option** | `Map([[":_tag", "Some"], [":value", x]])` / `Map([[":_tag", "None"]])`. | Effect v4 `Option.Option<unknown>` (`Option.some(x)` / `Option.none()`). | **Cannot share directly** (`first`, `find`, `get-or-else`, `is-some`, `is-none`, `Some`/`some`, `None`/`none`). |
| **Result / Tagged / Error** | `Map` with `":_tag"` (and `":value"` or field entries). | Effect v4 `Result.Result` or plain JS `{ _tag, ... }`. | Pure vs Effect representations differ; structural equality handles both. |
| **Function / Builtin** | `KFn` / `KBuiltin`, called via Effect-returning `apply(fn, args): Effect<KValue, KernelError>`. | Plain synchronous JS function `(...args) => unknown`. | Higher-order ops (`map`, `filter`, `reduce`, `every?`, `any?`, `find`) differ in sync vs Effect-returning callback invocation; left in each interpreter rather than obscured behind an adapter. |
| **Effect runtime / Meta** | `KSExpr`, `KMacro`, `KMeta`, runtime schema maps (`:schema/type`). | `Effect`, `Layer`, `Ref`, `Fiber`, `Stream`, `Duration`, `Schedule`. | Layer-specific; not shareable. |

## Empirically Verified Behavioural Differences (Pure Evaluator/VM vs. Effect Interpreter)

Every difference below was verified by running minimal programs through the VM (`Evaluator.evaluateExprs`), compile-time tree evaluator (`Evaluator.evaluateCompileTimeExprs`), and Effect interpreter (`Mechanics.runEffectProgram`):

1. **`(+ -0.0)`, `(+ -0.0 -0.0)` (tree eval), and `(+ -0.0 -0.0 -0.0)` (VM & tree eval) — Float negative zero**:
   - `builtins/arithmetic.ts` implements `+` by folding from initial `0`. Starting from `0` computes `0 + (-0.0) === +0.0`, so `(< (/ 1.0 (+ -0.0)) 0.0)` and `(< (/ 1.0 (+ -0.0 -0.0 -0.0)) 0.0)` are `false` in both VM and tree evaluator (and `(+ -0.0 -0.0)` is `false` in the tree evaluator, while VM binary `Op.ADD` returns `true`!).
   - `effect-runner.ts` starts from `nums[0]`, so `(-0.0) + (-0.0) === -0.0` (`true` for 1-arg, 2-arg, and 3-arg).
2. **`(quot 7 0)` — Zero divisor error classification**:
   - `defaultBuiltins` (`builtins/arithmetic.ts`) checks `if (right === 0) throw new TypeCheckError("quot", "nonzero divisor", "0")` (division-by-zero error).
   - `effect-runner.ts` evaluates `formaInt(Math.trunc(7 / 0))` = `formaInt(Infinity)`, throwing `RangeError("Int outside the safe integer range")` (`int-range`), matching `effect-typescript.ts` (`__formaInt(Math.trunc(a / b))`) and pinned in `test/mechanics/backend-parity.test.ts` (`div-04-quot-by-zero` → `int-range`).
3. **`first` — Raw value / `nil` vs. `Option`**:
   - `defaultBuiltins`: `(first [10 20])` → `10`; `(first [])` → `null` (`nil`).
   - `effect-runner.ts` (and `checked-contract.ts`): `(first [10 20])` → `Option.some(10)`; `(first [])` → `Option.none()`. (Note: `builtin-schemes.ts` types `first` as `(List a) -> a`, so in Effect mode HM infers `Int` while `effect-runner` returns `Option.some(10)`!)
4. **`count` on records and `Map`s**:
   - `defaultBuiltins`: `(count {:a 1 :b 2})` → `2`; `(count {})` → `0`; `(count (: {"a" 1} (Map String Int)))` → `1`.
   - `effect-runner.ts`: `(args[0] as string | readonly unknown[]).length` → `undefined` (serialized to `null` on exit) for records and `Map`s, even though `infer-collections.ts` accepts `count` on records/maps! (Matches `effect-typescript.ts` emitting `.length`.)
5. **`empty?` on empty records and `Map`s**:
   - `defaultBuiltins`: `(empty? {})` → `true`; `(empty? (: {} (Map String Int)))` → `true`.
   - `effect-runner.ts`: `(args[0] as readonly unknown[]).length === 0` → `false` (`undefined === 0`), even though `infer-collections.ts` accepts `empty?` on records/maps! (Matches `effect-typescript.ts` emitting `.length === 0`.)
6. **`str` formatting on Floats and Keywords**:
   - `(str 2.0)`: Pure `"2."` vs. Effect `"2"`.
   - `(str -0.0)`: Pure `"-0."` vs. Effect `"0"`.
   - `(str (sqrt -1.0))`: Pure `"nan"` vs. Effect `"NaN"`.
   - `(str (/ 1.0 0.0))`: Pure `"inf"` vs. Effect `"Infinity"`.
   - `(str (/ -1.0 0.0))`: Pure `"-inf"` vs. Effect `"-Infinity"`.
   - `(str :admin)`: Pure `":admin"` vs. Effect `"admin"`.
   - Both agree on `nil` (`(str "a" nil "b")` → `"ab"`), `Int`, `Bool`, and `String`.
7. **`keys` on records**:
   - `defaultBuiltins`: `(keys {:a 1 :b 2})` → `[:a :b]` (`KKeyword` values with `:`).
   - `effect-runner.ts`: `(keys {:a 1 :b 2})` → `["a", "b"]` (bare strings).
   - Both agree on `(Map String V)` (`(keys (: {"a" 1 "b" 2} (Map String Int)))` → `["a", "b"]`).
8. **`some` — Name collision**:
   - `defaultBuiltins`: `(some pred coll)` returns the first truthy `(pred item)` or `null`.
   - `effect-runner.ts`: `(some x)` constructs `Option.some(x)`.
9. **`decode` — Name collision**:
   - `defaultBuiltins`: `(decode runtime-schema value)` validates/transforms against a `:schema/type` map.
   - `effect-runner.ts`: `(decode SchemaType value)` is an Effect combinator (currently stubbed to return raw value, tracked in `conformance/backend-parity/divergences.json`).
10. **Variadic arities in unchecked pure runtime vs. fixed arities in checked Effect**:
    - `defaultBuiltins` allows variadic `(= 1 1 1)`, `(concat [1] [2] [3])`, `(conj [1] 2 3)`, `(assoc m :a 1 :b 2)`, `(dissoc m :a :b)`, and 3-arg `(get m :k default)`. HM & `effect-runner` accept fixed binary/ternary arities only.
11. **`not` in unexpanded compile-time eval**:
    - Pure VM expands `(not x)` via `preludes/kernel.lisp` macro to `(if x false true)`. Unexpanded `evaluateCompileTimeExprs` fails with `Unbound symbol: not`. `effect-runner.ts` implements `not` as a builtin (`!isTruthy(x)`).

## Complete Builtin Matrix (157 Names)

Columns:
- **`defaultBuiltins`**: module in `packages/core/src/builtins/` (`+VM` = 2-arg inline opcode in `vm/compile-core.ts`)
- **`effect-runner`**: dispatch path in `mechanics/effect-runner.ts`
- **TS emission**: `checked-contract.ts` (`builtinEmissions` / `arithOp`) or special emission in `effect-typescript.ts`
- **HM scheme**: `builtin-schemes.ts` (`core`), `infer-effect.ts` (`effect`), `infer-collections.ts` (`coll`)
- **`KERNEL_BUILTINS`**: present in `kernel/builtins.ts`

| Name | `defaultBuiltins` | `effect-runner` | TS emission | HM scheme | `KERNEL_BUILTINS` | Notes / behavioural differences |
| --- | --- | --- | --- | --- | --- | --- |
| `!=` | `comparison` | `equality` | special TS (`!==` / `!__formaEq`) | `core` | yes | Structural + IEEE Float (`NaN != NaN` → `true`, `-0.0 != 0.0` → `false`). Shareable via `formaEquals`. |
| `*` | `arithmetic` (+VM) | `evalArithmetic` | `arithOp` (+`__formaInt`) | `core` | yes | Safe-Int checked, `-0 → 0` for Int; preserves `-0.0` for Float. Shareable. |
| `+` | `arithmetic` (+VM) | `evalArithmetic` | `arithOp` (+`__formaInt`) | `core` | yes | Differs on `(+ -0.0 -0.0 -0.0)` and tree-eval `(+ -0.0 -0.0)`: `arithmetic.ts` folds from `0` (`+0.0`) vs VM `Op.ADD` & `effect-runner` (`-0.0`). Shareable (preserve or record difference). |
| `-` | `arithmetic` (+VM) | `evalArithmetic` | `arithOp` (+`__formaInt`) | `core` | yes | Unary & n-ary; Int `-0 → 0`, Float preserves `-0.0`. Shareable. |
| `/` | `arithmetic` (+VM) | `evalArithmetic` + `evalBuiltin` | `arithOp` + `builtinEmissions` | `core` | yes | Always Float, IEEE division (`1/0 = Infinity`, `0/0 = NaN`), unary `(/ x)` returns `Float(x)`. Shareable. |
| `<` | `comparison` (+VM) | `evalBuiltin` | `builtinEmissions` | `core` | yes | IEEE numeric comparison (`NaN` → `false`). Shareable. |
| `<=` | `comparison` (+VM) | `evalBuiltin` | `builtinEmissions` | `core` | yes | IEEE numeric comparison (`-0.0 <= 0.0` → `true`, `NaN` → `false`). Shareable. |
| `=` | `comparison` (+VM) | `equality` | special TS (`===` / `__formaEq`) | `core` | yes | Structural + IEEE Float (`NaN = NaN` → `false`, `-0.0 = 0.0` → `true`, `2 = 2.0` → `true`). Pure accepts 2+ args; Effect is binary. Shareable via `formaEquals`. |
| `>` | `comparison` (+VM) | `evalBuiltin` | `builtinEmissions` | `core` | yes | IEEE numeric comparison. Shareable. |
| `>=` | `comparison` (+VM) | `evalBuiltin` | `builtinEmissions` | `core` | yes | IEEE numeric comparison. Shareable. |
| `Err` | `constructors` | — (aliased to `failure`) | — | `core` | yes | Pure `Map` constructor; Effect uses `Result.fail`. |
| `None` | — (`evalSym`/VM const) | `evalVar` (`Option.none()`) | — (aliased to `none`) | `core` | yes | Pure `Map([[":_tag","None"]])` vs Effect `Option.none()`. |
| `Ok` | `constructors` | — (aliased to `success`) | — | `core` | yes | Pure `Map` constructor; Effect uses `Result.succeed`. |
| `Option.None` | — (`evalSym`/VM const) | — (aliased to `none`) | — (aliased to `none`) | `core` | yes | Alias of `None`. |
| `Option.Some` | `constructors` | — (aliased to `some`) | — (aliased to `some`) | `core` | yes | Alias of `Some`. |
| `Result.Err` | `constructors` | — (aliased to `failure`) | — | `core` | yes | Alias of `Err`. |
| `Result.Ok` | `constructors` | — (aliased to `success`) | — | `core` | yes | Alias of `Ok`. |
| `Some` | `constructors` | — (aliased to `some`) | — (aliased to `some`) | `core` | yes | Pure `Map([[":_tag","Some"],[":value",x]])` vs Effect `Option.some(x)`. |
| `__dictionary` | `data` | — | — | — | — | Internal pure lowering helper for `KDictionary`. |
| `__float` | — (special + `Op.TO_FLOAT`) | — | — | — (core intrinsic) | yes | Coerces Int to boxed `KFloat` in pure runtime; no-op in Effect JS. |
| `__map-get` | `data` | — (aliased to `get`) | — | — | — | Internal pure lowering helper for computed map lookup. |
| `__not` | — | — | — | `core` | yes | Normalized HM name for `not`; not in runtime tables. |
| `__vector` | — | — | — | — (core intrinsic) | yes | Core HM intrinsic for vector literals. |
| `abs` | `arithmetic` | `evalBuiltin` | `builtinEmissions` (+`__formaInt`) | `core` | yes | Int checked (`-0 → 0`), Float native (`Math.abs(-0.0) = +0.0`). Shareable. |
| `and` | — (prelude macro) | `evalSpecial` | special TS (`&&`, 0-arg `true`) | — (special) | — | Short-circuiting special form/macro; not a strict builtin function. |
| `any?` | — | `evalBuiltin` | `builtinEmissions` | `effect` | — | Effect-only sync predicate search on lists (`xs.some`). |
| `apply` | `control` | — | — | — | — | Pure-only higher-order dynamic application. |
| `assert-valid` | `schema` | — | — | — | — | Pure runtime schema validation. |
| `assoc` | `data` | `assoc` | special TS (`{...o, k: v}`) | `effect` + `coll` | — | Representation differs (`Map`/`KDictionary` variadic vs plain object 3-arg). |
| `attribute-type` | — | — | — | `core` | yes | Host-provided declaration hook. |
| `boolean?` | `typecheck` | — | — | — | — | Pure runtime predicate. |
| `ceil` | `arithmetic` | `evalBuiltin` | `builtinEmissions` (+`__formaInt`) | `core` | yes | Checked Int (`-0 → 0`, range-checked). Shareable. |
| `concat` | `collections` | `evalBuiltin` | `builtinEmissions` | `core` | yes | Pure variadic (0+ lists), Effect binary (2 lists). Agree on 2 lists. Shareable. |
| `conj` | `collections` | `evalBuiltin` | `builtinEmissions` | `core` | yes | Pure 2+ args, Effect 2 args. Agree on 2 args. Shareable. |
| `contains` | — | — | — | `core` | yes | Legacy HM-only spelling (no runtime). |
| `contains?` | `data` (shadows `strings`) | — | — | `coll` | — | Pure-only (`Map`, `List`, `String`); Effect uses `includes?`. |
| `count` | `collections` | `evalBuiltin` | `builtinEmissions` | `core` + `coll` | yes | Agrees on `List` and `String` (UTF-16 code units). Differs on records/`Map`s: pure returns `size`, Effect returns `undefined` (`null`). Shareable for List/String or with explicit behaviour preserved. |
| `declaration-hole` | — | — | — | `core` | yes | Host-provided declaration hook. |
| `decode` | `schema` | `evalCombinator` | combinator TS (`Schema.decodeUnknownEffect`) | — (combinator) | — | Name collision: pure runtime schema decoder vs Effect combinator (stubbed in `effect-runner`). |
| `dissoc` | `data` | `evalBuiltin` | `builtinEmissions` (`Record.remove`) | `effect` + `coll` | — | Representation differs (`Map` variadic vs plain object 2-arg). |
| `distinct` | `collections` | — | — | — | — | Pure-only unchecked list deduplication. |
| `downcase` | — | `evalBuiltin` | `builtinEmissions` | `core` | yes | Missing from `defaultBuiltins` (pure has `lower`). Shares pure `.toLowerCase()` helper with `lower`. |
| `empty?` | `collections` | `evalBuiltin` | `builtinEmissions` | `effect` + `coll` | — | Agrees on `List` and `String`. Differs on empty records/`Map`s: pure returns `true`, Effect returns `false` (`{}.length === 0`). |
| `encode` | `schema` | — | — | — | — | Pure runtime schema encoder. |
| `ends-with` | — | — | — | `core` | yes | Legacy HM-only spelling (no runtime). |
| `ends-with?` | `strings` | `evalBuiltin` | `builtinEmissions` | `core` | yes | `s.endsWith(suffix)`. Shareable. |
| `every?` | `collections` | `evalBuiltin` | `builtinEmissions` | `effect` | — | Higher-order (`Effect.gen` apply in pure vs sync callback in Effect). Agree on lists. |
| `exponential` | — | `evalBuiltin` | `builtinEmissions` | `effect` | — | Effect-only (`Schedule.exponential`). |
| `fail` | `control` | — (IR node `Fail`) | — (IR node `Effect.fail`) | `core` | yes | Pure `(fail msg)` raises `FailError`; Effect `(fail err)` is a typed Effect IR node. |
| `filter` | `collections` | `evalBuiltin` | `builtinEmissions` | `core` | yes | Higher-order (`Effect.gen` apply in pure vs sync callback in Effect). Agree on lists. |
| `find` | — | `evalBuiltin` | `builtinEmissions` | `effect` | — | Effect-only (returns `Option.fromUndefinedOr`). |
| `first` | `collections` | `evalBuiltin` | `builtinEmissions` | `core` | yes | **Differs:** pure returns `coll[0] ?? null` (raw value / `nil`), Effect returns `Option.fromUndefinedOr(coll[0])`. |
| `fixed` | — | `evalBuiltin` | `builtinEmissions` | `effect` | — | Effect-only (`Schedule.fixed`). |
| `flat-map` | `collections` | — | — | — | — | Pure-only unchecked list flatMap. |
| `floor` | `arithmetic` | `evalBuiltin` | `builtinEmissions` (+`__formaInt`) | `core` | yes | Checked Int (`-0 → 0`, range-checked). Shareable. |
| `fn?` | `typecheck` | — | — | — | — | Pure runtime predicate. |
| `format` | `strings` | — | — | `core` | yes | Pure-only `{}` template substitution. |
| `gensym` | `macro` | — | — | — | — | Compile-time macro helper (uses `GensymScope`). |
| `get` | `data` | `get` | special TS (`Record.get` / property / `Option.fromUndefinedOr`) | — (special) | — | Representation differs (`Map`/`KDictionary`/List + default vs static `call.access` on plain objects). |
| `get-in` | `data` | — | — | — | — | Pure-only nested lookup. |
| `get-or-else` | — | `evalBuiltin` | `builtinEmissions` | `effect` | — | Effect-only (`Option.getOrElse`). |
| `group-by` | `collections` | — | — | — | — | Pure-only unchecked grouping into `Map`. |
| `has-key?` | — | `evalBuiltin` | `builtinEmissions` (`Record.has`) | `effect` | — | Effect-only plain-object own-key check (`Object.hasOwn`). |
| `id` | `data` | — | — | `core` | yes | Pure-only string-or-nil helper. |
| `includes?` | — | `evalBuiltin` | `builtinEmissions` (+`__formaEq`) | `effect` | — | Effect-only (String `.includes` or List structural `.some(deepEquals)`). Shares equality helper with `=`. |
| `index-of` | — | — | — | `core` | yes | Legacy HM-only spelling (no runtime). |
| `into` | `collections` | — | — | — | — | Pure-only pair-list to `Map`. |
| `is-boolean` | — | — | — | `core` | yes | Legacy HM-only spelling (pure has `boolean?`). |
| `is-list` | — | — | — | `core` | yes | Legacy HM-only spelling (pure has `list?`). |
| `is-map` | — | — | — | `core` | yes | Legacy HM-only spelling (pure has `map?`). |
| `is-nil` | — | — | — | `core` | yes | Legacy HM-only spelling (pure has `nil?`). |
| `is-none` | — | `evalBuiltin` | `builtinEmissions` | `effect` | — | Effect-only (`Option.isNone`). |
| `is-number` | — | — | — | `core` | yes | Legacy HM-only spelling (pure has `number?`). |
| `is-some` | — | `evalBuiltin` | `builtinEmissions` | `effect` | — | Effect-only (`Option.isSome`). |
| `is-string` | — | — | — | `core` | yes | Legacy HM-only spelling (pure has `string?`). |
| `jittered` | — | `evalBuiltin` | `builtinEmissions` | `effect` | — | Effect-only (`Schedule.jittered`). |
| `join` | — | `evalBuiltin` + `evalCombinator` | `builtinEmissions` + combinator TS (`Fiber.join`) | `core` | yes | Value position: `xs.join(sep)` (missing from `defaultBuiltins`). Effect position: `Fiber.join`. |
| `keys` | `data` | `evalBuiltin` | `builtinEmissions` (`Record.keys`) | `effect` + `coll` | — | Representation differs (`Map` keys mapped via `mapKeyValue`, returning `KKeyword` on records vs plain `Object.keys` strings). |
| `keyword` | `strings` | — | — | `core` | yes | Pure-only `KKeyword` constructor. |
| `keyword/name` | `meta` | — | — | `core` | yes | Pure-only keyword string extraction. |
| `keyword?` | `typecheck` | — | — | `core` | yes | Pure-only predicate. |
| `length` | — | — | — | `core` | yes | Legacy HM-only spelling (no runtime). |
| `list` | `collections` | — | — | — | — | Pure-only variadic list constructor. |
| `list?` | `typecheck` | — | — | — | — | Pure runtime predicate. |
| `lower` | `strings` | — | — | — | — | Pure-only spelling (Effect/HM use `downcase`). Shares `.toLowerCase()` helper with `downcase`. |
| `lowercase` | — | — | — | `core` | yes | Legacy HM-only spelling (no runtime). |
| `map` | `collections` | `evalBuiltin` | `builtinEmissions` | `core` | yes | Higher-order (`Effect.gen` apply in pure vs sync callback in Effect). Agree on lists. |
| `map?` | `typecheck` | — | — | — | — | Pure runtime predicate. |
| `max` | `arithmetic` | `evalArithmetic` | `arithOp` (+`__formaInt`) | `core` | yes | Safe-Int checked for Int; IEEE `Math.max` for Float (`-0.0` vs `+0.0` → `+0.0`, `NaN` → `NaN`). Shareable. |
| `merge` | `data` | — | — | `coll` | — | Pure-only map merge. |
| `meta` | `meta` | — | — | `core` | yes | Pure-only type-datum metadata lookup. |
| `meta/get` | `data` | — | — | `core` | yes | Pure-only alias of `get` for metadata hooks. |
| `millis` | — | `evalBuiltin` | `builtinEmissions` | `effect` | — | Effect-only (`Duration.millis`). |
| `min` | `arithmetic` | `evalArithmetic` | `arithOp` (+`__formaInt`) | `core` | yes | Safe-Int checked for Int; IEEE `Math.min` for Float (`-0.0` vs `+0.0` → `-0.0`, `NaN` → `NaN`). Shareable. |
| `minutes` | — | `evalBuiltin` | `builtinEmissions` | `effect` | — | Effect-only (`Duration.minutes`). |
| `mod` | `arithmetic` (+VM) | `evalBuiltin` | `builtinEmissions` (overridden by `__formaMod`) | `core` | yes | Int-only, nonzero divisor, JS `%` (dividend sign), `-0 → 0`. Shareable. |
| `nil?` | `typecheck` | — | — | — | — | Pure runtime predicate. |
| `none` | — | `evalVar` (`Option.none()`) | special TS (`Option.none()`) | — (aliased from `None`) | — | Lowercase Effect alias for `None`. |
| `not` | — (prelude macro) | `evalBuiltin` | `builtinEmissions` | `effect` | — | Prelude macro in pure VM (`(if x false true)`); builtin `!isTruthy(x)` in Effect. |
| `nth` | `collections` | — | — | `core` | yes | Pure-only list indexing (returns `null` out of bounds). |
| `number?` | `typecheck` | — | — | — | — | Pure runtime predicate. |
| `or` | — (prelude macro) | `evalSpecial` | special TS (`\|\|`, 0-arg `undefined`) | — (special) | — | Short-circuiting special form/macro; not a strict builtin function. |
| `path` | `data` | — | — | — | — | Pure-only variadic path access. |
| `pipe` | `control` | — | — | — | — | Pure-only function pipeline. |
| `pow` | — | — | — | `core` | yes | Legacy HM-only spelling (no runtime). |
| `quot` | `arithmetic` | `evalBuiltin` | `builtinEmissions` (+`__formaInt`) | `core` | yes | **Differs on zero divisor:** pure throws `nonzero divisor` (`div-zero`); Effect evaluates `formaInt(Math.trunc(a / 0))` → `safe integer range` (`int-range`), pinned in `backend-parity.test.ts`. Agree on all nonzero divisors. |
| `recurs` | — | `evalBuiltin` | `builtinEmissions` | `effect` | — | Effect-only (`Schedule.recurs`). |
| `reduce` | `collections` | `evalBuiltin` | `builtinEmissions` | `core` | yes | Higher-order (`Effect.gen` apply in pure vs sync callback in Effect). Agree on lists. |
| `replace` | — | — | — | `core` | yes | Legacy HM-only spelling (no runtime). |
| `rest` | `collections` | — | — | `core` | yes | Pure-only list tail (`coll.slice(1)`). |
| `reverse` | `collections` | `evalBuiltin` | `builtinEmissions` | `core` | yes | `[...coll].reverse()`. Shareable. |
| `round` | `arithmetic` | `evalBuiltin` | `builtinEmissions` (+`__formaInt`) | `core` | yes | Checked Int `Math.floor(x + 0.5)` (round half toward `+Infinity`, `-0 → 0`). Shareable. |
| `schema/any` | `schema` | — | — | — | — | Pure runtime schema constructor. |
| `schema/boolean` | `schema` | — | — | — | — | Pure runtime schema constructor. |
| `schema/list` | `schema` | — | — | — | — | Pure runtime schema constructor. |
| `schema/literal` | `schema` | — | — | — | — | Pure runtime schema constructor. |
| `schema/map` | `schema` | — | — | — | — | Pure runtime schema constructor. |
| `schema/nil` | `schema` | — | — | — | — | Pure runtime schema constructor. |
| `schema/number` | `schema` | — | — | — | — | Pure runtime schema constructor. |
| `schema/optional` | `schema` | — | — | — | — | Pure runtime schema constructor. |
| `schema/strict` | `schema` | — | — | — | — | Pure runtime schema constructor. |
| `schema/string` | `schema` | — | — | — | — | Pure runtime schema constructor. |
| `schema/transform` | `schema` | — | — | — | — | Pure runtime schema constructor. |
| `seconds` | — | `evalBuiltin` | `builtinEmissions` | `effect` | — | Effect-only (`Duration.seconds`). |
| `select-keys` | `data` | — | — | `coll` | — | Pure-only map key projection. |
| `sexpr-items` | `macro` | — | — | — | — | Compile-time macro syntax helper. |
| `sexpr-list?` | `macro` | — | — | — | — | Compile-time macro syntax helper. |
| `sexpr-sym-name` | `macro` | — | — | — | — | Compile-time macro syntax helper. |
| `sexpr-vector?` | `macro` | — | — | — | — | Compile-time macro syntax helper. |
| `some` | `collections` | `evalSpecial` (`Option.some`) | special TS (`Option.some`) | — (aliased from `Some`) | — | **Name collision:** pure predicate search `(some pred coll)` vs Effect Option constructor `(some x)`. |
| `sort-by` | `collections` | — | — | — | — | Pure-only unchecked list sort. |
| `spaced` | — | `evalBuiltin` | `builtinEmissions` | `effect` | — | Effect-only (`Schedule.spaced`). |
| `split` | `strings` | `evalBuiltin` | `builtinEmissions` | `core` | yes | `s.split(sep)`. Shareable. |
| `sqrt` | `arithmetic` | `evalBuiltin` | `builtinEmissions` | `core` | yes | `Math.sqrt(x)` → Float. Shareable. |
| `starts-with` | — | — | — | `core` | yes | Legacy HM-only spelling (no runtime). |
| `starts-with?` | `strings` | `evalBuiltin` | `builtinEmissions` | `core` | yes | `s.startsWith(prefix)`. Shareable. |
| `str` | `strings` | `evalSpecial` | special TS (template literal) | `core` | yes | **Differs** on Floats (`"2."`/`"-0."`/`"nan"`/`"inf"` vs `"2"`/`"0"`/`"NaN"`/`"Infinity"`) and Keywords (`":admin"` vs `"admin"`). Agrees on `nil` (`""`), `Int`, `Bool`, `String`. |
| `string?` | `typecheck` | — | — | — | — | Pure runtime predicate. |
| `subs` | — | — | — | `core` | yes | Legacy HM-only spelling (no runtime). |
| `subset-match?` | `data` | — | — | `core` | yes | Pure-only structural subset match. |
| `substring` | — | — | — | `core` | yes | Legacy HM-only spelling (no runtime). |
| `succeed` | — | IR node `Succeed` | IR node `Effect.succeed` | — (core intrinsic) | yes | Core Effect pure constructor. |
| `sum` | — | `evalBuiltin` | `builtinEmissions` (+`__formaInt`) | `effect` | — | Effect-only numeric list sum (`xs.reduce((a, b) => a + b, 0)`, final `formaInt` when Int). |
| `sym` | `strings` | — | — | `core` | yes | Pure-only `KSymbol` constructor. |
| `symbol?` | `typecheck` | — | — | `core` | yes | Pure-only predicate. |
| `syntax-error` | `macro` | — | — | — | — | Compile-time macro error helper. |
| `to-string` | — | `evalBuiltin` | `builtinEmissions` | `effect` | — | Effect-only (`String(x)`; note `(to-string nil)` → `"undefined"`). |
| `trim` | `strings` | `evalBuiltin` | `builtinEmissions` | `core` | yes | `s.trim()`. Shareable. |
| `type` | — | — | — | `core` | yes | Legacy HM-only spelling (no runtime). |
| `type/base` | `meta` | — | — | `core` | yes | Pure-only type-datum helper. |
| `type/kind` | — | — | — | `core` | yes | Host-provided declaration hook. |
| `type/metadata` | `meta` | — | — | — | — | Pure-only type-datum metadata map. |
| `upcase` | — | `evalBuiltin` | `builtinEmissions` | `core` | yes | Missing from `defaultBuiltins` (pure has `upper`). Shares pure `.toUpperCase()` helper with `upper`. |
| `upper` | `strings` | — | — | — | — | Pure-only spelling (Effect/HM use `upcase`). Shares `.toUpperCase()` helper with `upcase`. |
| `uppercase` | — | — | — | `core` | yes | Legacy HM-only spelling (no runtime). |
| `validate` | `schema` | — | — | — | — | Pure runtime schema validation. |
| `vals` | `data` | `evalBuiltin` | `builtinEmissions` (`Record.values`) | `effect` + `coll` | — | Representation differs (`Map.values()` vs `Object.values()`), though produces identical arrays for matching entries. |

### Effect-Only Combinators and Stream Operations (Outside the Pure Builtin Table)

These appear only in `effect-runner.ts` (`evalCombinator` / `evalStream`), `effect-typescript.ts` (`combinator` / `streamCall`), and `type/infer-effect.ts` (`EFFECT_COMBINATORS`), and have no pure counterpart (except the two name collisions `decode` and `join` listed above):

- **Effect combinators (27):** `acquire-release`, `add-finalizer`, `all`, `config`, `decode`, `ensuring`, `for-each`, `fork`, `interrupt`, `join`, `log`, `map-error`, `option`, `or-die`, `or-else-succeed`, `provide`, `race`, `ref-get`, `ref-make`, `ref-set`, `ref-update`, `repeat`, `result`, `retry`, `scoped`, `sleep`, `timeout`.
- **Stream operations (9):** `stream-filter`, `stream-map`, `stream-map-effect`, `stream-of`, `stream-range`, `stream-run-collect`, `stream-run-fold`, `stream-run-for-each`, `stream-take`.
- **Layer combinators (3):** `layer-merge`, `layer-provide`, `layer-provide-merge`.
