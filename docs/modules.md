# File modules

Forma source files use `.lisp`; project metadata uses `forma.json` (or a `"forma"` key in `package.json`) and `forma.lock`.

RFC 0002 implements isolated file modules and a stage 2 compile-time library
slice in the TypeScript engine. A file's definitions are private. Source loading registers files;
it does not publish their bindings into a host session.

```lisp file=identity.lisp
(export identity)
(define identity [value] value)
```

```lisp file=names.lisp
(export Name label)
(type Name (Brand String))
(: label (-> Name String))
(define label [name] (str "Hello, " name))
```

```lisp fragment file=main.lisp
(import "./identity.lisp" [identity])
(import "./names.lisp" :as names)
(export greeting)
(define greeting (names/label (names/Name (identity "Ada"))))
greeting
```

Named imports expose only the selected exports. Namespace aliases use `/`;
`names/Name` and `names/label` retain their original declaration identities.
Each imported polymorphic function is instantiated independently at each call.
A barrel preserves those identities:

```lisp fragment
;; public.lisp
(export-from "./names.lisp" [Name label])
```

Exporting a tagged type makes its constructors available through that type:

```lisp file=status.lisp
(export Status)
(type Status (Tagged (Ready {:message String}) Empty))
```

```lisp file=reader.lisp
(import "./status.lisp" [Status])
(Status.Ready {:message "Ready"})
;; Ready is not a bare imported name.
```

Match patterns can use the expected type to identify a constructor. For
example, when `value` has type `(Option Status)`, the pattern
`(Some (Ready row))` resolves `Ready` through `Status`. This also works with
the explicit spelling `(Some (Status.Ready row))`. Constructing a value in
an expression still requires the imported type name.

Classes and errors retain nominal identity; brands and tagged types from two
files remain distinct even when their names and representations match. All
stage-1 type exports are transparent. Public signatures must export the owning
nominal types and services they mention. Constructor-only and opaque exports
are not implemented.

The implicit module core consists of intrinsic syntax, evaluation primitives,
primitive/container types, and the current Effect-value authoring forms. `type`,
`class`, `layer`, and `do!` remain built in; `service` and `error` are defined
by the bundled `forma:effect` library, which every Effect program uses without
an import. Kernel sugar can be
imported as `forma:kernel`; it is not automatically loaded into file
modules. `forma:clojure` is an optional compatibility macro library with
Clojure spellings such as `defn` and `if-let` (canonical Forma uses `define`
and `fn`), described in [Clojure spellings](./clojure.md). A macro in scope may
claim a retired spelling (`def`, `defn`, `defmacro`, `lambda`, `let*`); an
unclaimed one reports
`surface/invalid-form` with its replacement, such as `Use define instead of defn`.
Explicitly configured host variables remain available. Source-loading and legacy
descriptor-prelude APIs do not add library bindings to module scopes.
Typeclass instance imports and coherence remain deferred.

## Bundled libraries

Reserved specifiers import the libraries shipped with the engine:

```lisp
(import "forma:kernel" [and or not])
(import "forma:test" [test is is=])
(import "forma:clojure" [defn if-let])
(import "forma:routes" [route])
(import "forma:effect" [do bind pure])
```

The available names are `kernel`, `test`, `clojure`, `routes`, `effect`, and the
Effect descriptor libraries below. `forma:effect` writes Effect steps as
`(do (bind x eff) (let y value) result)`, which expands to `do!`; a `do`
without `bind` or `let` steps keeps its core meaning. They need no
`forma.json` dependency, vendored copy, or filesystem path. Their source strings
are embedded from `preludes/modules/` and work in Node, browser hosts, and the
installed npm distribution. The engine reserves the `forma:` scheme before host
or package lookup; unknown names report `module/specifier` with available names.
Each module's ID is its specifier, such as `forma:kernel`, so interfaces and
binding/contract identities contain no checkout or installation path. Bundled
sources follow the engine version rather than a separately locked dependency.
Relative imports inside these libraries resolve only to other embedded library
sources. Importing libraries does not add their exports to unrelated modules.

