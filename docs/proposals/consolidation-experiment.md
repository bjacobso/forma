# Can Forma shed half its source?

This local experiment starts at `9bfa70d8` (0.16.1). It follows a prelude through
checking, SDK generation and multi-file emission. It preserves the kernel as an
independent checker, keeps artifact validation separate from program inference,
and leaves the concrete evaluator available as a differential oracle.

## Counting the cost

Count newline characters in `packages/*/src/**`, including comments, whitespace
and prelude source. Report `.generated.` files separately. Tests, benchmarks,
examples and docs are outside that denominator. No packages moved.

| Measure | Baseline | Experiment |
| --- | ---: | ---: |
| Authored package source | 165,562 | 165,439 |
| Generated package source | 727 | 727 |
| Builder expression lowering, included above | 1,818 | 1,650 |

Net deletion is 123 lines, or 0.074%. Half would require deleting another
82,658. The savings in the builder translator exceed the savings for the
whole change because shared preparation and checking introduce new code.
There is no evidence here for a 50% reduction at feature parity.

## What changed

| Decision | Authoritative implementation | Consumers |
| --- | --- | --- |
| Prelude syntax, source identity and parser errors | `descriptor/bootstrap.ts` retains units with the prelude | descriptor checks, payload contracts, elaboration, builders and Effect schemas |
| Argument convention | `builderLayout` in `descriptor/form-builders.ts` | ordinary and variant builders, Effect wrappers, parity examples |
| Helper dependencies | lexical traversal in `surface/helpers.ts` and the existing Tarjan algorithm | helper reachability and recursive function generation |
| Callback invocation | named callbacks expand to explicit unary lambdas | map, filter and mapcat |
| Inferred types | `type/checked-program.ts` retains the tree, node map, substitution and diagnostics together | source inference and typed Core inspection |
| Program projection | `prepareEmission` in `artifact/emit.ts` | individual emission and batch selection |
| Navigation vocabulary | one resource indexer per workspace | all document revisions in the workspace |

The Effect SDK uses parsed declarations with their original metadata. For an
intrinsic such as FileRef it uses the compiler's contract body directly. A
user-declared type wins. Schema generation no longer slices declarations from
source, joins them as strings, synthesizes a FileRef program and parses it all
again. Source-only preludes remain readable through a fallback.

Batch work is shared only inside a synchronous call. An explicit source
override, custom validator registry, session file resolver or active file
resolution scope disables sharing between selections. Each selection still
filters diagnostics, resolves its module closure, validates and packages its
own result. There is no cross-request cache. Workspace checks use a separate
shared-scope path, so the two benchmarks answer different questions.

## One checked helper

The test in `packages/core/test/checked-helper.test.ts` emits JavaScript from a
checked helper, evaluates both Boolean inputs and compares the emitted result
with the VM. It checks the inferred parameter and condition types and allocates
fresh locals for shadowing. It rejects polymorphic inputs, failed inference
and unsupported applications. The emitter accepts only a unary Boolean helper
with local variables, Boolean and string literals, let, if and keyword records.
It runs only on trusted test fixtures. It has no public entry point.

This demonstrates the handoff to a backend. It does not replace native builder
generation. The existing builder still has separate type and value lowering.
Its handling of syntax, adapters, optional JSON, ordered records and recursive
helpers needs independent coverage before those paths can be retired.

## Reproduction

Use Node 24 and pnpm 10.20. Build the comparison worktree at the baseline first.
Run each build to completion before benchmarking so a clean build cannot remove
modules in use by the other checks.

```sh
pnpm install --frozen-lockfile
pnpm check
node scripts/benchmarks/consolidation.mjs ../forma-baseline
node scripts/benchmarks/consolidation.mjs
node packages/forma/test/workspace-benchmark.mjs
pnpm --filter @forma-language/core exec vitest run test/consolidation.test.ts test/checked-helper.test.ts
```

The batch fixture measures 40 independent artifact selections over 80 linked
declarations in memory. It performs one warmup and three timed calls and prints
the SHA-256 digest of the full results. Compare digests between worktrees.
The workspace fixture checks 100 Markdown documents and 1,000 declarations,
tests lookup and edits, and compares incremental revisions with clean rebuilds.
Times are local observations and carry no CI threshold.

## Measurements

Node 24.14.1, three alternating runs per worktree on the same machine. The
batch figure is the median of nine warm samples. Workspace numbers are medians
of three separate processes. Local checks were running in the background.
Sub-millisecond differences and heap deltas are too noisy for conclusions.

| Operation | Baseline | Experiment |
| --- | ---: | ---: |
| Artifact batch with separate selections | 326 ms | 16 ms |
| Workspace initial compile | 255.4 ms | 233.1 ms |
| Edit one document and check | 197.8 ms | 177.0 ms |
| Add prose and check | 189.1 ms | 165.9 ms |
| Delete and check | 142.3 ms | 132.6 ms |
| Workspace heap delta | 52.6 MiB | 52.9 MiB |

All measured batch outputs had the same SHA-256 digest,
`56771fd133f751b4225c40ae1a67dd952a318a86bed5e42c03d9e7aaee2a9cff`.
The large win comes from eliminating repeated whole-program projection for
each selection. A workspace already emits its declarations in a shared scope.
It still recompiles after a prose edit.

A read-only external consumer probe used five prelude files and one explicit
expression adapter. All 58 selections generated and compiled individually and
together under strict NodeNext with exact optional properties. All 232
individual TypeScript files and all 61 files in the combined SDK matched the baseline bytes.
All 60 enclosing example payloads matched concrete elaboration, with 16 forms
tested directly and 42 reached through children. This is a compatibility
observation on a private corpus. It is separate from the reproducible generic
fixtures in this tree.

With a bootstrapped prelude reused in memory, generating all 58 builders in
one SDK took 32 ms on the baseline and 17 ms here. Generating 58 separate SDKs
took 741 ms and 40 ms respectively. These are medians of five alternating
warm runs after one warmup. The timings exclude bootstrap, disk writes,
TypeScript compilation and runtime tests. The separate calls amplify the cost
of repeatedly reading the same declarations. Most consumers should generate
the combined SDK.

## Promotion criteria

1. Land batch preparation separately with the selection equivalence tests.
   Measure retained heap on a long-lived editor and many distinct preludes.
   Retaining parsed expressions increases the size of a prelude snapshot.
2. Land the SDK changes separately with a frozen consumer input corpus.
   Keep explicit examples with independently written arguments even when
   generated parity tests reuse the signature layout.
3. Keep the checked helper backend experimental. Pick one family of real
   helpers, cover all its inputs and effects, then delete the corresponding
   syntax lowering before extending the backend.
4. Keep the existing host operation registry. Measure specific CLI, MCP and
   REPL duplication before adding another abstraction. No transport, storage,
   kernel or verification feature was removed here.
