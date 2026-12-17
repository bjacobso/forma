import { activeFileResolution } from "../source/files.js";
import { diagnosticLocator } from "../diagnostic/locations.js";
import { resolveModuleGraph, sourceModuleResolver, relativeModuleId } from "../modules/graph.js";
import { moduleMechanicsDeclarations } from "../modules/link.js";
import { LanguageSession } from "../session/session.js";
import type { Diagnostic } from "../diagnostic/diagnostic.js";
import { diagnosticFromUnknown } from "../diagnostic/diagnostic.js";
import { bootstrapFromSources, preludeUnits } from "../descriptor/bootstrap.js";
import { elaborateUnits, prepareProgramSource, sourceLocator } from "../descriptor/elaborate.js";
import { mechanicsPackageableDeclarations } from "../mechanics/artifact.js";
import type { ArtifactValidatorRegistry } from "./validator-registry.js";
import { payloadContractsFromExpressions } from "./descriptor-contracts.js";
import { canonicalPayload, packageArtifact, validateDeclarations, type ArtifactPackage, type PackageableDeclaration } from "./artifact.js";

export interface EmitRequest {
  readonly session: LanguageSession;
  readonly source?: string;
  readonly sourceId?: string;
  readonly sourceIds?: readonly string[];
  readonly backend?: string;
  readonly engineName?: string;
  readonly engineVersion?: string;
  readonly validatorRegistry?: ArtifactValidatorRegistry;
}
export interface EmittedArtifact {
  readonly name: string;
  readonly mediaType: string;
  readonly content: ArtifactPackage;
}
export type EmitResult =
  | { readonly ok: true; readonly backend: "canonical-ir"; readonly artifactCount: number; readonly artifacts: readonly EmittedArtifact[]; readonly diagnostics: readonly Diagnostic[] }
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };

export function emitBackends() {
  return { defaultBackend: "canonical-ir", backends: [{ name: "canonical-ir", status: "implemented", artifactName: "ir.json", mediaType: "application/vnd.forma.ir+json", description: "Validated canonical JSON IR from session sources and descriptor preludes." }] } as const;
}

/** Explicit elaboration → validation → immutable packaging boundary. */
interface EmissionBatch { plan?: ReturnType<typeof prepareEmission> }

