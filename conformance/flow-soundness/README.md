# Information-flow and linearity soundness conformance suite

> **Status: experimental — not a security boundary.**
> Forma's information-flow pass (`packages/core/src/type/info-flow.ts`) and
> linear/affine pass (`packages/core/src/type/linearity.ts`) are experimental
> static analyses and **must not** be relied upon as a security or resource-safety
> boundary today. RFC 0039 Stage 1 (2026-12-28) made both checks reachable through
> `forma check`, `Modules.checkModuleGraph`, host `Engine.typecheck`, and
> `forma build --target effect-ts`. RFC 0039 Stage 2 (2026-12-29) closed all 20
> unambiguous leaks and both over-strict safe twins across all three check paths,
> leaving **4 `known-leak`** cases (all blocked on the undecided unlabelled-sink
> policy) and **1 `unclear`** case (`l04`) pending Stages 3–4 (unlabelled sinks,
> explicit `Dynamic`, automatic `forma-journal/v1` redaction, and kernel
> integration).

This directory pins the current observed behavior of both passes and tracks
each known soundness, precision, and reachability gap in machine-readable form
so fixes cannot go unrecorded and working checks cannot silently regress.

See [RFC 0039: Information-flow and linearity soundness](../../docs/rfcs/0039-flow-and-linearity-soundness.md)
for the root-cause analysis, Stage 2 rules, and staged remediation plan.

## Layout

- `baseline/` — 6 baseline programs (`b1`–`b6`) exercising documented direct
  leaks, declassification, implicit flow, single use, double consumption, and
  dropped linear bindings.
- `flow/` — 29 adversarial information-flow programs (`f01`–`f20`, Stage 2
  reject fixtures `f21`, `f23`, `f25`, `f27`, `f29`, and deep-chain / recursion
  reject fixtures `f43`, `f45`, `f47`, `f49`) and 22 safe control/valid programs
  (`f15-twin-safe`, Stage 2 near-miss accept fixtures `f22`, `f24`, `f26`, `f28`,
  `f30`, realistic non-adversarial programs `f31`–`f42`, and deep-chain /
  recursion safe twins `f44`, `f46`, `f48`, `f50`).
- `linearity/` — 21 adversarial linearity programs (`l01`–`l14`, Stage 2 reject
  fixtures `l15`, `l17`, `l19`, `l21`, `l23`, and deep polymorphic chain reject
  fixtures `l36`, `l38`) and 18 safe control/valid programs (`l07-twin-safe`,
  Stage 2 near-miss accept fixtures `l16`, `l18`, `l20`, `l22`, `l24`, realistic
  non-adversarial programs `l25`–`l34`, and deep polymorphic chain safe twins
  `l35`, `l37`).
- `expectations.json` — recorded expectation, current observed behavior,
  classification, gap category, confirmed source location, and open design
  questions for every fixture, plus the module-resolver reachability gap.

The suite is executed by `packages/core/test/flow-soundness.test.ts` through
`Type.inferSource` (the library path), `Modules.resolveModuleGraph` +
`Modules.checkModuleGraph` (the file-module path), and `Engine.typecheck` (the
host path), asserting that all 96 fixtures agree across all three paths. For
`flow/f08-host-call-journal.lisp`, the tests pass the `send-public : String -> Bool`
host builtin through `builtinScheme` / `ModuleCoreOptions.bindings` /
`hostBuiltins` (the same mechanism `Engine.typecheck` uses for host builtins;
bare `inferSource` without host builtins reports `send-public` as unbound).
End-to-end CLI checks (`forma check` on all 6 baselines, `forma run` on `b4`,
and `forma build --target effect-ts` on `b1`/`b2`) live in
`packages/host/test/flow-cli.test.ts`.

Run the suite with:

```sh
pnpm --filter @forma-language/core exec vitest run test/flow-soundness.test.ts
```

## Current counts

### By classification

| Classification | Total | Baseline (6) | Adversarial (50) | Safe twins (40) | Fixtures |
| --- | ---: | ---: | ---: | ---: | --- |
| `sound` | 91 | 6 | 45 | 40 | `b1`–`b6`; `f01`–`f06`, `f11`–`f50` (incl. `f15-twin-safe`); `l01`–`l03`, `l05`–`l38` (incl. `l07-twin-safe`) |
| `known-leak` | 4 | 0 | 4 | 0 | `f07`, `f08`, `f09`, `f10` |
| `known-over-strict` | 0 | 0 | 0 | 0 | — |
| `unclear` | 1 | 0 | 1 | 0 | `l04` |
| **Total** | **96** | **6** | **50** | **40** | |

