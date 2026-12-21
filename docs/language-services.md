# Language services for structural editors

This note records the decisions behind the language services that a
structural, outline-based Forma editor needs. Its first consumer is a
workbench in which every outline row is one Forma form, shows its own value
and errors, and is edited by refactorings and an assistant instead of text
patches. The services live in the engine subpaths of `@forma-language/forma` and its host, have no
UI dependencies, and are equally useful to the language server, the
CodeMirror editor, and the playground.

The services are:

1. **Stable node identity** across edits and reparses.
2. **Per-expression observation**: the last value, evaluation count, and
   failure of every author-written expression.
3. **A symbol index**: definitions and references for every defining form,
   including forms that come from macros and descriptors.
4. **An id-addressed edit script**: structural edits that name nodes, not
   offsets.
5. **An outline codec** between source and an outline of rows.
6. **Slot affordances**: which slots a form accepts and which are empty.

The symbol index comes before the edit script because scope-aware rename and
extract depend on it.

## Consumer-prelude introspection and named files

Use the bootstrapped registry instead of scraping prelude text. Existing
`prelude.descriptions.list()` and `.names()` include every registered form
(including generated type constructors). A modern form's `surface.holes` is a
map from hole names to their authored type `SExpr`s; legacy descriptors expose
`slots` and `identifiers`. `getChildForms(formName, holeName)` lists the modern
forms accepted in a child hole, resolving optional/repeated children and IR
families. An ordinary value or opaque `Syntax` hole has no declared children.
The query uses the same child-family rules as elaboration; it is not an
expression-completion or lexical-scope service.

The string-based bootstrap signature still works. To keep individual file
identities, pass named sources rather than concatenating files:

```ts
import { bootstrapFromSources, ElaborationFailure } from "@forma-language/forma/descriptor";
import { closestName } from "@forma-language/forma/diagnostic";

const prelude = bootstrapFromSources([
  { sourceId: "types.lisp", source: typesSource },
  { sourceId: "entities.lisp", source: entitySource },
  { sourceId: "rules.lisp", source: ruleSource },
]);
const forms = prelude.descriptions.list();
const children = prelude.descriptions.getChildForms("rule", "clauses");
const suggestion = closestName("enitty", prelude.descriptions.names());
```

Named bootstrap validates definitions and throws `ElaborationFailure` with
located `diagnostics` for invalid syntax, descriptor definitions, or unresolved
references. Each diagnostic's `span.sourceId` and offsets address its original
file, not a virtual concatenation. The named inputs remain available as
`prelude.sourceInputs`; the existing `prelude.sources` string array is retained.
`toSExprMany(tree, sourceId)` can also attach an ID to every node when a host
parses its own named file. No imports, filesystem reads, or module resolution
are implied by this overload: the caller supplies the complete source bundle.

## Shared principles

- **Offsets stay the ground truth.** Every record carries a span. Ids are an
  index over spans that survives edits; they never replace spans.
- **Pure functions in engine subpaths, optional methods on the host.** Each
  service is a pure function over source text (plus descriptors where
  relevant) exported from explicit engine subpaths of `@forma-language/forma`. `LanguageHost` gains optional
  methods with JSON-safe requests and results, and `version().capabilities`
  lists the ones a host implements. Requests that already exist gain only
  optional fields.
- **Stateless requests.** Hosts keep no editor state. A caller that wants
  stable ids passes the previous identity back with the next source.
- **Total over broken input.** Every service accepts source that does not
  parse. The lexer recovers from unterminated strings and unexpected
  characters by producing error tokens instead of throwing, so a parse always
  yields a tree with `Error` nodes and located errors.
