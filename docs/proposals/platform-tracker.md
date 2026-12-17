# Forma platform PR tracker

**First milestone** — Change one rule in Markdown, compile in a browser, show the affected declarations, replay a concrete behavioral difference and generate a strictly typed SDK from the same prelude. Keep the private corpus downstream and generic reproductions here.

Baseline [#289](https://github.com/bjacobso/forma/pull/289) shared compiler preparation. [#290](https://github.com/bjacobso/forma/pull/290) merged at `6bf20aff` and checks selected pure helpers in isolation. Form bodies and calls between helpers still need work.

Check a box only after merge. Keep compiler and consumer adoption in one sequence. Review the evidence before opening the next compiler change.

## Compiler and SDK

- [x] [#290](https://github.com/bjacobso/forma/pull/290) — Emit selected helpers from checked Core. Keep the selector opt-in.
- [x] [#292](https://github.com/bjacobso/forma/pull/292) **A · Differential gate** — Compare inline and selected-helper output to concrete elaboration. Cover all presence combinations for three optional fields, branch literals, falsy values, own-property omission and explicit rejection of unsupported folds. See [the fixture](../../packages/core/test/builder-differential.test.ts).
- [ ] [#293](https://github.com/bjacobso/forma/pull/293) **B · Check a call graph** — Use the program checker for calls between selected helpers. Reject a string passed to a Bool parameter at the authored argument with its helper path. Cover shadowing, shared dependencies, adapter precedence and concrete parity in [checked-helper.test.ts](../../packages/core/test/checked-helper.test.ts).
- [ ] [#294](https://github.com/bjacobso/forma/pull/294) **C · Compile complete form bodies** — Opt in with `checkedCoreForms` for required positional Bool and String inputs. Exercise a helper-free record and a call into a checked helper. Check literal inference and reject invalid calls in [checked-helper.test.ts](../../packages/core/test/checked-helper.test.ts).
- [ ] [#295](https://github.com/bjacobso/forma/pull/295) **D · Checked record folds** — Test the compacting helper across three modes, including dynamic writes and ordered keys. Reject accumulator reads. Track opaque Syntax inputs separately because a runtime record check cannot establish their shape at compile time.
- [ ] **E · Consumer adoption** — One downstream PR delegates a handwritten experimental facade to a generated builder on the published release. The main DSL is unchanged. Review signature changes, skipped checks and invalid inputs. Count direct and enclosing cases separately.
- [ ] **F · Collection projections** — Let TypeScript project tuple slots, element and field types and infer all writes in an empty-record reduction. Exercise comma-containing literals, both branches of a write, empty inputs and opaque values in the differential fixture. Check generated modules in both default and selected-helper modes.

### What still uses the original generator

| Area | Remaining responsibility |
| --- | --- |
| Callbacks | `projectIRCode` still translates map, filter and mapcat bodies and adapts named callbacks. |
| Recursion | `ensureRecursiveHelperEmitted` still emits private helpers with conservative return inference. |
| Variants | The builder layout and method emitter still select signatures and dispatch. |
| Syntax and adapters | Host adapters still interpret syntax. Runtime guards check only the shape needed for an operation. |
| Other output modes | Source expression emission stays separate from IR lowering. |

Keep the checked path opt-in. Require a consumer failure or a demonstrated deletion with differential coverage before moving another family.

## Consumer gate before further compiler migration

- [ ] **P1 · Packed consumer** — Install the public tarball in a clean project. Load ordered in-memory preludes and Markdown in Node and a browser. Check cross-file navigation, original ranges, a prose-only diff, generated SDK compilation and detached IR validation scope. Record missing APIs before adding exports.
- [ ] **Review one change** — Compare the original and edited predicates against a witness in the consumer's evaluator. Show the before and after values alongside the dependency diff. Report unsupported or inconclusive results. Record which handwritten implementation, if any, can now be retired.
- [ ] **R1 · Cleanup decision** — Inventory the optional MetaKit demo, worker, package and catalog references. If retired, remove them together with site and diagnostics checks. No extraction project or API commitments.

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

The fixture exercises eight authored cases through three compiler configurations and four output paths. Only the decode path intentionally round-trips through JSON. The fixture tests the supported fragment and does not establish whole-program equivalence.

For each PR record the base revision, scope, tests run, first unsupported case and what remains unchecked. Run `pnpm check` for integration and the site checks for website changes.

## Stack review

- [ ] [#297](https://github.com/bjacobso/forma/pull/297) **Composition** — Pass a mixed record literal from a checked form to a checked fold. Reject field-specific assumptions. The checked-helper corpus uses ordinary form bodies and cannot establish this result.
- [ ] **Key identity** — Compare keyword and string keys through direct entry copies against concrete JSON. Test membership separately from field names.

F removes collection type parsers only. The ordinary translator remains the default. The checked fold recognizes one write-only shape without a macro expansion pass.

A downstream probe selected each of 58 forms individually with
`checkedCoreForms: [name]` in addition to the selected helpers. All 58
stopped at the required positional Bool/String guard before body checking.
No checked-form compilation or parity result follows from the helper run.
Choose a real input signature as the next fixture before expanding the
checked fragment.
