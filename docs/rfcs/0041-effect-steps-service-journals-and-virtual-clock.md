# RFC 0041: Named Steps, Effect Service-Call Journals, Step Pre-Fills, Parked Outcomes, and Virtual Clock

| | |
| --- | --- |
| Status | Implemented for the in-process Effect interpreter and `forma test`; generated Effect TypeScript adapters (`{ tests: true }`, replay/park layers) and external durable runtimes remain proposed |
| Created | 2026-12-30 |
| Related | [RFC 0003](./0003-direct-style-effects.md), [RFC 0014](./0014-local-providers.md), [RFC 0015](./0015-tests-in-forma.md), [RFC 0016](./0016-host-call-journals.md), [RFC 0027](./0027-contract-evolution.md) |
| Scope | Named step identity (`step`), `forma-journal/v1` extensions for Effect service calls, typed step pre-fills in `handle`, structured parked outcomes without continuation capture, and a virtual clock for Effect tests |
| Direction | Effect mocks, step mocks, replay, parking, and virtual time share one mechanism: named steps whose service-call outcomes come from a live handler, a typed pre-fill, or a `forma-journal/v1` journal |

## Summary

Effect operations frequently model multi-step automations: load state, wait hours
or days, reload state, and act if still required. Testing those operations in
Forma requires four capabilities that compose cleanly without turning Forma into
a durable workflow runtime:

1. **Named steps (`(step :name body...)`)** with stable `{ name, occurrence }`
   identity across loops and retries, independent of unrelated edits.
2. **Service-call journals** extending `forma-journal/v1` so recording writes
   one entry per service call (and clock read/sleep), and replay reproduces the
   run with zero handler work or reports a located `journal/diverged` error.
3. **Typed step pre-fills (`(step :name [occurrence] outcome)` in `handle`)**
   that fix one step's value or declared error while other steps run live,
   type-checked against the step's output type and declared error set.
4. **Structured parked outcomes (`park` + `run-parkable`)** that let a wait
   handler (for `sleep` or an event service) end a run early with
   `exit: "parked"` carrying the journal so far and what the run is waiting
   for—resumed later by replaying that journal and continuing live, with no
   continuation serialization.
5. **A virtual clock** under `forma test` so `sleep`, `timeout`, `retry`
   schedules, and `clock-now` never wait in real time, with explicit
   `clock-advance` / `clock-set` controls when a test observes intermediate
   deadlines.

## Motivation

[RFC 0016](./0016-host-call-journals.md) defines `forma-journal/v1` for kernel
host calls and explicitly defers Effect service calls and durable workflow
runtimes. Meanwhile, [RFC 0015](./0015-tests-in-forma.md) introduces `(test ...)`
in Forma. For Effect programs—especially long-waiting workflows—authors need to:

- mock services per method via `handle`,
- inject a specific outcome or declared error at one named step without
  rewriting every mock,
- park at a wait step, inspect what the run is waiting for, and resume from the
  journal without repeating earlier service calls,
- advance a 48-hour sleep in milliseconds of wall-clock time and check state at
  hour 24 and hour 48.

Forma itself does **not** run workflows durably, schedule timers persistently,
or serialize suspended fibers. External platform runtimes own durability and
persistence; Forma provides the checked language surface, journal format, and
in-process test runner.

## Design

### 1. Named steps and stable identity

Inside an Effect body, `(step :name body...)` (or `(step "name" body...)`)
attaches a step identity to the execution of `body...`:

```lisp
(let [initial (step :load-initial (Tasks.load task-id))]
  (step :wait-48h (sleep (hours 48)))
  (let [latest (step :reload-task (Tasks.load task-id))]
    (when (= latest.status :open)
      (step :send-reminder (Mailer.send latest.assignee msg)))))
```

- **Identity:** `{ name: string, occurrence: number }`, where `occurrence` is a
  0-based counter per step name within a run. A step inside `retry`, `repeat`,
  or recursion receives `occurrence: 0, 1, 2, ...`, and adding/reordering
  unrelated bindings or comments does not change any step's identity.
