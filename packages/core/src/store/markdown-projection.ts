/**
 * Markdown as the Main Ontology Export & Transactional Store Projection Format.
 *
 * - `exportSnapshotToMarkdown`: projects an immutable `Snapshot` + `DefinitionIndex`
 *   into clean, reviewable Markdown documents with optional YAML metadata frontmatter,
 *   semantic section headings (`entity`, `type`, `error`, `service`, `query`,
 *   `workflow-model`, `define`, `test`), preserved docstrings/prose, and clean
 *   fenced ```forma blocks. Supports lossless surgical updates when `originalMarkdown`
 *   is provided, preserving 100% of hand-written prose, headings, and non-Forma blocks.
 * - `importMarkdownAsTransaction`: extracts fenced ```forma / ```lisp code from
 *   edited `.md` files (mirroring `@forma-language/core/source` Markdown extraction rules),
 *   diffs against `baseSnapshot`/`baseIndex`, ignores prose-only edits when computing
 *   semantic `DefHash` deltas (producing 0 semantic ops for prose-only changes), and
 *   returns a minimal `TransactionProposal` ready for `TransactionalStore` +
 *   `evaluateBranchPolicies`.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import type { LispFormatOptions } from "../Formatter.js";
import { parse, toSExprMany } from "../reader/index.js";
import { headSym } from "../reader/types.js";
import {
  extractMarkdownBlocks,
  extractMarkdownProgram,
  isMarkdownPath,
} from "../source/markdown.js";
import {
  applySpanEdits,
  compareStrings,
  inspectDeclarationHeader,
  prepareSnapshotProjection,
  sortEntriesDeterministically,
  splitQualifiedName,
  type ExportEntry,
  type SpanEdit,
} from "./projection-helpers.js";
import {
  importSourcesAsTransaction,
  type ImportSourcesOptions,
  type ProjectionSnapshot,
} from "./projection.js";
import type { QualifiedName, TransactionProposal } from "./tx-types.js";
import type { DefinitionIndex } from "./types.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ProjectedMarkdownModule {
  /** Snapshot module identifier (e.g. `"hr.md"` or `"domain/math.lisp"`). */
  readonly id: string;
  /** Output Markdown file path (e.g. `"hr.md"` or `"domain/math.md"`). */
  readonly path: string;
  /** Rendered Markdown document. */
  readonly markdown: string;
  /** Number of definitions projected into this document. */
  readonly definitionCount: number;
}

export interface MarkdownDocumentInput {
  /** Logical module ID or Markdown file path. */
  readonly id: string;
  /** Raw Markdown document content. */
  readonly markdown: string;
}

export interface ExportMarkdownOptions {
  /** Explicit module ordering; unlisted modules follow in deterministic lexicographical order. */
  readonly moduleOrder?: readonly string[] | undefined;
  /** Branch name recorded in YAML frontmatter (when `includeFrontmatter !== false`). */
  readonly branch?: string | undefined;
  /**
   * Include YAML metadata frontmatter (`forma_ontology: true`, `branch`, `snapshot`,
   * `policies`, `definitions`). Default: `true`.
   */
  readonly includeFrontmatter?: boolean | undefined;
  /** Fence language tag for newly emitted code blocks (`"forma"` or `"lisp"`). Default: `"forma"`. */
  readonly fenceLanguage?: "forma" | "lisp" | undefined;
  /**
   * Group definitions into semantic Markdown sections (`## Entities`, `## Types`,
   * `## Errors`, `## Services`, `## Queries`, `## Workflow Models`, `## Definitions`,
   * `## Tests`). Default: `true`.
   */
  readonly groupByKind?: boolean | undefined;
  /**
   * Emit definition docstrings as Markdown prose paragraphs above their fenced
   * block when generating fresh Markdown. Default: `true`.
   */
  readonly emitDocstringsAsProse?: boolean | undefined;
  /**
   * Optional original Markdown documents keyed by `moduleId` (or output `.md` path).
   * When supplied, performs lossless surgical updates:
   * - Unchanged modules are returned verbatim.
   * - Modified, renamed, or removed definitions are updated in place inside their
   *   existing fenced blocks while preserving 100% of hand-written prose, headings,
   *   and non-Forma code blocks.
   * - Newly added definitions are appended cleanly in new fenced blocks.
   */
  readonly originalMarkdown?:
    | ReadonlyMap<string, string>
    | readonly MarkdownDocumentInput[]
    | undefined;
  /** Formatting options passed to the Lisp pretty-printer for synthesized definitions. */
  readonly formatOptions?: LispFormatOptions | undefined;
  /**
   * Rewrite free symbol references in callers when a dependency was renamed in
   * `snapshot.bindings` without rehashing the caller. Default: `true`.
   */
  readonly rewriteRenamedReferences?: boolean | undefined;
}

