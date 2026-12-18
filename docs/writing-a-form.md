---
formaBlocks: continued
---

# Writing a form

Use `form` for new definitions. `define-form` is legacy, retained only for
existing preludes pending migration. The checked-in preludes already use `form`.
The repository check fences remaining historical occurrences with a reviewed
file-and-count allowlist.

Define the output type and the syntax together. A form's pattern supplies its
positional arguments, options, and children; `:types` describes the holes;
`:ir` checks the projected value and derives its artifact contract.

```lisp
(type GreetingIR
  {:kind "Greeting" :name Symbol :message String :doc (Optional String)})

(define greeting-message [message] (str "Hello, " message))

(form (greeting name message {:keys [doc]})
  "Declare a greeting."
  :types {:name (Declares Greeting) :message String :doc (Optional String)}
  :ir GreetingIR
  {:kind "Greeting" :name name :message (greeting-message message) :doc doc})

(greeting welcome "Ada" :doc "Shown on arrival")
```

In file modules, running this application binds `welcome` to the elaborated
declaration descriptor. Its `:data` field holds the projected `GreetingIR`.
The application evaluates to that descriptor; an application without a declared
name evaluates to its projected IR. Runtime evaluation reuses elaboration and
does not run `:check` or the projection again.

`welcome` is a declaration name, `"Ada"` is a string literal, and `:doc` is
optional. Unknown options are errors. The optional IR field disappears from
the wire object when the author leaves it absent.

Use `(Refers Greeting)` for a hole that must resolve to an existing greeting.
Use `Type` for a type expression, `Syntax` for syntax retained as data, and
`(Expr Bool)` for an ordinary expression checked as a predicate. `(Record Type)`
accepts a record of type expressions. A pattern ending in `child ...`, paired
with `(List child)` in `:types`, parses and projects each child before passing
its value to the parent. Here `child` is a form name or a lowercase category
alias, such as `(type child (Union TextIR ImageIR))`. A record IR type by itself
does not identify which child forms may appear. A child's diagnostics point at
the child, not at the parent application.

Hole and IR types may refine `String`, `Int`, `Float`, and `List` with metadata:
`(String :pattern "^[a-z]+$" :min-length 1 :max-length 40)`, `(Int :min 0 :max 10)`, `(Float :finite true)`,
or `(List String :max-length 3)`. A literal in a refined hole is checked where
the author wrote it, and the projected IR is checked against its declared
refinements. A hole typed with an enum alias such as
`(type Status (Union "active" "inactive"))` accepts only its members.

Authors may write the same refinements in a `Type` hole, such as
`(entity Person {:age (Int :min 0)})`, alongside the field metadata `:indexed`,
`:doc`, and `:default`. A refinement must apply to its base type after aliases
and brands are resolved: `(String :min 1)` reports `:min applies to Int and Float.`
at `:min`. The hook receives the type syntax with its refinements.

## File holes

A `File` hole takes a path to a PDF or image, written relative to the file that
contains the form application, as with `import`:

```lisp fragment
(type AssetIR {:kind "Asset" :name Symbol :file FileRef})
(form (asset name path)
  :types {:name (Declares Asset) :path (File :media-types ["application/pdf"])}
  :ir AssetIR
  {:kind "Asset" :name name :file path})
```

The hole's value is a `FileRef` record: `:path` as written, and, when the host
supplies a file resolver, the file's `:id`, `:sha256`, `:size`, and
`:media-type` detected from its bytes. Without `:media-types` a hole accepts PDF,
PNG, JPEG, GIF, WebP, and SVG. With a resolver, the checker reports
`file/not-found`, `file/outside-project`, and `file/media-type` at the path; the
CLI uses one for every file command, and `createLanguage` takes `fileResolver`.
`(declaration-hole name :path)` returns the `FileRef`, so another form can
require that a referenced asset is a PDF. `forma assets main.lisp --out dist`
copies every resolved file into `dist` with an `assets.json` manifest. See
[RFC 0035](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0035-file-assets.md).

## Checking and scope

Add `:check` when the syntax needs rules beyond its hole types. The function
receives a record of the holes and returns a list of diagnostic records.

Record parameter patterns, including `{:keys [...]}`, require every named key.
A shared check can destructure holes declared by each form that uses it;
an omitted optional hole is still a key whose value is `nil`. Destructuring a
hole the form never declares fails with a diagnostic naming the check, form,
and missing holes, such as `:check shared/check of form a: no hole named extra`.
To share a check across forms with different holes, accept the whole record
and use `(get holes :extra)`, which returns `nil` when the key is absent.

An `(Optional T)` hole in a form hook is
`nil` when omitted and the bare value when supplied. Test it in the hook with
`(= (get holes :doc) nil)`; matching it against `Some`/`None` fails at run time,
and a typed helper that compares a parameter with `nil` infers that parameter
as `Unit`. A check may call helpers defined in the form's module and helpers
that module imports. If a hook fails while running, the module reports
`elaborate/hook-failed` at the form application, and every failing application
is reported in one run. See [Authoring your own program](./authoring.md) for
the file commands that elaborate forms and list their IR.

```lisp fragment
(form (greeting name message {:keys [doc]})
  :types {:name (Declares Greeting) :message String :doc (Optional String)}
  :ir GreetingIR
  :check (fn [{:keys [message]}]
    (if (= message "")
      [{:severity :error :code "greeting/empty"
        :message "Provide a greeting message." :slot :message}]
      []))
  {:kind "Greeting" :name name :message message :doc doc})
```

The optional `:slot` attaches the diagnostic to that authored hole. `:at` can
name a value read from a `Syntax` hole, such as one entry of a record, to point
at that value's source. It can also be a constructed path: the first step names
a hole, an integer selects an item, a keyword selects the value after that
option, any name selects a record key, and a quoted symbol selects the child
form named by its first argument. `[:child (quote second) :limit]` points at the
`:limit` value of `(item second :limit 2)`. A path stops at the deepest resolved node. A value read
from a `Syntax` hole keeps its source even when it is a list or vector; use a
new list or vector to construct a path. Without a resolved `:at`, `:slot` is used,
then the application span. Child forms keep their own diagnostic codes and spans.

Diagnostic records can also include `:details` (a record of structured values),
`:help` (author advice), and `:fix` (a list of source replacements):

```lisp
{:code "greeting/empty" :severity :error :message "Provide a greeting message."
 :details {:hole "message" :actual ""} :help "Write a non-empty greeting."
 :at [:message]
 :fix [{:at [:message] :new-text "\"Hello\""}]}
```

