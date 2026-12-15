/**
 * Semantic reflection / inspect over pinned `CapturedGraph` revisions
 * (RFC 0031, Wave 2C).
 *
 * Composes existing core/host module-graph, definition-index, dependency,
 * capability, and type queries over an immutable `CapturedGraph` inside an
 * isolated ephemeral `TsLanguageHost` session (always closed in `finally`).
 *
 * Reports only verified facts from the checked graph — never infers
 * speculative business explanations from static dependencies, and explicitly
 * marks missing evidence as `"unavailable"` (distinguishing unknown from empty).
 *
 * Browser-safe: contains ZERO `node:*` imports.
 */
import { Effect } from "effect";
import {
  diagnosticFromUnknown,
  diagnosticLocator,
  spanLocator,
  type Diagnostic,
} from "@forma-language/core/diagnostic";
import { moduleCheckOptions } from "@forma-language/core/engine";
import {
  checkModuleGraph,
  ModuleError,
  normalizeModuleId,
  resolveModuleGraph,
  sourceModuleResolver,
  type ModuleCheckOptions,
  type ModuleCoreOptions,
  type ModuleInterface,
  type ModuleTypeScheme,
  type ModuleTypeSyntax,
  type ResolvedModule,
} from "@forma-language/core/modules";
import { parseManyToSExpr, type SExpr } from "@forma-language/core/reader";
import {
  buildDefinitionIndexFromModuleGraph,
  buildDefinitionIndexFromSources,
  findDependencies,
  findDependents,
  type DefHash,
  type DefinitionIndex,
  type DefinitionRecord,
  type EvidenceKind,
  type EvidenceLookup,
  type StoreDefinitionKind,
} from "@forma-language/core/store-queries";
import type { TsLanguageHost } from "@forma-language/host/ts-host";
import type { LoadSourceBundleRequest } from "@forma-language/host/types";
import {
  SEMANTIC_REPORT_VERSION,
  validateSemanticLimits,
  type CapturedGraph,
  type SemanticErrorCode,
  type SemanticLimits,
  type SemanticRevisionHandle,
} from "@forma-language/semantic";

// ---------------------------------------------------------------------------
// Defaults & constants
// ---------------------------------------------------------------------------

export const SEMANTIC_INSPECT_DEFAULT_MAX_DEFINITIONS = 64 as const;
export const SEMANTIC_INSPECT_DEFAULT_MAX_BYTES = 65_536 as const;
export const SEMANTIC_INSPECT_MAX_DEFINITIONS = 512 as const;
export const SEMANTIC_INSPECT_MAX_BYTES = 1_048_576 as const;

const textEncoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export class SemanticInspectError extends Error {
  readonly code: SemanticErrorCode;
  readonly diagnostics: readonly Diagnostic[];

  constructor(options: {
    readonly code: SemanticErrorCode;
    readonly message: string;
    readonly diagnostics?: readonly Diagnostic[] | undefined;
  }) {
    super(options.message);
    this.name = "SemanticInspectError";
    this.code = options.code;
    this.diagnostics = options.diagnostics ?? [];
  }
}

export interface SemanticInspectAuthorSpan {
  readonly sourceId: string;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly startOffset?: number | undefined;
  readonly endOffset?: number | undefined;
}

export type SemanticEvidenceStatus =
  | {
      readonly status: "available";
      readonly kinds: readonly EvidenceKind[];
      readonly count: number;
    }
  | {
      readonly status: "unavailable";
      readonly reason: string;
    };

export interface SemanticInspectOptions {
  /**
   * Optional symbol filter. Supports:
   * - unqualified name (e.g. `"required-approvals"`)
   * - qualified `moduleId#name` (e.g. `"policy.lisp#required-approvals"`)
   * - qualified `moduleId::name` (e.g. `"policy.lisp::required-approvals"`)
   * - content `DefHash` (e.g. `"def:v1:..."`)
   */
  readonly symbol?: string | undefined;
  /** Optional module ID filter (normalized before matching). */
  readonly moduleId?: string | undefined;
  /** Restrict results to exported definitions only. Defaults to `false`. */
  readonly exportedOnly?: boolean | undefined;
  /** Maximum number of definition summaries returned. */
  readonly maxDefinitions?: number | undefined;
  /** Maximum UTF-8 byte budget for the serialized report. */
  readonly maxBytes?: number | undefined;
  /** Optional host instance; an ephemeral `TsLanguageHost` is created when omitted. */
  readonly host?: TsLanguageHost | undefined;
  /** Optional read-only evidence lookup keyed by `DefHash`. */
  readonly evidence?: EvidenceLookup | undefined;
  /** Optional resource limits (defaults to `SEMANTIC_DEFAULT_LIMITS`). */
  readonly limits?: Partial<SemanticLimits> | undefined;
}

