# @forma conformance suites

Implementation-neutral fixtures that pin the behavior of Forma's TypeScript
engine (`@forma-language/core`, hosted by `@forma-language/host`). Forma previously had a
second, OCaml engine; many stored expectations here were first captured from
it and are now maintained as reviewed TypeScript expectations. See
[Retiring the OCaml engine](../docs/engine-consolidation.md).

`forma-zero/` is the smallest of these suites. It runs in
`packages/core/test/forma-zero.test.ts` (vitest) and in `pnpm surfaces`. The
directory contains:

- `prelude.lisp` — definitions loaded before each case;
- `cases/<name>.lisp` — one **single top-level expression** per file,
  evaluating to a **scalar** (string, int, or bool) so result comparison never
  depends on a collection encoding;
- `expected.json` — `name → { kind: "string" | "int" | "bool", value }`.

`effect-typescript/` is a TypeScript-target suite. It elaborates Effect
programs written in Forma, compares the generated Effect 4 modules with
goldens, typechecks them strictly, runs them, and checks the located
diagnostics for programs Forma must reject. See its README for how to add a
case.

`fixtures/` contains the larger reader, typechecker, and canonical-artifact
corpora. The Markdown programs in `../examples` and the language definitions in
`../preludes` complete the corpus.

[`surfaces/`](surfaces/README.md) stores normalized parse, expand, typecheck,
evaluate, and IR outputs for selected cases; `pnpm surfaces` checks TypeScript
against them. Other stored references live in [`modules/`](modules/README.md),
[`compile-time-modules/`](compile-time-modules/README.md),
[`fixtures/canonical-ir/`](fixtures/canonical-ir/README.md), and
[`artifacts/`](artifacts/README.md), including the example corpus counts in
`artifacts/corpus-golden.json`. Their READMEs document which
TypeScript tests check them and how they are updated. These expectations pin
current behavior for the selected fixtures; they do not extend the language.

`row-operations/` pins closed-record `Pick`, `Omit`, disjoint `Merge`, and
tagged payload collisions. Its explicit expectations live in
`surfaces/cases.json`, with goldens under `surfaces/goldens/row-operations/`.
The TypeScript tests and `pnpm surfaces` check these cases, including author
offsets for negative cases.

## Dialect of the forma-zero fixtures

The prelude and cases were written in the intersection of what the dynamic
TypeScript evaluator and the retired OCaml engine (which ran HM typechecking on
every load) both accepted. They keep that style, although several of the
constraints below came from the OCaml engine rather than from TypeScript:

- forms: `define` / `fn` / `let` / `if` / `do` / `cond` / `when` / `not`,
  plus collection builtins from `Builtins.defaultBuiltins`;
- **no self-recursion** — every derivation is a fold (`reduce` / `map` /
  `filter` / `flat-map`), which is no accident: it is the kernel's own claim.
  (The OCaml evaluator's closures could not see their own binding.);
- **no variadic fns** — `& rest` params were untypeable on the HM engine;
- **Vector vs List**: `(concat [...literal...] [])` is used as the List
  constructor, because the HM engine pinned polymorphic collection parameters
  to `List`;
- **homogeneous collections only** — query variables are therefore plain
  strings declared in an explicit `vars` list, not tagged values, and
  unification failure is the empty collection (0-or-1-env results), not a
  sentinel;
- maps with statically-known keyword keys were records on the HM engine; an
  `assoc` with a runtime string key produces the dynamic map type (see
  `empty-env`);
- symbols like `e1`/`e2` are avoided because the OCaml reader lexed them as
  malformed number literals.

The TypeScript runners evaluate the prelude and each case as one program with
the default builtins.

## forma-zero

Executes the smallest portable operational kernel — unification →
`where`/`without` → the derived primitives → `opeval`, the admission loop —
and checks its behavior layer by layer:
unification, conjunctive query, negation-as-absence, constraints-as-folds,
grants-as-facts, admission/refusal, action execution, reconciler termination,
and the workflow step graph stored as facts and queried by the engine
executing it.

`opeval` is a fold over a bounded round counter rather than a recursion to
fixpoint (admission is idempotent, so extra rounds are no-ops); a real
substrate iterates to fixpoint.

A case that fails after an engine change is a **language regression**, not a
kernel bug. If a behavior cannot be expressed here without a new builtin, that
is the Roots-of-Lisp failure the suite exists to catch — see the
operational-effects section of the [language guide](../docs/language.md).

`form-extensions/` pins form-local constant metadata, unrelated extension
namespaces, the named-map prelude macro, and metadata on imported forms. Its
fixtures run in `packages/core/test/form-extensions.test.ts`.

## Known-gap conformance suites

Three directories record known gaps as checked fixtures rather than skipping
failing tests silently:

- `backend-parity/` — cross-backend conformance cases comparing the Forma
  Effect interpreter (`packages/core/src/mechanics/effect-runner.ts`) against
  the Effect TypeScript emitter (`packages/core/src/mechanics/effect-typescript.ts`),
  together with a data file of declared divergences
  ([RFC 0037](../docs/rfcs/0037-target-manifests-and-conformance.md)).
- `kernel-coverage/` — valid corpus fixtures that the fail-closed kernel
  (`packages/core/src/kernel/`) currently rejects, grouped by gap category with
  a per-folder summary
  ([RFC 0038](../docs/rfcs/0038-fail-closed-kernel.md)).
- `flow-soundness/` — the adversarial PII information-flow and linearity
  programs from the 2026-12-28 audit, each recorded with its current observed
  classification (`sound`, `known-leak`, `over-strict`, or `unclear`)
  ([RFC 0039](../docs/rfcs/0039-flow-and-linearity-soundness.md)).

**Rule:** A known-failing case is always recorded in data and never silently
skipped. Every one of these suites runs a **two-directional test**:
an unexpected failure or newly broken passing case fails CI, and a recorded gap
that starts passing *also* fails CI until the fix removes or promotes its entry
in the manifest. That keeps the documented gap lists accurate as fixes land.
