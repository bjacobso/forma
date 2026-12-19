# Effect reference

This page is the reference for writing Effect programs in Forma. For why you
might, and what it costs, see [Forma for Effect](/effect).

Forma can author Effect TypeScript programs. You write schemas, errors,
services, operations, and layers in Forma; the compiler checks them and
generates an Effect 4 module that reads like hand-written Effect code:
`Schema` constants, `Schema.TaggedError` classes, `Context.Service` classes,
`Effect.gen` functions, and `Layer` values.

```ts
import * as Mechanics from "@forma-language/forma/mechanics";

const result = Mechanics.generateEffectProgram(source, { sourceId: "users.lisp" });
if (!result.ok) {
  for (const d of result.diagnostics) {
    console.error(`${d.span?.startLine}:${d.span?.startColumn} ${d.code} ${d.message}`);
  }
} else {
  writeFileSync("users.ts", result.code!);
}
```

`elaborateEffectProgram` runs the same pipeline without generating code. The
pipeline reads the source, projects mechanics declarations (the portable IR), checks them, and generates TypeScript only when
the check finds no errors. Every diagnostic has a line and column in your
source.

Canonical artifact emission and `validateDeclarations` run the same mechanics
semantic check before packaging declarations. Payload contracts and domain
validators remain additional checks. Selecting one module for emission checks
its resolved dependencies first; a bad dependency cannot be hidden by selection.

Host/CLI typechecking, host editor analysis, and the language-server analysis
workspace also use mechanics diagnostics for explicit Effect signatures,
services, layers, and their signed helpers. Unrelated kernel and descriptor
forms keep their existing checks. Hover uses recorded mechanics expression
types and declared signatures; definitions use the existing symbol index.

