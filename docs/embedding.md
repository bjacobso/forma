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

`run`'s `limits.steps` caps evaluation only. Checking and emitting run form
hooks such as `:check` and `:scope` with a separate cap of 100,000 steps per
hook. A form with thousands of fields or choices can exceed it and fail with
`elaborate/validation-failed`. Raise the cap for the whole language with
`createLanguage({ elaborationStepLimit: 1_000_000 })`; `createLanguageFromPackage`
takes the same option.

See the [runnable Node example](https://github.com/bjacobso/forma/tree/main/examples/embed-node)
for a prelude with a checked form, one granted capability, and `node:test` tests.
For installation before publication, follow [Getting started](./authoring.md#setup).

## TypeScript content mapper

The experimental [TypeScript 7.1 content mapper](https://www.typescriptlang.org/docs/handbook/content-mappers/introduction.html)
lets TypeScript import a standalone Forma Effect program directly. Put this
rule in a Forma fence in `src/review.forma.md`.

```forma
(: needs-review (-> Int Bool))
(define needs-review [amount] (>= amount 10000))
```

In `src/app.ts`, import the generated name with its exact source extension.

```ts
import { needsReview } from "./review.forma.md"
const review: boolean = needsReview(10000)
```

Install Forma, Effect 4 and TypeScript 7.1. Register the package at the
top level of `tsconfig.json`. Limit the included files to your program
directory so that unrelated Lisp files and preludes stay out of the project.

```json
{
  "compilerOptions": {
    "strict": true,
    "module": "NodeNext",
    "rootDir": "src",
    "outDir": "dist",
    "rewriteRelativeImportExtensions": true
  },
  "include": ["src"],
  "contentMappers": [{ "package": "@forma-language/forma" }]
}
```

Run `tsc --runExternalCode --noEmit` in a trusted project. The flag allows
the compiler to launch external processes with your permissions. The mapper
uses the source buffer supplied by TypeScript, including unsaved edits.
It recognizes `.forma.md` and `.lisp`. Ordinary Markdown is unaffected.
Error messages retain the Forma diagnostic code and original UTF-16 locations.
Mapped `define`, `type`, `class`, `error` and `service` names participate in
hover, definition, type definition and references where the editor supports
mapped files. Catalog key literals map to their declarations. A property
like `keys.Document` links to a declaration only for a single-member group.
Rename and formatting are disabled for these mappings. Use the Forma
language server for editing Lisp.

Find References connects TypeScript imports and callers with standalone
`define` names, their `:` signatures and resolved value uses inside Forma.
Local bindings with the same spelling are separate. The TypeScript mapper
adds these uses to the virtual editor text only. Node integrations can
request the same spans with `createTypeScriptMapper(options, root, { references: true })`.
Renaming a TypeScript import locally can introduce an alias while preserving
the authored export. The mapper never translates a camelCase edit directly
into a hyphenated Forma name.

### Plan a value rename across direct imports

In a trusted Node project, supply the current program buffer and the complete
set of direct TypeScript importers in your edit scope. The planner uses
the project's TypeScript 7.1 parser for imports. It returns proposed UTF-16
edits without writing files.

```ts
const mapper = await createTypeScriptMapper(options, root)
try {
  const plan = mapper.planRename({
    fileName: "src/review.forma.md", source: markdown, offset,
    newName: "must-review", runExternalCode: true,
    importers: [{ fileName: "src/app.ts", source: app }],
  })
  // plan.before = "needsReview", plan.after = "mustReview"
  // import { mustReview as needsReview } keeps existing callers intact.
} finally {
  await mapper.close()
}
```

Use a standalone `define` with direct relative named imports. Each edit has
an absolute `fileName`, `start`, exclusive `end`, `expected` and `newText`.
Check that the buffers are unchanged, apply in returned order per file
(descending offsets), then typecheck the whole project before saving.
Forma checks the edited program, including configured contracts. Name
capture, builtin names, reserved runtime identifiers, invalid exports
and stale contract names block the plan.

The host owns importer discovery. Files outside the supplied scope,
path aliases, namespace imports, re-exports and computed module names
are outside this operation. Use workspace `renameAt` for resource keys.

For type errors located inside top-level definitions, the mapper tries
one more check with those definitions and their signatures removed.
Independent exports can stay navigable if that check succeeds. The original
errors still block runtime output. Syntax errors and invalid catalogs
do not get this recovery.

### Contracts and resource keys

The [runnable example](https://github.com/bjacobso/forma/tree/main/examples/typescript-mapper)
shows two optional settings under a mapper entry's `options`.

- `contracts` takes entries like
  `{"file":"src/review.forma.md","name":"needs-review","from":"./host.js","type":"Decision"}`.
  The file is relative to the project config. The name is the authored
  `define` name. The module specifier resolves from that document.
  TypeScript checks that the exported value is assignable to the named
  host type. Include the file in the TypeScript program for the check to run.
- `resources` takes a `suffix` such as `.catalog.forma.md` and an ordered
  `preludes` array of paths relative to the project config. These files are
  watched inputs to the mapper. By default each matching document is checked independently
  against the preludes. It exports a `keys` object and a `ResourceKeys` type
  grouped by the kind in each `Declares` slot. For example,
  `ResourceKeys["Document"]` restricts a string to the declared document keys.
  References and arbitrary payload fields do not add keys.

### Building JavaScript

For a trusted ESM package with `"type": "module"` in `package.json`, install
TypeScript 7.1 locally and use the configuration above. Run these commands
from the project directory.

```sh
npx forma build --runExternalCode
node dist/app.js
```

Pass `-p path/to/tsconfig.json` or `--project path/to/directory` to select a
different project. The flag `--runExternalCode` is required because the
project compiler and configured mappers run with your permissions.

TypeScript discovers the inputs, checks both sides of host contracts, rewrites
imports and emits declarations when enabled. During that same check the Forma
mapper saves each runtime projection in a temporary project directory. The
build uses the project compiler to turn those projections into ESM, preserving
paths below `rootDir`. A failed check or output collision leaves previous
output intact. Successful builds copy files into `outDir` without cleaning
stale files. Use a clean output directory for distribution.

The experimental command supports one writable project with a dedicated
`outDir` beneath its directory. Use NodeNext, ESNext or Preserve modules.
Avoid overlapping output names such as `a.ts` and `a.forma.md`. Project
references, incremental or composite builds, source maps, separate
declaration directories, `noCheck`, `noEmit` and declaration-only builds
are unsupported. For type checking alone use `tsc --runExternalCode --noEmit`.

### Custom build tools

To integrate with another build system, use the same mapper options
and absolute project directory with `createTypeScriptMapper` from
`@forma-language/forma/node`. Call `await mapper.project(fileName, source)`
for each input and `await mapper.close()` when finished. Compile the returned
`code` as TypeScript. On a Forma error it is absent and `diagnostics` explains
why. Only TypeScript checks host assignability. Never execute `text`, which
also contains virtual contract checks.

This integration covers standalone Effect programs and resource catalogs.
It does not generate a full prelude SDK or verify workflow laws.

## Vite plugin

The experimental [`@forma-language/vite` package](https://github.com/bjacobso/forma/tree/main/packages/vite)
compiles `.forma.md` and `.lisp` imports in Vite 8.2. It uses the project's
Forma installation (0.22.0 or later) and Vite's TypeScript transform.
Install the plugin as a development dependency. To try an unreleased version,
build and pack it from the repository root with Node 24 and pnpm 10.20.

```sh
pnpm install --frozen-lockfile
pnpm turbo build --filter=@forma-language/vite
pnpm --filter @forma-language/vite pack --pack-destination "$PWD"
```

In your ESM application, install the resulting tarball alongside Vite,
Forma and Effect. In `vite.config.ts` register the plugin.

```ts
import { defineConfig } from "vite"
import forma from "@forma-language/vite"

export default defineConfig({ plugins: [forma()] })
```

Import `needsReview` from the Markdown example above. Run `vite` to see
edits through the normal hot update or page reload behavior. Run `vite build`
for production. Pass the mapper's `resources` option to `forma()` for
catalogs. Resolve paths from the Vite root. Changes to shared prelude files
invalidate the catalogs. Use `?raw` for source text.

The plugin checks Forma and emits runtime modules. Keep the TypeScript
mapper and `tsc --runExternalCode --noEmit` for typed imports and host
contracts. Forma diagnostics point to the source document.

### Runtime source maps

With a map-capable Forma version, Vite development maps runtime frames
to the authored `define` name. Set `runtimeSourceMaps: false` to disable
this. For production, enable both the plugin option and Vite source maps.
Vite can embed entire Markdown documents in source maps, including prose
outside executable fences, even when Forma mappings are off. Exclude
source contents when distributing maps.

```ts
export default defineConfig({
  plugins: [forma({ runtimeSourceMaps: true })],
  build: {
    sourcemap: true,
    rolldownOptions: { output: { sourcemapExcludeSources: true } },
  },
})
```

Node build tools can request `mapper.project(fileName, source, { sourceMap: true })`.
Compose the optional version 3 `sourceMap` with the JavaScript transform
of `code`. The map points to the original file and omits source contents.
It covers standalone value definitions at declaration granularity.
Individual expressions, generated helpers, catalog data and virtual
contract checks have no separate locations. Older peers still compile
without a map.

### Share mapper options across tools

To share the same prelude order, catalog suffix and host contracts, move
the inline mapper options into one strict JSON file. For example, save
this as `forma.mapper.json` in the project root.

```json
{
  "resources": {
    "suffix": ".catalog.forma.md",
    "preludes": ["documents.lisp"]
  }
}
```

Use `"options": { "configFile": "./forma.mapper.json" }` on the
`@forma-language/forma` content mapper entry in tsconfig. Pass that same
object to `forma({ configFile: "./forma.mapper.json" })` in Vite, or to
`createTypeScriptMapper` in Node. Each tool resolves the config path from
its own project root. Prelude paths and contract files inside the JSON
resolve from the JSON file. Contract imports still resolve from the document.

Choose either inline options or a file. Nested includes and implicit discovery
are unsupported. TypeScript and Vite watch the file and its dependencies.
Node integrations should reopen the mapper when a watched file changes.
Use a Forma version with shared mapper config support for this option.
Inline options still work with Forma 0.22.

### Import checked payloads

Catalogs export keys by default. To also expose their data, set
`"payloads": true` inside `resources` in the shared mapper options.

```ts
import { resources, type Resource } from "./library.catalog.forma.md"
const first: Resource = resources[0]
```

`resources` is a readonly tuple of the workspace's top-level declaration
payloads in source order. `Resource` is the literal union of the entries
in this document. Empty catalogs give an empty tuple and `never`.
Use the schema SDK when you need to accept new inputs of a domain type.

Enable payloads only for data suitable for the target environment. The
generated module contains the full payloads, including nested values.
Author locations, workspace metadata and prelude source stay out of this export.
The mapper performs the usual source checks. It does not establish domain
invariants or verify runtime behavior.

### Check related documents together

List documents explicitly in `resources.sources` to share a declaration
scope. A prelude can then declare a document in one file with `Declares`
and require a reference to it in another with `Refers`.

```json
{
  "resources": {
    "suffix": ".catalog.forma.md",
    "preludes": ["documents.lisp"],
    "sources": ["src/docs.catalog.forma.md", "src/reviews.lisp"],
    "payloads": true
  }
}
```

Listed files are catalogs even if their names do not match the suffix.
Other suffix matches stay independent. Use file paths, without globs or
module declarations. Keep one definition per identity, removing local
placeholders that duplicate real declarations in another file.

The mapper checks the saved group once per opened project. Every import
exposes only that document's keys and, if requested, payloads. Missing
documents, duplicate declarations and unresolved references block emission
for the group. A diagnostic in a sibling identifies that file in its message.

Use `mapper.watchedFilesFor(fileName)` to list the external inputs to one
transform. Watch the active file separately. Editing a group member
invalidates the shared group in Vite. A prelude edit affects all catalogs,
and a shared config edit affects every configured import. Older Forma
versions fall back to project-wide invalidation. The compiler rechecks
the whole affected group on the next request.

A transform uses the active
buffer against the saved siblings. It cannot see concurrent unsaved edits
in other tabs. Use `createWorkspace` for coordinated in-memory edits.

## Checking detached IR

`lang.checkIR` checks a closed batch of JSON declarations synchronously. Use
the same API for raw data and for the `{ formName, payload }` pairs returned
by source elaboration. The visible form selects the output contract. A
`kind` inside a payload need not be unique to a form, so the caller supplies
the form name explicitly. Bind that choice to your application's allowed
forms when accepting external data.

```ts
import { createLanguage } from "@forma-language/forma";

const lang = await createLanguage({
  preludes: [{ id: "accounts.lisp", source: `
    (type AccountIR {:key String})
    (form (account key) :types {:key String}
      :extensions {:ir-check {:identity ["Account" "key"]}}
      :ir AccountIR {:key key})

    (type TransferIR {:from String :to String :amount (Int :gt 0)})
    (form (transfer from to amount)
      :types {:from String :to String :amount Int}
      :extensions {:ir-check {:references [["Account" "from"] ["Account" "to"]]
                              :distinct [["from" "to"]]}}
      :ir TransferIR {:from from :to to :amount amount})` }],
});
try {
  const result = lang.checkIR({ declarations: [
    { formName: "transfer", payload: { from: "a", to: "b", amount: 5 } },
    { formName: "account", payload: { key: "a" } },
    { formName: "account", payload: { key: "b" } },
  ] });
  console.log(result.ok, result.sourceHooks); // true, []
} finally {
  await lang.close();
}
```

The checker shares the output contract walk with form construction, including
aliases, closed records, lists, unions and supported refinements. Use JSON
strings for symbols and keyword names. Omit absent properties. Explicit
`undefined`, non-finite numbers, sparse arrays and cyclic data are invalid.
`Json` and `Any` accept arbitrary JSON. Fields requiring `Syntax`, `Type`
or `RuntimeExpr` require source checking. A batch has a shared limit of
200,000 input and contract traversal steps and a payload depth limit of 128.

The optional `:ir-check` extension uses top-level, non-empty string fields.
An identity is a namespace and field pair. References must resolve in the
same batch, including forward references. Each distinct pair names two
fields whose values must differ. These relations run when you call
`checkIR` explicitly, including for declarations coming from source.
They are independent of input holes such as `Refers`, whose values may
have been transformed or discarded during lowering.

An error carries `details.index` for the zero-based declaration index
(`-1` for an invalid batch). The report lists skipped source hooks in
`sourceHooks`. Success only covers the payload contracts and declared
relations. It does not run `:check`, infer lexical scope, check program
terms, call capabilities or supply verification evidence. Keep any
source-only checks in the source pipeline. A valid payload can still
differ from what an author intended, so compare whole outputs separately
when testing a new builder or backend.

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

## Semantic REPL and behavioral comparison

`@forma-language/forma/semantic` exports a browser-safe semantic comparison surface
(zero `node:*` imports) for pinning immutable pure module graphs, inspecting
definitions, forking in-memory candidate edits, comparing behavior on typed
inputs, discovering bounded distinguishing witnesses, and building read-only
review proposals.

```ts
import { SemanticHost, SemanticJsonAbi, createSemanticRepl } from "@forma-language/forma/semantic";

const host = new SemanticHost();
const abi = new SemanticJsonAbi(host);
const repl = createSemanticRepl(abi);
```

`SemanticJsonAbi` limits every incoming JSON string to 2 MiB before parsing.
Pass `{ maxRequestBytes }` as the second constructor argument to change it.
The standard `JsonAbi` and `createDefaultLanguageHost()` keep their existing
behavior and expose no semantic operations.

### Verify a pinned revision

Use `@forma-language/forma/semantic/verification` to check the same laws on
two pinned implementations. The <a href="/playground/read?example=verification" target="_self">expense explorer</a>
runs a finite search in a browser worker. Node callers can also pass a Z3 or
Lean backend from the verification SDK.

```ts
import { compareVerifiedRevisions } from "@forma-language/forma/semantic/verification";
import { createFiniteDomainSolverAdapter, smtBackend } from "@forma-language/forma/verification";

// Both handles belong to the same open SemanticHost session.
const result = await compareVerifiedRevisions(host, {
  sessionId, left: base, right: candidate,
  laws: "(prove limit :vars {:n Int} :when (<= n 7500) :holds (not (needs-manager? n true)))",
  backends: [smtBackend(createFiniteDomainSolverAdapter({ intBounds: { min: 7499, max: 7501 } }))],
  observation: { moduleId: "policy.lisp", exportName: "needs-manager?" },
  argumentsFor: (law, model) => law === "limit" && typeof model.n === "number"
    ? [{ kind: "int", value: model.n }, { kind: "bool", value: true }] : undefined,
});
```

`verifyRevision` checks one handle. Both functions require a self-contained
module with definitions, types, signatures and exports. Named imports of
`and`, `or` and `not` from `forma:kernel` are supported. Other dependencies,
session preludes and custom execution settings are rejected. Supply only
`prove` and `solve` forms as laws. The symbolic input preserves source offsets
by blanking module directives before appending the laws.

Each side returns its revision, law digest and verification report. Inspect
diagnostics, bounds and individual verdicts. A bounded search covers only its
window. The caller maps confirmed counterexamples to positional arguments.
The host compares those cases and any supplied `cases` against both revisions.
With no cases, `comparison` is undefined. A replay can agree on both sides
when both policies share a defect. The comparison digest identifies that
experiment and does not authenticate solver evidence.

The `@forma-language/forma/semantic` export also provides
`runExperiment(source)` and `replayExperiment(bundle)`. The
[experiment syntax and limits](./mcp.md#verify-compare-and-replay) are
shared with MCP and the REPL. Both helpers open isolated sessions and
use the finite solver. To extend direct verification in an embedded
semantic REPL, construct `new SemanticJsonAbi(host, { verificationBackends })`
and pass it to `createSemanticRepl`. Those backends supplement the finite
solver only for `:verify`.

### Host API, witness discovery, and review proposals

- **Session lifecycle on `SemanticHost` (JSON ABI operations `semantic_pin`, `semantic_inspect`, `semantic_try`,
  `semantic_compare`, `semantic_distinguish`, `semantic_propose`,
  `semantic_discard`):**
  - `host.semanticPin({ sessionId, entryModuleId, modules, preludes?, label?, limits? })`
    captures the transitive module graph, ordered preludes, and execution
    profile into an immutable session-local `CapturedGraph` and returns a
    server-issued `SemanticRevisionHandle` (`{ id, graphDigest, profileDigest }`).
  - `host.semanticInspect({ sessionId, revision, target?, moduleId?, maxBytes? })`
    returns qualified names, signatures, direct dependents, author spans, and
    available evidence status (distinguishing unknown from empty).
  - `host.semanticTry({ sessionId, base, edits, label?, limits? })` atomically
    applies digest-checked source replacements or structural `EditScript`s in
    memory to produce a new candidate revision; invalid drafts return
    diagnostics and cannot execute, leaving the pinned base and live session
    untouched.
  - `host.semanticCompare({ sessionId, left, right, observation, cases, limits?, scope? })`
    validates both revisions before executing any case, evaluates one pure
    exported observation (`{ moduleId, exportName }`) per request through
    `checkedRun` with `grants: []` and `hostCalls: 0`, and returns a versioned
    `SemanticCompareReport`. Standalone captured graphs can also be compared
    directly with `compareCapturedGraphs`.
  - `host.semanticDistinguish({ sessionId, left, right, observation, argDomains, seedCases?, limits?, maxGeneratedCases?, shrink?, maxShrinkSteps? })`
    (also exported as standalone `distinguishRevisions`) extracts safe integer
    comparison boundary literals (`pred`, `boundary`, `succ` without overflow)
    from checked expressions, combines them with explicit typed `argDomains`
    and optional `seedCases` under a deterministic case budget, and shrinks any
    discovered witness only while replaying through `SemanticRunner` confirms
    the behavioral difference persists. The returned `smallestObservedWitness`
    and `disclaimer` explicitly report the smallest *observed* witness—never
    global minimality or global equivalence.
  - `host.semanticPropose({ sessionId, base, candidate, evidence?, observation?, comparison?, cases?, distinguishingCaseId?, affectedRequirements?, proposedRequirementEdits?, requirementModuleIds?, capabilityChanges?, ownerQuestion?, ownerAnswer?, validateProposal? })`
    (also exported as standalone `buildReviewProposal` and
    `validateReviewProposal`) operates in two strictly **export-only**
    (`exportOnly: true`, zero disk/branch/store writes) modes:
    - Pass `evidence: result.report.comparisonDigest` from a successful
      `semanticCompare` in the same session. The host retains the latest 16
      comparisons within a total budget of 4,194,304 serialized UTF-16 code
      units. A repeat replaces the previous result for those inputs. Oversized
      reports are returned but cannot be used for export. Reduce the corpus or
      witness limit and compare again. Reset and close release all evidence.
      A full inline report, observation or case list must match the snapshot.
      Both modes return `semantic/mismatched-evidence` for expired or inconsistent
      evidence. Standalone review helpers assume trusted input and cannot
      attest to execution.
    - **Build mode** (`validateProposal` omitted): auto-diffs `base` vs.
      `candidate` into `proposedImplementationEdits` (rejecting requirement/test
      rewrites via `semantic/requirement-rewrite-rejected`), binds content-addressed
      digests for base, candidate, observation, typed corpus, comparison evidence,
      runner version, execution policy (`policyFingerprint`), and transitive
      dependencies (`dependencyDigests`), keeps `affectedRequirements` and
      `proposedRequirementEdits` (`autoApply: false`) strictly separate, and
      returns `{ ok: true, proposal, validation, diagnostics }`.
    - **Validate mode** (`validateProposal` supplied): revalidates an exported
      proposal against live pinned `base`/`candidate` graphs and fails closed on
      stale heads (`semantic/stale-proposal`), mismatched or inconclusive
      evidence (`semantic/mismatched-evidence`), altered transitive dependencies
      (`semantic/altered-dependency`), or requirement/test rewrites
      (`semantic/requirement-rewrite-rejected`).
  - `host.semanticDiscard({ sessionId, revision })` releases a revision handle.
- **Interactive REPL commands & runnable example:** The host REPL exposes all
  seven operations as `:pin`, `:inspect`, `:try`, `:compare`, `:distinguish`,
  `:propose`, and `:discard` (with session-local aliases and `--json` for
  canonical payload parity across SDK, MCP, and REPL; `:compare` and
  `:distinguish` never invoke the generated Effect runner, and `:propose` is
  strictly export-only). See
  [`examples/semantic-repl`](https://github.com/bjacobso/forma/tree/main/examples/semantic-repl)
  for a standalone public-SDK consumer demonstrating the 32-case expense-rules
  comparison (`3 / 2 / 1 / 0`), withheld 28-case comparison + `semanticDistinguish`
  discovering `meals:10000`, export-only `semanticPropose` with stale-base
  rejection and zero writes, and a second shipping-quote domain where only an
  imported helper changes.

### Scope, supported pure values, cleanup, limits, and reproducibility

- **Scope:** Pure Forma module graphs only—modules declaring `service`,
  `layer`, `Effect` annotations, or host capabilities are rejected before
  execution (`semantic/unsupported-effect`). One pure exported observation is
  evaluated per comparison (multi-output scenarios use a pure Forma wrapper
  returning a record). Revisions are strictly session-local and in-memory;
  cross-process revision persistence is not implemented.
- **Supported pure values (`SemanticTypedValue`):** Lossless structural
  comparison over `nil`, `bool`, safe `int` (`Number.isSafeInteger`), finite
  `float` (`Number.isFinite`), `string`, `keyword`, `symbol`, order-preserving
  `list` and `vector`, order-insensitive `record` and `map`, `none`, `some`,
  `variant`, and explicit `domain-error` outcomes. Functions, opaque host
  values, and resources are rejected (`semantic/unsupported-value`); non-finite
  floats and unsafe integers are rejected (`semantic/invalid-value`). Unlike
  `createLanguage().run()`, semantic comparison never coerces through lossy
  plain JSON or compares rendered strings.
- **Cleanup & isolation:** Revision handles are resolved strictly within their
  owning session; foreign, evicted, or discarded handles fail closed with
  `semantic/unknown-revision`. Release handles with `semanticDiscard`, and
  always call `closeSession` (or `resetSession`) when done—both clear the
  session's revision registry and comparison evidence. Reset preserves the
  transaction snapshot.
- **Limits (`SEMANTIC_DEFAULT_LIMITS` / `SEMANTIC_MAX_LIMITS`):** Caps are
  validated before allocation: `maxCases` (`64` / `512`), `steps` (`50_000` /
  `250_000`), `timeoutMs` (`2_000` / `10_000`), `maxExpansionSteps` (`10_000` /
  `50_000`), `maxResultBytes` (`65_536` / `1_048_576`), `maxWitnesses` (`16` /
  `128`), `maxRevisionsPerSession` (`16` / `64`), `maxModulesPerGraph` (`32` /
  `128`), and `maxModuleBytes` (`256_000` / `1_048_576`), with fixed
  `hostCalls: 0` and `maxValueDepth: 64`. Always pair `steps` with `timeoutMs`
  so imported library initialization stays bounded.
- **Reproducibility & unknown outcomes:** `comparisonDigest` is computed over
  ordered `(left.graphDigest, left.profileDigest)`, `(right.graphDigest,
  right.profileDigest)`, `observation`, canonicalized `cases`, `scope`,
  `runnerVersion`, `effectiveLimits`, and `generationOptions`—excluding opaque
  handle IDs, timestamps, and host paths. Every case contributes once to
  `equal`, `changed`, or `unavailable`. `unavailable` on either side wins (even
  if both sides fail identically) and sets `status: "inconclusive"`, while
  preserving known differences in `changed` and `witnesses`. Lowering
  `maxWitnesses` sets `truncated: true` without reducing `changed`.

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