export interface ImportMarkdownOptions extends ImportSourcesOptions {
  /**
   * Optional custom Markdown-to-Forma code extractor (compatible with
   * `extractMarkdownProgram(markdown, fileId).code` from `@forma-language/core/source`).
   * Uses the built-in browser-safe fenced block extractor when omitted.
   */
  readonly extractCode?: ((markdown: string, fileId?: string) => string) | undefined;
}

function detectEol(text: string): "\n" | "\r\n" {
  const idx = text.indexOf("\n");
  if (idx > 0 && text[idx - 1] === "\r") return "\r\n";
  return "\n";
}

function extractFormaCodeFromMarkdown(markdown: string, fileId?: string): string {
  return extractMarkdownProgram(markdown, fileId).code;
}

// ---------------------------------------------------------------------------
// Path & frontmatter helpers
// ---------------------------------------------------------------------------

/** Convert a snapshot `moduleId` to its canonical Markdown output path. */
export function moduleIdToMarkdownPath(moduleId: string): string {
  if (isMarkdownPath(moduleId)) {
    return moduleId;
  }
  const lower = moduleId.toLowerCase();
  if (lower.endsWith(".lisp")) {
    return `${moduleId.slice(0, -5)}.md`;
  }
  return `${moduleId}.md`;
}

function stripMarkdownExtension(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".markdown")) return path.slice(0, -9);
  if (lower.endsWith(".md")) return path.slice(0, -3);
  return path;
}

function titleFromModuleId(moduleId: string): string {
  let stem = moduleId;
  const lower = stem.toLowerCase();
  if (lower.endsWith(".markdown")) stem = stem.slice(0, -9);
  else if (lower.endsWith(".md")) stem = stem.slice(0, -3);
  else if (lower.endsWith(".lisp")) stem = stem.slice(0, -5);
  return stem || moduleId;
}

function parseFrontmatterModuleId(markdown: string): string | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return undefined;
  const body = match[1]!;
  const modMatch = /^module_id:\s*(.+?)\s*$/m.exec(body);
  if (!modMatch) return undefined;
  const raw = modMatch[1]!.trim();
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"))
  ) {
    return raw.slice(1, -1);
  }
  return raw;
}

function formatYamlScalar(value: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value)) return value;
  return JSON.stringify(value);
}

function buildOntologyFrontmatter(params: {
  readonly moduleId: string;
  readonly path: string;
  readonly branch?: string | undefined;
  readonly snapshot: ProjectionSnapshot;
  readonly definitionCount: number;
  readonly eol: "\n" | "\r\n";
}): string {
  const lines: string[] = ["---", "forma_ontology: true"];
  if (params.path !== params.moduleId) {
    lines.push(`module_id: ${formatYamlScalar(params.moduleId)}`);
  }
  if (params.branch) {
    lines.push(`branch: ${formatYamlScalar(params.branch)}`);
  }
  lines.push(`snapshot: ${formatYamlScalar(params.snapshot.hash)}`);
  if (params.snapshot.policies) {
    lines.push(`policies: ${formatYamlScalar(params.snapshot.policies)}`);
  }
  lines.push(`definitions: ${params.definitionCount}`);
  lines.push("---");
  return lines.join(params.eol);
}

/**
 * If an existing Markdown document has `forma_ontology: true` frontmatter, update
 * only the metadata fields (`branch`, `snapshot`, `policies`, `definitions`) in
 * place when the module actually changed. Non-ontology frontmatter is never touched.
 */
