# RFC 0040: One runtime representation for Forma values

| | |
| --- | --- |
| Status | Proposed |
| Created | 2026-12-30 |
| Related | [RFC 0016](./0016-host-call-journals.md), [RFC 0022 (effect hosts)](./0022-effect-hosts.md), [RFC 0029](./0029-content-addressed-codebase-store.md), [RFC 0030](./0030-open-polymorphic-variants.md), [RFC 0036](./0036-direction-one-checked-core.md), [RFC 0037](./0037-target-manifests-and-conformance.md), [RFC 0038](./0038-fail-closed-kernel.md), [RFC 0039](./0039-flow-and-linearity-soundness.md) |
| Scope | Data values in the compile-time evaluator, bytecode VM, Effect interpreter and generated Effect TypeScript; their boundaries with syntax, hosts, schemas and stored evidence |
| Direction | Share data constructors, eliminators and predicates over JavaScript values. Preserve distinctions that a program can observe. Erase a tag only where checked code can recover it. |

## Summary

Adopt **C**. Give all four paths the same data contract: plain objects for records and dictionaries, arrays for lists, Effect `Option` and `Result`, and explicit evidence for distinctions such as `:red` versus `"red"` and `2.0` versus `2`. Keep syntax, closures and live Effect resources with the engines that know how to run them. Emit ordinary TypeScript against `effect`, with local helpers only where JavaScript would produce the wrong answer.

The test for sharing is whether a value can pass from one interpreter to another and through the same `keys`, `first`, `match` or `=` without a tree conversion. The test for erasure is whether putting the value in a polymorphic list, calling a service, then observing it still gives the specified answer. A JSON comparison alone cannot establish either property.

This is a design proposal. **The throwaway prototype is not included in this repository.** No runtime, public signature, prelude, fixture expectation or earlier RFC status changes here.

## Motivation and measured evidence

At `44a26979`, [the builtin inventory](../../packages/core/src/builtins/INVENTORY.md) and [the shared table](../../packages/core/src/builtins/shared.ts) give us a useful dividing line. The tree evaluator and VM already share `defaultBuiltins`. The Effect interpreter delegates 37 names to `sharedBuiltins`; its 23 inline exceptions are six higher-order list operations, four Option operations, four record operations, eight duration/schedule constructors and `to-string`. `get`, `assoc`, `str`, constructor aliases, special forms and Effect combinators have additional dispatch paths. Moving the 23 switch arms into another file would leave those paths intact.

The [agreement suite](../../packages/core/test/builtins/interpreter-agreement.test.ts) has 141 expression cases and zero declared differences. Its observation maps `:x` to `"x"`, strips map labels, converts non-finite numbers to `null` and folds signed zero. [Backend parity](../../conformance/backend-parity/README.md) currently has 91 programs, 90 agreements and one declared `rec-depth-05-mutual` stack-depth divergence. Its two sides also project to JSON. The figures and `decode` gap recorded in RFC 0037 describe an earlier revision.

### What runs today

I expanded each pure probe once per path and called `evaluateCompileTimeExprs` and `evaluateExpandedExprs` with the default builtins. I checked `Type.inferSource` separately. For Effect I elaborated `(: main (Effect T [] [])) (define main (succeed EXPR))` or used a complete program, captured the exit **before** the runner's `toJsonValue`, and transpiled and executed the generated module with `Effect.runPromiseExit`. A transpiled result below does not imply that `tsc --strict` accepted the output. I checked selected modules separately. Rows for unsupported values describe source restrictions; a type spelling alone is not evidence for a runtime constructor.

| Value | Tree evaluator | Bytecode VM | Effect interpreter | Generated Effect TypeScript |
| --- | --- | --- | --- | --- |
| Int | Safe JS `number`, integer zero normalized to `+0` | Same; also inline arithmetic | `number`, checked when result is Int | `number`, `__formaInt` on checked results |
| Float | `KFloat(value)`, including integral floats, `-0`, infinities and NaN | Same, including `TO_FLOAT` | JS `number`; static result type selects arithmetic | `number`; `2.0` and `2` can both emit `2` |
| String | JS string, UTF-16 | Same | Same | `string` |
| Bool | JS boolean | Same | Same | `boolean` |
| `nil` / Unit | `null` | `null`; `undefined` also signals unbound globals | `undefined` for `nil`, projects to `null` | `void` / `undefined`; schema `Null` is separate |
| Keyword | Interned frozen `KKeyword`, name `":a"` | Same constant, different instance dispatch below | Bare `"a"` | Bare string literal; a `Keyword` annotation can leave an unresolved TS name |
| Symbol / quoted data | Frozen `KSymbol("foo")`; quote recursively produces data; quasiquote can produce `KSExpr` with source | Same quoted data and `QUASIQUOTE`; no macro execution required | No general runtime symbol/syntax type | No corresponding emission |
| List / vector | JS array of `KValue`; quoted lists and vectors both become arrays | Arrays, `MAKE_LIST` freezes literals | JS array | `ReadonlyArray<A>` / array literal |
| Record | `Map<string,KValue>` with encoded labels | Same via `MAKE_MAP` | Ordinary object with bare fields | Object literal, property access, spread; classes use `new` |
| Map, including non-string keys | `KDictionary extends Map` for typed dictionaries; encoded keyword, string, quoted-symbol keys in dynamic maps | Same | Object with property keys, checked key domain erased | `Readonly` record/partial finite record, `Record.get` etc. from Effect |
| Set | `SSet` rejected as runtime data | Rejected before emission | HM projection groups `Set` with arrays; no distinct set construction | No `Set` semantics or general literal emission |
| Option | `Map` with `:_tag "Some"` and `:value`, or just `:_tag "None"` | Same; `None` constant | Effect v4 `Option.some(x)` / `Option.none()` | `Option.Option<A>` and the same library constructors |
| Result | `Map` tagged `"Ok"` / `"Err"`, payload `:value` | Same | `result` runs `Effect.result`: `Success.success` / `Failure.failure`; direct constructors have a gap below | `Result.Result<A,E>`, `Effect.result`, `Result.match`; same direct-call gap |
| Tagged variants | Constructor spec + map; discriminator defaults to `:_tag`, record payload flattened, `:value` or `:values` otherwise | Same lowered definitions and matcher | Tagged objects; direct constructor path uses `_tag`, flattened object or `value` | Tagged object literal or generated constructor; schema/match can carry a custom discriminator |
| Function / closure | `KFn` with params, body and lexical `Env` | `KFn` wrapper carrying symbol-keyed `VMClosureData` (chunk, upvalues, scope) and `apply` | Synchronous JS closure or operation returning an Effect | Function declaration / arrow, typed parameters and result |
| Builtin | `KBuiltin` by name; implementation returns `Effect<KValue,KernelError>` | Same registry, `CALL_BUILTIN`, plus ten binary fast paths | Checked overload or arithmetic dispatch; lifted JS function in value position | Operator, inline expression, library call or lifted arrow |
| Ref | No language Ref | Same | Effect `Ref`, e.g. `ref-make` | `Ref.Ref<A>` and `Ref` operations |
| Errors | Declared error constructor adds `:_tag` to map; `fail` raises `FailError` | Same; VM faults also use kernel errors | Typed failure with tagged payload; defects and interruption separate | `Schema.TaggedError` instance in failure channel; thrown exceptions become defects |
| Effects | Evaluator uses Effect internally; no first-class mechanics execution | Same | Live `Effect`, `Layer`, `Fiber`, service contexts | `Effect.Effect<A,E,R>` and native library handles |
| Streams | No stream value | Same | Live Effect `Stream` | `Stream.Stream` and library calls |
| Schemas | Runtime maps, e.g. `{:schema/type "string"}`, possibly containing transforms | Same | Cached live `Schema` codecs from declarations | Schema definitions, `Schema.Class`, `Schema.decodeUnknownEffect` |
| Durations / schedules | No `seconds` or `recurs` builtin | Same | `Duration.millis` etc., `Schedule.recurs` etc. | Library `Duration` and `Schedule` constructors |
| Bytes | No dedicated `KValue` case | Same | `Uint8Array`, `Schema.Uint8Array` | `Uint8Array`, same codec |
| Dates (`DateTime`) | No dedicated `KValue` case | Same | JS `Date`, `Schema.Date` | `Date`, same codec |

