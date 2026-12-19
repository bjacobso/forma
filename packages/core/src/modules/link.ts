import { moduleImportPath, type EffectModuleOutputOptions } from "./output-path.js";
import { hasEffectLibraries, linkEffectLibraryModules, ordinaryEffectGraph } from "../effect-system/modules.js";
import { diagnosticLocator } from "../diagnostic/locations.js";
import type { PackageableDeclaration } from "../artifact/artifact.js";
import { checkModuleGraph } from "./check.js";
import { collectSymbols } from "./compile-time.js";
import { inferredModuleSignatures } from "./signatures.js";
import type { Diagnostic } from "../diagnostic/diagnostic.js";
import { moduleProjector } from "../mechanics/artifact.js";
import { normalizeEffectProgram } from "../surface/effect.js";
import { projectCheckedMechanics, projectDetachedMechanics } from "../mechanics/checked.js";
import { checkEffectForms } from "../type/effect-check.js";
import type { SExpr } from "../reader/types.js";
import { generateMechanicsEffectTypeScriptModule } from "../mechanics/effect-typescript.js";
import { camelIdentifier, typeName } from "../mechanics/naming.js";
import { isRecord } from "../mechanics/types.js";
import {
  type ModuleGraph,
  type ModuleBinding,
  type ModuleInterface,
  type ModuleSource,
  resolveModuleGraph,
  sourceModuleResolver,
} from "./graph.js";

export interface LinkedEffectModule {
  readonly moduleId: string;
  readonly fileName: string;
  readonly code: string;
}
export interface LinkedEffectProgram {
  readonly ok: boolean;
  readonly entry: string;
  readonly interfaces: readonly ModuleInterface[];
  readonly declarations: readonly PackageableDeclaration[];
  readonly modules: readonly LinkedEffectModule[];
  readonly diagnostics: readonly Diagnostic[];
}
/** @experimental Flat injective filenames for virtual IDs and legacy mechanics linking. */
export function moduleOutputName(id: string): string {
  return `module_${[...new TextEncoder().encode(id)].map((b) => b.toString(16).padStart(2, "0")).join("")}.ts`;
}
export function generatedBindingName(binding: ModuleBinding): string {
  return ["type", "class", "error", "service", "layer", "declaration"].includes(binding.kind)
    ? typeName(binding.symbol)
    : camelIdentifier(binding.symbol);
}
function tagSourceId(expr: SExpr, sourceId: string): SExpr {
  const loc = expr.loc.sourceId ? expr.loc : { ...expr.loc, sourceId };
  switch (expr._tag) {
    case "List":
      return { ...expr, loc, items: expr.items.map((item) => tagSourceId(item, sourceId)) };
    case "Vector":
      return { ...expr, loc, items: expr.items.map((item) => tagSourceId(item, sourceId)) };
    case "Set":
      return { ...expr, loc, items: expr.items.map((item) => tagSourceId(item, sourceId)) };
    case "Map":
      return { ...expr, loc, pairs: expr.pairs.map(([k, v]) => [tagSourceId(k, sourceId), tagSourceId(v, sourceId)] as const) };
    default:
      return { ...expr, loc };
  }
}

