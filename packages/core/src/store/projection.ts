/**
 * RFC 0029 Stage 2: Lossless `.lisp` / Git projection.
 *
 * - `exportSnapshotToSources`: projects an immutable `Snapshot` + `DefinitionIndex`
 *   into deterministic `.lisp` module sources, preserving original authored source,
 *   formatting, comments, docstrings, and spans verbatim for unchanged definitions,
 *   while cleanly updating renamed definitions/references and formatting synthesized
 *   or newly added definitions.
 * - `importSourcesAsTransaction`: parses and indexes edited `.lisp` sources, diffs
 *   them against a base snapshot/index to produce minimal `add`/`update`/`rename`/
 *   `remove`/`move` operations, automatically classifies `test` / refined-contract /
 *   law changes as `"requirement-edit"` vs `"impl-edit"`, and returns a
 *   `TransactionProposal` ready to submit through `TransactionalStore`.
 *
 * Browser-safe: contains zero `node:*` imports.
 */

import type { LispFormatOptions } from "../Formatter.js";
import { parse, toSExprMany, type SExpr } from "../reader/index.js";
import { headSym } from "../reader/types.js";
import {
  buildDefinitionIndexFromSources,
  type BuildDefinitionIndexOptions,
  type DefinitionIndexSource,
} from "./index-builder.js";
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
import type {
  InterfaceChangeMode,
  OperationClass,
  PolicySetHash,
  QualifiedName,
  SnapshotHash,
  TransactionOp,
  TransactionProposal,
} from "./tx-types.js";
import type {
  DefHash,
  DefinitionIndex,
  DefinitionRecord,
  PresentationMeta,
  StoreDefinitionKind,
} from "./types.js";

export type {
  InterfaceChangeMode,
  OperationClass,
  PolicySetHash,
  QualifiedName,
  SnapshotHash,
  TransactionOp,
  TransactionProposal,
};

/**
 * Minimal snapshot view required for projection (any full `Snapshot` from
 * `tx-types.ts` is assignable to `ProjectionSnapshot`).
 */
export interface ProjectionSnapshot {
  readonly hash: SnapshotHash;
  readonly parent: SnapshotHash | null;
  readonly bindings: ReadonlyMap<QualifiedName, DefHash>;
  readonly metadata: ReadonlyMap<DefHash, PresentationMeta>;
  readonly policies?: PolicySetHash | undefined;
  readonly languageProfile?: string | undefined;
}

// ---------------------------------------------------------------------------
// Projection option & result types
// ---------------------------------------------------------------------------

export interface ProjectedModuleSource extends DefinitionIndexSource {
  readonly id: string;
  readonly source: string;
}

export interface ExportSnapshotOptions {
  /** Explicit module ordering; unlisted modules follow in deterministic lexicographical order. */
  readonly moduleOrder?: readonly string[] | undefined;
  /**
   * Optional original authored module sources (e.g. from disk or a prior export).
   * When provided:
   * - Modules whose definitions are completely unchanged are emitted verbatim
   *   (preserving file-level comments, blank lines, formatting, and exact spans).
   * - Modules with partial edits splice only changed/added/removed definitions
   *   while leaving unchanged definitions and surrounding comments untouched.
   */
  readonly originalSources?:
    | ReadonlyMap<string, string>
    | readonly DefinitionIndexSource[]
    | undefined;
  /** Formatting options passed to the Lisp pretty-printer for synthesized definitions. */
  readonly formatOptions?: LispFormatOptions | undefined;
  /** Separator between definitions when emitting without an original module template. Default: `"\n\n"`. */
  readonly separator?: string | undefined;
  /**
   * Rewrite free symbol references in callers when a dependency was renamed in
   * `snapshot.bindings` without rehashing the caller. Default: `true`.
   */
  readonly rewriteRenamedReferences?: boolean | undefined;
}

