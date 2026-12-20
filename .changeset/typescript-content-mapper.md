---
"@forma-language/forma": minor
---

Add an opt-in TypeScript 7.1 content mapper for standalone Forma Effect
programs and prelude-defined resource keys. The Node entry point exposes
`createTypeScriptMapper` so build tools can emit runtime modules from the
same projection. Host contract checks stay in the virtual typechecking file.
