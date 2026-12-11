import type { Diagnostic, Span } from "../diagnostic/diagnostic.js";
import type { LocatedSpan } from "../diagnostic/locations.js";
import type { Loc } from "../reader/types.js";
import type { SourceOrigin } from "./source.js";

/** Source origin metadata for a Forma/Lisp fenced block inside a Markdown document. */
export type MarkdownFenceOrigin = Extract<SourceOrigin, { readonly kind: "markdown-fence" }>;

/** A single extracted Forma/Lisp fenced code block from a Markdown document. */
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

/** Mapping between a block's virtual range in the concatenated program and its original Markdown range. */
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

/** Concatenated virtual Forma program extracted from a Markdown document, with full source mapping. */
export interface ExtractedMarkdownProgram {
  readonly fileId: string;
  readonly markdown: string;
  readonly code: string;
  readonly blocks: readonly ExtractedMarkdownBlock[];
  readonly mappings: readonly MarkdownBlockMapping[];
}

/** A 0-based offset and 1-based line/column position in the original Markdown document. */
export interface RemappedMarkdownPosition {
  readonly offset: number;
  readonly line: number;
  readonly column: number;
  readonly blockIndex: number;
}

/** Replacement code for a single extracted block in `spliceMarkdownBlocks`. */
export interface MarkdownBlockUpdate {
  readonly blockIndex: number;
  readonly code: string;
}

interface LineInfo {
  readonly lineNumber: number;
  readonly startOffset: number;
  readonly textEndOffset: number;
  readonly endOffset: number;
  readonly text: string;
  readonly eol: string;
}

const MARKDOWN_PATH_RE = /\.(?:forma\.md|md|markdown)$/i;
const OPENING_FENCE_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const CLOSING_FENCE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const ATX_HEADING_RE = /^[ \t]{0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const OPT_OUT_TOKENS = new Set(["ignore", "no-check", "skip"]);

/** Returns true when a file path, module ID, or URI refers to a Markdown document (`.md`, `.markdown`, `.forma.md`). */
export function isMarkdownPath(path: string): boolean {
  const clean = path.split(/[?#]/, 1)[0] ?? path;
  return MARKDOWN_PATH_RE.test(clean);
}

function scanLines(text: string): LineInfo[] {
  const lines: LineInfo[] = [];
  if (text.length === 0) return lines;
  let lineNumber = 1;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      const hasCr = i > start && text.charCodeAt(i - 1) === 13;
      const textEnd = hasCr ? i - 1 : i;
      lines.push({
        lineNumber,
        startOffset: start,
        textEndOffset: textEnd,
        endOffset: i + 1,
        text: text.slice(start, textEnd),
        eol: hasCr ? "\r\n" : "\n",
      });
      lineNumber++;
      start = i + 1;
    }
  }
  if (start < text.length) {
    lines.push({
      lineNumber,
      startOffset: start,
      textEndOffset: text.length,
      endOffset: text.length,
      text: text.slice(start),
      eol: "",
    });
  }
  return lines;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(starts: readonly number[], textLength: number, offset: number): { readonly line: number; readonly column: number } {
  const clamped = Math.max(0, Math.min(offset, textLength));
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid]! <= clamped) low = mid;
    else high = mid - 1;
  }
  return { line: low + 1, column: clamped - starts[low]! + 1 };
}

