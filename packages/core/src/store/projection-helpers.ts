/**
 * Shared internal helpers for `.lisp` (`projection.ts`) and Markdown
 * (`markdown-projection.ts`) transactional store projections.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import { formatSExpr, type LispFormatOptions } from "../Formatter.js";
import { parse, toSExprMany, type SExpr } from "../reader/index.js";
import { headSym } from "../reader/types.js";
import type { ProjectionSnapshot } from "./projection.js";
import type { QualifiedName } from "./tx-types.js";
import type {
  DefHash,
  DefinitionIndex,
  DefinitionRecord,
  PresentationMeta,
  StoreDefinitionKind,
} from "./types.js";

export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function splitQualifiedName(
  qualifiedName: QualifiedName,
  fallbackModuleId = "main.lisp",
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

export function escapeLispString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

export interface SpanEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

export function applySpanEdits(source: string, edits: readonly SpanEdit[]): string {
  if (edits.length === 0) return source;
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let result = source;
  let lastStart = result.length + 1;
  for (const edit of sorted) {
    if (edit.end > lastStart) continue; // skip overlapping edits defensively
    result = result.slice(0, edit.start) + edit.replacement + result.slice(edit.end);
    lastStart = edit.start;
  }
  return result;
}

export interface DeclarationHeaderInfo {
  readonly name: string;
  readonly kind: StoreDefinitionKind;
  readonly formHead: string;
  readonly nameSpan: { readonly start: number; readonly end: number };
  readonly isStringName: boolean;
}

/**
 * Inspect a top-level S-expression to locate its declared name and the exact
 * character span of the name token for lossless in-place renaming.
 */
export function inspectDeclarationHeader(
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

/** Collect parameter symbol names from a vector/list of parameters or typed binders. */
export function collectParamBinders(node: SExpr | undefined, out: Set<string>): void {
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
          // Typed binder pattern `(: x Int)` -> skip type position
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

/** Collect variable binders introduced by a `match` pattern. */
export function collectPatternBinders(pattern: SExpr, out: Set<string>): void {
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
    // Constructor pattern `(Some x)` -> skip constructor head at index 0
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

/**
 * Walk a parsed `SExpr` and collect span edits replacing free `Sym` references
 * matching `renames` (`oldName -> newName`), respecting lexical shadowing.
 */
export function collectFreeReferenceEdits(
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

      // Quoted data: do not rewrite symbols inside quote
      if (h === "quote") return;

      // (define (f x y) body...)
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
        // (define x expr)
        for (let i = 2; i < expr.items.length; i++) {
          collectFreeReferenceEdits(expr.items[i]!, renames, bound, skipSpan, edits);
        }
        return;
      }

      // (fn [x y] body...) / (lambda [x y] body...)
      if ((h === "fn" || h === "lambda") && expr.items.length >= 3) {
        const nextBound = new Set(bound);
        collectParamBinders(expr.items[1], nextBound);
        for (let i = 2; i < expr.items.length; i++) {
          collectFreeReferenceEdits(expr.items[i]!, renames, nextBound, skipSpan, edits);
        }
        return;
      }

      // (let [x e1 y e2] body...) / (do [x e1 y e2] body...)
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

      // (match scrutinee (pat1 body1) (pat2 body2) ...)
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

      // Generic list: visit all elements
      for (const item of expr.items) {
        collectFreeReferenceEdits(item, renames, bound, skipSpan, edits);
      }
    }
  }
}

/**
 * Rewrite a definition's authored source when its bound name or any of its
 * referenced dependencies were renamed, preserving all comments and formatting.
 */
