/**
 * Source identity, provenance, and content hashing.
 *
 * @module Source
 */

export {
  hashSourceText,
  makeSource,
  type Source,
  type SourceInput,
  type SourceOrigin,
} from "./source/source.js";

export {
  isMarkdownPath,
  extractMarkdownBlocks,
  extractMarkdownProgram,
  remapMarkdownOffset,
  markdownOffsetToVirtualOffset,
  markdownPositionToVirtualOffset,
  remapMarkdownLoc,
  remapMarkdownSpan,
  remapMarkdownDiagnostic,
  remapMarkdownDiagnostics,
  spliceMarkdownBlocks,
  type MarkdownFenceOrigin,
  type ExtractedMarkdownBlock,
  type MarkdownBlockMapping,
  type ExtractedMarkdownProgram,
  type RemappedMarkdownPosition,
  type MarkdownBlockUpdate,
} from "./source/markdown.js";

export {
  extractLiterateForma,
  type ExtractLiterateFormaOptions,
} from "./source/literate.js";
