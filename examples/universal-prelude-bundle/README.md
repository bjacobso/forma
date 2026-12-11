# Universal Prelude Bundle

This example shows how to compile a multi-file domain prelude into a portable
`PreludeBundle` (including a `PortablePreludeSnapshot` and optional diagnostic
metadata), transport it as plain JSON, and validate both literate Markdown
(`.md`) and `.lisp` files purely in memory—without filesystem access at runtime.

## Files

- `package.json`: declares the Forma package manifest under `"forma"`.
- `prelude/config.lisp`: defines the `account` form and validation checks.
- `prelude/journeys.lisp`: defines the `journey` form and validation checks.
- `prelude/diagnostics.json`: optional domain diagnostic metadata embedded in the bundle.
- `account.md`: literate Markdown document with fenced ```` ```forma ```` blocks.
- `journeys.lisp`: plain `.lisp` journey definitions.
- `verify.mjs`: builds the bundle, round-trips it through JSON, hydrates
  `createLanguage({ preludeBundle })`, and runs `checkMany` + `emitMany`
  (including exact Markdown line/column diagnostic remapping).

## Run

After building `@forma-language/forma` from the repository root:

```sh
node --test examples/universal-prelude-bundle/verify.mjs
```

To emit a static `.ts`, `.mjs`, or `.json` bundle module with the CLI:

```sh
forma bundle-prelude \
  --prelude examples/universal-prelude-bundle/prelude/config.lisp \
  --prelude examples/universal-prelude-bundle/prelude/journeys.lisp \
  --diagnostics examples/universal-prelude-bundle/prelude/diagnostics.json \
  --out .context/universal-prelude.bundle.mjs
```