export interface ImportSourcesOptions {
  /** Target branch name for the returned `TransactionProposal`. Default: `"main"`. */
  readonly branch?: string | undefined;
  /** Optional commit message attached to the proposal. */
  readonly message?: string | undefined;
  /** Optional author attached to the proposal. */
  readonly author?: string | undefined;
  /** Explicit override for `operationClass`; auto-classified when omitted. */
  readonly operationClass?: OperationClass | undefined;
  /** Policy / approval flags forwarded into `TransactionProposal`. */
  readonly approvedRequirementEdit?: boolean | undefined;
  readonly waiveEvolution?: boolean | undefined;
  readonly onInterfaceChange?: "reject" | "staging-branch" | "add-only" | undefined;
  readonly stagingBranchName?: string | undefined;
  readonly coexistenceSuffix?: string | undefined;
  /** Options forwarded to `buildDefinitionIndexFromSources`. */
  readonly indexOptions?: BuildDefinitionIndexOptions | undefined;
  /**
   * Emit `update` operations for presentation-only edits (same `DefHash` and
   * `qualifiedName`, e.g. formatting/comment/docstring edits). Defaults to
   * `false` so semantically unchanged definitions produce minimal deltas.
   */
  readonly includeMetadataOnlyUpdates?: boolean | undefined;
  /** Additional definition kinds classified as `"requirement-edit"`. */
  readonly requirementKinds?: readonly StoreDefinitionKind[] | undefined;
  /** Additional top-level form heads classified as `"requirement-edit"`. */
  readonly requirementFormHeads?: readonly string[] | undefined;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const REQUIREMENT_FORM_HEADS = new Set([
  "test",
  "law",
  "invariant",
  "property",
  "prop",
  "contract",
  "spec",
  "verify",
  "assert",
  "axiom",
  "lemma",
  "theorem",
  "refinement",
  "refine",
  "precondition",
  "postcondition",
  "requires",
  "ensures",
]);

const REFINEMENT_HEADS = new Set([
  "refine",
  "refined",
  "where",
  "law",
  "invariant",
  "property",
  "verify",
  "requires",
  "ensures",
  "contract",
  "assert",
]);

const REFINEMENT_KEYWORDS = new Set([
  ":where",
  ":refine",
  ":invariant",
  ":requires",
  ":ensures",
  ":contract",
  ":constraints",
]);

function normalizeOriginalSources(
  input: ExportSnapshotOptions["originalSources"],
): ReadonlyMap<string, string> {
  if (!input) return new Map();
  if (input instanceof Map) return input;
  const map = new Map<string, string>();
  for (const item of input as readonly DefinitionIndexSource[]) {
    map.set(item.id, item.source);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Public API 1: exportSnapshotToSources
// ---------------------------------------------------------------------------

/**
 * Project a snapshot into deterministic `.lisp` module sources (`{ id, source }[]`).
 *
 * - Unchanged definitions preserve their authored formatting, comments, docstrings,
 *   and spans verbatim.
 * - Renamed definitions update their declaration header and (by default) free
 *   caller references without losing surrounding comments or formatting.
 * - Synthesized definitions without `authoredSource` emit cleanly formatted `.lisp`.
 */
export function exportSnapshotToSources(
  snapshot: ProjectionSnapshot,
  index: DefinitionIndex,
  options?: ExportSnapshotOptions,
): ProjectedModuleSource[] {
  const separator = options?.separator ?? "\n\n";
  const originalSources = normalizeOriginalSources(options?.originalSources);

  const { moduleIds, entriesByModule, renderedByQualified } = prepareSnapshotProjection(
    snapshot,
    index,
    {
      defaultFallbackModuleId: "main.lisp",
      moduleOrder: options?.moduleOrder,
      formatOptions: options?.formatOptions,
      rewriteRenamedReferences: options?.rewriteRenamedReferences,
      includeSynthHeaderComments: true,
    },
  );

  // Assemble each module source.
  const results: ProjectedModuleSource[] = [];

  for (const moduleId of moduleIds) {
    const entries = entriesByModule.get(moduleId)!;
    const origSource = originalSources.get(moduleId);

    if (origSource !== undefined) {
      const projected = projectModuleWithOriginalSource(
        moduleId,
        origSource,
        entries,
        renderedByQualified,
        separator,
      );
      results.push({ id: moduleId, source: projected });
      continue;
    }

    // Sort definitions by original span start (when from the same module), then by name & hash.
    const sortedEntries = sortEntriesDeterministically(entries, moduleId);

    const renderedParts = sortedEntries.map(
      (entry) => renderedByQualified.get(entry.qualifiedName)!.source,
    );
    const source = renderedParts.length > 0 ? `${renderedParts.join(separator)}\n` : "";
    results.push({ id: moduleId, source });
  }

  return results;
}

/**
 * Project a module using its original source as a lossless template:
 * - If every declaration is unchanged, returns `origSource` byte-for-byte.
 * - Otherwise, splices only modified/renamed/removed declarations in place
 *   and appends new/moved-in declarations, leaving unchanged declarations and
 *   surrounding comments untouched.
 */
function projectModuleWithOriginalSource(
  moduleId: string,
  origSource: string,
  entries: readonly ExportEntry[],
  renderedByQualified: ReadonlyMap<QualifiedName, { readonly source: string; readonly modified: boolean }>,
  separator: string,
): string {
  const parsed = parse(origSource);
  const topExprs = toSExprMany(parsed.redTree, moduleId);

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
      text: origSource.slice(expr.loc.start, expr.loc.end),
    });
  });

  const entryByLocalName = new Map<string, ExportEntry>();
  for (const entry of entries) {
    entryByLocalName.set(entry.localName, entry);
  }

  const placedQualified = new Set<QualifiedName>();
  const edits: SpanEdit[] = [];
  let anyChange = false;

  for (const decl of origDecls) {
    // 1. Direct match by name
    const direct = entryByLocalName.get(decl.name);
    if (direct && !placedQualified.has(direct.qualifiedName)) {
      placedQualified.add(direct.qualifiedName);
      const rendered = renderedByQualified.get(direct.qualifiedName)!;
      if (rendered.source !== decl.text) {
        anyChange = true;
        edits.push({ start: decl.start, end: decl.end, replacement: rendered.source });
      }
      continue;
    }

    // 2. Match by original span or original name (in-place rename)
    const renamed = entries.find((e) => {
      if (placedQualified.has(e.qualifiedName)) return false;
      const span = e.meta?.span;
      if (span && span.sourceId === moduleId && span.start === decl.start && span.end === decl.end) {
        return true;
      }
      const origName = e.record?.name ?? e.meta?.displayName;
      return origName === decl.name;
    });

    if (renamed) {
      placedQualified.add(renamed.qualifiedName);
      const rendered = renderedByQualified.get(renamed.qualifiedName)!;
      if (rendered.source !== decl.text) {
        anyChange = true;
        edits.push({ start: decl.start, end: decl.end, replacement: rendered.source });
      }
      continue;
    }

    // 3. Declaration was removed or moved out of this module
    anyChange = true;
    let removeStart = decl.start;
    let removeEnd = decl.end;
    // Consume trailing newline(s) cleanly without eating comments on other lines
    while (removeEnd < origSource.length && origSource[removeEnd] === "\n") {
      removeEnd++;
      if (removeEnd - decl.end >= 2) break;
    }
    if (removeStart > 0 && origSource[removeStart - 1] === "\n" && removeEnd === origSource.length) {
      removeStart--;
    }
    edits.push({ start: removeStart, end: removeEnd, replacement: "" });
  }

  // Remaining unplaced entries are newly added or moved into this module
  const unplaced = entries
    .filter((e) => !placedQualified.has(e.qualifiedName))
    .sort((a, b) => compareStrings(a.localName, b.localName) || compareStrings(a.defHash, b.defHash));

  if (!anyChange && unplaced.length === 0) {
    // 100% unchanged: return exact original bytes verbatim!
    return origSource;
  }

  let updated = applySpanEdits(origSource, edits);
  if (unplaced.length > 0) {
    const appended = unplaced
      .map((e) => renderedByQualified.get(e.qualifiedName)!.source)
      .join(separator);
    const trimmedEnd = updated.trimEnd();
    updated = trimmedEnd.length > 0 ? `${trimmedEnd}${separator}${appended}\n` : `${appended}\n`;
  }
  return updated;
}