function parseAtxHeading(lineText: string): { readonly level: number; readonly title: string } | undefined {
  const match = ATX_HEADING_RE.exec(lineText);
  if (!match) return undefined;
  const level = match[1]!.length;
  let title = (match[2] ?? "").trim();
  // Strip optional CommonMark closing hashes preceded by whitespace.
  title = title.replace(/[ \t]+#+$/, "").trim();
  return { level, title };
}

function classifyInfoString(infoString: string): { readonly language: "forma" | "lisp" } | undefined {
  if (!infoString) return undefined;
  const tokens = infoString.split(/[\s,]+/).filter(Boolean);
  if (tokens.length === 0) return undefined;
  const first = tokens[0]!.toLowerCase();
  if (first !== "forma" && first !== "lisp") return undefined;
  for (let i = 1; i < tokens.length; i++) {
    if (OPT_OUT_TOKENS.has(tokens[i]!.toLowerCase())) return undefined;
  }
  return { language: first };
}

function formatProse(proseLines: readonly string[]): string | undefined {
  const joined = proseLines.join("\n").trim();
  return joined.length > 0 ? joined : undefined;
}

/**
 * Extract all executable Forma/Lisp fenced code blocks from a Markdown document.
 *
 * Supports backtick (```` ``` ````) and tilde (`~~~`) fences with `forma` or `lisp`
 * language tags, skipping non-Forma fences (`json`, `ts`, `sh`, etc.) and opt-out
 * fences containing `ignore`, `no-check`, or `skip` in their info string.
 */
export function extractMarkdownBlocks(markdown: string, fileId = "<markdown>"): readonly ExtractedMarkdownBlock[] {
  const lines = scanLines(markdown);
  const blocks: ExtractedMarkdownBlock[] = [];

  let i = 0;
  // Skip YAML frontmatter if present at the very start of the document.
  if (lines.length > 0 && /^---[ \t]*$/.test(lines[0]!.text)) {
    for (let j = 1; j < lines.length; j++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[j]!.text)) {
        i = j + 1;
        break;
      }
    }
  }

  let currentHeading: string | undefined;
  let currentHeadingLevel: number | undefined;
  let proseLines: string[] = [];

  while (i < lines.length) {
    const line = lines[i]!;
    const openMatch = OPENING_FENCE_RE.exec(line.text);
    const fenceIndent = openMatch?.[1] ?? "";
    const fenceRun = openMatch?.[2];
    const infoRaw = openMatch?.[3] ?? "";
    const fenceChar = fenceRun?.[0] as "`" | "~" | undefined;

    // Backtick fence info strings cannot contain backticks (avoids inline code spans).
    const isOpeningFence =
      fenceRun !== undefined &&
      fenceChar !== undefined &&
      (fenceChar === "~" || !infoRaw.includes("`"));

    if (!isOpeningFence) {
      const heading = parseAtxHeading(line.text);
      if (heading) {
        currentHeading = heading.title;
        currentHeadingLevel = heading.level;
        proseLines = [];
      } else {
        proseLines.push(line.text);
      }
      i++;
      continue;
    }

    const fenceLength = fenceRun.length;
    const infoString = infoRaw.trim();
    const fenceStartOffset = line.startOffset;
    const contentStartLineIndex = i + 1;

    // Scan for matching closing fence.
    let closeIndex = -1;
    for (let j = contentStartLineIndex; j < lines.length; j++) {
      const closeMatch = CLOSING_FENCE_RE.exec(lines[j]!.text);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLength) {
        closeIndex = j;
        break;
      }
    }

    const contentEndLineIndex = closeIndex === -1 ? lines.length - 1 : closeIndex - 1;
    const contentStartOffset =
      contentStartLineIndex < lines.length
        ? lines[contentStartLineIndex]!.startOffset
        : line.endOffset;
    const contentEndOffset =
      contentEndLineIndex >= contentStartLineIndex
        ? lines[contentEndLineIndex]!.textEndOffset
        : contentStartOffset;
    const fenceEndOffset =
      closeIndex !== -1
        ? lines[closeIndex]!.textEndOffset
        : markdown.length;

    const contentStartLine = line.lineNumber + 1;
    const contentStartColumn = 1;

    const classified = classifyInfoString(infoString);
    if (classified) {
      const blockIndex = blocks.length;
      const code = markdown.slice(contentStartOffset, contentEndOffset);
      const prose = formatProse(proseLines);
      const origin: MarkdownFenceOrigin = {
        kind: "markdown-fence",
        fileId,
        blockIndex,
        blockStartOffset: contentStartOffset,
        blockStartLine: contentStartLine,
        blockStartColumn: contentStartColumn,
      };
      blocks.push({
        blockIndex,
        language: classified.language,
        infoString,
        fenceChar,
        fenceLength,
        fenceIndent,
        code,
        origin,
        fenceStartOffset,
        contentStartOffset,
        contentEndOffset,
        fenceEndOffset,
        contentStartLine,
        contentStartColumn,
        ...(currentHeading !== undefined ? { heading: currentHeading, headingLevel: currentHeadingLevel } : {}),
        ...(prose !== undefined ? { prose } : {}),
      });
    }

    // Any fenced block (even non-Forma or ignored) separates prose from subsequent blocks.
    proseLines = [];
    i = closeIndex === -1 ? lines.length : closeIndex + 1;
  }

  return blocks;
}