function prepareEmission(request: EmitRequest) {
  const preludes = request.session.orderedSources("prelude").map(s => s.text);
  const sources = request.session.orderedSources("source").map(s => prepareProgramSource({sourceId:s.id, source:s.text}));
  const bySource = new Map(sources.map(s => [s.sourceId, s]));
  const syntaxOf = (id: string) => bySource.get(id)?.syntax;
  const legacy = sources.map(({source, syntax}) => syntax.filter(e =>
    e._tag === "List" && e.items[0]?._tag === "Sym" && ["__form-descriptor", "__form-hook", "__payload-contract"].includes(e.items[0].name)
  ).map(e => source.slice(e.loc.start, e.loc.end)).join("\n"));
  const prelude = bootstrapFromSources("", "", {additionalSources: [...preludes, ...legacy]});
  // Module directives belong to the linker. Preserve masked text for digests and positions.
  const inputs = sources.map(unit => {
    const syntax = unit.syntax.filter(e => e._tag !== "List" || e.items[0]?._tag !== "Sym" ||
      !["use", "import", "export", "export-from"].includes(e.items[0].name));
    if (syntax.length === unit.syntax.length) return unit;
    const kept = new Set(syntax);
    const characters = unit.source.split("");
    for (const e of unit.syntax) if (!kept.has(e)) {
      for (let i = e.loc.start; i < e.loc.end; i++) if (characters[i] !== "\n" && characters[i] !== "\r") characters[i] = " ";
    }
    return {...unit, source: characters.join(""), syntax, expressions: syntax};
  });
  const projected = elaborateUnits(inputs, {
    prelude,
    // Explicit prelude contracts take priority over same-named legacy clauses.
    payloadContracts: payloadContractsFromExpressions(preludeUnits(prelude).slice(2, 2 + preludes.length).flatMap(u => u.expressions)),
    ...(request.validatorRegistry ? {validatorRegistry: request.validatorRegistry} : {}),
  });
  const domainNames = new Map(sources.map(s => [s.sourceId, new Set<string>()]));
  const offsets = new Map(sources.map(s => [s.sourceId, new Set<number>()]));
  for (const d of projected.declarations) {
    offsets.get(d.sourceId)!.add(d.span.startOffset);
    if (d.summary.name) domainNames.get(d.sourceId)!.add(d.summary.name);
  }
  const mechanics = new Map(sources.map(({sourceId, syntax}) => [sourceId, syntax.filter(e =>
    !offsets.get(sourceId)!.has(e.loc.start) && !(e._tag === "List" && e.items[0]?._tag === "Sym" &&
      ["define", ":"].includes(e.items[0].name) && e.items[1]?._tag === "Sym" && domainNames.get(sourceId)!.has(e.items[1].name))
  )]));
  // Domain re-exports remain domain-owned through barrels as well.
  let changed = true;
  while (changed) {
    changed = false;
    for (const input of sources) for (const e of input.syntax) {
      if (e._tag !== "List" || e.items[0]?._tag !== "Sym" || e.items[0].name !== "export-from" || e.items[1]?._tag !== "Str" || e.items[2]?._tag !== "Vector") continue;
      const target = domainNames.get(relativeModuleId(e.items[1].value, input.sourceId));
      const local = domainNames.get(input.sourceId)!;
      for (const n of e.items[2].items) if (n._tag === "Sym" && target?.has(n.name) && !local.has(n.name)) { local.add(n.name); changed = true; }
    }
  }
  // Descriptor projection owns these forms and their exports. Resolve only
  // mechanics/kernel syntax here, preserving every author offset. The domain
  // declarations and original module manifest are packaged independently.
  const moduleSources = sources.map(s => {
    const kept = new Set(mechanics.get(s.sourceId)!.map(e => e.loc.start));
    const characters = s.source.split("");
    const blank = (start: number, end: number) => {
      for (let i = start; i < end; i++) if (characters[i] !== "\n" && characters[i] !== "\r") characters[i] = " ";
    };
    for (const e of s.syntax) {
      const h = e._tag === "List" && e.items[0]?._tag === "Sym" ? e.items[0].name : undefined;
      if (!kept.has(e.loc.start) || h === "use") { blank(e.loc.start, e.loc.end); continue; }
      if (e._tag !== "List") continue;
      const target = e.items[1];
      const omitted = h === "export" ? domainNames.get(s.sourceId) :
        ["import", "export-from"].includes(h ?? "") && target?._tag === "Str" ? domainNames.get(relativeModuleId(target.value, s.sourceId)) : undefined;
      if (!omitted?.size) continue;
      const names = h === "export" ? e.items.slice(1) : e.items[2]?._tag === "Vector" ? e.items[2].items : [];
      if (h === "export" && names.every(n => n._tag === "Sym" && omitted.has(n.name))) {
        blank(e.loc.start, e.loc.end);
        continue;
      }
      for (const n of names) if (n._tag === "Sym" && omitted.has(n.name)) blank(n.loc.start, n.loc.end);
    }
    return {id: s.sourceId, source: characters.join("")};
  });

  const hasDirectives = (id: string) => syntaxOf(id)?.some(e => e._tag === "List" && e.items[0]?._tag === "Sym" && ["import", "export", "export-from"].includes(e.items[0].name)) ?? false;
  const moduleClosure = (id: string, found = new Set<string>()): Set<string> => {
    if (found.has(id)) return found;
    found.add(id);
    for (const e of syntaxOf(id) ?? []) if (e._tag === "List" && e.items[0]?._tag === "Sym" && ["import", "export-from"].includes(e.items[0].name) && e.items[1]?._tag === "Str") moduleClosure(relativeModuleId(e.items[1].value, id), found);
    return found;
  };
  const hasMechanics = (id: string) => mechanics.get(id)?.some(e => e._tag === "List" && e.items[0]?._tag === "Sym" &&
    ["type", "class", "error", "service", "layer", "__schema", "__error", "__class", "__service", "__layer", "__operation", ":"].includes(e.items[0].name)) ?? false;
  const plainSources = sources.filter(s => !hasDirectives(s.sourceId));
  const context = plainSources.flatMap(s => mechanics.get(s.sourceId)!);
  const results = new Map<string, ReturnType<typeof mechanicsPackageableDeclarations>>();
  function projectMechanics(id: string) {
    let result = results.get(id);
    if (!result) {
      result = mechanicsPackageableDeclarations(mechanics.get(id)!, id, false, context, {lowerOntology:false});
      results.set(id, result);
    }
    return result;
  }
  return { projected, syntaxOf, bySource, moduleSources, hasDirectives, moduleClosure, hasMechanics, plainSources, projectMechanics };
}

