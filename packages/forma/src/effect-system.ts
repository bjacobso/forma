import { effectExtensions, installStandardEffectLibraries } from "@forma-language/effect-libraries";
import {
  generateEffectSystem as coreGenerateEffectSystem,
  type EffectExtension,
  type EffectSystemGraph,
  type EffectSystemOptions,
  type EffectSystemResult,
  type SystemEdge,
  type SystemNode,
} from "@forma-language/core/effect-system";
import type { ModuleGraph } from "@forma-language/core/modules";

installStandardEffectLibraries();

export type {
  EffectExtension,
  EffectSystemGraph,
  EffectSystemOptions,
  EffectSystemResult,
  SystemEdge,
  SystemNode,
};
export { effectExtensions, clusterExtension, httpApiExtension, rpcExtension } from "@forma-language/effect-libraries";

/** Check and generate one module from a program mixing Effect declarations and
 * library forms, or link a resolved file-module graph with import-selected
 * libraries.
 */
export function generateEffectSystem(
  source: string | ModuleGraph,
  options: EffectSystemOptions = {},
): EffectSystemResult {
  return coreGenerateEffectSystem(source, {
    ...options,
    extensions: options.extensions ?? effectExtensions,
  });
}

export {
  analyzeEffects, allowEffects, type EffectAnalysis, type EffectDecision, type EffectSummary, type EffectFinding,
} from "@forma-language/core/effect-system";