Each edit requires a `:new-text` string and an `:at` that resolves to authored
syntax; it never falls back to the whole application. Consumers receive
`{span, newText}` edits and must apply them atomically against the unchanged
source version. Forma does not apply them automatically. Register consumer
codes in a project-local `DiagnosticCatalog` from `@forma-language/forma/diagnostic`
to share explanations with engine codes. Code identifiers and documented
detail fields are API; message wording is not. See the
[consumer upgrade note](./consumer-upgrade-1317204.md) for typed TypeScript use.

Checks and projections can reflect on other declarations:
`(declaration-fields name)` returns a declaration's record fields,
`(declaration-hole name :hole)` its authored hole,
`(declarations-of 'form)` the names declared by a form, and
`(type-definition 'Name)` an author type alias. An optional positional
`(Optional String)` hole, such as a docstring, consumes only a string literal and
may be omitted before other positional arguments.

Severity is `:error`, `:warning`, or `:info`;
warnings and informational diagnostics remain attached to successful artifacts.

An expression hole can introduce local bindings with `:scope`. Type, row, and
effect variables in these signatures are quantified: each use instantiates
them freshly, independently of other bindings using the same variable names.
Each entry maps a hole name to a function returning a record of names and quoted types:

```lisp fragment
:types {:where (Expr Bool)}
:scope {:where (fn [holes] {:active (quote Bool)})}
```

Those bindings apply while checking `where`. The ontology query form uses this
to expose the fields of its selected entity. A scope may also bind functions.
Their type variables are generic, so `{:present? (quote (-> (Option a) Bool))}`
applies to bindings of different types in one expression. Enum aliases keep
their members: `(= status "actve")` against `Status` is an error. `:type` supplies a constant result
type, or a function computing a type from the holes, independently of the
artifact's IR type.

## Reflection in checks and projections

These builtins run in form hooks during elaboration; they are not general
runtime reflection APIs. Declaration names are registered before hooks run,
so reflection can see declarations written later in the program.

| Call | Result |
| --- | --- |
| `(declarations-of 'entry)` | List of symbols declared by the named form, in declaration order; `[]` if none match. This selects the form name, not the declaration's result type. |
| `(declaration-hole 'first :doc)` | The authored hole as data, or `nil` when absent. This includes optional positional docstrings. |
| `(type-definition 'Profile)` | The author's type definition as data, falling back to the prelude's definition, or `nil` for an unknown name. Metadata such as `:doc` is stripped recursively; referenced aliases remain symbols. |
| `(type-definition 'Allowances :refinements)` | The same definition, keeping the value refinements `:pattern`, `:min-length`, `:max-length`, `:min`, `:max`, and `:finite`, so `(type Allowances (Int :min 0 :doc "Count"))` returns `(Int :min 0)`. Other metadata is still stripped. |

For example, given `(type Status (Union :draft :sent))`,
`(type-definition 'Status)` returns `(Union :draft :sent)` as data. A record
alias such as `(type Profile {:name String :state Status})` returns the map
`{:name 'String :state 'Status}`. These are type syntax values, not runtime
schema objects. A form can return them in a `Json` IR field to let its host
inspect the definition; the union above projects to `["Union", ":draft", ":sent"]`.

## Type metadata and `(meta ...)`

In `Type` holes, authors attach built-in refinements and field metadata directly
to a type expression as trailing `:key value` pairs (such as `:indexed`, `:doc`,
`:default`, `:pattern`, `:min`, `:max`, `:min-length`, `:max-length`, `:finite`).
When a domain prelude accepts richer custom annotations (such as `:sensitivity`
or `:format`) in a `Syntax` hole or custom record schema, the idiomatic pattern
is `(meta T {:indexed true :sensitivity :pii :format "email" :pattern "^[^@]+@[^@]+$"})`:
keep the underlying type `T` intact and carry domain metadata in a single map.

Inside `:check` and projection hooks, use the type-metadata builtins to read
trailing type metadata without hand-parsing list positions:

```lisp fragment
; Built-in trailing metadata on a Type hole:
;   (String :indexed true :pattern "^[a-z]+$" :doc "Short handle")
(let [base    (type/base t)              ; => 'String
      indexed (meta t :indexed false)    ; => true (unwraps outer Optional)
      pattern (meta t :pattern nil)      ; => "^[a-z]+$"
      all     (type/metadata t)]         ; => {:indexed true :pattern "^[a-z]+$" :doc "Short handle"}
  ...)

; Domain `(meta T {...})` pattern in a Syntax hole:
;   (meta String {:indexed true :sensitivity :pii :format "email" :pattern "^[^@]+@[^@]+$"})
(define unwrap-meta [t]
  (if (and (list? t) (= (str (first t)) "meta"))
    {:type (nth t 1) :meta (nth t 2)}
    {:type t :meta {}}))
```

`(meta t :key default)` automatically unwraps an outer `(Optional ...)` wrapper,
returning `default` when the key is absent. `(type/base t)` strips trailing
metadata from `t`, and `(type/metadata t)` returns all trailing metadata pairs
as a map.

## Prelude hook builtins

Form `:check`, `:scope`, `:type`, and projection hooks run with the core
standard builtins below (in addition to any helpers defined in the prelude and
the reflection builtins in the table above). Avoid naming form slots after core
builtins (such as `filter`, `map`, `count`, or `get`): an omitted optional slot
binds `nil` in hook scope and shadows the builtin. `checkPrelude` reports a
`prelude/shadowed-builtin` warning when a form pattern shadows a core builtin.

| Category | Builtins |
| --- | --- |
| Collections | `list`, `map`, `filter`, `reduce`, `flat-map`, `first`, `rest`, `reverse`, `count`, `nth`, `conj`, `concat`, `sort-by`, `group-by`, `some`, `every?`, `empty?`, `distinct`, `into` |
| Maps & records | `get`, `get-in`, `path`, `assoc`, `dissoc`, `keys`, `vals`, `merge`, `select-keys`, `contains?`, `id`, `meta/entries` |
| Strings & symbols | `str`, `format`, `upper`, `lower`, `trim`, `split`, `starts-with?`, `ends-with?`, `sym`, `keyword`, `keyword/name` |
| Type metadata | `meta`, `type/base`, `type/metadata` |
| Type predicates | `nil?`, `string?`, `number?`, `boolean?`, `list?`, `map?`, `fn?`, `keyword?`, `symbol?` |
| Arithmetic & comparison | `+`, `-`, `*`, `/`, `mod`, `quot`, `abs`, `min`, `max`, `sqrt`, `round`, `ceil`, `floor`, `=`, `!=`, `<`, `>`, `<=`, `>=` |
| Control | `apply`, `pipe`, `fail` |
| Reflection (hooks) | `declarations-of`, `declaration-hole`, `declaration-fields`, `type-definition`, `type/kind`, `row-of` |

## Projection and generated consumers