- **One engine.** These services are implemented in the TypeScript engine.
  Identity, the outline codec, and the edit script depend only on the reader
  grammar, whose parse output is pinned by the
  [surface goldens](https://github.com/bjacobso/forma/blob/main/conformance/surfaces/README.md).

## 1. Identity model

**Identified elements.** Every syntax node except the root (lists, vectors,
maps, sets, symbols, strings, numbers, booleans, reader macros, and error
nodes) and every line comment gets an id. Delimiters and whitespace do not.
A comment belongs to the node whose interior contains it, so comments have
parents and sibling positions like expressions do. Outline rows need this:
comments are rows.

**Shape.** `identifySyntax(source)` returns a `SyntaxIdentity`: the nodes in
document order, each with `id`, `kind`, `span`, `parent`, and `index` among
its parent's identified children, plus a monotone `nextId` and the parse
errors. Ids are opaque strings; generated ids use a configurable prefix
(`n1`, `n2`, …) so they never collide with ids a caller supplies.

**Reconciliation.** `reconcileSyntax(previous, source)` gives the new tree
ids from the previous one. It runs four deterministic passes and never
assigns one old id to two new nodes:

1. **Anchors.** Callers that know where a node went (the edit script does)
   pin spans to ids. A pinned subtree's descendants follow by structure.
2. **Unchanged positions.** The text change is either supplied as
   `changes` or computed as the common prefix and suffix of the two texts.
   Offsets outside the changed region map across it. A node keeps its id if
   its kind is unchanged and both of its boundaries map to the new node's
   boundaries. Insertions at a node's start map its start after the
   insertion, and insertions at its end map its end before it. So ancestors
   of an edit keep their ids, and a node whose text was retyped in place
   (`foo` → `bar`) keeps its id.
3. **Moved subtrees.** Remaining nodes are matched by a structural signature:
   kind plus the token texts of the subtree, ignoring whitespace. A match is
   taken only when exactly one unmatched old node and one unmatched new node
   share the signature. Cut-and-paste moves and reformatting keep ids.
4. **Same slot.** An unmatched node whose parent matched takes the id of the
   old node at the same child index if it has the same kind and is still
   unmatched.

Everything else gets a fresh id.

**Guarantees.**

- A node outside every changed region keeps its id, and so does every node
  whose delimiters were not touched by the change.
- A node edited in place keeps its id while its kind is unchanged.
- A subtree moved with identical tokens keeps its ids when its signature is
  unambiguous. Ambiguous duplicates, such as two identical `(log x)` forms,
  are not guessed at; they keep ids only through positions or anchors.
- Ids are never reused. Deleted ids are retired, and `nextId` only grows.
- The result is a pure function of its inputs.

Incremental reparsing with green-node reuse was considered and rejected for
now. Reparsing is cheap at editor scale, and tree matching also covers
edits that arrive as whole-text replacements from a source pane or a
formatter.

## 2. Observation record shape

Observation is opt-in. `observe` on `EvaluateRequest` or
`EvaluateInSessionRequest` asks the engine to record, for each author-written
expression that ran, an `ExpressionObservation`:

```ts
interface ExpressionObservation {
  readonly nodeId: string; // from the request's identity, or a fresh one
  readonly span: Span;
  readonly count: number; // times evaluated
  readonly value?: ValueProjection; // last value, bounded, possibly a handle
  readonly failure?: Diagnostic; // a failure raised at this expression
}
```

`EvaluationResult.observations` (and the `failed` evaluation state) carry
the records with `truncated` and `limits`. Failed evaluations return their
records too: the values computed before the failure and the failure itself
are what an editor shows.

**Where records come from.** The VM is the production runtime, so it is
instrumented rather than replaced. When observation is on, the compiler
emits an `OBSERVE` instruction after each observed expression and compiles
those expressions out of tail position so that their values return to the
frame that observes them. `OBSERVE` is not counted as a step, but each call
moved out of tail position costs one extra return step, and deep recursion
uses frames instead of being looped. The step limit still applies. Programs that need
the evaluator fallback get the same hook in the evaluator.

**Mapping expansions back to source.** The expander rebuilds lists and
copies source traces. It now also records each rebuilt node's *origin*: the
author-written node it came from. A macro call's expansion root takes the
call as its origin. A record is kept only for nodes whose origin is in the
author's parse, so template nodes from a macro definition, including
prelude macros whose offsets point into another file, never produce records.
Arguments passed through a macro keep their own records, and the call
records the expansion's value.

**Failures** are attributed to the innermost observed expression whose span
contains the failure's source trace.

**Limits.** `maxRecords` (default 5,000 expressions), `maxItems` per
collection (default 20), `maxDepth` (default 4), and `maxStringLength`
(default 500) bound the result. The engine keeps only the raw last value and
count during the run and project once at the end, so loops cost a counter
increment per observation. Truncated collections end with an opaque item
tagged `truncated`. In a session, `retainValues: "all"` gives each recorded
value a `valueRef`, so an editor can fetch the full value later with
`projectValue`.

**Not in this version.** Evaluation still stops at the first failure.
Evaluating top-level forms independently so that one failure does not hide
later results would change evaluation semantics and is follow-up work.

## 3. Symbol index

`indexSymbols(documents, options)` returns definitions and references with
spans, node ids, and the defining form. It works from three sources:

- **Expanded core forms.** The program is expanded with the same expander
  the evaluator uses, and a scope walker resolves `define`, `fn`, `let`,
  `match`, `type`, `typeclass`, and `instance` in the expanded
  program. Results map back to author nodes through origins. A macro that
  expands to a `define` defines the author's symbol, and macro-introduced
  temporaries are never reported.
- **Descriptors.** For forms registered with `form`, identifiers
  marked `(:declaration true)` define global names. Descriptors come from the
  session's preludes, from `form`s in the indexed documents, and from
  callers.
- **A fallback** for heads that are neither macros nor descriptors keeps the
  language server's existing behavior: `(define-* name …)` defines `name`.

Locals shadow globals. A symbol whose name has a global definition anywhere
in the indexed documents references it. Unresolved symbols are reported as
such so an editor can distinguish builtins and typos.

## 4. Edit-script schema

An edit script is data. It is decoded with Effect Schema, and
`editScriptJsonSchema()` emits the same contract as JSON Schema for a model's
structured output.

```ts
interface EditScript {
  readonly version: 1;
  readonly description?: string;
  readonly ops: readonly EditOp[];
}

type Place =
  | { readonly before: NodeId }
  | { readonly after: NodeId }
  | { readonly parent: NodeId | null; readonly index?: number }; // default: end

type EditOp =
  | { op: "replace"; target: NodeId; text: string }
  | { op: "insert"; at: Place; text: string }
  | { op: "delete"; target: NodeId }
  | { op: "wrap"; targets: NodeId[]; head: string } // contiguous siblings
  | { op: "splice"; target: NodeId } // remove a list's delimiters
  | { op: "unwrap"; target: NodeId } // remove its delimiters and head
  | { op: "raise"; target: NodeId } // replace the parent with the target
  | { op: "move"; target: NodeId; to: Place }
  | { op: "rename"; target: NodeId; to: string } // scope-aware
  | { op: "extract"; target: NodeId; name: string }; // free locals become parameters
```

**Decisions.**

- **Ids refer to the base document.** Operations apply in order. An id stays
  valid until an earlier operation deletes it, and every id is checked before
  anything changes. A script either applies completely or not at all, with
  errors that name the failing operation.
- **New text is source.** `text` and `head` are Forma source, parsed before
  use. Malformed text is an error, not a guess. Text that ends in a comment
  is followed by a line break so it cannot comment out what comes after it.
- **Splice and unwrap differ.** `splice` is paredit's splice and keeps every
  element; `unwrap` also drops the head, which is what removing a
  `(sequence a b)` wrapper means.
- **Layout is kept.** Edits splice text. Moved and wrapped subtrees keep their
  internal formatting and are re-indented by the column shift, never inside
  string literals.
- **Ids are carried.** The result has the new source and a reconciled
  identity in which moved, wrapped, raised, and renamed nodes keep their ids,
  and a change list (`added`, `removed`, `moved`, `edited`) for previews.
- **Context for a preview.** `describeNodes(source, identity, ids)` returns
  the kind, text, parent, head, and enclosing top-level form for each id, so
  a model receives the same handles it must return. The result includes
  before and after text for each affected top-level form.
- **Rename is scope-aware.** It renames a binding and the references that
  resolve to it, using the symbol index, and refuses names that would
  capture or be captured.
- **Extract** moves a form into a new `define` placed before the top-level
  form that contains it. Its parameters are the form's free locals (symbols
  bound by an enclosing local scope), and the form is replaced by a call.

