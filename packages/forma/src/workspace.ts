import { resourceIndexer, type WorkspaceSymbol } from "./navigation.js";
import { extractMarkdownBlocks, hashSourceText, isMarkdownPath, type ExtractedMarkdownBlock } from "@forma-language/core/source";
import type { Language, LanguageBatchEmitDeclaration, LanguageBatchEmitResult, LanguageBatchSource } from "@forma-language/host";

export interface WorkspaceOptions {
  /** Retain expanded expressions and named holes for syntax-aware tools. */
  readonly includeSyntax?: boolean;
  readonly sources?: readonly (Omit<LanguageBatchSource, "source"> & { readonly source?: string })[];
  readonly resolve?: (path: string) => string | Promise<string>;
}

export type WorkspaceDeclaration = Pick<LanguageBatchEmitDeclaration, "summary" | "payload" | "payloadContractId" | "syntax" | "formName"> & {
  readonly identity?: string;
  readonly provenance: Pick<LanguageBatchEmitDeclaration, "path" | "span" | "sourceMap" | "origin" | "resolvedBindings"> & {
    readonly fence?: Pick<ExtractedMarkdownBlock, "language" | "blockIndex" | "fenceStartOffset" | "fenceEndOffset">;
  };
};

export interface WorkspaceSnapshot extends Pick<LanguageBatchEmitResult, "ok" | "diagnostics"> {
  readonly assets: LanguageBatchEmitResult["assets"];
  readonly revision: string;
  readonly symbols: readonly WorkspaceSymbol[];
  readonly hasModules: boolean;
  readonly sources: readonly LanguageBatchSource[];
  readonly declarations: readonly WorkspaceDeclaration[];
}

export interface Workspace {
  update(source: LanguageBatchSource): void;
  remove(path: string): boolean;
  check(): Promise<WorkspaceSnapshot>;
}

// Preserve every UTF-16 code unit, including both halves of surrogate pairs.
// Compiler diagnostics, fixes and expansion maps then share the editor's offsets.
export function prepareDocumentSource({ path, source, format }: LanguageBatchSource) {
  const markdown = format === "markdown" || (format !== "lisp" && isMarkdownPath(path));
  const blocks = markdown ? extractMarkdownBlocks(source, path) : [];
  let cursor = 0;
  const blank = (end: number) => source.slice(cursor, end).replace(/[^\r\n]/g, " ");
  let program = "";
  for (const block of blocks) {
    program += blank(block.contentStartOffset) + source.slice(block.contentStartOffset, block.contentEndOffset);
    cursor = block.contentEndOffset;
  }
  return { blocks, input: { path, source: markdown ? program + blank(source.length) : source, format: "lisp" as const } };
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

export async function createWorkspace(language: Language, options: WorkspaceOptions = {}): Promise<Workspace> {
  const indexResources = resourceIndexer(language.formDescriptors?.() ?? []);
  const documents = new Map<string, LanguageBatchSource>();
  // Updates replace the document object. Removed revisions can be collected.
  const cache = new WeakMap<LanguageBatchSource, ReturnType<typeof prepareDocumentSource> & ReturnType<typeof indexResources>>();
  function prepareDocument(doc: LanguageBatchSource) {
    let cached = cache.get(doc);
    if (!cached) {
      const result = prepareDocumentSource(doc);
      cached = { ...result, ...indexResources(result.input) };
      cache.set(doc, cached);
    }
    return cached;
  }
  function update({ path, source, format }: LanguageBatchSource) {
    if (!path || typeof source !== "string") throw new TypeError("Expected a path and source text");
    documents.set(path, { path, source, format: format ?? documents.get(path)?.format ?? "auto" });
  }
  for (const entry of options.sources ?? []) {
    if (documents.has(entry.path)) throw new Error("Duplicate workspace path " + entry.path);
    const source = entry.source ?? await options.resolve?.(entry.path);
    if (source === undefined) throw new Error("Missing source for " + entry.path);
    update({ ...entry, source });
  }

  return {
    update,
    remove: path => documents.delete(path),
    async check() {
      const sources = [...documents.keys()].sort().map(path => documents.get(path)!);
      const revision = hashSourceText(JSON.stringify(sources));
      const prepared = new Map(sources.map(doc => [doc.path, prepareDocument(doc)]));
      const files = [...prepared.values()];
      const inputs = files.map(doc => doc.input);
      const symbols = files.flatMap(doc => doc.symbols);
      const hasModules = files.some(doc => doc.hasModules);
      const { ok, diagnostics, declarations, assets } = inputs.length
        ? await language.emitMany(inputs, { sharedScope: true })
        : { ok: true, diagnostics: [], declarations: [], assets: [] };
      const results = declarations.map(({ path, span, summary, payload, payloadContractId, syntax, formName, sourceMap, origin, resolvedBindings }) => {
        const block = span && prepared.get(path)?.blocks.find(b =>
          span.sourceId === path && span.startOffset >= b.contentStartOffset && span.endOffset <= b.contentEndOffset);
        const fence = block && {
          language: block.language, blockIndex: block.blockIndex,
          fenceStartOffset: block.fenceStartOffset, fenceEndOffset: block.fenceEndOffset,
        };
        return {
          summary, payload, payloadContractId,
          ...(options.includeSyntax && syntax && { syntax }),
          ...(options.includeSyntax && formName && { formName }),
          ...(summary.name === undefined ? {} : { identity: JSON.stringify([summary.resultType, summary.name]) }),
          provenance: { path, span, origin, sourceMap, ...(resolvedBindings && { resolvedBindings }), ...(fence && { fence }) },
        };
      });
      return freeze(structuredClone({ revision, sources, ok, diagnostics, declarations: results, symbols, hasModules, assets }));
    },
  };
}