**Source trail** (relative to `packages/core/src/`):

- [Values](../../packages/core/src/evaluator/types.ts), [tree literals and calls](../../packages/core/src/evaluator/eval-core.ts), [VM compilation](../../packages/core/src/vm/compile-core.ts), [execution](../../packages/core/src/vm/vm.ts), [match](../../packages/core/src/evaluator/match.ts), [destructuring](../../packages/core/src/evaluator/destructure.ts), [constructors and computed access](../../packages/core/src/surface/core.ts) and [map builtins](../../packages/core/src/builtins/data.ts). The VM specializes unshadowed binary `+ - * / mod = < > <= >=`. A change confined to the builtin registry misses these.
- [Effect execution](../../packages/core/src/mechanics/effect-runner.ts) (`evalValue`, `evalApplication`, `evalBuiltin`, `evalCombinator`, `buildRuntimeSchema`, `matchPattern`), [checked emissions](../../packages/core/src/mechanics/checked-contract.ts), [TypeScript generation](../../packages/core/src/mechanics/effect-typescript.ts), [schema generation](../../packages/core/src/mechanics/effect-schema.ts) and [HM projection](../../packages/core/src/mechanics/hm-projection.ts). Check [surface normalization](../../packages/core/src/surface/effect.ts) before treating an internal spelling as a public builtin.

### Where the distinction is observable

1. **Numbers and dispatch.** `(= 2 2.0)` is true everywhere; `(match 2.0 2 true _ false)` is false in both pure engines and true on both Effect paths. Defining `(typeclass (Show a) (: show (-> a String)))` with `(instance (Show Float) (define show [x] "F"))` and analogous `Int` and `Keyword` instances gave `"F"` and `"I"` for `2.0` and `2` in both pure engines. `(show :x)` gave `"K"` in the [tree dispatcher](../../packages/core/src/evaluator/instances.ts) and `No instance of Show for Unknown` in the VM. Recovering Float with `Number.isInteger` cannot work. `printKValue` prints `2.0`; `(str 2.0)` and `(format "{}" 2.0)` produce `"2."` in pure code.
2. **Dynamic capability.** `(type 2.0)` infers `String` but is unbound in both pure engines. `type` and legacy `is-number` etc. in [the contracts](../../packages/core/src/builtins/contracts.ts) do not provide runtime reflection. Pure `keyword?`, `symbol?`, `string?`, `number?`, `boolean?`, `list?`, `map?`, `fn?`, `nil?` exist; several lack ordinary HM schemes. `(keyword? :x)` infers `Bool` and runs in pure code; the Effect runner and generator hit an unchecked application. The [kernel table](../../packages/core/src/kernel/builtins.ts) supplies signatures only.
3. **Syntax.** `'(foo :x 2.0)` prints `[foo :x 2.0]` as data. Macro arguments, by contrast, retain syntax, list/vector identity, locations and origins through `KSExpr`, quasiquotation, unquote/splice and `kValueToSExpr`. `KMacro`, `KMeta`, `gensym` scope and type-datum hooks need those capabilities during expansion, before a type witness necessarily exists. Raw compile-time `(not true)` is unbound; after kernel expansion both pure paths return `false`.
4. **Keys.** `(keys {:x 1 "x" 2 ":x" 3 'x 4})` in unchecked pure evaluation gives `[:x "x" ":x" x]`. `mapKey` uses `:x`, `x`, `\0str::x`, `\0sym:x`. `(get {:x 1} :x)` gives `1`, `(get {:x 1} "x")` gives `nil`, and `(let [r {:x 1} k :x] (get r k))` gives `Some(1)` via `__map-get`. Typed keys are String, string brands or finite keyword/string literals; `(Map Int Int)` is rejected, and numeric literal keys fail pure evaluation. `(: {:red 1} (Map :red Int))` really produces a dictionary versus `{red: 1}`. `(keys {"9" 1 "1" 2})` yields `["9" "1"]` versus `["1" "9"]`; `(count {:__proto__ 2})` yields `1` versus `0`. Both Effect paths agree on the wrong field count.
5. **Constructors and errors.** `(Some nil)` is a present value, including `Option.some(undefined)` in Effect. In unchecked pure code `(= (Some 1) {:_tag "Some" :value 1})` is true and matching the record as `Some` binds `1`. `(Ok 1)` and `(Err "bad")` work in pure code. In annotated Effect probes the rewrites to `success` and `failure` reached unchecked applications in the runner and generator; `(result (succeed 1))` really returned a native `Success`. For `(type Status (Tagged (Ready {:message String}) Empty))`, `(Status.Ready {:message "ok"})` yielded a tagged map versus `{_tag:"Ready", message:"ok"}`. `fail-01` preserves `Missing` and its fields across the two failure channels.
6. **Live values.** Probes returned a Ref from `ref-make`, a stream from `stream-of`, a duration from `(seconds 1)` and a schedule from `(recurs 3)` on both Effect paths. I supplied `Data.read` as a mock and as a hand-written `Effect.provideService` implementation, then ran `decode` against `(type Blob {:bytes Bytes :date DateTime})`. Both raw results contained a `Uint8Array` and a `Date`. The runner's exit JSON was `{"bytes":{"0":1,"1":2},"date":"1970-01-01T00:00:00.000Z"}`. `decode-05` rejects strings for those fields. `decode-06` returns **true** for its `map-bad-key` probe on both backends; agreement alone does not imply excess-key rejection.

