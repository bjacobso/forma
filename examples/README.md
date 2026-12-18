# Forma examples

## Runnable examples

[Lifecycle replay](./lifecycle-replay/README.md) runs from the workspace build.
Replay screening and support events against a literate workflow, inspect
proposed actions and find a missed escalation after editing one threshold.

Runnable examples use either the dual-manifest Forma package layout—an RFC 0020
`forma.json` (declaring package identity, `.lisp` exports, optional package
prelude, and prelude package dependencies) alongside `package.json` (declaring
Node runtime scripts and JavaScript package dependencies)—or a single
`package.json` with a `"forma"` manifest key.

- [stacked-preludes](./stacked-preludes/README.md): composes four isolated
  prelude packages (`@forma-language/prelude-elm`, `@forma-language/prelude-email`,
  `@forma-language/prelude-http-api`, `@forma-language/prelude-rpc`) via
  `composePreludePackages`, inspects the RFC 0020 `packageTable`, provides the
  merged Effect `Layer` to invoke multiple prelude services together, and emits
  TypeScript for each domain.
- [embed-node](./embed-node/README.md): a Node ESM application using the
  experimental `createLanguage` facade, a checked form prelude, and one granted
  capability. No Effect imports are needed in the embedding code.
- [universal-prelude-bundle](./universal-prelude-bundle/README.md): compiles a
  multi-file domain prelude and diagnostic metadata into a JSON-portable
  `PreludeBundle` with a precompiled `PortablePreludeSnapshot`, hydrates
  `createLanguage({ preludeBundle })` in memory, and validates literate `.md`
  and `.lisp` files via `checkMany` and `emitMany`.
- [flagship](./flagship/README.md): an end-to-end incident-response policy
  automation host using only `@forma-language/forma` — domain prelude and helper
  module discovery (`describe()`), `CapabilityManifest` inspection, ungranted
  capability rejection, `node:worker_threads` isolation with explicit budgets
  and `onHostCall` span approval, and `forma-journal/v1` record/replay with
  divergence checks.
- [worker-isolation](./worker-isolation/README.md): a `node:worker_threads`
  embedding recipe pairing cooperative Forma budgets (`steps`, `timeoutMs`,
  `maxResultBytes`, `maxExpansionSteps`) with a hard parent termination backstop.
- [project](./project/README.md): a standalone `.lisp` module graph with a form
  library, data, and CLI checking, evaluation, and formatting checks.
- [symbolic-policy](./symbolic-policy/README.md): verifies access-control and
  approval policy obligations (`prove` and `solve`) using
  `@forma-language/prelude-symbolic` with runtime counterexample revalidation and
  optional Z3 CLI solving via `@forma-language/host`.
- [semantic-repl](./semantic-repl/README.md): pins immutable module graphs,
  inspects definitions, forks in-memory candidates (`try`), and compares
  behavioral outcomes across multi-case matrices (expense approval rules and
  shipping quotes) using only `@forma-language/forma` and
  `@forma-language/forma/host`.
- [http-rpc](./http-rpc/README.md): a repository-based Effect HTTP/RPC exploration
  with generated contracts and explicit native handlers.

`pnpm check:examples` installs the packed `@forma-language/forma` tarball offline
into temporary copies of `embed-node`, `project`, `worker-isolation`, and
`flagship`, then runs their tests.
CI runs this after `pnpm pack:check`. Each example also shows a local tarball
installation for trying unreleased changes.

## Source corpus

The Markdown-only domain directories (including `hr`, `staffing`, and
`labor-union`) are reviewable conformance inputs for the descriptor,
elaboration, and artifact pipeline. Lisp programs live in fenced Markdown
blocks so each example can explain its intent beside its source. They are not
standalone applications. They feed the reviewed corpus golden; keep them in place.

These unrelated domains demonstrate prelude-defined vocabulary rather than
concepts built into the TypeScript engine.