Projection bodies are ordinary pure Forma expressions. They can call helpers,
use local bindings, and branch. Elaboration checks the declared contract;
a body that returns the wrong shape produces a diagnostic at elaboration.
Built-in (native) projection is an optimization of this behavior.

Hosts that recheck documents can reuse their bootstrapped prelude. Unchanged
form descriptors reuse expanded hook programs, while evaluation still uses the
current holes and semantic environment. The kernel macro prelude is shared
across hooks, including hooks with different host builtins.

Protocols and schemas derive from `type` declarations. Completion, option
availability, declaration bindings, and form layout derive from the form
pattern and hole types. Add another form by writing another definition;
registration tables and separate payload contracts are unnecessary.

Forms can also define `:emit (fn [ir] ...)`, returning a quasiquoted target
TypeScript expression over projected IR, and `:print (fn [ir] ...)`, returning
a quasiquoted Forma S-expression to reverse-print projected IR back to canonical
Lisp. All descriptor codegen and printing primitives are exported from the
browser-safe `@forma-language/forma/descriptor-codegen` entry point. See
[Prelude-defined HTTP APIs](./effect/http-api.md) for the shared emitter and
builder example.

### Reverse-printing IR with `:print` and `emitFormLisp`

`emitFormLisp(descriptor, irJson, descriptors, options)` (and `printFormSExpr`
for the unformatted S-expression) is symmetric to `emitFormTypeScript`: it maps
elaborated IR JSON back to formatted Forma Lisp using a three-tier resolution
order:

1. Custom JavaScript printer overrides in `options.printers` (keyed by IR `kind`,
   `descriptor.name`, or hole type name).
2. An authored `:print (fn [ir] ...)` hook on the form descriptor.
3. Automatic projection inversion for simple declarative forms whose projection
   is a direct record mapping of positional arguments, keyword options, and
   children—no `:print` hook is required for those forms.

```lisp fragment
(form (greeting name message {:keys [doc]})
  :types {:name (Declares Greeting) :message String :doc (Optional String)}
  :ir GreetingIR
  :print (fn [ir]
    (if (nil? (get ir :doc))
      `(greeting ~(sym (get ir :name)) ~(get ir :message))
      `(greeting ~(sym (get ir :name)) ~(get ir :message) :doc ~(get ir :doc))))
  {:kind "Greeting" :name name :message message :doc doc})
```

For an edit that must preserve the complete payload, use the checked
printer from `@forma-language/forma/descriptor-codegen` with a bootstrapped
prelude. Supply earlier declarations when the printed form refers to them.

```ts
const source = emitCheckedFormLisp(prelude, "route", payload, {
  setup: [{ sourceId: "defs.lisp", source: "(target app.main)" }],
})
```

It requires one application of the requested form, checks elaboration and
compares the resulting JSON payload with the supplied value, including extra
and omitted properties. A mismatch throws. The automatic printer recognizes
unary `(str key)` on identifiers and strings, guarded optional identifiers
and simple one-argument `map` projections. Concatenation, lossy transformations
and context-dependent expressions typically require a printer override.
A successful round trip preserves the payload. Original comments, formatting,
source choices and surrounding Markdown are outside this comparison.

### Type schemas and IR form builders

- **`generateTypeSchemas(options)`**: compiles Forma `(type Name ...)`
  declarations directly into an Effect v4 `Schema` TypeScript module (supporting
  records, unions, generics, recursive types, refinements, and `include` /
  `typeOverrides`), complementing `generateEffectSchemaModule` for form
  descriptors.
- **`generateFormBuilders(options)`**: generates typed TypeScript builders from
  form descriptors. In default `mode: "emit"`, forms require `:emit` hooks and
  produce `{ reference?, ir, value }` builders; pass `allowCheckedForms: true`
  to include forms with `:check`, `:scope`, or computed `:type` hooks (annotating
  them with `@remarks` JSDoc). Pass `mode: "ir"` to generate typed IR record
  builders directly without `:emit` hooks, optionally mapping form names to
  generated schema types via `returnTypeOverrides`.

#### Preserving inputs in native TypeScript builders

IR builders construct data. Run the normal elaboration, validation and
verification steps separately. `analyzeFormBuilders` checks lowering support.
It cannot prove that a consumer supplied an equivalent representation or that
its own TypeScript declarations match the generated SDK.

For syntax traversed by a pure helper, use `Symbol.for(name)` for symbols,
plain strings for string literals and arrays for lists. For example,
`(= item.status "ready")` becomes:

```ts
const expression = [Symbol.for("="), Symbol.for("item.status"), "ready"]
```

This distinction lets `symbol?`, `string?` and `str` preserve quoted text
and identify references. A named `Symbol` parameter still accepts a string.
JavaScript symbols do not survive JSON serialization. Convert wire data at
the boundary or supply a lowering adapter for your own syntax representation.

Ordinary records work for most inputs. JavaScript moves array-index keys
ahead of other properties, so a plain object cannot tell us whether
`"10"` or `"2"` was written first. For ordered choices, use the helper
exported by the generated module that consumes the record:

```ts
import { formaOrderedRecord } from "./generated.js"

const choices = formaOrderedRecord([["10", "Ten"], ["2", "Two"]])
```

Pass the result directly. The module remembers order by object identity.
Copying the object, serializing it or passing it to another generated module
loses that metadata. When an operation needs key order, a multi-key plain
object containing an array-index key raises an explicit error. Generated
record literals and updates retain order during construction. Output is
ordinary data, with no metadata added to the serialized IR.

Test consumer assignments alongside compilation of the generated module:

```ts
import { Item, type ItemIR } from "./generated.js"

declare const args: Parameters<typeof Item.make>
const item: ItemIR = Item.make(...args) // compile-only fixture
```

If a prelude constrains the shape of syntax or depends on record order, narrow
the corresponding holes with `typeOverrides`. For example, a DSL that only
allows comparisons between a reference and literal text can require symbols
in the operator and reference positions. Modules that emit `formaOrderedRecord`
also export its opaque result type.

```ts
const typeOverrides = {
  "entry.expression": "readonly [symbol, symbol, string]",
  "entry.fields": "FormaOrderedRecord<string>",
}
```

Generic `Syntax` still accepts literal strings. These constraints apply only
to the chosen SDK. Keep the runtime order check for JavaScript callers and
objects that have lost their original identity.

### Export standalone Effect contracts

Use `generateTypeSchemas` from `@forma-language/forma/descriptor-codegen`
to select a type and its dependencies. Write the returned code to a separate
TypeScript module alongside the generated IR builders.

