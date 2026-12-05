import { clusterExtension } from "@formalang/prelude-cluster";
import { httpApiExtension } from "@formalang/prelude-http-api";
import { rpcExtension } from "@formalang/prelude-rpc";
import { registerEffectLibrary } from "@formalang/ts/prelude-sdk";

registerEffectLibrary("forma:effect/rpc", () => rpcExtension);
registerEffectLibrary("forma:effect/http-api", () => httpApiExtension);
registerEffectLibrary("forma:effect/cluster", () => clusterExtension);

export * from "@formalang/ts/modules";