function countLineFeeds(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

/**
 * Extract all Forma/Lisp fenced blocks and concatenate them into a single virtual
 * `.lisp` program string with a complete offset & line mapping back to the Markdown source.
 */
export function extractMarkdownProgram(markdown: string, fileId = "<markdown>"): ExtractedMarkdownProgram {
  const blocks = extractMarkdownBlocks(markdown, fileId);
  const mappings: MarkdownBlockMapping[] = [];
  const parts: string[] = [];

  let virtualOffset = 0;
  let virtualLine = 1;

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (i > 0) {
      parts.push("\n");
      virtualOffset += 1;
      virtualLine += 1;
    }
    const virtualStartOffset = virtualOffset;
    const virtualStartLine = virtualLine;
    parts.push(block.code);
    virtualOffset += block.code.length;
    const innerNewlines = countLineFeeds(block.code);
    const virtualEndOffset = virtualOffset;
    const virtualEndLine = virtualStartLine + innerNewlines;
    virtualLine = virtualEndLine;

    mappings.push({
      blockIndex: block.blockIndex,
      virtualStartOffset,
      virtualEndOffset,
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

const lineStartsCache = new WeakMap<ExtractedMarkdownProgram, readonly number[]>();

function getMarkdownLineStarts(program: ExtractedMarkdownProgram): readonly number[] {
  let starts = lineStartsCache.get(program);
  if (!starts) {
    starts = buildLineStarts(program.markdown);
    lineStartsCache.set(program, starts);
  }
  return starts;
}

/**
 * Remap a 0-based character offset in `program.code` back to the exact 0-based offset
 * and 1-based line/column in `program.markdown`.
 */
export function remapMarkdownOffset(
  program: ExtractedMarkdownProgram,
  virtualOffset: number,
): RemappedMarkdownPosition | undefined {
  if (program.mappings.length === 0) return undefined;
  const v = Math.max(0, Math.min(virtualOffset, program.code.length));
  let mapping: MarkdownBlockMapping | undefined;

  // Binary search for the mapping containing `v`.
  let low = 0;
  let high = program.mappings.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = program.mappings[mid]!;
    if (v < candidate.virtualStartOffset) {
      high = mid - 1;
    } else if (v > candidate.virtualEndOffset) {
      low = mid + 1;
    } else {
      mapping = candidate;
      break;
    }
  }

  // If `v` fell on a separator newline between blocks, clamp to the end of the preceding block.
  if (!mapping) {
    const fallbackIndex = Math.max(0, Math.min(high, program.mappings.length - 1));
    mapping = program.mappings[fallbackIndex]!;
  }

  const relative = Math.max(0, Math.min(v - mapping.virtualStartOffset, mapping.contentEndOffset - mapping.contentStartOffset));
  const mdOffset = mapping.contentStartOffset + relative;
  const pos = offsetToLineCol(getMarkdownLineStarts(program), program.markdown.length, mdOffset);
  return {
    offset: mdOffset,
    line: pos.line,
    column: pos.column,
    blockIndex: mapping.blockIndex,
  };
}

/**
 * Map a 0-based character offset in `program.markdown` to the corresponding
 * 0-based character offset in `program.code`, or `undefined` if outside Forma fences.
 */
export function markdownOffsetToVirtualOffset(
  program: ExtractedMarkdownProgram,
  mdOffset: number,
): number | undefined {
  for (const m of program.mappings) {
    if (mdOffset >= m.contentStartOffset && mdOffset <= m.contentEndOffset) {
      return m.virtualStartOffset + (mdOffset - m.contentStartOffset);
    }
  }
  return undefined;
}

/**
 * Map a 1-based `(line, column)` position in `program.markdown` to the corresponding
 * 0-based character offset in `program.code`, or `undefined` if outside Forma fences.
 */
export function markdownPositionToVirtualOffset(
  program: ExtractedMarkdownProgram,
  line: number,
  column: number,
): number | undefined {
  if (program.mappings.length === 0 || line < 1 || column < 1) return undefined;
  const starts = getMarkdownLineStarts(program);
  if (line > starts.length) return undefined;
  const lineStart = starts[line - 1]!;
  const nextLineStart = line < starts.length ? starts[line]! : program.markdown.length;
  const mdOffset = Math.min(lineStart + (column - 1), nextLineStart);
  return markdownOffsetToVirtualOffset(program, mdOffset);
}

/** Remap a reader `Loc` from `program.code` coordinates to `program.markdown` coordinates. */
export function remapMarkdownLoc(program: ExtractedMarkdownProgram, loc: Loc): Loc {
  const sourceId = program.fileId || loc.sourceId;
  const start = remapMarkdownOffset(program, loc.start);
  const end = remapMarkdownOffset(program, loc.end);
  if (!start || !end) {
    return sourceId !== undefined ? { ...loc, sourceId } : loc;
  }
  return {
    ...(sourceId !== undefined ? { sourceId } : {}),
    start: start.offset,
    end: end.offset,
    line: start.line,
    col: start.column,
  };
}

/** Remap a Forma diagnostic `Span` from `program.code` to exact `program.markdown` coordinates. */
export function remapMarkdownSpan(program: ExtractedMarkdownProgram, span: Span): LocatedSpan {
  const start = remapMarkdownOffset(program, span.startOffset);
  const end = remapMarkdownOffset(program, span.endOffset);
  const sourceId = program.fileId || span.sourceId;
  if (!start || !end) {
    return {
      ...span,
      sourceId,
      startLine: span.startLine ?? 1,
      startColumn: span.startColumn ?? 1,
      endLine: span.endLine ?? 1,
      endColumn: span.endColumn ?? 1,
    };
  }
  return {
    ...span,
    sourceId,
    startOffset: start.offset,
    endOffset: end.offset,
    startLine: start.line,
    startColumn: start.column,
    endLine: end.line,
    endColumn: end.column,
  };
}

function shouldRemapSpan(program: ExtractedMarkdownProgram, span: Span): boolean {
  return !span.sourceId || !program.fileId || span.sourceId === program.fileId;
}

/** Remap a single `Diagnostic` (including `related`, `fix`, and `repairs` spans) back to Markdown coordinates. */
export function remapMarkdownDiagnostic(program: ExtractedMarkdownProgram, diagnostic: Diagnostic): Diagnostic {
  const remapIfMatching = (span: Span): Span =>
    shouldRemapSpan(program, span) ? remapMarkdownSpan(program, span) : span;

  return {
    ...diagnostic,
    ...(diagnostic.span ? { span: remapIfMatching(diagnostic.span) } : {}),
    ...(diagnostic.related
      ? {
          related: diagnostic.related.map((note) => ({
            ...note,
            span: remapIfMatching({
              ...note.span,
              sourceId: note.span.sourceId || diagnostic.span?.sourceId || program.fileId,
            }),
          })),
        }
      : {}),
    ...(diagnostic.fix
      ? {
          fix: diagnostic.fix.map((edit) => ({
            ...edit,
            span: remapIfMatching({
              ...edit.span,
              sourceId: edit.span.sourceId || diagnostic.span?.sourceId || program.fileId,
            }),
          })),
        }
      : {}),
    ...(diagnostic.repairs
      ? {
          repairs: diagnostic.repairs.map((plan) => ({
            ...plan,
            edits: plan.edits.map((edit) => ({
              ...edit,
              span: remapIfMatching({
                ...edit.span,
                sourceId: edit.span.sourceId || diagnostic.span?.sourceId || program.fileId,
              }),
            })),
          })),
        }
      : {}),
  };
}

/** Remap a list of diagnostics from `program.code` back to exact `program.markdown` coordinates. */
export function remapMarkdownDiagnostics(
  program: ExtractedMarkdownProgram,
  diagnostics: readonly Diagnostic[],
): readonly Diagnostic[] {
  return diagnostics.map((d) => remapMarkdownDiagnostic(program, d));
}

function normalizeCodeForDocument(code: string, eol: string): string {
  // Strip a single trailing line terminator if the caller included one.
  const withoutTrailing = code.endsWith("\r\n")
    ? code.slice(0, -2)
    : code.endsWith("\n")
      ? code.slice(0, -1)
      : code;
  if (eol === "\r\n") {
    return withoutTrailing.replace(/\r?\n/g, "\r\n");
  }
  return withoutTrailing.replace(/\r\n/g, "\n");
}

/**
 * Losslessly replace only the contents inside the specified extracted Forma/Lisp
 * fenced blocks while preserving 100% of surrounding Markdown prose, headings,
 * tables, frontmatter, non-Forma fences, opt-out fences, and line endings.
 */
export function spliceMarkdownBlocks(
  markdown: string,
  updatedBlocks: readonly MarkdownBlockUpdate[],
): string {
  if (updatedBlocks.length === 0) return markdown;

  const blocks = extractMarkdownBlocks(markdown);
  const updates = new Map<number, string>();
  for (const update of updatedBlocks) {
    if (!Number.isInteger(update.blockIndex) || update.blockIndex < 0 || update.blockIndex >= blocks.length) {
      throw new RangeError(
        `Invalid markdown blockIndex ${update.blockIndex}: document contains ${blocks.length} Forma/Lisp block(s).`,
      );
    }
    if (updates.has(update.blockIndex)) {
      throw new RangeError(`Duplicate markdown blockIndex ${update.blockIndex} in spliceMarkdownBlocks.`);
    }
    updates.set(update.blockIndex, update.code);
  }

  const defaultEol = markdown.includes("\r\n") ? "\r\n" : "\n";
  const ordered = [...updates.entries()]
    .map(([blockIndex, code]) => ({ block: blocks[blockIndex]!, code }))
    .sort((a, b) => b.block.contentStartOffset - a.block.contentStartOffset);

  let result = markdown;
  for (const { block, code } of ordered) {
    const normalized = normalizeCodeForDocument(code, defaultEol);
    const wasEmpty = block.contentStartOffset === block.contentEndOffset;

    if (!wasEmpty) {
      if (normalized.length > 0) {
        result =
          result.slice(0, block.contentStartOffset) +
          normalized +
          result.slice(block.contentEndOffset);
      } else {
        // Removing all content from a non-empty block: also strip the single EOL before the closing fence.
        let end = block.contentEndOffset;
        if (result.startsWith("\r\n", end)) end += 2;
        else if (result.startsWith("\n", end)) end += 1;
        result = result.slice(0, block.contentStartOffset) + result.slice(end);
      }
    } else if (normalized.length > 0) {
      const hasOpeningEol = block.contentStartOffset > 0 && result.charCodeAt(block.contentStartOffset - 1) === 10;
      const prefix = hasOpeningEol ? "" : defaultEol;
      const suffix = block.contentStartOffset < block.fenceEndOffset ? defaultEol : "";
      result =
        result.slice(0, block.contentStartOffset) +
        prefix +
        normalized +
        suffix +
        result.slice(block.contentEndOffset);
    }
  }

  return result;
}
