# Forma preludes

Use `form` for new definitions. `define-form` is legacy, retained only for
existing preludes pending migration. The checked-in preludes already use `form`.
The repository check fences remaining historical occurrences with a reviewed
file-and-count allowlist.

These Lisp sources demonstrate how Forma grows from a small typed core into
domain-specific languages. `kernel.lisp` supplies general-purpose macros,
`compiler.lisp` supplies shared projection helpers and macros, and the remaining files are
an example domain stack with elaboration and portable artifact protocols.

The conformance fixtures and example corpus load these files as their domain
stack. Applications are not required to use this domain vocabulary: hosts and the language server accept their own prelude
paths, and the language server loads none by default.

`@forma-language/core/preludes` embeds only the top-level `.lisp` files here (excluding `modules/`) as strings. Regenerate it with
`pnpm --filter @forma-language/core preludes:generate` after changing a prelude.

`modules/kernel.lisp` is an ordinary exported macro library for file modules. It is
regenerated from `kernel.lisp` by the same command above. File modules explicitly
import it or select it as a project prelude; they do not inherit the legacy stack.
`modules/clojure.lisp` (`forma:clojure`) is an optional compatibility macro
library of Clojure spellings (`def`, `defn`, `defn-`, `if-let`, `when-let`,
`if-not`, `when-not`, `comment`, and kernel threading) — not core Forma syntax
(canonical Forma uses `define` and `fn`). Every macro expands to core Forma, as
a first step of [RFC 0021](../docs/rfcs/0021-languages-as-libraries.md). It
changes spelling only: types, `nil`, and numbers keep Forma's semantics. `defn`
takes one parameter vector and drops a docstring. `conformance/clojure-spellings/`
pins what it does and what it refuses, and the [Clojure spellings
guide](../docs/clojure.md) is generated from those fixtures.

`modules/routes.lisp` is an ordinary file-module macro library demonstrating
template-derived contracts: `(route post-url ["users" [:id] "posts" [:post]])`
derives a checked `(-> {:id String :post String} String)` URL builder. It uses
structured segments, not a route-string parser or first-class type-returning
function. See the [executable route example](../conformance/routes/README.md)
for imports, checked errors, runtime behavior, and current limits. Supply this
`.lisp` source through the module resolver; it is not an embedded `.lisp` prelude.

The remaining `.lisp` libraries use the existing descriptor bootstrap APIs and
have not yet migrated to ordinary modules. Protocol preludes are also inputs to
generation and snapshot tests.

`http-api.lisp` is an independent Effect 4 declaration prelude. Its forms
also carry TypeScript emit hooks and derive a typed builder DSL. Bootstrap
it with `compiler.lisp`, separately from the ontology's older `api` form.
See [the HTTP API spike](../docs/effect/http-api.md).

`rpc.lisp` defines unary Effect RPC contracts and named groups using the same
typed forms and emit hooks. `@forma-language/core/rpc` assembles standalone modules or
imports shared schemas; handlers and transports remain native Effect code.
See [Prelude-defined RPC](../docs/effect/rpc.md).

`cluster.lisp` declares Effect Cluster entities: state, commands, queries, and
delivery rules. `@forma-language/core/cluster` lowers each transition to a checked
Effect function and emits native `Entity.make` and `toLayer` code. Runners and
storage remain native. See [Prelude-defined Cluster entities](../docs/effect/cluster.md).

The site's [prelude reference](https://forma-lang.com/preludes/) is generated
from these files when the docs build: forms and slot types from descriptors,
signatures from `(: name type)`, and documentation from docstrings and the
comments directly above each definition. Catalog titles and maturity labels
live in `docs/.vitepress/preludes.ts`; a new file appears as uncatalogued until
it has an entry there.

## Isolated prelude packages (`packages/prelude-*`)

Each domain prelude also ships as an isolated dual-manifest workspace package under `packages/prelude-*`:

- `@forma-language/prelude-elm` (`packages/prelude-elm/`)
- `@forma-language/prelude-email` (`packages/prelude-email/`)
- `@forma-language/prelude-http-api` (`packages/prelude-http-api/`)
- `@forma-language/prelude-rpc` (`packages/prelude-rpc/`)
- `@forma-language/prelude-cluster` (`packages/prelude-cluster/`)
- `@forma-language/prelude-ontology` (`packages/prelude-ontology/`)
- `@forma-language/prelude-workflow-laws` (`packages/prelude-workflow-laws/`)
- `@forma-language/prelude-symbolic` (`packages/prelude-symbolic/`) — SMT-LIB 2 symbolic verification (`prove` / `solve`) over pure decidable fragments, with finite-domain and Z3 CLI solver adapters
- `@forma-language/prelude-metakit` (`packages/prelude-metakit/`) — declarative state-machine invariants, guarded transitions, 3-valued partial evaluation, bounded invariant checking, and `@doeixd/metakit` Effect 4 codegen
- `@forma-language/prelude-tensor-expr` (`packages/prelude-tensor-expr/`) — declarative tensor expression DSL with static shape/dtype checking and lowered IR/emitter support