- **Uniqueness within a scope:** Duplicate step names in the same operation
  scope are rejected at check time with `mechanics/duplicate-step` at the
  duplicate step's source span.
- **Core / kernel elaboration:** For HM checking (and `forma check --kernel`),
  `(step :name body...)` elaborates directly to `body...`, preserving exact
  core terms and introducing zero new `--kernel` disagreements.
- **Effect IR:** Mechanics IR retains `{ kind: "Step", name, body, effect, span }`.
- **Generated Effect TypeScript:** Deliberately erases the `Step` wrapper and
  emits `body` directly (no runtime overhead or lock-in).

### 2. Service-call journals (`forma-journal/v1` extensions)

Rather than inventing a second journal format, Effect service-call journals
extend `forma-journal/v1` (`packages/host/src/journal.ts`) with three additive,
backwards-compatible fields:

1. **`JournalHeader.mode?: "host-call" | "effect-service"`** — distinguishes
   Effect service-call journals (`"effect-service"`) from kernel host-call
   journals (omitted or `"host-call"`).
2. **`JournalEntry.step?: { readonly name: string; readonly occurrence: number }`**
   — records the enclosing step identity when a call occurs inside `(step ...)`.
3. **`JournalOutcome` declared-error variant** — alongside
   `{ ok: true, value }` and kernel `{ ok: false, diagnostics }`, adds:
   ```ts
   { readonly ok: false; readonly error: { readonly tag: string; readonly value: JournalValue } }
   ```
   representing a declared Forma Effect error (with unmangled author tag and
   typed field payload).

Every service call records:
- `effect`: author service name (e.g. `"Tasks"`),
- `name`: method name (e.g. `"load"`),
- `step`: optional `{ name, occurrence }`,
- `args`: typed `JournalValue[]` encoded through Forma's `MType` projection
  (runtime-neutral, independent of Effect interpreter internal object shapes),
- `outcome`: `{ ok: true, value }` or `{ ok: false, error: { tag, value } }`.

Clock nondeterminism is recorded in the same stream:
- `(clock-now)` records `effect: "Clock", name: "now", args: [], outcome: { ok: true, value: { kind: "int", value: ms } }`.
- `(sleep d)` records `effect: "Clock", name: "sleep", args: [{ kind: "int", value: ms }], outcome: { ok: true, value: { kind: "nil" } }`.

During replay:
- Matching calls (same `effect`, `name`, `step`, and `args`) return the
  recorded value or re-fail with the recorded declared error without invoking
  the service handler or sleeping.
- A call that differs in service, method, step identity, or arguments fails
  immediately with `journal/diverged` at the call's author span.
- When entries run out, `:on-exhausted :fail` (default) fails with
  `journal/exhausted`, while `:on-exhausted :live` switches cleanly to live
  handlers—the exact resume pattern used after truncation or parking.
- Both `journal/diverged` and `journal/exhausted` are runtime control defects
  so user `catch` / `or-else-succeed` / `retry` clauses cannot accidentally
  swallow a replay mismatch.

In Forma tests, `(journal-record expr)` returns `{:value v :journal j}` (where
`Journal` is `(Brand String)` holding `forma-journal/v1` JSONL),
`(journal-replay j expr [:on-exhausted :fail|:live])` replays it, and
`(journal-truncate j n)` keeps the first `n` entries. In the JS API,
`runEffectProgram` / `runElaboratedEffectProgram` accept
`journal: { mode: "record" }` and `journal: { mode: "replay", journal, onExhausted }`.

### 3. Typed step pre-fills

A `handle` form in a test may include `(step :name [occurrence] outcome)`
clauses alongside normal service clauses:

```lisp
(is-fail MailError
  (handle (send-reminder "t-4")
    (Tasks.load [id] {:id id :status :open :assignee "ada@example.com"})
    (Mailer.send [_to _body] (succeed nil))
    (step :send-reminder (fail (MailError {:reason "smtp-down"})))))
```

- When execution reaches `:send-reminder` (matching the optional occurrence
  index if given, or any occurrence otherwise), the pre-filled outcome runs
  instead of the step body; all other steps run normally against their handlers.
