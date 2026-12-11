import { clusterExtension as rawClusterExtension } from "@forma-language/prelude-cluster";
import { httpApiExtension as rawHttpApiExtension } from "@forma-language/prelude-http-api";
import { rpcExtension as rawRpcExtension } from "@forma-language/prelude-rpc";
import { registerEffectLibrary } from "../../src/effect-system/libraries.js";
import type { EffectExtension } from "../../src/effect-system/link.js";

// The isolated prelude packages type against @forma-language/core/dist, while these
// tests import @forma-language/core/src directly; both share the same runtime shape.
export const rpcExtension = rawRpcExtension as unknown as EffectExtension;
export const httpApiExtension = rawHttpApiExtension as unknown as EffectExtension;
export const clusterExtension = rawClusterExtension as unknown as EffectExtension;

export function registerDefaultEffectLibraries(): void {
  registerEffectLibrary("forma:effect/rpc", () => rpcExtension);
  registerEffectLibrary("forma:effect/http-api", () => httpApiExtension);
  registerEffectLibrary("forma:effect/cluster", () => clusterExtension);
}
