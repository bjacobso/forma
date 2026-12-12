---
"@forma-language/forma": minor
---

Unify top-level type inference, eliminate module-level inference globals, and add compressed prelude bundles and shared-scope multi-file emission:

- **One meaning per program:** Binder-aware free term variable analysis for SCCs (fixing alpha-renaming / let-polymorphism), a single dependency-ordered top-level inference driver shared by `inferSource`, `inferSourceAll`, and debug tooling, parsed top-level module syntax classification replacing raw regexes, and request-local `InferContext` state.
- **Compressed prelude bundles & CI checks:** SHA-256 hashed `snapshotKey` (`snapshot:v1:<sha256>`), `forma bundle-prelude --compress` (compact JSON with gzipped snapshots), and `forma bundle-prelude --check` for CI drift detection.
- **Multi-file `package.json#forma` & one-line package loader:** Support `prelude: string | string[]`, `diagnostics`, and `preludeBundle` in `package.json#forma` (including `forma-language-server`), plus `loadPreludeFromPackage` (`@forma-language/forma/node`) and `createLanguageFromPackage(import.meta.url)` with automatic freshness fallback.
- **Cross-file `emitMany({ sharedScope: true })`:** Browser-safe shared declaration scope across `.md` and `.lisp` batch files while preserving exact author source spans.