## Design

### The shared data contract (C)

Put a browser-safe value module below `builtins/`, `evaluator/`, `vm/` and `mechanics/`. It may depend on `effect` (already a peer); it must not import the checker, evaluator, Node or a target. Its inputs are *values* and small descriptions of known types, never mutable inference nodes. `KValue` becomes the pure engine's union of data and its own opaque handles. One open data representation is mandatory. A checked specialization may omit a tag only when every possible observer has the missing information.

| Data | Shared representation and operations | Legal specialization |
| --- | --- | --- |
| Int, Float | `int(n)` checks every integer step, normalizes `-0`; dynamic `float(n)` is a branded box, including integral floats. `numberValue`, `numericKind`, `renderFloat` and numeric comparison are common. | Both payloads are JS numbers in checked monomorphic code. Select the operation from the result type, carry promotion explicitly and rebox at loss of evidence. |
| String, Bool, Unit, Null | JS string, boolean, `undefined` for Unit, `null` for schema Null. Use a private `UNBOUND` sentinel and presence checks for slots and fields. | `void` at Effect boundaries. Convert legacy pure `null` for nil at the compatibility boundary. Reject ambiguous untyped imports. |
| Keyword, Symbol | Interned immutable keyword with colon-bearing name; immutable symbol with spelling. Private brand or constructor identity, never just a user `_tag`. `keyword`, `symbol`, `name`, `isKeyword`, `isSymbol`. | A proven keyword can travel as a bare string with its kind in the checked descriptor. No erasure of a mixed keyword/string choice with overlapping spellings. Symbols remain data in the pure subset. |
| List | Dense readonly JS array, including present Unit. `first` uses length; `find` uses a found index. | Native array operations with the language's arity, order and equality. |
| Record, Map | Readonly own data properties on an ordinary object, plus layout information when required below. `record`, `dictionary`, `lookup`, `assoc`, `dissoc`, `entries`, `has`, `isRecord`, `isDictionary`. | Ordinary TS object and `Readonly<Record<string,V>>` or partial finite record where keys are injective. Direct `.x` only for proven present fields. |
| Option, Result | Effect v4 `Option.Option<A>` and `Result.Result<A,E>`. Use library constructors, guards and folds. Map `Some/None`, `Ok/Err` at the language edge. | Identical library values; `Some(None)` and `Some(Unit)` must survive. |
| Variants, classes, declared errors | A descriptor specifies discriminator, constructor, payload shape and field order. Store ordinary tagged fields; use that descriptor in construction, match and codecs. Reject conflicting payload labels. | Emit discriminated unions, `Schema.Class` or `Schema.TaggedError`; read the declared fields, ignore JS prototype/stack. |
| Bytes, DateTime | `Uint8Array`, valid `Date` in supported domains. Copy mutable inputs/outputs at untrusted boundaries. | Native codecs; no new pure literals. |
| Set | Unsupported as a distinct value. Diagnose before execution or emission. | No array approximation promised. |

**What stays separate.** `KSExpr`, `KMacro`, `KMeta`, syntax origins and the reader stay on the compilation side. A tree closure owns its environment; a VM closure owns upvalues and its step counter. A builtin is a reference to a resolved operation. The pure driver calls `apply` and propagates `KernelError`; the Effect interpreter invokes a JS function synchronously for pure callbacks. `Effect`, `Ref`, `Fiber`, `Layer`, `Stream`, `Duration`, `Schedule` and live codecs keep their library representation and lifetime. `fail` in a pure evaluation still raises a kernel error; a typed failure, defect and interruption remain different exits. No library handle becomes data by having enumerable fields.

### Labels, fields and equality

Use logical labels `(kind, spelling)`. The common case `{:a 1 :b 2}` is `{a:1,b:2}` with implicit keyword labels. For a typed String dictionary the same property spellings denote strings. Carry the dictionary bit and key kind in the checked descriptor, or attach them to the dynamic value. An exceptional layout records the ordered logical labels and their physical properties: string/symbol or mixed labels in open records, ambiguous names, and integer-index names whose JS enumeration would reorder them. A per-runtime `WeakMap` keyed by the object sufficed for the experiment. In production attach a private non-enumerable symbol to exceptional values so passing the object between engines does not require sharing a registry. Keep this out of serialized IR.