/** Project with graph-wide resolved metadata, preserving each expression's author file. */
function moduleMechanicsDeclarationsUnlocated(graph: ModuleGraph, checked?: ReturnType<typeof checkModuleGraph>): {
  declarations: readonly PackageableDeclaration[];
  diagnostics: readonly Diagnostic[];
  expressions?: readonly SExpr[];
} {
  if (hasEffectLibraries(graph)) {
    const linked = linkEffectModules(graph);
    return { declarations: linked.declarations, diagnostics: linked.diagnostics };
  }
  const check = checked ?? checkModuleGraph(graph);
  if (!check.ok) return { declarations: [], diagnostics: check.diagnostics };
  let enriched;
  try {
    enriched = graph.modules.map((m) => {
      const expanded = m.compileTime?.expand(m.expressions) ?? m.expressions;
      return {
        ...m,
        expressions: inferredModuleSignatures(
          { ...m, expressions: expanded },
          check.environments.get(m.id)!,
        ),
      };
    });
  } catch (error) {
    // An inferred type the declarations cannot represent is the author's to fix.
    const loc = (error as { loc?: { sourceId?: string; start: number; end: number; line: number; col: number } }).loc;
    if (!loc) throw error;
    return {
      declarations: [],
      diagnostics: [{
        code: "module/unrepresentable-signature",
        severity: "error",
        phase: "elaborate",
        message: error instanceof Error ? error.message : String(error),
        span: { sourceId: loc.sourceId ?? graph.entry, startOffset: loc.start, endOffset: loc.end, startLine: loc.line, startColumn: loc.col },
      }],
    };
  }
  const expressions = enriched.flatMap((m) => m.expressions);
  const normalized = normalizeEffectProgram(expressions, true, true);
  const project = moduleProjector(normalized);
  const declarations: PackageableDeclaration[] = [],
    diagnostics: Diagnostic[] = [];
  for (const module of enriched) {
    const locations = new Set(module.expressions.map((e) => e.loc));
    const owned = normalized.filter((e) => locations.has(e.loc));
    const result = project(owned, module.id);
    if (result.ok) declarations.push(...result.declarations);
    else
      diagnostics.push(
        ...result.diagnostics.map((d) => ({
          ...d,
          severity: "error" as const,
          phase: "elaborate" as const,
        })),
      );
  }
  const taggedExpressions = enriched.flatMap((m) => m.expressions.map((e) => tagSourceId(e, m.id)));
  return { declarations, diagnostics, expressions: taggedExpressions };
}
/** Native hosts pass their independently projected declarations through the same linker. */
function linkEffectModulesUnlocated(
  graph: ModuleGraph,
  declarations?: readonly PackageableDeclaration[],
  options: EffectModuleOutputOptions = {},
  reuse?: (id: string, local: readonly PackageableDeclaration[], helpers: ReadonlySet<string>) => LinkedEffectModule | undefined,
): LinkedEffectProgram {
  const outputPath = options.outputPath ?? moduleOutputName;
  if (hasEffectLibraries(graph)) {
    const checked = checkModuleGraph(ordinaryEffectGraph(graph), { effectMode: true });
    if (!checked.ok) return { ok: false, entry: outputPath(graph.entry), interfaces: checked.interfaces, declarations: [], modules: [], diagnostics: checked.diagnostics };
    return linkEffectLibraryModules(graph, checked.environments, options);
  }
  const graphCheck = checkModuleGraph(graph, { effectMode: true });
  const projected = declarations
    ? { declarations, diagnostics: [] as readonly Diagnostic[], expressions: undefined as readonly SExpr[] | undefined }
    : moduleMechanicsDeclarationsUnlocated(graph, graphCheck);
  const declarationDiagnostics: Diagnostic[] = [];
  for (const module of graph.modules) {
    for (const expression of module.expressions) {
      const head =
        expression._tag === "List" && expression.items[0]?._tag === "Sym"
          ? expression.items[0].name
          : "";
      if (
        [
          "define",
          ":",
          "type",
          "class",
          "error",
          "service",
          "layer",
          "macro",
          "form",
          "typeclass",
          "instance",
        ].includes(head)
      )
        continue;
      declarationDiagnostics.push({
        code: "module/target-expression",
        severity: "error",
        phase: "emit",
        message:
          "Linked Effect TypeScript requires declarations. Define and export the entry Effect value, then run it explicitly.",
        span: {
          sourceId: module.id,
          startOffset: expression.loc.start,
          endOffset: expression.loc.end,
        },
      });
    }
    const emitted = new Set(
      projected.declarations
        .filter((d) => d.sourceId === module.id)
        .map((d) => d.summary.name),
    );
    for (const binding of module.bindings.values()) {
      if (binding.kind === "macro" || emitted.has(binding.symbol)) continue;
      const expression = module.expressions.find(
        (e) =>
          e._tag === "List" &&
          (e.items[1]?._tag === "Sym"
            ? e.items[1].name
            : e.items[1]?._tag === "List" && e.items[1].items[0]?._tag === "Sym"
              ? e.items[1].items[0].name
              : undefined) === binding.symbol,
      );
      declarationDiagnostics.push({
        code: "module/target-declaration",
        severity: "error",
        phase: "emit",
        message: `${binding.name} is outside the linked Effect TypeScript declaration subset.`,
        ...(expression
          ? {
              span: {
                sourceId: module.id,
                startOffset: expression.loc.start,
                endOffset: expression.loc.end,
              },
            }
          : {}),
      });
    }
  }
  const checked = projected.expressions?.length
    ? projectCheckedMechanics(
        projected.declarations,
        checkEffectForms(projected.expressions, "", { sourceId: graph.entry }),
        graph.entry,
      )
    : projectDetachedMechanics(projected.declarations, graph.entry);
  const diagnostics: Diagnostic[] = [
    ...projected.diagnostics,
    ...declarationDiagnostics,
    ...checked.diagnostics.map((d) => ({ ...d, phase: "typecheck" as const })),
  ];
  const interfaces = graphCheck.interfaces,
    modules: LinkedEffectModule[] = [];
  if (!diagnostics.some((d) => d.severity === "error")) {
    const owners = new Map(
      projected.declarations
        .filter((d) => d.summary.name)
        .map((d) => [d.summary.name!, d.sourceId]),
    );
    // Macro expansion may reference private definition-site helpers. Index
    // actual symbols once instead of searching serialized trees per owner.
    const crossModule = new Set<string>();
    for (const consumer of graph.modules)
      for (const expression of consumer.expressions)
        for (const symbol of collectSymbols(expression)) {
          const owner = owners.get(symbol);
          if (owner && owner !== consumer.id) crossModule.add(symbol);
        }
    for (const module of graph.modules) {
      const local = projected.declarations.filter(
        (d) => d.sourceId === module.id,
      );
      const cached = reuse?.(module.id, local, crossModule);
      if (cached) {
        modules.push(cached);
        continue;
      }
      const external = new Map<string, string>();
      const visit = (v: unknown): void => {
        if (typeof v === "string") {
          const symbol = owners.has(v) ? v : v.split(".")[0]!;
          const owner = owners.get(symbol);
          if (owner && owner !== module.id) external.set(symbol, owner);
        } else if (Array.isArray(v)) v.forEach(visit);
        else if (v && typeof v === "object") Object.values(v).forEach(visit);
      };
      local.forEach((d) => visit(d.payload));
      // Public signatures may refer to transitive types even without a local runtime use.
      for (const b of module.interface.exports)
        if (b.kind !== "macro" && b.identity.moduleId !== module.id)
          external.set(b.symbol, b.identity.moduleId);
      const imports: string[] = [];
      const byOwner = new Map<string, string[]>();
      for (const [symbol, owner] of external) {
        const payload = projected.declarations.find(
          (d) => d.summary.name === symbol,
        )?.payload;
        const kind = isRecord(payload) ? payload["kind"] : undefined;
        const name = [
          "SchemaDef",
          "ClassDef",
          "ErrorDef",
          "ServiceDef",
          "LayerDef",
        ].includes(String(kind))
          ? typeName(symbol)
          : camelIdentifier(symbol);
        const schema = isRecord(payload) ? payload["schema"] : undefined;
        const helpers =
          isRecord(schema) && schema["kind"] === "TaggedUnion"
            ? [`${typeName(symbol)}Constructors`]
            : [];
        byOwner.set(owner, [...(byOwner.get(owner) ?? []), name, ...helpers]);
      }
      // Every authored dependency initializes, even when none of its exports
      // occur in this module's generated declarations. Keep source import order.
      for (const owner of new Set([
        ...module.dependencies,
        ...byOwner.keys(),
      ])) {
        const names = byOwner.get(owner);
        const path = JSON.stringify(
          moduleImportPath(outputPath(module.id), outputPath(owner)).replace(/\.ts$/, ".js"),
        );
        imports.push(
          names?.length
            ? `import { ${[...new Set(names)].sort().join(", ")} } from ${path};`
            : `import ${path};`,
        );
      }
      const exported = new Set(
        module.interface.exports
          .filter((b) => b.identity.moduleId === module.id)
          .map((b) => b.symbol),
      );
      // Macro expansion can refer to private definition-site helpers by compiler
      // identity. Export them only in generated code so other generated modules
      // can link the reference; the language interface remains private.
      for (const binding of module.bindings.values())
        if (crossModule.has(binding.symbol)) exported.add(binding.symbol);
      const inferred = new Map<string, Set<string>>();
      const generated = generateMechanicsEffectTypeScriptModule(local, {
        check: checked.check,
        externalNames: new Set(external.keys()),
        exports: exported,
        onTypeReference(symbol) {
          const owner = owners.get(symbol);
          if (!owner || owner === module.id || external.has(symbol)) return;
          const names = inferred.get(owner) ?? new Set<string>();
          names.add(typeName(symbol));
          inferred.set(owner, names);
        },
      });
      for (const [owner, names] of inferred) {
        const path = moduleImportPath(outputPath(module.id), outputPath(owner)).replace(/\.ts$/, ".js");
        imports.push(`import type { ${[...names].sort().join(", ")} } from ${JSON.stringify(path)};`);
      }
      const reexports = module.interface.exports
        .filter((b) => b.kind !== "macro" && b.identity.moduleId !== module.id)
        .map(
          (b) =>
            `export { ${[generatedBindingName(b), ...(b.constructors.length ? [`${typeName(b.symbol)}Constructors`] : [])].join(", ")} } from ${JSON.stringify(moduleImportPath(outputPath(module.id), outputPath(b.identity.moduleId)).replace(/\.ts$/, ".js"))};`,
        );
      modules.push({
        moduleId: module.id,
        fileName: outputPath(module.id),
        code: [...imports, ...reexports, generated.code].join("\n"),
      });
    }
  }
  return {
    ok: !diagnostics.some((d) => d.severity === "error"),
    entry: outputPath(graph.entry),
    interfaces,
    declarations: projected.declarations,
    modules,
    diagnostics,
  };
}

