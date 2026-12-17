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

export { sha256Bytes } from "./source/sha256.js";
export {
  FILE_MEDIA_TYPES,
  detectMediaType,
  fileSource,
  memoryFileResolver,
  withFileResolver,
  type FileRefusal,
  type FileResolver,
  type FileSource,
} from "./source/files.js";

export {
  activeEmbeddedLanguages,
  withEmbeddedLanguages,
  type EmbeddedCheckRequest,
  type EmbeddedCheckResult,
  type EmbeddedDiagnostic,
  type EmbeddedLanguageChecker,
  type EmbeddedLanguages,
} from "./source/embedded.js";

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
