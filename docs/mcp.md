# MCP server

## Try it without installing

`https://forma-lang.com/mcp` is a hosted MCP server (Streamable HTTP) with the
[`repl`](#repl) tool. With Claude Code:

```sh
claude mcp add --transport http forma https://forma-lang.com/mcp
```

Other clients that support remote MCP servers take the same URL. Ask the model
to send `:help` to the `repl` tool. The hosted server keeps each MCP session's
REPL (definitions, session preludes and the Effect program) for a day after its
last call. Sessions start domain-neutral (no default domain prelude): bring any
domain vocabulary via `:prelude <name> <src>` (or `:load <prelude.lisp>`) and
export declarations via `:ir`. Pure Forma expressions evaluate normally on the
hosted server, and Effect `:run` executes in-memory against layers defined in
the program (with no host filesystem or network access, and with step and time
limits), alongside checking, inference, expansion and TypeScript generation. It
has none of the file tools below. Calls are rate limited per client address.

## Local server

`forma mcp` serves structured language tools over stdio for MCP clients. Start it
in your project directory: paths and file imports are confined to that directory,
including symlink targets. It does not grant host capabilities to evaluated code.

Install `@forma-language/forma`, its `effect` peer dependency and the optional
`@modelcontextprotocol/sdk@^1.32.2` peer in your project so the `forma`
executable can start its MCP server (from a source checkout, use
`node /absolute/path/to/forma/packages/forma/dist/cli.mjs mcp` as the server command):

```sh
npm install @forma-language/forma effect@4.1.1 @modelcontextprotocol/sdk@^1.32.2
```

## Setup

With the executable installed, Claude Code can register it with:

```sh
claude mcp add forma -- npx forma mcp
```

For an installation independent of an existing local executable, the explicit
package invocation is `npx --package @forma-language/forma --package effect --package @modelcontextprotocol/sdk@^1.32.2 forma mcp`.

For Codex, add this to `~/.codex/config.toml` (replace the working directory):

```toml
[mcp_servers.forma]
command = "npx"
args = ["forma", "mcp"]
cwd = "/absolute/path/to/project"
```

For a source checkout, use `command = "node"` and
`args = ["/absolute/path/to/forma/packages/forma/dist/cli.mjs", "mcp"]` instead.
The server writes only MCP protocol messages to stdout.

## Tools

The standard server offers 18 tools. Run `forma mcp --semantic` to add the
nine `semantic_*` tools below and enable semantic commands in its REPL.
For a configured client, append `"--semantic"` after `"mcp"` in the argument list.

Every tool supplies a JSON input schema and returns `structuredContent` plus a
short text summary. Failures set `isError` and return `ok: false` with diagnostics.
Diagnostics retain engine spans (including line and column), help, fixes, and
structured `repairs` (`RepairPlan` entries with `id`, `title`, `confidence`,
optional `sourceDigest`, `edits`, and optional `obligations`).

| Tool | Input | Structured result |
| --- | --- | --- |
| `check` | Exactly one of `{ path }` or `{ source, sourceId? }` | `{ ok, type?, diagnostics }` (diagnostics include `repairs` when available) |
| `run` | Exactly one of `{ path }` or `{ source }`, optional `stepLimit` | `{ ok, value, printed, type, diagnostics }` |
| `format` | Exactly one of `{ path }` or `{ source }`, optional `write` | `{ ok, source, diagnostics }` |
| `apply_repair` | Exactly one of `{ path }` or `{ source, sourceId? }`, `plan` (`RepairPlan`), optional `write` | `{ ok, applied, written, planId, source, sourceDigest, type?, diagnostics }` |
| `explain` | `{ code }` | Catalog `code`, `summary`, `explanation`, and `ok` |
| `describe` | `{ path }` | `{ ok, forms, functions, types, diagnostics }`: the vocabulary a file module graph provides, with typed slots, signatures, docs and checked examples |
| `describe_nodes` | `{ source }` | `{ ok, nodes, diagnostics }`; each node includes its id, text, kind and context |
| `edit` | `{ source, script }` | New `source`, identity, change preview, and diagnostics; edit errors if rejected |
| `semantic_pin` | `{ path, preludePaths?, session?, label?, limits? }` or `{ entryModuleId, modules, preludes?, session?, label?, limits? }` | `{ ok, revision, modules, diagnostics }`: immutable session-local revision handle (`id`, `graphDigest`, `profileDigest`) |
| `semantic_inspect` | `{ revision, target?, moduleId?, maxBytes?, session? }` | `{ ok, revision, definitions, truncated, diagnostics }`: qualified names, signatures, direct dependents, author spans, and evidence status |
| `semantic_try` | `{ base, edits, label?, limits?, session? }` | `{ ok, revision, parent, modules, diagnostics }`: isolated in-memory candidate revision from atomic source replacements or edit scripts |
| `semantic_compare` | `{ left, right, observation, cases, limits?, scope?, maxOutputBytes?, session? }` | `{ ok, report, truncated, diagnostics }`: lossless `SemanticCompareReport` with `status`, `equal`/`changed`/`unavailable` counts, deterministic `comparisonDigest`, and witnesses |
| `semantic_distinguish` | `{ left, right, observation, argDomains, seedCases?, limits?, maxGeneratedCases?, shrink?, maxShrinkSteps?, maxOutputBytes?, session? }` | `{ ok, report, truncated, diagnostics }`: `SemanticDistinguishReport` with `smallestObservedWitness`, `extractedBoundaries`, `generatedCases`, and non-minimality/non-equivalence `disclaimer` |
| `semantic_propose` | `{ base, candidate, evidence?, observation?, comparison?, cases?, distinguishingCaseId?, affectedRequirements?, proposedRequirementEdits?, requirementModuleIds?, capabilityChanges?, ownerQuestion?, ownerAnswer?, validateProposal?, maxOutputBytes?, session? }` | `{ ok, proposal?, validation, truncated?, diagnostics }`: **export-only** (`exportOnly: true`, zero disk/branch writes) `SemanticReviewProposal` in build mode, or revalidation result (`semantic/stale-proposal`, `semantic/altered-dependency`, `semantic/mismatched-evidence`, `semantic/requirement-rewrite-rejected`) when `validateProposal` is supplied |
| `semantic_verify` | `{ revision, laws, min, max, session? }` | Per-backend verdicts and counterexamples for a pinned module |
| `semantic_experiment` | `{ source }` or `{ bundle }` | Isolated experiment or replay with content-addressed evidence |
| `semantic_discard` | `{ revision, session? }` | `{ ok, discarded, revision, diagnostics }`: releases a session-local revision handle |
| `repl` | `{ input, session? }` | A code-mode session; see [REPL](#repl). The text content is the readable result |

`run` checks first and refuses programs with errors. `value` is the host's JSON
value projection; `printed` is its readable representation. `stepLimit` must be a
positive integer. File requests load relative modules and verified offline package
imports using the CLI's module session support; project discovery stops at cwd.
Local package dependencies must also remain inside cwd.

`format` returns text without changing files by default. Writing requires both
`path` and `write: true`; the path must already exist. `apply_repair` verifies
`plan.sourceDigest` (when present), span bounds, edit non-overlap, and `sourceId`
before applying edits atomically and rechecking the updated source or file module
graph. Invalid or stale plans return `ok: false`, `applied: false`, `written: false`
with a `repair/stale-source`, `repair/overlapping-edits`, `repair/out-of-bounds`,
or `repair/source-mismatch` diagnostic. `apply_repair` writes to disk only when
`path` is provided, `write: true`, and the post-edit recheck passes (`ok: true`).
`edit` always returns text
without writing. Its input schema includes the complete host edit-script schema.
Node ids refer to the exact source passed to `describe_nodes`; describe the updated
source again before preparing the next script.

## Example session

1. Call `check` with `{ "source": "(define total 1)\n(+ total 2)" }`.
   The result has `ok: true`, type `Int`, and no diagnostics.
2. Call `describe_nodes` with the same source. Find the symbol node whose text is
   `total` and copy its id.
3. Call `edit` with that source and this script, replacing `NODE_ID`:

   ```json
   { "version": 1, "ops": [{ "op": "rename", "target": "NODE_ID", "to": "subtotal" }] }
   ```

   The returned source is `(define subtotal 1)\n(+ subtotal 2)` with no diagnostics.
4. Call `run` with the returned source. The result has `printed: "3"`.
5. If a check fails, pass a diagnostic's `code` to `explain`, or pass one of its
   `repairs` plans to `apply_repair` (which verifies `sourceDigest`, applies the
   edits, and rechecks the updated source).

## Batch independent probes

`run` checks before evaluating. A separate `check` is useful when you only
want diagnostics. To test several inputs, put the calls in one final
vector, for example `[(fee 9999) (fee 10000) (fee 10001)]`. The text reply
includes the printed value up to 2,048 UTF-16 units. Read the full value
from `structuredContent.printed`. In the REPL define the function once
and send the vector in the same session.

## Semantic comparison

The seven revision tools (`semantic_pin`, `semantic_inspect`,
`semantic_try`, `semantic_compare`, `semantic_distinguish`, `semantic_propose`,
and `semantic_discard`) let an agent inspect a pure module graph, fork isolated
candidate edits in memory, compare their behavior on typed inputs, discover
bounded distinguishing witnesses, and export/revalidate read-only review
proposals without modifying disk files, branches, or live REPL state.

- **Distinction from `diff_snapshots`:** The store tool `diff_snapshots`
  computes a **structural** diff between two content-addressed store snapshots
  (added, removed, updated, or renamed definitions and interface changes).
  `semantic_compare` performs **behavioral** comparison: it validates both
  pinned revisions, evaluates one pure exported observation (`{ moduleId,
  exportName }`) over typed `SemanticTypedValue` cases in isolated ephemeral
  sessions with zero host capabilities (`grants: []`, `hostCalls: 0`), and
  reports lossless value differences (`SemanticCompareReport`).
- **Root confinement:** When `semantic_pin` loads from `path` (and optional
  `preludePaths`), the entry file, every transitively imported relative module,
  manifests, and prelude files must stay inside the MCP server's working
  directory (`cwd`) after both lexical `resolve` and post-symlink
  `realpathSync`. Escapes fail closed with `semantic/path-escape`, and logical
  module IDs and diagnostics are normalized so host-private absolute paths do
  not leak into `graphDigest` or responses.
- **Per-connection session isolation & cleanup:** Each MCP connection owns its
  own isolated `SemanticHost` session(s) for semantic tools (selected by the
  optional `session` key, defaulting to the connection's default session).
  Revision handles (`{ id, graphDigest, profileDigest }`) are server-resolved
  and strictly session-local: handles from another connection or session,
  evicted handles, or discarded handles fail closed with
  `semantic/unknown-revision`, and stale base digests fail closed with
  `semantic/stale-revision`. Call `semantic_discard` to release a revision early;
  all remaining revisions are released automatically when the MCP connection
  closes.
- **Bounded output, witness discovery, export-only proposals, and unknown outcomes:**
  `semantic_inspect` bounds response size with `maxBytes` (default `32_768`, max
  `131_072`), and `semantic_compare`, `semantic_distinguish`, and
  `semantic_propose` bound output with `maxOutputBytes` (default `65_536`, max
  `262_144`) plus `limits.maxWitnesses` (default `16`, max `128`). Witness
  preview truncation sets `truncated: true` without lowering `changed`. If
  either side times out or hits a step/result-size limit on a case, that case
  counts as `unavailable` and `report.status` becomes `"inconclusive"`—never
  masquerading as agreement. A `status: "complete"` run with `changed: 0` means
  agreement only on the supplied or generated cases (`coverageNote` /
  `disclaimer`), never global equivalence; similarly `semantic_distinguish`
  reports the smallest *observed* witness under the configured case and shrink
  budgets, never global minimality. `semantic_propose` is strictly **export-only**
  (`exportOnly: true`, `transactionHandoff.mutatesStore: false`): it never writes
  files or commits branches, keeps `proposedImplementationEdits` separate from
  `proposedRequirementEdits` (`autoApply: false`), and fails closed in
  `validateProposal` mode on stale heads (`semantic/stale-proposal`), altered
  dependencies (`semantic/altered-dependency`), mismatched evidence
  (`semantic/mismatched-evidence`), or requirement/test rewrites
  (`semantic/requirement-rewrite-rejected`).

### Verify, compare and replay

Use `forma repl --semantic` or the `repl` tool on `forma mcp --semantic`.
Send one command per request. A revision alias belongs to that REPL session.
For direct MCP calls use the full revision from `semantic_pin` with the same
MCP session name. The two registries are separate.

```text
:pin --as base policy.lisp (signature fee (-> Int Int)) (define fee [x] (if (> x 10000) 1 0)) (export fee)
:verify base 9999 10001 (prove free :vars {:x Int} :when (<= x 10000) :holds (= (fee x) 0))
:checkpoint
```

The finite solver checks at most 4,096 combinations per obligation. Supply
ordered safe integer bounds spanning at most 4,096 values and up to four
`prove` or `solve` forms in 4,096 characters. The module must be standalone
with no session preludes or custom execution settings. Named kernel imports
of `and`, `or` and `not` are supported. Read each verdict, assumptions,
bounds and diagnostics. A successful tool call can contain a refutation,
an unknown result or a bounded check.

For direct `:verify` or `semantic_verify`, the server operator can add
installed provers by starting the local command with
`FORMA_PROVERS=z3,lean forma mcp --semantic` or
`FORMA_PROVERS=z3,lean forma repl --semantic`. This runs external binaries
from the operator's PATH. Only enable this for trusted local projects.
Requests cannot choose a binary. The integer window applies only to the
finite solver. Inspect the backend on each verdict.

Paste the entire checkpoint JSON after `:restore` in a fresh semantic REPL.
This repins up to 16 standalone revisions, checks graph and profile digests
and restores aliases with new handles. The checkpoint includes source.
It omits pure REPL history, effects, candidate ancestry, proposals and
transaction state. A nonempty alias registry rejects restore.

For a complete experiment, supply the following expression as `source` to
`semantic_experiment` or after `:experiment` in the REPL. Flatten this
example onto one line for the terminal REPL.

<<< @/../examples/semantic-repl/experiment.forma{lisp fragment}

The two examples agree. Boundary search finds 10,000 and the candidate
violates the law there. The result includes a digest, both graph identities,
source, cases, verdicts and the observed witness. Send the returned
`bundle` object back as the only field of `semantic_experiment`, or paste
the JSON after `:experiment`. Replay rebuilds all revisions in a fresh
session and recomputes the evidence. This checks reproducibility and
integrity relative to the digest. It cannot authenticate the author.

This small domain language uses Forma's reader and accepts only the
operations shown. Bind up to eight names to text, vectors of source forms,
`pin` or `try` results. Each replacement is a whole module. Request up
to eight observations. Compare up to 32 rows of integers, booleans or
strings. For `distinguish`, supply one domain per argument, either
`(int min max)` for boundary extraction or a vector of finite values.
Search generates up to 32 cases with at most eight shrinking steps.
An unchanged sample does not establish global equivalence. Experiments always
use the finite solver, even on a server with native provers. The source
limit is 32,768 UTF-16 units and the serialized payload limit is 131,072.
Review source before replay or sharing.

## REPL

The `repl` tool is a code-mode session: the model writes Forma, or one `:command`
per call, instead of choosing among narrow tools. Send `:help` first. Its text
content is a readable result, for clients that pass only text to the model, and
`structuredContent` has the same result as fields (`printed`, `type`,
`diagnostics`, `contracts`, `code`, `logs`).

A result longer than 8,000 characters comes in pages of whole lines. The text
ends with which lines it shows; `:more` returns the next page and `:more all`
the rest, with the full structured result. A paged structured result keeps its
short fields and lists the long ones it leaves out in `page.omitted`.

Each named `session` (default `"default"`) keeps two things until `:reset`:

- a pure Forma session: plain input is checked, then evaluated, and its
  definitions persist; `:type <expr>` checks without running and
  `:load <prelude.lisp>` loads a bundled prelude;
- an Effect program: `:effect <forms>` adds declarations (`type`, `error`,
  `service`, signatures, `define`, `layer`, `import "forma:effect"`) and replaces
  any earlier signature, definition or declaration with the same name. The whole
  program is checked; a cell with errors is reported and not kept.

### Evolving the language

`:prelude <name> <source>` defines or replaces a prelude in the session: macros,
`form` descriptors, types and functions. The session reloads its preludes in
order and replays its earlier inputs, so the new definitions apply at once. An
input that no longer checks is dropped and reported as a warning, and a prelude
that fails to load leaves the session unchanged. `:prelude` lists the session's
preludes, `:prelude <name>` shows one, `:unload <name>` removes one,
`:describe` shows the forms, functions and types they provide, and
`:describe <name>` shows one of them in full, with its examples.

Input made only of applications of the session's prelude forms is declared
rather than run: it elaborates to its IR, which the result shows, and is kept,
so later declarations can refer to it. Declaring the same name again replaces
the earlier declaration. Slot types are checked at the slot.

```text
> :prelude lang (type GreetingIR {:kind "Greeting" :name Symbol :message String})
                (form (greeting name message)
                  :types {:name (Declares Greeting) :message String}
                  :ir GreetingIR
                  {:kind "Greeting" :name name :message message})
Prelude lang added; the session was rebuilt.
> (greeting welcome "Ada")
greeting {"kind":"Greeting","name":"welcome","message":"Ada"}
> (greeting oops 3)
Not kept: the declarations have errors.
error[elaborate/hole-type]: message does not match its declared hole type
```

`:ir` (or `:export`) returns every declaration in the session as one JSON
document: the session's preludes, each form application's declaration id, form
and payload, and the Effect program's declarations without source offsets, so
two sessions' documents can be diffed.

### Effect commands

For the Effect program, `:infer <expr>` shows an expression's inferred
`(Effect A [Errors] [Requirements])`, `:run <expr>` runs it, `:ts` shows the
generated Effect TypeScript, `:expand <forms>` shows `forma:effect` macros
(`do`, `bind`, `pure`, `service`, `error`) expanded, and `:program` shows the
current declarations. `:effect` also reports each new definition's declared and
inferred type.

### Discovering the language

`:outline` lists what the session provides, by name; `:outline <module or
prelude>` maps a bundled source with a line number for each form, macro, type
and function, and `:source <module or prelude> <from>-<to>` shows those lines.
`:doc <name>` documents a prelude form (signature, arguments, option keys, IR and
its `:examples`), a macro, an Effect program keyword (`layer`, `retry`,
`provide`, ...), a builtin (`map`, `reduce`, ...), a session definition, or a
diagnostic code, and names related entries when nothing has that name.
`:modules` lists bundled modules and preludes, and `:examples [filter]` with
`:example <name>` shows the Effect TypeScript conformance programs, including
the diagnostics each rejected program expects.

### Batch independent probes

`run` checks before evaluating. A separate `check` is useful when you only
want diagnostics. To test several inputs, put the calls in one final
vector, for example `[(fee 9999) (fee 10000) (fee 10001)]`. The text reply
includes the printed value up to 2,048 UTF-16 units. Read the full value
from `structuredContent.printed`. In the REPL define the function once
and send the vector in the same session.

## Semantic comparison commands

Run `forma repl --semantic` for a line-oriented session, or use the REPL
tool on `forma mcp --semantic`. Both support these commands.

- `:pin [--json] [--as <alias>] [entryModuleId] [source | JSON]` — pins an
  immutable revision and binds a short session-local alias (`r1`, `base`, ...).
- `:inspect [--json] [--module <moduleId>] [--max-bytes <n>] <rev> [symbol]` —
  shows qualified names, type signatures, direct dependents, author spans, and
  available evidence status without mutating the live session.
- `:try [--json] [--as <alias>] <baseRev> <moduleId> <source | JSON>` — creates
  an isolated candidate revision in memory (supports multiline source or JSON
  edit batches); invalid drafts fail closed without altering the base.
- `:compare [--json] [--max-witnesses <n>] [--steps <n>] [--timeout-ms <n>] <leftRev> <rightRev> <moduleId#exportName> <casesJson>` —
  compares two pinned revisions over typed cases using checked pure evaluation
  with zero host capabilities (`--json` emits canonical payloads matching the
  SDK and MCP tools). `:compare` never invokes the generated Effect runner.
- `:distinguish [--json] <json-spec>` — runs bounded witness discovery between
  two pinned revisions (resolving session-local aliases in `left` / `right`)
  over explicit `argDomains` and optional `seedCases`, returning the smallest
  *observed* witness and non-minimality/non-equivalence disclaimer.
- `:propose [--json] <json-spec>` — builds or revalidates (`validateProposal`)
  an **export-only** (`exportOnly: true`, zero disk/branch writes) review
  proposal between pinned `base` and `candidate` aliases, keeping
  implementation edits separate from requirement edits and failing closed on
  stale heads or requirement rewrites. Pass the digest from the last comparison
  as `evidence`, for example `:propose --json {"base":"base","candidate":"a","evidence":"cmp:v1:..."}`.
  The host looks up the original results, even if MCP truncated the displayed
  witnesses. Compare again in the same session if evidence has expired.
- `:discard [--json] <rev>` — releases a pinned revision and removes its alias.

All session-local revision handles and aliases are cleared automatically on
`:reset` or prelude rebuild.

### What running can touch

Pure input runs in the host's evaluator with a step limit and no host
capabilities, as with `run`. Forma has no file, network or process builtins.

`:run` generates the Effect module and runs it in a separate Node process
started with the permission model: it may read only the installed `effect`
package, cannot write files, start processes or workers, or load addons, has an
empty environment, 256 MB of heap, and is killed after 10 seconds. A program
can only reach what it declares: services are those of layers written in the
session, `Config` reads see no variables (use `:default`), `log` output is
returned in `logs`, and `sleep` waits within the time limit. On Node 25 and
later the permission model also denies network access; Node 24's does not, but
generated Forma code has no network operations. On the hosted server
(`forma-lang.com/mcp`), `:run` executes in-memory against layers defined in the
program with no host filesystem or network access and with step and time limits.
A run refuses an effect with unprovided requirements;
wrap it in `(provide expr Layer)`.

### Example REPL session

```text
> :effect (type User {:id String :name String})
          (error NotFound {:id String})
          (service Users (signature find (-> String (Effect (Option User)))))
Kept. + declaration User, + declaration NotFound, + declaration Users
> :effect (import "forma:effect" [do bind pure])
          (signature find-user (-> String (Effect User [] [Users.find])))
          (define find-user [id]
            (do (bind found (Users.find id))
                (match found (Some u) (pure u) None (fail (NotFound {:id id})))))
Not kept: the program has errors.
find-user
  declared (-> String (Effect User [] [Users.find]))
  inferred (Effect User [NotFound] [Users.find])
error[mechanics/undeclared-error]: Operation find-user can fail with NotFound, but its signature declares no errors.
```

After adding `NotFound` to the signature and a `UsersLive` layer,
`:run (provide (find-user "u-1") UsersLive)` returns
`{"id":"u-1","name":"Ada"}`, and an unknown id returns the typed failure
`{"_tag":"NotFound","id":"u-2"}`.
