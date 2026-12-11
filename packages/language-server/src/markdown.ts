/**
 * Language Server Markdown integration for literate `.md` / `.forma.md` documents.
 *
 * Re-exports the canonical browser-safe Markdown engine from `@forma-language/core/source`.
 */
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
} from "@forma-language/core/source";
