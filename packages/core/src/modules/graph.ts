import { copySourceTrace } from "../evaluator/source-trace.js";
import { diagnosticLocator } from "../diagnostic/locations.js";
import { parse } from "../reader/parser.js";
import { toSExprMany } from "../reader/to-sexpr.js";
import { headSym as head, type SExpr } from "../reader/types.js";
const headSym = (e?: SExpr): string | undefined => (e ? head(e) : undefined);
import type { Diagnostic, RepairPlan } from "../diagnostic/diagnostic.js";
import { authorNames, diagnosticFromUnknown } from "../diagnostic/diagnostic.js";
import { closestName, nearestNames } from "../diagnostic/closest-name.js";
import { computeSourceDigest } from "../diagnostic/repair.js";
import { defaultBuiltins } from "../Builtins.js";
import {
  discoverFormDeclarations,
  prepareCompileTimeModule,
  type ModuleCompileTime,
  type ModuleData,
  type ModuleFormMetadata,
} from "./compile-time.js";
import { matchFormSyntax } from "../surface/form.js";
import {
  ModuleResolutionError,
  packageOfModule,
  packageProjects,
  withPackages,
  PACKAGE_ID_PREFIX,
  type PackageTable,
} from "./packages.js";
import type { Span } from "../diagnostic/diagnostic.js";
import { retiredExtensionDiagnostic } from "./retired-extension.js";
import { bootstrapPreludes } from "../Preludes.js";
import { effectLibraries, isEffectLibrary } from "../effect-system/libraries.js";
import { bundledModuleSources } from "./sources.generated.js";
import {
  extractMarkdownProgram,
  isMarkdownPath,
  remapMarkdownLoc,
  remapMarkdownSpan,
} from "../source/markdown.js";

/** A resolver is supplied by the host. IDs identify file instances, not contents. */
export interface ModuleSource {
  readonly id: string;
  readonly source: string;
  readonly projectId?: string;
}
export type ModuleResolver = ((
  specifier: string,
  importer: string,
) => ModuleSource | undefined) & {
  /** Optional sibling `.lisp` specifiers relative to `importer` (and optional `specifier` dir) for typo suggestions. */
  readonly listSiblings?: (importer: string, specifier?: string) => readonly string[];
};
export interface BindingIdentity {
  readonly moduleId: string;
  readonly declaration: string;
}
export type ModuleDeclarationKind =
  | "value"
  | "type"
  | "class"
  | "error"
  | "service"
  | "layer"
  | "macro"
  | "form"
  | "typeclass"
  | "compile-time"
  | "declaration";
export interface ModuleBinding {
  readonly name: string;
  readonly identity: BindingIdentity;
  readonly symbol: string;
  readonly kind: ModuleDeclarationKind;
  readonly constructors: readonly string[];
  readonly scheme?: ModuleTypeScheme;
  readonly declaration?: {
    readonly classification: string;
    readonly form: BindingIdentity;
    readonly span: Span;
  };
  readonly schema?: ModuleTypeSyntax;
  readonly data?: ModuleData;
  readonly form?: ModuleFormMetadata;
}
export type ModuleTypeSyntax =
  | string
  | number
  | boolean
  | null
  | readonly ModuleTypeSyntax[]
  | {
      readonly fields: readonly (readonly [
        ModuleTypeSyntax,
        ModuleTypeSyntax,
      ])[];
    };