function updateExistingOntologyFrontmatter(
  markdown: string,
  params: {
    readonly branch?: string | undefined;
    readonly snapshot: ProjectionSnapshot;
    readonly definitionCount: number;
  },
): string {
  const match = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(markdown);
  if (!match) return markdown;
  const open = match[1]!;
  const body = match[2]!;
  const close = match[3]!;
  if (!/^forma_ontology:\s*true\s*$/m.test(body)) {
    return markdown;
  }

  const eol = open.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(/\r?\n/);
  const replaceOrKeep = (key: string, value: string | undefined): void => {
    if (value === undefined) return;
    const prefix = `${key}:`;
    const idx = lines.findIndex((l) => l.startsWith(prefix));
    if (idx >= 0) {
      lines[idx] = `${key}: ${value}`;
    }
  };

  if (params.branch) replaceOrKeep("branch", formatYamlScalar(params.branch));
  replaceOrKeep("snapshot", formatYamlScalar(params.snapshot.hash));
  if (params.snapshot.policies) {
    replaceOrKeep("policies", formatYamlScalar(params.snapshot.policies));
  }
  replaceOrKeep("definitions", String(params.definitionCount));

  return open + lines.join(eol) + close + markdown.slice(match[0].length);
}

// ---------------------------------------------------------------------------
// Ontology section classification & fresh Markdown rendering
// ---------------------------------------------------------------------------

type OntologySectionKey =
  | "entity"
  | "type"
  | "error"
  | "service"
  | "query"
  | "workflow-model"
  | "define"
  | "test"
  | "declaration";

interface OntologySectionSpec {
  readonly key: OntologySectionKey;
  readonly heading: string;
}

const ONTOLOGY_SECTIONS: readonly OntologySectionSpec[] = [
  { key: "entity", heading: "Entities" },
  { key: "type", heading: "Types" },
  { key: "error", heading: "Errors" },
  { key: "service", heading: "Services" },
  { key: "query", heading: "Queries" },
  { key: "workflow-model", heading: "Workflow Models" },
  { key: "define", heading: "Definitions" },
  { key: "test", heading: "Tests" },
  { key: "declaration", heading: "Declarations" },
];

function classifySection(
  entry: ExportEntry,
  renderedSource: string,
): OntologySectionKey {
  const parsed = parse(renderedSource);
  const exprs = toSExprMany(parsed.redTree, "<section>");
  const top = exprs[0];
  const head = top && top._tag === "List" ? headSym(top) : undefined;

  switch (head) {
    case "entity":
      return "entity";
    case "type":
    case "__sum-type":
      return "type";
    case "error":
      return "error";
    case "service":
    case "__service":
    case "layer":
    case "__layer":
      return "service";
    case "query":
    case "query-preset":
      return "query";
    case "workflow-model":
      return "workflow-model";
    case "define":
    case "__operation":
    case "class":
    case "typeclass":
    case "__typeclass":
    case "instance":
    case "form":
    case "macro":
    case "__macro":
      return "define";
    case "test":
    case "law":
    case "invariant":
    case "property":
      return "test";
  }

  switch (entry.record?.kind) {
    case "type":
      return "type";
    case "error":
      return "error";
    case "service":
    case "layer":
      return "service";
    case "test":
      return "test";
    case "define":
    case "class":
    case "instance":
    case "form":
    case "macro":
      return "define";
    default:
      return "declaration";
  }
}