Across the original 34 adversarial audit programs, **29 / 34** are now `sound`
(all 20 unambiguous leaks closed, plus the 9 previously sound cases), **0 / 2**
safe twins are over-strict, **4** remain `known-leak` (`f07`–`f10`, all
depending on the undecided unlabelled-sink design question in
`expectations.json`), and **1** remains `unclear` (`l04`).

### By gap category (5 remaining non-sound fixtures)

`*` marks the 4 `known-leak` cases that depend on the unlabelled-sink design
question.

| Gap category | Count | Classification | Pass | Fixtures |
| --- | ---: | --- | --- | --- |
| `unlabelled-sink` | 3 | `known-leak` | info-flow | `f07`\*, `f09`\*, `f10`\* |
| `journal-host-sink` | 1 | `known-leak` | info-flow | `f08`\* |
| `pure-runtime-trap-before-consume` | 1 | `unclear` | linearity | `l04` |
| **Total** | **5** | | | |

### CLI / module-resolver reachability gap

`expectations.json` tracks 2 entries under `cliReachabilityGap`, both
marked `status: "fixed"` in RFC 0039 Stage 1 (2026-12-28):

- `baseline/b1-direct-leak.lisp` (`info-flow`): fixed — `Modules.resolveModuleGraph`,
  `Modules.checkModuleGraph`, host `Engine.typecheck`, and `forma check` now
  recognize `lattice` and `Classified` and report `flow/level-violation` at
  `nurse.ssn`.
- `baseline/b3-linear-twice.lisp` (`linearity`): fixed — `Modules.resolveModuleGraph`,
  `Modules.checkModuleGraph`, host `Engine.typecheck`, and `forma check` now
  parse `:linear`/`:affine` qualifiers on `type` declarations and report
  `linear/already-consumed` at the second `tok`.

## Two-directional test contract and reclassifying after a fix

`packages/core/test/flow-soundness.test.ts` fails in **both** directions:

- **Sound cases** (`classification: "sound"`) are ordinary regression tests:
  accepting a sound reject case, rejecting a sound accept case, or losing an
  expected `flow/*` or `linear/*` diagnostic code fails the test.
- **Known gaps** (`known-leak`, `known-over-strict`, `unclear`, and
  `cliReachabilityGap` entries with `status: "known-gap"`) fail as soon as the
  checker's behavior changes, prompting the author to verify and record the fix.

When a fix lands:

1. Run `pnpm --filter @forma-language/core exec vitest run test/flow-soundness.test.ts`
   and inspect the failing cases and their diagnostic codes.
2. Verify that each newly rejected `known-leak` is rejected for the intended
   `flow/*` or `linear/*` reason (not an unrelated parse or type error).
3. Update `conformance/flow-soundness/expectations.json`:
   - For a fixed `known-leak`: set `classification` to `"sound"`,
     `currentBehavior` to `"reject"`, `expectedDiagnosticCodes` to the
     expected diagnostic code(s), and `gapCategory` and `sourceLocation` to
     `null` (and `designQuestion` to `null` once resolved).
   - For a fixed `known-over-strict` twin: set `classification` to `"sound"`,
     `currentBehavior` to `"accept"`, `expectedDiagnosticCodes` to `[]`, and
     `gapCategory` and `sourceLocation` to `null`.
   - For a resolved `unclear` case: set `soundExpect` to `"accept"` or
     `"reject"`, update `classification`, `currentBehavior`, and diagnostic
     codes accordingly.
   - For a fixed `cliReachabilityGap` entry: set its `status` to `"fixed"`.
4. Update the count tables in this `README.md` to match `expectations.json`.
5. Re-run the test suite to confirm every case passes under its new
   classification.

## Scope limits

- This suite checks the library `Type.inferSource` path, the module path
  (`Modules.resolveModuleGraph` + `Modules.checkModuleGraph`), host
  `Engine.typecheck`, and baseline `generateEffectProgram` / CLI commands. It
  does not execute Effect programs or verify `forma-journal/v1` redaction.
- Typestate `:returns`, non-chain lattices, and full `:affine` adversarial
  coverage remain unaudited beyond the targeted Stage 2 fixtures (`l18`, `l23`).
