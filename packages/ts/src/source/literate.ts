/**
 * Runtime-neutral literate Markdown extractor for Forma source files.
 *
 * Replaces prose, fence delimiters, and non-matching fenced blocks with blank
 * lines while preserving the exact line count and code lines so Forma parse
 * and typecheck diagnostics report 1:1 line and column spans in the original
 * Markdown document.
 *
 * @module source/literate
 */

import { isMarkdownPath } from "./markdown.js";

export { isMarkdownPath };

/** Options for {@link extractLiterateForma}. */
export interface ExtractLiterateFormaOptions {
  /**
   * Fenced block language tags to include (matched case-insensitively against
   * the first token of the fence info string).
   *
   * Defaults to `["forma", "lisp"]`.
   */
  readonly languages?: readonly string[];
}

const DEFAULT_LANGUAGES: readonly string[] = ["forma", "lisp"];
const OPENING_FENCE_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const CLOSING_FENCE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const OPT_OUT_TOKENS = new Set(["ignore", "no-check", "skip"]);

interface ActiveFence {
  readonly char: "`" | "~";
  readonly length: number;
  readonly include: boolean;
}

function shouldIncludeFence(infoString: string, languageSet: ReadonlySet<string>): boolean {
  if (!infoString) return false;
  const tokens = infoString.split(/[\s,]+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const language = tokens[0]!.toLowerCase();
  if (!languageSet.has(language)) return false;
  for (let i = 1; i < tokens.length; i++) {
    if (OPT_OUT_TOKENS.has(tokens[i]!.toLowerCase())) return false;
  }
  return true;
}

/**
 * Extract Forma code from a Markdown document while preserving 1:1 line and
 * column coordinates.
 *
 * Prose lines, fence delimiters, opt-out fences (`ignore`, `no-check`, `skip`),
 * and non-matching fenced code blocks are replaced with empty lines so the
 * returned string has the exact same line count as the input Markdown and every
 * kept code line stays at its original 1-based line and column.
 */
export function extractLiterateForma(
  markdown: string,
  options?: ExtractLiterateFormaOptions,
): string {
  const languages = options?.languages ?? DEFAULT_LANGUAGES;
  const languageSet = new Set(languages.map((lang) => lang.toLowerCase()));
  const lines = markdown.split(/\r?\n/);
  const output: string[] = new Array<string>(lines.length);

  let activeFence: ActiveFence | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (activeFence !== null) {
      const closeMatch = CLOSING_FENCE_RE.exec(line);
      if (
        closeMatch &&
        closeMatch[1]![0] === activeFence.char &&
        closeMatch[1]!.length >= activeFence.length
      ) {
        activeFence = null;
        output[i] = "";
      } else {
        output[i] = activeFence.include ? line : "";
      }
      continue;
    }

    const openMatch = OPENING_FENCE_RE.exec(line);
    const fenceRun = openMatch?.[2];
    const infoRaw = openMatch?.[3] ?? "";
    const fenceChar = fenceRun?.[0] as "`" | "~" | undefined;

    // Backtick fence info strings cannot contain backticks (avoids inline code spans).
    const isOpeningFence =
      fenceRun !== undefined &&
      fenceChar !== undefined &&
      (fenceChar === "~" || !infoRaw.includes("`"));

    if (isOpeningFence) {
      activeFence = {
        char: fenceChar,
        length: fenceRun.length,
        include: shouldIncludeFence(infoRaw.trim(), languageSet),
      };
      output[i] = "";
    } else {
      output[i] = "";
    }
  }

  return output.join("\n");
}
