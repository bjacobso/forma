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
 *   edited `.md` files (mirroring `@formalang/ts/source` Markdown extraction rules),
 *   diffs against `baseSnapshot`/`baseIndex`, ignores prose-only edits when computing
 *   semantic `DefHash` deltas (producing 0 semantic ops for prose-only changes), and
 *   returns a minimal `TransactionProposal` ready for `TransactionalStore` +
 *   `evaluateBranchPolicies`.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import { formatSExpr, type LispFormatOptions } from "../Formatter.js";
import { parse, toSExprMany, type SExpr } from "../reader/index.js";
import { headSym } from "../reader/types.js";
import {
  importSourcesAsTransaction,
  type ImportSourcesOptions,
  type ProjectionSnapshot,
} from "./projection.js";
import type { QualifiedName, TransactionProposal } from "./tx-types.js";
import type {
  DefHash,
  DefinitionIndex,
  DefinitionRecord,
  PresentationMeta,
  StoreDefinitionKind,
} from "./types.js";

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
   * `extractMarkdownProgram(markdown, fileId).code` from `@formalang/ts/source`).
   * Uses the built-in browser-safe fenced block extractor when omitted.
   */
  readonly extractCode?: ((markdown: string, fileId?: string) => string) | undefined;
}

// ---------------------------------------------------------------------------
// Browser-safe fenced Markdown scanner (mirrors packages/ts/src/source/markdown.ts)
// ---------------------------------------------------------------------------

interface ScannedFenceBlock {
  readonly blockIndex: number;
  readonly language: "forma" | "lisp";
  readonly fenceChar: "`" | "~";
  readonly fenceLength: number;
  readonly fenceIndent: string;
  readonly code: string;
  readonly fenceStartOffset: number;
  readonly contentStartOffset: number;
  readonly contentEndOffset: number;
  readonly fenceEndOffset: number;
  readonly eol: "\n" | "\r\n";
}

const SKIP_FENCE_FLAGS = new Set(["ignore", "no-check", "skip"]);

function detectEol(text: string): "\n" | "\r\n" {
  const idx = text.indexOf("\n");
  if (idx > 0 && text[idx - 1] === "\r") return "\r\n";
  return "\n";
}

