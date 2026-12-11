---
"@forma-language/forma": minor
---

Add universal prelude bundles, portable snapshots, literate Markdown extraction, and batch language checking/emission:

- Export `PRELUDE_BUNDLE_FORMAT`, `isPreludeBundle`, `PORTABLE_PRELUDE_SNAPSHOT_FORMAT`, `encodePreludeSnapshot`, `decodePreludeSnapshot`, `createMemoryPreludeSnapshotCache`, `extractLiterateForma`, `isMarkdownPath`, and the batch `Language` types from `@forma-language/forma` (with matching prelude and Node bundler exports in `@forma-language/forma/preludes` and `@forma-language/forma/node`).
- Add `buildPreludeBundle`, `renderPreludeBundleModule`, `PreludeBundleError`, and the `forma bundle-prelude --out <path>` CLI command to compile domain preludes into deterministic, zero-`node:*` `.ts`, `.mjs`, or `.json` `PreludeBundle` artifacts with embedded `PortablePreludeSnapshot` payloads.
- Support `createLanguage({ preludeBundle })` for zero-filesystem in-memory snapshot hydration, plus `language.checkMany()` and `language.emitMany()` for mixed `.lisp` and literate `.md` sources with exact Markdown line/column diagnostic remapping.