```ts
import { generateTypeSchemas } from "@forma-language/forma/descriptor-codegen"

const { code } = generateTypeSchemas({
  source: `
    (type Key (String :pattern "^[a-z]+$"))
    (type Team {:key Key :members (List Key :min-length 1)})
  `,
  include: ["Team"],
  exportTypes: true,
})
```

The default module imports Effect and contains `TeamSchema` and `Team`.
Patterns, minimum and maximum lengths, inclusive and exclusive numeric
bounds, finite numbers and list uniqueness become decoder checks. Custom
imports and type overrides can introduce dependencies. Use strict decoding
with `onExcessProperty: "error"` when extra fields should fail.

Keep tests for valid and invalid inputs when exporting a contract. Schema
decoding alone cannot establish source-level checks, cross-resource
relationships or runtime behavior. For the checked multi-file schema build
and JSON Schema output, see [language services](./language-services.md).

### Compare an SDK with source elaboration

In IR mode a declared record field typed as `Optional` is omitted when nil.
Generated parent builders accept that same omission in nested records.
For example, a child field `:label (Optional String)` becomes an optional
property in the parent's TypeScript input. You can pass the child builder's
result directly, without adding `label: undefined`. Regenerate both builders
together when upgrading the SDK generator.

A nil inside opaque JSON becomes `null`. The distinction survives nested
records, lists and tagged record unions. Prefer literal string tags for
variants with overlapping keys. Ambiguous record shapes can raise an error
during projection. Builders still require separate contract validation.

In Node tests, run the generated builder against the same example you
elaborate. Given a bootstrapped prelude and its generated SDK, use:

```ts
import { assertBuilderParity } from "@forma-language/forma/node"
import { Event } from "./generated.js"

assertBuilderParity(prelude, {
  formName: "event",
  source: '(event "x" :tags ["created"])',
  build: () => Event.make("x", { tags: ["created"] }),
})
```

The assertion checks successful elaboration, the form name and the entire
payload before serialization. For source containing setup declarations,
supply a zero-based `declarationIndex`. Include cases for omitted, empty
and false values. Each test establishes parity only for that input.

### Generate parity cases from declared examples

For a top-level form with literal inputs, the Node helper can derive the
builder calls from its `:examples`. For example, given a `device` form with
a mode of `(Union "auto" "manual")` and an optional `:is-enabled` boolean:

```ts
import { assertBuilderParity, generateBuilderParityCases } from "@forma-language/forma/node"
import { Device } from "./generated.js"

const cases = generateBuilderParityCases(prelude, {
  formName: "device",
  builder: Device,
  optionKeyStyle: "camelCase", // match the generated SDK
})
for (const example of cases) {
  test(`device ${example.exampleIndex} / ${example.variation}`, () => {
    assertBuilderParity(prelude, example)
  })
}
```

Each original example runs alongside deterministic variations that change
one input at a time. The helper tries string and keyword union alternatives,
omits present optional keyword arguments and tries booleans, an empty string
or zero for simple optional inputs. It preserves setup declarations.
The example must have exactly one top-level call to the selected form.

Use `samples: { label: ['"Example"'], limits: ['{:count 2}'] }` to supply
domain-specific Forma literals instead of the defaults for those holes.
An empty sample list disables replacement values for that hole. Invalid
examples or generated cases fail the test during elaboration. Review those
failures and choose valid samples for refined inputs.

This helper targets plain IR builders. Keep explicit `assertBuilderParity`
cases for nested child declarations, repeated children, expressions, custom
input adapters, and inputs that depend on syntax identity or record order.
The helper does not search combinations or establish exhaustive coverage.

### Declarative `:emit` imports

A prelude package can declare the TypeScript/Effect imports referenced by its
`:emit` hooks in the `"imports"` map of `package.json` (`"forma"."imports"`) or
`forma.json`. This lets pure-Lisp packages emit complete, runnable Effect 4
TypeScript without hardcoded linker import tables.

Each entry maps a valid TypeScript identifier to either a module specifier
string (emitted as a namespace import) or an object `{ "from": "<specifier>", "named": true }`
(emitted as a named import; omitting `"named"` or setting it to `false` emits a
namespace import):

```json
{
  "name": "@acme/queues",
  "version": "1.0.0",
  "forma": {
    "exports": { ".": "./src/prelude.lisp" },
    "prelude": "./src/prelude.lisp",
    "imports": {
      "Effect": { "from": "effect", "named": true },
      "Queue": "effect/Queue",
      "Schema": { "from": "effect", "named": true }
    }
  }
}
```

Pair that manifest with a `:emit` hook referencing those identifiers:

```lisp fragment
(form (queue-spec name item-type)
  :types {:name (Declares QueueSpec) :item-type Type}
  :ir {:kind "QueueSpec" :name Symbol :item-type Type}
  :emit (fn [ir]
    `(Effect.map (Queue.unbounded) (ts/arrow [q] q)))
  {:kind "QueueSpec" :name name :item-type item-type})
```

Passing the manifest's `imports` map to `emitFormTypeScript(descriptor, ir, descriptors, { imports })`
or `renderDeclarativeImports(emittedBody, imports)` produces pruned,
deduplicated TypeScript imports sorted deterministically by module specifier:

```ts
import { Effect } from "effect";
import * as Queue from "effect/Queue";

Effect.map(Queue.unbounded(), (q) => (q))
```

- **Automatic pruning**: `renderDeclarativeImports` lexically scans the emitted
  body and keeps only identifiers actually referenced as free identifiers.
  Occurrences inside comments, string literals, template text (outside
  `${...}` interpolations), and property accesses (after `.`) are ignored—so
  unused entries like `Schema` above are omitted.
- **Merging and deterministic ordering**: multiple named imports from the same
  module specifier merge into one sorted `import { A, B } from "...";`
  statement, and import lines are deduplicated and sorted by module specifier.
- **Effect module integration**: `generateMechanicsEffectTypeScriptModule` and
  `generateCheckedEffectTypeScriptModule` (in `@forma-language/forma/mechanics`)
  also accept `{ imports }` and merge referenced declarative imports with
  built-in `"effect"` imports without duplicates.

Actions use the same type syntax: `(: hire (-> Candidate (Action (Id Employee))))`.
Their effect bodies use `do!`, `create!`, `update!`, and the other ontology
operations. Generated Effect TypeScript exposes these operations through the
`OntologyRuntime` service, so a host supplies their persistence behavior.

## Documentation and examples

Put a docstring immediately after the form pattern. Use `:examples` for a vector
of programs, each represented by a vector of source forms:

```lisp fragment
(form (greeting name message {:keys [doc]})
  "Declare a greeting."
  :examples [[(greeting welcome "Ada")]]
  :types {:name (Declares Greeting) :message String :doc (Optional String)}
  :ir GreetingIR
  {:kind "Greeting" :name name :message message :doc doc})