export function moduleMechanicsDeclarations(graph: ModuleGraph): ReturnType<typeof moduleMechanicsDeclarationsUnlocated> {
  const result = moduleMechanicsDeclarationsUnlocated(graph);
  return { ...result, diagnostics: result.diagnostics.map(diagnosticLocator(id => graph.modules.find(module => module.id === id)?.source)) };
}

/** @experimental Link a checked Forma module graph to native Effect TypeScript modules. */
export function linkEffectModules(
  graph: ModuleGraph, declarations?: readonly PackageableDeclaration[], options?: EffectModuleOutputOptions,
): LinkedEffectProgram {
  return locateLink(graph, linkEffectModulesUnlocated(graph, declarations, options));
}

function locateLink(graph: ModuleGraph, result: LinkedEffectProgram): LinkedEffectProgram {
  return { ...result, diagnostics: result.diagnostics.map(diagnosticLocator(id => graph.modules.find(module => module.id === id)?.source)) };
}

export interface EffectModuleBuild {
  readonly ok: boolean;
  readonly modules: readonly LinkedEffectModule[];
  readonly diagnostics: readonly Diagnostic[];
  /** Module IDs emitted, reused, or removed relative to the last successful build. */
  readonly emitted: readonly string[];
  readonly reused: readonly string[];
  readonly removed: readonly string[];
}

