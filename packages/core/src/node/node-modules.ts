/** Upward `node_modules/` discovery for `package.json#forma` packages. */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isEffectLibrary } from "../effect-system/libraries.js";
import type { ModulePackage } from "../modules/packages.js";
import { splitPackageSpecifier } from "../modules/packages.js";
import { parse } from "../reader/parser.js";
import { toSExprMany } from "../reader/to-sexpr.js";
import { headSym } from "../reader/types.js";
import { extractMarkdownProgram, isMarkdownPath } from "../source/markdown.js";
import {
  assertPackageName,
  manifestPreludePaths,
  readFormaManifest,
  validPackageName,
  type FormaManifest,
  type FormaManifestImport,
  type NodePackages,
} from "./package-files.js";

export interface ResolvedNodeModulesPackage {
  readonly name: string;
  readonly directory: string;
  readonly manifest: FormaManifest;
  readonly packageJson: Record<string, unknown>;
}

export interface DiscoverNodeModulesOptions {
  /** Already-resolved packages (e.g. from `vendor/` + `forma.lock`), which take precedence. */
  readonly existing?: NodePackages;
  /** Additional bare package specifiers to resolve upward through `node_modules/`. */
  readonly specifiers?: readonly string[];
  /** Root manifest's own declarative imports (applied with highest precedence). */
  readonly rootImports?: Readonly<Record<string, FormaManifestImport>>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function readPlainPackageJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function packageJsonDependencyNames(pkg: Record<string, unknown>, includeDev: boolean): string[] {
  const sections = includeDev
    ? [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies]
    : [pkg.dependencies, pkg.optionalDependencies];
  const names = new Set<string>();
  for (const section of sections) {
    if (!isRecord(section)) continue;
    for (const name of Object.keys(section)) {
      if (validPackageName(name)) names.add(name);
    }
  }
  return [...names].sort();
}

/** Find the nearest ancestor directory containing a `package.json`. */
export function findPackageJsonRoot(start: string): string | undefined {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * Walk upward from `startDir` looking for `node_modules/<packageName>/package.json`
 * containing a `"forma"` object section. Follows symlinks via `realpathSync`
 * (supporting pnpm workspaces/store) and ignores non-Forma npm packages.
 */
export function resolveNodeModulesFormaPackage(
  packageName: string,
  startDir: string,
): ResolvedNodeModulesPackage | undefined {
  if (!validPackageName(packageName)) return undefined;
  const parts = packageName.split("/");
  for (let dir = resolve(startDir); ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", ...parts);
    const pkgPath = join(candidate, "package.json");
    if (existsSync(pkgPath)) {
      let realDir: string;
      try {
        realDir = realpathSync(candidate);
      } catch (error) {
        if (["ENOENT", "ENOTDIR"].includes(String((error as { code?: string }).code))) {
          if (dirname(dir) === dir) return undefined;
          continue;
        }
        throw error;
      }
      const pkgJson = readPlainPackageJson(join(realDir, "package.json"));
      // Ignore non-Forma npm packages (no plain-object "forma" key).
      if (!pkgJson || !isRecord(pkgJson.forma)) return undefined;
      const manifest = readFormaManifest(realDir);
      assertPackageName(packageName, manifest);
      return { name: packageName, directory: realDir, manifest, packageJson: pkgJson };
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/** Merge declarative `imports` maps in order (later entries override earlier ones). */
export function collectDeclarativeImports(
  maps: readonly (Readonly<Record<string, FormaManifestImport>> | undefined)[],
): Readonly<Record<string, FormaManifestImport>> {
  const merged = new Map<string, FormaManifestImport>();
  for (const map of maps) {
    if (!map) continue;
    for (const [key, value] of Object.entries(map)) {
      merged.set(key, value);
    }
  }
  const result: Record<string, FormaManifestImport> = Object.create(null);
  for (const key of [...merged.keys()].sort()) {
    result[key] = merged.get(key)!;
  }
  return result;
}

/** Extract bare package names referenced by `(import ...)` or `(export-from ...)` in a source file. */
export function extractBareImportSpecifiers(source: string, sourceId = "<source>"): readonly string[] {
  const code = isMarkdownPath(sourceId) ? extractMarkdownProgram(source, sourceId).code : source;
  const parsed = parse(code);
  if (parsed.errors.length > 0) return [];
  const names = new Set<string>();
  for (const expr of toSExprMany(parsed.redTree)) {
    if (expr._tag !== "List") continue;
    const head = headSym(expr);
    if (head !== "import" && head !== "export-from") continue;
    const specNode = expr.items[1];
    if (specNode?._tag !== "Str") continue;
    const spec = specNode.value;
    if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("forma:") || isEffectLibrary(spec)) {
      continue;
    }
    const split = splitPackageSpecifier(spec);
    if (split) names.add(split.name);
  }
  return [...names].sort();
}

/** Read bare package specifiers from a source file on disk, returning `[]` if unreadable. */
export function readEntryBareSpecifiers(entryPath: string): readonly string[] {
  try {
    if (!statSync(entryPath).isFile()) return [];
    return extractBareImportSpecifiers(readFileSync(entryPath, "utf8"), entryPath);
  } catch {
    return [];
  }
}

export interface DiscoveredNodePackages extends NodePackages {
  readonly imports: Readonly<Record<string, FormaManifestImport>>;
}

/**
 * Discover `package.json#forma` packages in `node_modules/` starting from `root`,
 * merging them behind any `existing` (e.g. `vendor/` + `forma.lock`) packages.
 */
export function discoverNodeModulesPackages(
  root: string,
  options: DiscoverNodeModulesOptions = {},
): DiscoveredNodePackages {
  const resolvedRoot = resolve(root);
  const existing = options.existing;
  const packages = new Map<string, ModulePackage>(
    (existing?.table.packages ?? []).map((pkg) => [pkg.name, pkg]),
  );
  const directories = new Map<string, string>(existing?.directories ?? []);
  const topLevelDeps = new Set<string>(existing?.table.dependencies ?? []);
  const discoveredManifests = new Map<string, FormaManifest>();

  const seedNames = new Set<string>();
  const rootPkg = readPlainPackageJson(join(resolvedRoot, "package.json"));
  if (rootPkg) {
    for (const name of packageJsonDependencyNames(rootPkg, true)) {
      seedNames.add(name);
    }
  }
  for (const spec of options.specifiers ?? []) {
    const parsed = splitPackageSpecifier(spec);
    if (parsed) seedNames.add(parsed.name);
  }

  const visit = (name: string, fromDir: string): boolean => {
    // Explicit vendor/ + forma.lock packages take precedence over node_modules/.
    if (packages.has(name)) return true;
    const resolved =
      resolveNodeModulesFormaPackage(name, fromDir) ??
      (fromDir !== resolvedRoot ? resolveNodeModulesFormaPackage(name, resolvedRoot) : undefined);
    if (!resolved) return false;

    directories.set(name, resolved.directory);
    discoveredManifests.set(name, resolved.manifest);
    const primaryPrelude = manifestPreludePaths(resolved.manifest.prelude)[0];
    // Reserve slot before recursing to handle cyclic npm dependencies gracefully.
    packages.set(name, {
      name,
      ...(resolved.manifest.version ? { version: resolved.manifest.version } : {}),
      exports: resolved.manifest.exports,
      ...(primaryPrelude ? { prelude: primaryPrelude } : {}),
      dependencies: [],
    });

    const transitiveCandidates = new Set<string>([
      ...Object.keys(resolved.manifest.dependencies ?? {}),
      ...packageJsonDependencyNames(resolved.packageJson, false),
    ]);
    const resolvedDeps: string[] = [];
    for (const dep of [...transitiveCandidates].sort()) {
      if (visit(dep, resolved.directory)) {
        resolvedDeps.push(dep);
      }
    }
    packages.set(name, {
      name,
      ...(resolved.manifest.version ? { version: resolved.manifest.version } : {}),
      exports: resolved.manifest.exports,
      ...(primaryPrelude ? { prelude: primaryPrelude } : {}),
      dependencies: resolvedDeps,
    });
    return true;
  };

  for (const name of [...seedNames].sort()) {
    if (visit(name, resolvedRoot)) {
      topLevelDeps.add(name);
    }
  }

  const discoveredImports = [...discoveredManifests.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, manifest]) => manifest.imports);
  const imports = collectDeclarativeImports([
    ...discoveredImports,
    existing?.imports,
    options.rootImports,
  ]);

  return {
    table: {
      packages: [...packages.values()].sort((a, b) => (a.name < b.name ? -1 : 1)),
      dependencies: [...topLevelDeps].sort(),
    },
    directories,
    imports,
  };
}
