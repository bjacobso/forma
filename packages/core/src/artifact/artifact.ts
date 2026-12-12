import { checkMechanicsProgram } from "../mechanics/checked.js";
import { checkEffectForms, type CheckedEffectProgram as HmCheckedEffectProgram } from "../type/effect-check.js";
import { parse, toSExprMany } from "../reader/index.js";
import type { SExpr } from "../reader/types.js";
import { resolveModuleGraph, sourceModuleResolver } from "../modules/graph.js";
import { checkModuleGraph } from "../modules/check.js";
import { makeArtifactValidatorRegistry } from "./validator-catalog.js";
import type { ArtifactValidatorRegistry } from "./validator-registry.js";
import type { PayloadContract as DescriptorPayloadContract } from "./descriptor-contracts.js";
import { canonicalJson, sha256 } from "./canonical-json.js";
import { artifactModules, type ArtifactModule } from "./modules.js";
import type { Diagnostic, Span } from "../diagnostic/diagnostic.js";
import type { LanguageSession, SessionSourceSummary } from "../session/session.js";
import type { SourceOrigin } from "../source/source.js";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface DeclarationSummary {
  readonly kind: string;
  readonly name?: string | undefined;
  readonly resultType: string;
}

/** Maps a location inside a declaration payload back to authored source. */
export interface SourceMapEntry {
  /** RFC 6901 JSON pointer into the payload; `""` is the whole payload. */
  readonly path: string;
  readonly span: Span;
}

/** Whether a declaration was written directly or produced by macro expansion. */
export type DeclarationOrigin =
  | { readonly kind: "authored" }
  | {
      readonly kind: "expanded";
      /** Macro calls that produced the form, outermost first, at their call sites. */
      readonly macros: readonly { readonly macroName: string; readonly span: Span }[];
    };

export interface PackageableDeclaration {
  readonly summary: DeclarationSummary;
  readonly summaryRequired?: boolean;
  readonly summaryExpectation?: Partial<DeclarationSummary>;
  readonly payload: JsonValue;
  readonly sourceId: string;
  readonly formIndex: number;
  readonly span?: Span | undefined;
  readonly payloadContract?: string | undefined;
  /**
   * SHA-256 content identity of the payload contract: for an `:ir` type, its
   * definition and every type it reaches; otherwise the resolved constraints.
   * Consumers compare it to reject payloads built against another definition.
   */
  readonly payloadContractId?: string | undefined;
  readonly payloadConstraints?: DescriptorPayloadContract | undefined;
  readonly validators?: readonly string[] | undefined;
  readonly origin?: DeclarationOrigin | undefined;
  readonly sourceMap?: readonly SourceMapEntry[] | undefined;
  /** Lexical author names → resolved mechanics identities for domain validators. */
  readonly resolvedBindings?: Readonly<Record<string, string>>;
  /** Author spelling when the payload name is a resolved module identity. */
  readonly authoredName?: string;
}

export interface ArtifactSourceSummary extends SessionSourceSummary {
  readonly origin?: SourceOrigin | undefined;
}

export interface PackagedDeclaration extends PackageableDeclaration {
  readonly declarationId: string;
  readonly sourceHash: string;
}

export interface ArtifactPackage {
  readonly irVersion: "language-ts-artifact/v1";
  readonly kind: "CanonicalIr";
  readonly hashAlgorithm: "sha256";
  readonly declarationsHash: string;
  readonly declarationCount: number;
  readonly modules: readonly ArtifactModule[];
  readonly declarationTypeSummaries: readonly DeclarationSummary[];
  readonly declarationProvenance: readonly { readonly declarationIndex: number; readonly sourceId: string; readonly formIndex: number; readonly span?: Span | undefined }[];
  readonly derivedArtifacts: readonly { readonly kind: "DerivedManifest"; readonly target: "manifest"; readonly sourceKind: "CanonicalIr"; readonly sourceIrVersion: "language-ts-artifact/v1"; readonly declarationCount: number; readonly declarations: readonly DeclarationSummary[] }[];
  readonly typeSummary: { readonly declarationCount: number; readonly resultTypes: Readonly<Record<string, number>> };
  readonly engine: {
    readonly name: string;
    readonly version: string;
  };
  readonly session: {
    readonly id: string;
    readonly preludeFingerprint: string;
  };
  readonly preludes: readonly ArtifactSourceSummary[];
  readonly sources: readonly ArtifactSourceSummary[];
  readonly declarations: readonly PackagedDeclaration[];
  readonly diagnostics: readonly Diagnostic[];
}