export interface SemanticDefinitionSummary {
  /** Qualified name in `moduleId#name` format. */
  readonly qualifiedName: string;
  /** Owning logical module ID. */
  readonly moduleId: string;
  /** Unqualified author name within `moduleId`. */
  readonly name: string;
  /** Declaration kind (`define`, `type`, `error`, `service`, `layer`, `test`, etc.). */
  readonly kind: StoreDefinitionKind;
  /** Content hash of the definition (`def:v1:...`). */
  readonly defHash: DefHash;
  /** Whether this definition is exported by its owning module. */
  readonly exported: boolean;
  /** Inferred or declared type signature when available; omitted if unavailable. */
  readonly typeSignature?: string | undefined;
  /** Direct callers / dependents within the captured graph (`moduleId#name`, sorted). */
  readonly directDependents: readonly string[];
  /** Direct dependencies within the captured graph (`moduleId#name`, sorted). */
  readonly directDependencies: readonly string[];
  /** Author source location (1-based line/column), when present in the module source. */
  readonly span?: SemanticInspectAuthorSpan | undefined;
  /** Concrete Effect / capability requirements declared or inferred for this definition. */
  readonly capabilities: readonly string[];
  /** Concrete Effect error names for this definition. */
  readonly errors: readonly string[];
  /** Available evidence references, or explicit `"unavailable"` status when absent. */
  readonly evidence: SemanticEvidenceStatus;
}

