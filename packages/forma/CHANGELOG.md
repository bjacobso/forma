# @forma-language/forma

## 0.25.0

### Minor Changes

- 0126f68: Add Effect program testing in `forma test` (RFC 0015), named steps with stable `{ name, occurrence }` identity, `forma-journal/v1` service-call recording and deterministic replay, check-time validated step pre-fills in `handle`, structured parked outcomes without continuation capture, and a virtual clock (`clock-now`, `hours`, `days`, `clock-advance`, `clock-set`) for Effect tests (RFC 0041), keeping test-only machinery out of the default host bundle.

### Patch Changes

- 1831661: Close RFC 0039 Stage 2 soundness gaps in the experimental PII information-flow (`info-flow.ts`) and linear/affine capability (`linearity.ts`) passes across library, module, and host check paths.
  
  **Behaviour change:** Previously accepted programs that leaked classified data or violated linearity through effect failure channels (`fail`/`catch`/`handle`/`result`/`option`/`or-else-succeed`/`map-error`/`ensuring`), annotated or higher-order function boundaries (`map`/`for-each`/`filter`/`reduce`), record-in-list containers, mutable `Ref` cells, `layer` methods, polymorphic functions or dropping builtins (`count`/`first`/`rest`/`nth`), destructuring or `match` variable patterns, top-level linear `define` bindings, or coercing `:linear`/`:affine` values to `Unknown` (new diagnostic code `linear/unknown-coercion`) are now rejected. Over-strict false rejections on vector destructuring of sibling elements and distinct linear record-field consumption are also fixed. Both passes remain experimental and are not yet a security boundary.
- be36afe: Reject overlapping type class instances with `typecheck/overlapping-instance`, including conflicts with prelude instances. A later REPL submission can still replace an earlier instance with the same head.

## 0.24.0

### Minor Changes

- 9c1dcdf: Generate Effect TypeScript or experimental Blood source with `forma build`.
  Use `forma repl --target effect-ts` to edit checked definitions, switch targets,
  capture portable results and compare local execution with Blood 0.0.19.
- ddddbbd: Add `elaborationStepLimit` to `createLanguage` and `createLanguageFromPackage`
  so hosts can raise the 100,000-step cap on form hooks and compile-time
  evaluation when checking and emitting large forms.
- c9ae322: Pass `codecAliases: true` to `generateTypeSchemas` from the mechanics entry point to share a single import for each generated type and its Effect codec. The original suffixed codec exports remain available.

### Patch Changes

- 9686671: Align runtime behavior between the in-process Effect interpreter (`runEffectProgram` / `runElaboratedEffectProgram`) and generated Effect TypeScript, backed by a new `conformance/backend-parity/` suite:
  
  - **Breaking:** The in-process Effect interpreter now checks the JavaScript safe integer range on `Int` arithmetic and rounding (`+`, `-`, `*`, `abs`, `floor`, `ceil`, `round`, `sum`, `mod`, `quot`), rejects `(quot x 0)`, normalizes `Int` `-0` to `0`, and uses IEEE 754 `Float` equality (`NaN != NaN`, `-0.0 = 0.0`) rather than `Object.is`. Programs that previously relied on unchecked `Int` overflow, `(quot x 0)` returning `Infinity`, or `(= NaN NaN)` returning `true` in the interpreter must use `Float` or guard divisors and `NaN` explicitly.
  - **Breaking:** Generated Effect TypeScript now retains `__formaInt` safe-integer checks on direct-style lifted `Int` arithmetic/builtins (such as `(+ x (S.get 1))`) and first-class `Int` operators (such as `(reduce + ...)`). Programs that overflowed `Int` through lifted or first-class arithmetic now fail with a `RangeError` as documented.
  - Generated Effect TypeScript now compares records, `Option` values, and composite `includes?` elements structurally (with IEEE `NaN != NaN`) instead of by reference, emits `true` / `undefined` for nullary `(and)` / `(or)`, and renders `Unit` (`nil`) as `""` in `str`.
  - The in-process Effect interpreter now supports first-class builtins and operators (such as `(reduce + 0 [1 2 3])` and `(map upcase ["a" "b"])`) and evaluates nullary `(or)` to `Unit` (`nil`).
- 9686671: Harden the independent trusted core kernel (`packages/core/src/kernel/`) to fail
  closed: validate module `externals` against a fixed kernel-owned builtin table,
  preserve variant tags and open/closed row tails in `KVariant`, reject empty
  matches unless the scrutinee is provably uninhabited, require declared module
  errors for `fail`/`catch`, reject unsupported constructs/declarations rather
  than erasing or skipping them, and register the new `kernel/*` diagnostic codes
  (`kernel/unknown-external`, `kernel/external-signature-mismatch`,
  `kernel/unknown-error`, `kernel/empty-match`).
- 29fe58e: Make the documented syntax for experimental information-flow (`lattice`,
  `Classified`) and linear/affine capability types (`(type :linear ...)`,
  `(type :affine ...)`, `Opaque`) reachable through `forma check`, file modules,
  host `service` typechecking, and `forma build --target effect-ts` (RFC 0039
  Stage 1). Programs using these forms that previously failed with
  `module/private-name`, `flow/unknown-level`, `typecheck/pattern-constructor`, or
  an Effect codegen crash now run both static passes and can be rejected with
  author-located `flow/*` or `linear/*` diagnostics instead. Both checks remain
  experimental and not a security boundary; no soundness rules changed in this
  release.
- ab07767: Align pure evaluator/VM, in-process Effect interpreter, and generated Effect TypeScript on shared builtins and schema decoding:
  
  - `count` and `empty?` now return the entry count and emptiness of records and typed `Map`s in the Effect interpreter and generated Effect TypeScript (matching the pure evaluator and type checker).
  - Both spelling pairs (`upper`/`upcase`, `lower`/`downcase`, `contains?`/`includes?`) are now registered across the pure evaluator, Effect interpreter, type checker, kernel builtin table, and Effect TypeScript emitter, served by shared definitions; `join` and `sum` are now also available in the pure evaluator and core type checker, and `includes?`/`contains?` check own keys on records and `Map`s across all runtimes.
  - `+` on `Float` negative zero (`(+ -0.0)`, `(+ -0.0 -0.0)`, `(+ -0.0 -0.0 -0.0)`) now preserves IEEE 754 `-0.0` in the pure VM and compile-time tree evaluator instead of folding from `0` to `+0.0`, while nullary `(+)` and `(*)` continue to return `0` and `1`.
  - `(decode Schema input)` in the in-process Effect interpreter now validates and decodes against live Effect `Schema` codecs built from the module's schema declarations, failing on the typed `SchemaError` channel like generated Effect TypeScript.
- e2301c1: Add opt-in experimental `forma check --kernel` verification over single-file and multi-module programs (reporting `kernel/unsupported-construct` coverage gaps as warnings with exit 0 and any other `kernel/*` disagreement as an error with exit 1, while keeping default `forma check` and the default browser host bundle unchanged), and add checked `Keyword` literal and type support to the experimental fail-closed kernel.
- ea74e2b: `Type.inferSource` and `Type.inferSourceAll` now return the lowered `core`
  expressions, and their `nodeTypes` have the final inference substitution
  applied. The experimental core kernel gains checked builtin `Option`/`Result`
  declarations, polymorphic `let`, closed literal unions, layer declarations and
  slot-only declaration forms; it is still not called by `forma check`.
- 44a2697: Record HM typeclass resolution evidence and elaborate type classes, instances (including superclasses, conditional contexts, and ground higher-kinded instances), and constrained polymorphic definitions to kernel-checked dictionary records and applications unified with `$Numeric` dictionary passing, enabling valid typeclass programs to pass `forma check --kernel` with zero corpus disagreements.
- 1920637: Align `quot` zero-divisor errors across all runtimes and make in-process `decode` schema building fail loudly on unrecognised schema kinds and primitive names:
  
  - `(quot x 0)` now throws a zero-divisor error (`"quot requires a nonzero divisor"`) consistently across the pure evaluator/VM, in-process Effect interpreter (`ZeroDivisorError`), and generated Effect TypeScript (via an on-demand `__formaQuot` helper mirroring `__formaMod`), instead of reporting an Int-range overflow in the Effect backends.
  - The in-process Effect interpreter's `decode` schema builder now shares exhaustive schema-kind (`MECHANICS_SCHEMA_KINDS`) and primitive-name (`MECHANICS_SCHEMA_PRIMITIVES`) tables with `mechanics/effect-schema.ts` and fails loudly with a `RunnerCrash` on any unrecognised schema kind, unrecognised primitive name, malformed schema node, or undeclared schema reference instead of silently falling back to `Schema.Unknown`.
  - Generated Effect TypeScript for `(decode ...)` now preserves `Schema.Class` and `Intersect` schema references instead of falling back to `Schema.decodeUnknownEffect(Schema.Unknown)`.
- 53daf4d: Effect TypeScript generation and the in-process Effect interpreter no longer
  guess a type when a checked program has a node with no inferred type. Such a
  node now fails with a `Projection invariant` error naming the node kind and
  source span. No program in the conformance corpora reaches one.
- ba1ddd5: Reject programs that call a type class method at a concrete type with no matching instance in scope (including `:extends` superclass obligations) with `typecheck/missing-instance`, even when the class has no registered instances. Polymorphic definitions constrained on type variables continue to generalize without instances in scope.

## 0.23.0

### Minor Changes

- c5b8780: Add `forma build --runExternalCode` for trusted TypeScript 7.1 ESM projects.
  Build TypeScript, imported Forma programs and resource catalogs together
  using the project's content mapper configuration and TypeScript compiler.
- 1125f0a: Expose per-document mapper dependencies through `watchedFilesFor`. Limit Vite invalidation to affected groups on document edits and to catalogs on prelude edits.
- 4f367d1: Link TypeScript consumers to authored type declarations and catalog keys. Keep independently checked exports navigable during localized definition errors while withholding runtime code.
- 75912e7: Plan a checked standalone Forma value rename and update direct named TypeScript imports while preserving local bindings. The caller supplies current buffers and approves use of the project's TypeScript 7.1 parser.
- 09ca2f6: Opt into typed resource payloads with `resources.payloads`. Existing catalogs continue to expose only keys by default.
- 02b9aa0: Expose optional runtime source maps for standalone value definitions in the Node mapper. Vite uses them during development and supports opt-in production mapping with `runtimeSourceMaps`.
- 41369e0: Resolve references between TypeScript consumers and authored Forma value signatures, definitions and uses. Use the existing symbol index to exclude unrelated local names.
- ff0430e: Check related catalogs in one workspace with an explicit `resources.sources` list. Each import exposes only its own declarations. Unlisted catalogs keep independent checking.
- e7443fa: Share TypeScript, Node and Vite mapper options in one explicit JSON config file. Edits to the file and its preludes refresh mapped modules. Existing inline options remain supported.

## 0.22.0

### Minor Changes

- 8c10d14: Add an opt-in TypeScript 7.1 content mapper for standalone Forma Effect
  programs and prelude-defined resource keys. The Node entry point exposes
  `createTypeScriptMapper` so build tools can emit runtime modules from the
  same projection. Host contract checks stay in the virtual typechecking file.

## 0.21.0

### Minor Changes

- f7518a1: Allow `semanticSnapshot` to group anonymous declarations by a caller-supplied key. Three-way comparisons track each ordered group as one change.
- 9b9fcce: Project checked forms and nested syntax into typed required, optional and repeated holes with `projectForms` and `projectHoles` from the analysis entry point.
- 2a2be67: Find the first differing input between two consumer evaluators over a bounded product of finite domains with `findInputDifference`.
- 6a4594e: Trace field classifications through relational aliases and report disallowed flows with their original source and destination.
- 4d40c90: Use `stratifyDependencies` from the analysis entry point to order recursive rule groups and identify negative or aggregate dependencies inside cycles.
- 2c5ca17: Allow a keyword section such as `:when` to take several values with a repeated list hole. Preserve the section when printing and validate nested child forms in linked modules. Expose the bounded workflow verifier through `@forma-language/forma/verification` for browser and server consumers.
- caa92c2: Check positive bindings, computed variables and required uses with `checkRuleBindings`.
- 7c76044: Add portable semantic snapshots, three-way declaration and asset comparison,
  explicit move hints, projected resource identities and references, and payload
  changes with source locations to the analysis entry point.
