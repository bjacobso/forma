/**
 * Composable Forma prelude packages.
 *
 * A `FormaPreludePackage` pairs an RFC 0020 `forma.json` manifest with
 * browser-safe embedded Lisp sources, bootstrap ordering, optional
 * package dependencies, an optional Effect 4 `Layer`, and an optional
 * target generator. `composePreludePackages` stacks any set of prelude
 * packages into a single bootstrapped prelude, merged Effect layer, and
 * RFC 0020 package table.
 *
 * 100% browser-safe (no `node:*` imports).
 *
 * @module prelude-package
 */

import { Layer } from "effect";
import {
  bootstrapFromSources,
  type BootstrapOptions,
  type BootstrappedPrelude,
} from "./descriptor/bootstrap.js";
import { normalizeModuleId, type ModuleSource } from "./modules/graph.js";
import {
  packageModuleId,
  type ModulePackage,
  type PackageTable,
} from "./modules/packages.js";
import { preludeSources } from "./preludes/sources.generated.js";

// =============================================================================
// Types
// =============================================================================

/** Declarative TypeScript/Effect import target in a Forma manifest. */
export type FormaManifestImport = string | { readonly from: string; readonly named?: boolean };

/** RFC 0020 `forma.json` / `package.json#forma` package manifest (browser-safe). */
export interface FormaManifest {
  readonly name: string;
  readonly version: string;
  readonly exports: Readonly<Record<string, string>>;
  readonly prelude?: string | readonly string[] | undefined;
  readonly diagnostics?: string | undefined;
  readonly preludeBundle?: string | undefined;
  readonly dependencies?: Readonly<Record<string, string>> | undefined;
  readonly imports?: Readonly<Record<string, FormaManifestImport>> | undefined;
}

/** Code or artifact generator exposed by a prelude package. */
export type PreludeGenerator<TGenerated = unknown> = (
  source: string,
  options?: Record<string, unknown>,
) => TGenerated;

/**
 * A self-contained, composable Forma prelude package.
 *
 * Combines RFC 0020 module metadata with embedded Lisp prelude sources,
 * descriptor bootstrap ordering, optional Effect 4 service layers, and
 * optional target code generators.
 */
export interface FormaPreludePackage<TService = never, TGenerated = unknown> {
  readonly name: string;
  readonly slug: string;
  readonly version: string;
  readonly description: string;
  readonly formaManifest: FormaManifest;
  readonly sources: Readonly<Record<string, string>>;
  readonly bootstrapOrder: readonly string[];
  readonly dependsOn?: readonly string[] | undefined;
  readonly layer?: Layer.Layer<TService> | undefined;
  readonly generate?: PreludeGenerator<TGenerated> | undefined;
}

/** RFC 0020 package table entry pairing a manifest with its embedded sources. */
export interface PreludePackageTableEntry {
  readonly manifest: FormaManifest;
  readonly sources: Readonly<Record<string, string>>;
}

/** Extract the service union provided by a tuple/array of prelude packages. */
export type PreludeStackServices<
  TPackages extends readonly FormaPreludePackage[],
> = TPackages[number] extends infer P
  ? P extends FormaPreludePackage<infer TService, unknown>
    ? TService
    : never
  : never;

/** Result of composing one or more `FormaPreludePackage` descriptors. */
export interface ComposedPreludeStack<TService = never> {
  /** Topologically ordered, deduplicated prelude packages. */
  readonly packages: readonly FormaPreludePackage[];
  /** Stacked packages indexed by `slug`. */
  readonly packagesBySlug: Readonly<Record<string, FormaPreludePackage>>;
  /** Stacked packages indexed by `name`. */
  readonly packagesByName: Readonly<Record<string, FormaPreludePackage>>;
  /** Optional `generate` functions indexed by `slug`. */
  readonly generatorsBySlug: Readonly<Record<string, PreludeGenerator>>;
  /** Bootstrapped compiler + domain prelude registries. */
  readonly prelude: BootstrappedPrelude;
  /** Merged Effect 4 `Layer` providing every stacked package's services. */
  readonly layer: Layer.Layer<TService>;
  /** RFC 0020 package table mapping package name -> manifest + source files. */
  readonly packageTable: Readonly<Record<string, PreludePackageTableEntry>>;
  /** RFC 0020 `PackageTable` ready for `@forma-language/core/modules` resolution. */
  readonly modulePackageTable: PackageTable;
  /** In-memory `pkg:<name>/<path>` sources for `sourceModuleResolver`. */
  readonly moduleSources: readonly ModuleSource[];
}