export interface SemanticInspectReport {
  readonly version: typeof SEMANTIC_REPORT_VERSION;
  readonly revision: SemanticRevisionHandle;
  readonly entryModuleId: string;
  readonly moduleIds: readonly string[];
  readonly definitions: readonly SemanticDefinitionSummary[];
  /** Total matching definitions before `maxDefinitions` / `maxBytes` trimming. */
  readonly totalDefinitions: number;
  /** True when definitions were trimmed to fit `maxDefinitions` or `maxBytes`. */
  readonly truncated: boolean;
  /**
   * Populated when `options.symbol` was an unqualified name that matched
   * definitions in multiple modules (sorted `moduleId#name` identifiers).
   */
  readonly ambiguousMatches?: readonly string[] | undefined;
  /** Diagnostics collected while loading or checking the captured graph. */
  readonly diagnostics: readonly Diagnostic[];
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function formatQualifiedName(moduleId: string, name: string): string {
  return `${moduleId}#${name}`;
}

function storeQualifiedToInspectQualified(
  storeQualified: string,
  fallbackModuleId?: string,
  fallbackName?: string,
): string {
  const sep = storeQualified.indexOf("::");
  if (sep >= 0) {
    const mod = normalizeModuleId(storeQualified.slice(0, sep));
    const name = storeQualified.slice(sep + 2);
    return formatQualifiedName(mod, name);
  }
  if (fallbackModuleId !== undefined && fallbackName !== undefined) {
    return formatQualifiedName(normalizeModuleId(fallbackModuleId), fallbackName);
  }
  return storeQualified;
}

function formatModuleTypeSyntax(syntax: ModuleTypeSyntax): string {
  if (syntax === null) return "nil";
  if (typeof syntax === "string" || typeof syntax === "number" || typeof syntax === "boolean") {
    return String(syntax);
  }
  if (Array.isArray(syntax)) {
    return `(${syntax.map(formatModuleTypeSyntax).join(" ")})`;
  }
  const fields = (syntax as { readonly fields: readonly (readonly [ModuleTypeSyntax, ModuleTypeSyntax])[] }).fields;
  const pairs = fields.map(([k, v]) => `${formatModuleTypeSyntax(k)} ${formatModuleTypeSyntax(v)}`);
  return `{${pairs.join(" ")}}`;
}

function formatModuleTypeScheme(scheme: ModuleTypeScheme): string {
  return formatModuleTypeSyntax(scheme.type);
}

function extractRawDeclSpans(
  sourceId: string,
  source: string,
): ReadonlyMap<string, SemanticInspectAuthorSpan> {
  const spans = new Map<string, SemanticInspectAuthorSpan>();
  const parsed = Effect.runSync(Effect.result(parseManyToSExpr(source, sourceId)));
  if (parsed._tag !== "Success") return spans;
  const locate = spanLocator(source);

  const headOf = (expr: SExpr): string | undefined =>
    expr._tag === "List" && expr.items[0]?._tag === "Sym" ? expr.items[0].name : undefined;

  parsed.success.forEach((expr, idx) => {
    const h = headOf(expr);
    if (!h || expr._tag !== "List" || expr.items.length < 2) return;
    const second = expr.items[1]!;
    let name: string | undefined;
    if (
      h === "define" ||
      h === "__operation" ||
      h === "type" ||
      h === "__sum-type" ||
      h === "error" ||
      h === "class" ||
      h === "typeclass" ||
      h === "__typeclass" ||
      h === "form" ||
      h === "macro" ||
      h === "__macro"
    ) {
      if (second._tag === "Sym") name = second.name;
      else if (second._tag === "List" && second.items[0]?._tag === "Sym") {
        name = second.items[0].name;
      }
    } else if (h === "service" || h === "__service" || h === "layer" || h === "__layer") {
      if (second._tag === "Sym") name = second.name;
    } else if (h === "test") {
      if (second._tag === "Str") name = second.value;
      else if (second._tag === "Sym") name = second.name;
      else name = `test#${idx}`;
    } else if (h === "instance") {
      if (second._tag === "List" && second.items[0]?._tag === "Sym") {
        name = `instance:${second.items[0].name}#${idx}`;
      } else {
        name = `instance#${idx}`;
      }
    }
    if (!name || spans.has(name)) return;
    const located = locate({
      sourceId,
      startOffset: expr.loc.start,
      endOffset: expr.loc.end,
    });
    spans.set(name, {
      sourceId,
      startLine: located.startLine,
      startColumn: located.startColumn,
      endLine: located.endLine,
      endColumn: located.endColumn,
      startOffset: located.startOffset,
      endOffset: located.endOffset,
    });
  });

  return spans;
}

function locateRawSpan(
  sourceTextById: ReadonlyMap<string, string>,
  rawSpan: { readonly start: number; readonly end: number; readonly sourceId?: string | undefined } | undefined,
  fallbackSourceId: string,
): SemanticInspectAuthorSpan | undefined {
  if (!rawSpan) return undefined;
  const sourceId = normalizeModuleId(rawSpan.sourceId ?? fallbackSourceId);
  const source = sourceTextById.get(sourceId);
  if (source === undefined) return undefined;
  const located = spanLocator(source)({
    sourceId,
    startOffset: rawSpan.start,
    endOffset: rawSpan.end,
  });
  return {
    sourceId,
    startLine: located.startLine,
    startColumn: located.startColumn,
    endLine: located.endLine,
    endColumn: located.endColumn,
    startOffset: located.startOffset,
    endOffset: located.endOffset,
  };
}

function resolveEvidenceStatus(
  lookup: EvidenceLookup | undefined,
  defHash: DefHash,
): SemanticEvidenceStatus {
  if (!lookup) {
    return {
      status: "unavailable",
      reason: "No evidence store is attached to this pinned revision inspection",
    };
  }
  const summary = typeof lookup === "function" ? lookup(defHash) : lookup.get(defHash);
  if (!summary || summary.records.length === 0) {
    return {
      status: "unavailable",
      reason: "No cached evidence recorded for this definition",
    };
  }
  const kinds = [...new Set(summary.kinds)].sort(compareStrings) as EvidenceKind[];
  return {
    status: "available",
    kinds,
    count: summary.records.length,
  };
}

function validateBudgetOptions(
  options: SemanticInspectOptions | undefined,
): { readonly maxDefinitions: number; readonly maxBytes: number; readonly limits: SemanticLimits } {
  const limitsRes = validateSemanticLimits(options?.limits);
  if (!limitsRes.ok) {
    const first = limitsRes.issues[0]!;
    throw new SemanticInspectError({
      code: first.code,
      message: `${first.path}: ${first.message}`,
    });
  }

  const maxDefinitions = options?.maxDefinitions ?? SEMANTIC_INSPECT_DEFAULT_MAX_DEFINITIONS;
  if (!Number.isSafeInteger(maxDefinitions) || maxDefinitions < 1) {
    throw new SemanticInspectError({
      code: "semantic/invalid-limits",
      message: "options.maxDefinitions must be a positive safe integer",
    });
  }
  if (maxDefinitions > SEMANTIC_INSPECT_MAX_DEFINITIONS) {
    throw new SemanticInspectError({
      code: "semantic/limit-exceeded",
      message: `options.maxDefinitions (${maxDefinitions}) exceeds maximum (${SEMANTIC_INSPECT_MAX_DEFINITIONS})`,
    });
  }

  const maxBytes = options?.maxBytes ?? SEMANTIC_INSPECT_DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new SemanticInspectError({
      code: "semantic/invalid-limits",
      message: "options.maxBytes must be a positive safe integer",
    });
  }
  if (maxBytes > SEMANTIC_INSPECT_MAX_BYTES) {
    throw new SemanticInspectError({
      code: "semantic/limit-exceeded",
      message: `options.maxBytes (${maxBytes}) exceeds maximum (${SEMANTIC_INSPECT_MAX_BYTES})`,
    });
  }

