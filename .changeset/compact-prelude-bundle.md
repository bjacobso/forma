---
"@forma-language/forma": minor
---

Shrink prebuilt `PreludeBundle` artifacts (~59% smaller vs. `--compress` JSON) by omitting `parsedPreludes` from serialized session snapshots (re-parsed in ~1ms on hydrate), adding unified `combinedSnapshot` / `combinedSnapshotGzip` (`--unified`), and adding the binary `.json.gz` bundle format (`forma bundle-prelude --out dist/prelude-bundle.json.gz`, `renderPreludeBundleGzip`, `readPreludeBundleFile`, and `.json.gz` support in `package.json#forma.preludeBundle` / `createLanguageFromPackage`).
