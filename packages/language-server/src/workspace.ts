import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  AnalysisWorkspace,
  type CompletionItem,
  type Diagnostic,
  type DocumentSymbol,
  type Hover,
  type RenameResult,
  type SearchQuery,
  type SearchResult,
  type SemanticTokens,
  type Span,
  type WorkspaceOptions,
} from "@forma-language/core/analysis";
import {
  createSymbolIndexCache,
  type SymbolDefinition,
} from "@forma-language/core/editor";
import { hasTopLevelModuleForms, ModuleError, PACKAGE_ID_PREFIX } from "@forma-language/core/modules";
import {
  extractMarkdownProgram,
  isMarkdownPath,
  markdownOffsetToVirtualOffset,
  remapMarkdownDiagnostics,
  remapMarkdownOffset,
  remapMarkdownSpan,
  spliceMarkdownBlocks,
  type ExtractedMarkdownProgram,
  type MarkdownBlockUpdate,
} from "@forma-language/core/source";
import { TextDocument } from "vscode-languageserver-textdocument";

import {
  analyzeModuleDocument,
  diagnosticsForEntry,
  findFormaProjectRoot,
  loadProjectContext,
  moduleCompletions,
  moduleDefinition,
  moduleHover,
  moduleIdToFileUri,
  moduleReferences,
  projectStamp,
  uriToModuleId,
  type ModuleAnalysis,
  type ProjectContext,
} from "./modules.js";

export interface FormaWorkspaceOptions {
  readonly workspaceRoot?: string;
  /** Prelude files, absolute or relative to the workspace root, in load order. */
  readonly preludePaths?: readonly string[];
  readonly analysis?: WorkspaceOptions;
}

/**
 * The editor's view of a Forma workspace: the open documents, configured
 * preludes, and file-module `import` / `forma.json` graphs, analyzed by
 * `@forma-language/core`. Sources are keyed by URI, so locations in preludes and
 * imported modules are ordinary LSP locations.
 */
export class FormaWorkspace {
  readonly workspaceRoot: string;
  readonly analysis: AnalysisWorkspace;
  /** Open documents, including open preludes. */
  readonly documents = new Map<string, TextDocument>();

  readonly #analysisOptions: WorkspaceOptions | undefined;
  readonly #preludeUris: readonly string[];
  readonly #preludePaths: ReadonlyMap<string, string>;
  readonly #openByModuleId = new Map<string, TextDocument>();
  readonly #moduleIdToUri = new Map<string, string>();
  readonly #moduleSources = new Map<string, string>();
  readonly #moduleAnalyses = new Map<string, ModuleAnalysis>();
  readonly #dependencies = new Map<string, Set<string>>();
  readonly #dependents = new Map<string, Set<string>>();
  readonly #projectCache = new Map<
    string,
    { readonly root: string; readonly stamp: string; readonly project?: ProjectContext; readonly error?: ModuleError }
  >();
  readonly #symbolCache = createSymbolIndexCache();
  readonly #markdownPrograms = new Map<string, ExtractedMarkdownProgram>();
  #loading: Promise<void> | undefined;

  constructor(options: FormaWorkspaceOptions = {}) {
    this.workspaceRoot = options.workspaceRoot ?? process.cwd();
    this.#analysisOptions = options.analysis;
    this.analysis = new AnalysisWorkspace(options.analysis);
    const paths = (options.preludePaths ?? readPreludePathsFromEnv() ?? []).map((path) =>
      isAbsolute(path) ? path : resolve(this.workspaceRoot, path),
    );
    this.#preludePaths = new Map(paths.map((path) => [pathToFileURL(path).href, path]));
    this.#preludeUris = [...this.#preludePaths.keys()];
  }

