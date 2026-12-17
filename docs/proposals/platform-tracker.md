# Forma platform PR tracker

**First milestone** — Replace one handwritten configuration builder with a generated SDK while preserving its public TypeScript contract and exact payloads. Keep the private consumer suite downstream. Use generic reproductions in Forma.

Baseline [#289](https://github.com/bjacobso/forma/pull/289) shared compiler preparation. [#290](https://github.com/bjacobso/forma/pull/290) merged at `6bf20aff` and checks selected pure helpers in isolation. Form bodies and calls between helpers still need work.

Check a box only after merge. Replace the card ID with its PR link when opened and record the reproducing command or test alongside it. Pick the first unblocked card in each track. Keep changes to the same compiler files sequential.

## Compiler and SDK

- [x] [#290](https://github.com/bjacobso/forma/pull/290) — Emit selected helpers from checked Core. Keep the selector opt-in.
- [x] [#292](https://github.com/bjacobso/forma/pull/292) **A · Differential gate** — Compare inline and selected-helper output to concrete elaboration. Cover all presence combinations for three optional fields, branch literals, falsy values, own-property omission and explicit rejection of unsupported folds. See [the fixture](../../packages/core/test/builder-differential.test.ts).
- [ ] [#293](https://github.com/bjacobso/forma/pull/293) **B · Check a call graph** — Use the program checker for calls between selected helpers. Reject a string passed to a Bool parameter at the authored argument with its helper path. Cover shadowing, shared dependencies, adapter precedence and concrete parity in [checked-helper.test.ts](../../packages/core/test/checked-helper.test.ts).
- [ ] [#294](https://github.com/bjacobso/forma/pull/294) **C · Compile complete form bodies** — Opt in with `checkedCoreForms` for required positional Bool and String inputs. Exercise a helper-free record and a call into a checked helper. Check literal inference and reject invalid calls in [checked-helper.test.ts](../../packages/core/test/checked-helper.test.ts).
- [ ] **D · Record and collection operations** — After C, migrate the compacting fold in A. Cover tuple destructuring, dynamic keys, nonmutation, record order, ordinary nil and explicit JSON null. Replace the rejection test with parity under the selected path. Keep a different unsupported expression as a negative control.
- [ ] **E · Consumer adoption** — After D and P1, run the downstream corpus individually and together. Report generation, strict compilation, direct and enclosing parity, skipped checks and adapters separately. Replace one handwritten implementation only when its cases pass. Record the deletion and rollback path.
- [ ] **F · Retire duplicate translation** — Inventory remaining callbacks, recursion, variants, syntax adapters and non-IR modes. Migrate one family per PR with a regression case. Remove redundant type-string parsing and syntax interpretation only after compatibility is demonstrated. Review any default switch separately.

## Independent tracks

- [ ] **P1 · Packed consumer** — Install the public tarball in a clean project. Load ordered in-memory preludes and Markdown in Node and a browser. Check cross-file navigation, original ranges, a prose-only diff, generated SDK compilation and detached IR validation scope. Record missing APIs before adding exports.
- [ ] **P2 · Contract consistency** — After P1, compare generated schemas, raw builders and detached checks on a refined value, recursive union, optional JSON and malformed file reference. Share resolution where those consumers make the same decision. Keep source-only checks explicit.
- [ ] **R1 · Cleanup decision** — Inventory the optional MetaKit demo, worker, package and catalog references. If retired, remove them together with site and diagnostics checks. No extraction project or API commitments.
- [ ] **R2 · Domain coupling** — Audit embedded domain preludes, validator defaults and import-time Effect library registration. Test two isolated hosts and preserve supported imports before relocating any integration.

## Run the first gate

From a clean checkout with Node 24 and pnpm 10.20, run these commands.

```sh
pnpm install --frozen-lockfile
pnpm turbo build --filter=@forma-language/forma --filter=@forma-language/prelude-workflow-laws
pnpm --filter @forma-language/core typecheck
pnpm --filter @forma-language/core exec vitest run \
  test/builder-differential.test.ts test/checked-helper.test.ts \
  test/effect-sdk.test.ts test/form-builders.test.ts test/builder-examples.test.ts
```

The fixture exercises eight authored cases through two compiler configurations and four output paths. The test runner preserves explicit undefined properties across the process boundary. Only the decode path intentionally round-trips through JSON. This is a focused regression gate. It establishes neither whole-program checking nor equivalence for an entire consumer prelude.

For each PR record the base revision, scope, tests run, first unsupported case and what remains unchecked. Run `pnpm check` for integration and the site checks for website changes.
