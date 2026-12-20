# Import Forma from TypeScript

Run this example in a fresh directory with Node 24. From the repository
root, build and pack the local CLI and mapper together.

```sh
pnpm install --frozen-lockfile
pnpm turbo build --filter=@forma-language/forma
demo=$(mktemp -d)
cp -R examples/typescript-mapper/. "$demo/"
pnpm --filter @forma-language/forma pack --pack-destination "$demo"
cd "$demo"
npm install ./forma-language-forma-*.tgz effect@4.1.1 typescript@7.1.2
npm run build
npm start
```

The expected decisions are `[false,true]`. Only run the build in a trusted
project. The TypeScript flag `--runExternalCode` allows the configured mapper
to execute with your permissions.

Try these edits one at a time and run `npm run build` after each.

- Change `number` to `string` in `src/host.ts`. TypeScript should report a
  contract mismatch on `needs-review` in the Markdown source.
- Replace the threshold with a quoted string. Forma should identify the
  invalid operand in the same document.
- Rename `guide` to `manual` in the catalog. TypeScript should reject the
  stale selection in `app.ts`.

`npm run build` runs `forma build --runExternalCode`. TypeScript checks the
project, emits the declarations and rewrites the relative imports. Forma
uses the same compiler to emit the runtime projection of each checked
Markdown or Lisp module. Both sets of outputs land in `dist/`. Nested
directories are preserved. Keep output names unique within each directory.

For a check without writing output, use `npx tsc --runExternalCode --noEmit`.
