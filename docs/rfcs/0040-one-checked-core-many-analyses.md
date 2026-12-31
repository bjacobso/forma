# RFC 0040: One checked core, many analyses

| | |
| --- | --- |
| Status | Proposed. No new CLI, analyzer API or enforcement ships with this RFC. |
| Created | 2026-12-30 |
| Extends | [RFC 0022](./0022-programmable-type-system.md) and [RFC 0036](./0036-direction-one-checked-core.md) |
| First experiment | [RFC 0028 finite workflow laws](./0028-bounded-verification.md) |

## Decision

Keep one mandatory language check. Let a project ask additional questions about
the checked program and decide which answers it requires before a build or run.
For example, two teams can compile the same workflow while only one requires
evidence that every release uses a current approval.

Gilad Bracha's [*Pluggable Type Systems*](https://bracha.org/pluggableTypesPosition.pdf)
(2004, §§2–4) separates execution, checking and inference. Forma adopts that
separation for additional analyses. It keeps mandatory typing and explicit
elaboration because generated contracts and runtime operations depend on them.
The independent [kernel](./0038-fail-closed-kernel.md) is currently experimental
and opt-in. A report must say which checks actually ran.

**Invariant.** Fix the source, language, dependencies, target and runtime inputs.
For any two analysis configurations that admit the program, changing analyzers,
their versions or their order must preserve the executable artifact and its
observable behavior. Diagnostics, evidence and admission may differ.

## Which extension owns a decision?

| Question | Owner | Example |
| --- | --- | --- |
| What program did the author write? | Elaborator | Resolve a dictionary and emit the selected argument. |
| Is that term legal? | Language checker and, where supported, independent kernel | Validate the dictionary against the required interface. |
| What else holds about it? | Read-only analyzer | Find a release that accepts stale evidence. |
| May this build proceed? | Project policy | Require a completed check for a particular workflow law. |
| What may happen at runtime? | Runtime and host | Enforce capabilities and redact journal entries. |

Inference engines may propose explicit terms from annotations, HM inference or
editor suggestions. Each proposal faces the same kernel rules. Two well-typed
terms can select different dictionaries, so passing the kernel alone does not
establish behavioral equivalence. Changing inference requires separate
compatibility tests. An analyzer cannot choose a dictionary, insert a coercion,
authorize an optimization or waive a checker error.

### A concrete lowering test

Today [the Effect TypeScript emitter](../../packages/core/src/mechanics/effect-typescript.ts)
uses the target field and inferred value type in `recordLiteral` to decide
whether to unwrap an `Option`. Under [RFC 0037](./0037-target-manifests-and-conformance.md),
resolve this once during lowering. Represent ordinary field construction and
conditional field inclusion as distinct operations. Preserve evaluation order
and evaluate the field expression once.

Test a missing optional field from `None`, a present field from `Some x`, and
a field whose declared value type itself accepts the option. The last case must
retain the option as data. Compare field presence as well as values in the
interpreter and generated TypeScript. Record existing disagreements before
changing either path.

## Evidence and policy

Start with an internal adapter for a single analysis. Give it an immutable
snapshot of the relevant checked declarations, stable binding references and
source origins, plus the model, assumptions and limits it needs. Preserve the
relationship between expanded nodes and authored forms. If a required fact is
unavailable, report the gap at its source. Never silently omit that obligation.

Return findings per obligation. Keep the analyzer's native verdict, scope,
assumptions, bounds, witness when present, and trust account. Reuse the existing
[evidence store](./0029-content-addressed-codebase-store.md). Bind results to
the checked input and dependencies, analyzer and toolchain versions, model
semantics, configuration and budgets. Re-evaluate policy on every use. A
severity change can reuse matching evidence. A changed model must miss the
cache. Never reuse an admission decision as evidence.

For the first experiment, require the release law over the declared finite model.

| Explorer result | Advisory policy | Required policy |
| --- | --- | --- |
| `holds-in-model` with matching scope and trust | Report model limits | Admit for that model only |
| `counterexample` | Show the replayable trace | Block and show the trace |
| `inconclusive`, missing result, crash or stale evidence without a successful rerun | Explain the gap | Block and identify the unmet obligation |

An absent law or an unreachable release cannot satisfy a requirement that
also demands release coverage. Check coverage explicitly. Keep unrelated
findings independent so running a second analyzer cannot erase the first
one's counterexample.

### Trust boundary

A project may require a report without granting its producer authority over
execution. If safety depends on a claim, require independently validated
evidence or enforce the property at runtime. Keep [RFC 0039](./0039-flow-and-linearity-soundness.md)
flow and resource obligations on their existing soundness path. In particular,
a clean flow report cannot turn off journal redaction. Read-only inputs alone
cannot isolate arbitrary native code. The experiment runs repository-owned
code only.

## Next steps and acceptance tests

1. **Pin the boundary.** Add the three record cases above to backend conformance.
   Run a deterministic fixture with a recorded host call with analysis disabled
   and with a read-only observer. Compare emitted executable bytes per target,
   returned values, failures and ordered calls. A changed artifact or extra call
   fails the experiment.
2. **Adapt the finite explorer.** Start with the existing
   [workflow controls](../../packages/prelude-workflow-laws/test/bounded-explorer.test.ts).
   Run the intact model, remove the freshness guard, then exhaust a small state
   budget on the intact model. Match the direct explorer's verdicts, bounds and
   counterexample trace. Replay the stale release and locate the authored
   transition. Test both policy columns, a missing analyzer and a changed budget.
3. **Test composition.** Try [directional contract comparison](./0027-contract-evolution.md)
   with an explicit baseline as a second consumer. Reverse analyzer order and
   compare findings by obligation. Change only the baseline and verify that
   workflow evidence remains reusable. Keep model-specific data in each adapter.
4. **Review before publishing an API.** Use both implementations to decide which
   inputs and verdict metadata are shared. Defer profile syntax, third-party
   loading and prelude distribution until versioning, isolation and failure
   behavior have a separate design.

These experiments can use existing checked representations while kernel coverage
grows. They do not establish a default kernel gate or certify a workflow model
as equivalent to a deployed system.