  return { maxDefinitions, maxBytes, limits: limitsRes.value };
}

function validateGraphAndHandle(
  graph: CapturedGraph,
  handle: SemanticRevisionHandle,
  limits: SemanticLimits,
): void {
  if (
    !handle ||
    typeof handle.id !== "string" ||
    handle.id.trim().length === 0 ||
    typeof handle.graphDigest !== "string" ||
    typeof handle.profileDigest !== "string"
  ) {
    throw new SemanticInspectError({
      code: "semantic/invalid-request",
      message: "Expected a valid SemanticRevisionHandle",
    });
  }
  if (
    handle.graphDigest !== graph.graphDigest ||
    handle.profileDigest !== graph.profileDigest
  ) {
    throw new SemanticInspectError({
      code: "semantic/stale-revision",
      message: `Revision handle "${handle.id}" digests do not match the supplied CapturedGraph`,
    });
  }
  if (graph.modules.length > limits.maxModulesPerGraph) {
    throw new SemanticInspectError({
      code: "semantic/limit-exceeded",
      message: `Module count (${graph.modules.length}) exceeds maxModulesPerGraph (${limits.maxModulesPerGraph})`,
    });
  }
  for (const mod of graph.modules) {
    const bytes = utf8ByteLength(mod.source);
    if (bytes > limits.maxModuleBytes) {
      throw new SemanticInspectError({
        code: "semantic/limit-exceeded",
        message: `Module "${mod.moduleId}" size (${bytes} bytes) exceeds maxModuleBytes (${limits.maxModuleBytes})`,
      });
    }
  }
  for (const prelude of graph.preludes) {
    const bytes = utf8ByteLength(prelude.source);
    if (bytes > limits.maxModuleBytes) {
      throw new SemanticInspectError({
        code: "semantic/limit-exceeded",
        message: `Prelude "${prelude.id}" size (${bytes} bytes) exceeds maxModuleBytes (${limits.maxModuleBytes})`,
      });
    }
  }
}

interface MutableDefinitionEntry {
  readonly qualifiedName: string;
  readonly moduleId: string;
  readonly name: string;
  kind: StoreDefinitionKind;
  defHash: DefHash;
  exported: boolean;
  typeSignature?: string | undefined;
  readonly directDependents: Set<string>;
  readonly directDependencies: Set<string>;
  span?: SemanticInspectAuthorSpan | undefined;
  readonly capabilities: Set<string>;
  readonly errors: Set<string>;
}