- Start with the bare property name. Reserve NUL-prefixed storage for escaped labels; on collision or reserved input use `NUL + mapKey(label)` with the existing injective encoding. For example `:x` then `"x"` use `x` then `\0x`. Never expose an escaped property to a service or to JSON. Recompute the layout on copy. Use own data definitions (including `["__proto__"]`) and `Object.hasOwn`; inherited `constructor` is absent. Support `toString` as a field. A bare spread is safe only when the result still has the default layout.
- Evaluate key/value pairs once in source order. Replacement keeps position; deletion followed by insertion appends. `keys` and `vals` are projections of one traversal. Equality ignores order. A field read, optional-field read and dictionary lookup are three checked operations. The last two test **presence**, including a present `undefined`. Keep the `__map-get` distinction on the unchecked path. Invalid keys fail at the source span; never coerce arbitrary objects with `String`.
- Define `=` recursively on data, with `2 = 2.0`, `-0.0 = 0.0`, and `NaN != NaN` even under aliases, arrays, fields and `Some`. Compare keyword/symbol kind and name, arrays pointwise, maps by logical label and value, choices by constructor and payload, bytes by content and dates by epoch millisecond. No identity shortcut that hides nested NaN. A value with `:_tag "KFloat"` is still a record. Reuse the comparator for VM `EQ`, `includes?`, `contains?` and repeated pattern bindings. **Literal patterns** retain numeric kind, unlike `=`. Make both dispatchers recognize Keyword. Do not add structural traversal of functions, mutable handles or cyclic host objects.
- `formaEquals` today has both `Map` and object paths, a tag-name heuristic and a recursive NaN guard. Generated `__formaEq` uses `Equal.equals` plus `__formaHasNaN`. The prototype demonstrated that delegating exceptional records to plain object equality loses key kind. Specialize equality for ordinary checked shapes only; otherwise emit the matching logical traversal. Treat unsupported host inputs as boundary errors.

### Checked code, services and generation

Treat the type as evidence at an **operation**. A checked `Float -> String` can format `n` as Float even when `n === 2`. A function over `a` that stores a value in an unknown slot must pass a kind descriptor or store the tagged value before widening. Preserve witnesses recursively for lists, open rows, unions and returned callbacks. A service returning plain `2` at `Int | Float` cannot communicate which alternative produced it. Require a discriminated codec or issue a located unsupported-boundary diagnostic. Never infer by integrality, a leading colon or a user `_tag`. This fits RFC 0037's proposed typed IR; the current checked call and type tables can supply evidence first. RFC 0038's independent kernel still checks signatures and coercions.

For example, a checked hand-written service can continue to implement `read(id: number): Effect.Effect<{ readonly score: number; readonly nick: Option.Option<string> }, Missing>`. The descriptor can say that `score` is Float. Pass the object directly until an operation needs that evidence. Check integer range at foreign ingress, convert only fields that need it, and require explicit codecs for lossy cases. Apply the same rules to runner mocks, generated services, callbacks, `Ref` writes/reads and stream elements. Keep errors on the declared error channel. Do not walk a fiber or proxy a service through JSON.

Generated modules import only the Effect modules already justified by the program. The generator lowers the same operations to expressions or small local helpers; it need not import the interpreter or ship a representation package. For example:

```ts
const first = <A>(xs: readonly A[]): Option.Option<A> =>
  xs.length === 0 ? Option.none() : Option.some(xs[0]!)

const update = (p: Point, x: number): Point => ({ ...p, x })
const lookup = (m: Readonly<Record<string, number>>, k: string) =>
  Object.hasOwn(m, k) ? Option.some(m[k]!) : Option.none()
```

Evaluate receivers and arguments once, left to right, including default expressions. A native `.map(f)` passes index and array too; use `xs.map(x => f(x))` when the extra arguments are observable. Share traversal, short-circuit and accumulator rules via a loop that requests calls, with separate synchronous and Effect drivers. Preserve cancellation, step budgets and error locations. Keep a specialized loop if the driver overhead fails the performance gate.

### Decisions for maintainers

These are proposed language choices, independent of swapping storage. Each observable change needs a fixture with an expected value or diagnostic, beyond two engines agreeing.

| Question | Today, with a witness | Recommendation and migration |
| --- | --- | --- |
| `first` | `(first [10 20])` → `10` pure, `Some(10)` Effect; empty → `nil` / `None`; `[nil]` → `nil` / `None`. HM and `kernel/builtins.ts` say `List<a> -> a`; checked emission says Option. An Effect `Int` annotation elaborates but the TS fails `TS2322`; `Option Int` is rejected by HM. | **`List<a> -> Option<a>`**, by length. `[nil]` → `Some(nil)`. Supply `first-or-nil` for unchecked expansion, migrate macros **before** changing `first`, and use `match` or `get-or-else` in checked callers. Change HM, kernel, overload, interpreter and generator together. |
| `str` | For `2.0`, `-0.0`, NaN, positive and negative infinity, `:admin`: pure `"2."`, `"-0."`, `"nan"`, `"inf"`, `"-inf"`, `":admin"`; Effect `"2"`, `"0"`, `"NaN"`, `"Infinity"`, `"-Infinity"`, `"admin"`. `(str "a" nil "b")` → `"ab"` in both. | **Pure scalar spellings**, including empty Unit. `to-string` is unary `str` (`nil`: `"undefined"` → `""` in Effect). Keep source printing separate (`2.0`, `nil`, quoted strings). Specify composite display explicitly before flipping it: recommend source-style data, e.g. `(str {:a 1})` → `"{:a 1}"` instead of `"[object Map]"` / `"[object Object]"`; keep handles opaque. Review disclosure of fields under RFC 0039. |
| `keys` | `(keys {:a 1 :b 2})` → `[:a :b]` / `["a" "b"]`; `(str (keys {:a 1 :b 2}))` → `":a,:b"` / `"a,b"`. `(Map String Int)` gives strings on both. | **Preserve label kind and insertion order**. Use the field-label union or `List<K>` as in `type/infer-collections.ts`; replace the blanket `List<String>` emission contract. `(List Keyword)` on the probe emitted an undeclared TS `Keyword` (`TS2304`). Use bare strings only when the witness survives. Use explicit name extraction at string consumers. |
| `some` | Pure `(some (fn [x] x) [0 3])` → `0`, no truthy result → `nil`. Effect internally constructs `some(x)`, but authored `(some 1)` failed HM; `(Some 1)` works. | **`Some` / `Option.Some` for construction; `some` for predicate search** in unchecked code. Resolve to distinct internal operation IDs before rewriting. Never dispatch on runtime arity to guess intent. Offer typed `find`/`any?` for item/boolean search; neither returns the predicate's first truthy result. |
| `decode` | `(decode (schema/string) "x")` → `"x"` pure; `2` raises validation failure. `(decode Blob b)` uses a declaration and returns an Effect that can fail with `SchemaError`. | **Reserve `decode` for declared codecs**, name the dynamic operation `schema/decode`; retain the old pure alias with a migration diagnostic for one release. Keep runtime transforms and typed codecs distinct. Check schema kind before stripping/reapplying witnesses. No implicit JSON round-trip. |
| Variadic extras | Unchecked `(= 1 1 1)` → `true`, `(concat [1] [2] [3])` and `(conj [1] 2 3)` → `[1 2 3]`, `(get {:a 1} :a 0)` → `1`; checked probes reject them. Pure HM even accepts multi-pair `assoc` and multi-key `dissoc` where Effect rejects them. | **One fixed checked arity per existing operation** on both paths; preserve unchecked conveniences for macros. Migrate checked updates to nested calls, use Option elimination for defaults. If adding checked sugar later, evaluate arguments once into temporaries before folding. Keep already shared variadic arithmetic. |