- 9db0827: Read `\uXXXX` escapes in strings, so `"\u00e9"` is `é`. Any other unknown or malformed escape is now a parse error at the escape; the reader used to drop its backslash, so `"\u00e9"` read as `u00e9`.
- 0fb6839: Add `payloadWithSyntax` for workspace comparisons that distinguish symbols from strings and preserve collection and number kinds.
- 9549bed: Expose typed syntax on batch declarations and let checked workspaces retain expanded expressions, named holes and spans with `includeSyntax`.

## 0.20.0

### Minor Changes

- ff5bde2: Add `emitCheckedFormLisp` to re-elaborate one printed form against setup declarations and compare the complete payload. Support identifier string projections, guarded optional identifiers and simple mapped lists. Invalid symbol spellings now fail printing.
- f42fb9a: Preserve string, numeric and list refinements when generating Effect schemas via `@forma-language/forma/descriptor-codegen`. Regenerate schemas to enforce constraints that were previously dropped. Values outside the declared bounds may now fail decoding.
  
  Bind named types to host Effect schemas with the optional `bindings` argument of `generateTypeSchemas` from `@forma-language/forma/mechanics`. This affects both TypeScript outputs and leaves the authored JSON Schema intact.
  
  Generated recursive and standalone map types now reject explicit `undefined` values in open string maps. Omit missing entries. Set `nonEmptyLists: "array"` to retain readonly array signatures with runtime length checks.
- 6e4949f: Allow generated Effect SDKs to validate recursive helper results and specialize JSON leaves using prelude schemas. Preserve optional fields inside dictionary values.
- c6b5bf2: Opt into a functional TypeScript facade for Effect SDKs. Generate positional parameters, typed options and variadic children from form patterns, with optional host input conversions.
- 989de9f: Opt into presence guards on Effect SDK inputs. Test invalid examples against source diagnostics and both constructors with `verifyEffectSdk`. Nested `Some` payloads now finish lowering before comparison.
- c9de669: Use `verifyEffectSdk({ ..., replayNested: true })` to compare nested builders against independent source elaboration. Supply `additionalExamples` for child forms that need their own setup.

## 0.19.0

### Minor Changes

- 0476e36: Add verifyEffectSdk to the Node entry point for replaying authored examples against compiled Effect SDKs. Reports distinguish direct comparisons from nested coverage, missing expression adapters, unsupported inputs and failures.
- 006c477: **Breaking:** Use `(Optional T)` for omittable record fields and form arguments. `(Option T)` now requires an explicit `None` or `Some` value and uses tagged JSON records in IR. Use `(Nullable T)` for required values that admit null. Run `migrateOptionalFields` from `@forma-language/forma/node` on old prelude sources, review the edits and regenerate schemas and SDKs.

## 0.18.0

### Minor Changes

- 013b7fa: Allow adapted Effect SDK expression inputs to reference generated schema types via expressionInputs.
- bfc29b3: Expose formPatternSlots from the descriptor entry point for consumers inspecting typed authoring patterns.
- 3b19b52: Retire the experimental MetaKit prelude, playground pipeline and associated diagnostics.
- d5f43c1: Remove the experimental tensor-expression example, private prelude and corresponding diagnostic entries.

### Patch Changes

- c969aa9: Infer refined primitive builder inputs from their underlying scalars while keeping Effect schema validation.
- 67d1d73: Consolidate bundled syntax lowering and skip rebuilding programs with no action signatures.
- 376ff58: Resolve relative File holes from each importing document in a shared workspace.

## 0.17.0

### Minor Changes

- 6bf20af: Add experimental checkedCoreHelpers to IR builder and Effect SDK generation. Selected pure constructors compile once per module from checked Core. Repeated builders now share a private child input type across their signatures.
- 3c32fac: Support write-only record folds over meta/entries in selected checked builder helpers. Preserve record order and reject ambiguous numeric ordering and unsupported accumulator reads.
- 62d9401: Allow checked form bodies to pass heterogeneous record literals directly to checked entry folds that can handle opaque field values.
- c9ecaf2: Add experimental checkedCoreForms to IR builder and Effect SDK generation. Selected form bodies with required positional String or Bool inputs are checked together with their selected helper dependencies.

### Patch Changes

- 980cf21: Improve generated builder inference for tuple bindings and conditional record folds. Guard own-property reads and list access through opaque inputs.
- 899722e: Allow explicitly selected pure builder helpers to call one another. Check reachable acyclic definitions together and report incompatible arguments with the helper path.
- ef04aba: Speed up batch artifact emission and Effect SDK generation by reusing parsed declarations and sharing compiler work across selections. Respect lexical bindings when identifying recursive builder helpers.

## 0.16.1

### Patch Changes

- 70e0916: Include the built-in FileRef contract in generated Effect SDKs when referenced. Type File inputs as projected records and preserve explicit FileRef declarations.
- 83db81b: Preserve explicit JavaScript null in generated (Option Json) fields, including nested rules. Omitted properties and undefined stay absent. Use (Some nil) for an explicitly present null in the corresponding Forma helper.

## 0.16.0

### Minor Changes

- 84c732c: Add `generateBuilderParityCases` to the Node entry point. Derive exact comparison cases from a form's declared examples, including one-input variations for optional arguments and literal unions. Use the cases with `assertBuilderParity`.
- 89e227d: Generate Effect-native modules from selected prelude forms with typed inputs, generated IR schemas, construction and decoding.
- 3285fce: Reuse Markdown extraction and typed symbol preparation for unchanged documents across workspace checks.
- 179ab96: Compare workspace payloads by identity and trace known direct and transitive dependencies.
- 39d55a8: Provide typed resource navigation and rename proposals, and relate duplicate errors to their first declaration.
- 93d8f0c: Generate offline authoring help and check positive and negative examples against the live language.
- 7ccd31e: Expose shared in-memory compilation with immutable snapshots and Markdown provenance through /analysis.
- 222a1c5: Check finite Boolean invariants and distinguish predicates with concretely replayed counterexamples.

### Patch Changes

- 84c732c: Fix generated TypeScript IR builders so parent inputs accept child records that omit `Option` fields. This includes fields declared through type aliases. Regenerate your SDK to update its TypeScript constraints. Runtime payloads are unchanged.

## 0.15.0

### Minor Changes

- 6ceec15: Add experimental `createLanguage().checkIR` for detached JSON declarations. Check visible forms' output contracts and optional batch identities, references and distinct fields. The result reports skipped source hooks and does not grant verification evidence.
- 3084ea9: Complete native TypeScript builder generation for real-world Forma preludes (`@forma-language/forma/descriptor-codegen`):
  - Lower `meta/entries`, `keys`, `vals`, `keyword/name`, tuple destructuring (`[key value]` / `[value _]`), computed keys in `assoc`, and typed `reduce` record accumulators (including `compact` omitting `nil` while preserving `false`, `0`, `""`, `[]`, `{}`).
  - Preserve nested literal discriminants through helper and `let` intermediate bindings (`as const`), allowing generated builder outputs to assign directly to independently declared discriminated unions under `strict: true`.
  - Lower `conj`, `nth`, `split`, and type predicates (`list?`, `string?`, `number?`, `boolean?`, `symbol?`), plus unary builtins as first-class callbacks in `map`, `mapcat`, and `filter` (e.g. `(map str xs)`) without leaking JavaScript callback index arguments.
  - Emit deduplicated module-level private TypeScript functions for recursive pure prelude helpers (such as `formula/print` and `flow->graph`).
  - Add optional `emitOptionTypes`, `optionKeyStyle: "camelCase"` (with collision detection), and `emitUnifiedConstructors` to `GenerateFormBuildersOptions`, plus the new `analyzeFormBuilders` capability analysis API.

### Patch Changes

- b2e7c5a: Fix TypeScript IR builder inference through callbacks, helper bindings and record updates. Preserve special record keys and distinguish recursive helpers with colliding names. Use `Symbol.for(name)` for symbols inside syntax trees and the generated `formaOrderedRecord` helper for ordered numeric keys. Ambiguous numeric-key order now raises an error instead of silently reordering data.
  
  Align generated IR with elaboration for optional fields, JSON nulls and collection membership. Add `assertBuilderParity` to the Node entry point for exact comparison against source examples. SDKs can require ordered inputs with `FormaOrderedRecord<V>`.

## 0.14.0

### Minor Changes

- 6925e25: Batch independent probes in the REPL or MCP run tool. The opt-in semantic server now verifies pinned laws and runs portable experiments. The semantic REPL can also checkpoint and restore standalone revisions. Native Lean and Z3 verification requires explicit operator configuration.
- 6e692c6: Harden `generateFormBuilders` (`@forma-language/forma/descriptor-codegen`) for prelude-driven TypeScript DSL generation:
  - Report unsupported lowering expressions with `codegen/unsupported-lowering` (including form name and authored source span) and decline to emit broken builders instead of silently emitting `undefined` or raw symbol strings (`throwOnUnsupported: true` throws `FormBuilderCodegenError`).
  - Lower lexical `let` bindings, `map` / `mapcat` / `filter` / `reduce`, `assoc` / `dissoc` / `merge`, `get`, and Forma truthiness/presence operators (`some?`, `nil?`, `not`, `or`, `and`, `if`, `when`, `cond`) without TypeScript `TS2367` errors on optional non-boolean values (such as `(or yes [])`) while distinguishing omitted `undefined` from `false`.
  - Automatically lower reusable pure `(define ...)` prelude helper functions and constants supplied via `sources` / `typeSources`, with cycle detection for recursive helpers and explicit `adapters` overrides for domain helpers such as `expr->rule`.
  - Retain named types (`namedTypes`, `typeSources`), literal unions, and list cardinality refinements (`:min-length 1` / `NonEmptyList` -> non-empty readonly tuples).
  - Complete migration of remaining host CLI commands onto the zero-dependency Effect 4 `CliRuntime` service and replace `node:crypto` in the language server with pure TypeScript SHA-256.
- a8fee5e: Add `File` holes for PDFs and images (RFC 0035). A form hole typed `File` takes a path relative to the authoring file; with a file resolver (`fileResolver` on `createLanguage`, `nodeFileResolver` in the CLI, or `memoryFileResolver`), the checker reports missing files, paths outside the project, and media types detected from content, and projects a `FileRef` record with the file's id, SHA-256, size, and media type. `emitMany` results list resolved files as `assets`, journals record their digests, and `forma assets <entry> --out <dir>` copies them with an `assets.json` manifest. Files inside installed Forma packages resolve too.

## 0.13.0

### Minor Changes

- 504a835: Add downstream prelude symbolic verification support on `@forma-language/forma/verification`:
  
  - Consumer prelude contributor hook (`SymbolicPreludeContributor` / `ContributedObligationSpec`) and custom prelude form obligations with remapped literate Markdown source spans.
  - Finite `StringLiteralUnion` sorts (with explicit rejection of open `String`), explicit `Optional`/`Nullable` presence modeling (`null` vs `SYMBOLIC_ABSENT` `{ $absent: true }`), and required `:missing-semantics` (`:mismatch` or `:three-valued`).
  - Arbitrary-depth dotted fact paths over nested closed records with revalidated typed JSON `SymbolicWitness` assignments keyed by authored dotted paths.
  - Honest 4-way verdicts (`proven`, `refuted`, `bounded`, `unknown`), explicit bounds and assumptions reporting, and vacuous guarantee detection (`symbolic/vacuous-guarantee`).
  - Finite verification returns `unknown` for unsafe integer arithmetic. Bounded searches cannot certify a decision or establish contradictory assumptions, and unchecked models carry no replayed witness.
