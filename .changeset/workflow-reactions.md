---
"@forma-language/forma": minor
---

Expose experimental finite workflow parsing, replay and safety exploration through `@forma-language/forma/verification`. Workflow models can derive facts and propose keyed actions without running effects.

Workflow evidence now uses `workflow-laws-semantics/v2` and public component identifiers. Regenerate earlier bounded evidence. Duplicate transition names and parameters shadowing state or workflow bindings are rejected.
