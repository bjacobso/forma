/**
 * RFC 0022 Stage 1: Independent Trusted Core Checker barrel export.
 *
 * The trusted kernel implementation (`types.ts`, `builtins.ts`, `core-check.ts`)
 * has zero imports from `../type/*`. `elaborateToKernelModule` and
 * `hmTypeToKernelType` live in `../type/elaborate-kernel.ts` and are
 * re-exported here to preserve the public `Kernel` namespace surface.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

export {
  KERNEL_PROFILE,
  KERNEL_VERSION,
  KApp,
  KBool,
  KCon,
  KEffect,
  KFloat,
  KForall,
  KFun,
  KInt,
  KKeyword,
  KList,
  KLiteral,
  KRecord,
  KSkolem,
  KString,
  KUnion,
  KUnit,
  KUnsupported,
  KVar,
  KVariant,
  type KernelCheckResult,
  type KernelCheckedDecl,
  type KernelCtorDecl,
  type KernelDecl,
  type KernelDeclareSlot,
  type KernelDiagnostic,
  type KernelDiagnosticCode,
  type KernelDoStep,
  type KernelEffect,
  type KernelLayerDecl,
  type KernelLayerMethod,
  type KernelMatchArm,
  type KernelModule,
  type KernelParam,
  type KernelPattern,
  type KernelPatternBinder,
  type KernelRecordFieldTerm,
  type KernelRecordFieldType,
  type KernelServiceDecl,
  type KernelServiceOp,
  type KernelSpan,
  type KernelTerm,
  type KernelType,
  type KernelTypeDecl,
  type KernelTypeEquation,
  type KernelUnsupportedDecl,
  type KernelValueDecl,
  type KernelVariantCaseType,
} from "./types.js";

export {
  KERNEL_BUILTINS,
  KERNEL_BUILTIN_TYPE_DECLS,
  getKernelBuiltin,
  isBuiltinInstance,
  type KernelBuiltinRule,
  type KernelBuiltinSignature,
} from "./builtins.js";

export {
  checkKernelModule,
  checkKernelTerm,
  collectFreeKernelVars,
  coversRequirement,
  emptyKernelEnv,
  findUnsupportedKernelType,
  formatKernelType,
  kernelTrustAccount,
  kernelTypesEqual,
  matchGadtReturn,
  substituteKernelType,
  type CheckTermResult,
  type KernelEnv,
  type KernelServiceOpEntry,
} from "./core-check.js";

export {
  elaborateToKernelModule,
  hmTypeToKernelType,
  type ElaborateInferInput,
  type ElaborateOptions,
} from "../type/elaborate-kernel.js";
