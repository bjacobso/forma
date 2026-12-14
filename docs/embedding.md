# Embedding Forma

The **experimental** `createLanguage` facade in `@forma-language/forma` checks and
runs source through the TypeScript language host. It needs no Effect imports
or session management. Its API may change before Forma stabilizes.

```ts
import { createLanguage } from "@forma-language/forma";
const lang = await createLanguage({
  preludes: [{ id: "app.lisp", source: "(define greeting \"Hello\")" }],
  capabilities: {
    echo: {
      arity: 1,
      typeScheme: {
        kind: "function",
        params: [{ kind: "type", name: "String" }],
        result: { kind: "type", name: "String" },
      },
      handler: async (name) => ({ ok: true, value: String(name) }),
    },
  },
});
try {
  const source = "(echo greeting)";
  console.log((await lang.check(source, { sourceId: "main.lisp" })).type);
  // { kind: "named", display: "String", name: "Str" }
  console.log((await lang.check("(echo 42)")).ok); // false; handler is not called
  console.log(await lang.run(source, { limits: { steps: 100_000, timeoutMs: 2_000 } }));
} finally { await lang.close(); }
```

`check` returns `{ ok, type?, diagnostics }` without evaluating the checked
source. `run` checks first and returns `{ ok, value?, printed?, type?, diagnostics }`.
A failed check prevents evaluation and capability calls. Each operation uses the
loaded preludes; program definitions are not retained between runs. Prelude
initialization itself validates and evaluates declarations with `kind: "prelude"`.
Invalid preludes reject creation with `LanguageInitializationError`, whose
`diagnostics` explain the failure; the session is released.

