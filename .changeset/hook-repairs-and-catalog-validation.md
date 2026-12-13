---
"@forma-language/forma": minor
---

Add hook-authored repair plans, catalog validation & coverage, static diagnostic discovery, and `:slot`/`:index` span resolution:

- **Validate `diag/error` keys & repair specs:** Reject unknown `diag/error` keyword options (such as `:repairr`), odd argument counts, invalid `:confidence` values, and unparseable `:new-text` literals both statically in `forma prelude check` (`prelude/invalid-diag-key`, `prelude/invalid-repair`) and at elaboration time (`elaborate/validation-failed`).
- **Validate consumer diagnostic catalogs:** Report structured `catalog/invalid-json`, `catalog/invalid-format`, `catalog/missing-field`, and `catalog/invalid-stability` diagnostics naming the entry index and field instead of failing with `internal/error`.
- **Enforce consumer catalog coverage:** Require `forma prelude check --catalog` to document every prelude-emitted diagnostic code (`prelude/diagnostic-coverage`) and warn on unused catalog entries (`prelude/unused-diagnostic`).
- **Static prelude diagnostic discovery in `describe` and `explain`:** Discover prelude-owned codes from `diag/error` and `:rejects` so `forma describe --prelude` and `forma explain <code> --prelude` surface domain diagnostics without a separate catalog file.
- **Repeated-slot `:slot` + `:index` span resolution:** Resolve `:slot` with `:index` in `:check` diagnostics to the exact authored child expression (falling back to the slot/form span if out of range).
- **Hook `:repair` / `:repairs` plans and `:rejects` repair verification:** Decode structured repair plans (including `:insert-before` / `:insert-after` edits, `id`, `title`, `confidence`, and `sourceDigest`) into `repairs[]` (mirrored into `fix[]`), support `:repair` and `:becomes` options in `(form ... :rejects ...)`, and verify repair effectiveness during `forma prelude check` (`prelude/reject-missing-repair`, `prelude/reject-repair-mismatch`, `prelude/reject-repair-ineffective`, `prelude/unexercised-repair`).
