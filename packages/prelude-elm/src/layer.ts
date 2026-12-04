import { Context, Layer } from "effect";
import {
  bootstrapElmPreludes,
  generateElmProgram,
  type ElmProgramResult,
} from "@formalang/ts/elm";

export interface ElmPreludeServiceShape {
  readonly bootstrap: () => ReturnType<typeof bootstrapElmPreludes>;
  readonly generate: (
    source: string,
    options?: { readonly sourceId?: string },
  ) => ElmProgramResult;
  readonly check: (
    source: string,
    options?: { readonly sourceId?: string },
  ) => {
    readonly ok: boolean;
    readonly declarations: ElmProgramResult["declarations"];
    readonly diagnostics: ElmProgramResult["diagnostics"];
  };
}

export class ElmPreludeService extends Context.Service<
  ElmPreludeService,
  ElmPreludeServiceShape
>()("@forma-language/prelude-elm/ElmPreludeService") {}

export const ElmPreludeLayer = /*#__PURE__*/ Layer.succeed(ElmPreludeService, {
  bootstrap: bootstrapElmPreludes,
  generate: generateElmProgram,
  check: (source, options) => {
    const { ok, declarations, diagnostics } = generateElmProgram(source, options);
    return { ok, declarations, diagnostics };
  },
});