export type ArtifactResult =
  | { readonly ok: true; readonly artifact: ArtifactPackage }
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };

export interface PackageArtifactOptions {
  readonly engineName: string;
  readonly engineVersion: string;
  readonly session: LanguageSession;
  readonly declarations: readonly ValidatedDeclaration[];
  readonly sourceIds?: readonly string[] | undefined;
}

export function packageArtifact(options: PackageArtifactOptions): ArtifactResult {
  const diagnostics = options.declarations.flatMap((declaration, index) => {
    const validation = validatedDeclarations.get(declaration);
    if (!validation) return [declarationDiagnostic("artifact/unvalidated-declaration", index, declaration)];
    if (validation.session !== options.session) return [declarationDiagnostic("artifact/session-mismatch", index, declaration)];
    if (validation.sourceHash !== options.session.source(declaration.sourceId)?.hash || validation.preludeFingerprint !== options.session.preludeFingerprint() || [...validation.dependencies].some(([id, hash]) => options.session.source(id)?.hash !== hash)) return [declarationDiagnostic("artifact/stale-declaration", index, declaration)];
    if (options.sourceIds && !options.sourceIds.includes(declaration.sourceId)) return [declarationDiagnostic("artifact/source-not-selected", index, declaration)];
    return [];
  });
  if (diagnostics.length > 0) {
    return { ok: false, diagnostics };
  }

  const info = options.session.info();
  const sourceIdSet = new Set(
    options.sourceIds ?? options.session.orderedSources("source").map((s) => s.id),
  );
  const sources = artifactSourceSummaries(options.session, "source").filter((source) =>
    sourceIdSet.has(source.sourceId),
  );
  const declarations = options.declarations.map((declaration) =>
    packageDeclaration(options.session, declaration),
  );

  return {
    ok: true,
    artifact: {
      irVersion: "language-ts-artifact/v1",
      kind: "CanonicalIr",
      hashAlgorithm: "sha256",
      declarationsHash: sha256(canonicalJson(declarations.map(d => canonicalPayload(d.payload)))),
      declarationCount: declarations.length,
      modules: artifactModules(options.session, declarations, sources.map(s => s.sourceId)),
      declarationTypeSummaries: declarations.map(d => d.summary),
      declarationProvenance: declarations.map((d, declarationIndex) => ({ declarationIndex, sourceId: d.sourceId, formIndex: d.formIndex, ...(d.span ? { span: d.span } : {}) })),
      derivedArtifacts: [{ kind: "DerivedManifest", target: "manifest", sourceKind: "CanonicalIr", sourceIrVersion: "language-ts-artifact/v1", declarationCount: declarations.length, declarations: declarations.map(d => d.summary) }],
      typeSummary: declarationTypeSummary(declarations),
      engine: {
        name: options.engineName,
        version: options.engineVersion,
      },
      session: {
        id: options.session.id,
        preludeFingerprint: info.preludeFingerprint,
      },
      preludes: artifactSourceSummaries(options.session, "prelude"),
      sources,
      declarations,
      diagnostics: [],
    },
  };
}

export function packageArtifactJson(options: PackageArtifactOptions): string {
  const result = packageArtifact(options);
  return JSON.stringify(result.ok ? result.artifact : { diagnostics: result.diagnostics });
}

export function validatePackageableDeclarations(
  session: LanguageSession,
  declarations: readonly PackageableDeclaration[],
  registry: ArtifactValidatorRegistry = makeArtifactValidatorRegistry(),
): readonly Diagnostic[] {
  const diagnostics = declarations.flatMap((declaration, index) => validatePackageableDeclaration(session, declaration, index));
  if (diagnostics.some(d => d.code === "artifact/payload-not-json")) return diagnostics;
  return [...registry.validate(declarations), ...diagnostics];
}

