/**
 * Mechanics artifact projection, Effect elaboration, and in-process runner.
 *
 * @module Mechanics
 */

import type { PackageableDeclaration } from "./artifact/artifact.js";
export { isReservedEffectIdentifier } from "./mechanics/effect-typescript.js";
export { generateCheckedBloodModule, bloodString } from "./mechanics/blood.js";
import { projectDetachedMechanics } from "./mechanics/checked.js";
import {
  generateMechanicsEffectTypeScriptModule as generateMechanicsEffectTypeScriptModuleChecked,
  type MechanicsEffectTypeScriptModule,
  type MechanicsEffectTypeScriptOptions,
} from "./mechanics/effect-typescript.js";

export {
  effectCombinators,
  effectCoreFormNames,
  isMechanicsArtifactForm,
  mechanicsPackageableDeclarations,
  type MechanicsArtifactDiagnostic,
  type MechanicsArtifactResult,
} from "./mechanics/artifact.js";

export {
  createCheckedEffectInfo,
  toCheckedEffectProgram,
  type CheckedEffectDiagnostic,
  type CheckedEffectInfo,
  type CheckedEffectProgram,
  type CheckedEffectSourceSpan,
} from "./mechanics/checked-contract.js";

export {
  elaborateEffectProgram,
  generateEffectProgram,
  type EffectProgramDiagnostic,
  type EffectProgramElaboration,
  type EffectProgramOptions,
  type EffectProgramSpan,
  type EffectProgramTypeScript,
} from "./mechanics/elaborate.js";

export {
  generateCheckedEffectSchemaModule,
  generateMechanicsEffectSchemaModule,
  type MechanicsEffectSchemaModule,
} from "./mechanics/effect-schema.js";

export { expandEffectDeclarations, expandEffectLibrary, type EffectLibraryExpansion } from "./mechanics/effect-library.js";

export { generateTypeSchemas, type TypeSchemaBuild, type TypeSchemaBinding, type TypeSchemaOptions } from "./mechanics/schema-build.js";

export {
  generateCheckedEffectTypeScriptModule,
  type MechanicsEffectTypeScriptModule,
  type MechanicsEffectTypeScriptOptions,
} from "./mechanics/effect-typescript.js";

export function generateMechanicsEffectTypeScriptModule(
  declarations: readonly PackageableDeclaration[],
  options: MechanicsEffectTypeScriptOptions = {},
): MechanicsEffectTypeScriptModule {
  const check = options.check ?? projectDetachedMechanics(declarations).check;
  return generateMechanicsEffectTypeScriptModuleChecked(declarations, { ...options, check });
}

/** Display a projected mechanics type in Forma notation. */
export { showType as showMechanicsType, type MType as MechanicsType } from "./mechanics/types.js";

export { checkMechanicsProgram, type CheckedMechanicsDeclarations, type MechanicsTypedSpan } from "./mechanics/checked.js";

export {
  listEffectTests,
  runEffectProgram,
  runElaboratedEffectProgram,
  type EffectRunExit,
  type EffectServiceMock,
  type EffectServiceMockMethod,
  type EffectTestSummary,
  type RunEffectProgramOptions,
} from "./mechanics/effect-runner.js";

export {
  checkEffectTestModuleGraph,
  isEffectModuleGraphSources,
  type CheckedEffectTestModule,
  type EffectTestEntry,
  type StepOverrideDescriptor,
} from "./mechanics/effect-test-support.js";

export {
  EFFECT_JOURNAL_FORMAT,
  EffectJournalRuntime,
  createEffectJournalHeader,
  decodeTypedJournalValue,
  encodeTypedJournalValue,
  parseEffectJournalJsonl,
  serializeEffectJournalJsonl,
  truncateEffectJournal,
  type EffectJournalEntry,
  type EffectJournalHeader,
  type EffectJournalOutcome,
  type EffectJournalRequest,
  type EffectJournalValue,
  type EffectServiceJournal,
  type ParkedWait,
  type StepIdentity,
} from "./mechanics/effect-journal.js";
