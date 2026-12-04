import { Context, Layer } from "effect";
import {
  bootstrapEmailPreludes,
  generateEmailProgram,
  type EmailProgramResult,
} from "@formalang/ts/email";

export interface EmailPreludeServiceShape {
  readonly bootstrap: () => ReturnType<typeof bootstrapEmailPreludes>;
  readonly generate: (
    source: string,
    options?: { readonly sourceId?: string },
  ) => EmailProgramResult;
  readonly check: (
    source: string,
    options?: { readonly sourceId?: string },
  ) => {
    readonly ok: boolean;
    readonly declarations: EmailProgramResult["declarations"];
    readonly diagnostics: EmailProgramResult["diagnostics"];
  };
}

export class EmailPreludeService extends Context.Service<
  EmailPreludeService,
  EmailPreludeServiceShape
>()("@forma-language/prelude-email/EmailPreludeService") {}

export const EmailPreludeLayer = /*#__PURE__*/ Layer.succeed(EmailPreludeService, {
  bootstrap: bootstrapEmailPreludes,
  generate: generateEmailProgram,
  check: (source, options) => {
    const { ok, declarations, diagnostics } = generateEmailProgram(
      source,
      options,
    );
    return { ok, declarations, diagnostics };
  },
});
