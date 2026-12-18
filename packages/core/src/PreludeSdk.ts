/**
 * Compiler primitives for building isolated Forma prelude packages
 * (`@forma-language/prelude-*` or third-party domain preludes) without reaching
 * into `@forma-language/core` internal paths.
 *
 * Browser-safe: contains zero `node:*` imports.
 *
 * @module PreludeSdk
 */

import { sourceLocator } from "./descriptor/elaborate.js";
import type { LocatedSpan } from "./diagnostic/locations.js";
import type { Loc, SExpr } from "./reader/types.js";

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
export {
  analyzeFormBuilders,
  FormBuilderCodegenError,
  generateFormBuilders,
  type FormBuilderAnalysisEntry,
  type FormBuilderLoweringAdapter,
  type FormBuilderLoweringContext,
  type FormBuildersAnalysisReport,
  type FormBuilderTypeSource,
  type GenerateFormBuildersOptions,
  type GenerateFormBuildersResult,
} from "./descriptor/form-builders.js";
export {
  emitFormLisp,
  emitCheckedFormLisp,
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
  checkHttpApiDeclarations,
  validateHttpArtifacts,
  type HttpDeclaration,
} from "./artifact/http-validator.js";

/** Compute line/col and build a LocatedSpan for any reader Loc in `source`. */
export function createSourceLocator(
  source: string,
  sourceId: string,
): (loc: Loc) => LocatedSpan {
  const sourceSpan = sourceLocator(source, sourceId);
  return (loc: Loc) => {
    const prefix = source.slice(0, loc.start);
    return sourceSpan({
      ...loc,
      line: prefix.split("\n").length,
      col: loc.start - prefix.lastIndexOf("\n"),
    });
  };
}

/**
 * Blank out non-domain top-level forms with spaces while preserving newlines
 * and character offsets so descriptor elaboration retains exact source spans.
 */
export function maskNonDomainForms(
  source: string,
  authored: readonly SExpr[],
  domain: readonly SExpr[],
): string {
  const domainSet = new Set(domain);
  let domainSource = source;
  for (const expr of [...authored].reverse()) {
    if (!domainSet.has(expr)) {
      domainSource =
        domainSource.slice(0, expr.loc.start) +
        source.slice(expr.loc.start, expr.loc.end).replace(/[^\r\n]/g, " ") +
        domainSource.slice(expr.loc.end);
    }
  }
  return domainSource;
}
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
export { checkMechanicsProgram, projectCheckedMechanics } from "./mechanics/checked.js";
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
export {
  generateEffectSdk, type EffectSdkOptions, type EffectFacadeOptions,
  type EffectFacadeEntry, type EffectFacadeSlot,
  type EffectModuleBinding, type EffectModuleEntry,
} from "./descriptor/effect-sdk.js";
