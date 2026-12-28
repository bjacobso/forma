---
"@forma-language/forma": patch
---

Align runtime behavior between the in-process Effect interpreter (`runEffectProgram` / `runElaboratedEffectProgram`) and generated Effect TypeScript, backed by a new `conformance/backend-parity/` suite:

- **Breaking:** The in-process Effect interpreter now checks the JavaScript safe integer range on `Int` arithmetic and rounding (`+`, `-`, `*`, `abs`, `floor`, `ceil`, `round`, `sum`, `mod`, `quot`), rejects `(quot x 0)`, normalizes `Int` `-0` to `0`, and uses IEEE 754 `Float` equality (`NaN != NaN`, `-0.0 = 0.0`) rather than `Object.is`. Programs that previously relied on unchecked `Int` overflow, `(quot x 0)` returning `Infinity`, or `(= NaN NaN)` returning `true` in the interpreter must use `Float` or guard divisors and `NaN` explicitly.
- **Breaking:** Generated Effect TypeScript now retains `__formaInt` safe-integer checks on direct-style lifted `Int` arithmetic/builtins (such as `(+ x (S.get 1))`) and first-class `Int` operators (such as `(reduce + ...)`). Programs that overflowed `Int` through lifted or first-class arithmetic now fail with a `RangeError` as documented.
- Generated Effect TypeScript now compares records, `Option` values, and composite `includes?` elements structurally (with IEEE `NaN != NaN`) instead of by reference, emits `true` / `undefined` for nullary `(and)` / `(or)`, and renders `Unit` (`nil`) as `""` in `str`.
- The in-process Effect interpreter now supports first-class builtins and operators (such as `(reduce + 0 [1 2 3])` and `(map upcase ["a" "b"])`) and evaluates nullary `(or)` to `Unit` (`nil`).