// ---------------------------------------------------------------------------
// Requirement-edit vs impl-edit classification
// ---------------------------------------------------------------------------

function sexprContainsRefinement(expr: SExpr): boolean {
  switch (expr._tag) {
    case "Sym":
      return REFINEMENT_KEYWORDS.has(expr.name);
    case "List": {
      const h = headSym(expr);
      if (h && REFINEMENT_HEADS.has(h)) return true;
      return expr.items.some(sexprContainsRefinement);
    }
    case "Vector":
    case "Set":
      return expr.items.some(sexprContainsRefinement);
    case "Map":
      return expr.pairs.some(([k, v]) => sexprContainsRefinement(k) || sexprContainsRefinement(v));
    default:
      return false;
  }
}

/**
 * Determine whether a definition represents a test, verification law, or
 * refined contract (whose modification is classified as `"requirement-edit"`).
 */
export function isRequirementDefinition(
  record: DefinitionRecord | undefined,
  meta?: PresentationMeta | undefined,
  options?: Pick<ImportSourcesOptions, "requirementKinds" | "requirementFormHeads">,
): boolean {
  if (record) {
    if (record.kind === "test") return true;
    if (options?.requirementKinds?.includes(record.kind)) return true;
  }

  const authored = meta?.authoredSource ?? record?.meta.authoredSource;
  if (!authored) return false;

  const parsed = parse(authored);
  const exprs = toSExprMany(parsed.redTree, "<classify>");
  const top = exprs[0];
  if (!top || top._tag !== "List") return false;

  const h = headSym(top);
  if (h) {
    if (REQUIREMENT_FORM_HEADS.has(h)) return true;
    if (options?.requirementFormHeads?.includes(h)) return true;
  }

  // Refined contracts: type/error/service/define forms containing refinement/contract clauses
  if (sexprContainsRefinement(top)) {
    return true;
  }

  return false;
}

