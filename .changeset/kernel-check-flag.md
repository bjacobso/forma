---
"@forma-language/forma": patch
---

Add opt-in experimental `forma check --kernel` verification over single-file and multi-module programs (reporting `kernel/unsupported-construct` coverage gaps as warnings with exit 0 and any other `kernel/*` disagreement as an error with exit 1, while keeping default `forma check` and the default browser host bundle unchanged), and add checked `Keyword` literal and type support to the experimental fail-closed kernel.