```

Programs may include setup declarations before the example application. Source
strings are also accepted, such as `:examples ["(greeting welcome \"Ada\")"]`.
These examples are descriptor documentation: defining a form neither evaluates
them nor captures helpers referenced only by them. Consumers can read the
source strings through `FormDescriptor.examples` or the registry's `getExamples`.

The repository reference renders each example. `pnpm check` requires a docstring
and at least one example for every form in a domain prelude, then checks each
example against that prelude's bootstrap stack. Protocol preludes are exempt.
The Elm, email, and HTTP examples also pass their respective TypeScript linker;
this checks generation, while the existing conformance suites separately check
emitted TypeScript and runtime harnesses. Run `pnpm check:preludes` after building
the engine for just the prelude documentation check.

Consumer preludes can run the same kind of checks without repository scripts:

```sh
forma prelude check greeting.lisp --catalog diagnostics.json --out reference.md
```

Pass multiple source files in bootstrap order. Repeat `--dependency <source>`
for dependencies whose forms should load but not appear in the reference or
require documentation. `--catalog` is a JSON array of diagnostic entries with
`code`, `summary`, `explanation`, and `stability` (`stable`, `unstable`, or
`internal`); built-in codes are included automatically. The command checks
descriptor definitions and references, nonempty form docstrings, at least one
example per form, and elaborates each example in a fresh declaration environment.
It checks literal `:code` fields even in branches not exercised by examples,
plus diagnostics actually emitted by examples. Dynamically constructed codes
still need consumer tests. Errors exit with status 1 and do not write the output;
without `--out`, reference Markdown is returned in the JSON response.

The browser-safe SDK is available from the existing prelude entry point:

```ts
import { checkPrelude } from "@forma-language/forma/preludes";
import { DiagnosticCatalog } from "@forma-language/forma/diagnostic";

const catalog = new DiagnosticCatalog();
// catalog.register({ code, summary, explanation, stability });
const checked = checkPrelude([{ sourceId: "greeting.lisp", source }], { catalog });
if (checked.ok) console.log(checked.reference);
```

These are descriptor/example checks, not a proof that arbitrary prelude hooks
are sound or that a downstream code generator accepts their IR. Run the
consumer's own generator and runtime tests as well.

### Node prelude snapshots

The built CLI enables a private disk cache for `file` and `prelude` commands.
It stores validated descriptor data and closed, import-free macro-library scopes;
JavaScript hooks are recreated from the current build, never deserialized.
Mutable sessions, host builtin factories, deferred validation, and arbitrary
imported module state are not cached. Node embeddings can opt in with
`enablePreludeCache()` from `@forma-language/forma/node`; browser SDK calls do not touch
the filesystem.

The default location is `$XDG_CACHE_HOME/forma/preludes` (or
`~/.cache/forma/preludes`). Use `FORMA_CACHE_DIR` to choose another private
directory, `FORMA_NO_CACHE=1` to disable it, or delete the directory to clear it.
Snapshots are disposable, local build output—not an interchange format or an
input to accept from other users. Source text/identity, engine build content,
lockfile, Node/V8 version, and the native-elaboration setting invalidate entries.
Corrupt entries and unwritable directories fall back to ordinary bootstrapping.
An empty cache pays the normal bootstrap cost plus a write; subsequent fresh
processes can reuse it.

## Extension metadata

A form can carry constant metadata for editors, hosts, and other consumers. The
compiler treats namespace names and their contents as data:

```lisp fragment
(form (greeting name message {:keys [doc]})
  "Declare a greeting."
  :extensions {:catalog/display {:label "Greeting" :category :copy
                                 :fallback nil}}
  :types {:name (Declares Greeting) :message String :doc (Optional String)}
  :ir GreetingIR
  {:kind "Greeting" :name name :message message :doc doc})
```

`:extensions` requires a literal map with string or keyword keys. Values may be
strings, numbers, Booleans, `nil`, keywords, vectors, or nested literal maps.
Keywords become strings without their colon, and `nil` becomes null. Calls,
ordinary symbols, quoted expressions, and duplicate normalized keys are errors
at their source locations. The parser never evaluates this configuration.
Explicit namespaces override the same namespace derived from the IR type;
other derived namespaces are retained. Hole and IR validation still use their
typed contracts. Imported forms retain their metadata.

Load `compiler.lisp` to use the domain-neutral `named-map` macro in projections:

```lisp
(let [gap 8 visible false]
  (named-map gap visible))
; Produces {"gap" 8 "visible" false}.
```

Arguments must be distinct identifier symbols. The macro preserves spelling,
lexical binding, insertion order, and nil-valued entries; no arguments produces
an empty map. This is a prelude macro for projections and explicit macro
libraries, rather than an addition to the separate Effect mechanics dialect.
IR bodies still provide their literal kind fields explicitly. See
[RFC 0023](https://github.com/bjacobso/forma/blob/main/docs/rfcs/0023-form-extensions-and-named-maps.md)
for the design and compatibility policy.

### Inspect a form pattern

For a surface descriptor, call `formPatternSlots(descriptor.surface)` from
`@forma-language/forma/descriptor`. Each slot has a `hole` name, the original
`type` expression, an `optional` flag for Optional types and a `kind` of
`positional`, `option` or `repeated`. Repetition allows zero items independently
of optionality. Slots follow the written pattern, even if the author reorders
the `:types` map. This describes Forma authoring syntax. Native TypeScript
methods can group options or move a variant selector ahead of other arguments.

### Generate an Effect SDK

The experimental `generateEffectSdk` composes IR builders and the checked
mechanics schema generator for a source-backed prelude.

```ts
import { bootstrapFromSources } from "@forma-language/forma/descriptor"
import { generateEffectSdk } from "@forma-language/forma/descriptor-codegen"

const prelude = bootstrapFromSources("", `
  (type NoteIR {:kind "note" :key String :title String})
  (form (note key {:keys [title]})
    :types {:key (Declares Note) :title String}
    :ir NoteIR {:kind "note" :key (str key) :title title})`)