function addComponentIndexToEntries(
  index: DefinitionIndex,
  resolvedModules: readonly ResolvedModule[] | undefined,
  interfacesById: ReadonlyMap<string, ModuleInterface>,
  sourceTextById: ReadonlyMap<string, string>,
  rawSpansByModule: ReadonlyMap<string, ReadonlyMap<string, SemanticInspectAuthorSpan>>,
  entries: Map<string, MutableDefinitionEntry>,
): void {
  // Build hash -> qualifiedNames[] for this component so identical canonical
  // bodies across two modules do not erase each other.
  const qualifiedByHash = new Map<DefHash, string[]>();
  const bindingPairs: Array<{ readonly moduleId: string; readonly name: string; readonly hash: DefHash }> = [];

  for (const [bindingKey, hash] of index.bindings) {
    const sep = bindingKey.indexOf("::");
    if (sep < 0) continue;
    const moduleId = normalizeModuleId(bindingKey.slice(0, sep));
    const name = bindingKey.slice(sep + 2);
    const qName = formatQualifiedName(moduleId, name);
    bindingPairs.push({ moduleId, name, hash });
    let list = qualifiedByHash.get(hash);
    if (!list) {
      list = [];
      qualifiedByHash.set(hash, list);
    }
    if (!list.includes(qName)) list.push(qName);
  }

  // Fallback for any record whose qualifiedName wasn't split above
  if (bindingPairs.length === 0) {
    for (const record of index.definitions.values()) {
      const moduleId = normalizeModuleId(record.moduleId);
      const qName = formatQualifiedName(moduleId, record.name);
      bindingPairs.push({ moduleId, name: record.name, hash: record.hash });
      let list = qualifiedByHash.get(record.hash);
      if (!list) {
        list = [];
        qualifiedByHash.set(record.hash, list);
      }
      if (!list.includes(qName)) list.push(qName);
    }
  }

  // Exported map per module
  const exportedByModule = new Map<string, Map<string, ModuleTypeScheme | undefined>>();
  for (const [modId, iface] of interfacesById) {
    const expMap = new Map<string, ModuleTypeScheme | undefined>();
    for (const exp of iface.exports) {
      // Only mark as exported by the module that owns/exports it
      expMap.set(exp.name, exp.scheme);
    }
    exportedByModule.set(normalizeModuleId(modId), expMap);
  }
  if (resolvedModules) {
    for (const mod of resolvedModules) {
      const normId = normalizeModuleId(mod.id);
      let expMap = exportedByModule.get(normId);
      if (!expMap) {
        expMap = new Map();
        exportedByModule.set(normId, expMap);
      }
      for (const exp of mod.interface.exports) {
        if (!expMap.has(exp.name) || expMap.get(exp.name) === undefined) {
          expMap.set(exp.name, exp.scheme);
        }
      }
    }
  }

  for (const { moduleId, name, hash } of bindingPairs) {
    const record: DefinitionRecord | undefined = index.definitions.get(hash);
    if (!record) continue;

    const qName = formatQualifiedName(moduleId, name);
    const expMap = exportedByModule.get(moduleId);
    const exported = expMap?.has(name) ?? false;
    const exportScheme = expMap?.get(name);

    const typeSignature =
      record.signature ??
      (exportScheme !== undefined ? formatModuleTypeScheme(exportScheme) : undefined);

    const rawSpan =
      rawSpansByModule.get(moduleId)?.get(name) ??
      (normalizeModuleId(record.moduleId) === moduleId
        ? locateRawSpan(sourceTextById, (index.metadata.get(hash) ?? record.meta).span, moduleId)
        : undefined);

    let entry = entries.get(qName);
    if (!entry) {
      entry = {
        qualifiedName: qName,
        moduleId,
        name,
        kind: record.kind,
        defHash: hash,
        exported,
        typeSignature,
        directDependents: new Set(),
        directDependencies: new Set(),
        span: rawSpan,
        capabilities: new Set(),
        errors: new Set(),
      };
      entries.set(qName, entry);
    } else {
      if (exported) entry.exported = true;
      if (entry.typeSignature === undefined && typeSignature !== undefined) {
        entry.typeSignature = typeSignature;
      }
      if (entry.span === undefined && rawSpan !== undefined) {
        entry.span = rawSpan;
      }
    }

    for (const req of record.requirements) entry.capabilities.add(req);
    for (const err of record.errors) entry.errors.add(err);

    // Direct dependents within this component
    const depRecords = findDependents(index, hash, { transitive: false, includeSelf: false });
    for (const depRec of depRecords) {
      const targets = qualifiedByHash.get(depRec.hash) ?? [
        storeQualifiedToInspectQualified(depRec.qualifiedName, depRec.moduleId, depRec.name),
      ];
      for (const targetQ of targets) {
        if (targetQ !== qName) entry.directDependents.add(targetQ);
      }
    }

    // Direct dependencies within this component
    const depOfRecords = findDependencies(index, hash, {
      transitive: false,
      includeFormDependencies: true,
      includeSelf: false,
    });
    for (const depRec of depOfRecords) {
      const targets = qualifiedByHash.get(depRec.hash) ?? [
        storeQualifiedToInspectQualified(depRec.qualifiedName, depRec.moduleId, depRec.name),
      ];
      for (const targetQ of targets) {
        if (targetQ !== qName) entry.directDependencies.add(targetQ);
      }
    }
  }
}

