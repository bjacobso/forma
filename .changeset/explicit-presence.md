---
"@forma-language/forma": minor
---

**Breaking:** Use `(Optional T)` for omittable record fields and form arguments. `(Option T)` now requires an explicit `None` or `Some` value and uses tagged JSON records in IR. Use `(Nullable T)` for required values that admit null. Run `migrateOptionalFields` from `@forma-language/forma/node` on old prelude sources, review the edits and regenerate schemas and SDKs.