const { files } = generateEffectSdk({ prelude, forms: ["note"] })
```

Write the returned files together in a TypeScript ESM project with Effect.
Each namespace in index.ts exposes Input, IR, Schema, make, makeEffect,
decodeSync and decode. For example, import Note and call
`Note.makeEffect({ key: "guide", title: "Guide" })`. Inputs use camel-cased
hole names, including the variant selector and any repeated child array.
The generated builder projects the typed input. Both constructors decode
the projected IR, rejecting excess fields. Use decode for untrusted wire data.
Input is a TypeScript contract. It does not validate arbitrary author input
before coercions such as str.

Select forms with named IR contracts supported by both generators. Declare
literal discriminants in the IR type when a parent expects a specific child
variant. Wider schema types can lose literal precision. Generic type families,
external lowering imports and ambiguous constructors are outside this profile.
Keep adapter code self-contained. Checked forms require explicit allowCheckedForms.
Source hooks, reference resolution and behavioral verification still require
the normal compiler pipeline. Compile the resulting modules strictly and
run parity fixtures for your selected forms before adopting a generated SDK.

#### Functional entry point

Pass `facade: true` to also emit `facade.ts`. The default SDK keeps its
namespace API. The facade calls the same synchronous `make` and returns
the decoded IR. Use the SDK namespace for `makeEffect` or decoding.

The generator returns `{ files, facade }`. The second field contains
serializable `EffectFacadeEntry` values sorted by source form name, or an
empty array when disabled. Each entry gives the source `form`, `sdkExport`,
resolved `functionName`, result contract name `result` and declared
`hasCheck` and `hasScope` flags. These flags describe the source, without
claiming the generated constructor runs the hooks.

The ordered `slots` retain the original `hole`, `optional` and `adapted`
flags. A `positional` slot consumes one argument, adjacent `option` slots
share one options object at their authored position, and a `repeated`
slot consumes the remaining arguments. For a keyword such as `:package`,
`publicKey` is `package` on the facade and `inputKey` is `package_` in the
SDK. Tools can use this mapping without parsing generated TypeScript.

```ts
import { note, type NoteOptions, schemas } from "./generated/facade.js"

const options: NoteOptions = { title: "Guide" }
const guide: schemas.NoteIR = note("guide", options)
```

Positional arguments follow the authored pattern. Keywords become a
camelCase options object. If every keyword is optional it defaults to
`{}`. Pass `{}` before any variadic children in that case. A keyword like
`:package` remains `package` on the public object. A reserved function name
gets a trailing underscore unless overridden. Pass children as decoded IR.

For a host with a different input representation, provide a relative ESM
module exporting a unary function. This variant of the example accepts
`note("guide", { title: { text: "Guide" } })`.

```ts
// labels.ts beside the generated directory
export function label(value: { text: string }) { return value.text }

// generation
generateEffectSdk({
  prelude, forms: ["note"],
  facade: {
    names: { note: "note" },
    inputs: { "note.title": { from: "../labels.js", export: "label" } },
  },
})
```

The conversion receives a present argument. Omitted or undefined optional
arguments skip it. The facade uses its parameter type and TypeScript checks
its return value against the SDK input. Repeated slots take IR directly.
Use `expressionInputs` for the lowered contract of an expression. Host
conversions live outside the generated modules and must be supplied by the
consumer. Without conversions the only external runtime dependency is Effect.

#### Group functions and Effect SDKs into modules

Use `modules` to name public namespaces independently of the authored
form and its flat facade export. The keys are source form names. For
example, a library can group its shelf declaration and a date stamp.

```ts
const generated = generateEffectSdk({
  prelude, forms: ["shelf", "date", "package"],
  modules: {
    shelf: { module: "Shelf", member: "define", primary: true },
    date: { module: "Shelf", member: "on", sdk: "Date" },
    package: { module: "Parts", member: "wrap", sdk: "Box" },
  },
})
```

Write every entry of `generated.files` relative to the output directory,
creating parent directories as needed. The root `index.ts` and `facade.ts`
remain available. The nested entry point contains static ESM re-exports.

```ts
import { Shelf, Parts } from "./generated/modules/index.js"

const item = Shelf.on("Mon")
const input: Shelf.Input = { key: "a", items: [item] }
const value: Shelf.IR = Shelf.define("a", item)
const checked = Shelf.makeEffect(input)
const stamp = Shelf.Date.makeEffect({ day: "Tue" })
const part = Parts.wrap("Wed")
```

- `modules` enables the facade. Configure `facade.names` and `facade.inputs`
  as usual. A member is the original function, including its signature
  and conversions. Renaming adds no positional adapter or registration.
- At most one `primary` per namespace contributes `Schema`, `Input`, `IR`,
  `make`, `makeEffect`, `decode`, `decodeSync` and any generated `inputChecks`.
  The optional `sdk` alias exposes a complete builder namespace. A group
  like `Parts` can omit a primary entirely.
- Only mapped forms appear in the new entry point. Names must be safe
  identifiers. The generator reserves primary export names, rejects
  conflicting names and checks module filenames case-insensitively.
  The separate directory allows both `Shelf.ts` and `modules/Shelf.ts`.
- `generated.modules` contains the resolved facade entries with `module`,
  `member`, `file`, `primary` and optional `sdk`. To replay public members,
  supply `facade: { entries: generated.modules, exports: groups }` to
  `verifyEffectSdk`, with `groups` imported from `modules/index.js` and
  `sdk` from the flat index. Map every form reached by those examples.

#### Optional input keys

With TypeScript's `exactOptionalPropertyTypes`, omission and a present key
whose value is `undefined` are distinct. To accept both on shared input
contracts, set `optionalInputs: "omitUndefined"` in `generateEffectSdk`.
This includes nested records and recursive `expressionInputs`. For example,
if `path` is `(Optional String)`, the facade and both constructors accept
`{ field: "title", path: undefined }`. The existing IR projection omits
`path` before Effect validates the result. Use the generated module's
`Input` type for authoring and `IR` for the decoded payload.

This option only changes input types. It keeps the exact decoded schema,
required properties, array elements, dictionary entries and JSON values
intact. A tagged `Option` still requires `None` or `Some` with a value.
It does not normalize arbitrary host values or change what a prelude
helper sees before projection.

#### Shared and recursive schemas

`schemas` re-exports the shared schema module as a namespace. Use
`schemaRoots: ["Predicate"]` to include a named contract that is otherwise
unreachable. The following options are independent of facade generation.

- `jsonContracts: { "Node.children": "Node" }` narrows a named record's
  `Json` leaf, for example from `(List Json)` to `(List Node)`. It preserves
  list, dictionary and presence wrappers. Use this only where the host
  requires the stronger contract. The original prelude still accepts JSON.
- `recursiveResults: { gather: "Catalog" }` checks a recursive helper's
  projected result against a named schema at the outer call. For a direct
  `(get (reduce f seed xs) :out)` with a nonempty record literal at
  `seed.out`, the generator selects those fields from a concrete struct
  schema. Other shapes require a complete result contract. A recursive
  schema without exposed struct fields cannot serve as a field selection.
  This boundary check gives callers typed values. It does not prove the
  implementation of the recursive helper.

Use named contracts or an explicit adapter for opaque inputs. These options
do not infer business invariants, execute source checks or create inverse
printers. Test host conversions separately from the SDK parity run.

#### Project keyword records into string dictionaries

Forma distinguishes a keyword like `:title` from the string `"title"`.
A source slot of type `(Map String String)` needs string keys. If authors
use keyword keys, leave the slot as syntax and specialize the projected
JSON field with a named dictionary.

```lisp
(type Labels (Map String String))
(type CardIR {:labels Json})
(form (card {:keys [labels]})
  :types {:labels (Optional Syntax)}
  :ir CardIR {:labels (if (nil? labels) {} labels)})