export interface ModuleTypeScheme {
  readonly parameters: readonly string[];
  readonly type: ModuleTypeSyntax;
}
export interface ModuleInterface {
  readonly moduleId: string;
  readonly exports: readonly ModuleBinding[];
}
export interface ResolvedModule {
  readonly id: string;
  readonly source: string;
  readonly expressions: readonly SExpr[];
  readonly dependencies: readonly string[];
  readonly bindings: ReadonlyMap<string, ModuleBinding>;
  readonly imports: ReadonlyMap<string, ModuleBinding>;
  readonly namespaceImports: readonly ModuleBinding[];
  readonly interface: ModuleInterface;
  readonly compileTime?: ModuleCompileTime;
}
export interface ModuleGraph {
  readonly entry: string;
  /** Dependency order, independent of the host's loading order. */
  readonly modules: readonly ResolvedModule[];
}
export class ModuleError extends Error {
  /** `diagnostic` is the first; `related` holds further independent errors,
   * such as other form applications whose :check also failed. */
  constructor(
    readonly diagnostic: Diagnostic,
    readonly related: readonly Diagnostic[] = [],
  ) {
    super(diagnostic.message);
  }
  get diagnostics(): readonly Diagnostic[] {
    return [this.diagnostic, ...this.related];
  }
}
export function normalizeModuleId(path: string): string {
  const absolute = path.startsWith("/");
  const parts: string[] = [];
  for (const part of path.replaceAll("\\", "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === ".." && parts.at(-1) !== ".." && parts.length) parts.pop();
    else if (part !== ".." || !absolute) parts.push(part);
  }
  return `${absolute ? "/" : ""}${parts.join("/")}`;
}
export function relativeModuleId(specifier: string, importer: string): string {
  return normalizeModuleId(
    `${importer.slice(0, importer.lastIndexOf("/") + 1)}${specifier}`,
  );
}
/** An in-memory host adapter. No filesystem or package resolution in the compiler. */
export function sourceModuleResolver(
  sources: readonly ModuleSource[],
): ModuleResolver {
  const files = new Map(sources.map((s) => [normalizeModuleId(s.id), s]));
  return Object.assign(
    (specifier: string, importer: string) => {
      if (!specifier.startsWith("./") && !specifier.startsWith("../"))
        return undefined;
      const id = relativeModuleId(specifier, importer),
        file = files.get(id);
      return file ? { ...file, id } : undefined;
    },
    {
      listSiblings(importer: string, specifier?: string): readonly string[] {
        const normalizedImporter = normalizeModuleId(importer);
        const prefix = specifier && specifier.includes("/")
          ? specifier.slice(0, specifier.lastIndexOf("/") + 1)
          : "./";
        const target = specifier ? relativeModuleId(specifier, normalizedImporter) : normalizedImporter;
        const dir = target.slice(0, target.lastIndexOf("/") + 1);
        const siblings: string[] = [];
        for (const id of files.keys()) {
          if (id === normalizedImporter || !id.startsWith(dir)) continue;
          const rest = id.slice(dir.length);
          if (!rest.includes("/") && (rest.endsWith(".lisp") || isMarkdownPath(rest))) siblings.push(`${prefix}${rest}`);
        }
        return siblings.sort();
      },
    },
  );
}
/** Injective stable encoding, preserving the capitalization used by type/pattern syntax. */
export function bindingSymbol(identity: BindingIdentity): string {
  const hex = (value: string): string =>
    [...new TextEncoder().encode(value)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  // Encode both components: target naming normalizes foo-bar and fooBar alike.
  return `${identity.declaration}__forma_${hex(identity.moduleId)}_d${hex(identity.declaration)}`;
}
const scalar = (e?: SExpr): string | undefined =>
  e?._tag === "Sym" ? e.name : undefined;
const isTypeQualifier = (e?: SExpr): boolean => {
  const q = scalar(e);
  return q === ":linear" || q === ":affine";
};
const isQualifiedTypeDecl = (e: Extract<SExpr, { _tag: "List" }>): boolean =>
  headSym(e) === "type" && e.items.length === 4 && isTypeQualifier(e.items[1]);
const declarationKinds = new Map<string, ModuleDeclarationKind>([
  ["define", "value"],
  ["type", "type"],
  ["class", "class"],
  ["error", "error"],
  ["service", "service"],
  ["layer", "layer"],
  ["macro", "macro"],
  ["form", "form"],
  ["typeclass", "typeclass"],
]);
const laterKinds = new Set(["typeclass"]);
const directives = new Set(["import", "export", "export-from"]);
export const coreTypeNames = new Set([
  "String",
  "Int",
  "Float",
  "Bool",
  "Unit",
  "Json",
  "Any",
  "Unknown",
  "Never",
  "Symbol",
  "Keyword",
  "Type",
  "Syntax",
  "RuntimeExpr",
  "File",
  "FileRef",
  "Bytes",
  "Null",
  "DateTime",
  "Duration",
  "List",
  "Option", "Optional", "Nullable",
  "Map",
  "Record",
  "Union",
  "Tagged",
  "Id",
  "Brand",
  "Opaque",
  "Classified",
  "Result",
  "->",
  "Effect",
  "Stream",
  "Layer",
  "Fiber",
  "Ref",
  "RefCell",
  "Scope",
  "OntologyRuntime",
  "Action",
  "Declares",
  "Refers",
  "FormDescriptor",
]);

export interface ModuleCoreOptions {
  readonly bindings?: ReadonlySet<string>;
  readonly types?: ReadonlySet<string>;
  readonly isCoreBinding?: (name: string) => boolean;
  readonly projects?: readonly {
    readonly id: string;
    readonly base: string;
    readonly prelude?: string;
    readonly modules?: readonly string[];
  }[];
  readonly projectForModule?: (moduleId: string) => string | undefined;
  /** Installed packages that bare specifiers resolve through (RFC 0020). */
  readonly packages?: PackageTable;
}
function resolveModuleGraphUnlocated(
  entry: ModuleSource,
  hostResolver: ModuleResolver,
  hostCore: ModuleCoreOptions,
  sources: Map<string, string>,
): ModuleGraph {
  let resolver = hostResolver;
  if (hostCore.packages) {
    try {
      resolver = withPackages(hostCore.packages, hostResolver);
    } catch (error) {
      if (!(error instanceof ModuleResolutionError)) throw error;
      throw new ModuleError({ code: error.code, message: error.message, severity: "error", phase: "typecheck" });
    }
  }
  // Reserved, runtime-independent sources take precedence over host/package lookup.
  const externalResolver = resolver;
  resolver = (specifier, importer) => {
    if (isEffectLibrary(specifier)) return { id: specifier, source: "" };
    const bundled = specifier.startsWith("forma:");
    const internal = importer.startsWith("forma:") &&
      (specifier.startsWith("./") || specifier.startsWith("../"));
    if (!bundled && !internal) return externalResolver(specifier, importer);
    const name = bundled ? specifier.slice(6) : specifier.slice(2).replace(/\.lisp$/, "");
    if ((!internal || /^\.\/[a-z]+\.lisp$/.test(specifier)) && Object.hasOwn(bundledModuleSources, name))
      return { id: `forma:${name}`, source: bundledModuleSources[name as keyof typeof bundledModuleSources] };
    throw new ModuleResolutionError("module/specifier",
      `Unknown bundled library ${specifier}. Available libraries: ${[...Object.keys(bundledModuleSources).map(name => `forma:${name}`), ...Object.keys(effectLibraries)].join(", ")}.`);
  };
  // Each package's own modules use its prelude, through the project mechanism.
  const core: ModuleCoreOptions = hostCore.packages
    ? {
        ...hostCore,
        projects: [...(hostCore.projects ?? []), ...packageProjects(hostCore.packages)],
        projectForModule: (id) => {
          const owner = packageOfModule(id);
          return owner !== undefined && hostCore.packages!.packages.some((pkg) => pkg.name === owner && pkg.prelude !== undefined)
            ? `${PACKAGE_ID_PREFIX}${owner}`
            : hostCore.projectForModule?.(id);
        },
      }
    : hostCore;
  const completed = new Map<string, ResolvedModule>(),
    exportForms = new Map<string, SExpr>(),
    active: string[] = [];
  const fail = (
    id: string,
    e: SExpr,
    code: string,
    message: string,
    extra?: Pick<Diagnostic, "details" | "help" | "fix" | "repairs" | "related">,
  ): never => {
    throw new ModuleError({
      code,
      message,
      severity: "error",
      phase: "typecheck",
      span: {
        sourceId: id,
        startOffset: e.loc.start,
        endOffset: e.loc.end,
        startLine: e.loc.line,
        startColumn: e.loc.col,
      },
      ...(extra?.details ? { details: extra.details } : {}),
      ...(extra?.help ? { help: extra.help } : {}),
      ...(extra?.fix ? { fix: extra.fix } : {}),
      ...(extra?.repairs ? { repairs: extra.repairs } : {}),
      ...(extra?.related ? { related: extra.related } : {}),
    });
  };
  const privateExportAdvice = (
    importerId: string,
    importerSource: string,
    module: ResolvedModule,
    nameExpr: SExpr,
    memberName: string,
  ): Pick<Diagnostic, "details" | "help" | "repairs"> => {
    const exported = module.interface.exports.map((b) => b.name);
    const definedLocally = module.bindings.has(memberName);
    const details: Record<string, unknown> = {
      module: module.id,
      name: memberName,
      exported,
      definedLocally,
    };
    const repairs: RepairPlan[] = [];
    if (definedLocally) {
      const exportForm = exportForms.get(module.id);
      if (exportForm) {
        const pos = exportForm.loc.end - 1;
        repairs.push({
          id: `private-export:${module.id}:${memberName}`,
          title: `Export ${memberName} from ${module.id}`,
          confidence: "likely",
          sourceDigest: computeSourceDigest(module.source),
          edits: [{ span: { sourceId: module.id, startOffset: pos, endOffset: pos }, newText: ` ${memberName}` }],
        });
      } else {
        const prefix = module.source.length > 0 && !module.source.endsWith("\n") ? "\n" : "";
        repairs.push({
          id: `private-export:${module.id}:${memberName}`,
          title: `Add (export ${memberName}) to ${module.id}`,
          confidence: "likely",
          sourceDigest: computeSourceDigest(module.source),
          edits: [{
            span: { sourceId: module.id, startOffset: module.source.length, endOffset: module.source.length },
            newText: `${prefix}(export ${memberName})\n`,
          }],
        });
      }
    } else {
      const suggestion = closestName(memberName, exported);
      if (suggestion) {
        repairs.push({
          id: `private-export:typo:${memberName}->${suggestion}`,
          title: `Replace ${memberName} with exported ${suggestion}`,
          confidence: "likely",
          sourceDigest: computeSourceDigest(importerSource),
          edits: [{
            span: { sourceId: importerId, startOffset: nameExpr.loc.start, endOffset: nameExpr.loc.end },
            newText: suggestion,
          }],
        });
      }
    }
    const help = definedLocally
      ? `Add ${memberName} to (export ...) in ${module.id}.`
      : `${module.id} exports: ${exported.join(", ") || "(none)"}.`;
    return {
      details,
      help,
      ...(repairs.length > 0 ? { repairs } : {}),
    };
  };
  // Bootstrap closures are fixed before traversal, including when a helper is
  // also imported directly before its project's prelude.
  const bootstrap = new Map<string, Set<string>>();
  for (const project of core.projects ?? []) {
    const closure = new Set<string>();
    const collect = (source: ModuleSource): void => {
      const id = normalizeModuleId(source.id);
      if (closure.has(id)) return;
      closure.add(id);
      const parseSource = isMarkdownPath(id)
        ? extractMarkdownProgram(source.source, id).code
        : source.source;
      const parsed = parse(parseSource);
      if (parsed.errors.length) return;
      for (const e of toSExprMany(parsed.redTree)) {
        if (
          e._tag === "List" &&
          ["import", "export-from"].includes(headSym(e) ?? "") &&
          e.items[1]?._tag === "Str"
        ) {
          let target: ModuleSource | undefined;
          try {
            target = resolver(e.items[1].value, id);
          } catch (error) {
            // Resolution errors are reported where traversal reaches the import.
            if (!(error instanceof ModuleResolutionError)) throw error;
          }
          if (target) collect(target);
        }
      }
    };
    const source = project.prelude
      ? resolver(project.prelude, project.base)
      : undefined;
    if (source) collect(source);
    bootstrap.set(project.id, closure);
  }
  const visit = (input: ModuleSource): ResolvedModule => {
    sources.set(normalizeModuleId(input.id), input.source);
    const id = normalizeModuleId(input.id),
      cached = completed.get(id);
    if (cached) return cached;
    if (isEffectLibrary(id)) {
      const exports: ModuleBinding[] = effectLibraries[id]!().forms.map(name => ({
        name, identity: { moduleId: id, declaration: name }, symbol: name,
        kind: "form", constructors: [],
      }));
      const library: ResolvedModule = {
        id, source: "", expressions: [], dependencies: [], bindings: new Map(), imports: new Map(),
        namespaceImports: [], interface: { moduleId: id, exports },
      };
      completed.set(id, library);
      return library;
    }
    active.push(id);
    const markdownProgram = isMarkdownPath(id)
      ? extractMarkdownProgram(input.source, id)
      : undefined;
    const parsed = parse(markdownProgram ? markdownProgram.code : input.source);
    if (parsed.errors.length) {
      const rawSpan: Span = {
        sourceId: id,
        startOffset: parsed.errors[0]!.loc?.start ?? 0,
        endOffset: parsed.errors[0]!.loc?.end ?? 0,
      };
      throw new ModuleError({
        code: "read/syntax",
        message: parsed.errors[0]!.message,
        severity: "error",
        phase: "parse",
        span: markdownProgram ? remapMarkdownSpan(markdownProgram, rawSpan) : rawSpan,
      });
    }
    const located = (e: SExpr): SExpr => {
      const loc = markdownProgram
        ? remapMarkdownLoc(markdownProgram, e.loc)
        : { ...e.loc, sourceId: id };
      if (e._tag === "Map")
        return {
          ...e,
          loc,
          pairs: e.pairs.map(([k, v]) => [located(k), located(v)] as const),
        };
      if (e._tag === "List" || e._tag === "Vector" || e._tag === "Set")
        return { ...e, loc, items: e.items.map(located) };
      return { ...e, loc };
    };
    const authored = toSExprMany(parsed.redTree).map(located);
    const firstExportForm = authored.find((e) => e._tag === "List" && headSym(e) === "export");
    if (firstExportForm) exportForms.set(id, firstExportForm);
    const bindings = new Map<string, ModuleBinding>(),
      declarationNodes = new Map<string, SExpr>();
    const constructors = new Map<string, ModuleBinding[]>();
    for (const e of authored) {
      const h = headSym(e),
        kind = declarationKinds.get(h ?? "");
      if (e._tag !== "List" || !kind) continue;
      const typeQualified = kind === "type" && isQualifiedTypeDecl(e);
      const header = e.items[typeQualified ? 2 : 1],
        name =
          scalar(header) ??
          (header?._tag === "List" ? scalar(header.items[0]) : undefined);
      if (!name) continue; // Existing surface diagnostics handle malformed declarations.
      if (name.split("/").some((segment) => !segment) || name.includes(".") || name.includes("__forma_"))
        fail(
          id,
          header!,
          "module/declaration-name",
          name.includes("__forma_")
            ? "Module declaration uses a reserved internal name."
            : name.includes(".")
              ? `Module declaration ${name} must be an unqualified name.`
              : `Module declaration ${name} must have nonempty slash-separated segments.`,
        );
      if (bindings.has(name))
        fail(
          id,
          header!,
          "module/duplicate-declaration",
          `Duplicate declaration ${name} in ${id}.`,
        );
      const tagged = e.items[typeQualified ? 3 : 2],
        arms =
          kind === "type" &&
          headSym(tagged!) === "Tagged" &&
          tagged?._tag === "List"
            ? tagged.items.slice(scalar(tagged.items[1]) === ":tag" ? 3 : 1)
            : [];
      const names = arms
        .map((a) => scalar(a) ?? headSym(a))
        .filter((n): n is string => !!n);
      const binding: ModuleBinding = {
        name,
        identity: { moduleId: id, declaration: name },
        symbol: bindingSymbol({ moduleId: id, declaration: name }),
        kind,
        constructors: names,
      };
      bindings.set(name, binding);
      declarationNodes.set(name, e);
      for (const n of names)
        constructors.set(n, [...(constructors.get(n) ?? []), binding]);
    }
    const imports = new Map<string, ModuleBinding>(),
      namespaces = new Map<string, ResolvedModule>(),
      exports = new Map<string, ModuleBinding>(),
      dependencies: string[] = [];
    const dependency = (e: SExpr): ResolvedModule => {
      if (e._tag !== "List" || e.items[1]?._tag !== "Str")
        return fail(
          id,
          e,
          "module/directive",
          "An import or export-from requires a string file specifier.",
        );
      const specifier = e.items[1].value;
      if (specifier.endsWith(".forma"))
        throw new ModuleError(retiredExtensionDiagnostic(specifier, {
          sourceId: id,
          startOffset: e.items[1].loc.start,
          endOffset: e.items[1].loc.end,
        }));
      const relative = specifier.startsWith("./") || specifier.startsWith("../");
      let resolved: ModuleSource | undefined;
      try {
        resolved = resolver(specifier, id);
      } catch (error) {
        if (error instanceof ModuleResolutionError)
          return fail(id, e.items[1], error.code, error.message);
        throw error;
      }
      if (!resolved) {
        let extra: Pick<Diagnostic, "details" | "help" | "fix" | "repairs"> | undefined;
        if (relative) {
          const siblings = externalResolver.listSiblings?.(id, specifier) ?? [];
          const base = specifier.slice(specifier.lastIndexOf("/") + 1);
          const prefix = specifier.slice(0, specifier.lastIndexOf("/") + 1);
          const siblingBases = siblings.map((s) => s.slice(s.lastIndexOf("/") + 1));
          const ranked = nearestNames(base, siblingBases);
          const suggestedBase = closestName(base, siblingBases);
          const suggested = suggestedBase ? `${prefix}${suggestedBase}` : undefined;
          const editSpan = { sourceId: id, startOffset: e.items[1].loc.start, endOffset: e.items[1].loc.end };
          const closeSpecs = ranked
            .filter((c) => c.distance <= Math.max(2, Math.floor(Math.max(base.length, c.name.length) / 3)))
            .slice(0, 3)
            .map((c) => `${prefix}${c.name}`);
          if (suggested) {
            const repairs: RepairPlan[] = closeSpecs.map((candidate) => ({
              id: `module-not-found:${specifier}->${candidate}`,
              title: `Replace import path with "${candidate}"`,
              confidence: "likely",
              sourceDigest: computeSourceDigest(input.source),
              edits: [{ span: editSpan, newText: JSON.stringify(candidate) }],
            }));
            extra = {
              details: { specifier, importer: id, candidates: closeSpecs },
              help: `Did you mean "${suggested}"?`,
              fix: [{ span: editSpan, newText: JSON.stringify(suggested) }],
              repairs,
            };
          } else if (siblings.length > 0) {
            extra = {
              details: { specifier, importer: id, candidates: siblings.slice(0, 5) },
            };
          }
        }
        return fail(
          id,
          e.items[1],
          relative || core.packages ? "module/not-found" : "module/package-not-found",
          relative || core.packages
            ? `Cannot resolve ${specifier} from ${id}.`
            : `Cannot resolve package ${specifier} from ${id}: the host supplied no package table.`,
          extra,
        );
      }
      const target = normalizeModuleId(resolved.id);
      if (active.includes(target))
        fail(
          id,
          e.items[1],
          "module/cycle",
          `Module cycle: ${[...active, target].join(" -> ")}. Remove an import to break the cycle.`,
        );
      const module = visit({ ...resolved, id: target });
      if (!dependencies.includes(target)) dependencies.push(target);
      return module;
    };
    const publicBinding = (
      module: ResolvedModule,
      name: SExpr,
    ): ModuleBinding => {
      const n = scalar(name);
      if (!n)
        return fail(
          id,
          name,
          "module/directive",
          "Imported and exported names must be symbols.",
        );
      const b = module.interface.exports.find((b) => b.name === n);
      if (!b)
        return fail(
          id,
          name,
          "module/private-export",
          `${module.id} does not export ${n}; declare (export ${n}) in its owning file.`,
          privateExportAdvice(id, input.source, module, name, n),
        );
      if (laterKinds.has(b.kind))
        fail(
          id,
          name,
          "module/compile-time-stage",
          `Importing ${b.kind} ${n} requires RFC 0002 stage 2 (compile-time libraries).`,
        );
      return b;
    };
    const addExport = (e: SExpr, b: ModuleBinding) => {
      if (exports.has(b.name))
        fail(
          id,
          e,
          "module/duplicate-export",
          `Duplicate export ${b.name} in ${id}.`,
        );
      if (laterKinds.has(b.kind))
        fail(
          id,
          e,
          "module/compile-time-stage",
          `Exporting ${b.kind} ${b.name} requires RFC 0002 stage 2 (compile-time libraries).`,
        );
      exports.set(b.name, b);
    };
    const project = core.projects?.find(
      (p) =>
        p.id ===
        (input.projectId ??
          core.projectForModule?.(id) ??
          core.projects?.find((p) => p.modules?.includes(id))?.id),
    );
    if (project?.prelude && !bootstrap.get(project.id)?.has(id)) {
      const preludeSource = resolver(project.prelude, project.base);
      if (!preludeSource)
        fail(
          id,
          authored[0] ?? {
            _tag: "Sym",
            name: "prelude",
            loc: { start: 0, end: 0, line: 1, col: 1 },
          },
          "module/not-found",
          `Cannot resolve project prelude ${project.prelude} from ${project.base}.`,
        );
      const preludeId = normalizeModuleId(preludeSource!.id);
      if (preludeId !== id) {
        const prelude = visit(preludeSource!);
        dependencies.push(preludeId);
        for (const binding of prelude.interface.exports) {
          if (bindings.has(binding.name))
            fail(
              id,
              declarationNodes.get(binding.name)!,
              "module/duplicate-import",
              `Prelude import ${binding.name} conflicts with a local binding.`,
            );
          imports.set(binding.name, binding);
        }
      }
    }
    // Imports/re-exports are prepared before exports, regardless of directive order.
    for (const e of authored) {
      if (e._tag !== "List") continue;
      const h = headSym(e);
      if (h !== "import" && h !== "export-from") continue;
      const module = dependency(e);
      if (
        h === "import" &&
        e.items.length === 4 &&
        scalar(e.items[2]) === ":as" &&
        scalar(e.items[3])
      ) {
        const alias = scalar(e.items[3])!;
        if (
          [...bindings.keys(), ...imports.keys()].some(
            (n) => n === alias || n.startsWith(`${alias}/`),
          ) ||
          namespaces.has(alias) ||
          alias.includes("/") ||
          alias.includes(".")
        )
          fail(
            id,
            e.items[3]!,
            "module/duplicate-import",
            `Namespace ${alias} conflicts with a local binding or import.`,
          );
        namespaces.set(alias, module);
      } else if (e.items.length === 3 && e.items[2]?._tag === "Vector") {
        for (const n of e.items[2].items) {
          const b = publicBinding(module, n);
          if (h === "export-from") addExport(n, b);
          else {
            if (
              bindings.has(b.name) ||
              imports.has(b.name) ||
              namespaces.has(b.name) ||
              namespaces.has(b.name.split("/")[0]!)
            )
              fail(
                id,
                n,
                "module/duplicate-import",
                `Import ${b.name} conflicts with a local binding or import.`,
              );
            imports.set(b.name, b);
          }
        }
      } else
        fail(
          id,
          e,
          "module/directive",
          `Use (${h} "./file.lisp" [names])${h === "import" ? ' or (import "./file.lisp" :as alias)' : ""}.`,
        );
    }
    const libraries = new Set([...dependencies, ...[...imports.values(), ...[...namespaces.values()].flatMap(m => m.interface.exports)]
      .map(b => b.identity.moduleId)].filter(isEffectLibrary));
    for (const e of authored) {
      let h = headSym(e);
      if (!h || e._tag !== "List") continue;
      const slash = h.indexOf("/");
      if (slash > 0 && namespaces.has(h.slice(0, slash))) h = h.slice(slash + 1);
      const lexical = slash > 0
        ? namespaces.get(headSym(e)!.slice(0, slash))?.interface.exports.find(binding => binding.name === h)
        : imports.get(h) ?? bindings.get(h);
      if (lexical && !isEffectLibrary(lexical.identity.moduleId)) continue;
      const library = Object.entries(effectLibraries).find(([, library]) => library().forms.includes(h!));
      if (library && !libraries.has(library[0] as keyof typeof effectLibraries) && !imports.has(h) && !bindings.has(h))
        fail(id, e, "module/unimported-library", `${h} requires a library import: add (import "${library[0]}" [${library[1]().forms.join(" ")}]).`);
      if (!library || !libraries.has(library[0] as keyof typeof effectLibraries)) continue;
      const prelude = bootstrapPreludes(["compiler.lisp", library[1]().prelude]);
      const descriptor = prelude.descriptions.get(h)?.surface;
      if (!descriptor) continue;
      // Binding introduction comes from the prelude's Declares holes, just as
      // it does for ordinary imported forms. Do not duplicate domain vocabulary.
      let holes: ReadonlyMap<string, SExpr>;
      try { holes = matchFormSyntax(descriptor, { ...e, items: [{ ...e.items[0]!, _tag: "Sym", name: h } as SExpr, ...e.items.slice(1)] }); }
      catch { continue; } // The descriptor checker reports malformed applications.
      for (const [hole, type] of descriptor.holes) {
        if (headSym(type) !== "Declares") continue;
        const node = holes.get(hole), name = scalar(node);
        if (!name) continue;
        if (name.includes("/") || name.includes(".") || name.includes("__forma_"))
          fail(id, node!, "module/declaration-name", "Module declaration names must be unqualified and cannot use reserved internal names.");
        if (bindings.has(name) || imports.has(name) || namespaces.has(name))
          fail(id, node!, "module/duplicate-declaration", `Duplicate declaration ${name} in ${id}.`);
        const identity = { moduleId: id, declaration: name };
        bindings.set(name, { name, identity, symbol: bindingSymbol(identity), kind: "declaration", constructors: [] });
        declarationNodes.set(name, node!);
      }
    }
    for (const introduced of discoverFormDeclarations(
      authored,
      bindings,
      imports,
      namespaces,
      (identity) => completed.get(identity.moduleId),
    )) {
      const { name, node, classification, form } = introduced;
      if (bindings.has(name) || imports.has(name) || namespaces.has(name))
        fail(
          id,
          node,
          "module/duplicate-declaration",
          `Duplicate declaration ${name} in ${id}.`,
        );
      const identity = { moduleId: id, declaration: name };
      bindings.set(name, {
        name,
        identity,
        symbol: bindingSymbol(identity),
        kind: "declaration",
        constructors: [],
        declaration: {
          classification:
            bindings.get(classification)?.symbol ??
            imports.get(classification)?.symbol ??
            classification,
          form,
          span: {
            sourceId: id,
            startOffset: node.loc.start,
            endOffset: node.loc.end,
          },
        },
      });
      declarationNodes.set(name, node);
    }
    const effectPrelude = libraries.size
      ? bootstrapPreludes(["compiler.lisp", ...[...libraries].map(id => effectLibraries[id]!().prelude)])
      : undefined;
    const visible = new Map([...bindings, ...imports]);
    let allowResolved = false;
    const resolve = (
      e: SExpr,
      locals: ReadonlySet<string>,
      type = false,
    ): SExpr => {
      if (e._tag !== "Sym" || e.name.startsWith(":")) return e;
      if (allowResolved && e.name.includes("__forma_")) return e;
      const n = e.name,
        root = n.split(".")[0]!;
      if (locals.has(n) || locals.has(root)) return e;
      if (
        !visible.has(root) &&
        !namespaces.has(n.split("/")[0]!) &&
        (Object.hasOwn(defaultBuiltins, n) ||
          core.bindings?.has(n) ||
          core.isCoreBinding?.(n))
      )
        return e;
      let binding = visible.get(n),
        suffix = "";
      const slash = n.indexOf("/");
      if (!binding && slash > 0) {
        const alias = n.slice(0, slash),
          qualified = n.slice(slash + 1),
          memberRoot = qualified.split(".")[0]!;
        const module = namespaces.get(alias);
        if (!module)
          fail(id, e, "module/namespace", `Unknown module namespace ${alias}.`);
        binding = module!.interface.exports.find((b) => b.name === memberRoot);
        suffix = qualified.slice(memberRoot.length);
        if (!binding)
          fail(
            id,
            e,
            "module/private-export",
            `${module!.id} does not export ${memberRoot}.`,
            privateExportAdvice(id, input.source, module!, e, memberRoot),
          );
        if (laterKinds.has(binding!.kind))
          fail(
            id,
            e,
            "module/compile-time-stage",
            `Importing ${binding!.kind} ${memberRoot} requires RFC 0002 stage 2.`,
          );
      } else if (!binding && n.includes(".")) {
        binding = visible.get(root);
        suffix = n.slice(root.length);
      }
      // A compile-time binding cannot name a type. In type position its name
      // still means the core spelling, so importing a `->` macro leaves the
      // arrow in `(: f (-> Int Int))` alone.
      if (binding && type && (binding.kind === "macro" || binding.kind === "form"))
        return e;
      if (binding) {
        if (
          suffix &&
          ["macro", "form", "typeclass", "layer"].includes(binding.kind)
        )
          fail(
            id,
            e,
            "module/namespace",
            `${binding.name} has no constructor or service members.`,
          );
        if (
          suffix &&
          binding.kind === "type" &&
          !binding.constructors.includes(suffix.slice(1))
        )
          fail(
            id,
            e,
            "module/constructor",
            `${binding.name} has no constructor ${suffix.slice(1)}.`,
          );
        return { ...e, name: binding.symbol + suffix };
      }
      if (namespaces.has(n))
        fail(
          id,
          e,
          "module/namespace",
          `Namespace ${n} is a compile-time alias; use ${n}/export-name.`,
        );
      const owners = constructors.get(n);
      if (owners?.length === 1)
        return { ...e, name: `${owners[0]!.symbol}.${n}` };
      if (owners && owners.length > 1)
        fail(
          id,
          e,
          "surface/ambiguous-constructor",
          `Ambiguous constructor ${n}; use Type.${n}.`,
        );
      if (
        !type &&
        ["when", "unless", "cond", "and", "or", "->", "->>"].includes(n)
      )
        fail(
          id,
          e,
          "module/unimported-sugar",
          `${n} is kernel sugar, which file modules must import: add (import "forma:kernel" [${n}]), or select a project prelude that provides it. The kernel library exports not, when, unless, cond, and, or, -> and ->>.`,
        );
      if (n.includes("__forma_"))
        fail(
          id,
          e,
          "module/private-name",
          `Resolved declaration identities cannot be written in source: ${n}.`,
        );
      if (
        type &&
        /^[A-Z]/.test(root) &&
        !coreTypeNames.has(root) &&
        !core.types?.has(root)
      )
        fail(
          id,
          e,
          "module/private-name",
          `Unknown or private type ${n}; import it explicitly.`,
        );
      return e;
    };
    const boundNames = (e: SExpr): string[] => {
      if (e._tag === "Sym")
        return /^[a-z_$@]/.test(e.name) &&
          !["nil", "true", "false", "&"].includes(e.name)
          ? [e.name]
          : [];
      if (e._tag === "Map")
        return e.pairs.flatMap(([k, v]) =>
          scalar(k) === ":keys" && v._tag === "Vector"
            ? v.items.flatMap((p) => (scalar(p) ? [scalar(p)!] : []))
            : boundNames(v),
        );
      if (e._tag === "List" || e._tag === "Vector")
        return e.items.flatMap(boundNames);
      return [];
    };
    let resolvingTemplate = false;
    const walk = (e: SExpr, locals: ReadonlySet<string> = new Set(), type = false): SExpr =>
      copySourceTrace(e, walkInner(e, locals, type));
    const walkInner = (
      e: SExpr,
      locals: ReadonlySet<string> = new Set(),
      type = false,
    ): SExpr => {
      if (e._tag === "Sym") return resolve(e, locals, type);
      if (e._tag === "Map")
        return {
          ...e,
          pairs: e.pairs.map(([k, v]) => [k, walk(v, locals, type)] as const),
        };
      if (e._tag === "Vector" || e._tag === "Set")
        return { ...e, items: e.items.map((v) => walk(v, locals, type)) };
      if (e._tag !== "List") return e;
      const h = headSym(e),
        items = e.items;
      if (directives.has(h ?? ""))
        fail(
          id,
          e,
          "module/top-level",
          "Module directives must appear at file top level.",
        );
      if (h === "quote") return e;
      if (h === "lattice") return e;
      if (type && h === "Classified") {
        return {
          ...e,
          items: [
            items[0]!,
            ...(items[1] ? [walk(items[1], locals, true)] : []),
            ...items.slice(2),
          ],
        };
      }
      if (h === "quasiquote") {
        // Only unquotes resolve executable references.
        const quoted = (q: SExpr): SExpr =>
          headSym(q) === "unquote" || headSym(q) === "unquote-splicing"
            ? walk(q, locals)
            : q._tag === "List" || q._tag === "Vector"
              ? { ...q, items: q.items.map(quoted) }
              : q._tag === "Map"
                ? {
                    ...q,
                    pairs: q.pairs.map(
                      ([k, v]) => [quoted(k), quoted(v)] as const,
                    ),
                  }
                : q._tag === "Sym" && resolvingTemplate
                  ? resolve(q, locals)
                  : q;
        return { ...e, items: [items[0]!, ...items.slice(1).map(quoted)] };
      }
      const resolvedHead = items[0]?._tag === "Sym" ? resolve(items[0], locals, type) : items[0];
      const formDescriptor = effectPrelude?.descriptions.get(scalar(resolvedHead) ?? "");
      const descriptor = formDescriptor?.surface;
      if (descriptor) {
        let holes: ReadonlyMap<string, SExpr>;
        try { holes = matchFormSyntax(descriptor, { ...e, items: [resolvedHead!, ...items.slice(1)] }); }
        catch { return e; } // Descriptor checking owns malformed-form diagnostics.
        const replacements = new Map<SExpr, SExpr>();
        const hole = (node: SExpr, type: SExpr): void => {
          if (headSym(type) === "Optional" && type._tag === "List" && type.items[1]) return hole(node, type.items[1]);
          if (headSym(type) === "List" && type._tag === "List" && type.items[1] && (node._tag === "Vector" || node._tag === "List")) {
            node.items.forEach(child => hole(child, type.items[1]!));
            return;
          }
          const kind = scalar(type);
          // Symbols and literal metadata are wire vocabulary, not references.
          if (["Symbol", "String", "Keyword", "Syntax"].includes(kind ?? "")) return;
          replacements.set(node, headSym(type) === "Declares" || headSym(type) === "Refers"
            ? resolve(node, locals) : walk(node, locals, kind === "Type"));
        };
        const metadata = formDescriptor?.extensions?.["module"];
        const references = metadata && typeof metadata === "object" && !Array.isArray(metadata) && "references" in metadata && Array.isArray(metadata.references) ? metadata.references : [];
        for (const [name, type] of descriptor.holes) {
          const node = holes.get(name);
          if (node && references.includes(name)) replacements.set(node, resolve(node, locals));
          else if (node) hole(node, type);
        }
        const replace = (node: SExpr): SExpr => replacements.get(node) ??
          (node._tag === "List" || node._tag === "Vector" || node._tag === "Set"
            ? { ...node, items: node.items.map(replace) }
            : node._tag === "Map" ? { ...node, pairs: node.pairs.map(([k, v]) => [k, replace(v)] as const) } : node);
        return { ...e, items: [resolvedHead!, ...items.slice(1).map(replace)] };
      }
      const scoped = (binders: SExpr) =>
        new Set([...locals, ...boundNames(binders)]);
      if (
        (h === "fn" || h === "define") &&
        (h === "fn" || items.length > 3) &&
        (h === "fn" ? items[1] : items[2])?._tag === "Vector"
      ) {
        const index = h === "fn" ? 1 : 2,
          params = items[index]!,
          local = scoped(params);
        return {
          ...e,
          items: [
            items[0]!,
            ...(h === "define" ? [resolve(items[1]!, locals)] : []),
            params,
            ...items.slice(index + 1).map((v) => walk(v, local)),
          ],
        };
      }
      if ((h === "let" || h === "do!") && items[1]?._tag === "Vector") {
        let local = new Set(locals);
        const pairs: SExpr[] = [];
        for (let i = 0; i < items[1].items.length; i += 2) {
          const binder = items[1].items[i]!,
            value = items[1].items[i + 1];
          if (!value) break;
          if (scalar(binder) === ":let" && value._tag === "Vector") {
            const pure: SExpr[] = [];
            for (let j = 0; j + 1 < value.items.length; j += 2) {
              const p = value.items[j]!;
              pure.push(
                walkPattern(p, local),
                walk(value.items[j + 1]!, local),
              );
              local = new Set([...local, ...boundNames(p)]);
            }
            pairs.push(binder, { ...value, items: pure });
          } else {
            pairs.push(walkPattern(binder, local), walk(value, local));
            local = new Set([...local, ...boundNames(binder)]);
          }
        }
        return {
          ...e,
          items: [
            items[0]!,
            { ...items[1], items: pairs },
            ...items.slice(2).map((v) => walk(v, local)),
          ],
        };
      }
      if ((h === "match" || h === "catch") && items[1]) {
        const resolved = [items[0]!, walk(items[1], locals)];
        for (let i = 2; i < items.length; i += 2) {
          const p = items[i]!;
          resolved.push(walkPattern(p, locals));
          if (items[i + 1]) resolved.push(walk(items[i + 1]!, scoped(p)));
        }
        return { ...e, items: resolved };
      }
      if (h === "handle" && items[1]) {
        return {
          ...e,
          items: [
            items[0]!,
            walk(items[1], locals),
            ...items.slice(2).map((c) => {
              if (c._tag !== "List" || c.items.length < 2) return walk(c, locals);
              const ch = headSym(c);
              if (ch === "fail" && c.items.length >= 4) {
                const cl = scoped(c.items[2]!);
                return { ...c, items: [c.items[0]!, walk(c.items[1]!, locals, true), c.items[2]!, ...c.items.slice(3).map((v) => walk(v, cl))] };
              }
              if (ch === "step") return { ...c, items: [c.items[0]!, ...c.items.slice(1).map((v) => walk(v, locals))] };
              const hasVec = c.items[1]?._tag === "Vector";
              const cl = hasVec ? scoped(c.items[1]!) : locals;
              return { ...c, items: [walk(c.items[0]!, locals), ...(hasVec ? [c.items[1]!] : []), ...c.items.slice(hasVec ? 2 : 1).map((v) => walk(v, cl))] };
            }),
          ],
        };
      }
      if (h === "type" || h === "class" || h === "error") {
        const typeQualified = h === "type" && isQualifiedTypeDecl(e);
        const header = items[typeQualified ? 2 : 1]!,
          local =
            header._tag === "List"
              ? new Set([
                  ...locals,
                  ...header.items.slice(1).flatMap(boundNames),
                ])
              : locals;
        const resolvedHeader =
          header._tag === "List"
            ? {
                ...header,
                items: [
                  resolve(header.items[0]!, locals),
                  ...header.items.slice(1),
                ],
              }
            : resolve(header, locals);
        const body = items[typeQualified ? 3 : 2];
        const resolvedBody =
          headSym(body!) === "Tagged" && body?._tag === "List"
            ? {
                ...body,
                items: body.items.map((arm, i) =>
                  i === 0 ||
                  scalar(arm) === ":tag" ||
                  scalar(body.items[i - 1]) === ":tag"
                    ? arm
                    : arm._tag === "List"
                      ? {
                          ...arm,
                          items: [
                            arm.items[0]!,
                            ...arm.items
                              .slice(1)
                              .map((v) => walk(v, local, true)),
                          ],
                        }
                      : arm,
                ),
              }
            : body
              ? walk(body, local, true)
              : undefined;
        return {
          ...e,
          items: [
            items[0]!,
            ...(typeQualified ? [items[1]!] : []),
            resolvedHeader,
            ...(resolvedBody ? [resolvedBody] : []),
            ...items.slice(typeQualified ? 4 : 3),
          ],
        };
      }
      if (h === ":" && items.length === 3)
        return {
          ...e,
          items: [
            items[0]!,
            resolve(items[1]!, locals),
            walk(items[2]!, locals, true),
          ],
        };
      if (h === "layer") {
        let local = new Set([
          ...locals,
          ...items
            .slice(2)
            .flatMap((v) =>
              headSym(v) === "define" && v._tag === "List" && scalar(v.items[1])
                ? [scalar(v.items[1])!]
                : [],
            ),
        ]);
        const args: SExpr[] = [];
        for (let i = 2; i < items.length; i++) {
          const v = items[i]!;
          if (scalar(v) === ":setup" && items[i + 1]?._tag === "Vector") {
            const setup = items[++i] as Extract<SExpr, { _tag: "Vector" }>,
              pairs: SExpr[] = [];
            for (let j = 0; j + 1 < setup.items.length; j += 2) {
              const p = setup.items[j]!;
              pairs.push(p, walk(setup.items[j + 1]!, local));
              local = new Set([...local, ...boundNames(p)]);
            }
            args.push(v, { ...setup, items: pairs });
          } else args.push(walk(v, local));
        }
        return {
          ...e,
          items: [items[0]!, resolve(items[1]!, locals), ...args],
        };
      }
      if (h === "service")
        return {
          ...e,
          items: [
            items[0]!,
            resolve(items[1]!, locals),
            ...items.slice(2).map((method) =>
              method._tag === "List" && headSym(method) === ":"
                ? {
                    ...method,
                    items: [
                      method.items[0]!,
                      method.items[1]!,
                      ...method.items
                        .slice(2)
                        .map((v) => walk(v, locals, true)),
                    ],
                  }
                : walk(method, locals),
            ),
          ],
        };
      if ((h === "macro" || h === "form") && items[1]?._tag === "List") {
        const pattern = items[1],
          local = new Set([
            ...locals,
            ...pattern.items.slice(1).flatMap(boundNames),
          ]);
        const previous = resolvingTemplate;
        resolvingTemplate = true;
        const body = items.slice(2).map((v, i) => {
          const previous = items[i + 1];
          // Documentation programs and literal metadata retain authored names.
          if (h === "form" && previous?._tag === "Sym" && [":examples", ":extensions"].includes(previous.name)) return v;
          return walk(v, local);
        });
        resolvingTemplate = previous;
        return {
          ...e,
          items: [
            items[0]!,
            {
              ...pattern,
              items: [
                resolve(pattern.items[0]!, locals),
                ...pattern.items.slice(1),
              ],
            },
            ...body,
          ],
        };
      }
      return { ...e, items: items.map((v) => walk(v, locals, type)) };
    };
    const walkPattern = (e: SExpr, locals: ReadonlySet<string>): SExpr => {
      if (e._tag === "Sym")
        return /^[A-Z]/.test(e.name) ||
          e.name.includes("/") ||
          e.name.includes(".")
          ? resolve(e, locals)
          : e;
      if (e._tag === "List" || e._tag === "Vector")
        return { ...e, items: e.items.map((v) => walkPattern(v, locals)) };
      if (e._tag === "Map")
        return {
          ...e,
          pairs: e.pairs.map(([k, v]) => [k, walkPattern(v, locals)] as const),
        };
      return e;
    };
    let expressions = authored
      .filter((e) => !directives.has(headSym(e) ?? ""))
      .map((e) => walk(e));
    if (
      [
        ...imports.values(),
        ...[...namespaces.values()].flatMap((m) => m.interface.exports),
        ...bindings.values(),
      ].some((b) => b.kind === "macro")
    ) {
      const preliminary: ResolvedModule = {
        id,
        source: input.source,
        expressions,
        dependencies,
        bindings,
        imports,
        namespaceImports: [...namespaces.values()].flatMap(
          (m) => m.interface.exports,
        ),
        interface: { moduleId: id, exports: [] },
      };
      const state = prepareCompileTimeModule(preliminary, (identity) =>
        completed.get(identity.moduleId),
      ).compileTime!;
      const expanded = state.expand(expressions);
      const introduce = (
        node: SExpr,
        kind: ModuleDeclarationKind,
        classification?: string,
        form?: BindingIdentity,
      ): void => {
        const name = scalar(node);
        if (!name || name.includes("__forma_")) return;
        if (bindings.has(name) || imports.has(name) || namespaces.has(name))
          fail(
            id,
            node,
            "module/duplicate-declaration",
            `Duplicate declaration ${name} in ${id}.`,
          );
        if (name.split("/").some((segment) => !segment) || name.includes("."))
          fail(
            id,
            node,
            "module/declaration-name",
            `Module declaration ${name} must have nonempty slash-separated segments and no dots.`,
          );
        const identity = { moduleId: id, declaration: name };
        const binding: ModuleBinding = {
          name,
          identity,
          symbol: bindingSymbol(identity),
          kind,
          constructors: [],
          ...(classification && form
            ? {
                declaration: {
                  classification,
                  form,
                  span: {
                    sourceId: id,
                    startOffset: node.loc.start,
                    endOffset: node.loc.end,
                  },
                },
              }
            : {}),
        };
        bindings.set(name, binding);
        visible.set(name, binding);
        declarationNodes.set(name, node);
      };
      for (const expression of expanded) {
        if (expression._tag !== "List") continue;
        const kind = declarationKinds.get(headSym(expression) ?? "");
        const target =
          kind === "type" && isQualifiedTypeDecl(expression)
            ? expression.items[2]
            : expression.items[1];
        if (kind && target?._tag === "Sym")
          introduce(target, kind);
        const linked = state.forms.get(headSym(expression) ?? "");
        if (linked?.descriptor.surface) {
          const holes = matchFormSyntax(linked.descriptor.surface, expression);
          for (const [hole, type] of linked.descriptor.surface.holes)
            if (
              headSym(type) === "Declares" &&
              type._tag === "List" &&
              holes.get(hole)
            )
              introduce(
                holes.get(hole)!,
                "declaration",
                scalar(type.items[1]),
                linked.identity,
              );
        }
      }
      allowResolved = true;
      expressions = [
        ...expressions.filter((e) => headSym(e) === "macro"),
        ...expanded.map((e) => walk(e)),
      ];
      allowResolved = false;
    }
    for (const e of authored)
      if (headSym(e) === "export" && e._tag === "List") {
        if (e.items.length < 2)
          fail(id, e, "module/directive", "export requires one or more names.");
        for (const n of e.items.slice(1)) {
          const b =
            bindings.get(scalar(n) ?? "") ?? imports.get(scalar(n) ?? "");
          if (!b)
            fail(
              id,
              n,
              "module/missing-export",
              `Cannot export ${scalar(n) ?? "expression"}: no local declaration or named import.`,
            );
          addExport(n, b!);
        }
      }
    const module: ResolvedModule = {
      id,
      source: input.source,
      expressions,
      dependencies,
      bindings,
      imports,
      namespaceImports: [...namespaces.values()].flatMap((m) =>
        m.interface.exports.filter((b) => !laterKinds.has(b.kind)),
      ),
      interface: {
        moduleId: id,
        exports: [...exports.values()].sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        ),
      },
    };
    const prepared = prepareCompileTimeModule(module, (identity) =>
      completed.get(identity.moduleId),
    );
    completed.set(id, prepared);
    active.pop();
    return prepared;
  };
  const root = visit(entry);
  return { entry: root.id, modules: [...completed.values()] };
}

export function resolveModuleGraph(entry: ModuleSource, hostResolver: ModuleResolver, hostCore: ModuleCoreOptions = {}): ModuleGraph {
  const sources = new Map<string, string>();
  try { return resolveModuleGraphUnlocated(entry, hostResolver, hostCore, sources); }
  catch (error) {
    if (!(error instanceof ModuleError)) {
      const diagnostic = diagnosticFromUnknown(error, "typecheck", entry.id);
      // Only translate source failures. Unexpected defects still reach the
      // host's internal/error handler instead of being labelled author errors.
      if (!diagnostic.span || diagnostic.code === "internal/error") throw error;
      error = new ModuleError({ ...diagnostic, message: authorNames(diagnostic.message) });
    }
    const failure = error as ModuleError;
    const locate = diagnosticLocator(id => sources.get(normalizeModuleId(id)));
    throw new ModuleError(locate(failure.diagnostic), failure.related.map(locate));
  }
}