// =============================================================================
// Composition
// =============================================================================

/**
 * Deduplicate, topologically order, and compose a list of prelude packages.
 *
 * 1. Deduplicates packages by `name` (first occurrence wins) and topologically
 *    orders them by `dependsOn`, throwing a clear `Error` on missing
 *    dependencies or dependency cycles.
 * 2. Bootstraps `compiler.lisp` followed by each ordered package's sources in
 *    its `bootstrapOrder` via `bootstrapFromSources`.
 * 3. Merges all non-undefined Effect layers via `Layer.mergeAll` (or
 *    `Layer.empty` when no package supplies a layer).
 * 4. Builds an RFC 0020 `packageTable` (plus `modulePackageTable` and
 *    `moduleSources` for `@forma-language/core/modules`) so Forma modules can import
 *    from stacked prelude packages.
 * 5. Indexes packages and `generate` functions by `slug`.
 */
export function composePreludePackages<
  const TPackages extends readonly FormaPreludePackage[],
>(
  packages: TPackages,
  options: BootstrapOptions = {},
): ComposedPreludeStack<PreludeStackServices<TPackages>> {
  const ordered = orderPreludePackages(packages);

  // 1. Collect bootstrap sources in topological + package bootstrapOrder.
  const bootstrapSources: string[] = [];
  for (const pkg of ordered) {
    for (const file of pkg.bootstrapOrder) {
      const source = pkg.sources[file];
      if (source === undefined) {
        throw new Error(
          `Prelude package "${pkg.name}" lists "${file}" in bootstrapOrder, but it is not present in sources.`,
        );
      }
      bootstrapSources.push(source);
    }
  }

  const compilerSource = preludeSources["compiler.lisp"];
  const [domainSource = "", ...additionalSources] = bootstrapSources;
  const prelude = bootstrapFromSources(
    compilerSource,
    domainSource,
    ...additionalSources,
    options,
  );

  // 2. Merge Effect layers via Layer.mergeAll.
  const layers = ordered
    .map((pkg) => pkg.layer)
    .filter((layer): layer is Layer.Layer<never> => layer !== undefined);
  const layer = (
    layers.length === 0
      ? Layer.empty
      : layers.length === 1
        ? layers[0]!
        : Layer.mergeAll(...(layers as [Layer.Layer<never>, ...Layer.Layer<never>[]]))
  ) as unknown as Layer.Layer<PreludeStackServices<TPackages>>;

  // 3. Build RFC 0020 packageTable, modulePackageTable, and moduleSources.
  const packageTable: Record<string, PreludePackageTableEntry> = {};
  const modulePackages: ModulePackage[] = [];
  const moduleSources: ModuleSource[] = [];
  const seenModuleIds = new Set<string>();

  for (const pkg of ordered) {
    packageTable[pkg.name] = {
      manifest: pkg.formaManifest,
      sources: { ...pkg.sources },
    };

    const manifestDeps = Object.keys(pkg.formaManifest.dependencies ?? {});
    const mergedDeps = [...new Set([...(pkg.dependsOn ?? []), ...manifestDeps])];
    const primaryPrelude = typeof pkg.formaManifest.prelude === "string"
      ? pkg.formaManifest.prelude
      : pkg.formaManifest.prelude?.[0];
    modulePackages.push({
      name: pkg.formaManifest.name,
      version: pkg.formaManifest.version,
      exports: pkg.formaManifest.exports,
      ...(primaryPrelude !== undefined ? { prelude: primaryPrelude } : {}),
      ...(mergedDeps.length > 0 ? { dependencies: mergedDeps } : {}),
    });

    const addModuleSource = (relativePath: string, source: string): void => {
      const id = packageModuleId(pkg.formaManifest.name, relativePath);
      if (seenModuleIds.has(id)) return;
      seenModuleIds.add(id);
      moduleSources.push({ id, source });
    };

    for (const [filePath, source] of Object.entries(pkg.sources)) {
      addModuleSource(filePath, source);
    }

    // Ensure every manifest export path resolves even when `sources` uses short keys (e.g. "elm.lisp" vs "./src/prelude.lisp").
    const sourceEntries = Object.entries(pkg.sources);
    for (const [subpath, exportPath] of Object.entries(pkg.formaManifest.exports)) {
      const normalizedExport = normalizeModuleId(exportPath);
      const exportId = packageModuleId(pkg.formaManifest.name, normalizedExport);
      if (seenModuleIds.has(exportId)) continue;

      const matched = resolveExportSource(normalizedExport, subpath, sourceEntries);
      if (matched !== undefined) {
        addModuleSource(normalizedExport, matched);
      }
    }
  }

  const modulePackageTable: PackageTable = {
    packages: modulePackages,
    dependencies: modulePackages.map((pkg) => pkg.name),
  };

  // 4. Index packages and generate functions by slug (and packages by name).
  const packagesBySlug: Record<string, FormaPreludePackage> = {};
  const packagesByName: Record<string, FormaPreludePackage> = {};
  const generatorsBySlug: Record<string, PreludeGenerator> = {};

  for (const pkg of ordered) {
    packagesBySlug[pkg.slug] = pkg;
    packagesByName[pkg.name] = pkg;
    if (pkg.generate !== undefined) {
      generatorsBySlug[pkg.slug] = pkg.generate;
    }
  }

  return {
    packages: ordered,
    packagesBySlug,
    packagesByName,
    generatorsBySlug,
    prelude,
    layer,
    packageTable,
    modulePackageTable,
    moduleSources,
  };
}