;; Example application
(card :labels {:title "Intro"})
```

```ts
generateEffectSdk({
  prelude, forms: ["card"], facade: true,
  jsonContracts: { "CardIR.labels": "Labels" },
})

// In a consumer of the generated facade
import { card } from "./generated/facade.js"
const labels: Record<string, string> = card({ labels: { title: "Intro" } }).labels
```

The SDK checks the projected dictionary on construction and decode.
To constrain keys, replace `String` in the key position with a named
refinement such as `(type Key (String :pattern "^[a-z]+$"))`.
The authored `Syntax` input remains open. Use a source check for
author-time errors or a typed facade conversion for stricter TS inputs.

#### Adapted expression inputs

When a TypeScript caller already supplies a lowered value for an `(Expr Bool)`
hole, pair its adapter with a named schema from the selected output contracts.
For example, suppose a prelude translates predicates into a recursive `Rule`.

```ts
generateEffectSdk({
  prelude, forms: ["policy", "requires"],
  expressionInputs: { "policy.applies-when": "Rule", "requires.when": "Rule" },
  adapters: { translate: {
    value: ([input], ctx) => ctx.lower(input!),
    type: () => "unknown",
  } },
})
```

Keys use the original form and hole spellings. Values must name reachable
schemas. The generated input uses the schema's TypeScript type, preserving
optional arguments. The adapter still owns the translation. The SDK checks
the resulting IR and cannot establish that a predicate matches its source.

#### Check inputs before projection

With `allowCheckedForms: true, inputChecks: "presence"`, `generateEffectSdk`
checks a restricted subset of inline `:check` hooks in `make` and `makeEffect`.
It recognizes destructured optional slots tested by `nil?`, boolean combinations,
string mode comparisons and counts of present slots. It extracts literal error
records from `if`, independent `concat` parts and the supported prefix of `cond`.
An omitted slot or `undefined` is absent. False, zero, empty strings and explicit
JSON null are present. Adapters must preserve that distinction.

Each generated module exposes `inputChecks.codes`, `inputChecks.residual`
(some hook logic stays in Forma) and `inputChecks.scope` (a scope hook exists).
Keep source elaboration for helper calls, expression checking, scopes and
contextual rules. The IR decoders cannot infer which inputs produced a value.
Without the option, construction keeps its previous behavior.

#### Verify compiled SDKs in Node

Compile the generated files with strict TypeScript and exact optional property
types. Load the resulting module namespace in a Node test. The test uses the
same source-backed prelude, selected forms and expression contract names as
generation. The emitted modules still depend only on Effect and each other.

```ts
import { verifyEffectSdk, type EffectSdkExpressionAdapter } from "@forma-language/forma/node"
import * as sdk from "./generated/index.js"

// This sample accepts Boolean literals for a prelude whose Rule includes Bool.
// Hosts supply the translation for their own expression language.
const predicate: EffectSdkExpressionAdapter<sdk.Policy.Input["appliesWhen"]> =
  (expression, { contract }) => {
    if (contract !== "Rule" || expression._tag !== "Bool") {
      throw new Error("Expected a literal Boolean rule")
    }
    return expression.value
  }

const report = await verifyEffectSdk({
  prelude, forms: ["policy", "requires"], sdk,
  expressionInputs: { "policy.applies-when": "Rule", "requires.when": "Rule" },
  expressionAdapters: { "policy.applies-when": predicate, "requires.when": predicate },
})
if (!report.ok) throw new Error(JSON.stringify(report, null, 2))
```

To check generated functions too, keep the generator's `facade` entries
and supply the compiled module namespace. The verifier still checks all
four SDK operations. It also calls the facade on each reached form,
including nested children, and checks the same located rejections.

```ts
import * as functions from "./generated/facade.js"

const result = await verifyEffectSdk({
  ...options,
  facade: { entries: generated.facade, exports: functions },
})
```

For separate builds, concatenate the entries and collect the corresponding
function exports by name. Each reached form needs one unambiguous entry.
When a facade conversion takes a host-specific input, supply
`facade.adapters["form.hole"]` to construct that argument from the
lowered SDK value and the original source expression. This is separate
from `expressionAdapters`, which supply the SDK value itself. The verifier
reports missing adapters as unsupported. A failure preparing the host
argument cannot count as an expected constructor rejection.

Set `replayNested: true` to test children independently. For each selected
form without a passing direct example, the verifier takes the first actual
child call from a passing example, keeps the preceding setup declarations
and checks that child as a top-level declaration. This catches errors hidden
by parents that discard child fields. The extra cases have `standalone: true`
and count toward direct coverage only after all four comparisons pass.

A child can depend on scope supplied by its parent. Failure to elaborate
the first extracted call fails the run. Add a self-contained case in
`additionalExamples: [{ sourceId, source }]` to supply a direct comparison
without replacing the original examples. The verifier never invents a scope
or searches for an easier call after a failure.

Add `rejections` alongside the positive examples to exercise input guards.
Each case supplies `{sourceId, source, form, code}`. For example, a choice
requiring one of two settings can test `source: "(series (choose))"` with
`form: "choose"` and `code: "choice/one"`. Exactly one source error must
match the code and point into that call in the final expression. The helper
then checks for the same form and code from both constructors. Unrelated
exceptions, missing adapters and accepted inputs fail the check. Rejections
are counted separately in `report.rejected` and earn no positive coverage.

The helper reads `:examples` in selection and declaration order. To run
specific programs instead, pass `examples: [{sourceId, source}]`. Each program
elaborates independently. Earlier declarations provide setup and references.
The final expression must be a directly authored surface declaration. The
helper matches that expression by its position in the program, builds its
inputs from the syntax and runs child calls in order. Use `fileResolver` for
host-resolved file metadata. Otherwise File inputs carry only their path.

For each enclosing declaration, `make` and `makeEffect` must equal the raw
elaborated payload. Both decoders receive independent copies of that payload.
Deep strict comparison runs before serialization, so an own property with
value `undefined` differs from an absent property. For a nested call the
helper checks consistency of all four methods against the child's `make`
result. Only the enclosing payload has an independent Forma oracle. A parent
that discards a child field can hide a difference. Add a direct case when
that distinction matters.

`passed`, `failed` and `unsupported` count programs. `direct`, `nestedOnly` and
`uncovered` describe form coverage. Only passing cases earn coverage. An empty
run, failed or unsupported case, or uncovered selection makes `ok` false.
Inspect `cases` for the first failing stage and call path per program.
Elaboration failures retain compiler codes and spans in
`diagnostic.sourceDiagnostics`. Check `missingAdapters` for unhandled Expr holes. Adapter keys use the original
spelling even when the SDK uses camel case. `expressionInputs` supplies
contract names to adapters. The host must implement the translation.

Syntax data uses arrays for lists and vectors, strings for symbol names and
plain objects for records. Write explicit parity cases for identity-sensitive
syntax, ordered numeric keys, macros or computed inputs. This checks examples,
not every possible input. Reference lookup and source hooks run during Forma
elaboration. The SDK alone does not validate cross-resource links or scope.

#### Experimental checked helpers

For a pure constructor used in many builders, you can ask the compiler to
check its body with Forma's typechecker and emit a single private TypeScript
function. Each call keeps its own generic input types. The following example
uses the imports from the SDK example above.

```ts
const library = bootstrapFromSources("", `
  (define label [flag] (if flag "active" "inactive"))
  (define wrap [key flag] {:key (str key) :value (label flag)})
  (type ItemIR {:key String :value String})
  (form (item key flag) :types {:key String :flag Bool}
    :ir ItemIR (wrap key flag))`)