The existing offset-based `@forma-language/forma/editor-services` transforms stay for
keyboard commands in text editors. The edit script shares their text
splicing approach but resolves targets through ids.

## 5. Outline codec rules

The outline is `{ id, text, children }` rows. Row ids are node ids, so the
same identity serves both views. The encoding follows indentation-sensitive
Lisp in the style of SRFI 119 ("wisp"): a row's text holds the leading
elements of its list, and its children hold the rest.

**Reading source into rows.**

- An element that fits on one line is one row. A list with two or more
  elements is written without its parentheses (`(f x)` → `f x`); anything
  else keeps its text (`(f)`, `()`, `x`, `"s"`, `[a b]`, `'(a b)`).
- A list with two or more elements that spans lines becomes a row whose
  text is the elements that start on its opening line, plus a trailing
  comment on that line, and whose children are the remaining elements. A
  multi-line list element ends the text and becomes a child row. When nothing
  but a comment follows `(` on the opening line, the text is empty and the
  comment is the first child, because a row whose text starts with `;` is a
  comment.
- Continuation lines of a row's text are stored relative to the row's
  column, so a row's text does not change when its row moves.
- A reader-macro form whose list spans lines and has children
  (`` `(if ~test …) ``) becomes a row whose text starts with the prefix
  followed by a space: `` ` if ~test ``. The prefix marks the list, the same
  convention wisp uses for quote. A plain list whose opening line would read
  the same way (`(' a …)`) gets an empty text instead, so the two never mix.
- A comment on its own line is a row whose text is the comment. A comment
  run whose `;` sits deeper than the previous comment row nests under it,
  so a commented-out subtree reads back as a subtree.
- Other elements that span lines, such as multi-line strings, vectors, and
  maps, are one row whose text is their exact source, newlines included.
- A parse error does not stop reading. Error nodes become rows that carry
  their errors, and an unclosed list reads to the end of the document,
  because that is what the text means.

**Printing rows as source.**

- A row with children prints as `(` + text + children + `)`. A childless row
  with two or more elements prints as `(` + text + `)`. A childless row with
  one element prints as its text. An empty childless row prints nothing.
- A row whose text ends in a comment closes its list on a new line.
- A row whose text starts with a reader-macro prefix and a space, and that
  has children, prints as the prefixed list.
- Children of a comment row print as comments.
- Each row starts on its own line, indented two spaces deeper than its
  parent, unless a base document says otherwise.

**Layout survives in both directions.** Printing accepts a base: the source
and identity the outline was read from. For each row that existed in the
base with the same predecessor, the printer reuses the original text between
the predecessor and the row (indentation, blank lines, a trailing comment's
position), the original text before the closing delimiter, and the row's own
text exactly as written when it is unchanged at the same column. Rows that
moved or are new get the canonical layout, shifted with their parent. Reading source and printing it
back with itself as base reproduces the source exactly. Printing an outline
and reading it back reproduces the rows.

**Row errors stay local.** Each row's text is parsed on its own. A row that
does not parse is reported with its errors. By default it prints verbatim;
with `brokenRows: "comment"` the printer comments the row and its subtree
out, so the rest of the document still parses and evaluates.

## 6. Slot affordances

`formSlots` takes a source and an offset or node id. It finds the innermost
form whose head has a descriptor and returns the descriptor's identifiers
and slots. For each slot it reports the occurrences present (spans and ids),
whether it is required, repeatable, or empty, and an insertion point with
template text such as `(:trigger )`. An editor can then render placeholders
such as `+ trigger` and fill one with an `insert` edit. Descriptors come
from the same sources as the symbol index.

## 7. Analysis workspace

`AnalysisWorkspace` in `@forma-language/forma/analysis` holds ordered preludes and
open documents and answers every service above, plus hover, completion,
rename, document symbols, search, semantic tokens, and formatting, as
memoized queries. It is the language server's whole implementation.

The language server appends diagnostic help as `help: ` on a new line so
editors display it with the message. LSP's `relatedInformation` describes
locations rather than standalone advice. Diagnostic `data` retains the
engine's `details` and `fix` edits. `textDocument/codeAction` exposes these
edits as `quickfix` actions, applying all edits for one diagnostic together
against the requested document's unchanged source. The only available fix
is marked preferred. Unknown-form diagnostics are currently filtered out by
the analysis workspace, so their misspelled-head fixes do not yet reach LSP
clients.

Document formatting is enabled by default without an environment opt-in.
The server returns one full-document replacement, or no edits if the source
is already formatted or does not parse.

- **Search.** `search` ranks forms and global definitions by how many query
  words match their names and documentation, name matches first. A form's
  documentation is its docstring, slot docs, and `:ir` type name; a
  definition's is its docstring or the comment lines directly above it or
  above its `(: name type)` signature. Results can be limited to forms that
  produce an IR type or to entries whose type mentions a type name. The
  language server answers `workspace/symbol` with it, so an author or a model
  can find an existing form before writing a new one.

- **Inputs and revisions.** Setting a source's text bumps its revision only
  when the text changes. Each query result is keyed by the revisions it read,
  so repeated requests between edits are lookups.
- **Prelude scope.** Preludes are analyzed in load order, each in the scope
  of the ones before it. A document sees their macros, the inferred types of
  their definitions, and the forms their descriptors describe. An open
  prelude is analyzed in exactly the scope it contributes to later sources.
- **Effect checking.** The same HM checker infers ordinary definitions,
  Effect signatures, services and layers. Hover reads types projected from
  the checked program. A span with a source ID can only resolve in that file,
  even if another file has identical offsets. Definitions use the symbol
  index. Service-member navigation remains limited.
- **Recovery.** Top-level forms that do not parse are blanked (keeping every
  offset) so the rest of the document is still typed. A form that does not
  lower is reported and the others are lowered on their own, with the
  document's macros. Host editor analysis uses the same broken-form recovery.
- **Reuse.** Symbol indexing keeps each unchanged document's reading and the
  expansion of the unchanged documents before the first changed one, so an
  edit re-expands only the edited document and what follows it.

[RFC 0004](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0004-one-analysis-architecture.md) describes where this is
going: per-form memoization, spans on nodes, a schema-defined IR, and a typed
core tree.

## Deferred

- Evaluating top-level forms independently after a failure.
- Incremental reparsing with green-node reuse.
- Cross-file references in the language server beyond open documents and
  configured preludes.

## Focused follow-up fixes

Structural edits still use span-based plans. The commit step separates text
when the reader's lexer finds a token or line comment crossing a new boundary;
this prevents otherwise readable edits from fusing atoms or swallowing code.
Replacing a container retains only its root ID, retiring its old descendants.
Comments between a reader prefix and its operand remain comments.

An unchanged outline with its own base prints the original source and identity
exactly, including broken input. Canonical printing retains trailing whitespace
inside comments and uses their full spans for row anchors. Edited children keep
padding after their parent's opening delimiter.

Macro expansion copies template trees before tagging them with a call's trace.
Author arguments keep their origins; cached templates cannot acquire later
calls' locations. Symbol indexing follows the current `type` and `class`
forms and distinguishes runtime quasiquoted data from active unquotes.
Reconciliation rejects anchors naming retired or previously dropped generated IDs.

The broader tree matcher, explicit provenance model, shared scope walker,
VM global-cell changes, and macro-aware refactoring redesign are deferred.
These fixes preserve the host ABI and existing cross-document resolution rules.
The regressions and properties live in `language-service-regressions.test.ts`;
`FORMA_PROPERTY_SCALE` raises the local property counts.

## UI-free authoring helpers

The engine's internal authoring module (not a public subpath of
`@forma-language/forma`) preserves reusable language logic from the structural
workbench, which is now owned by Foldworks. It exports capability reachability
(`requirementsFor`), declaration replay preparation (`mergeReplSource` and
`replDefinitions`), outline/source coordinate mapping (`rowLayouts`, `nodeAt`,
`rowContaining`, `rangeInRow`), and descriptor-span masking (`descriptorForms`
and `blank`). These functions consume Forma syntax identities and plain source
facts; they import no UI library. Hosts still own sessions, permissions, and
presentation. See the [workbench boundary](./workbench.md).