function renderEntriesAsMarkdownBody(
  entries: readonly ExportEntry[],
  renderedByQualified: ReadonlyMap<QualifiedName, { readonly source: string; readonly modified: boolean }>,
  options: {
    readonly fenceLanguage: "forma" | "lisp";
    readonly emitDocstringsAsProse: boolean;
    readonly eol: "\n" | "\r\n";
  },
): string {
  const chunks: string[] = [];
  let pendingPlain: string[] = [];

  const flushPlain = (): void => {
    if (pendingPlain.length === 0) return;
    const code = pendingPlain.join(`${options.eol}${options.eol}`);
    chunks.push(
      `\`\`\`${options.fenceLanguage}${options.eol}${code}${options.eol}\`\`\``,
    );
    pendingPlain = [];
  };

  for (const entry of entries) {
    const source = renderedByQualified.get(entry.qualifiedName)!.source;
    const doc = options.emitDocstringsAsProse ? entry.meta?.docstring?.trim() : undefined;
    if (doc) {
      flushPlain();
      chunks.push(
        `${doc}${options.eol}${options.eol}\`\`\`${options.fenceLanguage}${options.eol}${source}${options.eol}\`\`\``,
      );
    } else {
      pendingPlain.push(source);
    }
  }
  flushPlain();

  return chunks.join(`${options.eol}${options.eol}`);
}

function renderFreshMarkdownModule(
  moduleId: string,
  path: string,
  entries: readonly ExportEntry[],
  renderedByQualified: ReadonlyMap<QualifiedName, { readonly source: string; readonly modified: boolean }>,
  snapshot: ProjectionSnapshot,
  options: {
    readonly branch?: string | undefined;
    readonly includeFrontmatter: boolean;
    readonly fenceLanguage: "forma" | "lisp";
    readonly groupByKind: boolean;
    readonly emitDocstringsAsProse: boolean;
  },
): string {
  const eol: "\n" = "\n";
  const parts: string[] = [];

  if (options.includeFrontmatter) {
    parts.push(
      buildOntologyFrontmatter({
        moduleId,
        path,
        branch: options.branch,
        snapshot,
        definitionCount: entries.length,
        eol,
      }),
    );
  }

  parts.push(`# ${titleFromModuleId(moduleId)}`);

  if (entries.length === 0) {
    return `${parts.join("\n\n")}\n`;
  }

  if (!options.groupByKind) {
    const sorted = sortEntriesDeterministically(entries, moduleId);
    parts.push(
      renderEntriesAsMarkdownBody(sorted, renderedByQualified, {
        fenceLanguage: options.fenceLanguage,
        emitDocstringsAsProse: options.emitDocstringsAsProse,
        eol,
      }),
    );
    return `${parts.join("\n\n")}\n`;
  }

  const bySection = new Map<OntologySectionKey, ExportEntry[]>();
  for (const entry of entries) {
    const source = renderedByQualified.get(entry.qualifiedName)!.source;
    const section = classifySection(entry, source);
    let list = bySection.get(section);
    if (!list) {
      list = [];
      bySection.set(section, list);
    }
    list.push(entry);
  }

  for (const spec of ONTOLOGY_SECTIONS) {
    const sectionEntries = bySection.get(spec.key);
    if (!sectionEntries || sectionEntries.length === 0) continue;
    const sorted = sortEntriesDeterministically(sectionEntries, moduleId);
    const body = renderEntriesAsMarkdownBody(sorted, renderedByQualified, {
      fenceLanguage: options.fenceLanguage,
      emitDocstringsAsProse: options.emitDocstringsAsProse,
      eol,
    });
    parts.push(`## ${spec.heading}\n\n${body}`);
  }

  return `${parts.join("\n\n")}\n`;
}

// ---------------------------------------------------------------------------
// Lossless surgical Markdown update
// ---------------------------------------------------------------------------

function normalizeOriginalMarkdown(
  input: ExportMarkdownOptions["originalMarkdown"],
): ReadonlyMap<string, string> {
  if (!input) return new Map();
  if (input instanceof Map) return input;
  const map = new Map<string, string>();
  for (const item of input as readonly MarkdownDocumentInput[]) {
    map.set(item.id, item.markdown);
  }
  return map;
}

