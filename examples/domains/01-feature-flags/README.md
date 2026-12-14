# Tier 1 · Feature Flags & Progressive Rollout Rules

A minimal, single-file Forma domain prelude for declaring feature flags, progressive rollout percentages, and emergency kill switches.

## What this demonstrates

- **Typed IR records** (`FlagIR`, `RolloutIR`, `KillSwitchIR`) emitted directly from domain forms.
- **Scoped declaration & reference checking** via `(Declares FlagDecl)` and `(Refers FlagDecl)`, catching typos and undeclared flags at check time.
- **Union literal types** (`(Union :dev :staging :prod)`) for environment names.
- **Domain-owned `:check` hooks & machine-applicable `:repair` plans**:
  - `flags/prod-default-on` — rejects `:prod` flags with `default-on` set to `true` and offers a `:likely` repair to `false`.
  - `flags/percent-range` — rejects rollout percentages outside `0..100` and offers `:likely` repairs clamping `< 0` to `0` and `> 100` to `100`.
  - `flags/empty-reason` — rejects empty or whitespace-only kill-switch reasons with **no repair** (honest no-fix: only an operator knows the incident reason).
- **Executable `:examples` and `:rejects` (with `:repair` + `:becomes` round-trips)** verified by `forma prelude check` alongside a complete `diagnostics.json` catalog.

## Running the checks

From the repository root (after `pnpm turbo build --filter=@forma-language/forma`):

```sh
# Validate the prelude, examples, rejects, repair round-trips, and diagnostic catalog
node packages/forma/dist/cli.mjs prelude check \
  examples/domains/01-feature-flags/prelude.lisp \
  --catalog examples/domains/01-feature-flags/diagnostics.json

# Run the node:test suite
node --test examples/domains/01-feature-flags/test.mjs
```