- At check time, every step pre-fill is validated against the named step's
  projected `EffectType`:
  - unknown step name → `mechanics/unknown-step`,
  - incompatible output type → `typecheck/type-mismatch`,
  - error not in the step's declared error set → `mechanics/undeclared-error`.

### 4. Structured parked outcomes (no continuation capture)

A wait handler—either a `(sleep [d] ...)` clause in `handle` or a service
method clause such as `(Events.await [ev] ...)`—can end the run early via:

- `(park :duration d)`
- `(park :until timestamp-ms)`
- `(park :event name)`

Parking ends execution with a structured parked result rather than a failure or
declared error:

- In the JS API, `EffectRunExit` gains:
  ```ts
  {
    readonly exit: "parked";
    readonly step?: StepIdentity;
    readonly wait:
      | { readonly kind: "duration"; readonly ms: number }
      | { readonly kind: "until"; readonly timestamp: number }
      | { readonly kind: "event"; readonly event: string };
    readonly journal: EffectServiceJournal;
    readonly logs: readonly string[];
  }
  ```
- In Forma tests, `(run-parkable expr)` records the journal and catches a park
  into `{:status (:completed | :parked) :value (Option a) :step String :occurrence Int :wait ParkWait :journal Journal}`.
- Parking is **not** a declared Forma error: `catch`, `or-else-succeed`,
  `option`, `result`, and `retry` cannot intercept or retry a park, while
  `ensuring` finalizers still run cleanly.
- Resuming is plain journal replay with `:on-exhausted :live`. No continuation,
  closure, or fiber is captured or serialized, and `handle` remains strictly
  tail-resumptive.

### 5. Virtual clock for tests

Production Effect vocabulary gains three small, self-contained entries:
- `hours` and `days` (`Duration` constructors alongside `millis`, `seconds`, `minutes`),
- `clock-now` (`(Effect Int [] [])`, emitted as `Effect.clockWith((clock) => clock.currentTimeMillis)`).

Test-only Effect forms gain:
- `(clock-advance duration)`
- `(clock-set timestamp-ms)`

Under `forma test` (and `runElaboratedEffectProgram` with `virtualClock: true`,
the default for `options.test`):
- Tests that do **not** call `clock-advance` or `clock-set` run on an
  **auto-advancing discrete-event virtual clock** (`Clock.Clock` service):
  when all runnable fibers settle on timers, virtual time jumps immediately to
  the earliest pending timer (respecting interruption for `timeout` and `race`),
  so 48-hour sleeps, 1-hour timeouts, and 5-minute spaced retries finish in
  milliseconds of wall time with exact virtual time ordering.
- Tests that **do** call `clock-advance` or `clock-set` run on the same
  runtime-neutral discrete-event `Clock.Clock` in **manual mode**, stepping
  chronologically through every due timer up to the requested timestamp and
  flushing runnable fibers between wakes so forked operations can be inspected
  at intermediate timestamps (e.g., 0 sends at 24h, 1 send at 48h) without
  importing `node:assert` via `effect/testing`.

## Design Forks and Alternatives Considered

1. **Extend `forma-journal/v1` vs. a second journal format.**
   - *Choice:* Extend `forma-journal/v1` with optional `mode`, `step`, and
     declared-error `outcome.error` fields so `packages/host/src/journal.ts`
     parses and serializes both kernel host-call journals and Effect
     service-call journals.
   - *Alternative:* Define a separate `forma-effect-journal/v1` format. Rejected
     because tooling, tests, and future platform adapters benefit from one
     `JournalValue` codec and one JSONL container.
2. **Keep test/journal/park/clock machinery out of the default host bundle.**
   - *Choice:* Keep `effect-test-support.ts`, `effect-journal.ts`, and the
     virtual clock strictly inside the test/Effect-runner path (`elaborate.ts`,
     `effect-runner.ts`, `cli/test.ts`) rather than adding test forms to core
     HM inference or `createDefaultLanguageHost`.
   - *Alternative:* Teach core `infer-effect.ts` and `ts-host.ts` about every
     test-only form. Rejected because it would bloat the browser default host
     bundle past its 1% gzip budget and couple production checking to test
     combinators.
