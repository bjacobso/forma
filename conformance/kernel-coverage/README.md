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
with `lowerProgram`, inferred with `checkLoweredProgram` (which applies the
final HM substitution to `nodeTypes` automatically), elaborated with
`elaborateToKernelModule(checked.core, { nodeTypes: checked.nodeTypes })`, and
checked independently by `checkKernelModule`.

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

### Remaining rejections (16 / 95)

| Category | Count | Meaning | What would close it |
| --- | ---: | --- | --- |
| `typeclass-and-instance` | 10 | `DefClass` and `Instance` declarations and calls to typeclass methods (`eq`, `show`, `fmap`, `compare`). The kernel refuses to silently skip unchecked instance bodies or synthesize untrusted method externals. Note: 9 of these 10 call a typeclass method (`eq`, `show`, `fmap`, `compare`), which additionally produces `kernel/unbound-var` and `kernel/type-mismatch` under the fail-closed kernel (and fails `forma check --kernel` rather than warning, because those codes are disagreement codes, not coverage gaps). Ground constraints with no matching instance are now rejected by the HM checker (`typecheck/missing-instance`), so all 10 remaining entries are valid programs awaiting kernel dictionary elaboration. | Quantify method-local type variables and elaborate typeclass dictionaries/instance witnesses into checked kernel terms (plus update Stage 1 lie test X21). |
| `dsl-form` | 5 | Hook-typed `DSLForm` expressions (`:check-fn` / `:infer-fn`) whose hooks return a claimed type without producing an elaborated kernel proof term (e.g. `expected-echo`, `literal-type`, `checked-bool`, `inferred-type`). Purely declarative slot-only forms now elaborate to checked `Declare` terms. | Have form hooks emit elaborated core terms (or checked IR records) that lower into verified `KernelTerm`s instead of returning raw type claims. |
| `form-declaration` | 1 | Top-level `(form ...)` declarations (`FormDecl`), which `lowerProgram` currently drops to an empty `CTypeDef(source: "form")` without lowering `:check` hooks or IR bodies. | Lower and typecheck `(form ...)` hook and IR projection bodies into `CoreExpr` and verify them in `KernelModule`. |

### Closed in RFC 0038 Stage 2–3 elaboration (0 rejections remaining)

| Category | Closed | How it was closed |
| --- | ---: | --- |
| `unsupported-literal` | 4 | Added checked `KKeyword` type, `KLiteral("keyword", ...)` singleton keyword types, and `Keyword` literal term to `packages/core/src/kernel/` (while keeping record field labels on `Field`/`Record`), and updated Stage 1 lie X20 to assert `kernel/type-mismatch` on a forged keyword type. |
| `missing-node-type` | 4 | Beta-reduced immediately applied lambdas recover explicit parameter types from call-site arguments in `elaborate-kernel.ts`. |
| `unsupported-pattern` | 4 | Irrefutable `PData` map/vector patterns and nested record patterns inside constructors desugar into explicit `Let` + `Field` / `nth` / `rest` terms, with Int-to-Float widening via `__float`. |
| `signature-skolem-mismatch` | 4 | `buildSkolemToVarMap` aligns rigid signature skolems in signed `Def` bodies with the declaration's quantified `KVar`s without touching existential GADT skolems. |
| `polymorphic-instantiation` | 3 | Added hygienic `Let.tvars` generalization in the kernel and per-call-site `KForall` + `typeArgs` instantiation for polymorphic builtins (`reverse`, `=`, `conj`, `concat`, `reduce`, `nth`, `map`, etc.). |
| `polymorphic-numeric-constraint` | 2 | Elaborates `$Numeric`-constrained functions to explicit dictionary record parameters and call sites to concrete `Int`/`Float` dictionary records checked as ordinary records and applications. |
| `unchecked-collection-builtin` | 2 | Closed-record `merge` and `select-keys` desugar directly to `Let` + `Record` + `Field` terms. |
| `optional-coercion-and-builtin-adt` | 2 | Registered fixed builtin `Option`/`Result` ADTs (`KERNEL_BUILTIN_TYPE_DECLS`) in the kernel and elaborated `Optional<T>` record fields to explicit `Some`/`None` constructors. |
| `literal-union-subtyping` | 1 | Added checked `KLiteral`, `KUnion`, and `InjectUnion` to the kernel and inserted explicit injections during elaboration. |
| `variadic-lambda` | 1 | Desugared `& rest` lambdas to explicit `List<T>` parameters and packed trailing call arguments into kernel `List` terms. |
| `layer-and-effect-lifting` | 1 | Added checked `KLayerDecl` (verifying method signatures, completeness, errors, and requirements against `KServiceDecl`) and explicit `Pure` lifting on pure branches of effectful `If` expressions. |

## CLI `--kernel` parity

`packages/host/test/kernel-cli.test.ts` runs the opt-in experimental
`forma check --kernel` path (`verifyCapturedKernelUnits` and, for all
file-module-resolvable fixtures, `checkFileWithKernel`) over the same 95-fixture
corpus and verifies that emitted `kernel/*` diagnostic codes match
`known-rejections.json` with zero drift. Under `--kernel`,
`kernel/unsupported-construct` is reported as a coverage-gap warning (exit 0),
while all other `kernel/*` codes are reported as disagreement errors (exit 1).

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
