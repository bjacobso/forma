import { Context, Layer } from "effect";
import {
  bootstrapRpcPreludes,
  generateRpcProgram,
  rpcExtension,
  type RpcProgramOptions,
  type RpcProgramResult,
} from "@formalang/ts/rpc";

export interface RpcPreludeServiceShape {
  readonly bootstrap: () => ReturnType<typeof bootstrapRpcPreludes>;
  readonly generate: (
    source: string,
    options?: RpcProgramOptions,
  ) => RpcProgramResult;
  readonly extension: typeof rpcExtension;
  readonly check: (
    source: string,
    options?: RpcProgramOptions,
  ) => {
    readonly ok: boolean;
    readonly declarations: RpcProgramResult["declarations"];
    readonly diagnostics: RpcProgramResult["diagnostics"];
  };
}

export class RpcPreludeService extends Context.Service<
  RpcPreludeService,
  RpcPreludeServiceShape
>()("@forma-language/prelude-rpc/RpcPreludeService") {}

export const RpcPreludeLayer = /*#__PURE__*/ Layer.succeed(RpcPreludeService, {
  bootstrap: bootstrapRpcPreludes,
  generate: generateRpcProgram,
  extension: rpcExtension,
  check: (source, options) => {
    const { ok, declarations, diagnostics } = generateRpcProgram(
      source,
      options,
    );
    return { ok, declarations, diagnostics };
  },
});
