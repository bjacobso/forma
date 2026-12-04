import { Context, Layer } from "effect";
import {
  bootstrapHttpApiPreludes,
  generateHttpApiBuilders,
  generateHttpApiProgram,
  httpApiExtension,
  type HttpApiProgramResult,
} from "@formalang/ts/http-api";

export interface HttpApiPreludeServiceShape {
  readonly bootstrap: () => ReturnType<typeof bootstrapHttpApiPreludes>;
  readonly generate: (
    source: string,
    options?: { readonly sourceId?: string },
  ) => HttpApiProgramResult;
  readonly generateBuilders: () => ReturnType<typeof generateHttpApiBuilders>;
  readonly extension: typeof httpApiExtension;
  readonly check: (
    source: string,
    options?: { readonly sourceId?: string },
  ) => {
    readonly ok: boolean;
    readonly declarations: HttpApiProgramResult["declarations"];
    readonly diagnostics: HttpApiProgramResult["diagnostics"];
  };
}

export class HttpApiPreludeService extends Context.Service<
  HttpApiPreludeService,
  HttpApiPreludeServiceShape
>()("@forma-language/prelude-http-api/HttpApiPreludeService") {}

export const HttpApiPreludeLayer = /*#__PURE__*/ Layer.succeed(HttpApiPreludeService, {
  bootstrap: bootstrapHttpApiPreludes,
  generate: generateHttpApiProgram,
  generateBuilders: generateHttpApiBuilders,
  extension: httpApiExtension,
  check: (source, options) => {
    const { ok, declarations, diagnostics } = generateHttpApiProgram(
      source,
      options,
    );
    return { ok, declarations, diagnostics };
  },
});