## Data schema build step

Consumer preludes can generate data contracts without walking checker internals:

```ts
import { generateTypeSchemas } from "@forma-language/forma/mechanics";

const result = generateTypeSchemas([
  { sourceId: "names.lisp", source: '(type Name (String :min-length 1))' },
  { sourceId: "tree.lisp", source: '(type Tree {:name Name :children (List Tree)})' },
]);
if (result.ok) {
  // result.files contains schema.ts, types.ts, and schema.json.
} else {
  // result.diagnostics carry the original source IDs and offsets.
}
```

Pass `{ codecAliases: true }` as the second argument to this
`@forma-language/forma/mechanics` generator to import one name as both
an Effect codec and a TypeScript type.

```ts
import { Schema } from "effect"
import { Tree } from "./schema.js"
const tree: Tree = Schema.decodeUnknownSync(Tree)({ name: "root", children: [] })
```

The value `Tree` is the existing `TreeSchema` codec. Aliases use generated
TypeScript names, including escapes such as `Date_`. They apply to host
bindings and recursive schemas too. The separate `types.ts` and
`schema.json` outputs stay unchanged. If an alias would shadow another
codec export, generation reports `schema/duplicate-name`.

To reuse a host codec, bind a declared type by its original Forma name. The
module path is relative to the generated files. For example, with a host
schema named `DisplayName` and an opaque data field:

```ts
const result = generateTypeSchemas([
  { sourceId: "data.lisp", source: "(type Name String) (type Data Json) (type Item {:name Name :data Data})" },
], { bindings: {
  Name: { from: "./host.js", export: "DisplayName" },
  Data: { effect: "Unknown" },
} });
```

Each binding replaces the **whole declaration** in `schema.ts` and `types.ts`,
including any refinements on that declaration. The host owns its checks.
Built-in choices are `Unknown`, `Number`, `String` and `Boolean`. Generation
rejects undeclared names and malformed bindings. Compile the output to check
module resolution and use host codecs with matching input and output types
inside recursive data. `schema.json` always describes the authored Forma types.
It cannot reflect imported codecs or guarantee parity with an override.

The Node CLI writes those three deterministic files:

```sh
forma schema names.lisp tree.lisp --out generated
forma schema names.lisp tree.lisp --out generated --check
```

`--check` exits with status 1 for missing or stale output and never writes files.
The caller supplies an explicit source bundle; this command does not resolve
module imports, choose exports, or generate a Markdown reference. Other forms
in those sources are ignored. Source order breaks ties after dependency ordering.

This build step emits JSON **data** contracts: `Unit` is `null`, `Float` is
finite, `Int` is a safe integer, and optional record fields are omitted rather
than encoded as `None`. The existing Effect-program APIs keep their `Unit` as
`void`. Lists with `:min-length 1` produce nonempty codecs and tuple types
by default. Pass `{ nonEmptyLists: "array" }` as the second argument to
`generateTypeSchemas` to expose readonly arrays while enforcing the same
length and uniqueness checks at decode time.

Open string maps allow missing keys and require a value at each present key.
Maps over finite literal unions allow a subset of the keys. Host overrides
for key types must preserve this distinction. Use
`Schema.decodeUnknownSync(codec, { onExcessProperty: "error" })` to reject
keys outside the declared pattern or set. Effect can otherwise ignore them.

Patterns, ranges, length bounds, literal/general unions, tuples, recursive
records, tagged unions, named references, brands, and string-keyed maps share
the mechanics schema representation. `types.ts` has no runtime imports;
brands and `Json` use type-only Effect references when needed.

JSON Schema targets draft 2020-12, with named contracts under `$defs`.
Generic/computed types, non-string map keys, `Optional` outside record fields,
unsupported refinements, and types without a JSON data encoding fail with
diagnostics instead of producing `Unknown`. This is a build step for supplied
type declarations, not RFC 0011's still-proposed host export/reflection service.

## Argument-dependent form typing

An ordinary `form` can opt into the existing descriptor typing protocol with
`:infer-fn function-name`. The named function receives a descriptor hook input;
`meta/positional-arg` exposes authored arguments and `meta/infer-expr-type`
infers one in the **active** lexical environment and substitution context.
Return its type metadata directly, or compose the documented meta type values.
Do not stringify and reparse types: forwarding the metadata preserves nominal
identity and shared inference variables.

```lisp
(type TableIR {:kind "Table"})
(define infer-table [input]
  (meta/infer-expr-type input (meta/positional-arg input 0)))
(form (table rows) :types {:rows Syntax} :ir TableIR
  :infer-fn infer-table {:kind "Table"})

(type Status (Brand Keyword))
(define lookup [status]
  (get (get (table {:main {:status status}}) :main) :status))
(lookup (Status :active)) ; Brand<Status, Keyword>, not Keyword
```

Load the form and helper as a normal prelude and use `descriptorFormProvider`
from `@forma-language/forma/type`; source-local forms use the same protocol. No runtime
replacement of `inferExpression` or `childScope` is necessary. The hook owns
typing the expressions it uses; an unvisited `Syntax` hole remains opaque.
The example demonstrates a typing contract, not a runtime table implementation:
runtime lowering and the emitted IR remain the consumer's responsibility.

`:infer-fn` takes a named ordinary one-argument function (or an existing infer
hook), not a lambda. It is mutually exclusive with `:type`, so there is no
implicit precedence between syntax-driven result computation and active-context
inference. Existing `:type` hooks and legacy descriptors keep their behavior.
This is not RFC 0008's proposed checked result-template language.

## Headless workspace capability audit

Baseline at #277. Public APIs are shipped in a pre-alpha package.

| Status | Surface |
| --- | --- |
| Public | Language preludes, bundled modules, shared batch emission, structured diagnostics, detached IR checks, descriptors, example-derived builder parity cases and verification backends |
| Internal | The language server coordinates virtual Markdown, module loading and editor requests |
| Partial | AnalysisWorkspace indexes documents and lexical symbols. Markdown store projections track modules. Semantic sessions compare executions on supplied cases. None provides a shared declaration revision. |
| Missing at baseline | In-memory revision checks with fence provenance, typed resource navigation and cross-revision payload comparison |
| Host-owned | File discovery, vocabulary, deployment, permissions and interpretation of business impact |