export function rewriteAuthoredSource(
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

/**
 * Synthesize cleanly formatted `.lisp` source for a definition that has no
 * stored `PresentationMeta.authoredSource`.
 */
export function synthesizeDefinitionSource(
  localName: string,
  record: DefinitionRecord | undefined,
  meta: PresentationMeta | undefined,
  formatOptions: LispFormatOptions | undefined,
  includeHeaderComments = false,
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
  const formatted = exprs[0] ? formatSExpr(exprs[0], formatOptions) : raw;
  if (!includeHeaderComments) return formatted;

  const headerComments: string[] = [];
  if (doc && kind !== "form" && kind !== "define") {
    headerComments.push(`; ${doc}`);
  }
  if (record?.signature) {
    headerComments.push(`; signature: ${record.signature}`);
  }
  return headerComments.length > 0 ? `${headerComments.join("\n")}\n${formatted}` : formatted;
}

export interface ExportEntry {
  readonly qualifiedName: QualifiedName;
  readonly moduleId: string;
  readonly localName: string;
  readonly defHash: DefHash;
  readonly record: DefinitionRecord | undefined;
  readonly meta: PresentationMeta | undefined;
}

export function sortEntriesDeterministically(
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

export interface PreparedSnapshotProjection {
  readonly moduleIds: readonly string[];
  readonly entriesByModule: ReadonlyMap<string, readonly ExportEntry[]>;
  readonly renderedByQualified: ReadonlyMap<
    QualifiedName,
    { readonly source: string; readonly modified: boolean }
  >;
}

/**
 * Shared projection preparation pipeline: collects snapshot bindings by module,
 * detects O(1) renamed definitions for caller reference rewriting, renders each
 * entry's source, and computes deterministic module ordering.
 */
export function prepareSnapshotProjection(
  snapshot: ProjectionSnapshot,
  index: DefinitionIndex,
  options: {
    readonly defaultFallbackModuleId: string;
    readonly moduleOrder?: readonly string[] | undefined;
    readonly formatOptions?: LispFormatOptions | undefined;
    readonly rewriteRenamedReferences?: boolean | undefined;
    readonly includeSynthHeaderComments: boolean;
  },
): PreparedSnapshotProjection {
  const rewriteRefs = options.rewriteRenamedReferences !== false;

  // 1. Collect all snapshot bindings and group by moduleId.
  const entriesByModule = new Map<string, ExportEntry[]>();
  const currentNamesByHash = new Map<DefHash, Set<string>>();
  const allEntries: ExportEntry[] = [];

  for (const [qualifiedName, defHash] of snapshot.bindings) {
    const record = index.definitions.get(defHash);
    const meta = snapshot.metadata.get(defHash) ?? index.metadata.get(defHash) ?? record?.meta;
    const { moduleId, name: localName } = splitQualifiedName(
      qualifiedName,
      meta?.moduleId ?? record?.moduleId ?? options.defaultFallbackModuleId,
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

  // 2. Detect O(1) renamed definitions (`defHash` -> `{ oldName, newName }`)
  //    so callers that were not rehashed still project valid references.
  const renameInfoByHash = new Map<
    DefHash,
    { readonly oldName: string; readonly newName: string }
  >();
  if (rewriteRefs) {
    for (const entry of allEntries) {
      const originalName = entry.record?.name ?? entry.meta?.displayName;
      if (!originalName || originalName === entry.localName) continue;
      const boundNames = currentNamesByHash.get(entry.defHash);
      // Only rewrite callers if the original name is no longer bound to this hash
      // and there is a single unambiguous new name.
      if (boundNames && !boundNames.has(originalName) && boundNames.size === 1) {
        renameInfoByHash.set(entry.defHash, {
          oldName: originalName,
          newName: entry.localName,
        });
      }
    }
  }

  // 3. Render each entry's source (preserving authoredSource verbatim when unchanged).
  const renderedByQualified = new Map<
    QualifiedName,
    { readonly source: string; readonly modified: boolean }
  >();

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
        options.formatOptions,
        options.includeSynthHeaderComments,
      );
      renderedByQualified.set(entry.qualifiedName, { source: synthesized, modified: true });
    }
  }

  // 4. Determine deterministic module ordering.
  const moduleIds = [...entriesByModule.keys()];
  const orderRank = new Map<string, number>();
  if (options.moduleOrder) {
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

  return { moduleIds, entriesByModule, renderedByQualified };
}