// =============================================================================
// Internal helpers
// =============================================================================

function orderPreludePackages(
  packages: readonly FormaPreludePackage[],
): readonly FormaPreludePackage[] {
  // Deduplicate by package name, preserving first occurrence order.
  const byName = new Map<string, FormaPreludePackage>();
  for (const pkg of packages) {
    if (!byName.has(pkg.name)) {
      byName.set(pkg.name, pkg);
    }
  }

  const ordered: FormaPreludePackage[] = [];
  const state = new Map<string, "visiting" | "visited">();
  const stack: string[] = [];

  const visit = (name: string): void => {
    const current = state.get(name);
    if (current === "visited") return;
    if (current === "visiting") {
      const cycleStart = stack.indexOf(name);
      const cycle = [...stack.slice(cycleStart), name];
      throw new Error(
        `Cyclic dependency detected among prelude packages: ${cycle.join(" -> ")}`,
      );
    }

    const pkg = byName.get(name)!;
    state.set(name, "visiting");
    stack.push(name);

    for (const dep of pkg.dependsOn ?? []) {
      if (!byName.has(dep)) {
        throw new Error(
          `Prelude package "${pkg.name}" depends on unknown package "${dep}".`,
        );
      }
      visit(dep);
    }

    stack.pop();
    state.set(name, "visited");
    ordered.push(pkg);
  };

  for (const name of byName.keys()) {
    visit(name);
  }

  return ordered;
}

function resolveExportSource(
  normalizedExport: string,
  subpath: string,
  sourceEntries: readonly (readonly [string, string])[],
): string | undefined {
  const direct = sourceEntries.find(([key]) => normalizeModuleId(key) === normalizedExport);
  if (direct) return direct[1];

  const exportBase = normalizedExport.split("/").at(-1);
  if (exportBase !== undefined) {
    const byBase = sourceEntries.find(([key]) => key.split("/").at(-1) === exportBase);
    if (byBase) return byBase[1];
  }

  if (subpath === "." && sourceEntries.length === 1) {
    return sourceEntries[0]![1];
  }

  return undefined;
}