function scanFormaFenceBlocks(markdown: string): ScannedFenceBlock[] {
  const blocks: ScannedFenceBlock[] = [];
  const len = markdown.length;
  const defaultEol = detectEol(markdown);

  let pos = 0;
  let openFence:
    | {
        readonly isForma: boolean;
        readonly language: "forma" | "lisp";
        readonly fenceChar: "`" | "~";
        readonly fenceLength: number;
        readonly fenceIndent: string;
        readonly fenceStartOffset: number;
        readonly contentStartOffset: number;
        readonly eol: "\n" | "\r\n";
      }
    | undefined;

  while (pos <= len) {
    const lineStart = pos;
    let nlIdx = markdown.indexOf("\n", pos);
    const hasNl = nlIdx !== -1;
    const lineEndNoNl = hasNl
      ? nlIdx > lineStart && markdown[nlIdx - 1] === "\r"
        ? nlIdx - 1
        : nlIdx
      : len;
    const lineEol: "\n" | "\r\n" =
      hasNl && nlIdx > lineStart && markdown[nlIdx - 1] === "\r" ? "\r\n" : "\n";
    const nextPos = hasNl ? nlIdx + 1 : len + 1;
    const line = markdown.slice(lineStart, lineEndNoNl);

    if (openFence) {
      // Check for closing fence: 0-3 spaces, same char repeated >= fenceLength, only trailing spaces/tabs.
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (
        closeMatch &&
        closeMatch[1]![0] === openFence.fenceChar &&
        closeMatch[1]!.length >= openFence.fenceLength
      ) {
        if (openFence.isForma) {
          let contentEndOffset = lineStart;
          if (contentEndOffset > openFence.contentStartOffset) {
            if (markdown[contentEndOffset - 1] === "\n") {
              contentEndOffset -= 1;
              if (
                contentEndOffset > openFence.contentStartOffset &&
                markdown[contentEndOffset - 1] === "\r"
              ) {
                contentEndOffset -= 1;
              }
            }
          }
          const fenceEndOffset = hasNl ? nlIdx + 1 : len;
          blocks.push({
            blockIndex: blocks.length,
            language: openFence.language,
            fenceChar: openFence.fenceChar,
            fenceLength: openFence.fenceLength,
            fenceIndent: openFence.fenceIndent,
            code: markdown.slice(openFence.contentStartOffset, contentEndOffset),
            fenceStartOffset: openFence.fenceStartOffset,
            contentStartOffset: openFence.contentStartOffset,
            contentEndOffset,
            fenceEndOffset,
            eol: openFence.eol,
          });
        }
        openFence = undefined;
      }
    } else {
      const openMatch = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const fenceIndent = openMatch[1]!;
        const fenceRun = openMatch[2]!;
        const fenceChar = fenceRun[0] as "`" | "~";
        const infoRaw = openMatch[3]!.trim();
        // CommonMark: backtick info strings cannot contain backticks.
        if (!(fenceChar === "`" && infoRaw.includes("`"))) {
          const tokens = infoRaw
            .split(/\s+/)
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean);
          const langToken = tokens[0];
          const isFormaLang = langToken === "forma" || langToken === "lisp";
          const isSkipped = tokens.slice(1).some((t) => SKIP_FENCE_FLAGS.has(t));
          const isForma = isFormaLang && !isSkipped;
          openFence = {
            isForma,
            language: langToken === "lisp" ? "lisp" : "forma",
            fenceChar,
            fenceLength: fenceRun.length,
            fenceIndent,
            fenceStartOffset: lineStart,
            contentStartOffset: hasNl ? nlIdx + 1 : len,
            eol: hasNl ? lineEol : defaultEol,
          };
        }
      }
    }

    if (!hasNl) break;
    pos = nextPos;
  }

  // Handle unclosed Forma fence at EOF defensively.
  if (openFence && openFence.isForma) {
    let contentEndOffset = len;
    if (contentEndOffset > openFence.contentStartOffset && markdown[contentEndOffset - 1] === "\n") {
      contentEndOffset -= 1;
      if (
        contentEndOffset > openFence.contentStartOffset &&
        markdown[contentEndOffset - 1] === "\r"
      ) {
        contentEndOffset -= 1;
      }
    }
    blocks.push({
      blockIndex: blocks.length,
      language: openFence.language,
      fenceChar: openFence.fenceChar,
      fenceLength: openFence.fenceLength,
      fenceIndent: openFence.fenceIndent,
      code: markdown.slice(openFence.contentStartOffset, contentEndOffset),
      fenceStartOffset: openFence.fenceStartOffset,
      contentStartOffset: openFence.contentStartOffset,
      contentEndOffset,
      fenceEndOffset: len,
      eol: openFence.eol,
    });
  }

  return blocks;
}

function extractFormaCodeFromMarkdown(markdown: string): string {
  const blocks = scanFormaFenceBlocks(markdown);
  if (blocks.length === 0) return "";
  return blocks.map((b) => b.code).join("\n\n");
}

// ---------------------------------------------------------------------------
// Path & frontmatter helpers
// ---------------------------------------------------------------------------

/** Convert a snapshot `moduleId` to its canonical Markdown output path. */
export function moduleIdToMarkdownPath(moduleId: string): string {
  const lower = moduleId.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
    return moduleId;
  }
  if (lower.endsWith(".lisp")) {
    return `${moduleId.slice(0, -5)}.md`;
  }
  if (lower.endsWith(".forma")) {
    return `${moduleId.slice(0, -6)}.md`;
  }
  return `${moduleId}.md`;
}

function stripMarkdownExtension(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".forma.md")) return path.slice(0, -9);
  if (lower.endsWith(".markdown")) return path.slice(0, -9);
  if (lower.endsWith(".md")) return path.slice(0, -3);
  return path;
}

