---
"@forma-language/forma": minor
---

Add `elaborationStepLimit` to `createLanguage` and `createLanguageFromPackage`
so hosts can raise the 100,000-step cap on form hooks and compile-time
evaluation when checking and emitting large forms.