3. **Structured parked exit + journal replay vs. continuation capture.**
   - *Choice:* End the run with a non-catchable `ParkedSignal` carrying the
     journal so far and resume by replaying with `:on-exhausted :live`.
   - *Alternative:* Capture and serialize a suspended Effect fiber or
     delimited continuation. Rejected because JavaScript closures/fibers are
     not portably serializable, [RFC 0016](./0016-host-call-journals.md) rules
     out continuation serialization, and `handle` stays tail-resumptive.
4. **Dual virtual clock mode (runtime-neutral `Clock.Clock` in auto + manual modes) vs. `effect/testing` `TestClock` or manual-only.**
   - *Choice:* Implement a single runtime-neutral discrete-event `Clock.Clock`
     supporting both `"auto"` mode (when a test does not call
     `clock-advance`/`clock-set`) and `"manual"` mode (when it does).
   - *Alternative:* Import `TestClock` from `effect/testing` (rejected because
     `effect/testing` pulls in `node:assert`, violating `@forma-language/forma`'s
     runtime-neutral browser/Worker bundle boundary), or use manual-only clock
     (which would hang tests that sleep without forking and advancing) or
     auto-only clock (impossible to assert intermediate state at 24h vs 48h).
5. **Step pre-fills as `handle` clauses vs. a separate combinator.**
   - *Choice:* Allow `(step :name [idx] outcome)` and `(sleep [d] body)`
     directly inside `handle` so service mocks, wait parking, and step
     pre-fills compose in one place.
   - *Alternative:* Separate `with-step-outcomes` / `with-sleep-handler`
     combinators. Rejected to keep mocking and replay as one cohesive
     mechanism.

## Implemented vs. Proposed

### Implemented (this RFC)

- Named steps `(step :name body...)` with `{ name, occurrence }` identity and
  check-time `mechanics/duplicate-step`.
- `forma-journal/v1` extensions (`mode`, `step`, declared `error` outcomes) in
  `packages/host/src/journal.ts` and typed `MType`-driven `JournalValue`
  projection in `packages/core/src/mechanics/effect-journal.ts`.
- In-process recording, replay, truncation, and divergence/exhaustion
  diagnostics (`journal/diverged`, `journal/exhausted`) in
  `packages/core/src/mechanics/effect-runner.ts` and Forma test forms
  (`journal-record`, `journal-replay`, `journal-truncate`).
- Check-time validated step pre-fills (`(step :name [idx] outcome)` in `handle`,
  plus `stepOutcomes` option) with `mechanics/unknown-step`,
  `typecheck/type-mismatch`, and `mechanics/undeclared-error`.
- Structured parked outcomes (`park`, `run-parkable`, `exit: "parked"`) for
  sleep and event waits without continuation capture.
- Virtual clock under `forma test` (runtime-neutral discrete-event
  `Clock.Clock` supporting auto-advance and manual `clock-advance`/`clock-set`),
  `hours`/`days`/`clock-now`, and `Clock.now`/`Clock.sleep` journaling.
- End-to-end proof fixture in
  `conformance/effect-tests/handbook-reminder/`.

### Interpreter-Only Limits and Proposed Follow-Ups

- **In-process interpreter only for steps, journals, parking, and virtual
  clock:** `step` wrappers are deliberately erased when generating Effect
  TypeScript (`generateEffectProgram`), and generated TypeScript does not yet
  emit step-tracking, service-journal, parking, or virtual-clock test adapters.
  (`clock-now`, `hours`, and `days` do emit to native
  `Effect.clockWith((clock) => clock.currentTimeMillis)`, `Duration.hours`, and
  `Duration.days`.)
- **External durable runtimes:** Persistent timers, crash recovery, storage
  commit boundaries, and idempotency remain the responsibility of host/platform
  runtimes.
- **Versioned resume across code changes:** Determining whether a run parked on
  workflow version 1 can safely resume on version 2 is an open contract
  evolution question tracked in [RFC 0027](./0027-contract-evolution.md).