### Check an in-memory revision

```ts
import { createWorkspace } from "@forma-language/forma/analysis"

const workspace = await createWorkspace(language, { sources })
const before = await workspace.check()
workspace.update({ path: "notes.md", source: editedMarkdown })
const after = await workspace.check()
workspace.remove("notes.md")
```

Pass a live createLanguage instance with the desired preludes, modules and file resolver.
The caller closes it. An optional async resolve(path) supplies omitted text for listed
paths at creation. Updates keep the previous format unless overridden. Each check
captures all files in path order, using shared-scope emission. Use emitMany directly
for full artifacts. The checked snapshot includes the resolved file manifest in
`assets`. A failed check can have no declarations.

Frozen snapshots separate payloads from provenance (path, span, expansion origin,
payload source map and enclosing fence when available). Offsets are zero-based UTF-16
with exclusive ends. Lines and columns start at one. Revision hashes cover input
documents including prose, not language settings. Named identities encode the pair
of result type and name within the shared scope. Anonymous declarations have no
inferred identity. See the runnable three-document fixture in examples/workspace
and run `node --test packages/forma/test/workspace.test.mjs` after building the package.

### Navigate shared resource names

Import symbolAt, definitionAt, referencesAt, completionsAt and renameAt from
`@forma-language/forma/analysis`. Pass a checked snapshot, path and UTF-16
offset **inside** an identifier. definitionAt returns the defining symbol with
its form documentation for hover. Filter snapshot.symbols by path or role for
outlines. completionsAt filters declarations by the reference kind even when
the current name is unresolved. Compiler diagnostics retain fixes, related spans
and details. Duplicate declarations point back to the first occurrence.

```ts
const edits = renameAt(before, "reviews.md", offset, "manual")
```

Apply edits to the same revision in descending offset order per file and recheck.
Coverage is limited to symbol-valued Declares and Refers holes of recognized
prelude calls and recognized children. No inference through arbitrary expressions,
macros, string keys, incomplete argument lists or custom hooks. Modules are
excluded from the resource index and disable rename. Use the existing lexical
language services for local and module bindings. This API does not change LSP routing.

Use descriptionMarkdown(language.describe()) for the same vocabulary help as the CLI.
Each typed symbol also includes its defining form syntax for hover.

### Offline reference and fixture checks

```ts
import { authoringReference, checkAuthoringExample } from "@forma-language/forma/analysis"
const reference = authoringReference(language)
for (const form of reference.forms) {
  for (const example of form.fixtures) {
    const { passed, snapshot } = await checkAuthoringExample(language, example)
    if (!passed) throw new Error(JSON.stringify(snapshot.diagnostics))
  }
}
```

Serialize the result as JSON, use markdown for offline help or context for compact
signatures. Forms include syntax, hole types, child forms, hooks and examples
where exposed by the descriptor. The catalog combines built-in and bundle entries.
No inferred defaults, deprecation status or verification guarantees. Treat prelude
Markdown as author content when rendering. Pass explicit sources for multi-file
setup. A negative fixture requires exactly one error matching expectedCode.
This checks emission. Use generateBuilderParityCases and assertBuilderParity
separately for generated TypeScript parity.

### Inspect checked forms

Pass `includeSyntax: true` to `createWorkspace` to keep the elaborator's
expression and named holes. For example, `declaration.syntax?.holes.when`
contains one node per clause of a repeated `:when` section. Each node has an
`expression`, a `span` and its own `holes`. An omitted option has no entry.
The expression reflects expansion. Use `provenance` for the authored location.
Syntax is optional because some emitters supply only payloads. By default
workspaces omit the trees to keep snapshots small.

### Lower selected forms

For a workspace created with `includeSyntax: true`, describe the holes your
consumer needs. The result keeps workspace order and narrows by form name.

```ts
import { projectForms } from "@forma-language/forma/analysis"
const forms = projectForms(await workspace.check(), {
  rule: { head: "one", when: "many", effective: "optional" },
  role: { name: "one" },
})
for (const form of forms) {
  if (form.formName === "rule") {
    console.log(form.holes.head.expression, form.holes.when.map(node => node.span))
  }
}
```

Unlisted forms are skipped. Each selected node retains its span, expression
and nested holes. Use `projectHoles(node, shape)` for a child. A missing
optional hole yields `undefined`, and a missing repeated hole yields an empty
array. Scalar projections reject multiple values. A required hole must be
present. The schema describes cardinality only. Check expression tags when
lowering values. Failed checks and missing syntax raise errors.

### Order relational rules

After lowering, collect edges from each output to the inputs it reads.
Include isolated relations in the first argument. Edge endpoints are added
automatically.

```ts
import { stratifyDependencies } from "@forma-language/forma/analysis"
const plan = stratifyDependencies(["active"], [
  { from: "ready", to: "active", kind: "positive", rule: "start" },
  { from: "ready", to: "blocked", kind: "negative", rule: "start" },
  { from: "count", to: "ready", kind: "aggregate", rule: "total" },
])
if (plan.ok) console.log(plan.strata.get("count")) // 2
else for (const { edge, members } of plan.conflicts) console.log(edge.rule, members)
```