function emitUnlocated(request: EmitRequest, batch: EmissionBatch): EmitResult {
  if (request.source !== undefined) {
    const { source, ...options } = request;
    const session = new LanguageSession({ id: request.session.id, env: request.session.env, projects: request.session.projects });
    for (const kind of ["prelude", "source"] as const) for (const input of request.session.orderedSources(kind)) {
      session.rememberSource({ id: input.id, text: input.text, kind });
    }
    const sourceId = request.sourceId ?? "request";
    session.rememberSource({ id: sourceId, text: source });
    return emit({ ...options, session, sourceId });
  }
  const sourceIds = request.sourceId ? [request.sourceId] : request.sourceIds ?? request.session.orderedSources("source").map(s => s.id).sort();
  const error = (code: string, message: string): EmitResult => ({ ok: false, diagnostics: [{ code, message, severity: "error", phase: "emit" }] });
  if (request.backend !== undefined && request.backend !== "canonical-ir") return error("abi/unsupported-backend", `Unsupported emit backend ${JSON.stringify(request.backend)}.`);
  for (const id of sourceIds) if (!request.session.source(id)) return error("abi/unknown-source", `Unknown loaded source ${JSON.stringify(id)}.`);
  try {
    const { projected, syntaxOf, bySource, moduleSources, hasDirectives, moduleClosure, hasMechanics, plainSources, projectMechanics } =
      batch.plan ??= prepareEmission(request);
    const resolver = sourceModuleResolver(moduleSources);
    const selected = new Set(sourceIds);
    // Module forms and typed mechanics are handled by their own stages.
    const diagnostics = projected.diagnostics.filter(d => d.code !== "elaborate/unknown-form" &&
      (!d.span || selected.has(d.span.sourceId) || d.code.startsWith("artifact/descriptor-") || d.code === "artifact/unknown-validator"));
    if (diagnostics.some(d => d.severity === "error")) return { ok: false, diagnostics };
    const declarations: PackageableDeclaration[] = projected.declarations.filter(d => selected.has(d.sourceId)).map(d => ({
      ...d,
      formIndex: syntaxOf(d.sourceId)!.findIndex(e => e.loc.start === d.span.startOffset),
    }));
    const mechanicsContext: PackageableDeclaration[] = [];
    const seenModules = new Set<string>();
    for (const id of sourceIds) {
      const closure = moduleClosure(id);
      if (hasDirectives(id) && [...closure].some(hasMechanics)) {
        const graph = resolveModuleGraph(moduleSources.find(s => s.id === id)!, resolver, {
          bindings: new Set(request.session.configurationEnv.bindingNames()), projects: request.session.projects,
          ...(request.session.packages ? { packages: request.session.packages } : {}),
        });
        for (const module of graph.modules) {
          const bindings: Record<string,string> = Object.fromEntries([...module.bindings.values(), ...module.imports.values()].map(b => [b.name, b.symbol]));
          for (const e of syntaxOf(module.id) ?? []) {
            if (e._tag !== "List" || e.items[0]?._tag !== "Sym" || e.items[0].name !== "import" || e.items[1]?._tag !== "Str" || e.items[2]?._tag !== "Sym" || e.items[2].name !== ":as" || e.items[3]?._tag !== "Sym") continue;
            const target = graph.modules.find(m => m.id === relativeModuleId((e.items[1] as {value:string}).value, module.id));
            for (const b of target?.interface.exports ?? []) bindings[`${e.items[3].name}/${b.name}`] = b.symbol;
          }
          for (let i = 0; i < declarations.length; i++) {
            const d = declarations[i]!;
            if (d.sourceId === module.id && projected.declarations.some(p => p.sourceId === d.sourceId && p.span.startOffset === d.span?.startOffset)) declarations[i] = {...d, resolvedBindings:bindings};
          }
        }
        const projectedModules = moduleMechanicsDeclarations(graph);
        if (projectedModules.diagnostics.some(d => d.severity === "error")) return {ok: false, diagnostics: projectedModules.diagnostics};
        for (const d of projectedModules.declarations) {
          const key = `${d.sourceId}:${d.formIndex}:${d.summary.name}`;
          if (seenModules.has(key)) continue;
          seenModules.add(key);
          const originals = syntaxOf(d.sourceId) ?? [];
          const formIndex = originals.findIndex(e => e.loc.start === d.span?.startOffset);
          const binding = [...(graph.modules.find(m => m.id === d.sourceId)?.bindings.values() ?? [])].find(b => b.symbol === d.summary.name);
          const declaration = {...d, ...(binding ? {authoredName:binding.name} : {}), formIndex: formIndex < 0 ? d.formIndex : formIndex,
            ...(formIndex < 0 ? {} : {span:sourceLocator(request.session.sourceText(d.sourceId)!, d.sourceId)(originals[formIndex]!.loc)}),
          };
          mechanicsContext.push(declaration);
          if (selected.has(d.sourceId)) declarations.push(declaration);
        }
        continue;
      }
      const source = request.session.sourceText(id)!;
      const parsed = bySource.get(id);
      if (!parsed) return error("abi/unknown-source", `Unknown program source ${JSON.stringify(id)}.`);
      if (parsed.errors.length) return error("parse/syntax", parsed.errors[0]!.message);
      const result = projectMechanics(id);
      if (!result.ok) return { ok: false, diagnostics: result.diagnostics.map(d => ({ ...d, severity: "error", phase: "emit" })) };
      const originals = syntaxOf(id)!;
      const locate = sourceLocator(source, id);
      declarations.push(...result.declarations.map(d => {
        const formIndex = originals.findIndex(e => e.loc.start === d.span?.startOffset);
        return { ...d, formIndex, span: formIndex < 0 ? d.span : locate(originals[formIndex]!.loc) };
      }));
    }
    // Legacy non-module sources share a declaration scope. Project available
    // dependencies before selection, then retain only the transitive references
    // of the selected declarations; unrelated sources do not fail emitMany.
    const available: PackageableDeclaration[] = [];
    for (const input of plainSources.filter(s => !selected.has(s.sourceId))) {
      const result = projectMechanics(input.sourceId);
      if (result.ok) available.push(...result.declarations);
    }
    const byName = new Map<string, PackageableDeclaration[]>();
    for (const d of available) if (d.summary.name) byName.set(d.summary.name, [...(byName.get(d.summary.name) ?? []), d]);
    const needed = new Set<PackageableDeclaration>();
    const visitReferences = (value: unknown, top = false): void => {
      if (typeof value === "string") {
        for (const d of byName.get(value) ?? byName.get(value.split(".")[0]!) ?? []) if (!needed.has(d)) { needed.add(d); visitReferences(d.payload, true); }
      } else if (Array.isArray(value)) value.forEach(child => visitReferences(child));
      else if (value && typeof value === "object") {
        const node = value as Record<string, unknown>;
        // Literal data and provenance never introduce declaration references.
        if (node["kind"] === "Literal" || node["kind"] === "Primitive") return;
        for (const [key, child] of Object.entries(node)) if (!["span", "kind", "method", "field", "key", "binding"].includes(key) && !(top && key === "name")) visitReferences(child);
      }
    };
    declarations.filter(d => !hasDirectives(d.sourceId)).forEach(d => visitReferences(d.payload, true));
    mechanicsContext.push(...needed);
    declarations.sort((a,b) => sourceIds.indexOf(a.sourceId) - sourceIds.indexOf(b.sourceId) || a.formIndex - b.formIndex);
    const validated = validateDeclarations(request.session, declarations, request.validatorRegistry, mechanicsContext.filter(d => !declarations.includes(d)));
    if (!validated.ok) return validated;
    const packaged = packageArtifact({ session: request.session, declarations: validated.declarations, sourceIds, engineName: request.engineName ?? "forma-typescript", engineVersion: request.engineVersion ?? "0.3.0" });
    if (!packaged.ok) return packaged;
    return { ok: true, backend: "canonical-ir", artifactCount: 1, artifacts: [{ name: "ir.json", mediaType: "application/vnd.forma.ir+json", content: packaged.artifact }], diagnostics: [] };
  } catch (error) {
    return { ok: false, diagnostics: [error && typeof error === "object" && "diagnostic" in error ? (error as {diagnostic: Diagnostic}).diagnostic : diagnosticFromUnknown(error, "emit", request.sourceId ?? "session")] };
  }
}

