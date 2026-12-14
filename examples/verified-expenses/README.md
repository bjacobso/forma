# Verify an expense policy with Lean and Z3

[Try the Reader](https://forma-lang.com/playground/read?example=verification) or run the following commands from the repository root with Node 24, pnpm 10.20, Lean 4 and Z3 on PATH. The recorded run used Lean 4.19.0 and Z3 5.5.0.

```sh
pnpm install --frozen-lockfile
pnpm turbo build --filter=@forma-language/forma
node packages/forma/scripts/verify-expenses.mjs
```

[The example](./policy.lisp) models just the manager decision from
[the expense trial](../../trials/expense-rules/src/policy.lisp). It uses an integer amount
in cents and a Boolean indicating a meal. The first law covers nonnegative meals
up to and including 7,500 cents. The second covers every expense over 250,000 cents.
These laws leave other inputs unspecified. They say nothing about finance approval,
employee identity or receipts.

The [driver](../../packages/forma/scripts/verify-expenses.mjs) checks both laws,
then replaces the lower `>` with `>=` in memory and repeats. Z3 finds an input of
7,500 cents that violates the first law. Forma runs the original premise and
conclusion on that input before reporting a counterexample. Lean's failed
proof attempt is inconclusive. Both backends still support the second law.

The browser uses [recorded evidence](./evidence.json) and reruns the selected
policy on demand locally. Run the driver with `--write` to refresh the fixture.
Review changes to the source, axiom lists, tool versions and solver artifacts.
CI checks source and obligation hashes, regenerated translations, model replay and
the browser interaction without requiring external provers. To repeat the proofs
themselves, run the driver with the tools installed.

## Using the API

```ts
import { verifyWithBackends, smtBackend } from "@forma-language/forma/verification";
import { createLeanBackend, createZ3CliAdapter } from "@forma-language/forma/node";

const report = await verifyWithBackends(source, [
  smtBackend(createZ3CliAdapter()),
  createLeanBackend(),
], { sourceId: "policy.lisp", timeoutMs: 5000 });
```

Read the [embedding guide](../../docs/embedding.md#verification-backends) for the trust model and extension boundaries.

## What can change while the two laws still pass?

Try [Coverage](https://forma-lang.com/playground/read?example=coverage).
Select **Check coverage**. Compare 7,500 and 10,000 cents, then inspect the
$75.01 meal. **Keep this case** generates a suggestion for one receipt.
**Require approval above $75** proposes the [authored general law](./meal-law.lisp).
Read or edit the law before choosing **Add law and recheck**.

Unlike the original comparison at equality, the higher threshold survives
both original laws. Check that finding with both installed provers after
building the facade as above.

```sh
node packages/forma/scripts/verify-coverage.mjs
```

The script checks four versions using the public SDK. Both original laws hold
at both thresholds. Adding the third law makes the higher limit fail. Z3 can
return any witness from 7,501 through 10,000 cents. Forma replays the result.
Restoring the original limit keeps the added law and satisfies all three.
Other questions, including some non-meal behavior, remain open.