Additional decisions: make `get-or-else` a strict ordinary call. `(get-or-else (Some 4) (quot 1 0))` currently defects in the runner and gives `4` in generated TS via a lazy thunk; both should report division by zero. For lazy recovery use `match`. Make `Option` and `Result` genuine choices: `(map? (Some 4))` and equality with a forged record change from `true` to `false`. `(get (Some 2) :_tag)` already fails checking; unchecked lookup would change from `"Some"` to `nil`. Migrate callers to `match`. Require a separate decision on legacy host decoding before enabling this distinction.

### Embedding, JSON and stored evidence

There are three different consumers of a runtime value:

1. **In-process clients.** `@forma-language/core/evaluator` exports guards and constructors; callers can observe `instanceof Map`, iterate a `KDictionary`, install a `BuiltinFn` and retain session values. Give existing clients an explicit legacy adapter at entry and exit and publish the new data API alongside it. Migrate repository consumers (including `surface/datum.ts`, `form.ts`, `contract.ts`, schema transforms, quasiquote, observers and printers) before switching the default. Convert a whole subtree at most once per crossing. Keep function references session-scoped. Changing the default public shape requires a versioned release and changeset.
2. **Host and wire.** Preserve [typed projections](../../packages/host/src/values.ts), bounded displays, [JSON ABI](../../packages/host/src/json-abi.ts) and [journal v1](../../packages/host/src/journal.ts) for existing inputs. Project nil, float specials, colon-bearing keywords, symbols and ordered typed key/value entries explicitly. Adapt choices back to the old tagged map on v1 output. The existing map decoder rebuilds a `Map`; v1 does not identify a dictionary or distinguish a fabricated `Some` record. Rehydrate only with an expected type. With no witness, keep a map and require a new negotiated projection for lossless round trips. Do not guess from `_tag`. A new wire kind needs a versioned reader/writer and replay fixtures; keep redactions, opaque/function restrictions and truncation in force. No live handle serialization.
3. **Plain data.** [Plain JSON](../../packages/host/src/value-projections.ts) and the Effect runner's exit view are display/interchange projections with different conventions. Preserve them independently. JSON-like trees of finite numbers, strings, booleans, null, arrays and unambiguous records can use direct data codecs. A reversible codec must specify Unit versus missing/null, `-0`, NaN/infinities, key kinds/order, variants, bytes and dates; reject collisions or use explicit tagged entries. `Schema.Option` expects an actual Option. Neither JSON stringification of an Effect object nor `Object.fromEntries` of mixed labels is a lossless codec. `mechanics/schema-build.ts` has a narrower JSON data profile, including String map keys. Keep that restriction.

The [store](../../packages/core/src/store/def-hash.ts) hashes canonical source/core definitions and dependencies, including contracts in `def:v1` and excluding contract-only inputs in `exec:v1`. It does not hash a VM stack or its object layout. Preserve both hashes for unchanged definitions under a representation-only refactor. Do not silently change canonicalization, sort observable `keys` to match canonical JSON, or hash a JS prototype, symbol, `WeakMap` or insertion accident. Changed preludes, signatures or lowered definitions can legitimately change their own and dependent hashes. A new canonical form needs a separately versioned migration.

For **every** alternative, key [evidence](../../packages/core/src/store/evidence-cache.ts) by the existing definition/executable hash, kind, [toolchain digest](../../packages/core/src/store/toolchain-digest.ts) and input digest. Include the selected semantic/runtime revision in toolchain flags and bump checker/emitter versions when applicable, even when the source hash stays put. Invalidate affected evaluation, verification and emitted-artifact evidence; never replay a pre-change result under a new `first` or equality rule. Test cold and warm reads and a contract-only edit. The store is not a second value ABI.

## Alternatives considered

Here are four complete placements of the same vocabulary. For **D**, `pure / Effect` means separate tree+VM and runner+TS layouts generated from one specification. “Handle” means an engine-owned reference with no invented pure counterpart. None requires a new representation-only dependency in emitted TS.