Every prelude package carries both manifests:

- `forma.json` (RFC 0020 Forma package manifest naming the package, exported `.lisp` entries, and default prelude)
- `package.json` (TypeScript/ESM package exposing browser-safe embedded sources, bootstrap/generator entrypoints, an Effect 4 `Context.Service` + `Layer`, and a `FormaPreludePackage` descriptor)

Multiple prelude packages can be stacked with `composePreludePackages` from `@forma-language/core/preludes` (or `@forma-language/forma/preludes`), which topologically orders packages by `dependsOn`, bootstraps their Lisp sources in order, merges their Effect 4 `Layer`s via `Layer.mergeAll`, and builds an RFC 0020 `packageTable` and `moduleSources` for module resolution.

`pnpm check:preludes` verifies that every domain prelude's copy in `packages/prelude-<slug>/src/` stays byte-identical to its canonical source in `preludes/`.

## Loading and dependencies

Arrows show the order in which a host can assemble the libraries. Dashed arrows
are optional protocol inputs. `ontology-ir.lisp` is generated from the types in
`ontology.lisp`; it is useful for schema generation, rather than a second copy
of the domain implementation.

```mermaid
flowchart LR
  kernel --> compiler
  compiler --> ontologyIR[ontology-ir: generated contracts]
  ontologyIR -. optional contracts .-> ontology
  compiler --> ontology
  ontology --> system
  compiler --> ui
  ui --> viewspec
  ontology --> viewspec
  ontologyIR --> protocols[query / action / content / canonical-runtime protocols]
  ui --> viewProtocol[viewspec-protocol]
  viewspec --> viewProtocol
  compiler --> isolated[elm / email / http-api: separate stacks]
```

The shipped `bootstrapOntologyPreludes()` order is `compiler → ontology → ui →
viewspec`. Kernel macros are available through the macro evaluator. That helper
loads neither the generated `ontology-ir` contracts nor the opt-in `system`
catalog. Protocol generation assembles the contracts it needs separately.
`modules/kernel.lisp` serves explicit file-module imports; the remaining `.lisp`
libraries still use descriptor bootstrap. Each file's header names its purpose,
requirements, and consumers.

## How to read a prelude

Read a form beside its output type and nearby helpers:

- The pattern names positional holes, `{:keys [...]}` options, and repeated
  children ending in `...`; child category aliases select their local vocabulary.
- A docstring describes the current projection. `:examples` contains program
  vectors (or source strings) rendered in the reference. `pnpm check` checks all
  domain examples; Elm, email, and HTTP examples also run their TypeScript linker.
- `:types` gives the contracts of captured holes. `Syntax` retains author syntax,
  `Expr` checks an expression, and `Declares`/`Refers` describe declaration names.
- `:extensions` carries literal metadata for consumers alongside the form.
  `named-map` builds string-keyed property maps from binding names in projections.
- `:ir` names the contract checked against the projected value.
- Optional `:check` and `:scope` hooks validate holes and provide expression scope.
- Optional `:emit` returns syntax for a TypeScript target adapter.
- The final body computes the IR using ordinary definitions and core forms.

See [Writing a form](../docs/writing-a-form.md) for the complete authoring guide,
including source-located diagnostics and the limits of each contract.

## Payload validator ownership

The bundled ontology forms opt into their canonical payload validators with
`:extensions {:artifact {:validators ["domain-payload"]}}`. A consumer's IR
kind named `Entity`, `Document`, or `Action` does not opt in by its spelling,
even when the bundled prelude is loaded alongside it. Its own `:ir` contract
and hole checks still apply.

Legacy descriptors can request the same boundary with
`(:extensions (:artifact (:validators [domain-payload])))`. Hosts that build
`PackageableDeclaration` values directly must include
`validators: ["domain-payload"]` when they want the bundled domain checks.
This replaces the old process-wide kind-name match; existing custom validator
registrations and public function signatures are unchanged. A custom validator
registry must register `domain-payload` before using the bundled ontology forms.
