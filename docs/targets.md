# Effect and Blood targets

Keep a domain rule in Forma and try it on two backends. The local CLI generates
Effect 4 TypeScript or experimental [Blood](https://github.com/anomalyco/blood)
source from checked declarations. The TypeScript engine runs the frontend for both.

## Try a rule

Use a [source checkout](/authoring#setup) with Node 24. The commands below use
the `forma` alias from that setup. Install Blood 0.0.19 for local native execution
or set `FORMA_BLOOD` to the absolute path of its executable. Source generation
and the Effect session work without Blood.

Save this as `shift.lisp`:

<<< @/snippets/home/shift.lisp{lisp}

```sh
forma build shift.lisp --target effect-ts > shift.ts
forma build shift.lisp --target blood > shift.blood
forma repl --target effect-ts
```

Each build writes a source module to stdout. In the REPL, enter one cell at a time.
The prompt continues if a form has an unmatched opening delimiter:

```text
:load-file shift.lisp
(payable-hours {:hours 8 :approved false})
:target blood
(payable-hours {:hours 8 :approved true})
:compare-targets (payable-hours {:hours 8 :approved true})
```

The first call returns `0`, the second `8`. The comparison evaluates the
program in Forma's Effect interpreter, runs the generated
TypeScript in a separate Node process, runs a temporary Blood package natively
and checks its serialized observation in a Blood VM test. A match applies only
to this input. Compare deterministic programs: the expression executes multiple
times. Use trusted local code only. Native execution has your account's permissions.

## Change a definition

```text
(define payable-hours [shift] (get shift :hours))
(payable-hours {:hours 8 :approved false})
:undo
(payable-hours {:hours 8 :approved false})
```

The changed rule returns `8`; undo restores `0`. A cell that fails Forma checking
leaves the previous definitions in place. Use `:infer` for a result and its
effects, `:program` for source, `:ts` or `:blood` to inspect generated code,
and `:reset` to clear the session. `:undo` keeps up to 64 revisions.

Keep a result across edits with `:bind`. Forma checks and stores the resulting
literal. Changing the function later will leave `hours` at `8`.

```text
:bind hours (payable-hours {:hours 8 :approved true})
:target forma
hours
```

This works for `Int`, `String`, `Bool` and supported named records. Capture runs
the expression once; an unsupported result can be rejected after it runs.

The target session holds definitions and reuses a private incremental Blood
store until reset or exit. Compiled evaluations run in fresh processes; open
connections, mutable state and earlier results do not transfer. `:target forma`
uses the in-process Effect interpreter with the same definitions. `:leave`
closes this session and returns to the separate pure REPL. You can also enter
target mode from the pure REPL with `:target effect-ts` or `:target blood`.

## A service with a typed failure

Save the following as `stock.lisp`:

<<< @/../examples/targets/stock.lisp{lisp}

```text
:reset
:load-file stock.lisp
:compare-targets (provide (can-ship 1) Warehouse)
:compare-targets (provide (can-ship 0) Warehouse)
```

The first observation succeeds. The second fails with `Missing` and the requested
ID. Forma checks `Stock.available` at method granularity. Blood receives a
`needs { Stock }` requirement and a `fails { Missing }` failure set.

## Boundaries

Both targets take single-file [Effect declarations](/effect/reference). Supply
the signature and definition together for a new function. Plain Forma scripts,
file module graphs and arbitrary prelude artifacts are outside this command.

Blood supports a subset including `Int`, `Bool`, `String`, named records,
first-order functions, branches, bindings, `Option` matches, service calls,
simple stateless layers, `provide` and tagged failures. The
[orders example](/effect#contract-heading) also uses a bounded retry of a
service call. String literal unions and brands are checked by Forma and erased
to their underlying representation at the Blood boundary. External callers
must respect those constraints. The emitter checks the whole session. A valid
Forma definition may still be unsupported or rejected by the Blood compiler.

A definition outside the subset is reported as `target/unsupported` at the
innermost expression Blood cannot express. A type in a signature is reported
at its definition. Each definition reports its first gap, so one build lists
every definition that needs a change:

```text
gaps.lisp:4:5: Blood target: unsupported call quot
gaps.lisp:9:18: Blood target: unsupported call count
```

Try `:ownership payable-hours` after loading `shift.lisp` to see the generated
calling convention. Blood parameters borrow by default; record updates with `assoc` clone before
mutation. There is no Forma borrow checker or transfer of live native handles.

Inside `scoped`, a `do!` binding with `acquire-release` and a direct unary
service cleanup lowers to Blood `defer`. The cleanup runs on structured exits,
including propagated failures. A native trap can bypass it.

Use Effect TypeScript for richer schemas, streams, general resource scopes and
concurrency. Blood's `i64` ABI can represent values outside Forma's safe integer
range; keep inputs within that range. There is no guarantee of identical
overflow, resource or timing behavior. Native hot reload and Wasm builds are
future work.