- 2ee7187: Verify pinned modules against shared laws and replay counterexamples through the opt-in `@forma-language/forma/semantic/verification` SDK. Closed host sessions now release their transaction stores.

## 0.12.0

### Minor Changes

- 3b47b2d: Shrink prebuilt `PreludeBundle` artifacts (~59% smaller vs. `--compress` JSON) by omitting `parsedPreludes` from serialized session snapshots (re-parsed in ~1ms on hydrate), adding unified `combinedSnapshot` / `combinedSnapshotGzip` (`--unified`), and adding the binary `.json.gz` bundle format (`forma bundle-prelude --out dist/prelude-bundle.json.gz`, `renderPreludeBundleGzip`, `readPreludeBundleFile`, and `.json.gz` support in `package.json#forma.preludeBundle` / `createLanguageFromPackage`).
- 928ad68: Add bounded mutation coverage for pure Boolean decisions with Int and Bool inputs. Report sampled behavior changes, failed laws and reviewable single-case law suggestions through the verification SDK.
- 58901df: Add bounded decision synthesis and distinguishing questions to the verification SDK.
- fd42a75: Add experimental verification backends for Lean and SMT solvers, replay counterexamples in Forma, and run composable policies over checked Effect signatures.

## 0.11.0

### Minor Changes

- aa1676e: Add hook-authored repair plans, catalog validation & coverage, static diagnostic discovery, and `:slot`/`:index` span resolution:
  
  - **Validate `diag/error` keys & repair specs:** Reject unknown `diag/error` keyword options (such as `:repairr`), odd argument counts, invalid `:confidence` values, and unparseable `:new-text` literals both statically in `forma prelude check` (`prelude/invalid-diag-key`, `prelude/invalid-repair`) and at elaboration time (`elaborate/validation-failed`).
  - **Validate consumer diagnostic catalogs:** Report structured `catalog/invalid-json`, `catalog/invalid-format`, `catalog/missing-field`, and `catalog/invalid-stability` diagnostics naming the entry index and field instead of failing with `internal/error`.
  - **Enforce consumer catalog coverage:** Require `forma prelude check --catalog` to document every prelude-emitted diagnostic code (`prelude/diagnostic-coverage`) and warn on unused catalog entries (`prelude/unused-diagnostic`).
  - **Static prelude diagnostic discovery in `describe` and `explain`:** Discover prelude-owned codes from `diag/error` and `:rejects` so `forma describe --prelude` and `forma explain <code> --prelude` surface domain diagnostics without a separate catalog file.
  - **Repeated-slot `:slot` + `:index` span resolution:** Resolve `:slot` with `:index` in `:check` diagnostics to the exact authored child expression (falling back to the slot/form span if out of range).
  - **Hook `:repair` / `:repairs` plans and `:rejects` repair verification:** Decode structured repair plans (including `:insert-before` / `:insert-after` edits, `id`, `title`, `confidence`, and `sourceDigest`) into `repairs[]` (mirrored into `fix[]`), support `:repair` and `:becomes` options in `(form ... :rejects ...)`, and verify repair effectiveness during `forma prelude check` (`prelude/reject-missing-repair`, `prelude/reject-repair-mismatch`, `prelude/reject-repair-ineffective`, `prelude/unexercised-repair`).

## 0.10.0

### Minor Changes

- e696511: Add `:rejects` rejection examples, domain diagnostic codes & repairs from `:check` hooks, `forma explain` for prelude codes, and REPL `:prelude` / `:doc` fixes:
  
  - **Gate `:check` behind slot `:types`:** Skip running `:check` hooks when declared `:types` or reference validation already errored, preventing prelude lambda crashes on ill-typed slot values.
  - **Domain diagnostic codes, `:at` spans & `:fix` repairs:** Default `:check` failures to `elaborate/check-failed` (instead of `elaborate/hole-type`), and extend `diag/error` and `:check` hook returns with `:code` (string or keyword like `:dose/skipped-level`), `:at` (slot keyword, nested path like `[:rungs 1]`, or datum/loc), and `:fix` edits (with optional `:confidence`).
  - **Rejection examples (`:rejects`):** Support `:rejects [[source expected-code] ...]` on `(form ...)` descriptors, validated by both `forma prelude check` and REPL `:prelude <name> <src>` (`prelude/reject-unexpected-pass`, `prelude/reject-wrong-code`).
  - **`forma explain` for domain codes:** Resolve prelude-defined diagnostic codes from `package.json#forma.diagnostics`, `preludeBundle`, `--diagnostics`, or `--prelude`.
  - **REPL `:prelude` & `:doc` ergonomics:** Validate `:examples` and `:rejects` on `:prelude <name> <src>`, return a concise load summary instead of echoing full source, and prioritize core special forms (`form`, `define`, `type`, `macro`, `fn`, `let`, `match`) ahead of bundled domain preludes in `:doc`.

## 0.9.0

### Minor Changes

- 64434e5: Complete single-typechecker cutover for Effect mechanics, retire legacy modules, and trim package footprint:
  
  - **Single authoritative Effect typechecker:** Replaced the parallel `IrAnnotator` and `MType` solver/algebra with HM-backed IR projection (`CheckedEffectProgram.spanTypes` + `hm-projection.ts`), preserving nominal schema aliases for TypeScript codegen and REPL display.
  - **Retired legacy exports:** Removed the superseded `makeMechanicsRuntime` interpreter (`mechanics/runtime.ts`; use `runElaboratedEffectProgram` or generated Effect 4 TypeScript instead) and unused `type/authority.ts` exports.
  - **Leaner package & codebase (`~6,200` net lines removed):** Removed 34 dead unexported built files from `@forma-language/forma/dist`, rewrote mechanics payload validation with declarative Effect `Schema`, retired the `declarationsToSExprs` reverse-compiler fallback, and deduplicated store projections, structural editing, host/LSP manifest loading, and prelude helpers.
- 6c735b1: Add multi-tenant per-call capabilities, first-class stateful REPL, and serializable REPL snapshots on `Language`:
  
  - **Per-call `capabilities` (and `onHostCall`) on `language.run()` and `language.check()`:** Share one hydrated `Language` instance across tenants/requests with zero-overhead handler dispatch when signatures match and isolated ephemeral sessions when per-call capabilities add or change signatures.
  - **First-class `language.openRepl(options?)`:** Returns a stateful `LanguageRepl` (`eval`, `check`, `declarations`, `cells`, `reset`, `snapshot`, `close`) with transactional rollback on failed cells, domain-form declaration accumulation, and per-REPL / per-eval capability & `onHostCall` overrides.
  - **Serializable REPL snapshots:** `repl.snapshot()` (`forma-repl-snapshot:v1` with `preludeDigest`), `language.resumeRepl(snapshot, options?)`, `isLanguageReplSnapshot`, and browser-safe `compressReplSnapshot` / `decompressReplSnapshot` for stateless HTTP MCP servers.
- 7bc38b2: Unify top-level type inference, eliminate module-level inference globals, and add compressed prelude bundles and shared-scope multi-file emission:
  
  - **One meaning per program:** Binder-aware free term variable analysis for SCCs (fixing alpha-renaming / let-polymorphism), a single dependency-ordered top-level inference driver shared by `inferSource`, `inferSourceAll`, and debug tooling, parsed top-level module syntax classification replacing raw regexes, and request-local `InferContext` state.
  - **Compressed prelude bundles & CI checks:** SHA-256 hashed `snapshotKey` (`snapshot:v1:<sha256>`), `forma bundle-prelude --compress` (compact JSON with gzipped snapshots), and `forma bundle-prelude --check` for CI drift detection.
  - **Multi-file `package.json#forma` & one-line package loader:** Support `prelude: string | string[]`, `diagnostics`, and `preludeBundle` in `package.json#forma` (including `forma-language-server`), plus `loadPreludeFromPackage` (`@forma-language/forma/node`) and `createLanguageFromPackage(import.meta.url)` with automatic freshness fallback.
  - **Cross-file `emitMany({ sharedScope: true })`:** Browser-safe shared declaration scope across `.md` and `.lisp` batch files while preserving exact author source spans.

### Patch Changes

- 443a92b: Keep source-qualified type lookups within the requested file and isolate incremental inference caches by request and scope.

## 0.8.0

### Minor Changes

- f59f305: `AnalysisWorkspace` document analyses now include `declarations`: what the document's applications of described forms elaborate to, such as a prelude form's IR record, in source order. An editor can show a program's checked data from the same analysis as its diagnostics, without elaborating the program a second time.
- cb2269c: Mixed numeric branch joins (`if`, `cond`, and `match`) now coerce Int branch results to Float so runtime value tags agree with their inferred `Float` type without affecting integer-only paths, overflow checks, `NaN`, infinities, or signed zero. Ordinary runtime evaluation now runs exclusively on the VM, with the tree evaluator retained strictly for compile-time macro and hook evaluation.
- cb2269c: `checkedRun` now enforces resource budgets (RFC 0012 stage 3). `limits.timeoutMs` (default 5,000 ms), `limits.maxExpansionSteps` (default 10,000), `limits.maxResultBytes` (default 1 MiB) and `limits.hostCalls` (default 1,000) join `limits.steps`, failing with the coded diagnostics `limit/time`, `limit/expansion`, `limit/result-size` and `limit/host-calls`. The VM loop checks the deadline and `abortEvaluation` itself, so a pure infinite loop stops with `limit/time` or `evaluation/aborted` instead of only at host calls; time spent paused on a host call does not count. `checkedRun` accepts an `evaluationId` so a caller can abort a run that has not paused, and `evaluateInSession`/`replSubmit` accept the same `timeoutMs`, `maxExpansionSteps` and `maxResultBytes`. The embedding guide documents a tested `node:worker_threads` isolation recipe, a Cloudflare Worker recipe, and the in-process threat model.
- cb2269c: Add RFC 0012 stage 1 checked evaluation: `checkedRun` host operation and JSON ABI entry with grant scoping, `expectedType`, and step/host-call limits; structured SHA-256 capability `manifest` from `check`/`typecheck`; exact author source `span` on every `HostCall` pause; and `createLanguage` typed capability schemas by default (with explicit `untyped: true` opt-in) plus an `onHostCall` policy hook.
- 9835161: `(import "forma:effect" [do bind pure])` writes Effect steps as `(do (bind x eff) (let y value) result)`, which expands to `do!` and generates the same code; `pure` is `succeed`. A `do` without `bind` or `let` steps keeps its core meaning. A macro that returns its own call unchanged now declines it, so the head keeps its core meaning, and the new `syntax-error` macro builtin reports a coded diagnostic at the author's form.
- cb2269c: Effect operations may be generic. Lowercase type variables are accepted in operation signatures, and a lowercase symbol inside an error or requirement vector is an error-set or requirement-set variable, so `(Effect a [e AuditDown] [r Audit.log])` passes a callback's errors and requirements through to its callers. Each call solves the variables from its arguments and returns closed sets, a body is checked with its variables as rigid members, and generated TypeScript gets generic `E` and `R` parameters. The portable Effect type node gains optional `errorVariables` and `requirementVariables`. New diagnostics: `mechanics/set-variable-kind`, `mechanics/unbound-set-variable`, `mechanics/set-variable-position`. The `for-each`, `timeout`, `retry`, `repeat`, and `race` checks now run through the same signature solver without changing their diagnostics.
  
  `for-each` and `acquire-release` accept the name of a declared operation where they took a literal `fn`, and an incompatible reference reports the expected and actual function types. A literal checked against a refined type, such as `-5` for `(Int :min 0)` or `(Bags 0)` for a branded range, is now a compile-time `mechanics/refinement` error at the literal in the Effect checker; computed values are still checked when decoded.
