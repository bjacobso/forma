import { clusterExtension } from "@formalang/prelude-cluster";
import { httpApiExtension } from "@formalang/prelude-http-api";
import { rpcExtension } from "@formalang/prelude-rpc";
import {
  generateEffectSystem as coreGenerateEffectSystem,
  type EffectExtension,
  type EffectSystemGraph,
  type EffectSystemOptions,
  type EffectSystemResult,
  type SystemEdge,
  type SystemNode,
} from "@formalang/ts/effect-system";
import type { ModuleGraph } from "@formalang/ts/modules";
import { registerEffectLibrary } from "@formalang/ts/prelude-sdk";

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