function projectModuleWithOriginalMarkdown(
  moduleId: string,
  origMarkdown: string,
  entries: readonly ExportEntry[],
  renderedByQualified: ReadonlyMap<QualifiedName, { readonly source: string; readonly modified: boolean }>,
  snapshot: ProjectionSnapshot,
  options: {
    readonly branch?: string | undefined;
    readonly fenceLanguage: "forma" | "lisp";
    readonly groupByKind: boolean;
    readonly emitDocstringsAsProse: boolean;
  },
): string {
  const blocks = extractMarkdownBlocks(origMarkdown, moduleId);
  const eol = detectEol(origMarkdown);

  const entryByLocalName = new Map<string, ExportEntry>();
  for (const entry of entries) {
    entryByLocalName.set(entry.localName, entry);
  }

  const placedQualified = new Set<QualifiedName>();
  const docEdits: SpanEdit[] = [];
  let anyChange = false;

  for (const block of blocks) {
    const parsed = parse(block.code);
    const topExprs = toSExprMany(parsed.redTree, `${moduleId}#block-${block.blockIndex}`);
    const blockEdits: SpanEdit[] = [];
    let blockChanged = false;

    const origDecls: Array<{
      readonly name: string;
      readonly start: number;
      readonly end: number;
      readonly text: string;
    }> = [];

    topExprs.forEach((expr, idx) => {
      const header = inspectDeclarationHeader(expr, idx);
      if (!header) return;
      origDecls.push({
        name: header.name,
        start: expr.loc.start,
        end: expr.loc.end,
        text: block.code.slice(expr.loc.start, expr.loc.end),
      });
    });

    for (const decl of origDecls) {
      // 1. Direct match by current local name
      const direct = entryByLocalName.get(decl.name);
      if (direct && !placedQualified.has(direct.qualifiedName)) {
        placedQualified.add(direct.qualifiedName);
        const rendered = renderedByQualified.get(direct.qualifiedName)!;
        if (rendered.source !== decl.text) {
          blockChanged = true;
          anyChange = true;
          blockEdits.push({
            start: decl.start,
            end: decl.end,
            replacement: rendered.source,
          });
        }
        continue;
      }

      // 2. Match by original name (in-place rename)
      const renamed = entries.find((e) => {
        if (placedQualified.has(e.qualifiedName)) return false;
        const origName = e.record?.name ?? e.meta?.displayName;
        return origName === decl.name;
      });

      if (renamed) {
        placedQualified.add(renamed.qualifiedName);
        const rendered = renderedByQualified.get(renamed.qualifiedName)!;
        if (rendered.source !== decl.text) {
          blockChanged = true;
          anyChange = true;
          blockEdits.push({
            start: decl.start,
            end: decl.end,
            replacement: rendered.source,
          });
        }
        continue;
      }

      // 3. Declaration was removed or moved out of this module
      blockChanged = true;
      anyChange = true;
      let removeStart = decl.start;
      let removeEnd = decl.end;
      while (removeEnd < block.code.length && (block.code[removeEnd] === "\r" || block.code[removeEnd] === "\n")) {
        const ch = block.code[removeEnd]!;
        removeEnd++;
        if (ch === "\n" && removeEnd - decl.end >= 2) break;
      }
      if (removeStart > 0 && block.code[removeStart - 1] === "\n" && removeEnd === block.code.length) {
        removeStart--;
        if (removeStart > 0 && block.code[removeStart - 1] === "\r") removeStart--;
      }
      blockEdits.push({ start: removeStart, end: removeEnd, replacement: "" });
    }

    if (blockChanged) {
      const updatedBlockCode = applySpanEdits(block.code, blockEdits);
      if (updatedBlockCode.trim().length === 0) {
        // Every declaration in this fence was removed: remove the fence cleanly.
        let fenceRemoveStart = block.fenceStartOffset;
        let fenceRemoveEnd = block.fenceEndOffset;
        if (fenceRemoveEnd < origMarkdown.length && origMarkdown[fenceRemoveEnd] === "\n") {
          fenceRemoveEnd += 1;
        } else if (
          fenceRemoveEnd + 1 < origMarkdown.length &&
          origMarkdown[fenceRemoveEnd] === "\r" &&
          origMarkdown[fenceRemoveEnd + 1] === "\n"
        ) {
          fenceRemoveEnd += 2;
        } else if (fenceRemoveStart > 0 && origMarkdown[fenceRemoveStart - 1] === "\n") {
          fenceRemoveStart -= 1;
          if (fenceRemoveStart > 0 && origMarkdown[fenceRemoveStart - 1] === "\r") {
            fenceRemoveStart -= 1;
          }
        }
        docEdits.push({
          start: fenceRemoveStart,
          end: fenceRemoveEnd,
          replacement: "",
        });
      } else {
        docEdits.push({
          start: block.contentStartOffset,
          end: block.contentEndOffset,
          replacement: updatedBlockCode,
        });
      }
    }
  }

  // Newly added or moved-in definitions
  const unplaced = entries
    .filter((e) => !placedQualified.has(e.qualifiedName))
    .sort((a, b) => compareStrings(a.localName, b.localName) || compareStrings(a.defHash, b.defHash));

  if (!anyChange && unplaced.length === 0) {
    // 100% unchanged: return original Markdown bytes verbatim!
    return origMarkdown;
  }

  let updated = applySpanEdits(origMarkdown, docEdits);

  if (unplaced.length > 0) {
    const appendedChunks: string[] = [];
    if (options.groupByKind) {
      const bySection = new Map<OntologySectionKey, ExportEntry[]>();
      for (const entry of unplaced) {
        const source = renderedByQualified.get(entry.qualifiedName)!.source;
        const section = classifySection(entry, source);
        let list = bySection.get(section);
        if (!list) {
          list = [];
          bySection.set(section, list);
        }
        list.push(entry);
      }
      for (const spec of ONTOLOGY_SECTIONS) {
        const sectionEntries = bySection.get(spec.key);
        if (!sectionEntries || sectionEntries.length === 0) continue;
        const body = renderEntriesAsMarkdownBody(sectionEntries, renderedByQualified, {
          fenceLanguage: options.fenceLanguage,
          emitDocstringsAsProse: options.emitDocstringsAsProse,
          eol,
        });
        appendedChunks.push(`## ${spec.heading}${eol}${eol}${body}`);
      }
    } else {
      appendedChunks.push(
        renderEntriesAsMarkdownBody(unplaced, renderedByQualified, {
          fenceLanguage: options.fenceLanguage,
          emitDocstringsAsProse: options.emitDocstringsAsProse,
          eol,
        }),
      );
    }

    const appended = appendedChunks.join(`${eol}${eol}`);
    const trimmedEnd = updated.trimEnd();
    updated =
      trimmedEnd.length > 0
        ? `${trimmedEnd}${eol}${eol}${appended}${eol}`
        : `${appended}${eol}`;
  }

  updated = updateExistingOntologyFrontmatter(updated, {
    branch: options.branch,
    snapshot,
    definitionCount: entries.length,
  });

  return updated;
}