| Value | A. Erased JS, recover from types | B. `KValue` throughout, convert at boundaries | C. Shared data operations (recommended) | D. Generated dual layouts |
| --- | --- | --- | --- | --- |
| Int | `number`, static checks | checked `number` | checked `number` | checked `number` / `number` |
| Float | `number`, recover at typed use | `KFloat` | branded when open, `number` with evidence | `KFloat` / `number` |
| String | string | string | string | string / string |
| Bool | boolean | boolean | boolean | boolean / boolean |
| nil / Unit | `undefined` | `null`, convert to void | `undefined`, distinct absence sentinel | `null` / `undefined` |
| Keyword | bare string | `KKeyword` | interned atom or proven bare spelling | atom / string |
| Symbol / quote | tagged symbol, arrays, syntax handles | `KSymbol`, quoted `KValue`, `KSExpr` | symbol/arrays; syntax separate | pure atoms/syntax / unsupported |
| List | array | `KValue[]` | dense readonly array | arrays of respective elements |
| Record | bare object | encoded `Map` | object + exceptional label layout | `Map` / object |
| Map | object, restrict to injective domains | `KDictionary`, encoded keys | object + key-domain and order evidence | `KDictionary` / object + generated codec |
| Set | reject | reject | reject | both reject |
| Option | native Effect Option | tagged map | native Effect Option | tagged map / native Option |
| Result | native Effect Result | tagged map | native Effect Result | tagged map / native Result |
| Variants | discriminated object | discriminator map | descriptor + discriminated object | constructor maps / objects |
| Functions | JS callable with engine context | `KFn` with engine payload | engine closure + call driver | `KFn` / JS function |
| Builtins | JS functions/wrappers | `KBuiltin` + registry | resolved operation + driver | registry / emitted call |
| Refs | native handle | opaque `KValue` wrapping Ref of `KValue` | native handle | absent / native |
| Errors | tagged object, native failure | map, convert at typed failure | declared fields + engine failure | map / tagged error |
| Effects, layers, fibers | native handles | opaque handles, convert success/failure | native handles | absent / native |
| Streams | native | opaque, convert elements | native | absent / native |
| Schemas | runtime object or live codec | schema map or wrapped codec | description data / live codec | runtime map / live codec |
| Durations / schedules | native | opaque wrappers | native | absent / native |
| Bytes | `Uint8Array` | new boxed bytes | `Uint8Array` | absent / `Uint8Array` |
| Dates | `Date` | new boxed date | `Date` | absent / `Date` |

### A. Erase eagerly

Port the pure engines to the runner's ordinary JS values. Retain only non-recoverable syntax/symbol and callable tags. Compile typed uses such as formatting a known Float with static evidence. For untyped input, take JS semantics or refuse an ambiguous operation. With the JS fallback, `(keyword? :x)` goes `true → false`, `(= :x "x")` goes `false → true`, `(match 2.0 2 true _ false)` goes `false → true` in unchecked pure evaluation and `(count {:x 1 "x" 2})` goes `2 → 1`. Reject the last program before erasing rather than silently dropping data. Macro code and foreign builtins lack the types to recover those distinctions.

TS is close to today's `p.x`, `xs.map(f)`, `Option.some(x)`. Hand-written services and JSON-like trees have the lowest conversion cost. The embedding API loses typed keys and numeric kind unless every ingress supplies types; v1 journal output for open data then becomes impossible to reconstruct. Keep the store rules above and version the changed dynamic profile. Expect fewer boxes but repeated type walks at dynamic boundaries. Adding enough runtime evidence to fix the examples leads to C.

### B. Box at all internal sites

Take the pure layout literally, extend `KValue` for live handles and require the runner to operate on maps and boxed floats. Preserve pure reflection and macro execution. For example `(str :admin)` changes `"admin" → ":admin"` in Effect, `(str 2.0)` changes `"2" → "2."`, and `(map? (Some 4))` remains `true`. Raw `(Some 4)` at a runner boundary changes from `Option.some(4)` to a tagged map unless adapted. Choosing `first` still requires a separate signature decision.

An honest generated implementation needs local `Map`, float and key helpers plus recursive entry/exit adapters: internally `p.get(":x")`, externally `p.x`. Bundling only used helpers avoids an extra dependency, but pushes conversions through every service, class, `Schema.decodeUnknownEffect`, callback, stream element and failure. Erasing all those internal operations in TS would reintroduce a second runtime. V1 host projection and source printing remain cheap; native Effect interop and JSON encoding require walks, including boxing before lookup and unboxing before codecs. Expect allocation and GC pressure on the full runtime. Version emitter and adapter evidence; do not store handles. This spends most of the complexity on the target RFC 0036 expects people to read and integrate by hand.

### C. Share data, specialize proven operations

The same `lookup` can return a native Option in all engines without converting a record. `(get (: {"a" 1} (Map String Int)) "a")` changes from a pure tagged map to `Option.some(1)`; matching it still yields `1`. `(keys {"9" 1 "1" 2})` changes `["1" "9"] → ["9" "1"]` in Effect. `(= :x "x")` stays false in unchecked code. The other proposed changes are listed above. Ordinary services, schemas and TS retain their native shapes. Pay the layout and projection cost for open values, and convert v1 at the edge. The measurements below rule out assuming a faster VM just because records are objects.

### D. Generate two representations from one table

Specify for each kind its two constructors, observation, predicate, equality, print, wire codec and emitter rule; e.g. `Some` generates map construction and `:value` access on one side and `Option.some` and `Option.match` on the other. Generate direct TS expressions at build time. Preserve existing native services, host projections and JSON adapters. A layout-only rollout leaves `(first [10])` at `10 / Some(10)` before and after, and `(str :x)` at `":x" / "x"`. A common semantic rule could instead change the former to `Some(10) / Some(10)`; it still needs separate implementations for presence and invocation and evidence before keyword erasure.

Expect similar hot loops to today, larger generated sources, conversion on cross-engine interchange and more golden review. Hash the generator and declaration revision in the toolchain, never generated whitespace in definition hashes. Exhaustiveness checks are valuable, but the table would still have to describe callback effects, exceptional keys and boundaries twice. It does not meet the goal of one runtime value.

### Production size estimate

These are **planning estimates** of gross physical TypeScript lines removed / added, excluding tests, preludes, regenerated files and emitted programs. Count a rewritten line on both sides. At this revision `wc -l` gives `evaluator/types.ts` 327, `builtins/{data,collections,constructors,strings,shared}.ts` 316 + 255 + 11 + 115 + 203, `match.ts` 259, `vm.ts` 1,319, `effect-runner.ts` 1,796, `checked-contract.ts` 555, `effect-typescript.ts` 2,594 and host `values.ts` 157. Only portions move: `data.ts:125–201` is 77 lines; `collections.ts:12–64` is 53; the runner's `evalBuiltin` region including library cases is about 70. A search for `KKeyword`, `KFloat`, `KSymbol`, `isKMap`, `KDictionary`, `mapKey(` or `instanceof Map` in non-generated top-level `.ts` files finds 84 lines in builtins, 73 in evaluator, 12 in VM, 79 in surface and 13 in host. These are touch points, not a deletion count.

