import { clusterExtension } from "@forma-language/prelude-cluster";
import { httpApiExtension } from "@forma-language/prelude-http-api";
import { rpcExtension } from "@forma-language/prelude-rpc";
import { registerEffectLibrary } from "@forma-language/core/prelude-sdk";

registerEffectLibrary("forma:effect/rpc", () => rpcExtension);
registerEffectLibrary("forma:effect/http-api", () => httpApiExtension);
registerEffectLibrary("forma:effect/cluster", () => clusterExtension);

export * from "@forma-language/core/modules";
