/**
 * Language Server Markdown adapter for literate `.md` / `.forma.md` documents.
 *
 * INTEGRATION-SWAP: Once `@md-core` (`@formalang/ts/source`) is merged, replace
 * these local implementations with direct re-exports from `@formalang/ts/source`.
 */
import type { Diagnostic, Span } from "@formalang/ts/analysis";

export interface MarkdownFenceOrigin {
  readonly kind: "markdown-fence";
  readonly fileId: string;
  readonly blockIndex: number;
  readonly language: "forma" | "lisp";
  readonly infoString: string;
  readonly fenceStartLine: number;
  readonly contentStartLine: number;
  readonly fenceEndLine: number;
  readonly heading?: string | undefined;
}

export interface ExtractedMarkdownBlock {
  readonly blockIndex: number;
  readonly language: "forma" | "lisp";
  readonly infoString: string;
  readonly fenceChar: "`" | "~";
  readonly fenceLength: number;
  readonly fenceIndent: string;
  readonly code: string;
  readonly origin: MarkdownFenceOrigin;
  readonly fenceStartOffset: number;
  readonly contentStartOffset: number;
  readonly contentEndOffset: number;
  readonly fenceEndOffset: number;
  readonly contentStartLine: number;
  readonly contentStartColumn: number;
  readonly heading?: string | undefined;
  readonly headingLevel?: number | undefined;
  readonly prose?: string | undefined;
}

export interface MarkdownBlockMapping {
  readonly blockIndex: number;
  readonly virtualStartOffset: number;
  readonly virtualEndOffset: number;
  readonly virtualStartLine: number;
  readonly virtualEndLine: number;
  readonly contentStartOffset: number;
  readonly contentEndOffset: number;
  readonly contentStartLine: number;
  readonly contentStartColumn: number;
}

export interface ExtractedMarkdownProgram {
  readonly fileId: string;
  readonly markdown: string;
  readonly code: string;
  readonly blocks: readonly ExtractedMarkdownBlock[];
  readonly mappings: readonly MarkdownBlockMapping[];
}

export interface RemappedMarkdownPosition {
  readonly offset: number;
  readonly line: number;
  readonly column: number;
  readonly blockIndex: number;
}

export interface MarkdownBlockUpdate {
  readonly blockIndex: number;
  readonly code: string;
}

const SKIP_TOKENS = new Set(["ignore", "no-check", "skip"]);

export function isMarkdownPath(pathOrUri: string): boolean {
  const clean = pathOrUri.split(/[?#]/, 1)[0]!.toLowerCase();
  return clean.endsWith(".md") || clean.endsWith(".markdown");
}

interface LineInfo {
  readonly line: number;
  readonly start: number;
  readonly end: number;
  readonly nextStart: number;
  readonly text: string;
}

function scanLines(source: string): LineInfo[] {
  const lines: LineInfo[] = [];
  let start = 0;
  let line = 1;
  while (start <= source.length) {
    const lf = source.indexOf("\n", start);
    if (lf === -1) {
      const end = source.endsWith("\r") ? source.length - 1 : source.length;
      lines.push({
        line,
        start,
        end,
        nextStart: source.length,
        text: source.slice(start, end),
      });
      break;
    }
    const end = lf > start && source.charCodeAt(lf - 1) === 13 ? lf - 1 : lf;
    lines.push({
      line,
      start,
      end,
      nextStart: lf + 1,
      text: source.slice(start, end),
    });
    start = lf + 1;
    line++;
    if (start === source.length) break;
  }
  return lines;
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(starts: readonly number[], offset: number, maxLen: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, maxLen));
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid]! <= clamped) low = mid;
    else high = mid - 1;
  }
  return { line: low + 1, column: clamped - starts[low]! + 1 };
}

