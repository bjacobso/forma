/**
 * Compiler primitives for building isolated Forma prelude packages
 * (`@forma-language/prelude-*` or third-party domain preludes) without reaching
 * into `@forma-language/core` internal paths.
 *
 * Browser-safe: contains zero `node:*` imports.
 *
 * @module PreludeSdk
 */

export {
  emitFormTypeScript,
  emissionDatum,
  emissionSchema,
  emitFormExpression,
  renderDeclarativeImports,
  renderTypeScript,
  type DeclarativeImportSpec,
  type DeclarativeImports,
  type EmitFormTypeScriptOptions,
} from "./descriptor/form-emitter.js";
export { generateFormBuilders, type GenerateFormBuildersOptions } from "./descriptor/form-builders.js";
export {
  emitFormLisp,
  printFormSExpr,
  type EmitFormLispOptions,
  type LispPrintContext,
  type LispPrinterOverride,
} from "./descriptor/form-printer.js";
export {
  generateTypeSchemas,
  type GeneratedTypeSchemasModule,
  type GenerateTypeSchemasOptions,
  type TypeSchemaSource,
} from "./descriptor/type-to-schema.js";
export { sourceLocator } from "./descriptor/elaborate.js";
export {
  head,
  name,
  list,
  sym,
  vector,
  normalizeEffectProgram,
} from "./surface/effect.js";
export { mechanicsPackageableDeclarations } from "./mechanics/artifact.js";
export { effectProgramStrayForms } from "./mechanics/elaborate.js";
export { checkMechanicsProgram } from "./mechanics/checked.js";
export type { CheckedEffectInfo } from "./mechanics/checked-contract.js";
export { generateMechanicsEffectTypeScriptModule } from "./mechanics/effect-typescript.js";
export { typeName, camelIdentifier } from "./mechanics/naming.js";
export {
  arrayItems,
  isAssignable,
  isRecord,
  typeFromJson,
  type MField,
  type MType,
} from "./mechanics/types.js";
export { validatorDiagnostic } from "./artifact/validator-registry.js";
export {
  linkEffectSystem,
  type EffectExtension,
  type EffectSystemGraph,
  type LinkedEffectSystem,
  type SystemEdge,
  type SystemNode,
} from "./effect-system/link.js";
export {
  effectLibraries,
  isEffectLibrary,
  registerEffectLibrary,
  registeredEffectExtensions,
  type EffectLibrary,
} from "./effect-system/libraries.js";
export { canonicalJson, sha256 } from "./artifact/canonical-json.js";
export type {
  EvidenceTrustAccount,
  VerificationEvidencePayload,
} from "./store/types.js";
