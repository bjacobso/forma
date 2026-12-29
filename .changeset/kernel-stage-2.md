---
"@forma-language/forma": patch
---

`Type.inferSource` and `Type.inferSourceAll` now return the lowered `core`
expressions, and their `nodeTypes` have the final inference substitution
applied. The experimental core kernel gains checked builtin `Option`/`Result`
declarations, polymorphic `let`, closed literal unions, layer declarations and
slot-only declaration forms; it is still not called by `forma check`.
