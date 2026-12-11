# Pure-Lisp npm Forma Package Example

This example demonstrates a **pure-Lisp Forma prelude distributed as a standard npm package** (`@acme/effect-queues`), containing **zero TypeScript or JavaScript files**:

- `packages/effect-queues/package.json`: declares `"forma": { "prelude", "exports", "imports" }` alongside standard npm metadata (`name`, `version`, `peerDependencies`).
- `packages/effect-queues/src/prelude.lisp`: defines `(bounded-queue name capacity item)` with `:check` validation and `:emit` targeting Effect 4 TypeScript.
- `src/app.lisp`: imports `@acme/effect-queues` as a normal package dependency.
- `index.mjs` & `index.test.mjs`: verifies upward `node_modules/` discovery (including pnpm-style symlinks), module graph checking, declarative import pruning/merging, and `tsc --noEmit` typechecking against `effect@4.1.1`.

## Running

From the repository root (after `pnpm install --frozen-lockfile` and `pnpm --filter @forma-language/core build`):

```sh
node --test examples/npm-forma-package/index.test.mjs
```
