---
"@forma-language/forma": minor
---

Complete single-typechecker cutover for Effect mechanics, retire legacy modules, and trim package footprint:

- **Single authoritative Effect typechecker:** Replaced the parallel `IrAnnotator` and `MType` solver/algebra with HM-backed IR projection (`CheckedEffectProgram.spanTypes` + `hm-projection.ts`), preserving nominal schema aliases for TypeScript codegen and REPL display.
- **Retired legacy exports:** Removed the superseded `makeMechanicsRuntime` interpreter (`mechanics/runtime.ts`; use `runElaboratedEffectProgram` or generated Effect 4 TypeScript instead) and unused `type/authority.ts` exports.
- **Leaner package & codebase (`~6,200` net lines removed):** Removed 34 dead unexported built files from `@forma-language/forma/dist`, rewrote mechanics payload validation with declarative Effect `Schema`, retired the `declarationsToSExprs` reverse-compiler fallback, and deduplicated store projections, structural editing, host/LSP manifest loading, and prelude helpers.