- d6d550a: `@forma-language/forma/expander` exports `expandMacroOnce(expr, macroEnv)`, which runs one macro call as one step of full expansion does and leaves the macro calls it produces unexpanded, so tools can show a form's expansion one macro at a time.
- 7f52c4b: `forma lsp` starts the language server over stdio, the same server as the `forma-language-server` bin, so editors can launch it from the one `forma` command. It needs the same optional peers, `vscode-languageserver` and `vscode-languageserver-textdocument`.
- 101b007: Add full HM type checking for Effect forms, services, layers, streams, refs, fibers, config/decode, and combinators, plus export `checkEffectProgram` and `checkEffectForms` from `@formalang/ts/type` for unified Effect checking.
- 101b007: Add operational effect provenance sets and implicit-by-case `[e]`/`[r]` set variables to the HM kernel checker (RFC 0023 stage 5).
  
  - Added `type/effect-sets.ts` with closed error/requirement provenance sets (`EffectProvenance`), `$name` set-variable keys, signature validation (`mechanics/set-variable-kind`, `mechanics/set-variable-position`, `mechanics/unbound-set-variable`), rigid body checking (`mechanics/undeclared-error`, `mechanics/undeclared-requirement`), and lower-bound call-site instantiation and solving (`EffectSetSolver`, `solveEffectCall`).
  - Integrated provenance-set inclusion and rigid escape diagnostics into `type/unify.ts` and call-site solving / signature validation into `type/infer-program.ts`, while preserving existing HM `ERow` effect-row polymorphism.
- 101b007: Check compile-time literal refinements (`:min`, `:max`, `:min-length`, `:max-length`, `:pattern`, `:finite`) in the HM typechecker as well as the mechanics checker (RFC 0019 §11). Out-of-range literals in direct annotations, brand constructors, record fields, call arguments, `succeed`, and `Some` now report `typecheck/refinement` at the literal's author span, while computed values remain runtime-checked.
- cb2269c: Add RFC 0016 stages 2–3 host-call journals: `forma-journal/v1` JSON Lines recording and deterministic replay across `TsLanguageHost` (`evaluateInSession`, `checkedRun`, `callValue`), `createLanguage`, the JSON ABI, and `forma run --record <file>` / `--replay <file>`. Recording captures lossless `JournalValue` arguments and outcomes (preserving `Int`/`Float`, map-key kinds, vectors, ordinal function matching `{kind: "function", ordinal: n}`, callback-nested evaluation paths, streaming `onJournalEntry`, and optional `redact` replacement with `{kind: "redacted"}`). Replay answers matching calls without surfacing live host calls and reports coded diagnostics at the author's `HostCall` span for divergence (`journal/diverged`), redacted entries (`journal/redacted`), exhausted journals (`journal/exhausted`, or live continuation with `onExhausted: "pause"`), unknown builtins (`journal/unknown-builtin`), unused entries (`journal/unused-entries`), and digest mismatches (`journal/program-mismatch`, or warning under `allowProgramMismatch: true`).
- cb2269c: Support multi-file `import`, `forma:*` bundled libraries, and `forma.json`/`forma.lock` package resolution with unsaved-file overlays and cross-file diagnostics, hover, go-to-definition, references, completions, and code actions in the Forma language server.
- 0bdd227: `forma mcp` has a `repl` tool: a code-mode session where an agent writes Forma or `:commands`. Definitions persist per session; `:effect` builds an Effect program cell by cell and reports declared and inferred types, `:infer`, `:ts`, `:expand` and `:run` check, generate and run it (in a Node permission-model process that can read only the `effect` package), `:prelude` defines or replaces session preludes so the language can evolve during a session (the session replays earlier inputs, and applications of prelude forms elaborate to IR), and `:doc`, `:modules`, `:source` and `:examples` expose docs, bundled modules and the Effect conformance programs. `@forma-language/forma/mechanics` now exports `expandEffectLibrary` and `expandEffectDeclarations`, and `/modules` exports `bundledModuleSources`.
- cb2269c: Extract a shared primitive, literal, nominal brand, and covariant `Option` assignability relation (`data-relation`) used by both the Hindley-Milner and mechanics checkers, preserving directional `Int` to `Float` widening and nominal brand identity while allowing branded values to assign to their base type across both checkers. Add the `conformance/checker-parity/` contract suite pinning shared positive and negative behavior across HM, mechanics, `Engine.typecheck`, and `AnalysisWorkspace`.
- cb2269c: Generalize the module linker into an internal output-neutral `LibraryAdapter` interface and resolve file-module descriptor form family blockers: slash-qualified local declarations, nested `Refers` validation, child form dispatch in defining module scope, hook-only compile-time helper classification, and `:emit` + `:graph` hooks for non-Effect JSON-emitting libraries under plain `forma check`, while keeping `forma:effect/{rpc,http-api,cluster}` passing through the same linker.
- 6e87ec8: **Breaking:** Remove the RPC generator's `schemasFrom` option. To share generated domain schemas between RPC and HTTP modules, put the domain in its own file module and import it; each generated module imports the domain's generated module.
- 5a71af6: The `repl` tool is easier to explore from `:help` alone. `:outline` lists what a session provides by name, and `:outline <module or prelude>` maps a bundled source with line numbers; `:source <name> <from>-<to>` shows a range, and `:describe <name>` shows one form, function or type in full. Results longer than 8,000 characters come in pages, continued with `:more` (or `:more all`). `:doc` now documents every prelude form (signature, arguments, option keys, IR and its `:examples`), every bundled macro, every Effect program keyword and the common builtins, each with an example that checks, and names related entries when nothing matches. `:ir` (or `:export`) returns all of a session's declarations as one JSON document. On a server that cannot run effects, `:help` and a session's first reply say so, and `:run` fails before checking. Value results no longer repeat the value as a JSON tree next to its printed form. `@forma-language/forma/mechanics` exports `effectCombinators` and `effectCoreFormNames`.
- 101b007: Retire the legacy `mechanics/check.ts` and `mechanics/builtins.ts` checkers now that pure, DSL, and Effect programs all check through the single Hindley–Milner type checker (`packages/ts/src/type/`). Removes the retired `checkMechanicsDeclarations` and legacy mechanics check type re-exports from `Mechanics`.
- d76a593: Add exclusive numeric bounds (`:gt`, `:lt`), unique list items (`:unique true`), patterned and branded `String` `Map` keys, Unicode (`"u"` flag) RegExp patterns with validation diagnostics, `:description`/`:title` type metadata, and TypeScript/Effect reserved type name mangling (e.g. `Duration` → `Duration_`) across the type checker, prelude elaboration, Effect 4 schema generator, and JSON Schema output.
- 101b007: Cut over Effect elaboration, `AnalysisWorkspace`, `Engine.typecheck`, and LSP analysis to the unified Hindley-Milner Effect checker (`checkEffectForms` / `checkEffectProgram`), eliminating runtime calls to the legacy `mechanics/check.ts` checker while preserving generated Effect TypeScript output.
- c775f1f: Add symmetric descriptor codegen and reverse-printing primitives and expose them from `@forma-language/forma/descriptor-codegen`:
  
  - Add `:print` hooks, `emitFormLisp`, and `printFormSExpr` (with `options.printers` overrides, authored `:print` hooks, and automatic projection inversion for simple declarative forms).
  - Add `generateTypeSchemas` to compile Forma `(type Name ...)` declarations directly into Effect v4 `Schema` TypeScript modules.
  - Relax `generateFormBuilders` with `mode: "ir"`, `allowCheckedForms`, and `returnTypeOverrides` for generating typed IR builders without requiring `:emit` hooks.
  - Export `./descriptor-codegen` from `@forma-language/forma` (browser-safe, zero `node:*` imports) and re-export the new primitives from `DescriptorCodegen` and `PreludeSdk`.
- f8f665a: Add universal prelude bundles, portable snapshots, literate Markdown extraction, and batch language checking/emission:
  
  - Export `PRELUDE_BUNDLE_FORMAT`, `isPreludeBundle`, `PORTABLE_PRELUDE_SNAPSHOT_FORMAT`, `encodePreludeSnapshot`, `decodePreludeSnapshot`, `createMemoryPreludeSnapshotCache`, `extractLiterateForma`, `isMarkdownPath`, and the batch `Language` types from `@forma-language/forma` (with matching prelude and Node bundler exports in `@forma-language/forma/preludes` and `@forma-language/forma/node`).
  - Add `buildPreludeBundle`, `renderPreludeBundleModule`, `PreludeBundleError`, and the `forma bundle-prelude --out <path>` CLI command to compile domain preludes into deterministic, zero-`node:*` `.ts`, `.mjs`, or `.json` `PreludeBundle` artifacts with embedded `PortablePreludeSnapshot` payloads.
  - Support `createLanguage({ preludeBundle })` for zero-filesystem in-memory snapshot hydration, plus `language.checkMany()` and `language.emitMany()` for mixed `.lisp` and literate `.md` sources with exact Markdown line/column diagnostic remapping.

### Patch Changes

- 321685d: `AnalysisWorkspace` now reports an `internal/error` diagnostic if form elaboration throws unexpectedly, instead of silently returning empty declarations and diagnostics.
- 8d7b913: Diagnostics show more of what is wanted. A form shape error echoes the form's canonical shape in `help` and `details.expected`, and repairs an options map written where the form takes keyword options; a `layer` written as `(layer Name Service {:method (fn ...)})` is repaired to `(layer Name :provides Service (define method ...))`. String keys in `(Refers X)` holes are checked against declarations like symbols, with a did-you-mean repair. Hole type and numeric argument errors name the expected and actual types (`(+ 1 "a")` now expects Int, not Float). A base value where a brand is expected offers the brand constructor, such as `(UserId "u-1")`. A step-limit error names the function that was running and how to make the work cheaper. REPL repairs now point into the cell they edit.
- f59f305: The checker types declarations that a document's own macros produce, such as ``(macro (quick-research n) `(research ~n :title "x" :cost 1))``. It used to match the declaration's form against the unexpanded macro call and fail with an error such as `Missing required option :title`. A problem in what the macro wrote, such as a missing option or a wrong value in its template, is reported at the macro call; a value the author passed is still reported where they wrote it.
- b454f68: `service` and `error` declarations in Effect programs are now lowered by the bundled `forma:effect` library rather than the engine (RFC 0029 stage 2). Programs need no import, and checking, diagnostics, and generated code are unchanged.
- cb2269c: `class`, `layer`, and `catch` surface lowering in Effect programs is now handled by the bundled `forma:effect` library rather than hardcoded in the engine (RFC 0029 stage 3). Programs need no import, diagnostics preserve author spans, and generated code is unchanged.
- 101b007: Lower `Effect`, `Stream`, `Fiber`, and `Layer` type arity shorthands and validate `error`/`class` declaration names in `forma:effect` (RFC 0029 stage 4), shrinking `packages/ts/src/surface/effect.ts`.
- 0bdd227: Macros defined in a session prelude now expand when the session evaluates, expands, or takes a REPL submission, as they already did when it typechecked. `forma repl --prelude` can use prelude macros.
- d6d550a: Editor analysis and the language server accept a document's own `type` and `error` declarations in the type slots of prelude forms such as `rpc` and `entity`, instead of reporting "Unknown type". The `handle` form from `forma:effect/http-api` is analyzed as that form instead of being rejected as the retired algebraic-effect `handle`.
- e473573: A runtime error raised inside a function that an earlier REPL cell or session source defined is now located in that source, rather than at the same offsets in the source being run.
- cb2269c: Analysis workspaces now reuse successful, closed Hindley-Milner definition components between edits. A warm edit of one definition among 500 re-infers only its component; types, diagnostics, spans and symbols match full analysis. Documents with holes, declarations, macros, descriptors or mechanics ownership still use full analysis.
- f58b90a: Form `Type` holes accept the value refinements `:pattern`, `:min-length`, `:max-length`, `:min`, `:max`, and `:finite`, so `(entity Person {:age (Int :min 0)})` no longer fails with "Unknown type metadata :min". A refinement on a type it does not apply to, after aliases and brands are resolved, is reported at the refinement key with the mechanics checker's message, such as `:min applies to Int and Float.` for `(String :min 1)`; previously these were reported as unknown metadata.
  
  `(type-definition 'Name :refinements)` returns a type definition with its value refinements, such as `(Int :min 0)` for `(type Allowances (Int :min 0 :doc "Count"))`. Without the option, `type-definition` still strips all metadata.