/**
 * Classify a set of transaction operations as `"requirement-edit"` if any
 * operation adds, updates, removes, renames, or moves a `test`, refined
 * contract, or verification law; otherwise `"impl-edit"`.
 */
export function classifyOperationClass(
  operations: readonly TransactionOp[],
  baseSnapshot: ProjectionSnapshot,
  baseIndex: DefinitionIndex,
  editedIndex: DefinitionIndex,
  options?: Pick<ImportSourcesOptions, "requirementKinds" | "requirementFormHeads">,
): OperationClass {
  const lookupBase = (
    qName: QualifiedName,
  ): { record?: DefinitionRecord | undefined; meta?: PresentationMeta | undefined } => {
    const hash = baseSnapshot.bindings.get(qName);
    if (!hash) return {};
    const record = baseIndex.definitions.get(hash);
    const meta = baseSnapshot.metadata.get(hash) ?? baseIndex.metadata.get(hash) ?? record?.meta;
    return { record, meta };
  };

  const lookupEdited = (
    qName: QualifiedName,
  ): { record?: DefinitionRecord | undefined; meta?: PresentationMeta | undefined } => {
    const hash = editedIndex.bindings.get(qName);
    if (!hash) return {};
    const record = editedIndex.definitions.get(hash);
    const meta = editedIndex.metadata.get(hash) ?? record?.meta;
    return { record, meta };
  };

  for (const op of operations) {
    switch (op.kind) {
      case "add": {
        const edited = lookupEdited(op.qualifiedName);
        const rec = op.record ?? edited.record;
        const meta = (op.meta ? { ...edited.meta, ...op.meta } : edited.meta) as
          | PresentationMeta
          | undefined;
        if (isRequirementDefinition(rec, meta, options)) return "requirement-edit";
        break;
      }
      case "update": {
        const base = lookupBase(op.qualifiedName);
        const edited = lookupEdited(op.qualifiedName);
        const rec = op.record ?? edited.record;
        const meta = (op.meta ? { ...edited.meta, ...op.meta } : edited.meta) as
          | PresentationMeta
          | undefined;
        if (
          isRequirementDefinition(base.record, base.meta, options) ||
          isRequirementDefinition(rec, meta, options)
        ) {
          return "requirement-edit";
        }
        break;
      }
      case "remove": {
        const base = lookupBase(op.qualifiedName);
        if (isRequirementDefinition(base.record, base.meta, options)) {
          return "requirement-edit";
        }
        break;
      }
      case "rename": {
        const base = lookupBase(op.from);
        const edited = lookupEdited(op.to);
        if (
          isRequirementDefinition(base.record, base.meta, options) ||
          isRequirementDefinition(edited.record, edited.meta, options)
        ) {
          return "requirement-edit";
        }
        break;
      }
      case "move": {
        const base = lookupBase(op.from);
        const targetName = op.newName ?? splitQualifiedName(op.from).name;
        const edited = lookupEdited(`${op.toModuleId}::${targetName}`);
        if (
          isRequirementDefinition(base.record, base.meta, options) ||
          isRequirementDefinition(edited.record, edited.meta, options)
        ) {
          return "requirement-edit";
        }
        break;
      }
    }
  }

  return "impl-edit";
}

