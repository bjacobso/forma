# Forma

> Forma is a pre-alpha programmable type system for Lisp: a typed, homoiconic Lisp whose preludes define typed forms for domain-specific languages and portable artifacts. Install the public package with `npm install @forma-language/forma effect`, or try the browser playground at https://forma-lang.com/playground.

Forma source files use `.lisp`; project metadata uses `forma.json` (or a `"forma"` key in `package.json`) and `forma.lock`.

Use [workspace revision comparison](https://forma-lang.com/language-services#compare-three-workspace-revisions)
in `@forma-language/forma/analysis` to save semantic digests, compare base,
desired and current declarations, and locate payload changes in Markdown.

Use `(Optional T)` for omittable fields and form arguments, `(Nullable T)` for
values that allow null, and `(Option T)` for explicit `Some` or `None` values.
See [field contracts and migration](https://forma-lang.com/language#types-are-schemas).

APIs, package boundaries, syntax, and artifact formats are still evolving.
The TypeScript host includes a source-built `forma` CLI (check, run, test, fmt, repl, explain, describe, assets, bundle-prelude, mcp, and JSON commands) and daemon, with
filesystem module commands described in [File modules](https://forma-lang.com/modules).
The local CLI also supports `forma build <file.lisp> --target effect-ts|blood`
and `forma repl --target effect-ts|blood`. The experimental Blood source
target supports a first-order subset. Local Blood execution requires an
external compiler. See [Effect and Blood targets](https://forma-lang.com/targets).
The TypeScript engine is the only implementation; it also powers the browser
tools and language server. The earlier OCaml engine was removed.
Conformance fixtures and reviewed stored goldens pin implemented behavior.
The TypeScript engine distinguishes Int and Float, including integral Float
literals and results; Int arithmetic checks the JavaScript safe integer range
and normalizes negative zero across the Effect interpreter and Effect TypeScript
backend.
One Hindley–Milner type checker (`packages/core/src/type/`) checks pure, DSL, and
Effect programs, including structural open polymorphic variants
(`(Variant (Tag Payload) & e)` + `(variant :Tag val)`, RFC 0030), GADTs and
existentials, direct-style algebraic effects and unified tail-resumptive
`handle` (RFC 0003 Stage 1, backwards-compatible with `do!`/`pure`/`catch`/`provide`/`layer`),
and Effect signature polymorphism (RFC 0023 stages 1–3 and 5); Effect
generation, canonical artifact validation, host/CLI checks, and workspace
analysis all consume it, and the legacy `mechanics/check.ts` solver has been
retired. Effect 4 TypeScript (`Effect.gen`, `yield*`, `Effect.provideService`,
`Effect.catchTag`) is the first compilation backend (alongside in-process
`runEffectProgram` execution and `forma test` Effect program tests with
`handle` mocks, `is`/`is=`/`is-not=`/`is-subset`/`is-fail`, check-time
`test/requirement` enforcement, named `(step :name ...)` identity,
`forma-journal/v1` service-call record/replay, typed step pre-fills, structured
parked outcomes without continuation capture, and a virtual clock with
`clock-now`/`hours`/`days`/`clock-advance`/`clock-set`, RFC 0015 & RFC 0041;
steps, journals, parking, and the virtual clock work in the in-process
interpreter only—generated Effect TypeScript erases `step` wrappers and
generated TS test adapters remain proposed); future zero-overhead
evidence-passing JS and Perceus-FBIP native/Wasm backends, `without` row
subtraction, and general multi-shot continuations remain planned.
The experimental [TypeScript 7.1 content mapper](https://forma-lang.com/embedding#typescript-content-mapper)
checks standalone Forma imports, host contracts and prelude-defined keys.
In a trusted ESM project, `forma build --runExternalCode` checks the project
and emits JavaScript for TypeScript and Forma together. Use
`tsc --runExternalCode --noEmit` for a check without writing output.
The experimental verification SDK accepts pure symbolic laws and returns
separate evidence from trusted backends. Lean and Z3 require external binaries.
Treat failed proof attempts as inconclusive. Effect signature policies inspect
checked requirements and errors. See [verification backends](https://forma-lang.com/embedding#verification-backends).
The host layer ships `checkedRun`, `CapabilityManifest` pre-execution inspection,
typed `createLanguage` capabilities with `onHostCall` author-span hooks,
cooperative resource budgets, `forma-journal/v1` host-call record and
deterministic replay, portable `PreludeBundle` / `PortablePreludeSnapshot`
hydration (`forma bundle-prelude`, `createLanguage({ preludeBundle })`,
`extractLiterateForma`, and batch `checkMany`/`emitMany` over mixed `.lisp` and
literate `.md` sources), and browser-safe pure semantic comparison
(`SemanticHost.semanticPin`/`Inspect`/`Try`/`Compare`/`Distinguish`/`Propose`/`Discard`,
`distinguishRevisions`, `buildReviewProposal`/`validateReviewProposal`, `forma mcp --semantic`
`semantic_*` tools, and `forma repl --semantic`
`:pin`/`:inspect`/`:try`/`:compare`/`:distinguish`/`:propose`/`:discard` with
read-only review proposals, `:verify` for laws, `:experiment` for isolated
replay and `:checkpoint` / `:restore` for standalone revision aliases;
cross-process revision persistence, typed Forma-level reflection, and atomic
store-level proposal application remain planned). The language server resolves multi-file local imports,
`forma:*` libraries, and `forma.json` / `package.json#forma` packages; workspace analysis memoizes
closed HM SCCs per document. An experimental fail-closed kernel (`packages/core/src/kernel/`, RFC 0038 Stages 1–2; currently accepting 91 / 97 valid corpus fixtures across 189 files with 0 `--kernel` corpus disagreements, including dictionary-passed type classes) is available behind opt-in `forma check --kernel` (warning with exit 0 on `kernel/unsupported-construct` coverage gaps, failing with exit 1 on any other `kernel/*` disagreement) but is off by default and is not yet a full trust boundary; experimental
linear/affine capability types and the PII information-flow lattice are now
reachable from `forma check` (RFC 0039 Stage 1) and close all 20 unambiguous
adversarial leaks plus both over-strict safe twins (RFC 0039 Stage 2), while 4
unlabelled-sink leaks and 1 unclear case remain across the original 34
adversarial cases (Stages 3–4 proposed) and neither pass is a security
guarantee.
A fresh clone uses
`pnpm install --frozen-lockfile` without a sibling checkout or link step.

## Getting started

- [Core cheat sheet](https://raw.githubusercontent.com/bjacobso/forma/main/docs/cheatsheet.md): Checked syntax, types, modules, forms, effects, builtin signatures, and fixes for common diagnostics.
- [Embedding](https://forma-lang.com/embedding): Experimental promise-based host facade for checking, running, capabilities, form discovery, canonical IR emission, and `@forma-language/forma/semantic` pure semantic comparison, bounded witness discovery, and read-only review proposals without Effect imports.
- [Getting started](https://raw.githubusercontent.com/bjacobso/forma/main/docs/authoring.md): Install from npm or a source checkout, check and run a first file, then use file modules, typed forms, diagnostics, formatting, and the REPL. Links to runnable project and Node embedding examples.
- [Quick start](https://raw.githubusercontent.com/bjacobso/forma/main/README.md): Setup, examples, package layout, and current project status.
- [TypeScript engine](https://raw.githubusercontent.com/bjacobso/forma/main/packages/core/README.md): Embedding the reader, evaluator, typechecker, VM, and elaborator.
- [Language guide](https://raw.githubusercontent.com/bjacobso/forma/main/docs/language.md): Syntax, values, types, macros, effects, and elaboration.
- [Structure and Interpretation of Forma Programs](https://raw.githubusercontent.com/bjacobso/forma/main/docs/structure-and-interpretation.md): SICP-style introduction covering functions, processes, data abstraction, symbolic data, effects, streams, an interpreter, macros, and typed forms, with examples run on the current engine.
- [Domain modeling in Forma](https://raw.githubusercontent.com/bjacobso/forma/main/docs/domain-modeling.md): A wholesale ordering workflow designed in the style of *Domain Modeling Made Functional*, with brands, refinements, tagged choices, typed errors, and service requirements, compiled to Effect TypeScript; lists current modeling limits.
- [File modules](https://raw.githubusercontent.com/bjacobso/forma/main/docs/modules.md): Explicit imports, exports, compile-time form libraries, project preludes, offline package imports through `forma.json` or `package.json` `"forma"` manifests (with `name`/`version` inheritance, canonical lock hashing, `vendor/` + `forma.lock`, and `node_modules/` discovery), and explicit add/update/verify/vendor commands.
- [Literate Markdown & ontology export](https://raw.githubusercontent.com/bjacobso/forma/main/docs/literate-markdown.md): First-class `.md` / `.forma.md` authoring, exact Markdown diagnostic remapping, lossless fence formatting, LSP support, and transactional store Markdown projection (`forma store export --format md`).

## For agents

- Batch independent calls in a single final vector such as `[(fee 9999) (fee 10000)]`. MCP `run` already checks before evaluation. Define once and reuse a named REPL session. For change analysis use `semantic_experiment` with a bounded search, then replay the bundle. Inspect individual verification verdicts before claiming a law holds.
- [MCP server](https://forma-lang.com/mcp): Configure Claude Code or Codex with structured check, run, format, diagnostic explanation, node-addressed editing, and opt-in `forma mcp --semantic` comparison (`semantic_pin`, `semantic_inspect`, `semantic_try`, `semantic_compare`, `semantic_distinguish`, `semantic_propose`, `semantic_discard`, `semantic_verify`, `semantic_experiment`) tools, plus an opt-in semantic REPL (`:pin`/`:inspect`/`:try`/`:compare`/`:distinguish`/`:propose`/`:discard`, checking, expansion, Effect generation/running, and session preludes). Local `forma mcp` requires `@modelcontextprotocol/sdk` alongside `@forma-language/forma` (`npm install @forma-language/forma effect @modelcontextprotocol/sdk`). The standard REPL is also hosted at https://forma-lang.com/mcp, without `:run`.
- [Semantic REPL SDK example](https://raw.githubusercontent.com/bjacobso/forma/main/examples/semantic-repl/README.md): Standalone public-SDK example demonstrating `pin` → `inspect` → `try` → `compare` → `distinguish` → `propose` (export-only + stale-base rejection) → `discard` over expense-rules and shipping-quote modules using only `@forma-language/forma` and `@forma-language/forma/host`.
- [Flagship host example](https://raw.githubusercontent.com/bjacobso/forma/main/examples/flagship/README.md): End-to-end incident-response policy host demonstrating `describe()`, `CapabilityManifest` inspection, ungranted capability rejection, `node:worker_threads` budgets with `onHostCall` span approval, and `forma-journal/v1` deterministic replay.

- [Writing a form](https://raw.githubusercontent.com/bjacobso/forma/main/docs/writing-a-form.md): Define domain vocabulary with typed forms, form-local constant extensions, checked documentation examples, elaboration hooks, `:emit` hooks with declarative manifest `"imports"`, `:print` / `emitFormLisp` reverse-printing with auto-inversion, `generateTypeSchemas`, and `generateFormBuilders` (`mode: "ir"`, `allowCheckedForms`) via `@forma-language/forma/descriptor-codegen`.
- [What is a prelude?](https://forma-lang.com/preludes/explained): First-principles introduction that builds a two-form reminder prelude, shows its located diagnostics and plain-data output, and compares typed forms with schemas, configuration languages, builders, macros, and Racket languages.
- [Preludes](https://forma-lang.com/preludes/): Catalog of the repository preludes with maturity labels; each reference page is generated at site build from form descriptors, `(: name type)` signatures, docstrings, comments, and per-form examples checked by `pnpm check`.
- [Architecture](https://raw.githubusercontent.com/bjacobso/forma/main/docs/architecture.md): Engine boundary, host ABI and JSON CLI, artifacts, and conformance goldens.
- [Technical specification](https://raw.githubusercontent.com/bjacobso/forma/main/docs/spec.md): End-to-end technical specification of Forma's 7 layers (reader, expansion/elaboration, unified HM/Effect checker, backends/runtime, RFC 0029 content-addressed store, RFC 0027/0028 contracts and bounded verification, tooling) and maturity boundaries.
- [Forma for Effect](https://raw.githubusercontent.com/bjacobso/forma/main/docs/effect.md): Generate Effect TypeScript from checked Forma declarations and programs. Browser sandbox: https://forma-lang.com/playground/sandbox/effect.
- [Prelude-defined RPC](https://raw.githubusercontent.com/bjacobso/forma/main/docs/effect/rpc.md): Unary RPC contracts and named groups emitted through a dedicated prelude to native Effect code; shared schema imports, explicit native handlers and transports, and current limits.
- [Prelude-defined Cluster entities](https://raw.githubusercontent.com/bjacobso/forma/main/docs/effect/cluster.md): Prototype Effect Cluster entities with pure, checked state transitions, required deduplication keys for persisted state-changing commands, and native `Entity.make`/`toLayer` output; in-memory state only, with runners, storage, workflows, singletons, and cron not implemented.
- [One Effect system from several preludes](https://raw.githubusercontent.com/bjacobso/forma/main/docs/effect/system.md): `generateEffectSystem` links RPC, HTTP API, and Cluster declarations with ordinary Effect forms into checked native modules plus a graph of services, operations, endpoints, RPCs, entities, and their relations. File modules select libraries through forma:effect/rpc, forma:effect/http-api, and forma:effect/cluster imports and work with plain forma check; standalone generators retain their options, and nothing consumes the graph yet.
- [Forma for Effect UI](https://raw.githubusercontent.com/bjacobso/forma/main/docs/effect-ui.md): Elm Architecture prototype on Effect (Foldkit merged into Effect) with exhaustive update, checked command recovery, and pure views; shared HttpApi client generation and live DOM preview remain proposed. Browser sandbox: https://forma-lang.com/playground/sandbox/effect-ui.
- [Effect UI prototype reference](https://raw.githubusercontent.com/bjacobso/forma/main/docs/effect-ui/reference.md): Isolated prelude generator, supported forms, mounting, and current limits.
- [Forma for Effect Torch](https://raw.githubusercontent.com/bjacobso/forma/main/docs/effect-torch.md): Pre-alpha prelude exploration for declarative tensor, layer, and model graphs targeting `@effect-torch/core` as checked typed IR; code generation and live Preview Portal execution are planned. Browser sandbox: https://forma-lang.com/playground/sandbox/effect-torch.
- [Forma for Effect PDF](https://raw.githubusercontent.com/bjacobso/forma/main/docs/effect-pdf.md): Pre-alpha prelude exploration for declarative typed documents (`document`, `page`, `section`, `table`) with checked data bindings; live PDF rendering in the Preview Portal is planned. Browser sandbox: https://forma-lang.com/playground/sandbox/effect-pdf.
- [Forma for workflows](https://raw.githubusercontent.com/bjacobso/forma/main/docs/workflows.md): Pre-alpha prelude exploration for typed automations (`workflow`, `trigger`, `step`) with closed capability and error contracts; runtime execution and live Preview Portal rendering are planned. Browser sandbox: https://forma-lang.com/playground/sandbox/workflows.
- [Forma for ontology modeling](https://raw.githubusercontent.com/bjacobso/forma/main/docs/ontology.md): Pure-IR domain modeling using `preludes/ontology.lisp` (entities, links, queries, and content-addressed payload contracts) without TypeScript code generation. Browser sandbox: https://forma-lang.com/playground/sandbox/ontology.
- [Forma for email automation](https://raw.githubusercontent.com/bjacobso/forma/main/docs/email.md): Email rule prelude prototype with closed lanes, first-match decisions, pure rules, and typed delivery recovery; scheduling, rate enforcement, and dry runs are not implemented. Browser sandbox: https://forma-lang.com/playground/sandbox/email.
- [Clojure spellings](https://raw.githubusercontent.com/bjacobso/forma/main/docs/clojure.md): Optional compatibility prelude (`forma:clojure` / `preludes/modules/clojure.lisp`) giving Forma modules Clojure macro spellings (`def`, `defn`, `if-let`, threading) over Forma semantics — not core syntax (canonical Forma uses `define` and `fn`); keyword access, set and function literals, multi-arity `defn`, and any Clojure surface, adapter, or emitter are not implemented. Browser sandbox: https://forma-lang.com/playground/sandbox/clojure.
- [Effect reference](https://raw.githubusercontent.com/bjacobso/forma/main/docs/effect/reference.md): Supported schemas, services, errors, resources, and operations.
- [Language services](https://raw.githubusercontent.com/bjacobso/forma/main/docs/language-services.md): Analysis, node identity, observations, and structural edit scripts.

## Optional

- [Conformance](https://raw.githubusercontent.com/bjacobso/forma/main/conformance/README.md): Fixtures and stored goldens that pin implemented engine behavior.
- [Retiring the OCaml engine](https://raw.githubusercontent.com/bjacobso/forma/main/docs/engine-consolidation.md): Why TypeScript is the only engine, the 2026-10-06 engine benchmarks, and remaining performance follow-ups.
- [Roadmap](https://raw.githubusercontent.com/bjacobso/forma/main/docs/roadmap.md): Current foundation and planned work; planned features are not compatibility promises.
- [Direct-style algebraic effects & `handle` (RFC 0003)](https://raw.githubusercontent.com/bjacobso/forma/main/docs/rfcs/0003-direct-style-effects.md): Implemented Stage 1 direct-style effect bodies and unified tail-resumptive `handle` on Effect 4 TypeScript, plus planned evidence-passing JS and Perceus-FBIP native/Wasm backends.
- [Open polymorphic variants (RFC 0030)](https://raw.githubusercontent.com/bjacobso/forma/main/docs/rfcs/0030-open-polymorphic-variants.md): Structural open and closed `(Variant ...)` types and `(variant :Tag val)` values complementing open records (`{:name String & r}`).
- [Semantic REPL and behavioral comparison (RFC 0031)](https://raw.githubusercontent.com/bjacobso/forma/main/docs/rfcs/0031-semantic-repl-and-behavioral-comparison.md): Session-local pure module graph pinning, lossless structural behavioral comparison, bounded witness search, and read-only review proposals across Host ABI, MCP, REPL, and SDK. Pass the comparison digest as `evidence` to `semantic_propose` in the same session.
- [Record row rollout](https://raw.githubusercontent.com/bjacobso/forma/main/docs/rfcs/0005-row-operations.md): Implemented closed-record operations and links to proposed generic constraints, normalization, typed reflection, and bounded row mapping.
- [Direction: one checked core (RFC 0036)](https://raw.githubusercontent.com/bjacobso/forma/main/docs/rfcs/0036-direction-one-checked-core.md): Proposed language direction covering untrusted elaborators over a fail-closed kernel, one scoped-label row algebra, manifest-governed targets with Effect TypeScript as the sole full runtime, and recommendations for maintainer decisions.
- [Target manifests and conformance (RFC 0037)](https://raw.githubusercontent.com/bjacobso/forma/main/docs/rfcs/0037-target-manifests-and-conformance.md): Proposed machine-readable per-target manifests, pre-emission capability diagnostics, target-neutral core IR, and cross-backend conformance suite (Stage 1 interpreter vs. Effect TS parity fixes implemented).
- [Fail-closed kernel (RFC 0038)](https://raw.githubusercontent.com/bjacobso/forma/main/docs/rfcs/0038-fail-closed-kernel.md): Amends RFC 0022 Stage 1 to close kernel soundness holes (fixed builtin table, labelled variant types, fail-closed unsupported constructs, isolation from `type/`) and wires opt-in experimental `forma check --kernel` (Stages 1–2 and opt-in `--kernel` wiring implemented; default-on gate and Stage 4 planned).
- [Flow and linearity soundness (RFC 0039)](https://raw.githubusercontent.com/bjacobso/forma/main/docs/rfcs/0039-flow-and-linearity-soundness.md): Reachability and soundness plan for the experimental PII information-flow and linear/affine passes, gated by `conformance/flow-soundness/` (Stage 1 CLI/host/Effect reachability and Stage 2 core soundness implemented, reducing known leaks from 24 to 4 unlabelled-sink cases; Stages 3–4 proposed).
- [Named steps, Effect service-call journals, step pre-fills, parked outcomes, and virtual clock (RFC 0041)](https://raw.githubusercontent.com/bjacobso/forma/main/docs/rfcs/0041-effect-steps-service-journals-and-virtual-clock.md): In-process Effect program testing (`forma test`), stable `{ name, occurrence }` step identity, `forma-journal/v1` service-call record/replay, check-time validated step pre-fills, non-continuation parked outcomes, and virtual time (`clock-now`, `hours`, `days`, `clock-advance`, `clock-set`); interpreter-only limits and proposed generated-TS adapters documented.
- [Runtime value representation (RFC 0042)](https://raw.githubusercontent.com/bjacobso/forma/main/docs/rfcs/0042-runtime-value-representation.md): Proposed shared data representation for the tree evaluator, VM, Effect interpreter and generated TypeScript.