/**
 * @experimental In-memory builds with the bundled resolver and default output paths.
 * Keep one compiler per project. Unchanged requests skip the compiler. Edits run
 * full resolution and checking before reusing any emitted files.
 */
export function createEffectModuleCompiler(): {
  build(entry: ModuleSource, sources: readonly ModuleSource[]): EffectModuleBuild;
} {
  let previous: {
    request: string;
    keys: Map<string, string>;
    files: Map<string, LinkedEffectModule>;
  } | undefined;
  return {
    build(entry, sources) {
      const request = JSON.stringify([entry, ...sources].map(s => [s.id, s.source, s.projectId]));
      if (previous?.request === request) {
        return {
          ok: true, diagnostics: [], modules: [...previous.files.values()],
          emitted: [], reused: [...previous.files.keys()], removed: [],
        };
      }
      const graph = resolveModuleGraph(entry, sourceModuleResolver(sources));
      const keys = new Map<string, string>();
      const reused = new Set<string>();
      const byId = new Map(graph.modules.map(m => [m.id, m]));
      const result = locateLink(graph, linkEffectModulesUnlocated(graph, undefined, {}, (id, local, helpers) => {
        const module = byId.get(id)!;
        // A macro consumer can change which private helpers its owner must
        // export, even when that owner's own source stayed the same.
        const exports = [...module.bindings.values()].map(b => b.symbol).filter(s => helpers.has(s));
        const key = JSON.stringify([module.source, module.dependencies, local, exports]);
        keys.set(id, key);
        if (previous?.keys.get(id) !== key || !module.dependencies.every(dep => reused.has(dep))) return;
        const file = previous.files.get(id);
        if (file) reused.add(id);
        return file;
      }));
      if (!result.ok) return { ok: false, modules: [], diagnostics: result.diagnostics, emitted: [], reused: [], removed: [] };
      const files = new Map(result.modules.map(m => [m.moduleId, Object.freeze(m)]));
      const removed = [...previous?.files.keys() ?? []].filter(id => !files.has(id));
      // Replay only diagnostic-free requests. Warnings must remain visible.
      previous = { request: result.diagnostics.length ? "" : request, keys, files };
      return {
        ok: true, modules: result.modules, diagnostics: result.diagnostics,
        emitted: [...files.keys()].filter(id => !reused.has(id)), reused: [...reused], removed,
      };
    },
  };
}
