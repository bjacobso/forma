import { Context, Layer } from "effect";
import {
  bootstrapClusterPreludes,
  clusterExtension,
  generateClusterProgram,
  type ClusterProgramResult,
} from "@formalang/ts/cluster";

export interface ClusterPreludeServiceShape {
  readonly bootstrap: () => ReturnType<typeof bootstrapClusterPreludes>;
  readonly generate: (
    source: string,
    options?: { readonly sourceId?: string },
  ) => ClusterProgramResult;
  readonly extension: typeof clusterExtension;
  readonly check: (
    source: string,
    options?: { readonly sourceId?: string },
  ) => {
    readonly ok: boolean;
    readonly declarations: ClusterProgramResult["declarations"];
    readonly diagnostics: ClusterProgramResult["diagnostics"];
  };
}

export class ClusterPreludeService extends Context.Service<
  ClusterPreludeService,
  ClusterPreludeServiceShape
>()("@forma-language/prelude-cluster/ClusterPreludeService") {}

export const ClusterPreludeLayer = /*#__PURE__*/ Layer.succeed(ClusterPreludeService, {
  bootstrap: bootstrapClusterPreludes,
  generate: generateClusterProgram,
  extension: clusterExtension,
  check: (source, options) => {
    const { ok, declarations, diagnostics } = generateClusterProgram(
      source,
      options,
    );
    return { ok, declarations, diagnostics };
  },
});
