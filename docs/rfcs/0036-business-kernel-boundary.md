# RFC 0036 · Which mechanics belong in Forma?

**Status** · Proposal for reviewing [#324](https://github.com/bjacobso/forma/pull/324). The inventory separates the families for review. No spelling has been removed or migrated. The recommendations below describe future work.

The Onboarded experiment forced a compiler to handle a large real program. That is good evidence for fixing incorrect compilation. It is weak evidence that a helper belongs in every Forma program. A second, independently authored payroll agreement used the same small decision library without a scheduler, a workflow VM, a JSON parser or an account-specific builtin.

## Review by semantic responsibility

| Disposition | Family | Rationale and proposed home |
| --- | --- | --- |
| Keep | Typed nested and multiple record updates, optional key absence, context through callbacks and conditional branches, match binding, constructor disambiguation, recursive declarations | These determine the meaning of ordinary programs. Preserve evaluation order and the distinction between absent, false, zero, null and tagged values. |
| Keep | Strict TS generation, recursive schemas and cross-module identity, source spans, checked imports, diagnostics, inference sharing and incremental emission | Compiler correctness and tooling. Reusing emitted files alone still rechecks edits. |
| Keep | Structural membership, collection reads with explicit absence, stable order, recursive folds, symbolic inlining, witness replay, Lean obligations | Users must get the same observations for the supported values across targets. Test the contracts before expanding the set. |
| Keep as library syntax | Threading, dependent `if-let`, record destructuring where reducible to existing binders | Expand hygienically and retain source locations. Never reserve another special form just to spell a domain operation. |
| Move to collection library | `rest`, `distinct`, `map-indexed`, `filter-indexed`, `sort-with`, `compare-text` | Keep the checked operations during migration. Specify equality, stable order, indices and text ordering first. Fast implementations can remain compiler optimizations. Object identity in generated `distinct` cannot silently stand for structural uniqueness. |
| Move behind explicit recursion semantics | `iterate-while` | Expose bounded iteration and exhaustion as a library result. A platform-specific event budget belongs to the caller. The two-domain slice needed no loop primitive beyond folds. |
| Move to numeric and time libraries | `parse-number`, `finite-power`, `finite-log10`, `fixed-decimal`, `parse-instant`, `iso-instant` | Name the representation, nonfinite behavior, precision, rounding and timezone requirements. The kernel compares explicit integer instants. It never reads a clock. |
| Move to codecs and text libraries | `fold-json`, `json-quote`, `canonical-json`, `slice-text`, `replace-first`, `encode-uri-component`, `locale-language`, `locale-region`, `regex-test`, `regex-scan` | The motivating work was import, document preparation, locale selection and formula compatibility. Specify the wire profile and regex dialect in opt-in modules. A backend intrinsic is reasonable where Forma cannot yet express the implementation. |
| Drop from the implicit core | `sha256-hex` and implicit dependencies required by a single wire format | Keep the existing implementation available via an explicit library dependency for consumers that need it. Avoid a mandatory transitive package for unrelated decisions. |
| Drop as language proposals | Workflow addresses, retries, receipt retirement, deadline order, assignment, policy precedence, compensation, and a universal `World` | No such domain decisions need compiler support. Maintain the rules as editable libraries. |

The inventory in [contracts.ts](../../packages/core/src/builtins/contracts.ts) records target availability. Some entries predate #324 and others gained a new target in this PR. A checkmark for three passes does not establish a common contract.

## A counterexample for first

[The default evaluator](../../packages/core/src/builtins/collections.ts) returns null for both `(first [])` and `(first [nil])`. It preserves a present false. [Ordinary inference](../../packages/core/src/type/builtin-schemes.ts) gives `first` a bare element result. [Effect checking](../../packages/core/src/type/infer-effect.ts) types both `first` and `nth` as Option. Its runner and emitter can distinguish an absent element from a present payload. A caller requiring a bare String from a possibly empty list now fails on the Effect path. See [the executable probes](../../packages/core/test/builtin-contracts.test.ts).

**Proposed migration.** Provide a single checked partial-read operation returning Option in all targets. Preserve the raw reader for legacy macros until their callers are migrated. Test empty, present null, false, zero, negative indices and nested options in the default evaluator, compile-time evaluator, Effect interpreter and standalone output. Drop the inconsistent bare-element contract after migration. A different name for an interim portable library operation is safer than silently changing an existing evaluator.

A second finding came from calling a user-defined function named `perform`. Its definition generated successfully, but an internal call hit the retired algebraic effect form during lowering. Reject reserved declarations at their definition or respect lexical shadowing. The experiment uses `attemptChange`.

## Bar for the next addition

Require two independent consumers, a precise contract for absence and failure, and an example that a typed library or macro cannot implement economically. A kernel rule can earn reuse without earning a builtin. Check the same examples on each promised target, including deliberate failures, and say which observations a proof covers. The [Platform experiment](https://github.com/OnboardedInc/onboarded-platform/pull/264) supplies the first two libraries.