function validatePackageableDeclaration(
  session: LanguageSession,
  declaration: PackageableDeclaration,
  index: number,
): readonly Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  if (!declaration.summary.kind) {
    diagnostics.push(declarationDiagnostic("artifact/summary-kind-missing", index, declaration));
  }
  if (!declaration.summary.resultType) {
    diagnostics.push(declarationDiagnostic("artifact/result-type-missing", index, declaration));
  }
  if (!declaration.sourceId) {
    diagnostics.push(declarationDiagnostic("artifact/source-id-missing", index, declaration));
  } else if (!session.source(declaration.sourceId)) {
    diagnostics.push(declarationDiagnostic("artifact/source-not-loaded", index, declaration));
  }
  if (!Number.isInteger(declaration.formIndex) || declaration.formIndex < 0) {
    diagnostics.push(declarationDiagnostic("artifact/form-index-invalid", index, declaration));
  }
  if (!isJsonValue(declaration.payload)) {
    diagnostics.push(declarationDiagnostic("artifact/payload-not-json", index, declaration));
  } else {
    diagnostics.push(...validatePayloadSummary(declaration, index));
    if (declaration.payloadConstraints) {
      const payload = jsonRecord(declaration.payload);
      if (payload) {
        for (const field of declaration.payloadConstraints.requiredFields) if (!(field in payload)) diagnostics.push(declarationDiagnostic("artifact/summary-mismatch", index, declaration, { field, reason: "required field" }));
        for (const c of declaration.payloadConstraints.fieldConstraints) if (c.field in payload && (c.kind && jsonKind(payload[c.field]!) !== c.kind || c.literal !== undefined && payload[c.field] !== c.literal)) diagnostics.push(declarationDiagnostic("artifact/summary-mismatch", index, declaration, { field: c.field, expected: c.literal ?? c.kind, got: payload[c.field] }));
      }
    }
  }

  return diagnostics;
}

function validatePayloadSummary(
  declaration: PackageableDeclaration,
  index: number,
): readonly Diagnostic[] {
  const payload = jsonRecord(declaration.payload);
  if (!payload) {
    return [declarationDiagnostic("artifact/payload-not-object", index, declaration)];
  }

  const diagnostics: Diagnostic[] = [];
  const explicit = jsonRecord(payload["$summary"]);
  if ((declaration.summaryRequired || payload["$summary"] !== undefined) && (!explicit || typeof explicit["kind"] !== "string" || typeof explicit["resultType"] !== "string" || explicit["name"] !== undefined && explicit["name"] !== null && typeof explicit["name"] !== "string")) diagnostics.push(declarationDiagnostic("artifact/missing-type-summary", index, declaration));
  if (explicit) for (const field of ["kind", "name", "resultType"] as const) {
    const value = explicit[field] ?? undefined;
    if (value !== declaration.summary[field]) diagnostics.push(declarationDiagnostic("artifact/summary-mismatch", index, declaration, { field, expected: declaration.summary[field], got: value }));
  }
  for (const field of ["kind", "name", "resultType"] as const) {
    const expected = declaration.summaryExpectation?.[field];
    if (expected !== undefined && declaration.summary[field] !== expected) diagnostics.push(declarationDiagnostic("artifact/summary-mismatch", index, declaration, { field, expected, got: declaration.summary[field] }));
  }
  const kind = payload["kind"];
  if (typeof kind !== "string") {
    diagnostics.push(declarationDiagnostic("artifact/payload-kind-missing", index, declaration));
  } else if (kind !== declaration.summary.kind) {
    diagnostics.push(
      declarationDiagnostic("artifact/summary-mismatch", index, declaration, {
        expected: declaration.summary.kind,
        got: kind,
      }),
    );
  }

  const name = payload["name"];
  if (declaration.summary.name !== undefined) {
    if (typeof name === "string" && name !== declaration.summary.name) {
      diagnostics.push(
        declarationDiagnostic("artifact/summary-mismatch", index, declaration, {
          expected: declaration.summary.name,
          got: name,
        }),
      );
    }
  }

  return diagnostics;
}

function declarationDiagnostic(
  code: string,
  index: number,
  declaration: PackageableDeclaration,
  details?: Record<string, unknown>,
): Diagnostic {
  return {
    code,
    severity: "error",
    phase: "emit",
    message: `Declaration ${index} cannot be packaged: ${code.replace("artifact/", "")}`,
    ...(declaration.span ? { span: declaration.span } : {}),
    ...(details ? { details } : {}),
  };
}

function packageDeclaration(
  session: LanguageSession,
  declaration: PackageableDeclaration,
): PackagedDeclaration {
  const source = session.source(declaration.sourceId);
  return {
    ...declaration,
    declarationId: declaration.summary.name
      ? `${declaration.summary.kind}:${declaration.summary.name}`
      : `${declaration.summary.kind}:${declaration.sourceId}:${declaration.formIndex}`,
    sourceHash: source?.hash ?? "",
  };
}

