import { Cause, Effect, Exit } from "effect";
import { ModuleError } from "@forma-language/core/modules";
import { hashSourceText } from "@forma-language/core/source";
import {
  findFormaRoot,
  findPackageJsonRoot,
  loadPreludeFromPackage,
  manifestExtendsNames,
  manifestPreludePaths,
  readFormaManifest,
  readPreludeBundleFile,
  resolveNodeModulesFormaPackage,
  type FormaManifest,
  type LoadedPackagePrelude,
} from "@forma-language/core/node";
import {
  createMemoryPreludeSnapshotCache,
  decompressPreludeSnapshot,
  preludeSnapshotCache,
  setPreludeSnapshotCache,
  type PortablePreludeSnapshot,
  type PreludeBundle,
  type PreludeBundleSource,
} from "@forma-language/core/preludes";
import type { TsLanguageHost } from "../ts-host.js";
import { nodeCliRuntime, type CliRuntimeService } from "./runtime.js";

export interface ExplicitPreludeOptions {
  readonly packageSpec?: string;
  readonly preludePaths: readonly string[];
  readonly preludeBundlePath?: string;
}

export interface OwnPreludeCheckTarget {
  readonly rootDir: string;
  readonly manifest: FormaManifest;
}

export interface ResolvedTestEnvironment {
  readonly envKey: string;
  readonly preludeBundle?: PreludeBundle;
  readonly extraPreludes: readonly PreludeBundleSource[];
  readonly ownPreludeCheck?: OwnPreludeCheckTarget;
}

export interface TestEnvironmentGroup {
  readonly environment: ResolvedTestEnvironment;
  readonly files: string[];
}

