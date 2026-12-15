import type { EffectExtension } from "@forma-language/core/effect-system";
import { isEffectLibrary, registerEffectLibrary } from "@forma-language/core/prelude-sdk";
import { clusterExtension } from "@forma-language/prelude-cluster";
import { httpApiExtension } from "@forma-language/prelude-http-api";
import { rpcExtension } from "@forma-language/prelude-rpc";

export { clusterExtension, httpApiExtension, rpcExtension };

const libraries = [
  ["forma:effect/rpc", rpcExtension],
  ["forma:effect/http-api", httpApiExtension],
  ["forma:effect/cluster", clusterExtension],
] as const;

export const effectExtensions: readonly EffectExtension[] = libraries.map(([, extension]) => extension);

/** Multiple entry points share the core registry. Preserve user-provided overrides. */
export function installStandardEffectLibraries(): void {
  for (const [id, extension] of libraries) {
    if (!isEffectLibrary(id)) registerEffectLibrary(id, () => extension);
  }
}