export function extractMarkdownBlocks(markdown: string, fileId = "<markdown>"): readonly ExtractedMarkdownBlock[] {
  const lines = scanLines(markdown);
  const blocks: ExtractedMarkdownBlock[] = [];
  let heading: string | undefined;
  let headingLevel: number | undefined;
  let proseLines: string[] = [];
  let i = 0;

  if (lines.length > 0 && lines[0]!.text === "---") {
    let j = 1;
    while (j < lines.length && lines[j]!.text !== "---" && lines[j]!.text !== "...") j++;
    if (j < lines.length) i = j + 1;
  }

  while (i < lines.length) {
    const line = lines[i]!;
    const openMatch = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line.text);
    if (!openMatch) {
      const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line.text);
      if (headingMatch) {
        headingLevel = headingMatch[1]!.length;
        heading = headingMatch[2]!.trim();
        proseLines = [];
      } else {
        proseLines.push(line.text);
      }
      i++;
      continue;
    }

    const fenceIndent = openMatch[1]!;
    const fenceRun = openMatch[2]!;
    const fenceChar = fenceRun[0] as "`" | "~";
    const fenceLength = fenceRun.length;
    const infoString = openMatch[3]!.trim();

    let closeIdx = i + 1;
    while (closeIdx < lines.length) {
      const candidate = lines[closeIdx]!;
      const closeMatch = /^( {0,3})(`{3,}|~{3,})\s*$/.exec(candidate.text);
      if (closeMatch && closeMatch[2]![0] === fenceChar && closeMatch[2]!.length >= fenceLength) {
        break;
      }
      closeIdx++;
    }

    const tokens = infoString.split(/\s+/).filter(Boolean);
    const langToken = tokens[0]?.toLowerCase();
    const isFormaLang = langToken === "forma" || langToken === "lisp";
    const isSkipped = tokens.slice(1).some((tok) => SKIP_TOKENS.has(tok.toLowerCase()));

    if (isFormaLang && !isSkipped) {
      const contentStartOffset = line.nextStart;
      const hasClosing = closeIdx < lines.length;
      const lastContentLine = closeIdx > i + 1 ? lines[closeIdx - 1]! : undefined;
      const contentEndOffset = lastContentLine ? lastContentLine.end : contentStartOffset;
      const fenceEndOffset = hasClosing ? lines[closeIdx]!.nextStart : markdown.length;
      const contentStartLine = line.line + 1;
      const fenceEndLine = hasClosing ? lines[closeIdx]!.line : lines[lines.length - 1]!.line;
      const blockIndex = blocks.length;
      const prose = proseLines.join("\n").trim() || undefined;

      blocks.push({
        blockIndex,
        language: langToken as "forma" | "lisp",
        infoString,
        fenceChar,
        fenceLength,
        fenceIndent,
        code: markdown.slice(contentStartOffset, contentEndOffset),
        origin: {
          kind: "markdown-fence",
          fileId,
          blockIndex,
          language: langToken as "forma" | "lisp",
          infoString,
          fenceStartLine: line.line,
          contentStartLine,
          fenceEndLine,
          ...(heading !== undefined ? { heading } : {}),
        },
        fenceStartOffset: line.start,
        contentStartOffset,
        contentEndOffset,
        fenceEndOffset,
        contentStartLine,
        contentStartColumn: 1,
        ...(heading !== undefined ? { heading } : {}),
        ...(headingLevel !== undefined ? { headingLevel } : {}),
        ...(prose !== undefined ? { prose } : {}),
      });
    }

    proseLines = [];
    i = closeIdx < lines.length ? closeIdx + 1 : lines.length;
  }

  return blocks;
}

export function extractMarkdownProgram(markdown: string, fileId = "<markdown>"): ExtractedMarkdownProgram {
  const blocks = extractMarkdownBlocks(markdown, fileId);
  const mappings: MarkdownBlockMapping[] = [];
  const parts: string[] = [];
  let virtualOffset = 0;
  let virtualLine = 1;

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (i > 0) {
      parts.push("\n\n");
      virtualOffset += 2;
      virtualLine += 2;
    }
    const virtualStartOffset = virtualOffset;
    const virtualStartLine = virtualLine;
    const code = block.code;
    parts.push(code);
    virtualOffset += code.length;
    const newlines = (code.match(/\n/g) ?? []).length;
    const virtualEndLine = virtualStartLine + newlines;
    virtualLine = virtualEndLine;

    mappings.push({
      blockIndex: block.blockIndex,
      virtualStartOffset,
      virtualEndOffset: virtualOffset,
      virtualStartLine,
      virtualEndLine,
      contentStartOffset: block.contentStartOffset,
      contentEndOffset: block.contentEndOffset,
      contentStartLine: block.contentStartLine,
      contentStartColumn: block.contentStartColumn,
    });
  }

  return {
    fileId,
    markdown,
    code: parts.join(""),
    blocks,
    mappings,
  };
}

export function remapMarkdownOffset(
  program: ExtractedMarkdownProgram,
  virtualOffset: number,
): RemappedMarkdownPosition | undefined {
  if (program.mappings.length === 0) return undefined;
  const starts = computeLineStarts(program.markdown);

  let chosen: MarkdownBlockMapping | undefined;
  for (const mapping of program.mappings) {
    if (virtualOffset >= mapping.virtualStartOffset && virtualOffset <= mapping.virtualEndOffset) {
      chosen = mapping;
      break;
    }
    if (virtualOffset < mapping.virtualStartOffset) {
      chosen ??= mapping;
      break;
    }
    chosen = mapping;
  }
  if (!chosen) return undefined;

  const clampedVirtual = Math.max(chosen.virtualStartOffset, Math.min(virtualOffset, chosen.virtualEndOffset));
  const mdOffset = chosen.contentStartOffset + (clampedVirtual - chosen.virtualStartOffset);
  const { line, column } = offsetToLineCol(starts, mdOffset, program.markdown.length);
  return { offset: mdOffset, line, column, blockIndex: chosen.blockIndex };
}

export function markdownOffsetToVirtualOffset(
  program: ExtractedMarkdownProgram,
  mdOffset: number,
): number | undefined {
  for (const mapping of program.mappings) {
    if (mdOffset >= mapping.contentStartOffset && mdOffset <= mapping.contentEndOffset) {
      return mapping.virtualStartOffset + (mdOffset - mapping.contentStartOffset);
    }
  }
  return undefined;
}

export function markdownPositionToVirtualOffset(
  program: ExtractedMarkdownProgram,
  line: number,
  column: number,
): number | undefined {
  const starts = computeLineStarts(program.markdown);
  if (line < 1 || line > starts.length) return undefined;
  const mdOffset = starts[line - 1]! + Math.max(0, column - 1);
  return markdownOffsetToVirtualOffset(program, mdOffset);
}

export function remapMarkdownSpan(program: ExtractedMarkdownProgram, span: Span): Span {
  const start = remapMarkdownOffset(program, span.startOffset);
  const end = remapMarkdownOffset(program, Math.max(span.startOffset, span.endOffset));
  if (!start || !end) return span;
  return {
    ...span,
    sourceId: program.fileId,
    startOffset: start.offset,
    endOffset: Math.max(start.offset, end.offset),
    startLine: start.line,
    startColumn: start.column,
    endLine: end.line,
    endColumn: end.column,
  };
}

export function remapMarkdownDiagnostic(program: ExtractedMarkdownProgram, diagnostic: Diagnostic): Diagnostic {
  const matches = (sourceId: string | undefined) =>
    sourceId === program.fileId || (!sourceId && diagnostic.span?.sourceId === program.fileId);

  return {
    ...diagnostic,
    ...(diagnostic.span && matches(diagnostic.span.sourceId)
      ? { span: remapMarkdownSpan(program, diagnostic.span) }
      : {}),
    ...(diagnostic.related
      ? {
          related: diagnostic.related.map((note) =>
            matches(note.span.sourceId)
              ? { ...note, span: remapMarkdownSpan(program, note.span) }
              : note,
          ),
        }
      : {}),
    ...(diagnostic.fix
      ? {
          fix: diagnostic.fix.map((edit) =>
            matches(edit.span.sourceId)
              ? { ...edit, span: remapMarkdownSpan(program, edit.span) }
              : edit,
          ),
        }
      : {}),
    ...(diagnostic.repairs
      ? {
          repairs: diagnostic.repairs.map((plan) => ({
            ...plan,
            edits: plan.edits.map((edit) =>
              matches(edit.span.sourceId)
                ? { ...edit, span: remapMarkdownSpan(program, edit.span) }
                : edit,
            ),
          })),
        }
      : {}),
  };
}

export function remapMarkdownDiagnostics(
  program: ExtractedMarkdownProgram,
  diagnostics: readonly Diagnostic[],
): readonly Diagnostic[] {
  return diagnostics.map((diag) => remapMarkdownDiagnostic(program, diag));
}

export function spliceMarkdownBlocks(
  markdown: string,
  updatedBlocks: readonly MarkdownBlockUpdate[],
): string {
  if (updatedBlocks.length === 0) return markdown;
  const blocks = extractMarkdownBlocks(markdown);
  const updatesByIndex = new Map<number, string>();
  for (const update of updatedBlocks) {
    updatesByIndex.set(update.blockIndex, update.code);
  }

  let result = markdown;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!;
    const nextCode = updatesByIndex.get(block.blockIndex);
    if (nextCode === undefined) continue;
    const normalized = nextCode.replace(/\r?\n$/, "");
    if (block.contentStartOffset === block.contentEndOffset && normalized.length > 0) {
      const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
      result = result.slice(0, block.contentStartOffset) + normalized + eol + result.slice(block.contentEndOffset);
    } else {
      result = result.slice(0, block.contentStartOffset) + normalized + result.slice(block.contentEndOffset);
    }
  }
  return result;
}
