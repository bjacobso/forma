import {
  bootstrapRpcPreludes,
  generateRpcProgram,
  rpcExtension,
  type RpcProgramOptions,
  type RpcProgramResult,
} from "./rpc.js";
import {
  RpcPreludeLayer,
  RpcPreludeService,
  type RpcPreludeServiceShape,
} from "./layer.js";
import { preludeSource } from "./prelude-source.js";

export { preludeSource } from "./prelude-source.js";
export {
  bootstrapRpcPreludes,
  generateRpcProgram,
  rpcExtension,
  type RpcProgramOptions,
  type RpcProgramResult,
};
export {
  RpcPreludeLayer,
  RpcPreludeService,
  type RpcPreludeServiceShape,
};

export const formaManifest = {
  name: "@forma-language/prelude-rpc",
  version: "0.3.0",
  exports: {
    ".": "./src/prelude.lisp",
  },
  prelude: "./src/prelude.lisp",
} as const;

export const rpcPrelude = {
  name: "@forma-language/prelude-rpc",
  slug: "rpc",
  version: "0.3.0",
  description:
    "Unary RPC groups and contracts prelude targeting Effect 4 RPC.",
  formaManifest,
  sources: {
    "rpc.lisp": preludeSource,
  },
  bootstrapOrder: ["rpc.lisp"] as const,
  layer: RpcPreludeLayer,
  generate: generateRpcProgram,
} as const;