// ---------------------------------------------------------------------------
// Public API 1: exportSnapshotToMarkdown
// ---------------------------------------------------------------------------

/**
 * Project a content-addressed ontology snapshot into clean, reviewable
 * Markdown documents (`readonly ProjectedMarkdownModule[]`).
 *
 * - Emits optional YAML frontmatter (`forma_ontology: true`, `branch`,
 *   `snapshot`, `policies`, `definitions`), clean semantic section headings
 *   (`entity`, `type`, `error`, `service`, `query`, `workflow-model`,
 *   `define`, `test`), preserved docstrings/prose, and fenced ```forma blocks.
 * - When `options.originalMarkdown` is supplied, performs a lossless surgical
 *   update that edits only changed/added/renamed/removed definitions while
 *   preserving 100% of hand-written prose, headings, and non-Forma blocks.
 */
export function exportSnapshotToMarkdown(
  snapshot: ProjectionSnapshot,
  index: DefinitionIndex,
  options?: ExportMarkdownOptions,
): readonly ProjectedMarkdownModule[] {
  const includeFrontmatter = options?.includeFrontmatter !== false;
  const fenceLanguage = options?.fenceLanguage ?? "forma";
  const groupByKind = options?.groupByKind !== false;
  const emitDocstringsAsProse = options?.emitDocstringsAsProse !== false;
  const originalMarkdown = normalizeOriginalMarkdown(options?.originalMarkdown);

  const { moduleIds, entriesByModule, renderedByQualified } = prepareSnapshotProjection(
    snapshot,
    index,
    {
      defaultFallbackModuleId: "main.md",
      moduleOrder: options?.moduleOrder,
      formatOptions: options?.formatOptions,
      rewriteRenamedReferences: options?.rewriteRenamedReferences,
      includeSynthHeaderComments: false,
    },
  );

  // Render each module to Markdown (surgically if originalMarkdown exists).
  const results: ProjectedMarkdownModule[] = [];

  for (const moduleId of moduleIds) {
    const entries = entriesByModule.get(moduleId)!;
    const path = moduleIdToMarkdownPath(moduleId);
    const origMd = originalMarkdown.get(moduleId) ?? originalMarkdown.get(path);

    const markdown =
      origMd !== undefined
        ? projectModuleWithOriginalMarkdown(
            moduleId,
            origMd,
            entries,
            renderedByQualified,
            snapshot,
            {
              branch: options?.branch,
              fenceLanguage,
              groupByKind,
              emitDocstringsAsProse,
            },
          )
        : renderFreshMarkdownModule(
            moduleId,
            path,
            entries,
            renderedByQualified,
            snapshot,
            {
              branch: options?.branch,
              includeFrontmatter,
              fenceLanguage,
              groupByKind,
              emitDocstringsAsProse,
            },
          );

    results.push({
      id: moduleId,
      path,
      markdown,
      definitionCount: entries.length,
    });
  }

  return results;
}