  /** Load the configured preludes. Safe to call repeatedly. */
  async ready(): Promise<void> {
    this.#loading ??= (async () => {
      for (const uri of this.#preludeUris) {
        this.analysis.setPrelude(uri, await this.#readPrelude(uri));
      }
    })();
    await this.#loading;
  }

  isPrelude(uri: string): boolean {
    return this.#preludePaths.has(uri);
  }

  /**
   * Record a document's current text. Returns the open documents whose
   * analysis may have changed: this document, any reverse-importing open
   * documents, or every open document when a prelude changed.
   */
  async update(document: TextDocument): Promise<readonly TextDocument[]> {
    await this.ready();
    this.documents.set(document.uri, document);
    const moduleId = uriToModuleId(document.uri);
    this.#openByModuleId.set(moduleId, document);
    this.#moduleIdToUri.set(moduleId, document.uri);

    if (this.isPrelude(document.uri)) {
      this.#markdownPrograms.delete(document.uri);
      this.analysis.setPrelude(document.uri, document.getText());
      this.#moduleAnalyses.clear();
      return [...this.documents.values()];
    }

    let analysisText = document.getText();
    if (this.#isMarkdownDocument(document)) {
      const program = extractMarkdownProgram(analysisText, document.uri);
      this.#markdownPrograms.set(document.uri, program);
      analysisText = program.code;
    } else {
      this.#markdownPrograms.delete(document.uri);
    }

    this.analysis.setDocument(document.uri, analysisText);

    const affected = new Map<string, TextDocument>([[document.uri, document]]);
    const impactedModuleIds = this.#collectReverseDependents(moduleId);

    // If this document is a project prelude (via forma.json or package.json#forma), every open document in that project is affected.
    for (const openUri of this.documents.keys()) {
      if (openUri === document.uri) continue;
      const openId = uriToModuleId(openUri);
      const cached = this.#moduleAnalyses.get(openId);
      if (cached?.projectRoot) {
        const proj = this.#projectCache.get(cached.projectRoot)?.project;
        if (proj?.preludePath === moduleId || proj?.preludePaths?.includes(moduleId)) {
          impactedModuleIds.add(openId);
        }
      }
    }

    this.#moduleAnalyses.delete(moduleId);
    for (const depId of impactedModuleIds) {
      this.#moduleAnalyses.delete(depId);
      const openDoc = this.#openByModuleId.get(depId);
      if (openDoc) affected.set(openDoc.uri, openDoc);
    }

    // Eagerly refresh dependency graph edges for module documents so future
    // edits in imported files propagate invalidation back to this document.
    if (this.#isModuleDocument(document.uri, moduleId, analysisText)) {
      this.#getModuleAnalysis(document.uri);
    }

    return [...affected.values()];
  }

  /** Forget a closed document. A closed prelude or imported module reverts to disk and invalidates dependents. */
  async close(uri: string): Promise<readonly TextDocument[]> {
    this.documents.delete(uri);
    this.#markdownPrograms.delete(uri);
    const moduleId = uriToModuleId(uri);
    this.#openByModuleId.delete(moduleId);

    if (this.isPrelude(uri)) {
      this.analysis.setPrelude(uri, await this.#readPrelude(uri));
      this.#moduleAnalyses.clear();
      return [...this.documents.values()];
    }

    this.analysis.removeDocument(uri);
    this.#moduleAnalyses.delete(moduleId);
    this.#setDependencies(moduleId, []);

    const affected = new Map<string, TextDocument>();
    for (const depId of this.#collectReverseDependents(moduleId)) {
      this.#moduleAnalyses.delete(depId);
      const openDoc = this.#openByModuleId.get(depId);
      if (openDoc) affected.set(openDoc.uri, openDoc);
    }
    return [...affected.values()];
  }

  /** A document for converting offsets in any source, open or not. */
  document(uriOrModuleId: string): TextDocument | undefined {
    const open = this.documents.get(uriOrModuleId) ?? this.#openByModuleId.get(uriOrModuleId);
    if (open) return open;

    if (uriOrModuleId.startsWith("file:")) {
      const id = uriToModuleId(uriOrModuleId);
      const openById = this.#openByModuleId.get(id);
      if (openById) return openById;
      const text = this.#moduleSources.get(id);
      if (text !== undefined) {
        return TextDocument.create(this.#moduleIdToUri.get(id) ?? uriOrModuleId, "forma", 0, text);
      }
    }

    const mappedUri = this.#moduleIdToUri.get(uriOrModuleId);
    if (mappedUri) {
      const openMapped = this.documents.get(mappedUri);
      if (openMapped) return openMapped;
    }

    const moduleText = this.#moduleSources.get(uriOrModuleId);
    if (moduleText !== undefined) {
      const uri = mappedUri ?? moduleIdToFileUri(uriOrModuleId);
      return TextDocument.create(uri, "forma", 0, moduleText);
    }

    const text = this.analysis.text(uriOrModuleId);
    return text === undefined ? undefined : TextDocument.create(uriOrModuleId, "forma", 0, text);
  }

  // ---------------------------------------------------------------------------
  // Language service queries (module-graph aware with AnalysisWorkspace fallback)
  // ---------------------------------------------------------------------------

  diagnostics(uri: string): readonly Diagnostic[] {
    const program = this.#markdownPrograms.get(uri);
    if (program && program.blocks.length === 0) return [];
    const mod = this.#getModuleAnalysisIfModule(uri);
    const raw = mod ? diagnosticsForEntry(mod) : this.analysis.diagnostics(uri);
    return program ? remapMarkdownDiagnostics(program, raw) : raw;
  }

  hover(uri: string, offset: number): Hover | undefined {
    const virtualOffset = this.#toVirtualOffset(uri, offset);
    if (virtualOffset === undefined) return undefined;
    const mod = this.#getModuleAnalysisIfModule(uri);
    const result = mod
      ? moduleHover(mod, virtualOffset, moduleDefinition(mod, virtualOffset))
      : this.analysis.hover(uri, virtualOffset);
    if (!result) return undefined;
    return { ...result, span: this.#remapSpan(result.span) };
  }

  definition(uri: string, offset: number): SymbolDefinition | undefined {
    const virtualOffset = this.#toVirtualOffset(uri, offset);
    if (virtualOffset === undefined) return undefined;
    const mod = this.#getModuleAnalysisIfModule(uri);
    const result = mod
      ? moduleDefinition(mod, virtualOffset)
      : this.analysis.definition(uri, virtualOffset);
    if (!result) return undefined;
    return { ...result, span: this.#remapRangeOffsets(result.sourceId, result.span) };
  }

  references(
    uri: string,
    offset: number,
    options: { readonly includeDeclaration?: boolean } = {},
  ): readonly Span[] {
    const virtualOffset = this.#toVirtualOffset(uri, offset);
    if (virtualOffset === undefined) return [];
    const mod = this.#getModuleAnalysisIfModule(uri);
    let raw: readonly Span[];
    if (mod) {
      const openModuleAnalyses: ModuleAnalysis[] = [];
      for (const [openUri, openDoc] of this.documents) {
        const openId = uriToModuleId(openUri);
        const openText = this.#markdownPrograms.get(openUri)?.code ?? openDoc.getText();
        if (this.#isModuleDocument(openUri, openId, openText)) {
          const analysis = this.#getModuleAnalysis(openUri);
          if (analysis) openModuleAnalyses.push(analysis);
        }
      }
      raw = moduleReferences(mod, virtualOffset, openModuleAnalyses, options);
    } else {
      raw = this.analysis.references(uri, virtualOffset, options);
    }
    return raw.map((span) => this.#remapSpan(span));
  }

  completions(uri: string, offset: number): readonly CompletionItem[] {
    const virtualOffset = this.#toVirtualOffset(uri, offset);
    if (virtualOffset === undefined) return [];
    const mod = this.#getModuleAnalysisIfModule(uri);
    const raw = mod
      ? moduleCompletions(mod, virtualOffset)
      : this.analysis.completions(uri, virtualOffset);
    if (!this.#markdownPrograms.has(uri)) return raw;
    return raw.map((item) => ({
      ...item,
      replace: this.#remapRangeOffsets(uri, item.replace),
    }));
  }

  documentSymbols(uri: string): readonly DocumentSymbol[] {
    const program = this.#markdownPrograms.get(uri);
    if (program && program.blocks.length === 0) return [];
    const raw = this.analysis.documentSymbols(uri);
    return program ? raw.map((sym) => this.#remapDocumentSymbol(program, sym)) : raw;
  }

  prepareRename(uri: string, offset: number): Span | undefined {
    const virtualOffset = this.#toVirtualOffset(uri, offset);
    if (virtualOffset === undefined) return undefined;
    const span = this.analysis.prepareRename(uri, virtualOffset);
    return span ? this.#remapSpan(span) : undefined;
  }

  rename(uri: string, offset: number, newName: string): RenameResult {
    const virtualOffset = this.#toVirtualOffset(uri, offset);
    if (virtualOffset === undefined) {
      return { ok: false, message: "Cannot rename outside a Forma code block." };
    }
    const result = this.analysis.rename(uri, virtualOffset, newName);
    if (!result.ok) return result;
    return {
      ...result,
      edits: result.edits.map((edit) => ({
        ...edit,
        span: this.#remapSpan(edit.span),
      })),
    };
  }

  semanticTokens(uri: string): SemanticTokens {
    return this.analysis.semanticTokens(uri);
  }

  format(uri: string): string | undefined {
    const program = this.#markdownPrograms.get(uri);
    if (!program) return this.analysis.format(uri);
    if (program.blocks.length === 0) return program.markdown;
    const formatter = new AnalysisWorkspace();
    const updates: MarkdownBlockUpdate[] = [];
    for (const block of program.blocks) {
      const blockUri = `${uri}#forma-block-${block.blockIndex}`;
      formatter.setDocument(blockUri, block.code);
      const formattedBlock = formatter.format(blockUri);
      formatter.removeDocument(blockUri);
      if (formattedBlock === undefined) continue;
      const trimmed = formattedBlock.replace(/\r?\n$/, "");
      if (trimmed !== block.code) {
        updates.push({ blockIndex: block.blockIndex, code: trimmed });
      }
    }
    return spliceMarkdownBlocks(program.markdown, updates);
  }

  search(query: SearchQuery): readonly SearchResult[] {
    return this.analysis.search(query);
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  #isMarkdownDocument(document: TextDocument): boolean {
    return isMarkdownPath(document.uri) || document.languageId === "markdown";
  }

  #toVirtualOffset(uri: string, offset: number): number | undefined {
    const program = this.#markdownPrograms.get(uri);
    if (!program) return offset;
    return markdownOffsetToVirtualOffset(program, offset);
  }

  #remapSpan(span: Span): Span {
    const program = this.#markdownPrograms.get(span.sourceId);
    return program ? remapMarkdownSpan(program, span) : span;
  }

  #remapRangeOffsets(
    uri: string,
    range: { readonly start: number; readonly end: number },
  ): { readonly start: number; readonly end: number } {
    const program = this.#markdownPrograms.get(uri);
    if (!program) return range;
    const start = remapMarkdownOffset(program, range.start)?.offset ?? range.start;
    const end = remapMarkdownOffset(program, Math.max(range.start, range.end))?.offset ?? range.end;
    return { start, end: Math.max(start, end) };
  }

  #remapDocumentSymbol(program: ExtractedMarkdownProgram, symbol: DocumentSymbol): DocumentSymbol {
    return {
      ...symbol,
      span: remapMarkdownSpan(program, symbol.span),
      selectionSpan: remapMarkdownSpan(program, symbol.selectionSpan),
    };
  }

  #isModuleDocument(uri: string, moduleId: string, text: string): boolean {
    if (this.isPrelude(uri)) return false;
    if (hasTopLevelModuleForms(text)) return true;
    if ((this.#dependents.get(moduleId)?.size ?? 0) > 0) return true;
    if (uri.startsWith("file:")) {
      const loaded = this.#getProject(moduleId);
      if (loaded.error) return true;
      if (
        (loaded.project?.preludePaths?.length ?? 0) > 0 &&
        !loaded.project!.preludePaths!.includes(moduleId)
      ) {
        return true;
      }
      if (loaded.project?.preludePath && loaded.project.preludePath !== moduleId) {
        return true;
      }
    }
    return false;
  }

  #getModuleAnalysisIfModule(uri: string): ModuleAnalysis | undefined {
    const doc = this.documents.get(uri);
    if (!doc) return undefined;
    const moduleId = uriToModuleId(uri);
    const analysisText = this.#markdownPrograms.get(uri)?.code ?? doc.getText();
    if (!this.#isModuleDocument(uri, moduleId, analysisText)) return undefined;
    return this.#getModuleAnalysis(uri);
  }

  #getModuleAnalysis(uri: string): ModuleAnalysis | undefined {
    const doc = this.documents.get(uri);
    if (!doc) return undefined;
    const moduleId = uriToModuleId(uri);
    const cached = this.#moduleAnalyses.get(moduleId);
    if (cached && this.#isProjectFresh(cached)) {
      return cached;
    }

    const entryText = this.#markdownPrograms.get(uri)?.code ?? doc.getText();
    const analysis = analyzeModuleDocument(uri, moduleId, entryText, {
      workspaceRoot: this.workspaceRoot,
      getOpenText: (id) => {
        const open = this.#openByModuleId.get(id);
        return open ? (this.#markdownPrograms.get(open.uri)?.code ?? open.getText()) : undefined;
      },
      getOpenUri: (id) => this.#openByModuleId.get(id)?.uri,
      getProject: (entryPath) => this.#getProject(entryPath),
      inferOptions: this.#analysisOptions?.inferOptions,
      symbolCache: this.#symbolCache,
    });

    this.#moduleAnalyses.set(moduleId, analysis);
    this.#setDependencies(moduleId, analysis.dependencies);
    for (const [id, text] of analysis.sources) {
      this.#moduleSources.set(id, text);
    }
    for (const [id, targetUri] of analysis.moduleIdToUri) {
      // Never overwrite an open document's canonical client URI.
      if (!this.#openByModuleId.has(id) || id.startsWith(PACKAGE_ID_PREFIX)) {
        this.#moduleIdToUri.set(id, targetUri);
      }
    }
    return analysis;
  }

  #isProjectFresh(analysis: ModuleAnalysis): boolean {
    if (!analysis.projectRoot) return true;
    return analysis.projectStamp === projectStamp(analysis.projectRoot);
  }

  #getProject(entryPath: string): {
    readonly root?: string;
    readonly stamp?: string;
    readonly project?: ProjectContext;
    readonly error?: ModuleError;
  } {
    const root = findFormaProjectRoot(dirname(entryPath), this.workspaceRoot);
    if (!root) return {};
    const stamp = projectStamp(root);
    const cached = this.#projectCache.get(root);
    if (cached && cached.stamp === stamp) {
      return cached;
    }
    for (const [id, analysis] of this.#moduleAnalyses) {
      if (analysis.projectRoot === root) this.#moduleAnalyses.delete(id);
    }
    try {
      const project = loadProjectContext(root);
      const entry = { root, stamp: project.stamp, project };
      this.#projectCache.set(root, entry);
      return entry;
    } catch (error) {
      if (error instanceof ModuleError) {
        const entry = { root, stamp, error };
        this.#projectCache.set(root, entry);
        return entry;
      }
      throw error;
    }
  }

  #setDependencies(importerId: string, dependencies: readonly string[]): void {
    const previous = this.#dependencies.get(importerId);
    if (previous) {
      for (const dep of previous) {
        const rev = this.#dependents.get(dep);
        if (rev) {
          rev.delete(importerId);
          if (rev.size === 0) this.#dependents.delete(dep);
        }
      }
    }
    if (dependencies.length === 0) {
      this.#dependencies.delete(importerId);
      return;
    }
    const next = new Set(dependencies);
    this.#dependencies.set(importerId, next);
    for (const dep of next) {
      let rev = this.#dependents.get(dep);
      if (!rev) {
        rev = new Set();
        this.#dependents.set(dep, rev);
      }
      rev.add(importerId);
    }
  }

  #collectReverseDependents(moduleId: string): Set<string> {
    const visited = new Set<string>();
    const queue = [moduleId];
    while (queue.length > 0) {
      const current = queue.pop()!;
      for (const dependent of this.#dependents.get(current) ?? []) {
        if (dependent === moduleId || visited.has(dependent)) continue;
        visited.add(dependent);
        queue.push(dependent);
      }
    }
    return visited;
  }

  async #readPrelude(uri: string): Promise<string> {
    const path = this.#preludePaths.get(uri)!;
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      throw new Error(`Cannot read prelude ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function readPreludePathsFromEnv(): readonly string[] | undefined {
  const raw = process.env["FORMA_LANGUAGE_SERVER_PRELUDES"];
  if (raw === undefined) return undefined;
  if (raw.trim() === "" || raw === "0" || raw.toLowerCase() === "none") return [];
  return raw
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
}