## Compile-time libraries

Forms and macros use the same imports and visibility rules as values and types.
A form retains its defining module's private projection helpers, patterns, hole
types, checks, contracts, and editor metadata. Macro helper references retain
definition-site identity; caller syntax retains caller bindings. The implemented
hygiene covers generated `fn` and `let` binders; other binding constructs still
need further work.

```lisp fragment
;; stripe.lisp
(export price)
(type PriceDecl Symbol)
(type PriceIR {:name Symbol :label String :amount Int})
(define display-label [label] (str "Stripe: " label))
(form (price name label amount)
  :types {:name (Declares PriceDecl) :label String :amount Int}
  :ir PriceIR
  {:name name :label (display-label label) :amount amount})

;; billing.lisp
(import "./stripe.lisp" [price])
(export Monthly Annual prices)
(price Monthly "Monthly" 1200)
(price Annual "Annual" 12000)
(define prices [Monthly Annual])
```

`Declares` contracts introduce declaration exports. Each declaration has its
invoking module's identity and a classification, declaring-form identity, and
source span. During pure elaboration it is a descriptor with `:identity`,
`:classification`, and `:data`. Private helpers retain the form library's scope.
The `prices` export is inspectable pure data for another form's typed data hole.
Exported types carry public schema syntax. Declaration and data interfaces carry
compile-time schemes separately from runtime schemes; classification does not
manufacture a runtime constructor.

A form's `:ir` type can be one another module exports, so forms with different
syntax in different libraries can produce the same IR. The imported type brings
the definitions it refers to under their resolved identities, and payloads are
checked against them; an exported type that reaches a private type is rejected
with `module/private-type`. Each declaration's data records `contractId`, a
SHA-256 identity of its `:ir` type and every type that type reaches. Two
declarations that produce the same imported type share it.