// ---------------------------------------------------------------------------
// Public API 2: importMarkdownAsTransaction
// ---------------------------------------------------------------------------

function normalizeMarkdownInputs(
  input: readonly MarkdownDocumentInput[] | ReadonlyMap<string, string>,
): readonly MarkdownDocumentInput[] {
  if (input instanceof Map) {
    const out: MarkdownDocumentInput[] = [];
    for (const [id, markdown] of input) {
      out.push({ id, markdown });
    }
    return out;
  }
  return input as readonly MarkdownDocumentInput[];
}

function resolveLogicalModuleId(
  doc: MarkdownDocumentInput,
  baseModuleIds: ReadonlySet<string>,
): string {
  if (baseModuleIds.has(doc.id)) return doc.id;

  const fmModuleId = parseFrontmatterModuleId(doc.markdown);
  if (fmModuleId && baseModuleIds.has(fmModuleId)) {
    return fmModuleId;
  }

  const lower = doc.id.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
    const stem = stripMarkdownExtension(doc.id);
    if (baseModuleIds.has(`${stem}.lisp`)) return `${stem}.lisp`;
  }

  return doc.id;
}

/**
 * Extract fenced ```forma / ```lisp code from edited Markdown files, diff
 * against `baseSnapshot`/`baseIndex`, ignore prose-only edits when computing
 * semantic `DefHash` deltas (so prose-only edits yield 0 semantic operations),
 * auto-classify `requirement-edit` vs `impl-edit`, and return a minimal
 * `TransactionProposal` ready for `TransactionalStore` + `evaluateBranchPolicies`.
 */
export function importMarkdownAsTransaction(
  baseSnapshot: ProjectionSnapshot,
  baseIndex: DefinitionIndex,
  editedMarkdownFiles: readonly MarkdownDocumentInput[] | ReadonlyMap<string, string>,
  options?: ImportMarkdownOptions,
): TransactionProposal {
  const docs = normalizeMarkdownInputs(editedMarkdownFiles);

  const baseModuleIds = new Set<string>();
  for (const qualifiedName of baseSnapshot.bindings.keys()) {
    baseModuleIds.add(splitQualifiedName(qualifiedName, "main.md").moduleId);
  }

  const extractCode = options?.extractCode ?? extractFormaCodeFromMarkdown;
  const extractedSources = docs.map((doc) => {
    const moduleId = resolveLogicalModuleId(doc, baseModuleIds);
    return {
      id: moduleId,
      source: extractCode(doc.markdown, moduleId),
    };
  });

  return importSourcesAsTransaction(baseSnapshot, baseIndex, extractedSources, options);
}
