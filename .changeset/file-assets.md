---
"@forma-language/forma": minor
---

Add `File` holes for PDFs and images (RFC 0031). A form hole typed `File` takes a path relative to the authoring file; with a file resolver (`fileResolver` on `createLanguage`, `nodeFileResolver` in the CLI, or `memoryFileResolver`), the checker reports missing files, paths outside the project, and media types detected from content, and projects a `FileRef` record with the file's id, SHA-256, size, and media type. `emitMany` results list resolved files as `assets`, journals record their digests, and `forma assets <entry> --out <dir>` copies them with an `assets.json` manifest. Files inside installed Forma packages resolve too.