export function emitMany(request: EmitRequest) {
  const ids = request.sourceId ? [request.sourceId] : request.sourceIds ?? request.session.orderedSources("source").map(s => s.id).sort();
  // Share only within a synchronous batch. Host callbacks may have observable effects.
  const batch: EmissionBatch | undefined = activeFileResolution() || request.session.fileResolver || request.validatorRegistry || request.source !== undefined
    ? undefined : {};
  const results = ids.map(sourceId => ({ sourceId, ...emitLocated({ ...request, sourceId }, batch) }));
  const emittedCount = results.filter(r => r.ok).length;
  const declarationCount = results.reduce((count, r) => count + (r.ok ? r.artifacts[0]!.content.declarationCount : 0), 0);
  return { ok: results.every(r => r.ok), backend: "canonical-ir" as const, sourceCount: results.length, emittedCount, succeededCount: emittedCount, declarationCount, results };
}

export function artifactSummary(request: EmitRequest) {
  const result = emit(request);
  if (!result.ok) return result;
  const content = result.artifacts[0]!.content;
  const counts = new Map<string, number>();
  for (const d of content.declarations) counts.set(d.summary.kind, (counts.get(d.summary.kind) ?? 0) + 1);
  return { ok: true as const, backend: "canonical-ir" as const, diagnosticCount: content.diagnostics.length, sourceCount: content.sources.length, declarationCount: content.declarationCount, kindCounts: Object.fromEntries([...counts].sort(([a],[b]) => a.localeCompare(b))), declarationsHash: content.declarationsHash, hashAlgorithm: content.hashAlgorithm, modules: content.modules, typeSummary: content.typeSummary, diagnostics: content.diagnostics };
}

