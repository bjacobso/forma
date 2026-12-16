---
"@forma-language/forma": patch
---

Fix generated TypeScript IR builders so parent inputs accept child records that omit `Option` fields. This includes fields declared through type aliases. Regenerate your SDK to update its TypeScript constraints. Runtime payloads are unchanged.
