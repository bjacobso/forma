# Design decisions

## Distinct Int and Float values

The TypeScript engine represents Int with an unboxed JavaScript number and Float
with a tagged value containing an IEEE 754 number. The reader records the lexical
kind: a decimal point or exponent makes a Float, including `1.0` and `1e0`.
Arithmetic preserves that tag even when the result is integral. Boxing only
Floats preserves the integer VM hot path; boxing every number would allocate on
every arithmetic operation. Bigint would provide a wider integer range but add
conversion costs to mixed arithmetic and require a different JSON/Effect boundary.

Int is limited to `-9007199254740991` through `9007199254740991`. Out-of-range
literals and Int results are errors, with no wrapping or silent loss of precision.
This deliberately differs from the 63-bit wrapping Int of the retired OCaml engine.
Float supports NaN, infinities, and signed zero. Division follows IEEE 754,
including division by zero; Int `mod` requires Int operands and rejects zero.
Rounding produces Int and rejects nonfinite or out-of-range results.

`Int` and `Float` are the only numeric type names. `Number` and `Num` are
rejected immediately with guidance to choose Int or Float; this greenfield
language does not retain aliases or a warning period. Conformance goldens
never normalize numeric type names or value kinds. Numeric operations accept both types;
`+`, `-`, `*`, `min`, `max`, and `abs` return Int when every operand is Int,
otherwise Float. `/` always returns Float. `mod`, `floor`, `ceil`, and `round`
return Int. Numeric operands that are not yet known retain numeric constraints
until callback inputs and call arguments supply their types. Reusable helpers
such as `(define square [x] (* x x))` and
`(define total [xs] (reduce + 0 xs))` generalize those constraints, so separate
Int and Float calls specialize independently. Numeric variables that cannot be
supplied by a reusable function's inputs default to Int at a monomorphic
boundary. Numeric operators passed as values follow their call-position rules.
Portable module schemes retain numeric requirements as `(Numeric a)` variables;
the HM checker instantiates them at use sites. Generated TypeScript
projects constrained numeric variables to `number` at its interop boundary.

Assignment permits Int where Float is expected;
that assignment does not retag the runtime value. Mixed numeric branch joins
(`if`, `cond`, and `match`) join to Float and coerce Int branch results to Float
at the join, preserving overflow, `NaN`, infinities, signed zero, and integer-only
paths. Mixed collection literals join to `List<Float>` without retagging contained
Int values. Equality compares numeric values, so `(= 2 2.0)` is true, including
inside collections. Numeric literal patterns remain kind-sensitive:
`(match 2.0 2 true _ false)` is false. NaN does not equal itself.

Float printing retains a decimal marker (`2.0` versus `2`); string concatenation
uses the integral Float spelling `2.`, inherited from the OCaml engine. The lossless reader preserves the original token; formatting preserves its
numeric kind, including overflowing exponent literals. Tagged ABI JSON preserves Int/Float identity; plain JSON and
host/generated TypeScript project both to JS numbers, where the schema or declared
type supplies the distinction. Nonfinite Floats have explicit tagged ABI spellings
because JSON numbers cannot represent them; signed zero is encoded as `"-0"`.
Plain JSON deliberately erases numeric identity and maps nonfinite values to null.
Generated Effect code uses native numbers with the same arithmetic, rounding, and
Int range checks. It retains static types and schemas, but JS numbers at this
interop boundary cannot preserve dynamic Float identity for generic printing or
literal patterns. Portable IR tags integral Float literals so the mechanics
interpreter can preserve their identity. Nonfinite artifact literals remain
unsupported by the portable JSON artifact/codegen boundary. Effect schemas emit
`Schema.Int` for Int and
`Schema.Number` for Float.

## TypeScript is the only engine

The TypeScript/Effect engine provides embedding, browser execution, language
services, and the host's JSON CLI. Forma previously also had an OCaml engine
with native, JavaScript, and WebAssembly builds. It served as the conformance
reference while TypeScript gained its capabilities and was then removed; its
outputs remain as reviewed goldens. Maintaining one implementation keeps
semantic changes in one place at the cost of a native binary and the native
engine's faster cold start. [Retiring the OCaml engine](./engine-consolidation.md)
records the measurements and follow-ups.

## Domain vocabulary belongs in preludes

Adding consumer nouns as compiler built-ins would close the extension point and
couple the project to one use case. Forma instead exposes descriptors and meta
hooks, with source-level preludes defining domain forms.

## Effects lower to portable data

The language tracks failures and requirements statically, but target backends
do not need native algebraic-effect support. Explicit IR operations allow a
host to use promises, an effect library, a state machine, or native handlers.

## Effects are polymorphic by sets, not continuations

Higher-order code needs to pass its callbacks' errors and requirements
through; it does not need to capture or resume continuations. Capabilities,
test doubles, and record-and-replay all work with handlers that resume once,
which lower to service implementations on every host. Forma therefore keeps
`perform`, `resume`, and multi-shot handlers out of the language, and
[RFC 0023](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0023-effect-polymorphism.md)
proposes set variables in signatures instead. The variables are solved at
each call, so operation boundaries, artifacts, and generated code still see
closed sets. The proposal is not implemented.

## Artifacts cross a typed boundary

Artifact envelopes, declarations, summaries, and validation are typed before
serialization. JSON construction happens at named ABI boundaries, and the
media type is `application/vnd.forma.ir+json`.

## Compatibility follows publication

Forma is pre-alpha. The language ships in `@forma-language/forma`.
The optional Vite plugin uses that distribution as a peer, keeping one
compiler installation. See [Publishing](/publishing) and
[RFC 0025](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0025-single-npm-distribution.md).
There is no compatibility promise before 1.0; APIs, package boundaries, and
wire contracts may change, with migration notes accompanying releases.