- 101b007: Decouple mechanics Effect TypeScript and Effect Schema codegen behind the solver-neutral `CheckedEffectProgram` contract so downstream emitters no longer depend on `mechanics/check.ts` or `mechanics/builtins.ts`.

## 0.7.0

### Minor Changes

- c495919: **Experimental.** Add a prototype Effect Cluster prelude (`cluster.lisp`) and `@forma-language/forma/cluster`. `entity`, `command`, and `query` declare an entity's state, pure transitions, and delivery; `generateClusterProgram` checks each transition as an ordinary Effect function and emits native `Entity.make`, `Rpc.make`, and `Entity.toLayer` code for Effect 4.1.1. The prelude rejects persisted state-changing commands without a `:dedupe-by` key, keys that are not String or Int payload fields, persisted commands over in-memory state without `:accept-state-loss true`, and queries that update state. State is in memory only. Form emit hooks gain `ts/fields`, which renders a record type as `Schema.Struct.Fields`.
  
  The `/cluster` and `/effect-system` subpaths and `generateEffectSystem`'s `extensions` option are experimental; expect them to change in a minor release. Importing `forma:effect/rpc`, `/http-api` or `/cluster` is the preferred way to select a library, and the `extensions` option remains for single-source programs.
- 78289fa: Select bundled Effect RPC, HTTP API, and Cluster libraries with lexical Forma imports. Check and generate multi-file Effect programs with real TypeScript imports between generated modules, and preserve author error tags across module boundaries. Deprecate the RPC generator's `schemasFrom` option in favor of file-module imports.
  
  The experimental `/modules` linker exposes `linkEffectModules` and `moduleOutputName`, preserves readable `.lisp` → `.ts` output paths, and accepts a host `outputPath` override. Generated Effect library modules use author names and readable import aliases for collisions.
- 44272f7: **Experimental.** Add `@forma-language/forma/effect-system`. `generateEffectSystem` links RPC groups, HTTP APIs, and Cluster entities with ordinary Effect declarations into one checked native Effect module, and returns a graph of the program's services, operations, endpoints, RPCs, entities, and their relations. The RPC, HTTP API, and Cluster generators now share this linker; in their output, library imports now come after the `effect` import.
  
  The `/cluster` and `/effect-system` subpaths and `generateEffectSystem`'s `extensions` option are experimental; expect them to change in a minor release. Importing `forma:effect/rpc`, `/http-api` or `/cluster` is the preferred way to select a library, and the `extensions` option remains for single-source programs.

### Patch Changes

- ecb8fa8: Support Node.js 22.19 or later; the package previously declared `>=24` but uses no Node 24 API. CI now runs the engine, host, packaging, tarball and example checks on Node 22.19 too. Widen the optional `@modelcontextprotocol/sdk` peer from exactly `1.32.2` to `^1.32.2`, so consumers on a later 1.x patch or minor resolve it.

## 0.6.0

### Minor Changes

- 494b282: Add the `checkPrelude` SDK and `forma prelude check` command for consumer descriptor metachecks, docstrings, executable examples, diagnostic catalog coverage, and reference Markdown generation.
- 5540791: Move CodeMirror/Lezer, the MCP SDK and the language-server libraries to optional peers so checking and runtime installs need only Forma and Effect. For `/editor/codemirror`, install the declared `@codemirror/*`, `@lezer/highlight` and `@lezer/lr` peers; `/editor/react` also needs React and React DOM 19. For `forma mcp`, install `@modelcontextprotocol/sdk@1.32.2`. For `/language-server` and `forma-language-server`, install `vscode-languageserver@^9.0.1` and `vscode-languageserver-textdocument@^1.0.12`. UI-free `/editor` needs no additional peers. Missing-tool bins now print the required install command.
- 494b282: Persist validated prelude descriptor data and closed macro-library scopes across CLI processes. Reconstruct hooks from the current build, invalidate on source/build/runtime changes, and fall back on corrupt or unwritable caches. Expose opt-in Node SDK caching and a reproducible cold-process benchmark.
- ff54ab8: Support `:infer-fn function-name` on ordinary `form` definitions, using the existing descriptor infer-hook protocol in the active checker context. Argument-dependent forms can forward inferred type metadata without widening nominal types or replacing checker methods. The option is mutually exclusive with `:type`; existing result hooks and public embedding signatures are unchanged.
  
  The descriptor type provider recognizes domain forms as applications, not meta-phase type descriptions. Source-local nominal constructors therefore keep their normal HM types instead of becoming `Declaration` values.

### Patch Changes

- a04cdfd: Preserve the declared union type of qualified tagged constructors through
  standalone Effect normalization, local bindings, vectors, conditionals, and
  collection joins. Optional record fields now accept compatible existing
  Options as well as plain values. Generated TypeScript evaluates each Option
  once and omits absent keys under exactOptionalPropertyTypes.
  
  Add strict generated-TypeScript and runtime conformance cases for RFC 0019
  E1–E3, located rejection controls, and checks for the updated domain-modeling
  guide examples. Named Effect callbacks and literal refinements remain separate
  follow-up work.
- 1480b18: Scope bundled domain payload validators to descriptors that explicitly request `domain-payload`. Consumer IR kinds such as `Entity` and `Document` no longer accidentally select the bundled ontology contracts, including in mixed-prelude sessions. Bundled ontology forms opt in and retain their checks; consumer IR and hole contracts remain enforced.
  
  No public signatures change. Breaking behavioral change for direct producers: hosts constructing canonical domain declarations directly must add `validators: ["domain-payload"]` to retain the bundled checks; legacy descriptors must request the named validator in their artifact extension. Custom registries used with bundled ontology forms must register that validator. The default registry already does so.
- ce4b201: Resolve type names returned by a form's `:type` hook through the prelude's alias map, as hole types already were. A hook returning `(quote Truth)` for `(type Truth (Brand Bool))` again satisfies an `(Expr Truth)` hole instead of failing with `value expects Brand<Truth, Bool>, found Truth`.

## 0.5.0

### Minor Changes

- 6042916: Infer reusable numeric functions with numeric constraints and solve callback inputs before choosing Int or Float. Carry numeric requirements through portable module signatures and generated Effect modules; default ambiguous numeric values to Int.
- b7cad56: **Breaking:** Align the kernel VM and compile-time tree evaluator on constructor calls, lexical builtin shadowing, malformed function/conditional/binding validation, and runtime diagnostic names and tags. Malformed kernel forms previously accepted by the VM now fail. Replace the VM's per-instruction Effect Ref updates with a shared per-run counter while preserving callback budgets, observation steps, and cooperative cancellation. The compile-time evaluator and runtime fallback remain available.
- f52b012: **Breaking:** Replace the public document analysis `typeEnv` and `mechanicsBindingTypes` fields with read-only `bindingDisplay(name, offset?)` and `hasBinding(name)` queries. Editor services now obtain mechanics, HM, and builtin binding displays through one analysis adapter; inference and module schemes retain their internal environments.
- 2ec3020: Expose `authored` and `syntax` on elaborated declarations and export the
  `DeclarationSyntax` type from `/descriptor`. Consumers can inspect original
  top-level expressions and named, nested and repeated hole values with exact
  source spans without reparsing. Macro calls remain separate from recognized
  expanded syntax. Payload source maps and artifact contracts are unchanged;
  existing elaboration call signatures keep working.
- 8a44902: Add `forma mcp`, a stdio MCP server with structured checking, checked evaluation, formatting, diagnostic explanations, syntax node descriptions, and id-addressed editing. File access stays within the server working directory, formatting writes require explicit opt-in, and evaluation grants no host capabilities.
- 8a44902: Import shipped file-module libraries as `forma:kernel`, `forma:test`, `forma:clojure`, and `forma:routes` without copying source files or declaring dependencies. Embedded sources resolve in Node, browser hosts, and installed distributions with stable module identities. Unknown bundled names list the available libraries, and kernel sugar diagnostics show the reserved import syntax.
- 97aa275: **Breaking:** `concat` now checks lists, not strings, in both HM and Effect
  TypeScript. Replace kernel string calls with `str`. The repository audit found
  two checker-only conformance uses, both migrated without changing their
  expected types; no string calls occurred in preludes or examples.
  
  Add checked `reduce` and `conj`, runtime `reverse`, `sqrt`, and `quot`, and
  Effect translations for `reverse` and `sqrt`. `reduce` calls its callback with
  the accumulator first; `conj` appends; `reverse` does not mutate its input;
  `quot` truncates toward zero and rejects division by zero.
  
  Add a builtin availability inventory and regression fixtures across HM,
  the interpreter, VM, and strict generated TypeScript. Checked collection
  contracts cover fully applied calls; unchecked runtime variadic extensions
  and numeric generalization are unchanged.
- 4735260: Add closed-record type operations `Pick`, `Omit`, and disjoint `Merge` to the
  HM checkers, preserving polymorphic field types and reporting located errors
  for unresolved or open shapes. Reject inline `Tagged` record payloads that
  declare their discriminator or have an unknown row tail.
- 0b72bb2: Add RFC 0002 stage 2 compile-time modules. Files can import and export forms and
  macros with private helpers kept in their defining scope, select an isolated
  project prelude, and export declaration identity, schema metadata, and pure
  compile-time data with provenance through portable interfaces. Core forms such
  as `type`, `service`, and `do!` stay built in.
- 48e95b6: Validate descriptor hooks, slot references, artifact validators, and payload contracts before committing a prelude load. Expose artifact emission, summaries, backend discovery, and typed stateful REPL submission through the JSON CLI and daemon. Support inline session emission without changing stored sources.
- 8a44902: Check union literal lists against the type supplied by another generic argument, in either argument order. Fill omitted Option record fields and wrap bare field values when imported function signatures or embedding preludes supply the record type, consistently during checking and execution.
- 22d2060: Run descriptor infer, check, bindings, and result-type hooks in the active
  Hindley–Milner context, including source-local hooks and prelude hooks in editor
  analysis. Add their meta helper vocabulary and preserve diagnostic codes and
  authored expression spans. Export the plain `checkDescriptors` stage for
  descriptor definition and application validation, with a callback for artifact
  contract checks. Host prelude-loading integration remains separate.
- a62797e: Make expansion and identity reproducible. `gensym` numbers names per expansion
  pass and per top-level evaluation instead of from a process-wide counter, so
  the same program expands to the same names regardless of earlier work.
  `GensymScope` and `withGensymScope` are exported from `Evaluator`. Source hashes
  and the session prelude fingerprint are now SHA-256 (previously 32-bit FNV-1a),
  and the fingerprint no longer depends on locale or separator characters in
  source ids. Source hashes are computed on first use.
  
  The TypeScript host keeps keyword, symbol, and string map-key kinds when it
  projects values, including bounded observations, and when it decodes host-call
  results and arguments. A function or opaque projection whose `valueRef` is
  retained in the session decodes to the retained value instead of its display
  text.