The [Effect TypeScript conformance suite](https://github.com/bjacobso/forma/tree/main/conformance/effect-typescript)
contains complete programs for each feature. For every one it records the
exact generated module, typechecks it, and runs it.

For multiple files, use the isolated [file-module workflow](/modules). It checks
each file separately and emits real relative imports and explicit exports.
Package resolution and compile-time library imports remain proposals.

## Declarations

| Forma | Effect TypeScript |
| --- | --- |
| `(type User {:id UserId :nick (Optional String)})` | `Schema.Struct({ id: UserId, nick: Schema.optionalKey(Schema.String) })` and `export type User = typeof User.Type` |
| `(type UserId (Brand String))` | `Schema.String.pipe(Schema.brand("UserId"))`; construct with `(UserId "u-1")` |
| `(type Role (Union :admin :member))` | `Schema.Literals(["admin", "member"])` |
| `(Tuple A B)`, `(Union A B)`, `(List T)`, `(Map String T)` | tuple, union, array, and dictionary schemas |
| `(type Shape (Tagged :tag kind (Circle {:radius Float}) (Square {:side Float})))` | a union of records with a literal `kind` field |
| `(type Rule (Union {:kind "all" :rules (List Rule)} {:kind "not" :rule Rule}))` | `export type Rule = ...` and `export const Rule: Schema.Codec<Rule>`, with `Schema.suspend` for each recursive reference |
| `(Union String Null)` | `Schema.Union([Schema.String, Schema.Null])`. `Null` is JSON `null` for schemas; `nil` in bodies is still `Unit`, so bodies cannot construct a `Null` yet |
| `(String :pattern "^[a-z]+$" :min-length 1 :max-length 40)`, `(Int :min 0 :max 10)`, `(Float :finite true)`, `(List T :max-length 3)` | `.check(Schema.isPattern(...))`, `Schema.isFinite`, `Schema.isMinLength`, `Schema.isMaxLength`, `Schema.isGreaterThanOrEqualTo`, and `Schema.isLessThanOrEqualTo` |
| `(class Customer {:name String})` | `class Customer extends Schema.Class<Customer>("Customer")({...})`; construct with `(Customer {:name "Ada"})` |
| `(error NotFound {:id String})` | `class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {...})` |
| `(service Users (: find (-> String (Effect (Option User)))))` | `Context.Service` with a typed `find` method |
| `(: f (-> String String)) (define f [name] (str "Hello " name))` | an ordinary typed function |
| `(: rates (Map String Int)) (define rates {"standard" 10})` | a typed dictionary constant |
| `(: find-user (-> String (Effect User [NotFound] [Users.find]))) (define find-user [id] ...)` | an `Effect.gen` function |
| `(layer UsersLive :provides Users (define find [id] ...))` | a layer implementing service methods |
| `(layer AppLive (layer-provide A (layer-merge B C)))` | composition of layers |

Signatures may appear anywhere in their module. An Effect type names its success
value and optional finite sets of errors and requirements: `(Effect User)`,
`(Effect User [NotFound])`, or `(Effect User [NotFound] [Users.find])`.
Requirements name individual capabilities or whole services. `Scope` is the
requirement introduced by resources.

A zero-argument effect is a value: `(: ready (Effect Bool)) (define ready
(succeed true))`. Refer to it as `ready`. Layer signatures use
`(Layer [Provides...] [Errors...] [Requirements...])`.

Records require fields by default. `(Optional T)` fields may be absent and generate
optional wire keys. Class and error types are nominal. Refer to other schemas
by their declared names. Schemas may refer to themselves, directly or through
each other, as long as the cycle does not pass through a brand or a class:
`Schema.Codec<T>` needs the decoded and encoded shapes to agree. `:pattern`
applies to `String`, `:min-length` and `:max-length` to `String` and `List`, and
`:min` and `:max` to `Int` and `Float`, and `:finite` to `Float`. In expressions, `(Ref T)` is an Effect reference, and
`(Option T)`, `(Result A E)`, `(Fiber A [E])`, `(Stream A [E] [R])`, and
`(-> A B)` are the corresponding value types.

## Effect bodies

| Forma | Effect TypeScript |
| --- | --- |
| `(let [u (Users.find id)] (Mailer.send u.email "Hi") u.name)` | Direct-style effect calls inside Effect operations lift effectful calls to `yield*` in `Effect.gen` while keeping pure subexpressions as plain JS; no `do!` or `pure` required |
| `(handle expr (Users.find [id] (resume u)) (fail NotFound [e] fallback))` | Unified tail-resumptive handler: service clauses lower to `Effect.provideService` and `fail` clauses lower to `Effect.catchTag` |
| `(do! [x eff _ eff2] body)` | `const x = yield* eff; yield* eff2; ...` (explicit sequencing; remains fully supported) |
| `(do! [x eff :let [y value]] body)` | mixes effects with lexical pure bindings |
| `(let [x value] body)` | `const x = value` (pure bindings remain plain JS; effectful calls in Effect operations lift automatically) |
| `(do (bind x eff) (let y value) result)` | with `(import "forma:effect" [do bind pure])`: the same steps as `do!`, and the same generated code |
| `(pure v)` | with `forma:effect`: `(succeed v)` |
| `(succeed v)`, a plain value | `return v` |
| `(fail (NotFound {:id id}))` | `yield* Effect.fail(new NotFound({ id }))` |
| `(Users.find id)`, `(other-op x)` | `users.find(id)`, `otherOp(x)` |
| `(if c a b)`, `(when c ...)`, `(unless c ...)`, `(cond c a ... :else z)` | `if` statements; conditions must be `Bool` |
| `(match opt (Some x) a None b)` | `Option.isSome` with the payload bound |
| `(match res (Ok v) a (Err e) b)` | `Result.isSuccess` |
| `(match shape (Shape.Circle c) a (Shape.Square s) b)` | `switch (shape.kind)` with narrowing |
| `(match code 200 a 404 b _ c)`, `(match flag true a false b)` | `switch` on the value; strings and numbers need a final `_` |
| `(match error (NotFound e) a (Forbidden f) b)` | `switch (error._tag)` over a union of tagged errors |
| `(catch eff (NotFound e) handler)` | `Effect.catchTag` |
| `(catch eff (A a) h1 (B b) h2)` | `Effect.catchTags` |
| `(catch eff error handler)` | `Effect.catch` |
| `(map-error eff f)`, `(or-else-succeed eff v)`, `(or-die eff)` | `Effect.mapError`, `Effect.orElseSucceed`, `Effect.orDie` |
| `(option eff)`, `(result eff)` | `Effect.option`, `Effect.result` |
| `(acquire-release acquire (fn [r] release))`, `(scoped eff)` | `Effect.acquireRelease`, `Effect.scoped` |
| `(ensuring eff finalizer)`, `(add-finalizer eff)` | `Effect.ensuring`, `Effect.addFinalizer` |
| `(all {:a e1 :b e2} :concurrency :unbounded)`, `(all [e1 e2])` | `Effect.all` over a record or tuple |
| `(for-each xs (fn [x] eff) :concurrency 4)`, `(for-each xs operation)` | `Effect.forEach` |
| `(race a b)`, `(fork eff)`, `(join fiber)`, `(interrupt fiber)` | `Effect.race`, `Effect.forkChild`, `Fiber.join`, `Fiber.interrupt` |
| `(sleep 10)`, `(timeout eff 50)` | `Effect.sleep`, `Effect.timeout` (fails with `TimeoutError`) |
| `(retry eff :times 3 :schedule (exponential 10))`, `(repeat eff :schedule (spaced 100))` | `Effect.retry`, `Effect.repeat` with `Schedule.exponential`, `spaced`, `fixed`, `recurs`, `jittered` |
| `(ref-make v)`, `(ref-get r)`, `(ref-set r v)`, `(ref-update r f)` | `Ref.make`, `Ref.get`, `Ref.set`, `Ref.update` |
| `(config Int "PORT" :default 8080)` | `Config.withDefault(Config.Int("PORT"), 8080)` (fails with `ConfigError`) |
| `(decode User input)` | `Schema.decodeUnknownEffect(User)(input)` (fails with `SchemaError`) |
| `(provide eff AppLive)` | `Effect.provide`. Services used inside are resolved inside the provided effect. |
| `(log "message" value)` | `Effect.log` |

Streams are values: `stream-of`, `stream-range`, `stream-map`,
`stream-filter`, `stream-take`, and `stream-map-effect` build them, and
`stream-run-collect`, `stream-run-fold`, and `stream-run-for-each` run them.

Values use ordinary Forma expressions:

- records `{:id id}` and vectors;
- `get` and `assoc` for fields, `Map` keys, and classes;
  For an optional field, `(assoc row :note (Some "ok"))` stores the string and
  `(assoc row :note None)` removes the key. A field whose own value type is
  `(Option String)` keeps that Option as data.
- `str`, `fn`, `if`, `cond`, `let`, `match`, and `Some`/`None`;
- arithmetic: `+ - * / quot mod max min abs sqrt round floor`;
- comparisons, `and`/`or`/`not`, and `=`/`!=`;
- collections: `map filter map-indexed filter-indexed reduce find any? every? count empty? concat conj reverse rest distinct sort-with iterate-while first nth sum`;
- maps: `keys vals dissoc has-key?`;
- strings: `join split trim upcase downcase starts-with? ends-with? includes? to-string parse-number compare-text fixed-decimal`;
  `(parse-number text)` returns `(Option Float)` using JavaScript Number conversion.
  Blank input, trailing junk and non-finite results yield `None`. Whitespace around a
  number, exponents and hexadecimal integers are accepted.
- options: `get-or-else is-some is-none`;
- durations: `millis seconds minutes`.

Getting an `(Optional T)` field or a `Map` key produces `(Option T)`. Map
functions use Effect's `Record` module, which only sees own keys. A builtin
with one signature can be passed as a function, as in `(map upcase names)`.

`concat` combines two lists; use `str` for strings. `conj` appends one element,
and `reverse` returns a reversed copy without mutating its input. `rest` drops
the first element, returning an empty list for empty or singleton inputs.
`(map-indexed f xs)` and `(filter-indexed predicate xs)` pass each element
and its zero-based input position to the callback, in that order.
For example, `(filter-indexed (fn [item i] (not (= i 1))) ["a" "a" "b"])`
keeps the first and third elements. Both preserve input order.

`(iterate-while limit seed test step)` advances an immutable state while
`test` holds, up to `limit` steps. The result is the last state. Nonpositive
limits leave the seed unchanged. Use a positive, safe integer budget and
check the final state for unfinished work before committing a result.

`(finite-power base exponent)` returns the finite result of JavaScript
`Math.pow`, or `None` for a nonfinite result. `(finite-log10 value)`
returns the base-ten logarithm for positive finite inputs and `None` otherwise.

`(fixed-decimal value digits)` returns an optional string using JavaScript
`toFixed` rounding. Nonfinite values and precision outside 0 through 100
return `None`.

`(sort-with comparator items)` returns a sorted copy. Supply a consistent
two-argument comparator returning a negative Int for earlier, zero for equal
rank or a positive Int for later. Equal ranks retain input order.

`(fold-json text nil-value on-string on-number on-bool on-list on-map)`
decodes JSON into a value of your own type. Each callback returns the same
type as `nil-value`. Numbers are Float. The last two callbacks receive a List
or a string-keyed Map of already converted children. The result is `Some`
even for JSON null. Invalid JSON, nonfinite numbers and values more than 512
levels below the root return `None`.

`(sha256-hex text)` returns the lowercase SHA-256 digest of the UTF-8 bytes of a
string. Generated TypeScript using this builtin requires `@noble/hashes` 2.x
and the standard `TextEncoder`. Other programs omit the imports. The interpreter
uses Forma's portable source digest implementation.

`(regex-test pattern flags text)` tests a fresh ECMAScript regular expression.
It returns `Some true` for a match, `Some false` for a miss and `None` for
invalid patterns or flags. For example, `(regex-test "^.$" "u" "🎨")`
matches one Unicode code point. Use `""` for default flags. Each call starts
at index zero, even with global or sticky flags. Use trusted patterns and bound
input sizes. The host regular expression engine can backtrack without a time limit.

`(regex-scan pattern flags text)` returns `Option (List String)`. It adds
the global flag when absent and collects whole matches in order, excluding
capture groups. A valid pattern with no matches gives `Some []`. Invalid
patterns or flags give `None`. The same trust and size limits apply.

`(locale-language text)` and `(locale-region text)` extract canonical
subtags from an explicit language tag using ECMAScript Intl.Locale. For
example, `zh-Hant-TW` gives `Some "zh"` and `Some "TW"`. Invalid tags and
missing parts give `None`. Neither operation uses the host's preferred
locale or infers a default region. Alias normalization depends on runtime
Unicode data.

`(canonical-json value)` returns `(Option String)` for plain JSON data.
Object keys sort by UTF-16 code unit at every depth, including numeric keys.
Arrays retain their order. Strings and finite numbers use ECMAScript JSON
spelling. Omitted optional fields stay absent. Tagged records retain `_tag`.
Use decoded data with own enumerable string keys. Nonfinite numbers, sparse
arrays, accessors, functions, class instances, Effect Option wrappers and
values more than 512 levels below the root return `None`. No `toJSON` hook runs.

`(json-quote text)` produces a quoted JSON string. `(slice-text text start end)`
uses ECMAScript UTF-16 slice indices, excluding the end. `(replace-first text
needle replacement)` uses ECMAScript string replacement, including dollar
substitutions, with a literal search string.

`(encode-uri-component text)` encodes a single URI component using ECMAScript
`encodeURIComponent`. It returns `Some` of the encoded string, including for
empty input, or `None` for an unpaired UTF-16 surrogate.

`(parse-instant text)` returns optional Float epoch milliseconds for a full
ECMAScript date-time with seconds, optional three-digit milliseconds, and an
explicit `Z` or `±HH:MM` offset. It uses ECMAScript date normalization. Bare
dates and local times return `None`.

`(iso-instant ms)` formats explicit Float epoch milliseconds as a UTC ISO string
in `Some`, truncating fractional milliseconds towards zero. Non-finite inputs
and magnitudes above 8,640,000,000,000,000 return `None`. It never reads the clock.

`(compare-text a b)` compares strings in UTF-16 code unit order without a
locale and returns -1, 0 or 1.

`distinct` keeps the first occurrence of each value in input order. For example,
`(distinct ["b" "a" "b"])` returns `["b" "a"]`. It compares objects by identity,
so project records to stable keys before deduplicating by value. Both operations
return new lists.

In Effect programs, `(first xs)` and `(nth xs index)` return an `Option`. Indexes
start at zero. Negative indexes and out-of-range reads return `None`. For example,
`(get-or-else (nth [3 0] 1) -1)` returns `0`. The kernel still returns a bare
element or `nil`. Use `includes?` for list membership or substring
search in Effect programs, and `has-key?` for maps.

`reduce`
passes the accumulator first and the current element second to its callback.

### Literal types

As in TypeScript, a record or array literal with no target type widens its
literals: `{:role "member"}` has `:role String`. To build a value of a schema
with enum or tag fields, construct it, as in `(Member {:name n :role
"member"})`, or pass it where the schema is expected. When a value that Forma
types against an enum or tag ends up somewhere TypeScript has no contextual
type (a generator `return`, `Effect.succeed`, a `forEach` body, or a `const`),
the generator keeps the literal type: records of a schema get
`{...} satisfies Member` and other literals get `as const`.

## Checking

The checker runs over the portable IR, so it checks what the generator
consumes. It rejects a program when:

- a value does not match its schema (missing or unknown record fields, wrong
  field types, or a fractional value where an `Int` is required);
- an operation can fail with an error, or uses a requirement, that its
  signature does not declare (the diagnostic points at the call that
  introduced it);
- a `match` misses a case, names a case that does not exist, or has an
  unreachable arm;
- a `catch` handles an error the effect cannot raise;
- a release action or finalizer can fail;
- a layer does not implement every method of its service, a method can fail
  with an error the service does not declare, or a layer's declared type does
  not match what it provides and requires;
- a service method declares a requirement (Effect service methods are
  requirement-free; give the layer the dependency instead);
- names, types, errors, or requirements are unknown, or definitions are
  duplicated, or a recursive schema passes through a brand or a class;
- two Forma names become the same TypeScript name (`foo-bar` and `fooBar`),
  or a declaration takes a name the module needs (`Effect`, `Math`);
- a value cannot be represented (`1e400`, integers beyond ±2^53, `__proto__`
  keys, duplicate keys, `Unit` stored in a collection, an error field named
  `_tag`);
- a function or constant calls a service;
- a top-level form is not part of an Effect program (an untyped `define`, a
  misspelled declaration head, a bare expression, or an orphan signature).

TypeScript would also reject most of these mistakes once the code is
generated. Forma reports them first, against the Forma source. Some checks
are stricter than TypeScript:

- conditions must be `Bool`, with no JavaScript truthiness;
- `=` and list `includes?` compare data by value, including nested records;
- `str` and `to-string` accept only primitives, not records;
- `Int` can flow into `Float` (`Number` and `Num` are rejected type names), so `(/ a b)` cannot flow into an `Int` (use
  `quot`);
- pure functions and constants cannot call services or run effects (inside Effect operations, direct-style `let` lifts effectful calls into the enclosing `Effect.gen` while checking all errors and requirements).

Whole-number literals such as `0` are `Int`; `0.0` is `Float`. Use `0.0` to
start a Float accumulator. Int results are checked against the safe integer range.

Each rejection case in the conformance suite records whether TypeScript would
also reject the code generated with the checker bypassed.

## What is not covered yet

- Recursion through brands, classes, and errors, `Schema.TaggedClass`, and
  schema transformations.
- Generic functions, and generic service members. Operations may be generic,
  with type variables and error-set and requirement-set variables
  (`(Effect a [e AuditDown] [r Audit.log])`), but a set variable cannot yet be
  discharged with `without` ([RFC 0023](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0023-effect-polymorphism.md)).
- A qualified constructor application such as `(Event.Placed {...})` has its
  tagged type only where that type is expected; bound with `let` or
  concatenated with other constructors, it widens to a record. An `(Option T)`
  value can't be assigned to an optional record field. Literals are checked
  against refinements where they are written, but computed values are not.
  [RFC 0019](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0019-everyday-checker-gaps.md) proposes fixes.
- Schedule composition beyond `jittered` (`both`, `either`, `while`/`until`
  predicates), `Queue`, `PubSub`, `Deferred`, `Semaphore`, and scoped forks.
- JavaScript interop such as `Effect.promise`. Host code supplies that
  through services.
- The low-level API (`Type.inferSourceStr`) does not expand every Effect form.
  Effect entry points prepare supported declarations for the same HM checker
  and project its results onto the IR for code generation.
- Editor analysis does not infer missing Effect signatures or expose every
  mechanics type through the HM type environment. Service-member navigation
  remains limited by the symbol index. File import resolution in the
  language-server workspace remains unfinished; host/CLI module checking and
  linking use the resolved module graph. Effect module evaluation still rejects
  programs with `module/effect-runtime`.