The complete [Stripe → Salesforce fixture](https://github.com/bjacobso/forma/tree/main/conformance/compile-time-modules)
uses `billing/prices` to derive picklist entries and checks imported references
at their authored spans. Data provenance contains paths into the elaborated
value and source declaration identities and spans. It conservatively includes
all contributing input declarations on every derived member. Selection and
transformation do not yet track minimal per-member input sets.

A host selects each project's automatic imports through `configureSession`:

```typescript
await host.configureSession({
  sessionId,
  projects: [{
    id: "billing",
    base: "billing/project",
    prelude: "./prelude.lisp",
    modules: ["billing/main.lisp", "billing/prelude.lisp"],
  }],
});
```

`base` is the resolver's importing-file base: the example resolves the setting to
`billing/prelude.lisp`. A project's source modules receive the selected module's
exports under ordinary named-import collision rules. The prelude and its explicit
dependency closure bootstrap without that project's automatic imports. Each
module uses its owning project's selection, so two projects can use distinct
form libraries in the same graph. No setting means no automatic library imports.

Pure projections can retain `RuntimeExpr` syntax describing a future `update!`;
they do not invoke it. Executable Effects still require the existing explicit
runner. Graph requests rebuild compile-time interfaces from current sources,
including private helper dependencies.

## Packages

[RFC 0020](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0020-packages.md) defines provider-independent packages.
A package declares its public files and dependency source map in `forma.json`:

```json
{
  "name": "@acme/flows",
  "version": "2.1.0",
  "exports": { ".": "./src/index.lisp", "./ir": "./src/ir.lisp" },
  "dependencies": { "@acme/ir": "gitlab.com/acme/ir@v1.0.0" }
}
```

```lisp fragment
(import "@acme/flows" [flow])       ; the "." export
(import "@acme/flows/ir" [FlowIR])  ; the "./ir" export
```

Source specs support known forge locations with `@ref`, explicit
`git+https://`, `git+ssh://`, or `git+file://` URLs with `@ref`, and relative
directories. A dependency key must equal the package's own declared name.
Semver tags use highest-minimum selection across the graph; other refs must
agree exactly. Coexisting majors need distinct, matching declared names.

Commit dependencies under `vendor/<name>/`, with their manifest and all `.lisp`
files, and commit `forma.lock` with resolved refs, commits, and SHA-256 hashes.
The Node adapter verifies the entire dependency closure before compiling.
Relative dependencies stay local and are hashed too. Vendored or local edits,
missing or extra files, and stale manifests report `module/package-integrity`
or `module/package-stale`. Packages distributed via npm can also embed their
Forma manifest under a `"forma"` key in `package.json` and be discovered from
`node_modules/` (see below).

With a `forma.json` in the project, use the dependency commands:

```sh
forma add @acme/flows github.com/acme/flows@v2.1.0
forma add @me/shared ../shared
forma update                 # refresh declared refs and local hashes
forma update @acme/flows      # preserve unrelated locked commits
forma verify                 # offline integrity and staleness check
forma vendor                 # restore exact locked commits, even if refs moved
```

`update` applies highest-minimum selection; it does not search for newer tags.
Use `add` with a new spec to raise a minimum. `add` and `update` stage a complete
result before changing the project. Git and tar executables are required for
fetching. Git URLs use git credentials; known forges use commit-pinned archives
with git fallback. Relative dependencies work for local monorepos; fetched
packages must declare git sources for their dependencies. `vendor` checks local
files without changing them, so refresh local edits with `update`.

Modules may import only their declared `dependencies` (or Forma packages
installed in `node_modules/`). Errors at the specifier include
`module/undeclared-dependency`, `module/package-not-found`,
`module/package-private`, `module/package-escape`, and `module/specifier`.
An optional `prelude` gives the package's own modules automatic imports.
An optional `imports` map declares TypeScript/Effect imports for `:emit` hooks
(see [Declarative `:emit` imports](./writing-a-form.md#declarative-emit-imports)).

### `package.json` manifests (npm packages in disguise)

Instead of a standalone `forma.json`, a package can declare its Forma manifest
under a top-level `"forma"` object in `package.json`. This lets pure-Lisp Forma
libraries and preludes ship as standard npm packages with zero TypeScript
wrapper files:

```json
{
  "name": "@acme/queues",
  "version": "1.0.0",
  "forma": {
    "exports": { ".": "./src/prelude.lisp" },
    "prelude": "./src/prelude.lisp",
    "dependencies": { "@acme/ir": "gitlab.com/acme/ir@v1.0.0" },
    "imports": {
      "Effect": { "from": "effect", "named": true },
      "Queue": "effect/Queue"
    }
  }
}
```

- **Schema**: the `"forma"` object accepts `exports` (required), and optional
  `prelude`, `dependencies`, and `imports`. Export and prelude paths follow the
  same `.lisp` rules as `forma.json`.
- **`name` and `version` inheritance**: `package.json#forma` inherits `name`
  and `version` from top-level `package.json`. If `forma.name` or
  `forma.version` is also set and disagrees with the top-level field, loading
  fails with `module/package-manifest`.
- **Dual-manifest ambiguity error**: a directory may contain either `forma.json`
  or a `package.json` with a `"forma"` key, never both. When both are present,
  loading throws `module/package-manifest`. A plain `package.json` without a
  `"forma"` key does not conflict with `forma.json` and is ignored as a Forma
  manifest.
- **Canonical lock hashing**: for `package.json#forma` projects, `forma.lock`
  records the SHA-256 hash of the canonicalized Forma manifest
  (`{ name, version, ...forma }`) rather than the raw `package.json` text.
  Unrelated edits to npm fields (`scripts`, `devDependencies`, `description`)
  do not invalidate `forma.lock`. Standalone `forma.json` continues to hash the
  raw file bytes.
- **`node_modules` discovery**: explicit `forma.dependencies` verified via
  `vendor/` and `forma.lock` always resolve first and preserve symlink-free
  integrity checks. Alongside them, Node package resolution walks upward
  through `node_modules/<pkg>/package.json` (including scoped `@scope/<pkg>`
  packages), follows symlinks so pnpm workspaces and stores work out of the
  box, and ignores ordinary npm packages that have no `"forma"` object key.

Package modules have IDs such as `pkg:@acme/flows/src/index.lisp`, independent
of hosting or checkout location. Binding identities and `contractId`s stay the
same for unchanged definitions. A graph has one version per name. Modules of
the package being developed keep file IDs for diagnostics.

`forma file <op> entry.lisp` and `readModuleGraph` in `@forma-language/forma/node` find
the nearest `forma.json` or `package.json` with a `"forma"` key, verify
`forma.lock`, and read `vendor/`, relative, and `node_modules/` dependencies
without network access. Other hosts pass a table to `configureSession` and
store package sources under their `pkg:` IDs:

```typescript
await host.configureSession({
  sessionId,
  packages: {
    packages: [
      { name: "@acme/ir", version: "1.0.0", exports: { ".": "ir.lisp" } },
      { name: "@acme/flows", exports: { ".": "index.lisp" }, dependencies: ["@acme/ir"] },
    ],
    dependencies: ["@acme/flows"], // what modules outside every package may import
  },
});
await host.loadSourceBundle({ sessionId, sources: [
  { kind: "source", sourceId: "pkg:@acme/ir/ir.lisp", source: irSource },
  { kind: "source", sourceId: "pkg:@acme/flows/index.lisp", source: flowsSource },
  { kind: "source", sourceId: "main.lisp", source: mainSource },
] });
```

The language server and MCP server recognize both `forma.json` and
`package.json` `"forma"` project roots (and invalidate cached analysis when
`package.json`, `forma.json`, or `forma.lock` changes).

## Host and browser use

`TsLanguageHost` supports source-bundle, `moduleGraph`, `typecheck`, `expand`,
`evaluateInSession`, and `linkEffectModules` workflows. The host and the
`@forma-language/forma/modules` entry point work in browsers without filesystem APIs:

```typescript
import { TsLanguageHost } from "@forma-language/forma/host";

const host = new TsLanguageHost();
const { sessionId } = await host.openSession();
await host.loadSourceBundle({
  sessionId,
  sources: [
    { kind: "source", sourceId: "identity.lisp",
      source: "(export identity) (define identity [value] value)" },
    { kind: "source", sourceId: "main.lisp",
      source: '(import "./identity.lisp" [identity]) (identity 42)' },
  ],
});
const checked = await host.moduleGraph({ sessionId, sourceId: "main.lisp" });
const evaluated = await host.evaluateInSession({ sessionId, sourceId: "main.lisp" });
await host.closeSession({ sessionId });
```

Loading order does not affect resolution. The host supplies a synchronous resolver
`(specifier, importerId) => { id, source } | undefined`. In-memory bundles resolve
normalized relative paths. The Node adapter in `@forma-language/forma/node` and the `forma`
CLI use canonical filesystem paths. Cycles report the complete import chain;
missing files, private exports, collisions, and namespace mistakes report the
importing author's span.

### Portable prelude bundles & batch validation

To ship a validated domain prelude into browsers, Cloudflare Workers, or other
zero-filesystem runtimes without recompiling prelude sources on cold start,
compile it at build time with `forma bundle-prelude` (or `buildPreludeBundle`
and `renderPreludeBundleModule` from `@forma-language/forma/node`):

```sh
forma bundle-prelude --prelude ./prelude/config.lisp --out ./dist/prelude.bundle.mjs
```

`forma bundle-prelude` validates the prelude sources, optionally embeds a
JSON-portable `PortablePreludeSnapshot` (`forma-prelude-snapshot:v1`), and
writes a deterministic, zero-`node:*` `.ts`, `.mjs`, or `.json`
`PreludeBundle` (`forma-prelude-bundle:v1`).

At runtime, pass the bundle to `createLanguage({ preludeBundle })` from
`@forma-language/forma`. The bundle hydrates its precompiled snapshot in memory
via `createMemoryPreludeSnapshotCache`, and `checkMany` / `emitMany` validate
or emit batches of `.lisp` and literate Markdown (`.md`, extracted with
`extractLiterateForma`) sources while remapping diagnostics back to exact
Markdown line and column coordinates:

```typescript
import { createLanguage } from "@forma-language/forma";
import { preludeBundle } from "./dist/prelude.bundle.mjs";

const language = await createLanguage({ preludeBundle });
const result = await language.emitMany([
  { path: "account.md", source: accountMarkdown },
  { path: "journeys.lisp", source: journeysLisp },
]);
await language.close();
```

By default `emitMany` elaborates each source alone, so a `(Refers ...)` hole
resolves only against declarations in the same source. Pass
`{ sharedScope: true }` to elaborate the batch in one declaration scope: a
`(Refers ...)` in one file then resolves against a `(Declares ...)` in any
other file of the batch, in any order, and diagnostics keep each file's path
and span.

See [universal-prelude-bundle](https://github.com/bjacobso/forma/tree/main/examples/universal-prelude-bundle)
for a complete runnable example.

Kernel module evaluation initializes pure definitions once per runtime instance
and dependency version. Entry expressions run on explicit evaluation; importing
that file does not run those expressions. Updating a file creates new instances
for it and its dependents. Form definitions are compile-time declarations and
are not called by the runtime. A named form application initializes its declared
name with the already elaborated descriptor (`:identity`, `:classification`,
and projected `:data`), matching checked scope. Its value is that descriptor;
an unnamed application evaluates to its projected IR. Checks and projections
are reused from graph resolution, so evaluation does not run hooks again.
Ordinary pure definitions in form libraries still initialize under the same
module rules. Observation requests create a fresh entry instance so
that the complete execution can be observed. Effect programs execute through the
linked Effect target; kernel evaluation reports `module/effect-runtime` instead
of executing an Effect initializer.

## Linked Effect TypeScript

The runnable five-file example is in `conformance/modules/`. It imports a
polymorphic function, branded IDs, a class, tagged constructors, and an Effect
service. Its `main` export is an Effect value. Importing the generated files
prepares that value; application code supplies the service and runs the Effect.

After building the TypeScript packages:

```sh
pnpm exec turbo run build --filter=@forma-language/forma
node scripts/link-forma-modules.mjs conformance/modules/main.lisp .context/linked
# The host package installs the forma executable; from a checkout:
node packages/host/dist/cli.mjs file interface conformance/modules/main.lisp
node packages/host/dist/cli.mjs file typecheck conformance/modules/main.lisp
```

The TypeScript `forma` executable also accepts a JSON request argument or stdin:

```sh
forma request '{"op":"typecheck","sourceId":"example.lisp","source":"(+ 1 2)"}'
printf '%s\n' '{"op":"parseSummary","source":"1 2"}' '{"op":"version"}' | forma daemon
forma file evaluate path/to/main.lisp
forma file declarations path/to/main.lisp
```

`file evaluate` typechecks the graph first and returns the typecheck response,
without evaluating, when the check fails; `file evaluate --unchecked` skips the
check. `file declarations` elaborates forms and lists declarations, followed by
one `FormApplication` entry per form application with its IR as plain JSON.
File commands exit 1 when `ok` is false, and every located diagnostic carries
1-based `startLine`, `startColumn`, `endLine` and `endColumn`. `forma help`
lists the commands. [Authoring your own program](./authoring.md) walks through
these commands for a new project.

`daemon` reads one JSON object per line and writes one response per line. Sessions
persist across requests, which run in input order. Every response has `ok` and
`diagnostics`, and successful operations expose their host projection in `value`.
Typecheck also exposes its display string in `type`. Malformed requests use
`abi/*` diagnostics, author errors keep their compiler codes and source spans,
and unexpected engine failures use `internal/error`. Request failures do not
terminate the daemon. Filesystem failures use `io/error`.

The exported `@forma-language/forma/host/json-abi` entry provides `JsonRequest`, `JsonResponse`,
`TypeScheme`, and `JsonValueProjection` Effect schemas and a `JsonAbi` dispatcher.
Its operations cover parsing, expansion, typechecking, evaluation, modules,
session configuration, loading, retained values, and suspended host calls.
It also dispatches `emit`, `emitMany`, `emitBackends`, `artifactSummary`, and
stateful typed `replSubmit`. Artifact requests use `sessionId`, `sourceId` or
`sourceIds`, and optional `backend` (only `canonical-ir` is implemented).
`emit` also accepts inline `source`, with optional `sourceId` (default `request`),
against the loaded preludes without storing it. With no selection, the host emits
all loaded sources. `sourceId` takes precedence over `sourceIds`.
`replSubmit` requires `sessionId` and `source`, accepts the session evaluation
options, and retains bindings and types only on success. Its completed envelope
includes the display string in `type`.

Responses carry the host projections inside `value`: REPL results have `status`
and `result` (or a suspended host call). `emitMany` returns per-source
`artifacts` arrays. Artifacts use the validated `language-ts-artifact/v1`
package and SHA-256 canonical JSON hashes. Summary failures return diagnostics
rather than aggregate counts across failing sources. Artifact cache counters
are not implemented.
Failure diagnostics also appear once at the envelope level; `emitMany` preserves
successful per-source results when another source fails.

The remaining optional `LanguageHost` methods are editor APIs:
`analyzeEditor`, `identifySyntax`, `symbolIndex`, `findReferences`, `applyEditScript`,
`describeNodes`, `editScriptSchema`, `sourceToOutline`, `outlineToSource`, and
`formSlots`. They remain available through the in-process host, which carries
syntax identities and editor projections; this process ABI covers compiler and
session operations. Elaboration is not a separate ABI operation. The standalone `elaborateProgram` and `elaborateSources` APIs in `@forma-language/forma/descriptor` return declaration projections;
use session `emit`/`emitMany` for validated, packaged artifacts.
Host schemes reject unknown names and malformed structure, including nested
schemes. `Int` and `Float` are distinct host types; `Number` and `Num` are rejected
in source annotations and host schemes. Tagged values preserve numeric kinds, with explicit Float payloads
`"NaN"`, `"Infinity"`, `"-Infinity"`, and `"-0"` for values JSON numbers cannot
round-trip. Plain JSON erases numeric kinds and maps nonfinite Floats to null. Invalid configuration names its JSON path and locates the affected
symbol, or uses a zero-width source span when no symbol occurs.

The debug operations `lowerCore`, `typecheckCore`, and `typecheckCoreTyped` return
TypeScript core trees and inferred display types; typed trees add `inferredType`
to expression nodes.
`parseSummary` reports the top-level form count. `incrementalSummary` reports
per-form spans and a stable FNV-1a 64-bit digest of UTF-8 AST shape JSON, ignoring
spans, comments, and whitespace. These are structural change hints, not persistent artifact identities.

`loadSource` and `loadSourceBundle` accept `timings: true`. Load results include
millisecond durations for the phases executed: `parseMs` and `storeMs`, plus
`typecheckMs`, `evalMs`, and `metacheckMs` for preludes. The timing contract also
reserves `elaborateMs`; absent phases were not run. Failed loads include timings
for phases completed before the diagnostic and preserve the session snapshot.

`linkEffectModules` returns one `.ts` file per module, the generated entry filename,
portable interfaces, declarations, and diagnostics. Files contain real relative
ES imports and exports. Each schema, brand, service, class, and tagged constructor
is emitted in its owning file. Generated filenames and identifiers encode the
host's module ID; use the returned interfaces and `generatedBindingName` to locate
an authored export. The integration fixture compiles this output with `tsc` and
runs it with Effect, asserting zero calls at import and one call on execution.

Use `checkModuleGraph(graph, { effectMode: true })` to check the same builtin
contracts as the Effect linker. For example, `first` and `nth` return an
Option that you can unwrap with `get-or-else`. Ordinary module checks keep
the kernel contracts.

Linked recursive tagged unions carry their owning module's brand on decoded
values. Use the owning constructors for new values or decode plain data with
`Schema.decodeUnknownSync`. The codec's `Encoded` type describes the wire
data without brands, including nested children. Two modules can declare
identically shaped trees and still reject each other's decoded children.

The linker emits type-only imports when an inferred TypeScript annotation
mentions a type from another module. For example, collecting `row.item`
from a list of `Row` values can introduce `Item` in the generated accumulator
type. The Forma file can import just `Row` if it never names `Item` or its
constructors. Macro re-exports stay at compile time. An imported threading
macro can supply the record in `(-> state (assoc-in [:count] 2))`.

### Rebuilding an in-memory project

Keep one experimental compiler per project when an editor or watcher supplies
the complete source list on every build.

```ts
import { createEffectModuleCompiler } from "@forma-language/forma/modules"

const compiler = createEffectModuleCompiler()
const entry = { id: "main.lisp", source: '(import "./data.lisp" [n]) (export n)' }
const data = { id: "data.lisp", source: "(export n) (define n 1)" }
const initial = compiler.build(entry, [data])
const unchanged = compiler.build(entry, [data])
const edited = compiler.build(entry, [{ ...data, source: "(export n) (define n 2)" }])
```

Each successful build returns the complete `modules` array plus module IDs
in `emitted`, `reused` and `removed`. Identical ordered inputs reuse the last
diagnostic-free result. Changed inputs always run resolution and type checking.
The linker reuses previously emitted files only when the module, its projected
declarations, its private helper exports and all its dependencies still match.
Bundled Effect library adapters rebuild their whole output on edits.

Resolution errors throw `ModuleError`. A failed check returns diagnostics and
an empty file list. Both leave the previous good build intact. This API uses
the default paths and in-memory resolver. Use the one-shot linker for custom
hosts, declaration inputs or output paths.

For debugging, call `moduleDefinitionLocations(graph)` on the resolved graph
used to link the build. Save the returned array beside the build if needed.
Each value definition includes its original name, generated binding name,
source span and macro expansion sites. Match an unminified stack frame by
module and generated name to locate its definition. This identifies the
enclosing definition, not the exact JavaScript instruction. The generated
runtime has no dependency on the compiler or this metadata.

File modules can select bundled RPC, HTTP API, and Cluster descriptors with
`forma:effect/rpc`, `forma:effect/http-api`, and `forma:effect/cluster` imports.
These work with plain `forma check` and emit real imports between generated
modules; see [Effect library imports](./effect/system.md#libraries-selected-by-file-imports).

The target retains its existing supported Effect subset. Inferred closed,
polymorphic pure function signatures are supported. Generic schemas, inferred
open-row signatures, and variadic functions require further target work and report
diagnostics. The existing domain artifact APIs still resolve symbolic declaration
data and global seed IDs in their artifact reference index. That index supplies
artifact hooks with data; it never supplies functions or lexical bindings to a
file module. File module interfaces now expose compile-time libraries and checked declaration
data. Migrating these legacy artifact emit pipelines to those interfaces remains
follow-up work. Verified vendored packages and manifests are implemented;
dependency commands are implemented. Project build/run commands and RFC 0003
direct-style effects remain proposals.