- cc3a74f: **Breaking:** Distinguish Int and Float literals, inferred types, arithmetic, VM and evaluator
  values, descriptors, host projections, and Effect schemas. Integral Float results
  retain their kind. Int uses checked JavaScript safe integers; Number/Num are
  rejected immediately in favor of Int or Float. Tagged JSON preserves nonfinite Floats and signed zero.
- 09642e5: Type host builtins in editor analysis and keep types around a type error. `analyzeEditor` accepts the `hostBuiltins` and `typePolicy` that `typecheck` does, or takes them from `sessionId`'s session, so a call to a host builtin is typed by its `typeScheme` instead of failing as unbound. Editor analysis now reports every top-level form that does not type, and still types the other forms: a definition that fails is anything to its users, and one failing definition no longer leaves the definitions next to it untyped. Typed spans are resolved with everything inference learned, so a lambda's parameters show their types instead of type variables. `Lsp.analyzeLsp` gains `inferOptions`, `inferProgram` gains an opt-in `onFormError`, and `Engine.typeInferOptions` is exported.
- 6d3ea9c: **Breaking:** Use Effect 4.1.1 in Forma's public types and generated TypeScript.
  Consumers should install the same Effect version. Validate the Foldkit generator
  and structural workbench with Foldkit and @foldkit/ui 0.170.0 and
  @foldkit/vite-plugin 0.29.0.
  HTTP API builders reject stream and protocol upgrade schemas in endpoint errors,
  including schemas wrapped with response headers, matching Effect 4.1's contract.
- 3a18c39: Add the isolated `@formalang/ts/elm` prototype generator and bundled Elm-style app prelude. Generate Foldkit / Effect TypeScript with exhaustive message updates, typed command recovery, checked payloads, and pure views. Experimental: its API and prelude may change in any minor release.
- a117963: Add the isolated `@formalang/ts/email` prototype generator and bundled email rule prelude. A `rule` declares sending lanes and first-match `send`, `defer`, and `skip` decisions over a prelude-defined contact; the linker checks it through the Effect checker and generates Effect TypeScript. Experimental: its API and prelude may change in any minor release.
- e44ffca: Allow forms to carry literal, domain-neutral `:extensions` metadata with located validation errors. Migrate bundled UI and ViewSpec forms to local metadata and the `named-map` projection macro, preserving their existing metadata and IR. Keep the older `:descriptor-name` attachment convention as a deprecated compatibility path.
- 646c433: Check `:pattern`, `:min-length`, `:max-length`, `:min`, `:max`, and `:finite` refinements
  in form hole and IR types instead of rejecting refined fields, and generate the
  matching Effect schema filters. Add `Null`, JSON `null`, as a schema type. Generate recursive Effect schemas with
  `Schema.suspend` unless the recursion passes through a brand or a class. Hole
  types and scoped expressions accept enum aliases by member, `=` reports a
  literal outside an enum, generic `:scope` functions are instantiated per use,
  and child form diagnostics point at the child.
  Form hooks expand their programs once per descriptor rather than on every use,
  which makes re-checking a document with many forms several times faster.
  `:check` diagnostics accept `:at` to point inside a `Syntax` hole. Edit scripts
  insert record entries laid out like their siblings, and slot affordances name
  the concrete forms a category of children accepts.
- d1cdfb1: **Breaking:** Diagnostics now carry 1-based start and end line/column positions in their source spans in engine and in-process host results. Messages no longer include position suffixes. CLI file responses keep diagnostics only in the top-level array, removing the duplicate arrays inside `value` and `value.result`.
- d1cdfb1: Add the experimental createLanguage embedding facade for checking and running source, loading preludes, handling JSON capabilities, describing forms, and emitting canonical IR without Effect imports or manual session and resume loops. Runs check before evaluating and support step limits and cooperative host-call timeouts.
- 73cabb2: Add the TypeScript forma JSON CLI and daemon, filesystem module commands, optional load timings, core debug operations, and structural form digests. Validate host type configuration and report specific inference diagnostic codes with source spans.
- d1cdfb1: Unify host capabilities, strict JSON request schemas, response projections, and session scopes in one operation registry. Expose structural editor services and observation through JSON, export the ABI 0.2.0 contract schema, and accept optional SemVer ABI negotiation with an explained `abi/version-mismatch` diagnostic.
- 61a546a: Help host preludes report precise diagnostics. A `:check` diagnostic may carry
  `:at`, a path into the form's authored syntax, and is reported at that node.
  Preserve existing Syntax-value locations and child diagnostic codes and spans.
  Add the `declarations-of` and
  `type-definition` reflection builtins, and let an optional positional `String`
  hole (a docstring) be omitted before other positional arguments. Cover the
  existing quantification of `:scope` signatures with host-prelude regressions.
- d1cdfb1: Add human-facing check, run, fmt, repl and explain commands with source diagnostics and optional JSON output. Preserve the existing file command JSON responses and expose the typed host REPL and formatter through the CLI.
- 535cd41: Let a file module's `form` produce an `:ir` type that another module exports.
  Discovery, compile-time elaboration, and type checking see the imported type
  and the definitions it reaches, and payloads are checked against them.
  Declaration data in module interfaces gains `contractId`, a SHA-256 identity of
  the `:ir` type closure, shared by declarations from different forms that produce
  the same type.
- bdc817d: **Breaking:** Add isolated file modules, host-owned relative resolution, explicit imports and exports, portable checked interfaces, and linked Effect TypeScript. Source loading no longer publishes bindings to other files. Re-exports preserve owning type and binding identities; generated files use real imports and exports.
- 97d2154: Support find references, and resolve definitions of names introduced by macros or descriptor forms, using the symbol index from `@formalang/host` across open documents and configured preludes.
- 1beb252: **Breaking:** Run the language server on the TypeScript engine instead of the bundled OCaml JavaScript artifact. The server no longer spawns a child process or ships `dist/runtime/jsoo_entry.cjs`. It adds rename, document symbols, and semantic tokens, offers slot completion inside descriptor forms, and types documents with the macros, definitions, and forms of their preludes. `FormaWorkspace` replaces `OcamlWorkspaceSession`; `OcamlAbiClient` and `createOcamlEditorAnalysisHost` are removed, and `FORMA_LANGUAGE_SERVER_ARTIFACT` is no longer read.
- 12c3324: Let libraries claim retired spellings (RFC 0021, stage 0). `def`, `defn`,
  `defmacro`, `lambda`, and `let*` are now rejected after macro expansion
  instead of before it, so a macro in scope may use one of those names. An
  unclaimed use still reports `Use define instead of defn` (or the matching
  replacement) at the author's form, and the file-module typechecker now keeps
  that diagnostic's `surface/invalid-form` code and inner span instead of
  reporting a type mismatch at the top-level form. Macros gain `sexpr-vector?`.
- d1cdfb1: **Breaking:** Use `.lisp` for Forma source files and package exports and preludes. Move the file-module libraries to `preludes/modules/`; the top-level legacy preludes remain separate. Imports and re-exports using the retired extension now report `module/retired-extension` with a suggested path edit. Update source paths and regenerate package locks after renaming files.
- 4453f84: Add independent light/dark appearance and Forma, Ocean, and Orchid syntax palettes
  for CodeMirror and LispEditor. Appearance changes preserve the document and undo
  history. Export showMechanicsType to render the Effect checker's inferred types
  in live authoring tools.
- **Breaking:** Prepare the 0.5.0 public contract. Keep the root and only these subpaths: `/engine`, `/reader`, `/modules`, `/diagnostic`, `/formatter`, `/editor-services`, `/analysis`, `/descriptor`, `/preludes`, `/mechanics`, `/http-api`, `/rpc`, `/type`, `/email`, `/elm`, `/expander`, `/node`, `/host`, `/host/types`, `/host/json-abi`, `/editor`, `/editor/codemirror`, `/editor/react`, `/language-server`. Other former subpaths are internal; use the root embedding facade or the retained engine/host contracts instead. All five WorldVM subpaths remain available.
  
  Retain CodeMirror, Lezer, MCP and LSP as dependencies so both bins work after an ordinary install with Effect. They are reachable only through the tool subpaths and bins; the runtime-neutral bundle check now also rejects MCP imports. Dependency weight is intentionally unchanged. The existing installed checking dependency closure (excluding optional React roots) measures 119 dependency packages and 79,313,133 file bytes before and after; the baseline packed distribution adds 2,348,069 bytes (81,661,202 total); the 0.5.0 tarball adds 2,345,942 bytes (81,659,075 total). Clean consumer installation could not complete offline in the sandbox (missing CodeMirror tarball), so these are existing-installation closure measurements, not a successful clean-install claim. `pack:check` now reports actual clean installed counts and bytes when its install succeeds.
  
  Add a clean committed-source tarball gate and document installation from main, first publication and legacy deprecation commands. Consume pending changesets into 0.5.0: the version on main names the next release, and later breaking changes must advance the minor in the same PR.
- 7563d01: Support `bootstrapFromSources([{sourceId, source}, ...], options?)` alongside the existing string signature. Named prelude definition diagnostics retain each file's ID and offsets, and the original inputs are available as `sourceInputs` without changing `sources`.
  
  Add `FormDescriptorRegistry.getChildForms(formName, holeName)` using the compiler's child-family rules, export `closestName` from `/diagnostic`, and support an optional source ID in `toSExprMany`. Existing registry listings already expose forms, holes, and types; consumers no longer need to scrape prelude text or concatenate files.
- 41f7bcc: **Breaking:** `forma file evaluate` now typechecks first and returns the typecheck
  response when it fails; pass `--unchecked` to evaluate without checking. File
  commands exit 1 when `ok` is false, and `help`/`--help` exit 0.
  
  `file declarations` lists each form application's elaborated IR as a
  `FormApplication` entry. Generic top-level functions stay generic across later
  definitions; implicit `Some`/`None` filling and field access work for imported
  record types; form `:check` hooks can call imported helpers; every failing form
  application is reported. JSON diagnostics carry lines and columns and use author
  names, and hook failures are located at the form application.
- 535cd41: Add `forma add <name> <spec>`, `forma update [name]`, offline `forma verify`,
  and `forma vendor` to restore exact locked commits. Fetch arbitrary git servers
  through git and known forges through commit-pinned archives with git fallback.
  Select transitive semver tags using highest-minimum selection, reject conflicting
  refs or source locations, and stage complete results before updating project
  files. `@formalang/ts/node` also exposes these commands and a fetcher interface.
- 535cd41: Add package imports (RFC 0020). `(import "@acme/flows/ir" [FlowIR])` resolves
  through the `exports` field of a dependency's `forma.json`.
  Modules may import only packages their own package declares, and package
  modules get location-independent `pkg:<name>/<path>` identities. The compiler
  takes a host package table (`ModuleCoreOptions.packages`, `configureSession({
  packages })`); `@formalang/ts/node` builds one from `forma.json`, verified
  `forma.lock`, and committed `vendor/` or relative sources. The `forma file`
  commands use it. Packages may declare a prelude for their own modules. Session
  loading no longer bootstraps a file module's own forms as session descriptors,
  so a module's form can use an imported `:ir` type in sessions and the CLI.
- 535cd41: Record a content identity for each declaration's payload contract. Artifact
  declarations gain `payloadContractId`: SHA-256 over an `:ir` type's definition
  and every type it reaches (layout and record field order ignored), or over the
  resolved descriptor payload constraints. Forms with different surface syntax
  that produce the same IR type share an identity.
