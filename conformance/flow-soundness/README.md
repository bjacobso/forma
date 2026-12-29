# Information-flow and linearity soundness conformance suite

> **Status: experimental — not a security boundary.**
> Forma's information-flow pass (`packages/core/src/type/info-flow.ts`) and
> linear/affine pass (`packages/core/src/type/linearity.ts`) are experimental
> static analyses and **must not** be relied upon as a security or resource-safety
> boundary today. RFC 0039 Stage 1 made both checks reachable through
> `forma check`, `Modules.checkModuleGraph`, host `Engine.typecheck`, and
> `forma build --target effect-ts` without changing either pass's soundness rules:
> across both the library `Type.inferSource` path and the module path, the passes
> still accept 25 of 34 adversarial programs (24 recorded as `known-leak`, 1 as
> `unclear`) and reject 2 safe control twins (`known-over-strict`).

This directory pins the current observed behavior of both passes and tracks
each known soundness, precision, and reachability gap in machine-readable form
so fixes cannot go unrecorded and working checks cannot silently regress.

See [RFC 0039: Information-flow and linearity soundness](../../docs/rfcs/0039-flow-and-linearity-soundness.md)
for the root-cause analysis and staged remediation plan.

## Layout

- `baseline/` — 6 baseline programs (`b1`–`b6`) exercising documented direct
  leaks, declassification, implicit flow, single use, double consumption, and
  dropped linear bindings.
- `flow/` — 20 adversarial information-flow programs (`f01`–`f20`) plus 1 safe
  control twin (`f15-twin-safe.lisp`) that is currently rejected over-strictly.
- `linearity/` — 14 adversarial linearity programs (`l01`–`l14`) plus 1 safe
  control twin (`l07-twin-safe.lisp`) that is currently rejected over-strictly.
- `expectations.json` — recorded expectation, current observed behavior,
  classification, gap category, confirmed source location, and open design
  questions for every fixture, plus the module-resolver reachability gap.

The suite is executed by `packages/core/test/flow-soundness.test.ts` through
`Type.inferSource` (the library path), `Modules.resolveModuleGraph` +
`Modules.checkModuleGraph` (the file-module path), and `Engine.typecheck` (the
host path), asserting that all 42 fixtures agree across all three paths. For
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

| Classification | Total | Baseline (6) | Adversarial (34) | Safe twins (2) | Fixtures |
| --- | ---: | ---: | ---: | ---: | --- |
| `sound` | 15 | 6 | 9 | 0 | `b1`–`b6`; `f04`, `f11`, `f15`, `f16`, `f19`, `f20`; `l07`, `l12`, `l14` |
| `known-leak` | 24 | 0 | 24 | 0 | `f01`–`f03`, `f05`–`f10`, `f12`–`f14`, `f17`–`f18`; `l01`–`l03`, `l05`–`l06`, `l08`–`l11`, `l13` |
| `known-over-strict` | 2 | 0 | 0 | 2 | `f15-twin-safe`, `l07-twin-safe` |
| `unclear` | 1 | 0 | 1 | 0 | `l04` |
| **Total** | **42** | **6** | **34** | **2** | |

Of the 24 `known-leak` cases, **20** are unambiguous leaks (classified data
reaches an explicitly labelled `Public` sink, or a `:linear` resource is
duplicated or dropped) and **4** (`f07`, `f08`, `f09`, `f10`) depend on an
undecided design question recorded in `expectations.json`: whether unlabelled
sinks (plain `String` parameters, host builtins, uncaught failure payloads, and
top-level program results) are public (bottom) or trusted.

### By gap category (27 non-sound fixtures)

`*` marks the 4 `known-leak` cases that depend on the unlabelled-sink design
question.

| Gap category | Count | Classification | Pass | Fixtures |
| --- | ---: | --- | --- | --- |
| `failure-channel-untracked` | 6 | `known-leak` | info-flow (4), linearity (2) | `f01`, `f02`, `f03`, `f09`\*, `l05`, `l06` |
| `linear-value-at-type-variable` | 4 | `known-leak` | linearity | `l01`, `l02`, `l08`, `l09` |
| `label-lost-at-annotated-boundary` | 2 | `known-leak` | info-flow | `f05`, `f06` |
| `label-lost-at-higher-order-boundary` | 2 | `known-leak` | info-flow | `f12`, `f13` |
| `unlabelled-sink` | 2 | `known-leak` | info-flow | `f07`\*, `f10`\* |
| `pattern-binding-untracked` | 2 | `known-leak` | linearity | `l10`, `l11` |
| `container-loses-field-map` | 1 | `known-leak` | info-flow | `f14` |
| `mutable-ref-untracked` | 1 | `known-leak` | info-flow | `f17` |
| `layer-method-untracked` | 1 | `known-leak` | info-flow | `f18` |
| `journal-host-sink` | 1 | `known-leak` | info-flow | `f08`\* |
| `linear-value-at-top-level` | 1 | `known-leak` | linearity | `l03` |
| `linear-value-via-unknown` | 1 | `known-leak` | linearity | `l13` |
| `pure-runtime-trap-before-consume` | 1 | `unclear` | linearity | `l04` |
| `over-strict-vector-destructuring` | 1 | `known-over-strict` | info-flow | `f15-twin-safe` |
| `over-strict-record-field-consumption` | 1 | `known-over-strict` | linearity | `l07-twin-safe` |
| **Total** | **27** | | | |

### CLI / module-resolver reachability gap

`expectations.json` tracks 2 entries under `cliReachabilityGap`, both now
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
- `:affine` types, typestate `:returns`, and non-chain lattices are not covered
  in the adversarial suite and remain unaudited.
