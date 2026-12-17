---
"@forma-language/forma": patch
---

Preserve explicit JavaScript null in generated (Option Json) fields, including nested rules. Omitted properties and undefined stay absent. Use (Some nil) for an explicitly present null in the corresponding Forma helper.