| Option | Data, builtins, evaluator, VM | Checking, runner, emitter | Boundaries / generator | Total removed / added |
| --- | ---: | ---: | ---: | ---: |
| A | 550 / 330 | 100 / 210 | 70 / 190 | **720 / 730** |
| B | 110 / 180 | 360 / 670 | 60 / 450 | **530 / 1,300** |
| C | 380 / 450 | 140 / 250 | 60 / 220 | **580 / 920** |
| D | 290 / 120 | 190 / 150 | 40 / 920 | **520 / 1,190** |

Allow roughly ±40%. A replaces most key/atom plumbing; B keeps that code but adds recursive native conversions; D's last column budgets about 20 lines per kind plus a similar-sized generator and guards. C replaces most of the two cited builtin regions, constructor/lookup paths, duplicate classification, match and print branches. Its additions budget about 250 lines for data operations, 200 for callers and fast paths, 250 for type evidence/TS and 220 for adapters. The small experiment below leaves old paths in place and omits many checks. **No net deletion is forecast for C.**

## Measured results (2026-12-30)

**The prototype is not in the repository.** I ran local copies of the actual engines and test bodies, with the same installed dependencies. The slice changed tree record evaluation, VM `MAKE_MAP`, literals and constructor registration, pure `get` and dictionary lookup, Effect record creation/access and builtin dispatch. It reused the interned keyword constructor, built plain objects with exceptional ordered labels and a dictionary marker, and used Effect `Option` in all three interpreters.

One module implemented `keys`, `vals`, `dissoc`, `has-key?`, `first`, `get-or-else`, `is-some`, `is-none` and `to-string` once. `map`, `filter` and `reduce` shared a generator loop yielding callback arguments; two small drivers supplied either `yield* apply` or a synchronous call. For example, filtering `[0 1 2]` by `> 0`, incrementing and reducing with `+` returned `5` on all paths. The old pure matcher and agreement observer got a compatibility view of converted records/options. No cases, assertions, declared differences or expected files were changed. The prototype used dispatch overrides, not a production rewrite of the guarded registry.

### Predictions and observations

| Prediction | Observation and consequence |
| --- | --- |
| The existing 37-name suite and record/Option parity programs should keep their observations. | **141/141** agreement cases unchanged, **7/7** `rec-NN` and **4/4** `opt-NN` unchanged. The latter cover updates, equality, nesting, matching and counting, not every new builtin. `rec-depth-*` are recursion cases. |
| Changing `first` would affect callers of `first`. | Much wider impact: **29/91** parity programs failed in the first run, plus two aggregate tests. **28** recovered after redirecting `first` calls in the copied prelude bundles to a raw-head compatibility helper. Even `and`, `or`, `cond`, `catch` and service declarations depend on expansion. Changing only the two kernel prelude files would miss the Effect macros. |
| Unifying Unit display would require an emitter change. | The remaining `str-11-to-string-unit` failed with runner `""`, TS `"undefined"`. Changing the emitter restored parity, but **both** observations changed. A parity-only test would then hide the behavior change. |
| A shared Option would fix empty versus present Unit. | The representation alone failed: `fromUndefinedOr(xs[0])` drops present Unit. A length test plus a revised HM scheme and emission gave `Some(10)`, `None`, `Some(nil)` for nonempty, empty and `[nil]`; `is-some` on the last returned true. Three old bare-result annotations became errors. The strict fallback probe now defects on both Effect paths. Nine separately emitted modules for these operations and `to-string` passed `tsc --strict --noEmit` with library checks skipped. |
| Plain structural equality and `Object.keys` might suffice. | Initially `(= {:a 1} {"a" 1})` silently changed `false → true` in pure code. Comparing logical labels restored `false`. `keys` and `vals` on `"9"` then `"1"` needed explicit order. Safe own-field definition restored the `__proto__` count in the runner. The unmodified TS paths for these probes still disagree. |
| Object allocation would be cheap enough without specialization. | The generic VM regressed **33.3%** for construction plus access and **18.8%** for lookup. Precomputing names for safe literal keyword records and caching the bare name on atoms reduced these to **2.6%** and **9.4%** in a second paired run. Make the ordinary-field path a migration requirement. |

Final comparison, including the specialized VM: **145/145** agreement tests and **96/96** backend tests passed in both baseline and prototype, including guards and the existing 28-module strict check. I also compared the observation tuples across runs (value or failure kind for each engine): **90/91** parity program tuples unchanged; only `str-11` changed. Within each run 90 programs agreed across backends and the same one declared recursion divergence remained. These are different counts: `str-11` agreed in both runs and `rec-depth-05-mutual` diverged in both.

In a separate set of 99 expression/annotation probes (including repeated expressions under different result types and negative cases), 36 raw displays or errors changed on each pure path in the generic prototype. This count includes `Map` → object and tagged map → native Option even when language-level results agree. Both pure paths now return native `Some` and `None`, `map?` on `Some` is false, forged-record equality is false, and `has-key?`, the Option eliminators and `to-string` became callable in unchecked pure execution. `(str :admin)` changed `"admin" → ":admin"` in the runner; the unchanged TS literal still gave `"admin"`. `keys` yielded keyword atoms in the runner but still projected to bare strings. The prototype's accidental `(str {:a 1})` change from `"[object Map]"` to `"[object Object]"` is a reason to gate display separately.

**Limits.** This tested a slice of C. The copied source diff was roughly 44 lines removed and 174 added excluding generated bundles and test adapters. It retained dead switch arms and skipped production arity/type plumbing. It did not migrate the kernel, host, store, all schema paths, Null/Unit storage, forged-pattern matching, Result, general Float witnesses or all TS formatting and layouts. In particular `Some(nil)` still carried `null` in pure code and `undefined` in Effect. Some pure runtime additions still lack HM schemes. The copied engines were transpiled, not independently typechecked as packages. Neither the passing suites nor the line counts demonstrate a finished migration.

### Benchmark method

Node.js 24.13.0, arm64 Apple M2 Max, Effect 4.1.1. Two copies in one process per comparison, same TS transpilation to ESNext/ES2022, `Effect.runSync`, step limit 1,000,000. Parse/expand once and reuse the tree; compile once and reuse the chunk and builtin registry for `runChunkWithStats`. Time evaluation including result creation and a result check, excluding parsing, compilation, printing and JSON. Each evaluation processed 256 items:

1. A vector of 256 copies of `(get {:left 1 :right 2} :right)`.
2. One `let`-bound record, then 256 `(get r :right)` reads.
3. `(reduce + 0 (map (fn [x] (+ x 1)) xs))` with an in-expression vector of 256 ones; result `512`.

Warm each side with 100 evaluations per workload. Calibrate on 20 baseline evaluations, target about 60 ms per sample, cap at 500 evaluations. Alternate which side runs first across 14 paired samples. Report each side's median elapsed **ns per input item** (mean of the two middle samples); percentages use unrounded medians. The two experiments have fresh baselines. The second retained key evaluation and specialized construction only for simple literal keyword names.

| Workload | Generic: baseline → prototype | Specialized: baseline → prototype | Specialized change |
| --- | ---: | ---: | ---: |
| Tree build + read | 7,840 → 7,899 | 7,686 → 8,193 | +6.6% |
| Tree keyword lookup | 3,406 → 3,450 | 3,477 → 3,495 | +0.5% |
| Tree map/reduce | 5,187 → 5,220 | 5,266 → 5,289 | +0.4% |
| VM build + read | 371 → 494 | 371 → 381 | +2.6% |
| VM keyword lookup | 261 → 309 | 257 → 281 | +9.4% |
| VM map/reduce | 1,092 → 1,124 | 1,241 → 1,279 | +3.1% |

Positive means slower. The lookup regression is still material: the middle eight VM samples spanned 254–259 versus 280–285 ns/item. The tree build ranges overlapped (7,427–8,717 versus 7,758–8,575). Small deltas should not be read as stable across machines. No forced GC, allocation profile, startup, large-record update, host conversion, Effect throughput or whole-program speed claim. Benchmark wide and mixed records and foreign crossings before enabling the new default.

## Staged rollout and acceptance criteria

Each stage can ship independently with the old default or compatibility path still available. Keep mechanical changes and observable changes in separate reviews. **Every behavior change gets its own before/after fixture, migration note and changeset**; do not silently accept a golden rewrite.

| Stage | Deliverable | Pass / fail gate |
| --- | --- | --- |
| 1. Pin observations | Add raw four-path probes alongside the normalized suites, including strict generation for `first`, keyword keys, `get-or-else`, direct Result calls, map collisions/order, spoofed tags and service codecs. Record known failures explicitly with removal checks. | Preserve 141 agreement cases, 91 parity programs, the one existing declared depth divergence, all six `shared-table` checks and zero undeclared differences in the current corpus. New probes must detect a planted missing-vs-Unit or keyword-vs-string swap. No golden changes. |
| 2. Introduce the data API | Route construction, access, equality, printing and host projections through shared operations over the old layout. Add versioned ingress/egress, replay and evidence tests. Provide `first-or-nil` and migrate the prelude callers while `first` is unchanged. | 112 surface fixture expectations and 27 `expected.ts` goldens unchanged; `check:preludes`, host round trips, bounded projections, journal replay and store hashes pass. A changed toolchain must miss old evidence. |
| 3. Switch data storage behind an opt-in | Introduce object records, dynamic witnesses, native choices, presence/sentinel changes and the VM fast path. Keep legacy views for old programs. Move the four record operations and three Option eliminators to the guarded table. | 44 shared / 16 inline exceptions, coverage in both directions; no duplicate inline arms. Run both layouts on the same corpus. Require zero unintended tuple changes and no more than 10% median slowdown per workload on three independent paired reruns; investigate larger regressions before promotion. |
| 4. Change language rules separately | Land `first` and its schemes, label order/kind, display, ADT identity, numeric patterns/dispatch, strict fallback, names and arities as individually reviewable changes. Carry witnesses into generated code and services. | Move `first` and `to-string` to reach 46 / 14. For each change require expected outputs on all supported paths, located diagnostics elsewhere, strict TS and reviewed golden diffs only. No unbound `Keyword`, unchecked constructor or representation-only import. |
| 5. Consolidate callbacks and retire adapters | Share `map`, `filter`, `reduce` traversal where budgets hold. Migrate repository embedders, switch the public default in a versioned release, then remove internal legacy conversions. | 49 shared operations (46 first-order + 3 driver-based), 11 exceptions (3 searches + 8 time constructors). Preserve step/interrupt/error traces, all conformance and host tests, generated harnesses and `pnpm check`. Recheck wide records and service crossings; retain the compatibility boundary for supported wire versions. |

The counts are targets relative to this snapshot. Extend [the bidirectional guard](../../packages/core/test/builtins/shared-table.test.ts) for driver-based operations and dedicated `get`/`assoc` resolution; do not treat a name-only registration as coverage. New operations need HM and kernel entries where applicable, a real runtime implementation, TS lowering or an explicit capability diagnostic, and executable cases.

## Non-goals

- No new language Set, arbitrary structural dictionary keys, pure fibers, serialization of closures, general `type` reflection, or replacement of Effect.
- No new target, dependency in emitted code, or requirement to complete RFC 0037's IR before improving the existing interpreters.
- No change to the kernel trust boundary or the experimental status of flow and linearity. New display, adapter and projection paths must respect existing redaction and ownership controls.

## Open questions

1. Will maintainers accept the six decisions above and strict fallback evaluation? In particular, do existing checked callers need a deprecation release for multi-key updates or a typed head helper for proven nonempty lists?
2. Should unchecked structural `Some`/`Ok` patterns and legacy map reflection survive through an explicit compatibility view, or should the next language profile reject them together? Which public evaluator clients require the old `Map` API?
3. Should ambiguous mixed-label or numeric unions be rejected at generated service boundaries by default, or exposed as explicit discriminated codecs? Is there a concrete need for lossless v2 host/journal kinds before switching defaults?
4. Is source-style composite display appropriate for potentially sensitive fields? Until decided, preserve legacy display explicitly. Decide excess-key policy for finite schema maps separately from runtime key identity.
5. Is a 10% per-workload budget acceptable for the VM? If repeated keyword lookup misses it, retain a specialized read or defer the default switch. The prototype gives no evidence for a broader performance waiver.