function deduplicateDiagnostics(diagnostics: readonly Diagnostic[]): readonly Diagnostic[] {
  const seen = new Set<string>();
  const out: Diagnostic[] = [];
  for (const d of diagnostics) {
    const key = [
      d.code,
      d.severity,
      d.phase,
      d.message,
      d.span?.sourceId ?? "",
      d.span?.startOffset ?? "",
      d.span?.endOffset ?? "",
    ].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}

function parseSymbolFilter(
  symbol: string,
):
  | { readonly kind: "qualified"; readonly moduleId: string; readonly name: string }
  | { readonly kind: "hash"; readonly hash: string }
  | { readonly kind: "unqualified"; readonly name: string } {
  if (symbol.startsWith("def:v1:")) {
    return { kind: "hash", hash: symbol };
  }
  const hashIdx = symbol.indexOf("#");
  if (hashIdx > 0 && hashIdx < symbol.length - 1) {
    return {
      kind: "qualified",
      moduleId: normalizeModuleId(symbol.slice(0, hashIdx)),
      name: symbol.slice(hashIdx + 1),
    };
  }
  const colonIdx = symbol.indexOf("::");
  if (colonIdx > 0 && colonIdx < symbol.length - 2) {
    return {
      kind: "qualified",
      moduleId: normalizeModuleId(symbol.slice(0, colonIdx)),
      name: symbol.slice(colonIdx + 2),
    };
  }
  return { kind: "unqualified", name: symbol };
}

function applyBudget(params: {
  readonly base: Omit<SemanticInspectReport, "definitions" | "truncated">;
  readonly matched: readonly SemanticDefinitionSummary[];
  readonly maxDefinitions: number;
  readonly maxBytes: number;
}): SemanticInspectReport {
  const { base, matched, maxDefinitions, maxBytes } = params;
  const countCapped = matched.length > maxDefinitions;
  const candidates = countCapped ? matched.slice(0, maxDefinitions) : matched;

  const fullCandidate: SemanticInspectReport = {
    ...base,
    definitions: candidates,
    truncated: countCapped,
  };
  if (utf8ByteLength(JSON.stringify(fullCandidate)) <= maxBytes) {
    return fullCandidate;
  }

  // Trim definitions greedily in deterministic order to stay within `maxBytes`.
  const kept: SemanticDefinitionSummary[] = [];
  for (const def of candidates) {
    const trial: SemanticInspectReport = {
      ...base,
      definitions: [...kept, def],
      truncated: true,
    };
    if (utf8ByteLength(JSON.stringify(trial)) <= maxBytes) {
      kept.push(def);
    } else {
      break;
    }
  }

  return {
    ...base,
    definitions: kept,
    truncated: kept.length < matched.length,
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Inspect a pinned `CapturedGraph` revision in an isolated ephemeral session.
 *
 * Returns a deterministic, bounded `SemanticInspectReport` containing verified
 * facts from the checked module graph (qualified names, exported flags,
 * inferred/declared type signatures, direct callers and dependencies, author
 * spans, capabilities, errors, and explicit evidence status).
 */
export async function inspectCapturedGraph(
  graph: CapturedGraph,
  handle: SemanticRevisionHandle,
  options: SemanticInspectOptions & { host: TsLanguageHost },
): Promise<SemanticInspectReport> {
  const { maxDefinitions, maxBytes, limits } = validateBudgetOptions(options);
  validateGraphAndHandle(graph, handle, limits);

  const normalizedEntryId = normalizeModuleId(graph.entryModuleId);
  const normalizedModules = graph.modules.map((m) => ({
    id: normalizeModuleId(m.moduleId),
    source: m.source,
  }));
  const moduleIds = [...new Set(normalizedModules.map((m) => m.id))].sort(compareStrings);
  const sourceTextById = new Map<string, string>(
    normalizedModules.map((m) => [m.id, m.source]),
  );
  const rawSpansByModule = new Map<string, ReadonlyMap<string, SemanticInspectAuthorSpan>>();
  for (const mod of normalizedModules) {
    rawSpansByModule.set(mod.id, extractRawDeclSpans(mod.id, mod.source));
  }

  const locateDiagnostic = diagnosticLocator((id) =>
    sourceTextById.get(normalizeModuleId(id)) ?? sourceTextById.get(id),
  );

  const { host } = options;
  const { sessionId } = await host.openSession({
    defaultStepLimit: limits.steps,
  });

  const collectedDiagnostics: Diagnostic[] = [];
  const entries = new Map<string, MutableDefinitionEntry>();

  try {
    await host.configureSession({
      sessionId,
      hostBuiltins: [],
      ...(graph.packages !== undefined ? { packages: graph.packages } : {}),
      ...(graph.projects !== undefined
        ? {
            projects: graph.projects.map((p) => ({
              id: p.id,
              base: p.base,
              ...(p.prelude !== undefined ? { prelude: p.prelude } : {}),
              ...(p.modules !== undefined ? { modules: p.modules } : {}),
            })),
          }
        : {}),
      ...(graph.typePolicy !== undefined ? { typePolicy: graph.typePolicy } : {}),
    });

    const bundleSources: LoadSourceBundleRequest["sources"] = [
      ...graph.preludes.map((p) => ({
        sourceId: p.id,
        source: p.source,
        kind: "prelude" as const,
      })),
      ...normalizedModules.map((m) => ({
        sourceId: m.id,
        source: m.source,
        kind: "source" as const,
      })),
    ];

    const loaded = await host.loadSourceBundle({
      sessionId,
      sources: bundleSources,
    });
    collectedDiagnostics.push(...loaded.diagnostics);

    // Order roots so the entry module is resolved first, followed by any
    // remaining modules in deterministic order (for multi-root / sibling graphs).
    const orderedRoots: string[] = [];
    if (sourceTextById.has(normalizedEntryId)) {
      orderedRoots.push(normalizedEntryId);
    }
    for (const id of moduleIds) {
      if (!orderedRoots.includes(id)) orderedRoots.push(id);
    }

    const coreOptions: ModuleCoreOptions = {
      ...(graph.packages !== undefined ? { packages: graph.packages } : {}),
      ...(graph.projects !== undefined
        ? {
            projects: graph.projects.map((p) => ({
              id: p.id,
              base: p.base,
              ...(p.prelude !== undefined ? { prelude: p.prelude } : {}),
              ...(p.modules !== undefined ? { modules: p.modules } : {}),
            })),
          }
        : {}),
    };

    const checkOptions: ModuleCheckOptions = moduleCheckOptions({
      source: "",
      ...(graph.typePolicy !== undefined ? { typePolicy: graph.typePolicy } : {}),
    });

    const resolver = sourceModuleResolver(normalizedModules);
    const visitedModuleIds = new Set<string>();
    const unindexedFallbackDocs: Array<{ readonly id: string; readonly source: string }> = [];

    for (const rootId of orderedRoots) {
      if (visitedModuleIds.has(rootId)) continue;
      const rootSource = sourceTextById.get(rootId);
      if (rootSource === undefined) continue;

      // Query host.moduleGraph inside the ephemeral session for validated
      // exported interfaces and located diagnostics.
      const hostGraphResult = await host.moduleGraph({
        sessionId,
        sourceId: rootId,
      });
      collectedDiagnostics.push(...hostGraphResult.diagnostics);

      const interfacesById = new Map<string, ModuleInterface>();
      for (const iface of hostGraphResult.interfaces) {
        interfacesById.set(normalizeModuleId(iface.moduleId), iface);
      }

      try {
        const resolvedGraph = resolveModuleGraph(
          { id: rootId, source: rootSource },
          resolver,
          coreOptions,
        );
        const checked = checkModuleGraph(resolvedGraph, checkOptions);
        for (const iface of checked.interfaces) {
          const normId = normalizeModuleId(iface.moduleId);
          if (!interfacesById.has(normId)) {
            interfacesById.set(normId, iface);
          }
        }
        for (const d of checked.diagnostics) {
          collectedDiagnostics.push(locateDiagnostic(d));
        }

        const componentIndex = buildDefinitionIndexFromModuleGraph(
          resolvedGraph,
          checked,
          {
            languageProfile: graph.languageProfile,
            checkOptions,
          },
        );

        for (const mod of resolvedGraph.modules) {
          visitedModuleIds.add(normalizeModuleId(mod.id));
        }

        addComponentIndexToEntries(
          componentIndex,
          resolvedGraph.modules,
          interfacesById,
          sourceTextById,
          rawSpansByModule,
          entries,
        );
      } catch (error) {
        if (error instanceof ModuleError) {
          for (const d of error.diagnostics) {
            collectedDiagnostics.push(locateDiagnostic(d));
          }
        } else {
          collectedDiagnostics.push(
            locateDiagnostic(diagnosticFromUnknown(error, "typecheck", rootId)),
          );
        }
        unindexedFallbackDocs.push({ id: rootId, source: rootSource });
      }
    }

    // Graceful fallback for modules whose module-graph resolution failed
    // (e.g. broken import or parse error in a sibling): index any parseable
    // documents so verified local definitions remain visible alongside diagnostics.
    if (unindexedFallbackDocs.length > 0) {
      const parseable: Array<{ readonly id: string; readonly source: string }> = [];
      for (const doc of unindexedFallbackDocs) {
        const parsed = Effect.runSync(Effect.result(parseManyToSExpr(doc.source, doc.id)));
        if (parsed._tag === "Success") {
          parseable.push(doc);
        } else {
          collectedDiagnostics.push(
            locateDiagnostic(diagnosticFromUnknown(parsed.failure, "parse", doc.id)),
          );
        }
      }
      if (parseable.length > 0) {
        const fallbackIndex = buildDefinitionIndexFromSources(parseable, {
          languageProfile: graph.languageProfile,
          typecheck: false,
        });
        addComponentIndexToEntries(
          fallbackIndex,
          undefined,
          new Map(),
          sourceTextById,
          rawSpansByModule,
          entries,
        );
      }
    }
  } finally {
    await host.closeSession({ sessionId });
  }

  // Convert mutable entries into sorted immutable summaries.
  const allSummaries: SemanticDefinitionSummary[] = [...entries.values()]
    .sort((a, b) => compareStrings(a.qualifiedName, b.qualifiedName))
    .map((entry) => ({
      qualifiedName: entry.qualifiedName,
      moduleId: entry.moduleId,
      name: entry.name,
      kind: entry.kind,
      defHash: entry.defHash,
      exported: entry.exported,
      ...(entry.typeSignature !== undefined ? { typeSignature: entry.typeSignature } : {}),
      directDependents: [...entry.directDependents].sort(compareStrings),
      directDependencies: [...entry.directDependencies].sort(compareStrings),
      ...(entry.span !== undefined ? { span: entry.span } : {}),
      capabilities: [...entry.capabilities].sort(compareStrings),
      errors: [...entry.errors].sort(compareStrings),
      evidence: resolveEvidenceStatus(options?.evidence, entry.defHash),
    }));

  // Apply module / exported / symbol filters.
  const moduleFilter =
    options?.moduleId !== undefined ? normalizeModuleId(options.moduleId) : undefined;
  let filtered = allSummaries;
  if (moduleFilter !== undefined) {
    filtered = filtered.filter((d) => d.moduleId === moduleFilter);
  }
  if (options?.exportedOnly === true) {
    filtered = filtered.filter((d) => d.exported);
  }

  let ambiguousMatches: readonly string[] | undefined;
  if (options?.symbol !== undefined && options.symbol.length > 0) {
    const parsedFilter = parseSymbolFilter(options.symbol);
    if (parsedFilter.kind === "hash") {
      filtered = filtered.filter((d) => d.defHash === parsedFilter.hash);
    } else if (parsedFilter.kind === "qualified") {
      filtered = filtered.filter(
        (d) =>
          d.moduleId === parsedFilter.moduleId && d.name === parsedFilter.name,
      );
    } else {
      filtered = filtered.filter((d) => d.name === parsedFilter.name);
      if (filtered.length > 1) {
        ambiguousMatches = filtered.map((d) => d.qualifiedName);
      }
    }
  }

  const diagnostics = deduplicateDiagnostics(collectedDiagnostics);

  return applyBudget({
    base: {
      version: SEMANTIC_REPORT_VERSION,
      revision: handle,
      entryModuleId: normalizedEntryId,
      moduleIds,
      totalDefinitions: filtered.length,
      ...(ambiguousMatches !== undefined ? { ambiguousMatches } : {}),
      diagnostics,
    },
    matched: filtered,
    maxDefinitions,
    maxBytes,
  });
}
