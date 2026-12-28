# Trusted kernel coverage expectations

`known-rejections.json` records every cleanly-checking fixture in the corpus
that the fail-closed trusted core kernel (`packages/core/src/kernel/`) does not
currently accept, along with its kernel diagnostic codes, gap category, and
per-folder totals.

## Corpus and pipeline

`packages/core/test/kernel/coverage.test.ts` walks every `.lisp` file under:

- `conformance/fixtures`
- `conformance/operational-effects`
- `conformance/thesis-gate` (concatenating `conformance/thesis-gate/prelude.lisp` when standalone checking needs the thesis-gate form descriptors)
- `conformance/numeric`
- `conformance/row-operations`
- `examples/targets`
- `docs/snippets/home`

Files that the normal checker (`Engine.typecheck`) rejects with an error are
excluded from the denominator. Every remaining cleanly-checking file is lowered
with `lowerProgram`, inferred with `checkLoweredProgram`, elaborated with
`elaborateToKernelModule(core, checked)` (which applies `checked.subst` to
`nodeTypes`), and checked independently by `checkKernelModule`.

The test enforces three invariants:

1. No accepted fixture relies on an external outside `KERNEL_BUILTINS` or with
   a type that is not a valid instance of its fixed builtin signature.
2. Bidirectional regression and progress check against `known-rejections.json`:
   - Any cleanly-checking fixture that fails the kernel and is **not** listed in
     `known-rejections.json` fails the test (prevents silent regressions).
   - Any fixture listed in `known-rejections.json` that **now passes** the
     kernel fails the test with instructions to remove it from the list (so
     coverage progress is recorded explicitly).
   - Recorded diagnostic codes and per-folder counts must match the live run.
3. Every diagnostic code listed in `known-rejections.json` is registered in
   `builtinDiagnosticCatalog`.

## Gap categories

| Category | Meaning | What would close it |
| --- | --- | --- |
| `typeclass-and-instance` | `DefClass` and `Instance` declarations and calls to typeclass methods (`eq`, `show`, `fmap`, `compare`). The kernel refuses to silently skip unchecked instance bodies or synthesize untrusted method externals. | Elaborate typeclasses and instances into explicit dictionary records and dictionary-passing terms in `elaborate-kernel.ts` so every instance method body is checked as a regular kernel function. |
| `dsl-form` | Descriptor-defined `DSLForm` expressions whose `:check` / `:infer` hooks currently produce no kernel proof term. | Have form elaborators emit core terms (or checked IR projections) that lower into `KernelTerm`s instead of leaving opaque `DSLForm` nodes. |
| `form-declaration` | Top-level `(form ...)` declarations (`FormDecl`) carrying unchecked compile-time hooks. | Elaborate and verify form hook and projection bodies in the kernel core IR. |
| `missing-node-type` | Expressions where HM inference does not record a type for a lowered parameter or beta-reduced lambda node (`fn` destructuring placeholders, immediately applied lambdas). | Record solved parameter and lambda types in `nodeTypes` during HM inference (or lower immediately applied lambdas to `Let` before `CoreExpr` reaches elaboration). |
| `unsupported-literal` | Keyword literals (`LKeyword`), which are not part of the kernel core literal set and are no longer erased to `Unit`. | Add a `Keyword` literal and singleton/keyword type representation to `KernelType` and `KernelTerm`. |
| `unsupported-pattern` | `PData` match patterns produced by `let` map/vector destructuring and nested record patterns inside tagged constructors. | Desugar `PData` patterns into explicit `Let` + `Field` / `nth` projections (or add structured record/list patterns to `KernelPattern`) with pattern binders placed in `localScope`. |
| `signature-skolem-mismatch` | Explicitly polymorphic definitions (`(: f (-> a ...))`) where `nodeTypes` records a fresh type variable `tN` on the `Def` while the lambda parameter carries the rigid skolem `#a`. | Unify the declaration's quantified `tvars` with the skolem names used inside its body during elaboration (renaming `#a` to the declaration's `KVar`). |
| `polymorphic-instantiation` | Generalized `define` / `let` bindings and polymorphic builtins (`reverse`, `=`, `conj`, `concat`) instantiated at multiple concrete types in one module. | Support `KForall` bindings on `Let`, emit explicit `typeArgs` at polymorphic call sites, and allow polymorphic builtins to be instantiated per call site via `typeArgs` rather than a single monomorphic entry in `externals`. |
| `polymorphic-numeric-constraint` | Functions whose parameter remains a `$Numeric`-constrained variable (`t0`, `t1`) passed to `+` without a concrete `Int` or `Float` specialization. | Either default/monomorphize numeric parameters during elaboration or model `$Numeric` dictionaries explicitly in the kernel. |
| `unchecked-collection-builtin` | Record/map operations (`merge`, `select-keys`) typed by special-case rules in `infer-collections.ts` rather than `builtinScheme`. | Elaborate closed-record `merge` and `select-keys` into explicit `Record` + `Field` terms (which the kernel already checks), or add closed kernel rules for record operations. |
| `optional-coercion-and-builtin-adt` | Implicit `Option<T>` / `Optional<T>` field coercions and pattern matching on builtin `Some` / `None` constructors without a module `KTypeDecl`. | Register builtin `Option` / `Result` ADT declarations in the kernel environment and insert explicit coercions during elaboration. |
| `literal-union-subtyping` | String literals checked against a literal `Union<...>` type. | Add literal types and union introduction/elimination rules (or explicit injections) to the kernel. |
| `variadic-lambda` | Functions with `& rest` parameters (`CLam.restParam`). | Desugar variadic functions to explicit list-taking functions at elaboration time, or model rest parameters in `KernelTerm`. |
| `layer-and-effect-lifting` | `DefLayer` declarations (currently rejected as `KUnsupportedDecl`) and `if` expressions combining a pure branch with an `Effect` branch. | Elaborate `DefLayer` service method implementations as checked kernel declarations and insert explicit `Pure` lifting on pure branches during elaboration. |

## How to update `known-rejections.json`

There is no auto-overwrite script; edit `known-rejections.json` deliberately and
review the diff whenever kernel coverage changes:

1. Run the coverage test:
   ```sh
   pnpm --filter @forma-language/core exec vitest run test/kernel/coverage.test.ts
   ```
2. When a previously rejected fixture now passes, remove its entry from
   `rejections` and update the corresponding folder counts and `totals`.
3. If a new valid fixture is added to the corpus and exercises an unmodeled gap,
   add a sorted entry under `rejections` with its exact diagnostic codes, gap
   category, and short note, and update `folders` and `totals`.
4. Update the gap table above if a new category is introduced or an existing
   category reaches zero fixtures.