See the [runnable Node example](https://github.com/bjacobso/forma/tree/main/examples/embed-node)
for a prelude with a checked form, one granted capability, and `node:test` tests.
For installation before publication, follow [Authoring](./authoring.md#setup).

## File modules as vocabulary

Use `modules` for ordinary exported file modules; `preludes` remains available
for legacy shared-scope sources. Module IDs are bundle-relative `.lisp` paths; supply imported files
in the same array. Every supplied module's exports become automatic imports into
checked and run programs, under the normal import collision rules. Private names
remain private. A program's explicit `sourceId` must differ from loaded module IDs;
the default program ID avoids collisions automatically. The facade builds a reexport barrel and selects it through the
engine's existing project-prelude mechanism. A failed module check rejects
creation with `LanguageInitializationError`.

```ts
const lang = await createLanguage({
  modules: [{
    id: "policy.lisp",
    source: `(export allowed?)
             (: allowed? (-> Int Bool))
             (define allowed? [amount] (<= amount 7500))`,
  }],
});
try {
  console.log(await lang.run("(allowed? 5000)")); // value: true
  console.log(lang.describe().functions); // allowed?, with its signature
} finally { await lang.close(); }
```

Legacy preludes retain their shared declaration scope. With `modules` configured,
programs use the isolated file-module core and explicit or automatic module imports;
they do not inherit legacy prelude bindings. The facade is browser-safe and does not read filesystem paths;
Node applications can read their own source strings before creating it.

## Capabilities and values

A capability declares its `arity` and a synchronous or asynchronous `handler`.
Only configured names become host builtins. A call to an ungranted name fails
checking with an unbound-symbol diagnostic. Any unexpected suspended call without
a handler also fails with `host-effect/failed` instead of waiting indefinitely.
A capability may supply the host's `typeScheme`; otherwise its parameters and
result use the host's permissive `{ kind: "any" }` scheme, with its declared arity. A check then reports
the call's result type as `Unknown` (`{"kind":"display","display":"Unknown"}`), and
any argument is accepted. Use an explicit scheme, as in the example at the top of
this page, for stronger checks. Handlers must honor that scheme; returned JSON is not checked against it.

Handlers receive the existing plain-JSON value projection. Nil becomes `null`,
lists and vectors become arrays, and maps become objects. Keywords keep their
colon; symbols become strings. Map key kinds and collection distinctions are
lost, nonfinite numbers project to `null`, and functions and opaque values project
to descriptive records rather than callable JavaScript values.

Return `{ ok: true, value }`, where `value` is JSON: null, booleans, finite
numbers, strings, arrays, or plain objects. Safe integral numbers become Forma
Int, other numbers become Float, arrays become vectors, and object keys become
string map keys. Invalid values produce `host-effect/failed`. The run's `value`
uses the same plain-JSON projection; `printed` preserves Forma's printed syntax.

For a handler failure return `{ ok: false, diagnostics: [...] }` with at least
one error diagnostic containing a `code`, `severity: "error"`, and `message`.
The host preserves these diagnostics. A thrown exception or rejected promise
becomes a generic `host-effect/failed` diagnostic, without exposing exception
text. An empty failure list also produces `host-effect/failed`.

## Limits and lifecycle

`limits.steps` maps directly to the host evaluation step limit. `timeoutMs` is
a deadline from 0 to 2147483647 milliseconds, starting after checking. The
engine checks it inside the VM loop, so a pure computation that never calls a
capability stops with `limit/time`. While waiting for a capability it races the
handler, calls `abortEvaluation` with the suspended evaluation ID, and returns
`evaluation/aborted`. The handler itself is not canceled and may still finish or
perform side effects. A result finishing after its deadline is reported as
aborted. Limits do not apply to prelude initialization or checking.

`lang.describe()` returns `{ forms, functions, types, diagnostics }`, the same
projection as the host's `describe` operation (JSON request: `{ op: "describe",
sessionId }`). Forms include identifiers, typed slots with required/many flags,
result strategy, IR type, docstring, and checked example source. Functions include
explicit or inferred signatures and preceding documentation comments; types include
their authored declarations. Metadata comes from the descriptor registry and the
same source extractor used by the prelude reference pages. Module descriptions
follow exports, including reexports; private helpers are omitted. Module examples
are checked in their defining module's scope, and invalid examples reject language
initialization. Legacy prelude examples are validated when the prelude loads.

Use `forma describe entry.lisp --format md` for an agent-readable reference, or
`--format json` for the same data. The default format is Markdown, ordered as
forms, functions, then types. For legacy preludes use
`forma describe --prelude app.lisp`; repeat `--prelude` for an ordered stack.
`await lang.emit(source, { sourceId: "main.lisp" })` delegates to host emit,
returning validated canonical IR artifacts with elaborated declarations and
diagnostics. It does not run the program.

Await active operations before `await lang.close()`. Closing is idempotent and
releases the session; operations after close reject with an error. Invalid
`timeoutMs` options reject with `RangeError`.

## Resource budgets

`checkedRun` (host operation and JSON ABI) runs accepted source under budgets.
Each applies when `limits` omits it:

| Limit | Default | Failure code | Meaning |
| --- | --- | --- | --- |
| `steps` | 50,000 | `limit/steps` | VM instructions |
| `timeoutMs` | 5,000 | `limit/time` | Wall clock from the start of the run, covering checking-time expansion and evaluation. Time paused on a host call is not counted. |
| `maxExpansionSteps` | 10,000 | `limit/expansion` | Compile-time evaluation steps summed across all macro calls and macro definitions in the source |
| `maxResultBytes` | 1,048,576 | `limit/result-size` | UTF-8 bytes of the printed result and of its projection |
| `hostCalls` | 1,000 | `limit/host-calls` | Capability calls; the run fails at the call that would exceed it, before the host sees it. A grant's `maxCalls` bounds one capability. |

A limit failure is `{ status: "failed", stage: "limit" }` with the coded
diagnostic first; `details.limit` records the configured value. A run stopped by
`abortEvaluation` is `{ status: "failed", stage: "aborted" }` with
`evaluation/aborted`.

The deadline and abort flag are checked every 64 VM steps, and the VM yields to
the event loop every 4,096 steps, so an `abortEvaluation` request that arrives
while a pure loop runs is delivered. Pass your own `evaluationId` to `checkedRun`
to know which evaluation to abort before it pauses:

```ts
const running = host.checkedRun({ sessionId, source, grants: [], evaluationId: "job-7" });
// elsewhere, in the same JavaScript thread:
await host.abortEvaluation({ sessionId, evaluationId: "job-7", reason: "user cancelled" });
console.log(await running); // { status: "failed", stage: "aborted", ... }
```

`evaluateInSession` and `replSubmit` take the same `timeoutMs`,
`maxExpansionSteps` and `maxResultBytes`, but have no defaults for them. Macro
expansion and the result projection are bounded; the type checker is not, and
neither is memory. Those need the isolation below.

## Isolating untrusted source

> [!WARNING]
> The TypeScript engine is an interpreter inside your JavaScript realm. Grants,
> the type check and budgets stop mistakes and runaway loops; they do not contain
> hostile code. A defect in the reader, expander, evaluator or a builtin could
> expose host objects or crash the process. Allocation is not bounded: a program
> can build large values within its step limit and exhaust memory. Cooperative
> budgets also cannot interrupt a hung host builtin or a defect that never reaches
> the VM loop.

For input you do not trust, run the engine somewhere you can kill it, and treat
the boundary as a message channel. Whatever you place in the isolate, the
capability handlers that answer host calls stay the trust boundary: validate their
arguments and enforce policy (for example, confine paths to a directory).

### `node:worker_threads`

[`examples/worker-isolation`](https://github.com/bjacobso/forma/tree/main/examples/worker-isolation)
runs `checkedRun` inside a Worker and ships a self-contained `node --test` suite.
The parent posts `{ source, limits }`; the worker owns the session, answers each
`host-call` itself, and posts back the final `CheckedRunState`.

```ts
const worker = new Worker(new URL("worker.mjs", import.meta.url), {
  resourceLimits: { maxOldGenerationSizeMb: 128 },
});
const backstop = setTimeout(() => worker.terminate(), 10_000);
```

Use all three layers. Budgets give a precise, coded failure for ordinary
runaways. `worker.terminate()` after your own deadline stops a worker that
ignores them. `resourceLimits` turns a memory bomb into a worker crash instead of
a parent crash. Create a fresh worker per untrusted job, or per tenant, and
terminate it afterward; a worker shares the process, so this limits blast radius
and does not provide a security boundary against engine defects. For that, use a
child process with operating-system limits.

### Cloudflare Workers

Run each untrusted job in its own isolate. In a Worker, bind the Forma host in a
separate Worker (or Durable Object) and call it through a service binding, so the
caller keeps its secrets and bindings out of the isolate that runs untrusted
source:

```ts
// runner Worker: owns the engine, has no bindings besides what it must answer
export default {
  async fetch(request: Request): Promise<Response> {
    const { source, limits } = await request.json();
    const host = createDefaultLanguageHost();
    const { sessionId } = await host.openSession();
    // checkedRun, answer host calls from an allow-list, return the final state
  },
};
// caller Worker: env.RUNNER.fetch(...) with its own subrequest timeout
```

Cloudflare enforces CPU time and memory per isolate, which covers what cooperative
budgets cannot; keep `timeoutMs` below the platform CPU limit so a run fails with
`limit/time` rather than being cut off. The engine has no Node dependencies in the
facade (`createLanguage`, `createDefaultLanguageHost`), but this repository does
not yet ship a tested Cloudflare runner, so verify limits against your own plan
before relying on it.

## Verification backends

Try the <a href="/playground/read?example=verification" target="_self">expense explorer</a>. The Reader
displays recorded solver and proof evidence. **Replay** runs only the selected
bundled policy in the browser. The [reproduction instructions](https://github.com/bjacobso/forma/tree/main/examples/verified-expenses)
use locally installed Lean 4 and Z3.

The experimental `@forma-language/forma/verification` API accepts pure symbolic
programs with `prove` and `solve` forms. It elaborates a program once and sends
each obligation to the requested backends. Application code chooses the plugins
and binaries. Source programs cannot register or launch tools.

```ts
import { verifyWithBackends, smtBackend } from "@forma-language/forma/verification";
import { createLeanBackend, createZ3CliAdapter } from "@forma-language/forma/node";

const source = "(prove positive :vars {:x Int} :when (> x 2) :holds (> x 0))";
const report = await verifyWithBackends(source, [
  smtBackend(createZ3CliAdapter()), createLeanBackend(),
], { sourceId: "positive.lisp", timeoutMs: 5000 });

for (const row of report.evidence) {
  console.log(row.name, row.backend, row.answer.status, row.assumptions);
}
```

Inspect diagnostics first. A malformed program produces no evidence.
Require a result for each expected obligation and backend. An empty report
provides no guarantee. Hashes bind the report to the source and symbolic
semantics version. They do not authenticate the producer.

| Answer | Interpretation |
| --- | --- |
| `checked` | The backend reports a checked proof of the translated law. The Lean adapter requires successful elaboration and a recognized axiom report. It permits only `propext`, `Quot.sound` and `Classical.choice`. |
| `unsat` | The solver reports no model for the query. For `prove` the query searches for a violation. For `solve` it searches for a witness. An impossible premise can make a law vacuously true. |
| `counterexample`, `witness` | Forma replayed a backend model against the authored expressions. |
| `unknown`, `unsupported` | No conclusion. Check the reason for failed replay, missing tools, timeouts, failed tactics or an unsupported fragment. |

Use `smtBackend(adapter)` for SMT-LIB solvers. The browser-safe
`createFiniteDomainSolverAdapter()` handles finite domains and returns unknown
for unbounded integers. To add another prover, implement `VerificationBackend`.
Supply a name, translator version, explicit assumptions and
`verify(obligation, timeoutMs)`. Return a model for central replay, a checked
artifact with its axioms, an unsatisfiability result, or an explanation of
why the backend cannot decide. Plugins are trusted host code and must enforce
their own budgets. Use trusted executables and isolate untrusted workloads.

The Lean exporter handles a restricted Boolean and linear integer fragment,
including flattened record fields, conditionals and sequential bindings.
It generates a fixed theorem and tactics from symbolic terms. It declines
`solve`, enums and unsupported operations. Both external tools reason about
mathematical integers. Forma checks the safe integer range at runtime.
These reports assume correct translation and do not certify overflow safety,
the compiler, generated targets or host effects.

## Effect signature analyses

An application can run independent policies over the same successful HM check.

```ts
import { checkEffectProgram } from "@forma-language/forma/type";
import { analyzeEffects, allowEffects } from "@forma-language/forma/effect-system";

const checked = checkEffectProgram("(: answer (Effect Int)) (define answer (succeed 42))");
if (checked.ok) {
  const findings = analyzeEffects(checked, ["answer"], [
    allowEffects({ requirements: [], errors: [] }),
    {
      name: "single-service",
      analyze: ({ requirements }) => ({
        status: requirements.some(key => key.startsWith("$")) ? "unknown"
          : new Set(requirements.map(key => key.split(".")[0])).size <= 1 ? "pass" : "violation",
      }),
    },
  ]);
  console.log(findings);
}
```

An omitted allowlist dimension is unrestricted. An empty list forbids every
concrete member. A service name covers its methods. An unresolved effect
variable in a constrained dimension yields `unknown` unless a known violation
already decides the result. Require the expected findings and explicit passes.
The analyses inspect operational signatures. They cannot infer call counts,
execution order or information flow from those sets. HM still owns inference
and the host enforces capabilities.

## Specification coverage

[Open the coverage experiment](https://forma-lang.com/playground/read?example=coverage).
The Coverage tab runs the current text in a local worker on request. A receipt
for $75.01 changes outcome when the meal limit moves from $75 to $100. Both
original laws still pass. Review a single example or the broader authored law,
then rerun to see which changes it catches. Edits stay in memory.

```ts
import { analyzeCoverage } from "@forma-language/forma/verification";

const source = `
(define heavy? [weight] (> weight 5))
(prove lightweight
  :vars {:weight Int}
  :when (<= weight 5)
  :holds (not (heavy? weight)))`;
const report = await analyzeCoverage(source, { thresholds: [10] });
for (const mutation of report.mutations) {
  if (mutation.status === "survived") {
    console.log(mutation.edit, mutation.difference?.input, mutation.difference?.suggestedLaw);
  }
}
```

Supply one pure Boolean decision with simple parameters and one to eight
uniquely named `prove` laws in the symbolic fragment. Use the same parameter
names and Int or Bool types in the laws. Each parameter must appear in at
least one variable declaration. A law may quantify over a subset. Keep the
input within 8,192 characters and supply up to four optional integer thresholds.

The scan toggles strictness on binary order comparisons inside the definition
and moves integer limits on the right by one or to the supplied thresholds.
It runs each edit independently against the original laws. It samples both
Boolean values and integer neighbors around zero, literals and proposed
limits. The grid is capped at 128 cases and 32 edits. Oversized or unsupported
inputs and failed baseline evaluation reject the request. If a baseline law
already fails, inspect its violation before comparing changes.

| Result | Meaning within the sampled inputs |
| --- | --- |
| `detected` | A law failed after the edit. Each failed law identifies its own input. |
| `survived` | The decision changed and no law failed. Review the first observed difference. |
| `unchanged` | No decision difference or failed law was observed. Equivalent behavior outside the sample remains unknown. |
| `unknown` | The edited program could not be evaluated within the budget. |

Each law's `applicable` count measures rows where its premise held. Zero
means the sample never exercised it. Suggestions preserve the original
decision at one input. Confirm the intended behavior before adopting one.
Bind edit offsets to the returned source hash and invalidate results on edit.
Use a worker with a wall-clock limit for untrusted or interactive workloads.
This API evaluates code. It provides no universal proof or guarantee that
all relevant cases have been explored.

## Bounded decision synthesis

[Open the semantic laboratory](https://forma-lang.com/playground/read?example=lab).
Start with the same kind of decision and laws as coverage. Mark one missing
comparison in the function body with `(?decision parameter)`. This marker
belongs to the search API. Only the completed source is a Forma program.

```ts
import { synthesizeDecision } from "@forma-language/forma/verification";

const sketch = `
(define heavy? [weight] (?decision weight))
(prove lightweight
  :vars {:weight Int}
  :when (<= weight 5)
  :holds (not (heavy? weight)))`;
const limits = [5, 10];
const first = await synthesizeDecision(sketch, limits);
console.log(first.question?.input); // { weight: 6 }

// Suppose the policy owner confirms that a weight of 6 is heavy.
const yes = first.question?.choices.find(choice => choice.answer);
if (yes) {
  const next = await synthesizeDecision(sketch + "\n" + yes.law, limits);
  console.log(next.candidates.filter(c => c.status === "survived"));
}
```

The search substitutes both `>` and `>=` for each distinct limit. Supply one
to four safe integer limits and an Int parameter. The same grid of up to 128
inputs is used for every candidate. Inspect each candidate's completed
`source`, law applicability and first violation. The search rejects the
request if a candidate cannot be checked or evaluated.

| Status | Evidence |
| --- | --- |
| `inconsistent` | Every comparison tried failed a law on a sampled input. |
| `unique` | Exactly one survived this search. |
| `indistinguishable` | Multiple survivors agreed on every sample. |
| `ambiguous` | A sampled input separates the survivors. |

For an ambiguous result the search maximizes the size of the smaller group
of survivors, taking the first such input in grid order. Each answer proposes
a law about that input alone. Review it before appending it to the sketch.
Keep the sketch, limits and accepted laws together to reproduce the search.
The eight-law and source size limits also apply after adding an answer.

A surviving comparison may still fail elsewhere. To check its translated laws
with external backends, pass its completed source to `verifyWithBackends`.
The browser uses local samples and runs no external prover.

### Solver-guided counterexample refinement

For opt-in counterexample-guided search, `@forma-language/forma/verification`
also exports `refineDecisionSearch(sketch, thresholds, options)` (browser-safe;
external solver adapters are supplied by the caller). It starts from the same
sampled grid, sends each surviving candidate's laws to the configured `backends`
under finite `DEFAULT_REFINEMENT_BUDGETS` (and an optional `AbortSignal`),
replays any refuting solver model in the Forma evaluator, adds deduplicated
witnesses to the shared corpus, and retests remaining candidates. Results
distinguish `supported`, `sampled`, `ambiguous`, `unresolved`, `exhausted`,
`cancelled`, and `budget-exceeded` — a missing backend or sample-only survivor
is never promoted to a proof.

See the [verified ledger example](https://github.com/bjacobso/forma/tree/main/examples/verified-ledger)
for a complete dual-interpretation experiment combining pure Forma laws, Z3 and
Lean 4 backends, generated Effect 4 TypeScript, and bounded repair, and
[RFC 0032](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0032-dual-interpretation.md)
for its trust contract and normalized report schema.