Positive dependencies may share a stratum. Negation and aggregation require
the input to finish in a lower stratum. On success, components are ordered by
minimal stratum with dependencies first. A recursive component contains a
positive cycle, including a self-reference. On failure, each conflict retains
the original edge, including any source span you attached, and the sorted
members of its strongly connected component. The caller decides which edges
to collect and how to evaluate recursive rules.

### Check rule bindings

Call `checkRuleBindings(["x"], [{ variable: "y", inputs: ["x"] }], [{ variable: "y" }])`
from the analysis entry point. Positive variables and constant definitions seed
the check. Computed outputs bind once all inputs bind, regardless of clause order.
A cycle without a seed stays unresolved. Inspect both `unresolved` definitions
and `unbound` uses, which retain the supplied records for diagnostics. Run this
per scope and omit existential variables local to a negative clause.

### Trace relational aliases

Use `traceRelationFlow` from the analysis entry point within one rule scope.
Supply pairs of variable and label, directed aliases, destinations and an
allowance predicate. For example, a host can label each sealed column with
its origin and reject every flow into an exported field.

```ts
const result = traceRelationFlow(
  [["x", "contact.phone"]], [{ from: "x", to: "y" }],
  [{ variable: "y", field: "report" }], () => false,
)
```

Each destination is checked against every reachable label, even through
cycles. Label equality follows JavaScript Set semantics. The result includes
the labels by variable and the rejected label and destination pairs. The host
must supply all explicit flows. This helper does not infer implicit control
flow or authorize disclosure.

### Find a distinguishing input

For policies evaluated by your own interpreter, supply two pure synchronous
evaluators over the same finite input domains. For example, compare two limits.

```ts
import { findInputDifference } from "@forma-language/forma/analysis"
const result = findInputDifference({ hours: [30, 35, 40] }, {
  limit: 3, before: x => x.hours >= 40, after: x => x.hours >= 35, equal: Object.is,
})
if (result.status === "different") console.log(result.input) // { hours: 35 }
```

Field names are sorted and the last varies fastest. Candidate arrays keep
their order. An empty array yields zero cases and an empty record yields one.
The search stops at the first difference. `limit` means cases remain, while
`exhausted` covers only the supplied domains. Evaluator errors propagate.
Use synthetic data because a witness includes inputs and both results.

### Compare forms with raw syntax

Some forms interpret `?x` as a variable and `"?x"` as a literal. Both can
produce the same JSON payload. Keep syntax in the workspace and opt into
the same projection on each side of a comparison.

```ts
import { payloadWithSyntax, semanticSnapshot } from "@forma-language/forma/analysis"
const revision = semanticSnapshot(await workspace.check(), {
  languageRevision: "rules/syntax-v1",
  canonicalize: payloadWithSyntax,
})
```

`payloadWithSyntax` combines the original payload with a `forma.syntax/v1`
tree of tagged expressions. It preserves numeric kinds, collection kinds,
order and duplicates. It omits reader locations and comments. Payload fields
still participate even when the syntax stays the same. Missing syntax raises
an error. Use a distinct language revision when changing projections. This
compares structure and makes no claim about equivalent behavior.

### Review anonymous clauses together

For a language with several anonymous clauses defining one output, assign
that output a group key in `semanticSnapshot`. For example, given a payload
with a string field called `output`, use the following option.

```ts
groupAnonymous: d => {
  const output = (d.payload as { output?: string }).output
  if (!output) throw new Error("Missing output")
  return "clauses/" + output
}
```

Grouping applies only when the identity callback or default identity returns
`undefined`. A group key must be nonempty and distinct from every named
identity. Each group's digest includes every member's projected payload and
contract in workspace order, including duplicates. Order across groups is
ignored. Use this only when groups are independent of that order. Supply
`references` for anonymous members to include the union of their dependencies.
Use the same group keys as reference targets. Two divergent edits to the same
group conflict in `compareThreeWay`, even when they edit different clauses.
Ordinary `compareSnapshots` still counts anonymous declarations individually.

### Compare payloads

```ts
import { compareSnapshots, workspaceDependencies } from "@forma-language/forma/analysis"
const diff = compareSnapshots(before, after)
const graph = workspaceDependencies(after)
for (const key of diff.modified) console.log(key, graph.dependentsOf(key, true))
```

Check comparable before interpreting results. Failed revisions report diagnostics
and no classifications. Anonymous counts unmatched declarations across both
inputs. Ambiguous keys are excluded. Custom identity and canonicalize callbacks
can supply domain keys and JSON payloads. Default comparison uses canonical
artifact JSON, preserving array order and ignoring prose, location and object key
order. Key changes are removals and additions. Contract or runtime changes alone
are outside payload comparison. Affected lists other known transitive dependents
in either graph, with the same limits as resource navigation. It cannot predict
behavior. Use dependenciesOf or dependentsOf without true for direct edges.

### Compare three workspace revisions

<a href="/playground/revisions" target="_self">Try the interactive expense policy</a> to compare a
prose edit, a change to a shared limit and two competing edits.

Use `semanticSnapshot` to save a compact baseline for later comparison. The
host supplies a stable identifier for its compiler, preludes, resolver settings
and projection rules. Use the same profile and workspace scope for all three
checks. Recheck the original documents together when upgrading the profile.

