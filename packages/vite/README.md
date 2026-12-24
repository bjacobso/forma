# @forma-language/vite

Use Forma rules and literate resource catalogs in a Vite 8.2 app. The plugin
runs Forma in Node during development and production builds. Only the generated
JavaScript and any runtime imports it uses reach the client.

## Install

Use Node 22.19 or newer. Install the plugin as a development dependency
alongside Vite. For an unreleased checkout, substitute the path to the plugin
tarball for `@forma-language/vite`.

```sh
npm install @forma-language/forma@^0.22.0 effect@^4.1.1
npm install -D vite@^8.2.0 @forma-language/vite
```

Add the plugin to an ESM `vite.config.ts`.

```ts
import { defineConfig } from "vite"
import forma from "@forma-language/vite"

export default defineConfig({ plugins: [forma()] })
```

In `src/review.forma.md`, document the rule and add a Forma fence.

```forma
(signature needs-review (-> Int Bool))
(define needs-review [amount] (>= amount 10000))
```

Use the full extension in your application.

```ts
import { needsReview } from "./review.forma.md"
document.body.textContent = needsReview(10000) ? "Review" : "Approve"
```

Run `vite` and edit the threshold. Vite updates accepting importers or reloads
the page. Run `vite build` for production. Standalone `.lisp` programs work the
same way. Ordinary Markdown and explicit Vite asset queries like `?raw` and
`?url` keep their usual behavior.

## Resource catalogs

Pass the same options as the Forma TypeScript mapper. Paths are relative to
the Vite project root. Share a root with your tsconfig when reusing options.

```ts
forma({
  resources: {
    suffix: ".catalog.forma.md",
    preludes: ["documents.lisp"],
  },
})
```

Each matching document exports `keys` grouped by declaration kind. Use the
mapper for the corresponding `ResourceKeys` type. Editing a prelude refreshes
the catalogs. Each catalog is checked independently by default.

## Type checking

Vite transpiles imports. For typed imports and host contract checking,
install TypeScript 7.1 and register the mapper at the top level of
`tsconfig.json`. Put any shared options under the entry's `options` field.

```json
{
  "include": ["src"],
  "contentMappers": [{ "package": "@forma-language/forma" }]
}
```

Run `tsc --runExternalCode --noEmit` in a trusted project. The plugin uses
only the mapper’s runtime projection. Only TypeScript checks assignability
against host types. Forma errors refer to the original source.

## Runtime source maps

When the installed Forma mapper provides source maps, development frames
link to the authored `define` name. Generated helpers, individual expressions
and catalogs have no separate mappings. Forma 0.22 still works without maps.

Set `runtimeSourceMaps: false` on the plugin to disable development maps.
For production, opt in with `forma({ runtimeSourceMaps: true })` and Vite's
`build.sourcemap`. Vite can include full Markdown prose in build maps even
with the plugin option off. Set
`build.rolldownOptions.output.sourcemapExcludeSources: true` to exclude
original contents. Keep the plugin option outside shared mapper JSON.

## Shared configuration

With a Forma version supporting `configFile`, use
`forma({ configFile: "./forma.mapper.json" })` to load the same JSON options
as TypeScript. Use this instead of passing inline settings. Paths in the
JSON file resolve relative to its directory. Vite watches edits to both
the config and its preludes. With Forma 0.22 use inline options.

Set `resources.payloads` to `true` in both tools to import the checked
`resources` tuple and its `Resource` element type. This embeds complete
declaration payloads. Leave the option off for key-only catalogs and keep
sensitive data out of client modules.

Use `resources.sources` in both tools to share one declaration scope across
an explicit list of documents. Listed files are catalogs regardless of suffix.
Each import still exposes only its own keys and payloads. Edits trigger a
group recheck. An invalid sibling blocks emission until repaired. The active
buffer sees saved versions of other documents.

With a Forma peer providing `watchedFilesFor`, Vite keeps standalone
programs and independent catalogs cached when a shared document changes.
A prelude edit invalidates the catalogs that use it. Shared config edits
still invalidate all configured imports. Older peers keep the broader
project watch list.