const sdk = generateEffectSdk({
  prelude: library,
  forms: ["item"],
  checkedCoreHelpers: ["wrap", "label"],
})
```

The same option works with `generateFormBuilders` in IR mode when you supply
the helper sources. The default is an empty list. Selected helpers compile
when reached. A direct adapter wins. Unknown names fail configuration.
Unsupported bodies report `codegen/unsupported-lowering` with a helper path
instead of falling back to inlining.

The current subset supports distinct fixed symbol parameters, local bindings,
Boolean conditions, strings, Booleans, empty vectors, nonnumeric keyword
records and the SDK's existing `str` conversion. Select every helper in a
call chain explicitly. Forma checks reachable definitions together and emits
each once per module. For example, changing the call inside `wrap` to
`(label "false")` fails at the string argument with the path
`item → wrap → label`. Recursion, effects, destructuring and nested adapter
overrides remain unsupported. The check covers calls between selected helpers.
It does not check the enclosing form body, validate the artifact or run source
hooks. Strictly compile the SDK
and compare with concrete examples. Sharing can shrink generated source while
adding typechecking time during generation.

#### Checked record folds

The descriptor environment provides `meta/entries` during elaboration.
Bootstrap the helper as part of a prelude using the SDK imports above.

```ts
const settings = bootstrapFromSources("", `
  (define compact [record]
    (reduce (fn [out [key value]]
              (if (nil? value) out (assoc out key value)))
            {} (meta/entries record)))
  (type SettingIR {:options {:visible (Optional Bool)}})
  (form (setting {:keys [visible]}) :types {:visible (Optional Bool)}
    :ir SettingIR {:options (compact {:visible visible})})`)
const settingsSdk = generateEffectSdk({
  prelude: settings,
  forms: ["setting"],
  checkedCoreHelpers: ["compact"],
})
```

The supported fold is the helper body itself. It starts with an empty record
and destructures each entry. Each branch returns the accumulator unchanged or
writes one key and value with `assoc`. The checker unifies the writes. A fold
that reads the accumulator, uses an overridden operation or starts with a
nonempty record is outside this subset.

The generated function checks for a plain record at runtime, including when
called from a `Syntax` input. Use `formaOrderedRecord` for ambiguous numeric
keys. The example omits null and undefined because of its explicit nil test.
Other folds can retain or transform those entries.

With both selectors enabled, a checked body can call a checked fold directly
with a literal such as `(compact {:title title :active active})`. The checker
checks each field expression and treats the iterated values as opaque, so
copying and nil tests work even with a mix of String and Bool. A callback
requiring a Bool for every field is rejected. This conversion applies only
to a literal passed directly at the fold's source parameter. It does not
coerce arbitrary records or extend the supported form parameter syntax.

In ordinary generated TypeScript builders, tuple destructuring uses indexed
types. An empty-record reduction infers the union of values written across
branches. This describes possible values, without guaranteeing which keys
will be present. For opaque inputs, `get` reads only own properties and
`first` and `rest` require an array at runtime. These checks do not validate
the surrounding payload or run source hooks.

#### Experimental checked form bodies

Add `checkedCoreForms: ["item"]` alongside `checkedCoreHelpers: ["wrap", "label"]`
in the example above to include the call from `item` to `wrap`. The compiler
checks the body using the form's declared hole types. Changing `:flag Bool`
to `:flag String` now fails at the argument to `wrap`. Both the generated
implementation and its TypeScript result type use the same private function.

This opt-in path accepts one or more required positional `String` or `Bool`
inputs and the expression subset described above. Select a helper-free form
with `checkedCoreForms` alone. Unsupported inputs, nested adapters, unselected
helper calls and input or return type overrides on the selected form fail
generation. Unselected forms keep their existing lowering path.

The check covers computation of the payload. It does not establish that the
result satisfies the declared `:ir` schema, source hooks or domain invariants.
Keep independent contract assignments and runtime decoding in the test suite.

#### Explicit null in optional JSON fields

For `{:operand (Optional Json)}` the three states are distinct.

| Intended IR | Forma prelude expression | TypeScript builder input |
| --- | --- | --- |
| No property | Omit the key or use `:operand nil` | Omit the key or supply `undefined` |
| Present JSON null | `:operand (Some nil)` | `operand: null` |
| Present value | `:operand false` | `operand: false` |

This includes nested records, lists and recursive unions. For a prelude helper
behind a passthrough adapter, change just the expressions that **intend** a
null operand from nil to (Some nil). The adapter supplies an already lowered
JSON value. Ordinary nil omission and non-JSON optional fields are unchanged.
Regenerate the builders. The projected IR decoder expects actual absence for
a missing optional key, so omit undefined properties before calling decode directly.

#### File references in generated SDKs

A `File` hole takes a relative path literal in Forma. A generated IR builder takes
the **projected record**. For example, an optional attachment can be omitted,
or passed as `attachment: { path: "./guide.pdf" }`. The built-in FileRef contract
requires a string path. Its optional fields are id, sha256 and media-type
(strings), and size (an integer). The wire key is `"media-type"`.
The SDK emits the referenced schema once, and an explicitly declared FileRef
takes precedence. Other schema refinements still apply.

Schema decoding checks the shape of the record. It cannot establish that a file
exists or that metadata is authentic. The host resolves paths, enforces access
and media restrictions, and supplies trusted metadata.