interface MutablePreludeEnv {
  preludeBundle?: PreludeBundle | undefined;
  bundlePackageName?: string | undefined;
  extraPreludes: PreludeBundleSource[];
  ownPreludeCheck?: OwnPreludeCheckTarget | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256Hex(text: string): string {
  return hashSourceText(text);
}

function runSyncOrThrow<A, E>(effect: Effect.Effect<A, E>): A {
  const exit = Effect.runSyncExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

function packageJsonDependencyNames(pkgDir: string, runtime: CliRuntimeService): string[] {
  const pkgPath = runtime.path.join(pkgDir, "package.json");
  if (!Effect.runSync(runtime.fs.exists(pkgPath))) return [];
  const readExit = Effect.runSyncExit(runtime.fs.readFileString(pkgPath));
  if (Exit.isFailure(readExit)) return [];
  try {
    const parsed = JSON.parse(readExit.value);
    if (!isRecord(parsed)) return [];
    const names = new Set<string>();
    for (const section of [parsed.dependencies, parsed.devDependencies, parsed.optionalDependencies]) {
      if (!isRecord(section)) continue;
      for (const name of Object.keys(section)) names.add(name);
    }
    return [...names].sort();
  } catch {
    return [];
  }
}

/**
 * Qualify prelude source IDs with their owning package name so multiple
 * dependencies defining identically named files (e.g., `prelude.lisp`) never
 * collide or overwrite each other inside `LanguageSession.preludes`.
 */
export function qualifyPreludeSources(
  pkgName: string,
  sources: readonly PreludeBundleSource[],
): PreludeBundleSource[] {
  const prefix = `${pkgName}/`;
  return sources.map((entry) => ({
    id: entry.id.startsWith(prefix) ? entry.id : `${prefix}${entry.id}`,
    source: entry.source,
  }));
}

function mergeLoadedPackagePrelude(
  env: MutablePreludeEnv,
  pkgName: string,
  loaded: LoadedPackagePrelude,
): void {
  if ("preludeBundle" in loaded) {
    if (env.preludeBundle === undefined && env.extraPreludes.length === 0) {
      env.preludeBundle = loaded.preludeBundle;
      env.bundlePackageName = pkgName;
      return;
    }
    // Combining multiple packages: demote any single-package bundle into
    // package-qualified prelude sources so IDs never collide and all
    // packages' preludes load together in order.
    if (env.preludeBundle !== undefined) {
      const prevPkg = env.bundlePackageName ?? env.preludeBundle.name;
      env.extraPreludes = [
        ...qualifyPreludeSources(prevPkg, env.preludeBundle.preludes),
        ...env.extraPreludes,
      ];
      env.preludeBundle = undefined;
      env.bundlePackageName = undefined;
    }
    env.extraPreludes.push(...qualifyPreludeSources(pkgName, loaded.preludeBundle.preludes));
    return;
  }

  if (env.preludeBundle !== undefined) {
    const prevPkg = env.bundlePackageName ?? env.preludeBundle.name;
    env.extraPreludes = [
      ...qualifyPreludeSources(prevPkg, env.preludeBundle.preludes),
      ...env.extraPreludes,
    ];
    env.preludeBundle = undefined;
    env.bundlePackageName = undefined;
  }
  env.extraPreludes.push(...qualifyPreludeSources(pkgName, loaded.preludes));
}

function computeEnvironmentKey(env: MutablePreludeEnv): string {
  const parts = {
    bundleDigest: env.preludeBundle?.digest ?? null,
    bundlePreludes: (env.preludeBundle?.preludes ?? []).map((p) => [p.id, sha256Hex(p.source)]),
    extraPreludes: env.extraPreludes.map((p) => [p.id, sha256Hex(p.source)]),
    ownPreludeRoot: env.ownPreludeCheck?.rootDir ?? null,
  };
  return sha256Hex(JSON.stringify(parts));
}

function finalizeEnvironment(env: MutablePreludeEnv): ResolvedTestEnvironment {
  return {
    envKey: computeEnvironmentKey(env),
    ...(env.preludeBundle !== undefined ? { preludeBundle: env.preludeBundle } : {}),
    extraPreludes: env.extraPreludes,
    ...(env.ownPreludeCheck !== undefined ? { ownPreludeCheck: env.ownPreludeCheck } : {}),
  };
}

export function resolveExplicitTestEnvironment(
  cwd: string,
  options: ExplicitPreludeOptions,
  runtime: CliRuntimeService = nodeCliRuntime,
): ResolvedTestEnvironment {
  const env: MutablePreludeEnv = { extraPreludes: [] };
  if (options.preludeBundlePath !== undefined) {
    env.preludeBundle = readPreludeBundleFile(runtime.path.resolve(cwd, options.preludeBundlePath));
    env.bundlePackageName = env.preludeBundle.name;
  }
  if (options.packageSpec !== undefined) {
    const candidatePath = runtime.path.resolve(cwd, options.packageSpec);
    if (Effect.runSync(runtime.fs.exists(candidatePath))) {
      const formaRoot = findFormaRoot(
        Effect.runSync(runtime.fs.isDirectory(candidatePath))
          ? candidatePath
          : runtime.path.dirname(candidatePath),
      );
      const pkgName = formaRoot ? readFormaManifest(formaRoot).name : candidatePath;
      mergeLoadedPackagePrelude(env, pkgName, loadPreludeFromPackage(candidatePath));
    } else {
      const resolvedPkg = resolveNodeModulesFormaPackage(options.packageSpec, cwd);
      if (!resolvedPkg) {
        throw new Error(`Could not resolve Forma package "${options.packageSpec}" from ${cwd}.`);
      }
      mergeLoadedPackagePrelude(env, resolvedPkg.name, loadPreludeFromPackage(resolvedPkg.directory));
    }
  }
  for (const p of options.preludePaths) {
    const abs = runtime.path.resolve(cwd, p);
    env.extraPreludes.push({ id: abs, source: runSyncOrThrow(runtime.fs.readFileString(abs)) });
  }
  return finalizeEnvironment(env);
}

export function resolveTestEnvironmentForDir(
  startDir: string,
  runtime: CliRuntimeService = nodeCliRuntime,
): ResolvedTestEnvironment {
  const env: MutablePreludeEnv = { extraPreludes: [] };
  if (runtime.kind !== "node") {
    return finalizeEnvironment(env);
  }

  const formaRoot = findFormaRoot(startDir);
  if (formaRoot !== undefined) {
    const manifest = readFormaManifest(formaRoot);
    if (manifestPreludePaths(manifest.prelude).length > 0) {
      mergeLoadedPackagePrelude(env, manifest.name, loadPreludeFromPackage(formaRoot));
      env.ownPreludeCheck = { rootDir: formaRoot, manifest };
      return finalizeEnvironment(env);
    }
    const extended = manifestExtendsNames(manifest.extends);
    if (extended.length > 0) {
      for (const pkgName of extended) {
        const resolvedPkg = resolveNodeModulesFormaPackage(pkgName, formaRoot);
        if (!resolvedPkg) {
          throw new Error(`Could not resolve extended Forma package "${pkgName}" from ${formaRoot}.`);
        }
        if (manifestPreludePaths(resolvedPkg.manifest.prelude).length > 0) {
          mergeLoadedPackagePrelude(env, resolvedPkg.name, loadPreludeFromPackage(resolvedPkg.directory));
        }
      }
      return finalizeEnvironment(env);
    }
  }

  const pkgRoot = findPackageJsonRoot(startDir);
  if (pkgRoot !== undefined) {
    for (const depName of packageJsonDependencyNames(pkgRoot, runtime)) {
      const resolvedPkg = resolveNodeModulesFormaPackage(depName, pkgRoot);
      if (resolvedPkg && manifestPreludePaths(resolvedPkg.manifest.prelude).length > 0) {
        mergeLoadedPackagePrelude(env, resolvedPkg.name, loadPreludeFromPackage(resolvedPkg.directory));
      }
    }
  }

  return finalizeEnvironment(env);
}

/**
 * Group discovered test files (and explicit target directories) by their
 * resolved package environment so each distinct environment hydrates once,
 * runs its own prelude check, and never leaks into another package.
 *
 * Output order is deterministic and independent of CLI argument order.
 */
export function groupTargetsByTestEnvironment(
  options: {
    readonly cwd: string;
    readonly files: readonly string[];
    readonly explicitPaths: readonly string[];
    readonly explicit: ExplicitPreludeOptions;
  },
  runtime: CliRuntimeService = nodeCliRuntime,
): TestEnvironmentGroup[] {
  const hasExplicit =
    options.explicit.packageSpec !== undefined ||
    options.explicit.preludePaths.length > 0 ||
    options.explicit.preludeBundlePath !== undefined;

  if (hasExplicit) {
    const env = resolveExplicitTestEnvironment(options.cwd, options.explicit, runtime);
    return [{ environment: env, files: [...options.files].sort() }];
  }

  const dirCache = new Map<string, ResolvedTestEnvironment>();
  const resolveCached = (dir: string): ResolvedTestEnvironment => {
    const resolvedDir = runtime.path.resolve(options.cwd, dir);
    let cached = dirCache.get(resolvedDir);
    if (!cached) {
      cached = resolveTestEnvironmentForDir(resolvedDir, runtime);
      dirCache.set(resolvedDir, cached);
    }
    return cached;
  };

  const groups = new Map<string, TestEnvironmentGroup>();
  const ensureGroup = (env: ResolvedTestEnvironment): TestEnvironmentGroup => {
    let group = groups.get(env.envKey);
    if (!group) {
      group = { environment: env, files: [] };
      groups.set(env.envKey, group);
    }
    return group;
  };

  for (const file of options.files) {
    const env = resolveCached(runtime.path.dirname(file));
    ensureGroup(env).files.push(file);
  }

  // Also resolve environments for explicit directory targets (or cwd when no paths
  // were passed) so a prelude package with 0 test files still runs `prelude check`.
  const roots = options.explicitPaths.length > 0 ? options.explicitPaths : [options.cwd];
  for (const rawTarget of roots) {
    const absTarget = runtime.path.resolve(options.cwd, rawTarget);
    const targetDir = Effect.runSync(runtime.fs.isDirectory(absTarget))
      ? absTarget
      : runtime.path.dirname(absTarget);
    const env = resolveCached(targetDir);
    if (env.ownPreludeCheck) {
      ensureGroup(env);
    }
  }

  const sortedGroups = [...groups.values()].sort((a, b) => {
    const aKey = a.environment.ownPreludeCheck?.rootDir ?? a.files[0] ?? a.environment.envKey;
    const bKey = b.environment.ownPreludeCheck?.rootDir ?? b.files[0] ?? b.environment.envKey;
    return aKey < bKey ? -1 : aKey > bKey ? 1 : a.environment.envKey.localeCompare(b.environment.envKey);
  });
  for (const group of sortedGroups) {
    group.files.sort();
  }
  return sortedGroups;
}

export async function prepareBaseSession(
  host: TsLanguageHost,
  env: ResolvedTestEnvironment,
): Promise<{
  readonly sessionId: string;
  readonly hydrated: boolean;
  readonly hydrationCount: number;
  readonly preludeCount: number;
}> {
  const { sessionId } = await host.openSession();
  const bundle = env.preludeBundle;
  const bundlePreludes = bundle?.preludes ?? [];
  let hydrated = false;
  let hydrationCount = 0;

  let preludesToLoad: readonly PreludeBundleSource[] = [...bundlePreludes, ...env.extraPreludes];

  if (bundle !== undefined && bundlePreludes.length > 0 && bundle.snapshotKey !== undefined) {
    let resolvedCombinedSnapshot: PortablePreludeSnapshot | undefined = bundle.combinedSnapshot;
    if (resolvedCombinedSnapshot === undefined && bundle.combinedSnapshotGzip !== undefined) {
      try {
        resolvedCombinedSnapshot = await decompressPreludeSnapshot(bundle.combinedSnapshotGzip);
      } catch {
        resolvedCombinedSnapshot = undefined;
      }
    }
    let resolvedSnapshot: PortablePreludeSnapshot | undefined = bundle.snapshot;
    if (resolvedSnapshot === undefined && bundle.snapshotGzip !== undefined) {
      try {
        resolvedSnapshot = await decompressPreludeSnapshot(bundle.snapshotGzip);
      } catch {
        resolvedSnapshot = undefined;
      }
    }
    let resolvedSessionSnapshot: PortablePreludeSnapshot | undefined = bundle.sessionSnapshot;
    if (resolvedSessionSnapshot === undefined && bundle.sessionSnapshotGzip !== undefined) {
      try {
        resolvedSessionSnapshot = await decompressPreludeSnapshot(bundle.sessionSnapshotGzip);
      } catch {
        resolvedSessionSnapshot = undefined;
      }
    }

    const hydrateWork = async () => {
      if (resolvedCombinedSnapshot !== undefined) {
        return host.hydratePreludeSession({
          sessionId,
          preludes: bundlePreludes,
          snapshotKey: bundle.snapshotKey!,
          combinedSnapshot: resolvedCombinedSnapshot,
        });
      }
      if (resolvedSnapshot !== undefined && resolvedSessionSnapshot !== undefined) {
        const memoryCache = createMemoryPreludeSnapshotCache([[bundle.snapshotKey!, resolvedSnapshot]]);
        const previousCache = preludeSnapshotCache;
        setPreludeSnapshotCache(memoryCache);
        try {
          return await host.hydratePreludeSession({
            sessionId,
            preludes: bundlePreludes,
            snapshotKey: bundle.snapshotKey!,
            sessionSnapshot: resolvedSessionSnapshot,
          });
        } finally {
          setPreludeSnapshotCache(previousCache);
        }
      }
      return { hydrated: false };
    };

    const result = await hydrateWork();
    if (result.hydrated) {
      hydrated = true;
      hydrationCount = 1;
      preludesToLoad = env.extraPreludes;
    }
  }

  for (const prelude of preludesToLoad) {
    const loaded = await host.loadSource({
      sessionId,
      sourceId: prelude.id,
      source: prelude.source,
      kind: "prelude",
    });
    if (loaded.diagnostics.some(d => d.severity === "error")) {
      throw new ModuleError(loaded.diagnostics[0]!, loaded.diagnostics.slice(1));
    }
  }

  return {
    sessionId,
    hydrated,
    hydrationCount,
    preludeCount: bundlePreludes.length + env.extraPreludes.length,
  };
}