// ---------------------------------------------------------------------------
// Public API 2: importSourcesAsTransaction
// ---------------------------------------------------------------------------

interface BindingEntry {
  readonly qualifiedName: QualifiedName;
  readonly moduleId: string;
  readonly name: string;
  readonly hash: DefHash;
  readonly record: DefinitionRecord | undefined;
  readonly meta: PresentationMeta | undefined;
}

const DEF_HASH_PATTERN = /def:v1:[0-9a-f]{64}/g;

/**
 * Determine whether `editedRecord` differs from `baseRecord` solely because
 * one or more of its referenced dependency `DefHash`es changed upstream
 * (a dependency hash ripple), while the definition's own canonical body,
 * signature, and kind remained identical.
 */
function isDependencyRippleOnly(
  baseRecord: DefinitionRecord | undefined,
  editedRecord: DefinitionRecord | undefined,
  hashRemap: ReadonlyMap<DefHash, DefHash>,
): boolean {
  if (!baseRecord || !editedRecord) return false;
  if (hashRemap.size === 0) return false;
  if (baseRecord.kind !== editedRecord.kind) return false;
  if (baseRecord.canonicalSignature !== editedRecord.canonicalSignature) return false;

  const remappedBase = baseRecord.canonicalForm.replace(
    DEF_HASH_PATTERN,
    (match) => hashRemap.get(match) ?? match,
  );
  if (remappedBase === editedRecord.canonicalForm) return true;

  // Fallback when `formDependencies` ordering changed after hash remapping.
  try {
    const a = JSON.parse(remappedBase) as Record<string, unknown>;
    const b = JSON.parse(editedRecord.canonicalForm) as Record<string, unknown>;
    if (Array.isArray(a.formDependencies)) a.formDependencies = [...a.formDependencies].sort();
    if (Array.isArray(b.formDependencies)) b.formDependencies = [...b.formDependencies].sort();
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * Parse and index edited `.lisp` sources, diff them against `baseSnapshot` and
 * `baseIndex`, detect minimal `add`, `update`, `rename`, `remove`, and `move`
 * operations, automatically classify `test` / refined-contract / law changes as
 * `"requirement-edit"` vs `"impl-edit"`, and return a `TransactionProposal`
 * ready to submit through `TransactionalStore`.
 */
export function importSourcesAsTransaction(
  baseSnapshot: ProjectionSnapshot,
  baseIndex: DefinitionIndex,
  editedSources: readonly DefinitionIndexSource[],
  options?: ImportSourcesOptions,
): TransactionProposal {
  const languageProfile =
    options?.indexOptions?.languageProfile ??
    baseSnapshot.languageProfile ??
    baseIndex.languageProfile;

  const editedIndex = buildDefinitionIndexFromSources(editedSources, {
    ...options?.indexOptions,
    languageProfile,
  });

  // 1. Collect base bindings from `baseSnapshot.bindings`.
  const baseBindings = new Map<QualifiedName, BindingEntry>();
  for (const [qualifiedName, hash] of baseSnapshot.bindings) {
    const record = baseIndex.definitions.get(hash);
    const meta = baseSnapshot.metadata.get(hash) ?? baseIndex.metadata.get(hash) ?? record?.meta;
    const { moduleId, name } = splitQualifiedName(
      qualifiedName,
      meta?.moduleId ?? record?.moduleId ?? "main.lisp",
    );
    baseBindings.set(qualifiedName, {
      qualifiedName,
      moduleId,
      name,
      hash,
      record,
      meta,
    });
  }

  // 2. Collect edited bindings from `editedIndex.definitions`.
  const editedBindings = new Map<QualifiedName, BindingEntry>();
  for (const record of editedIndex.definitions.values()) {
    const meta = editedIndex.metadata.get(record.hash) ?? record.meta;
    editedBindings.set(record.qualifiedName, {
      qualifiedName: record.qualifiedName,
      moduleId: record.moduleId,
      name: record.name,
      hash: record.hash,
      record,
      meta,
    });
  }

  // Build hash remap table (`oldHash -> newHash`) across matching qualified names
  // so unchanged dependents whose hashes rippled due to an upstream edit are not
  // emitted as spurious `update` operations.
  const hashRemap = new Map<DefHash, DefHash>();
  for (const [qName, baseEntry] of baseBindings) {
    const editedEntry = editedBindings.get(qName);
    if (editedEntry && baseEntry.hash !== editedEntry.hash) {
      hashRemap.set(baseEntry.hash, editedEntry.hash);
    }
  }

  const renameOps: Array<Extract<TransactionOp, { kind: "rename" }>> = [];
  const moveOps: Array<Extract<TransactionOp, { kind: "move" }>> = [];
  const addOps: Array<Extract<TransactionOp, { kind: "add" }>> = [];
  const updateOps: Array<Extract<TransactionOp, { kind: "update" }>> = [];
  const removeOps: Array<Extract<TransactionOp, { kind: "remove" }>> = [];

  const disappeared: BindingEntry[] = [];
  const appeared: BindingEntry[] = [];

  // 3. Compare exact qualified-name matches first.
  for (const [qName, baseEntry] of baseBindings) {
    const editedEntry = editedBindings.get(qName);
    if (!editedEntry) {
      disappeared.push(baseEntry);
      continue;
    }

    const directlyChanged =
      baseEntry.hash !== editedEntry.hash &&
      !isDependencyRippleOnly(baseEntry.record, editedEntry.record, hashRemap);

    if (directlyChanged) {
      updateOps.push({
        kind: "update",
        qualifiedName: qName,
        ...(editedEntry.meta?.authoredSource !== undefined
          ? { source: editedEntry.meta.authoredSource }
          : {}),
        ...(editedEntry.record !== undefined ? { record: editedEntry.record } : {}),
        ...(editedEntry.meta !== undefined ? { meta: editedEntry.meta } : {}),
      });
    } else if (options?.includeMetadataOnlyUpdates === true) {
      const sourceChanged = baseEntry.meta?.authoredSource !== editedEntry.meta?.authoredSource;
      const docChanged = baseEntry.meta?.docstring !== editedEntry.meta?.docstring;
      if (sourceChanged || docChanged) {
        updateOps.push({
          kind: "update",
          qualifiedName: qName,
          ...(editedEntry.meta?.authoredSource !== undefined
            ? { source: editedEntry.meta.authoredSource }
            : {}),
          ...(editedEntry.record !== undefined ? { record: editedEntry.record } : {}),
          ...(editedEntry.meta !== undefined ? { meta: editedEntry.meta } : {}),
        });
      }
    }
  }

  for (const [qName, editedEntry] of editedBindings) {
    if (!baseBindings.has(qName)) {
      appeared.push(editedEntry);
    }
  }

  // Sort deterministically before pairing.
  disappeared.sort((a, b) => compareStrings(a.qualifiedName, b.qualifiedName));
  appeared.sort((a, b) => compareStrings(a.qualifiedName, b.qualifiedName));

  // 4. Match disappeared vs appeared by identical `DefHash` to detect `rename` & `move`.
  const matchedDisappeared = new Set<QualifiedName>();
  const matchedAppeared = new Set<QualifiedName>();

  // Pass 4a: Same-module rename (same DefHash, same moduleId, different name).
  for (const baseEntry of disappeared) {
    if (matchedDisappeared.has(baseEntry.qualifiedName)) continue;
    const match = appeared.find(
      (e) =>
        !matchedAppeared.has(e.qualifiedName) &&
        e.hash === baseEntry.hash &&
        e.moduleId === baseEntry.moduleId &&
        e.name !== baseEntry.name,
    );
    if (match) {
      matchedDisappeared.add(baseEntry.qualifiedName);
      matchedAppeared.add(match.qualifiedName);
      renameOps.push({
        kind: "rename",
        from: baseEntry.qualifiedName,
        to: match.qualifiedName,
        displayName: match.name,
      });
    }
  }

  // Pass 4b: Cross-module move (same DefHash, different moduleId; prefer same name first).
  for (const baseEntry of disappeared) {
    if (matchedDisappeared.has(baseEntry.qualifiedName)) continue;
    const sameNameMatch = appeared.find(
      (e) =>
        !matchedAppeared.has(e.qualifiedName) &&
        e.hash === baseEntry.hash &&
        e.moduleId !== baseEntry.moduleId &&
        e.name === baseEntry.name,
    );
    const anyMoveMatch =
      sameNameMatch ??
      appeared.find(
        (e) =>
          !matchedAppeared.has(e.qualifiedName) &&
          e.hash === baseEntry.hash &&
          e.moduleId !== baseEntry.moduleId,
      );
    if (anyMoveMatch) {
      matchedDisappeared.add(baseEntry.qualifiedName);
      matchedAppeared.add(anyMoveMatch.qualifiedName);
      moveOps.push({
        kind: "move",
        from: baseEntry.qualifiedName,
        toModuleId: anyMoveMatch.moduleId,
        ...(anyMoveMatch.name !== baseEntry.name ? { newName: anyMoveMatch.name } : {}),
      });
    }
  }

  // 5. Remaining disappeared -> `remove`; remaining appeared -> `add`.
  for (const baseEntry of disappeared) {
    if (matchedDisappeared.has(baseEntry.qualifiedName)) continue;
    removeOps.push({
      kind: "remove",
      qualifiedName: baseEntry.qualifiedName,
    });
  }

  for (const editedEntry of appeared) {
    if (matchedAppeared.has(editedEntry.qualifiedName)) continue;
    addOps.push({
      kind: "add",
      qualifiedName: editedEntry.qualifiedName,
      ...(editedEntry.meta?.authoredSource !== undefined
        ? { source: editedEntry.meta.authoredSource }
        : {}),
      ...(editedEntry.record !== undefined ? { record: editedEntry.record } : {}),
      ...(editedEntry.meta !== undefined ? { meta: editedEntry.meta } : {}),
    });
  }

  // Deterministic ordering of operations.
  renameOps.sort(
    (a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to),
  );
  moveOps.sort(
    (a, b) => compareStrings(a.from, b.from) || compareStrings(a.toModuleId, b.toModuleId),
  );
  addOps.sort((a, b) => compareStrings(a.qualifiedName, b.qualifiedName));
  updateOps.sort((a, b) => compareStrings(a.qualifiedName, b.qualifiedName));
  removeOps.sort((a, b) => compareStrings(a.qualifiedName, b.qualifiedName));

  const operations: TransactionOp[] = [
    ...renameOps,
    ...moveOps,
    ...addOps,
    ...updateOps,
    ...removeOps,
  ];

  const operationClass: OperationClass =
    options?.operationClass ??
    classifyOperationClass(operations, baseSnapshot, baseIndex, editedIndex, options);

  return {
    branch: options?.branch ?? "main",
    baseSnapshot: baseSnapshot.hash,
    operationClass,
    operations,
    ...(options?.message !== undefined ? { message: options.message } : {}),
    ...(options?.author !== undefined ? { author: options.author } : {}),
    ...(options?.onInterfaceChange !== undefined
      ? { onInterfaceChange: options.onInterfaceChange }
      : {}),
    ...(options?.stagingBranchName !== undefined
      ? { stagingBranchName: options.stagingBranchName }
      : {}),
    ...(options?.coexistenceSuffix !== undefined
      ? { coexistenceSuffix: options.coexistenceSuffix }
      : {}),
    ...(options?.approvedRequirementEdit !== undefined
      ? { approvedRequirementEdit: options.approvedRequirementEdit }
      : {}),
    ...(options?.waiveEvolution !== undefined
      ? { waiveEvolution: options.waiveEvolution }
      : {}),
  };
}
