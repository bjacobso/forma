import { clusterExtension as rawClusterExtension } from "@formalang/prelude-cluster";
import { httpApiExtension as rawHttpApiExtension } from "@formalang/prelude-http-api";
import { rpcExtension as rawRpcExtension } from "@formalang/prelude-rpc";
import { registerEffectLibrary } from "../../src/effect-system/libraries.js";
import type { EffectExtension } from "../../src/effect-system/link.js";

// The isolated prelude packages type against @formalang/ts/dist, while these
// tests import @formalang/ts/src directly; both share the same runtime shape.
export const rpcExtension = rawRpcExtension as unknown as EffectExtension;
export const httpApiExtension = rawHttpApiExtension as unknown as EffectExtension;
export const clusterExtension = rawClusterExtension as unknown as EffectExtension;

export function registerDefaultEffectLibraries(): void {
  registerEffectLibrary("forma:effect/rpc", () => rpcExtension);
  registerEffectLibrary("forma:effect/http-api", () => httpApiExtension);
  registerEffectLibrary("forma:effect/cluster", () => clusterExtension);
}
