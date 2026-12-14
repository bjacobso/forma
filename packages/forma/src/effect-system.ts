import { clusterExtension } from "@forma-language/prelude-cluster";
import { httpApiExtension } from "@forma-language/prelude-http-api";
import { rpcExtension } from "@forma-language/prelude-rpc";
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
import { registerEffectLibrary } from "@forma-language/core/prelude-sdk";

registerEffectLibrary("forma:effect/rpc", () => rpcExtension);
registerEffectLibrary("forma:effect/http-api", () => httpApiExtension);
registerEffectLibrary("forma:effect/cluster", () => clusterExtension);

export type {
  EffectExtension,
  EffectSystemGraph,
  EffectSystemOptions,
  EffectSystemResult,
  SystemEdge,
  SystemNode,
};
export { clusterExtension, httpApiExtension, rpcExtension };

/** The libraries `generateEffectSystem` combines by default. */
export const effectExtensions: readonly EffectExtension[] = [
  rpcExtension,
  httpApiExtension,
  clusterExtension,
];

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