function titleFromModuleId(moduleId: string): string {
  let stem = moduleId;
  const lower = stem.toLowerCase();
  if (lower.endsWith(".forma.md")) stem = stem.slice(0, -9);
  else if (lower.endsWith(".markdown")) stem = stem.slice(0, -9);
  else if (lower.endsWith(".md")) stem = stem.slice(0, -3);
  else if (lower.endsWith(".lisp")) stem = stem.slice(0, -5);
  else if (lower.endsWith(".forma")) stem = stem.slice(0, -6);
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
// Declaration inspection, renaming, and synthesis helpers
// ---------------------------------------------------------------------------

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function splitQualifiedName(
  qualifiedName: QualifiedName,
  fallbackModuleId = "main.md",
): { readonly moduleId: string; readonly name: string } {
  const sep = qualifiedName.indexOf("::");
  if (sep < 0) {
    return { moduleId: fallbackModuleId, name: qualifiedName };
  }
  return {
    moduleId: qualifiedName.slice(0, sep),
    name: qualifiedName.slice(sep + 2),
  };
}

function escapeLispString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

interface SpanEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

function applySpanEdits(source: string, edits: readonly SpanEdit[]): string {
  if (edits.length === 0) return source;
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let result = source;
  let lastStart = result.length + 1;
  for (const edit of sorted) {
    if (edit.end > lastStart) continue;
    result = result.slice(0, edit.start) + edit.replacement + result.slice(edit.end);
    lastStart = edit.start;
  }
  return result;
}

interface DeclarationHeaderInfo {
  readonly name: string;
  readonly kind: StoreDefinitionKind;
  readonly formHead: string;
  readonly nameSpan: { readonly start: number; readonly end: number };
  readonly isStringName: boolean;
}

function inspectDeclarationHeader(
  expr: SExpr,
  fallbackIndex: number,
): DeclarationHeaderInfo | undefined {
  if (expr._tag !== "List" || expr.items.length < 2) return undefined;
  const h = headSym(expr);
  if (!h) return undefined;
  const second = expr.items[1]!;

  const symOrHead = (
    kind: StoreDefinitionKind,
    allowListHead: boolean,
  ): DeclarationHeaderInfo | undefined => {
    if (second._tag === "Sym") {
      return {
        name: second.name,
        kind,
        formHead: h,
        nameSpan: { start: second.loc.start, end: second.loc.end },
        isStringName: false,
      };
    }
    if (allowListHead && second._tag === "List" && second.items[0]?._tag === "Sym") {
      const target = second.items[0];
      return {
        name: target.name,
        kind,
        formHead: h,
        nameSpan: { start: target.loc.start, end: target.loc.end },
        isStringName: false,
      };
    }
    return undefined;
  };

  switch (h) {
    case "define":
    case "__operation":
      return symOrHead("define", true);
    case "type":
    case "__sum-type":
      return symOrHead("type", true);
    case "error":
      return symOrHead("error", true);
    case "service":
    case "__service":
      return symOrHead("service", false);
    case "layer":
    case "__layer":
      return symOrHead("layer", false);
    case "class":
    case "typeclass":
    case "__typeclass":
      return symOrHead("class", true);
    case "instance": {
      if (second._tag === "List" && second.items[0]?._tag === "Sym") {
        const target = second.items[0];
        return {
          name: `instance:${target.name}#${fallbackIndex}`,
          kind: "instance",
          formHead: h,
          nameSpan: { start: target.loc.start, end: target.loc.end },
          isStringName: false,
        };
      }
      return {
        name: `instance#${fallbackIndex}`,
        kind: "instance",
        formHead: h,
        nameSpan: { start: second.loc.start, end: second.loc.end },
        isStringName: false,
      };
    }
    case "form":
      return symOrHead("form", true);
    case "macro":
    case "__macro":
      return symOrHead("macro", true);
    case "test": {
      if (second._tag === "Str") {
        return {
          name: second.value,
          kind: "test",
          formHead: h,
          nameSpan: { start: second.loc.start, end: second.loc.end },
          isStringName: true,
        };
      }
      if (second._tag === "Sym") {
        return {
          name: second.name,
          kind: "test",
          formHead: h,
          nameSpan: { start: second.loc.start, end: second.loc.end },
          isStringName: false,
        };
      }
      return undefined;
    }
    default: {
      // DSL / ontology forms (`entity`, `query`, `workflow-model`, `law`, etc.).
      if (second._tag === "Sym") {
        return {
          name: second.name,
          kind: "declaration",
          formHead: h,
          nameSpan: { start: second.loc.start, end: second.loc.end },
          isStringName: false,
        };
      }
      if (second._tag === "Str") {
        return {
          name: second.value,
          kind: "declaration",
          formHead: h,
          nameSpan: { start: second.loc.start, end: second.loc.end },
          isStringName: true,
        };
      }
      return undefined;
    }
  }
}

function collectParamBinders(node: SExpr | undefined, out: Set<string>): void {
  if (!node) return;
  if (node._tag === "Sym") {
    if (!node.name.startsWith(":") && node.name !== "_") out.add(node.name);
    return;
  }
  if (node._tag === "Vector" || node._tag === "List") {
    for (let i = 0; i < node.items.length; i++) {
      const item = node.items[i]!;
      if (item._tag === "Sym") {
        if (item.name === ":" && i + 1 < node.items.length) {
          const next = node.items[i + 1];
          if (next?._tag === "Sym") out.add(next.name);
          break;
        }
        if (!item.name.startsWith(":") && item.name !== "_") {
          out.add(item.name);
        }
      } else if (
        item._tag === "List" &&
        item.items[0]?._tag === "Sym" &&
        item.items[0].name === ":"
      ) {
        if (item.items[1]?._tag === "Sym") out.add(item.items[1].name);
      }
    }
  }
}

function collectPatternBinders(pattern: SExpr, out: Set<string>): void {
  if (pattern._tag === "Sym") {
    if (
      pattern.name !== "_" &&
      !pattern.name.startsWith(":") &&
      !/^[A-Z]/.test(pattern.name)
    ) {
      out.add(pattern.name);
    }
    return;
  }
  if (pattern._tag === "List") {
    for (let i = 1; i < pattern.items.length; i++) {
      collectPatternBinders(pattern.items[i]!, out);
    }
    return;
  }
  if (pattern._tag === "Vector") {
    for (const item of pattern.items) collectPatternBinders(item, out);
    return;
  }
  if (pattern._tag === "Map") {
    for (const [, val] of pattern.pairs) collectPatternBinders(val, out);
  }
}

function collectFreeReferenceEdits(
  expr: SExpr,
  renames: ReadonlyMap<string, string>,
  bound: ReadonlySet<string>,
  skipSpan: { readonly start: number; readonly end: number } | undefined,
  edits: SpanEdit[],
): void {
  if (renames.size === 0) return;

  switch (expr._tag) {
    case "Sym": {
      if (
        skipSpan &&
        expr.loc.start === skipSpan.start &&
        expr.loc.end === skipSpan.end
      ) {
        return;
      }
      if (!bound.has(expr.name)) {
        const replacement = renames.get(expr.name);
        if (replacement && replacement !== expr.name) {
          edits.push({ start: expr.loc.start, end: expr.loc.end, replacement });
        }
      }
      return;
    }
    case "Num":
    case "Str":
    case "Bool":
    case "Error":
      return;
    case "Vector":
    case "Set": {
      for (const item of expr.items) {
        collectFreeReferenceEdits(item, renames, bound, skipSpan, edits);
      }
      return;
    }
    case "Map": {
      for (const [k, v] of expr.pairs) {
        collectFreeReferenceEdits(k, renames, bound, skipSpan, edits);
        collectFreeReferenceEdits(v, renames, bound, skipSpan, edits);
      }
      return;
    }
    case "List": {
      if (expr.items.length === 0) return;
      const h = headSym(expr);
      if (h === "quote") return;

      if (h === "define" && expr.items.length >= 3) {
        const second = expr.items[1]!;
        if (second._tag === "List" && second.items[0]?._tag === "Sym") {
          const nextBound = new Set(bound);
          for (let i = 1; i < second.items.length; i++) {
            collectParamBinders(second.items[i], nextBound);
          }
          for (let i = 2; i < expr.items.length; i++) {
            collectFreeReferenceEdits(expr.items[i]!, renames, nextBound, skipSpan, edits);
          }
          return;
        }
        for (let i = 2; i < expr.items.length; i++) {
          collectFreeReferenceEdits(expr.items[i]!, renames, bound, skipSpan, edits);
        }
        return;
      }

      if ((h === "fn" || h === "lambda") && expr.items.length >= 3) {
        const nextBound = new Set(bound);
        collectParamBinders(expr.items[1], nextBound);
        for (let i = 2; i < expr.items.length; i++) {
          collectFreeReferenceEdits(expr.items[i]!, renames, nextBound, skipSpan, edits);
        }
        return;
      }

      if ((h === "let" || h === "do" || h === "effect/do") && expr.items.length >= 3) {
        const bindingsNode = expr.items[1]!;
        const nextBound = new Set(bound);
        if (bindingsNode._tag === "Vector" || bindingsNode._tag === "List") {
          for (let i = 0; i + 1 < bindingsNode.items.length; i += 2) {
            const binder = bindingsNode.items[i]!;
            const rhs = bindingsNode.items[i + 1]!;
            collectFreeReferenceEdits(rhs, renames, nextBound, skipSpan, edits);
            collectParamBinders(binder, nextBound);
          }
        }
        for (let i = 2; i < expr.items.length; i++) {
          collectFreeReferenceEdits(expr.items[i]!, renames, nextBound, skipSpan, edits);
        }
        return;
      }

      if (h === "match" && expr.items.length >= 2) {
        collectFreeReferenceEdits(expr.items[1]!, renames, bound, skipSpan, edits);
        for (let i = 2; i < expr.items.length; i++) {
          const arm = expr.items[i]!;
          if (arm._tag === "List" && arm.items.length >= 2) {
            const nextBound = new Set(bound);
            collectPatternBinders(arm.items[0]!, nextBound);
            for (let j = 1; j < arm.items.length; j++) {
              collectFreeReferenceEdits(arm.items[j]!, renames, nextBound, skipSpan, edits);
            }
          } else {
            collectFreeReferenceEdits(arm, renames, bound, skipSpan, edits);
          }
        }
        return;
      }

      for (const item of expr.items) {
        collectFreeReferenceEdits(item, renames, bound, skipSpan, edits);
      }
    }
  }
}

function rewriteAuthoredSource(
  authoredSource: string,
  targetLocalName: string,
  depRenames: ReadonlyMap<string, string>,
): string {
  const parsed = parse(authoredSource);
  const exprs = toSExprMany(parsed.redTree, "<authored>");
  const top = exprs[0];
  if (!top) return authoredSource;

  const header = inspectDeclarationHeader(top, 0);
  const edits: SpanEdit[] = [];
  let skipNameSpan: { readonly start: number; readonly end: number } | undefined;

  if (header) {
    skipNameSpan = header.nameSpan;
    if (header.name !== targetLocalName) {
      const replacement = header.isStringName
        ? `"${escapeLispString(targetLocalName)}"`
        : targetLocalName;
      edits.push({
        start: header.nameSpan.start,
        end: header.nameSpan.end,
        replacement,
      });
    }
  }

  if (depRenames.size > 0) {
    collectFreeReferenceEdits(top, depRenames, new Set(), skipNameSpan, edits);
  }

  if (edits.length === 0) return authoredSource;
  return applySpanEdits(authoredSource, edits);
}

function synthesizeDefinitionSource(
  localName: string,
  record: DefinitionRecord | undefined,
  meta: PresentationMeta | undefined,
  formatOptions: LispFormatOptions | undefined,
): string {
  const kind: StoreDefinitionKind = record?.kind ?? "define";
  const doc = meta?.docstring;

  let raw: string;
  switch (kind) {
    case "type":
      raw = `(type ${localName} {})`;
      break;
    case "error":
      raw = `(error ${localName} {})`;
      break;
    case "service":
      raw = `(service ${localName})`;
      break;
    case "layer":
      raw = `(layer ${localName} {})`;
      break;
    case "class":
      raw = `(class (${localName} a))`;
      break;
    case "form":
      raw = doc
        ? `(form (${localName} :doc "${escapeLispString(doc)}") {})`
        : `(form (${localName}) {})`;
      break;
    case "macro":
      raw = `(macro (${localName}) {})`;
      break;
    case "test":
      raw = `(test "${escapeLispString(localName)}" true)`;
      break;
    case "define":
    default: {
      const body = doc ? `"${escapeLispString(doc)}"` : "unit";
      raw = `(define ${localName} ${body})`;
      break;
    }
  }

  const parsed = parse(raw);
  const exprs = toSExprMany(parsed.redTree, "<synth>");
  return exprs[0] ? formatSExpr(exprs[0], formatOptions) : raw;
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

interface ExportEntry {
  readonly qualifiedName: QualifiedName;
  readonly moduleId: string;
  readonly localName: string;
  readonly defHash: DefHash;
  readonly record: DefinitionRecord | undefined;
  readonly meta: PresentationMeta | undefined;
}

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

function sortEntriesDeterministically(
  entries: readonly ExportEntry[],
  moduleId: string,
): ExportEntry[] {
  return [...entries].sort((a, b) => {
    const aSpan = a.meta?.span?.sourceId === moduleId ? a.meta.span : undefined;
    const bSpan = b.meta?.span?.sourceId === moduleId ? b.meta.span : undefined;
    if (aSpan && bSpan) {
      if (aSpan.start !== bSpan.start) return aSpan.start - bSpan.start;
      if (aSpan.end !== bSpan.end) return aSpan.end - bSpan.end;
    } else if (aSpan) {
      return -1;
    } else if (bSpan) {
      return 1;
    }
    const byName = compareStrings(a.localName, b.localName);
    if (byName !== 0) return byName;
    return compareStrings(a.defHash, b.defHash);
  });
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
  const blocks = scanFormaFenceBlocks(origMarkdown);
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
  const rewriteRefs = options?.rewriteRenamedReferences !== false;
  const originalMarkdown = normalizeOriginalMarkdown(options?.originalMarkdown);

  // 1. Collect all snapshot bindings and group by moduleId.
  const entriesByModule = new Map<string, ExportEntry[]>();
  const currentNamesByHash = new Map<DefHash, Set<string>>();
  const allEntries: ExportEntry[] = [];

  for (const [qualifiedName, defHash] of snapshot.bindings) {
    const record = index.definitions.get(defHash);
    const meta = snapshot.metadata.get(defHash) ?? index.metadata.get(defHash) ?? record?.meta;
    const { moduleId, name: localName } = splitQualifiedName(
      qualifiedName,
      meta?.moduleId ?? record?.moduleId ?? "main.md",
    );

    const entry: ExportEntry = {
      qualifiedName,
      moduleId,
      localName,
      defHash,
      record,
      meta,
    };
    allEntries.push(entry);

    let modList = entriesByModule.get(moduleId);
    if (!modList) {
      modList = [];
      entriesByModule.set(moduleId, modList);
    }
    modList.push(entry);

    let names = currentNamesByHash.get(defHash);
    if (!names) {
      names = new Set<string>();
      currentNamesByHash.set(defHash, names);
    }
    names.add(localName);
  }

  // 2. Detect O(1) renamed definitions (`defHash` -> `{ oldName, newName }`).
  const renameInfoByHash = new Map<DefHash, { readonly oldName: string; readonly newName: string }>();
  if (rewriteRefs) {
    for (const entry of allEntries) {
      const originalName = entry.record?.name ?? entry.meta?.displayName;
      if (!originalName || originalName === entry.localName) continue;
      const boundNames = currentNamesByHash.get(entry.defHash);
      if (boundNames && !boundNames.has(originalName) && boundNames.size === 1) {
        renameInfoByHash.set(entry.defHash, {
          oldName: originalName,
          newName: entry.localName,
        });
      }
    }
  }

  // 3. Render each definition's source (preserving authoredSource verbatim when unchanged).
  const renderedByQualified = new Map<QualifiedName, { readonly source: string; readonly modified: boolean }>();

  for (const entry of allEntries) {
    const authored = entry.meta?.authoredSource;
    const depRenames = new Map<string, string>();
    if (rewriteRefs && entry.record) {
      for (const depHash of entry.record.dependencies) {
        const rename = renameInfoByHash.get(depHash);
        if (rename) depRenames.set(rename.oldName, rename.newName);
      }
      for (const formHash of entry.record.formDependencies) {
        const rename = renameInfoByHash.get(formHash);
        if (rename) depRenames.set(rename.oldName, rename.newName);
      }
    }

    if (authored !== undefined) {
      const originalDeclared =
        entry.record?.name ?? entry.meta?.displayName ?? entry.localName;
      const needsHeaderRewrite = originalDeclared !== entry.localName;
      const needsRefRewrite = depRenames.size > 0;

      if (!needsHeaderRewrite && !needsRefRewrite) {
        renderedByQualified.set(entry.qualifiedName, { source: authored, modified: false });
      } else {
        const rewritten = rewriteAuthoredSource(authored, entry.localName, depRenames);
        renderedByQualified.set(entry.qualifiedName, {
          source: rewritten,
          modified: rewritten !== authored,
        });
      }
    } else {
      const synthesized = synthesizeDefinitionSource(
        entry.localName,
        entry.record,
        entry.meta,
        options?.formatOptions,
      );
      renderedByQualified.set(entry.qualifiedName, { source: synthesized, modified: true });
    }
  }

  // 4. Deterministic module ordering.
  const moduleIds = [...entriesByModule.keys()];
  const orderRank = new Map<string, number>();
  if (options?.moduleOrder) {
    options.moduleOrder.forEach((id, idx) => {
      if (!orderRank.has(id)) orderRank.set(id, idx);
    });
  }
  moduleIds.sort((a, b) => {
    const ra = orderRank.get(a);
    const rb = orderRank.get(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return compareStrings(a, b);
  });

  // 5. Render each module to Markdown (surgically if originalMarkdown exists).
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
    if (baseModuleIds.has(`${stem}.forma`)) return `${stem}.forma`;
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
    baseModuleIds.add(splitQualifiedName(qualifiedName).moduleId);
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
