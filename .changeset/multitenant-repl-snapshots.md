---
"@forma-language/forma": minor
---

Add multi-tenant per-call capabilities, first-class stateful REPL, and serializable REPL snapshots on `Language`:

- **Per-call `capabilities` (and `onHostCall`) on `language.run()` and `language.check()`:** Share one hydrated `Language` instance across tenants/requests with zero-overhead handler dispatch when signatures match and isolated ephemeral sessions when per-call capabilities add or change signatures.
- **First-class `language.openRepl(options?)`:** Returns a stateful `LanguageRepl` (`eval`, `check`, `declarations`, `cells`, `reset`, `snapshot`, `close`) with transactional rollback on failed cells, domain-form declaration accumulation, and per-REPL / per-eval capability & `onHostCall` overrides.
- **Serializable REPL snapshots:** `repl.snapshot()` (`forma-repl-snapshot:v1` with `preludeDigest`), `language.resumeRepl(snapshot, options?)`, `isLanguageReplSnapshot`, and browser-safe `compressReplSnapshot` / `decompressReplSnapshot` for stateless HTTP MCP servers.