- d1cdfb1: Forward diagnostic help and structured details, offer atomic diagnostic edits as preferred quick fixes when only one is available, and enable document formatting by default.
- 923ef53: **Breaking:** Remove the OCaml language hosts. `NodeOcamlLanguageHost`, `JsOcamlLanguageHost`, `parseOcamlJson`, and the `./ocaml-host` and `./js-ocaml-host` entry points are gone, along with the `FORMA_OCAML_CLI` and `FORMA_OCAML_JS` settings. Use `TsLanguageHost`, `createDefaultLanguageHost`, or the `forma` JSON CLI and daemon instead.
- 8a44902: Type mismatches identify the expected and actual types consistently and use local letters for inference variables. Diagnostics carry related declaration locations through the JSON ABI, CLI notes, and LSP. Add mechanical repairs for nearby record field names and retired form heads, and improve diagnostic catalog explanations and stability labels.
- 94e8947: Add a dedicated unary RPC prelude and `@formalang/ts/rpc` host adapter. Generate native Effect RPC groups from typed Forma contracts, optionally importing shared domain schemas, without RPC-specific mechanics compiler extensions.
- 535cd41: Add `AnalysisWorkspace.search`, which finds forms and global definitions across
  preludes and documents by name, documentation (docstrings, slot docs, and the
  comments above a definition or its signature), produced `:ir` type, and
  inferred type. The language server answers `workspace/symbol` with it and
  accepts `produces:IRType` and `type:TypeName` filters in the query.
- 5903e62: Share the mechanics checked-declaration result across Effect generation, canonical artifact validation, host/CLI checking, and workspace analysis. Invalid Effect bodies, undeclared typed errors, and undeclared requirements cannot become validated canonical declarations. Module checks retain lexical identities and dependency diagnostics before emission selection; validated snapshots become stale when a checked dependency changes.
  
  Route explicit Effect declarations and signed helpers through mechanics checking in language services, preserving author spans, partial document analysis, and recorded expression types for hover. Add compiler diagnostic identities to host editor errors. Kernel and descriptor checks remain in place; low-level HM inference, language-server file import resolution, and full mechanics completion parity remain separate work.
- d1cdfb1: **Breaking:** Prepare the initial single-package Forma distribution, with a curated root, explicit advanced subpaths, optional React peers and both executables. The four implementation workspaces are private. Migrate old engine imports to `@forma-language/forma` subpaths (`editor` becomes `editor-services`), host imports to `/host`, and UI imports to `/editor/codemirror` or `/editor/react`. Install the required Effect peer; 4.1.1 is the tested baseline. Pending implementation release notes now apply to this distribution and retain their original breaking notes.
- 8a44902: Add `forma test` with checked file discovery, independent bounded evaluations, filtering, human summaries and JSON results. Add the ordinary `test`, `is` and `is=` file-module library. Preserve macro assertion locations through module resolution and support calling builtin values in both evaluators.
- 83bbb56: **Breaking:** Upgrade the Effect runtime and generated TypeScript target from
  `effect@4.0.0-rc.112` to the stable `effect@4.0.3`. Consumers must install the
  same exact version for Forma's public Effect types.
  Generated config readers use `Config.String/Int/Number/Boolean`, and HTTP
  modules import `effect/http-api` and `effect/http`.
- 5b5736d: Add an exported offline diagnostic catalog with stable identifiers, summaries,
  explanations and consumer registration. Add typed diagnostic detail contracts
  for consumer form/name/type checks, preserving enum and type alternatives and
  exact unknown-type spans. Keep existing codes and embedding signatures.
  
  Diagnostics gain optional author help and atomic source-span text edits.
  Form `:check` results can supply details, help and fixes, which survive
  elaboration and editor/host projections. The source-built CLI gains
  `forma explain <code>`; unknown codes fail with `abi/unknown-code`.
  
  See the consumer upgrade note for changes since `1317204`, including list-only
  `concat`, exhaustive-match errors, larger diagnostic sets, hook-failure codes,
  prelude extensions and offline package discovery. FX1 itself is additive.
- 8a44902: Accept exported file modules as automatic vocabulary in `createLanguage`. Add a shared `describe` host operation and CLI reference covering typed forms, checked examples, function signatures, and types. Document typed capabilities and add a checked core cheat sheet.
- 1beb252: Add `@formalang/ts/analysis`, a workspace of preludes and documents whose language services are memoized queries: diagnostics, typed spans, hover, completion (with descriptor slots), definitions, references, rename, document symbols, semantic tokens, and formatting. Documents are typed in the scope of their preludes: prelude macros expand, prelude definitions keep their inferred types, and descriptor forms are typed. `analyzeLsp` accepts that scope (`initialEnv`, `macroEnv`, `captureEnv`), types source-local `form` declarations, and keeps typing the forms around one that does not lower. The symbol index now records macro call heads as references to their macro. `Diagnostic` and `Span` live in `@formalang/ts/diagnostic`.
  
  `indexSymbols` accepts a `cache` from `createSymbolIndexCache()`. Documents whose text is unchanged are not read again, and the expansion of an unchanged leading run of documents is reused, so re-indexing after an edit to one document no longer re-reads and re-expands its preludes.
- 30d7db4: Elaborated declarations now record provenance. Top-level calls to macros defined with `define-macro` in the same source are expanded before elaboration; each declaration carries an `origin` (`authored`, or `expanded` with the macro calls that produced it) and a `sourceMap` from payload JSON pointers to authored spans, including one entry per child form such as `/fields/0`. Both fields are part of `PackageableDeclaration` and pass through `packageArtifact`. Declarations also report the descriptor's `:artifact` payload contract. Ontology declarations expose `origin` and per-field and per-input spans.
- 30d7db4: Add `@formalang/ts/preludes`, which embeds Forma's Lisp preludes as source strings and provides `bootstrapPreludes` and `bootstrapOntologyPreludes`. Consumers no longer need to vendor prelude files or read them from disk.
- 30d7db4: Register `construct/query` and `construct/declaration` meta builtins so the bundled ontology preludes elaborate queries without patching. Runtime string literals in construct output are now marked with the Forma-owned `$forma.runtimeExpr` key, exported as `RUNTIME_STRING_LITERAL_KEY` together with an `isRuntimeStringLiteral` guard from `@formalang/ts/descriptor`.
- 22c549f: Add id-addressed structural edit scripts. `@formalang/ts/editor` exports the `EditScript` Effect Schema, `decodeEditScript`, `editScriptJsonSchema` for structured model output, `describeNodes` for the context a model or preview needs, and `applyEditScript`, which applies `replace`, `insert`, `delete`, `wrap`, `splice`, `unwrap`, `raise`, `move`, scope-aware `rename`, and `extract` operations atomically, keeps the author's layout, and returns the new source with a reconciled identity, a change list, and before and after text for each affected form. `TsLanguageHost` implements the optional `applyEditScript`, `describeNodes`, and `editScriptSchema` host methods.
- 5709d16: Make Forma an authoring language for Effect TypeScript programs. `@formalang/ts/mechanics` adds `elaborateEffectProgram` and `generateEffectProgram`, which read, project, check, and generate an Effect 4 module and report line and column diagnostics. It also adds `checkMechanicsDeclarations`, a checker over the portable mechanics IR. The checker verifies schemas, declared errors and requirements, exhaustive `match`, possible `catch`, non-failing finalizers, and layer completeness.
  
  The mechanics surface gains:
  
  - layers (`define-layer` with `:provides`/`:setup`/`:methods`, `layer-merge`, `layer-provide`, `layer-provide-merge`, `provide`);
  - Schema classes (`define-class`) and typed functions and constants (`(: f T) (define f ...)`);
  - zero-argument operations;
  - multi-clause and catch-all `catch`;
  - Effect combinators: `acquire-release`, `scoped`, `ensuring`, `all`, `for-each`, `race`, `fork`/`join`, `timeout`, `retry`, `map-error`, `option`, `result`, `config`, `decode`, `log`, and `Ref` operations;
  - streams;
  - value-level `match`;
  - a library of pure value functions;
  - `Option`, `Result`, `Ref`, `Fiber`, `Stream`, and function types.
  
  The generated module now uses Schema-backed data, `Schema.TaggedError` and `Schema.Class` classes, camelCase operation names, `undefined` for `Unit`, and Effect 4 call shapes. `generateMechanicsEffectSchemaModule` now emits Effect 4 call shapes: `Schema.Union([...])`, `Schema.Tuple([...])`, `Schema.Literals([...])`, and `Schema.optionalKey`. This changes the generated code: operation exports are camelCase (`always_fail` becomes `alwaysFail`), errors are classes, and conditions must be `Bool`.