function artifactSourceSummaries(
  session: LanguageSession,
  kind: "prelude" | "source",
): readonly ArtifactSourceSummary[] {
  return session.orderedSources(kind).map((source, index) => ({
    sourceId: source.id,
    hash: source.hash,
    order: index,
    textLength: source.text.length,
    ...(source.origin ? { origin: source.origin } : {}),
  }));
}

function isJsonValue(value: unknown, seen = new Set<object>()): value is JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (!value || typeof value !== "object" || seen.has(value)) return false;
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) return false;
  seen.add(value);
  const valid = Object.values(value).every(child => isJsonValue(child, seen));
  seen.delete(value);
  return valid;
}

function jsonRecord(value: JsonValue | undefined): Record<string, JsonValue> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, JsonValue>;
}

function jsonKind(
  value: JsonValue | undefined,
): "array" | "object" | "string" | "boolean" | "null" | "number" | "undefined" {
  if (Array.isArray(value)) return "array";
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "object") return "object";
  if (typeof value === "string") return "string";
  if (typeof value === "number") return "number";
  return "boolean";
}


const validatedDeclarationBrand: unique symbol = Symbol("ValidatedDeclaration");
export interface ValidatedDeclaration extends PackageableDeclaration {
  readonly [validatedDeclarationBrand]: true;
}
const validatedDeclarations = new WeakMap<object, { readonly session: LanguageSession; readonly sourceHash: string | undefined; readonly preludeFingerprint: string; readonly dependencies: ReadonlyMap<string, string | undefined> }>();
export type DeclarationValidationResult =
  | { readonly ok: true; readonly declarations: readonly ValidatedDeclaration[] }
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };

const MECHANICS_DECLARATION_KINDS = new Set([
  "SchemaDef",
  "ErrorDef",
  "ClassDef",
  "ServiceDef",
  "LayerDef",
  "EffectDef",
  "FunctionDef",
  "ConstDef",
]);
const MECHANICS_TOP_LEVEL_HEADS = new Set([
  "type",
  "class",
  "error",
  "service",
  "layer",
  ":",
  "define",
  "__schema",
  "__error",
  "__class",
  "__service",
  "__layer",
  "__operation",
]);
const ONTOLOGY_TOP_LEVEL_HEADS = new Set(["entity", "relation"]);
const MODULE_DIRECTIVE_HEADS = new Set(["import", "export", "export-from"]);

function sexprHead(expr: SExpr): string | undefined {
  return expr._tag === "List" && expr.items[0]?._tag === "Sym" ? expr.items[0].name : undefined;
}

function sexprDeclaredName(expr: SExpr): string | undefined {
  if (expr._tag !== "List") return undefined;
  const second = expr.items[1];
  if (second?._tag === "Sym") return second.name;
  if (second?._tag === "List" && second.items[0]?._tag === "Sym") return second.items[0].name;
  return undefined;
}