```ts
import { compareThreeWay, resourceRules, semanticSnapshot } from "@forma-language/forma/analysis"

const options = {
  languageRevision: "handbook/v1",
  ...resourceRules({
    Doc: { key: ["key"] },
    Sign: { key: ["key"], references: [{ path: ["doc"], target: "Doc" }] },
  }),
}
const base = semanticSnapshot(await workspace.check(), options)
const saved = JSON.stringify(base)
// After editing the local documents and checking an independent copy
const desired = semanticSnapshot(await workspace.check(), options)
const current = semanticSnapshot(await otherWorkspace.check(), options)
const changes = compareThreeWay({ base: JSON.parse(saved), desired, current })
```

The `forma.semantic/v1` JSON contains identities, dependencies and digests.
Keep the documents separately for editing and review. A failed check, duplicate
identity or unnamed declaration without a supplied identity prevents capture.

- `sourceRevision` covers the input documents, including prose.
- `semanticRevision` hashes the format, sorted declarations and resolved asset
  IDs and byte hashes with SHA-256 over canonical artifact JSON. Each declaration
  digest covers its projected payload and payload contract ID. Prose and spans
  stay out of this digest. Moving a file can still change relative asset resolution.
- `languageRevision` identifies the host profile independently. Comparison rejects
  different profiles and mismatched content digests. Authenticate stored snapshots
  separately when crossing a trust boundary.

Rules are indexed by declaration result type. A key path selects one non-empty
string. Reference paths may select multiple strings with an array step such as
`["links", "*", "id"]`. Absent paths contribute no references. Rules supplement
the typed symbol graph and can retain references to external keys. Use the
`identity`, `references` and `canonicalize` callbacks directly for custom projections.

| Change relative to base | Classification |
| --- | --- |
| Neither side changed | `unchanged` |
| Only desired changed | `added`, `modified` or `removed` |
| Only current changed | `externallyModified` |
| Both reached the same value, including deletion | `converged` |
| Both changed differently | `conflicts` |

The same categories appear under `assets` by file ID. Retain the resolved
`FileRef` digest in the payload to attribute a binary change to a declaration.
`affected` lists other transitive dependents across the three graphs.
The comparison reports differences only. Hosts decide whether to merge,
delete, verify or apply them.

For a known rename, pass `moves: [{ from, to }]` using the original and new
identities. Each pair must connect a distinct removed and added key. A move
may include payload edits. If the original is untouched and the destination is
free, the pair appears in `moved`. A completed move reports the destination in
`converged`. Other concurrent changes report the destination in `conflicts`
and suppress both standalone operations. Without a hint no rename is inferred.

For field review call `payloadChanges(beforeDeclaration, afterDeclaration)`
from the same analysis entry point on the original checked declarations.
It compares raw payloads by JSON pointer, matching array elements by index.
Each present side includes its value, nearest source-map pointer, span and
available Markdown fence and macro origin. Check `source.mappedPointer`
against the changed pointer before highlighting a precise edit. An ancestor
or declaration span may be the best location available.

### Compare Boolean requirements

```ts
import { proveBoolean, distinguishBoolean } from "@forma-language/forma/verification"
const model = { variables: ["signed", "reviewed"] }
const invariant = await proveBoolean(model, "(or signed (not signed))")
const change = await distinguishBoolean(model, "signed", "(or signed reviewed)")
if (change.gained.status === "counterexample") console.log(change.gained.witness)
```

The model is the full nonempty list of Boolean variables with an optional
when expression. Use simple ASCII letter-led names with digits or hyphens,
true, false, unary not and binary and/or. This covers implication, exclusion
and coverage by composition. For satisfiability check false under the requested
premise. A counterexample supplies an assignment. The finite solver defaults
to 65,536 assignments per obligation. Exhaustion, unsupported input, unknown
and contradictory assumptions cannot establish equivalence. A successful
proof requires a concretely replayed premise witness and exhaustive search.
Lost checks before implies after. Gained checks the reverse. A null equivalent
means inconclusive. Inspect report for solver assumptions and replay evidence.
For richer symbolic sorts use verifyWithBackends and inspect bounds explicitly.

### Measure a workspace

After building the facade run `node packages/forma/test/workspace-benchmark.mjs`.
It creates 100 Markdown documents with 500 documents and 500 signoffs as
declarations, shared prelude helpers and cross-file references. It checks each
edited result against a new workspace. For the full review loop see
`examples/workspace/review.mjs` exercised by the workspace test.

Local medians of three separate Node 24.14.1 runs in milliseconds, before and
after caching extraction and typed resource indexing by immutable document.

| Operation | Full preparation | Cached preparation |
| --- | ---: | ---: |
| Prelude | 21.4 | 21.4 |
| Load | 0.30 | 0.25 |
| First check | 252.2 | 252.7 |
| One file rechecked in context | 199.3 | 197.4 |
| Prose edit rechecked | 195.2 | 191.1 |
| Find references | 0.21 | 0.19 |
| Completion | 0.10 | 0.09 |
| Rename proposal | 0.28 | 0.29 |
| Impact comparison | 2.8 | 4.6 |
| Delete and recheck | 159.2 | 148.8 |

Observed heap delta with four revisions alive was 74 versus 52 MiB. GC timing
was uncontrolled. These are observations, not guarantees. Rechecks still
perform full shared elaboration so dependent diagnostics stay current. The
small latency difference does not justify a second incremental compiler.
Discard stale async responses in the host. No compiler cancellation is implied.
