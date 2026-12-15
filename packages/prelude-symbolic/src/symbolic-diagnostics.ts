import type { Diagnostic, Span } from "@forma-language/core/diagnostic";
import type { Loc } from "@forma-language/core/reader";

export function spanFromLoc(loc: Loc, sourceId: string): Span {
  return {
    sourceId: loc.sourceId ?? sourceId,
    startOffset: loc.start,
    endOffset: loc.end,
    startLine: loc.line,
    startColumn: loc.col,
  };
}

export function makeDiag(
  code: string,
  message: string,
  span: Span,
): Diagnostic {
  return {
    code,
    phase: "elaborate",
    severity: "error",
    message,
    span,
  };
}