- 30d7db4: Add `elaborateProgram` to `@formalang/ts/descriptor`. It elaborates a whole DSL source against a bootstrapped prelude and returns JSON payloads shaped as packageable declarations, with spans that include end lines and columns, plus structured diagnostics for parse errors, unknown or unsupported forms, duplicate declarations, missing identifiers and required slots, and construct failures. Also adds `elaborateProgramOrThrow`, `ElaborationFailure`, `formatDiagnostic`, `declarationDiagnostic`, `sourceLocator`, `toJsonValue`, and `isJsonRuntimeStringLiteral`. Engine and host diagnostics accept the new `"elaborate"` phase.
- 1e93832: Add slot affordances for editors. `formSlots` in `@formalang/ts/editor` finds the innermost descriptor-registered form at a position or node and reports its identifiers and slots: which are present (with their values' node ids and spans), empty, missing, or repeatable, the slot the position is in, keyword lists that name no slot, and an edit-script insertion with template text such as `(:trigger )` for each, so an editor can render placeholders such as `+ trigger`. `TsLanguageHost` implements the optional `formSlots` host method, using `define-form`s from the session's sources.
- d950a22: Add opt-in per-expression observation. `evaluate` and `evaluateInSession` accept `observe` and return `observations`: for each author-written expression that ran, its node id and span, evaluation count, last value, and any failure raised there, also when the evaluation fails. The VM gains an `OBSERVE` instruction emitted only for observed evaluations, the expander records the author-written origin of every rebuilt node (`sourceOriginsOf`) so values computed inside macro expansions map back to the call and its arguments, and the host bounds records, collection items, depth, and string length. In a session, `retainValues: "all"` gives each observed value a `valueRef`.
- 30d7db4: Add `@formalang/ts/ontology` with `elaborateOntology`, which turns the bundled ontology DSL into typed entity, relation, action, and query declarations (mirroring `preludes/ontology-ir.lisp`), parses field types, resolves entity references across sources, and reports unknown entities, unknown types, and duplicate fields at the referring declaration. `elaborateSources` elaborates several files as one program, and `toJsonValue` lowers reader nodes passed through by construct hooks, such as `(Ref Customer)` field types, to canonical runtime values instead of serializing raw syntax nodes.
- d47da26: Add an outline codec for structural editors. `sourceToOutline` in `@formalang/ts/syntax` reads source as rows in the style of indentation-sensitive Lisp (SRFI 119): a row's text holds the leading elements of its list and its children hold the rest, comments are rows, multi-line literals stay whole, and broken text becomes rows with errors instead of failing. `outlineToSource` prints rows line for line, reuses the base document's layout for unchanged rows so reading and printing a source with itself as base is exact, gives every printed row's node the row's id, and can comment out rows that do not read. `TsLanguageHost` implements the optional `sourceToOutline` and `outlineToSource` host methods.
- 33bb758: Add prelude-defined TypeScript emit hooks and a restricted typed form builder
  generator. Introduce the independent `http-api` prelude and public API for
  Effect 4 endpoints, groups, and checked handler operations, with generated
  TypeScript builders and HTTP conformance coverage.
- 1beb252: **Breaking:** Remove the superseded `@formalang/ts/elaboration` (`DSLRegistry` handlers) and `@formalang/ts/form` (red-tree form patterns) frameworks, `createDSLTypeProviderFromRegistry`, the unused reader combinators, and the `form`-registry semantic tokens. Descriptors are the one way to define forms; semantic tokens come from `@formalang/ts/analysis`.
- 4662c76: Add a symbol index for editors. `indexSymbols` in `@formalang/ts/editor` returns definitions and references with node ids and spans for one or more documents. It resolves programs after macro expansion, so definitions made by macros are found and macro temporaries are not, handles `define`, `fn`, `let`, `do!`, `match`, `catch`, types, typeclasses, services, and operations, and uses descriptors (including `define-form`s in the indexed documents) for domain forms. `findReferences` returns a symbol's definition and references. `TsLanguageHost` implements the optional `symbolIndex` and `findReferences` host methods, including a session's loaded sources.
- e10e2b5: Add stable node identity for structural editors. `@formalang/ts/syntax` exports `identifySyntax`, which gives every syntax node and line comment an id, and `reconcileSyntax`, which carries ids to a new version of a document: nodes keep their ids when edits happen elsewhere, when they are retyped in place, and when they move with identical tokens. The trivia-preserving lexer now turns unterminated strings and unexpected characters into error nodes instead of throwing, so `parse` always returns a tree. `TsLanguageHost` implements the new optional `identifySyntax` host method.
- 8a44902: **Breaking:** Reject calls with the wrong number of arguments instead of inferring implicit partial application. Arithmetic operators can be passed as binary function values with Int/Float result types, and builtin values are callable through variables and collection callbacks in both execution engines.
- 38b3da9: Add `generateTypeSchemas(sources)` under `/mechanics` and `forma schema <sources...> --out <dir> [--check]`. They generate deterministic Effect codecs, plain TypeScript types, and JSON Schema 2020-12 from explicit source bundles. The freshness check fails without writing stale output. Supported data shapes include refinements, nonempty lists, optional fields, unions, and recursion; unsupported wire encodings produce located diagnostics.
  
  Fix recursive standalone mechanics schemas with suspended references and explicit recursive types. Nonempty list metadata now produces `Schema.NonEmptyArray`. Existing mechanics signatures and Effect-operation `Unit = void` behavior remain unchanged; the new data-only build uses `Unit = null` and finite JSON numbers.
- 8a44902: Add typed expression holes (`?` and `?name`) with expected types, bounded visible-binding suggestions, structured diagnostics, and language-server replacement fixes. Checked runs reject incomplete programs; unchecked evaluation reports a located hole error. Leading-question-mark symbols are now reserved in executable expressions; quoted query data and descriptor syntax are unaffected.
- 8f8e14b: Validate source structure and module directives at load time, and commit prelude
  values and inferred types atomically. Add an optional typed `replSubmit` host
  operation that retains values, schemes, type registries, and sources only after
  successful evaluation. Session typechecks use retained schemes; loading reports
  `validate-and-store` through the version capability.
  
  Descriptor hooks and hosted helper type contracts remain pending the descriptor
  metacheck port; bootstrap continues to validate their structure.
- f5b3a0f: **Breaking:** Replace the previous authoring grammars with one canonical syntax
  for types, declarations, patterns, Effects, and forms (RFC 0001). Older source
  must be rewritten; no compatibility layer or automated migration is provided.
  `type` replaces `define-type` and `define-schema`, with records written
  `{:field T}`, `(Union :a :b)`, `(Tagged ...)`, and `(Option T)` for optional
  fields. Types use canonical names such as `String`, `Bool`, `Unit`, `List`, and
  `(Map String V)`; lowercase aliases and the `{a b}` set literal are removed.
  `error`, `class`, `service`, `layer`, `macro`, and `form` replace their
  `define-` forms, `(Effect A)` replaces `(Effect A [] [])`, `do!` binds with
  `[x e]` and `:let` instead of `<-`, and `Some`, `None`, `Ok`, and `Err` replace
  `some`, `none`, `success`, and `failure`. Ontology declarations use `entity`,
  `seed`, `attribute`, `query`, and `workspace`. Typed `form` definitions derive
  validation, bindings, projections, artifact contracts, completion, and
  formatting. Canonical artifact payloads change shape, and tagged wire values use
  the constructor name. `bootstrapFromFiles` moves from `@formalang/ts/descriptor`
  to the Node-only `@formalang/ts/node` entry point so browser entry points do not
  import the filesystem.
- f5b3a0f: Validate declaration payloads and contracts before packaging artifacts.
  `@formalang/ts/artifact` exports `emit`, `emitMany`, `emitBackends`,
  `artifactSummary`, `validateDeclarations`, a named `ArtifactValidatorRegistry`,
  and descriptor payload-contract checks. Invalid declarations return
  source-located diagnostics instead of being packaged, and packages hash
  sorted-key canonical payload JSON with SHA-256. `LanguageHost` gains optional
  `emit`, `emitMany`, `emitBackends`, and `artifactSummary` methods taking an
  `EmitRequest`.
- 535cd41: Replace npm-based Forma package discovery with offline `forma.json` manifests,
  `forma.lock` verification, and committed `vendor/<name>` sources or relative
  packages. Check the full dependency closure and report stale manifests, identity
  mismatches, and missing, extra, or edited package files before compiling.
- 7d1a3ab: Expose UI-free authoring helpers for capability reachability, REPL declaration
  merging and filtering, descriptor source spans, and outline source coordinates
  as `@formalang/ts/authoring`. The structural workbench moves to Foldworks;
  Forma keeps the language, host ABI, and source editor integrations.

### Patch Changes

- bece13a: Locate descriptor normalization and duplicate form diagnostics. Export typed errors with stable codes and field paths for invalid protocol generator, diagnostic catalog, and artifact validator registrations, and retain module/package-fetch for transport filesystem failures.
- 636d8e3: Locate unmatched and duplicate type signatures, reject incomplete match arms and List type applications before early traversal can crash, and report invalid module declaration names without exposing internal markers.
- a711c0e: Report invalid protocol manifest fields, missing names, and nonliteral values as typed diagnostics located at the authored prelude syntax.
- 95dbd22: Report malformed surface declarations, form applications, action operations, and type contracts as located diagnostics. Keep invalid authored hook results in the Effect failure channel, and expose `SurfaceInputError` with a stable code and field path for unsupported host-supplied syntax.
- 8a44902: Reduce typechecking allocations by caching scheme free variables and sharing schemes that are unaffected by a substitution, preserving inference results.
- 93e8642: Align the shared CodeMirror theme with Forma's green-black code panels and warm-paper light mode. Improve comment, gutter, and placeholder contrast and use a restrained default syntax palette without changing editing behavior or the optional syntax palettes.
- e44ffca: Expose form documentation examples as source strings on descriptors. Accept source strings or vectors of example programs without evaluating them or capturing their helper references. Document all bundled domain forms and check their examples in the repository checks.
- f5b3a0f: Generate Effect TypeScript from the shared operational-effect body IR, covering
  typed failures, service and operation calls, sequencing, and branching.
  Unsupported nodes now fail generation with an explicit error instead of
  producing incomplete output.
- 1317204: Declare Effect as a `^4.1.1` peer dependency so applications can share one
  compatible runtime across Forma libraries. Keep repository tests pinned to
  Effect 4.1.1.
- 0e2a593: Reject matches missing constructors of a closed tagged type in the kernel
  typechecker, matching the Effect checker's existing error behavior. Cover every
  constructor or add a final `_` arm. Duplicate-constructor and unreachable-arm
  diagnostics remain warnings.
  
  RFC 0019 stage-2 audit: the existing programs that change from warning to error
  are the three typecheck fixtures `match-non-exhaustive-warning`,
  `match-let-bound-non-exhaustive-warning`, and
  `match-let-alias-chain-non-exhaustive-warning` in `conformance/fixtures/typecheck`.
  Their historical fixture IDs are retained; their expectations now require an
  error and unsuccessful checking. Diagnostic messages, source spans, and inferred
  types are unchanged.
  
  The conformance suites, bundled-prelude checks, and example artifact corpus
  (58 sources, 548 declarations) pass without program repairs. No surface golden
  changes are needed (249 comparisons pass).
- d1cdfb1: Suggest nearby author-visible names for unbound symbols, bound candidate lists to five names, and offer an atomic source edit when the nearest name is unambiguous.
- d1cdfb1: Give runtime arity and step-limit failures readable messages and name directly bound functions in evaluator and VM arity diagnostics.
- d1cdfb1: Recover bindings from retired def and defn spellings during editor analysis, avoiding dependent unbound-symbol errors while retaining the spelling diagnostic.
- d1cdfb1: Report the engine version bundled from its package manifest and export a single host ABI version constant.
- 61a546a: Reuse the kernel macro prelude across host hook builtins objects. Form hook
  program expansion continues to use the existing per-expression cache, including
  helpers, constructors, scopes, checks, and projections.
- d1cdfb1: Correct the engine overview and Effect peer migration documentation.
- d1cdfb1: Forward spelling fixes for unbound form heads through workspace diagnostics and editor quick fixes. Share repeated host ABI JSON schemas through named definitions while preserving request and response constraints.
- 535cd41: Keep a host's diagnostics when it resumes a host call with `{ok: false}`. The
  failed evaluation's diagnostic now has the host's first code instead of
  `KernelTypeError`, and `details.hostDiagnostics` carries every diagnostic the
  host returned. `KernelTypeError` gains an optional `details` field that
  survives source tracing and VM stack traces.
- 8a44902: Report malformed form declarations, function parameter lists, type metadata, and service members as located diagnostics during module checking. Preserve source diagnostics raised while preparing compile-time definitions across check, run, and declarations commands.
- 1739e4c: Widen literals when they constrain unresolved inference variables so keyword comparisons and polymorphic calls inside lambdas accept Keyword fields. Preserve explicit literal and enum checks. Name missing fields and suggest nearby record keys, locate numeric argument errors at their argument, and report the check function, form, and missing holes when a shared descriptor check destructures undeclared holes.
- e44ffca: Format core declaration headers, bindings, conditionals, and branch pairs using conventional Lisp layouts. Preserve quotation using reader shorthand.
- e44ffca: Remove unused ViewSpec registry field-name and mechanism hints. Keep the seven adapter settings read by the existing registry API; hosted compilation and protocol conventions are unchanged.
- 8a44902: Run module graphs containing imported forms by reusing their elaborated declaration descriptors and projected IR without rerunning hooks. Preserve declared bindings at runtime and expand module macros in their defining scope.
- 8a44902: Resolve named record aliases recursively in form expression hole contracts, including lists, options, and generic aliases. Preserve nominal brands and tagged types, and report mismatched literal fields at their authored spans.
- dd124ba: Fix structural edits that fuse adjacent tokens or retain replaced descendants,
  outline whitespace and comment row identities, shared macro-template traces,
  current type syntax and quasiquote reference indexing, and retired syntax anchors.
- 09642e5: Keep author locations inside macro calls. The expander and the evaluator gave every node of a macro's expansion the call's location, including the arguments the author wrote, so a type error or runtime failure inside `(when ready (+ 1 "x"))` was reported on the whole call and expressions inside it were typed at the call's span. Arguments now keep their own source traces. A macro that expands into another macro call is located at the call the author wrote, instead of at an offset inside the prelude that defined the inner call.
- bb9ad6a: Analyze imported modules with caller-located types, retain partial editor types,
  and resolve definitions through named imports, namespaces, and re-exports while
  keeping private globals lexical. Imported VM closures now retain their defining
  compilation's global and builtin tables across calls.
- 30d7db4: Add the `meta/query-select-fields`, `meta/validate-query-select-fields`, and `view/compile-expr-record` meta builtins so `query` declarations and views with named queries construct from the bundled ontology preludes.
- 2016386: Keep imported macro names out of type annotations. A module that imported a
  macro named `->`, as `preludes/clojure.forma` re-exports from
  `preludes/kernel.forma`, could no longer write a function type: `(: total
  (-> Int Int))` resolved the arrow to the imported macro and failed with
  `Cannot unify Float -> Float with ->…<Int, Int>` at a span inside the
  library. Module resolution now leaves `macro` and `form` bindings alone in
  type position, where they can never be a type, so the annotation means what
  it says. Value, type, service, and error bindings resolve as before.
