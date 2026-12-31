# Backend parity conformance suite

Small, deterministic Forma Effect programs run against both shipped execution backends:

1. **In-process Effect interpreter** (`runElaboratedEffectProgram` in `packages/core/src/mechanics/effect-runner.ts`).
2. **Generated Effect TypeScript** (`generateCheckedEffectTypeScriptModule` in `packages/core/src/mechanics/effect-typescript.ts`), typechecked under `conformance/effect-typescript/tsconfig.json`, transpiled, and executed via `Effect.runPromiseExit`.

Run the suite with:

```sh
pnpm --filter @forma-language/core exec vitest run test/mechanics/backend-parity.test.ts
```

## How to add a case

1. Add a minimal, deterministic `.lisp` file under `cases/` that defines a zero-argument `main` Effect operation with no unprovided service requirements (`(: main (Effect ... [...] []))`).
2. Begin the file with a single `; ...` comment line naming the semantic trap it exercises.
3. Run the parity test above. Every case must elaborate with no diagnostics, generate valid strict TypeScript, and produce the same canonical observation (`success` value, `failure` tagged error, or matching defect kind) on both backends.
4. If a new case exposes an intentional or unfixed divergence, record it in `divergences.json` with:
   - `case`: relative path under this directory (`cases/<name>.lisp`),
   - `category`: short gap category (for example `recursion.depth`, `decode.validation`),
   - `status`: either `"undecided semantics"` or `"known bug, not fixed here"` (with `location` pointing to the source lines),
   - `reason`: one-line explanation,
   - `interpreter` and `effectTypeScript`: the observed outcome from each backend.
5. The test fails in both directions: an undeclared disagreement fails, and a declared divergence whose backends now agree fails and asks you to remove the stale entry from `divergences.json`.

## Disagreements fixed when establishing this suite

| Cause | Wrong side | File(s) changed |
| --- | --- | --- |
| Int safe-range overflow (`+`, `-`, `*`, `abs`, `floor`, `ceil`, `round`, `sum`) left unchecked | Interpreter (`effect-runner.ts` used unchecked JS doubles instead of safe-integer checks) | `packages/core/src/mechanics/effect-runner.ts` |
| Direct-style lifted arithmetic and first-class Int arithmetic dropped `__formaInt` range checks | Checker projection & Effect TS emitter (`checked.ts` left `Effect<Int>` in `valueTypes`; `effect-typescript.ts` omitted `__formaInt` on first-class operators) | `packages/core/src/mechanics/checked.ts`, `packages/core/src/mechanics/effect-typescript.ts` |
| Int negative zero (`mod`, `*`, `quot`, unary `-`, `ceil`, `floor`) leaked `-0` into equality and Float widening | Interpreter (`effect-runner.ts` did not normalize `-0` to `0` on Int results) | `packages/core/src/mechanics/effect-runner.ts` |
| `(quot 7 0)` returned `Infinity` typed as `Int` instead of trapping | Interpreter (`quot` lacked a safe-integer / non-finite check) | `packages/core/src/mechanics/effect-runner.ts` |
| Structural vs reference equality on records, `Option` values, and `includes?` | Effect TS emitter (`effect-typescript.ts` emitted `===` and `Array.prototype.includes` for composite values) | `packages/core/src/mechanics/effect-typescript.ts`, `packages/core/src/mechanics/naming.ts` |
| Float equality on `NaN` and `-0.0` (top-level and nested in records/Options) | Interpreter (`deepEquals` used `Object.is` instead of IEEE 754 `NaN != NaN` and `-0.0 = 0.0`) | `packages/core/src/mechanics/effect-runner.ts` |
| First-class builtins and operators (`(reduce + 0 ...)`, `(map upcase ...)`) crashed with `Unbound variable` | Interpreter (`evalVar` ignored `info.calls` on `Var` nodes) | `packages/core/src/mechanics/effect-runner.ts` |
| Nullary `(and)` emitted invalid empty `return ;` (and nullary `(or)` returned `false` instead of `Unit`) | Effect TS emitter (empty join for 0-arg `and`/`or`) & interpreter (0-arg `or` returned `false`) | `packages/core/src/mechanics/effect-typescript.ts`, `packages/core/src/mechanics/effect-runner.ts` |
| `str` on `Unit` (`nil`) rendered `"undefined"` instead of `""` | Effect TS emitter (template literal interpolated `undefined` directly) | `packages/core/src/mechanics/effect-typescript.ts` |
| `count` and `empty?` on records and typed `Map`s returned `null`/`false` and failed TS typecheck (`.length`) | Shared pure builtins & Effect TS emitter (`shared.ts` missed plain JS objects; `effect-typescript.ts` emitted `.length` instead of `Object.keys(...).length`) | `packages/core/src/builtins/shared.ts`, `packages/core/src/mechanics/effect-typescript.ts` |
| `includes?` / `contains?` on records and typed `Map`s returned `false` / emitted `.includes`, and paired aliases (`upper`/`upcase`, `lower`/`downcase`, `contains?`/`includes?`) were split across layers | Shared builtins, pure runtime, HM schemes, kernel builtin table, and Effect TS emitter | `packages/core/src/builtins/shared.ts`, `packages/core/src/builtins/strings.ts`, `packages/core/src/builtins/data.ts`, `packages/core/src/builtins/arithmetic.ts`, `packages/core/src/type/builtin-schemes.ts`, `packages/core/src/type/infer-effect.ts`, `packages/core/src/type/infer-collections.ts`, `packages/core/src/kernel/builtins.ts`, `packages/core/src/mechanics/checked-contract.ts`, `packages/core/src/mechanics/effect-typescript.ts` |
| `(decode Schema input)` in the Effect interpreter returned raw input without schema validation instead of failing with `SchemaError` | Interpreter (`effect-runner.ts` stubbed `decode` to `Effect.succeed(raw)` instead of validating via live Effect `Schema` codecs) | `packages/core/src/mechanics/effect-runner.ts` |
| `(quot x 0)` raised an Int-range error in the Effect interpreter and Effect TypeScript instead of a zero-divisor error | Shared builtins & Effect TS emitter (`shared.ts` delegated `quot` to `checkFormaInt(Math.trunc(a / b))`; `effect-typescript.ts` emitted `__formaInt(Math.trunc(a / b))` instead of `__formaQuot`) | `packages/core/src/builtins/shared.ts`, `packages/core/src/builtins/arithmetic.ts`, `packages/core/src/mechanics/effect-typescript.ts` |
| `(decode ...)` on `Intersect` and `Schema.Class` schemas emitted `Schema.decodeUnknownEffect(Schema.Unknown)` in Effect TS, and unrecognised schema kinds/primitives silently returned `Schema.Unknown` in the Effect interpreter | Effect TS emitter & interpreter (`effect-typescript.ts` missed `class` and expanded `Intersect` refs in `decode`; `effect-runner.ts` fell back to `Schema.Unknown` instead of crashing loudly) | `packages/core/src/mechanics/effect-typescript.ts`, `packages/core/src/mechanics/effect-schema.ts`, `packages/core/src/mechanics/effect-runner.ts` |
