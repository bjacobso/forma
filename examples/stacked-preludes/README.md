# Stacked isolated prelude packages

Demonstrates Forma's dual-manifest (`forma.json` + `package.json`) isolated
prelude package architecture by composing four independent prelude packages
into one stack:

- `@forma-language/prelude-elm` — Elm-style MVU UI (`src/app.lisp`)
- `@forma-language/prelude-email` — typed email routing rules (`src/email-rules.lisp`)
- `@forma-language/prelude-http-api` — declarative Effect 4 HTTP APIs (`src/api.lisp`)
- `@forma-language/prelude-rpc` — unary Effect 4 RPC contracts

## Layout

- [`forma.json`](./forma.json): RFC 0020 Forma package manifest exporting the
  example `.lisp` modules and declaring the four prelude package dependencies.
- [`package.json`](./package.json): Node ESM manifest declaring
  `@forma-language/forma`, the four `@forma-language/prelude-*` packages, and
  `effect`.
- [`src/app.lisp`](./src/app.lisp), [`src/email-rules.lisp`](./src/email-rules.lisp),
  [`src/api.lisp`](./src/api.lisp): domain programs targeting the stacked preludes.
- [`index.mjs`](./index.mjs): calls
  `composePreludePackages([elmPrelude, emailPrelude, httpApiPrelude, rpcPrelude])`,
  inspects the generated RFC 0020 `packageTable`, provides the merged
  `stack.layer` to a single Effect program invoking `ElmPreludeService`,
  `EmailPreludeService`, `HttpApiPreludeService`, and `RpcPreludeService`, and
  prints the generated TypeScript.
- [`index.test.mjs`](./index.test.mjs): verifies the dual manifests,
  `composePreludePackages` stacking, RFC 0020 `packageTable`, Effect `Layer`
  injection, and generated TypeScript for each prelude.

## Running

From the repository root (after building `@forma-language/forma` and the
prelude packages):

```sh
pnpm exec turbo run build --filter=@forma-language/forma --filter=@forma-language/prelude-elm --filter=@forma-language/prelude-email --filter=@forma-language/prelude-http-api --filter=@forma-language/prelude-rpc
node examples/stacked-preludes/index.mjs
node --test examples/stacked-preludes/index.test.mjs
```

Or inside this directory once packages are installed:

```sh
pnpm start
pnpm test
```