/** Declaration/provenance projection compared with the stored canonical IR golden. */
export function canonicalIrProjection(artifact: ArtifactPackage) {
  return {
    declarationCount: artifact.declarationCount,
    declarations: artifact.declarations.map(d => canonicalPayload(d.payload)),
    declarationTypeSummaries: artifact.declarations.map(d => ({ kind: d.summary.kind, name: d.summary.name ?? null, resultType: d.summary.resultType })),
    declarationProvenance: artifact.declarations.map((d, declarationIndex) => ({ declarationIndex, sourceId: d.sourceId, formIndex: d.formIndex, span: d.span ? Object.fromEntries(Object.entries(d.span).filter(([k]) => k !== "sourceId")) : null })),
    modules: artifact.modules.map(({ sourceHash: _, ...m }) => m),
    typeSummary: artifact.typeSummary,
  };
}

export function emit(request: EmitRequest): EmitResult {
  return emitLocated(request);
}

function emitLocated(request: EmitRequest, batch: EmissionBatch = {}): EmitResult {
  const result = emitUnlocated(request, batch);
  return { ...result, diagnostics: result.diagnostics.map(diagnosticLocator(id =>
    id === (request.sourceId ?? "request") && request.source !== undefined ? request.source : request.session.sourceText(id))) };
}