function relativeModuleId(specifier: string, fromId: string): string {
  if (!specifier.startsWith(".")) return specifier;
  const parts = fromId.split("/").slice(0, -1);
  for (const part of specifier.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function tagExprSourceId(expr: SExpr, sourceId: string): SExpr {
  const loc = expr.loc.sourceId ? expr.loc : { ...expr.loc, sourceId };
  switch (expr._tag) {
    case "List":
      return { ...expr, loc, items: expr.items.map(item => tagExprSourceId(item, sourceId)) };
    case "Vector":
      return { ...expr, loc, items: expr.items.map(item => tagExprSourceId(item, sourceId)) };
    case "Set":
      return { ...expr, loc, items: expr.items.map(item => tagExprSourceId(item, sourceId)) };
    case "Map":
      return { ...expr, loc, pairs: expr.pairs.map(([k, v]) => [tagExprSourceId(k, sourceId), tagExprSourceId(v, sourceId)] as const) };
    default:
      return { ...expr, loc };
  }
}

function checkSessionMechanics(
  session: LanguageSession,
  declarations: readonly PackageableDeclaration[],
  dependencies: readonly PackageableDeclaration[],
  context: readonly PackageableDeclaration[],
): { readonly ok: boolean; readonly diagnostics: readonly Diagnostic[] } {
  const mechanicsDecls = context.filter(d => MECHANICS_DECLARATION_KINDS.has(d.summary.kind));
  if (mechanicsDecls.length === 0) {
    const checked = checkMechanicsProgram(context);
    return { ok: checked.ok, diagnostics: checked.diagnostics };
  }
  const orderedIds: string[] = [];
  for (const d of [...dependencies, ...declarations]) {
    if (MECHANICS_DECLARATION_KINDS.has(d.summary.kind) && !orderedIds.includes(d.sourceId)) {
      orderedIds.push(d.sourceId);
    }
  }
  const parsedSources: { readonly sourceId: string; readonly text: string; readonly exprs: readonly SExpr[] }[] = [];
  for (const sourceId of orderedIds) {
    const text = session.sourceText(sourceId);
    if (!text || !text.trim()) continue;
    const parsed = parse(text);
    if (parsed.errors.length > 0) continue;
    parsedSources.push({
      sourceId,
      text,
      exprs: toSExprMany(parsed.redTree).map(e => tagExprSourceId(e, sourceId)),
    });
  }
  if (parsedSources.length === 0) {
    const checked = checkMechanicsProgram(context);
    return { ok: checked.ok, diagnostics: checked.diagnostics };
  }
  const hasDirectives = parsedSources.some(s => s.exprs.some(e => MODULE_DIRECTIVE_HEADS.has(sexprHead(e) ?? "")));
  if (hasDirectives) {
    const rawSessionSources = [...session.orderedSources("source")].map(s => {
      const parsed = parse(s.text);
      return { id: s.id, text: s.text, exprs: parsed.errors.length === 0 ? toSExprMany(parsed.redTree) : undefined };
    });
    const domainNames = new Map<string, Set<string>>();
    for (const s of rawSessionSources) {
      const names = new Set<string>();
      for (const e of s.exprs ?? []) {
        const h = sexprHead(e);
        if (h && !MECHANICS_TOP_LEVEL_HEADS.has(h) && !MODULE_DIRECTIVE_HEADS.has(h)) {
          const n = sexprDeclaredName(e);
          if (n) names.add(n);
        }
      }
      domainNames.set(s.id, names);
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const s of rawSessionSources) {
        const local = domainNames.get(s.id)!;
        for (const e of s.exprs ?? []) {
          if (e._tag !== "List" || !["import", "export-from"].includes(sexprHead(e) ?? "")) continue;
          if (e.items[1]?._tag !== "Str" || e.items[2]?._tag !== "Vector") continue;
          const target = domainNames.get(relativeModuleId(e.items[1].value, s.id));
          if (!target) continue;
          for (const n of e.items[2].items) {
            if (n._tag === "Sym" && target.has(n.name) && !local.has(n.name)) {
              local.add(n.name);
              changed = true;
            }
          }
        }
      }
    }
    const allSessionSources = rawSessionSources.map(s => {
      if (!s.exprs) return { id: s.id, source: s.text };
      const chars = s.text.split("");
      const blank = (start: number, end: number) => {
        for (let i = start; i < end; i++) if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
      };
      for (const e of s.exprs) {
        const h = sexprHead(e);
        if (!h || (!MECHANICS_TOP_LEVEL_HEADS.has(h) && !MODULE_DIRECTIVE_HEADS.has(h))) {
          blank(e.loc.start, e.loc.end);
          continue;
        }
        if (e._tag !== "List") continue;
        const omitted = h === "export"
          ? domainNames.get(s.id)
          : ["import", "export-from"].includes(h) && e.items[1]?._tag === "Str"
            ? domainNames.get(relativeModuleId(e.items[1].value, s.id))
            : undefined;
        if (!omitted?.size) continue;
        const names = h === "export" ? e.items.slice(1) : e.items[2]?._tag === "Vector" ? e.items[2].items : [];
        if (h === "export" && names.every(n => n._tag === "Sym" && omitted.has(n.name))) {
          blank(e.loc.start, e.loc.end);
          continue;
        }
        for (const n of names) if (n._tag === "Sym" && omitted.has(n.name)) blank(n.loc.start, n.loc.end);
      }
      return { id: s.id, source: chars.join("") };
    });
    const resolver = sourceModuleResolver(allSessionSources);
    const entryIds = [...new Set(declarations.filter(d => MECHANICS_DECLARATION_KINDS.has(d.summary.kind)).map(d => d.sourceId))];
    for (const entryId of entryIds) {
      const entry = allSessionSources.find(s => s.id === entryId);
      if (!entry) continue;
      const graph = resolveModuleGraph(entry, resolver, {
        bindings: new Set(session.configurationEnv.bindingNames()),
        projects: session.projects,
        ...(session.packages ? { packages: session.packages } : {}),
      });
      const graphCheck = checkModuleGraph(graph);
      if (!graphCheck.ok) return { ok: false, diagnostics: graphCheck.diagnostics };
    }
    const checked = checkMechanicsProgram(context);
    return { ok: checked.ok, diagnostics: checked.diagnostics };
  }
  const nonMechanicsSpans = new Set(
    context
      .filter(d => !MECHANICS_DECLARATION_KINDS.has(d.summary.kind) && d.span)
      .map(d => `${d.sourceId}:${d.span!.startOffset}`),
  );
  const mechanicsExprs = parsedSources.flatMap(s =>
    s.exprs.filter(e => {
      const h = sexprHead(e) ?? "";
      if (MECHANICS_TOP_LEVEL_HEADS.has(h)) return true;
      if (ONTOLOGY_TOP_LEVEL_HEADS.has(h) && !nonMechanicsSpans.has(`${s.sourceId}:${e.loc.start}`)) return true;
      return false;
    }),
  );
  const rawDefinedNames = new Set(
    mechanicsExprs.flatMap(e => {
      const n = sexprDeclaredName(e);
      return n ? [n] : [];
    }),
  );
  // Declarations synthesized by a domain prelude (e.g. email/elm lowering) are
  // not defined by raw mechanics forms in the source; their prelude compiler
  // already checked the lowered forms.
  const hasLoweredOnlyDecl =
    nonMechanicsSpans.size > 0 &&
    mechanicsDecls.some(d => d.summary.name !== undefined && !rawDefinedNames.has(d.summary.name));
  if (hasLoweredOnlyDecl) {
    const checked = checkMechanicsProgram(context);
    return { ok: checked.ok, diagnostics: checked.diagnostics };
  }
  const primary = parsedSources.at(-1)!;
  const hm: HmCheckedEffectProgram | undefined =
    mechanicsExprs.length > 0
      ? checkEffectForms(mechanicsExprs, primary.text, { sourceId: primary.sourceId })
      : undefined;
  const checked = checkMechanicsProgram(context, hm, primary.sourceId);
  return { ok: checked.ok, diagnostics: checked.diagnostics };
}

/** The only constructor: validate the whole batch, snapshot, then freeze it. */
export function validateDeclarations(session: LanguageSession, declarations: readonly PackageableDeclaration[], registry?: ArtifactValidatorRegistry, dependencies: readonly PackageableDeclaration[] = []): DeclarationValidationResult {
  const context = [...declarations, ...dependencies.filter(d => !declarations.includes(d))];
  const diagnostics = validatePackageableDeclarations(session, context, registry);
  if (diagnostics.some(d => d.severity === "error")) return { ok: false, diagnostics };
  const checked = checkSessionMechanics(session, declarations, dependencies, context);
  if (!checked.ok) return {ok: false, diagnostics: checked.diagnostics};
  const dependencyHashes = new Map(context.map(d => [d.sourceId, session.source(d.sourceId)?.hash]));
  const validated = declarations.map(declaration => {
    const snapshot = structuredClone(declaration) as PackageableDeclaration;
    const value: ValidatedDeclaration = { ...snapshot, [validatedDeclarationBrand]: true };
    deepFreeze(value);
    validatedDeclarations.set(value, { session, sourceHash: session.source(value.sourceId)?.hash, preludeFingerprint: session.preludeFingerprint(), dependencies: dependencyHashes });
    return value;
  });
  return { ok: true, declarations: Object.freeze(validated) };
}
function deepFreeze(value: unknown): void {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
}
export function canonicalPayload(payload: JsonValue): JsonValue {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  return Object.fromEntries(Object.entries(payload).filter(([key]) => key !== "$summary"));
}
export function declarationTypeSummary(declarations: readonly PackageableDeclaration[]): ArtifactPackage["typeSummary"] {
  const counts = new Map<string, number>();
  for (const d of declarations) counts.set(d.summary.resultType, (counts.get(d.summary.resultType) ?? 0) + 1);
  return { declarationCount: declarations.length, resultTypes: Object.fromEntries([...counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) };
}
