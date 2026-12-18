/** Node-only helpers; browser entry points do not import this module. */
export { enablePreludeCache } from "./node/prelude-cache.js";
import { readFileSync } from "node:fs";
import {
  bootstrapFromSources,
  type BootstrapOptions,
  type BootstrappedPrelude,
} from "./descriptor/bootstrap.js";

/** Bootstrap descriptors from files, with the same options as source bootstrapping. */
export function bootstrapFromFiles(
  compilerPath: string,
  domainPath: string,
  ...additionalPathsAndOptions: readonly (string | BootstrapOptions)[]
): BootstrappedPrelude {
  return bootstrapFromSources(
    readFileSync(compilerPath, "utf-8"),
    readFileSync(domainPath, "utf-8"),
    ...additionalPathsAndOptions.map((input) =>
      typeof input === "string" ? readFileSync(input, "utf-8") : input,
    ),
  );
}

import { readdirSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import {
  relativeModuleId,
  resolveModuleGraph,
  type ModuleGraph,
  type ModuleResolver,
} from "./modules/graph.js";
import {
  packageOfModule,
  PACKAGE_ID_PREFIX,
} from "./modules/packages.js";
/** Relative file imports between files outside installed packages. */
export const fileModuleResolver: ModuleResolver = Object.assign(
  (specifier: string, importer: string) => {
    if (!specifier.startsWith("./") && !specifier.startsWith("../"))
      return undefined;
    try {
      const id = realpathSync(resolve(dirname(importer), specifier));
      return { id, source: readFileSync(id, "utf8") };
    } catch (error) {
      if (
        ["ENOENT", "ENOTDIR"].includes(String((error as { code?: string }).code))
      )
        return undefined;
      throw error;
    }
  },
  {
    listSiblings(importer: string, specifier?: string): readonly string[] {
      const prefix = specifier && specifier.includes("/")
        ? specifier.slice(0, specifier.lastIndexOf("/") + 1)
        : "./";
      const targetDir = specifier
        ? dirname(resolve(dirname(importer), specifier))
        : dirname(importer);
      try {
        const importerReal = realpathSync(importer);
        return readdirSync(targetDir)
          .filter((name) => name.endsWith(".lisp"))
          .filter((name) => {
            try { return realpathSync(resolve(targetDir, name)) !== importerReal; }
            catch { return true; }
          })
          .map((name) => `${prefix}${name}`)
          .sort();
      } catch {
        return [];
      }
    },
  },
);

export {
  findFormaRoot,
  hasFormaManifest,
  manifestExtendsNames,
  manifestPreludePaths,
  readFormaLock,
  readFormaManifest,
  readVendoredPackages,
} from "./node/package-files.js";
export type { FormaManifest, FormaManifestImport, FormaLock, LockedPackage, NodePackages } from "./node/package-files.js";
export {
  collectDeclarativeImports,
  discoverNodeModulesPackages,
  extractBareImportSpecifiers,
  findPackageJsonRoot,
  resolveNodeModulesFormaPackage,
  type DiscoveredNodePackages,
  type DiscoverNodeModulesOptions,
  type ResolvedNodeModulesPackage,
} from "./node/node-modules.js";
import { findFormaRoot, packageError, readFormaManifest, readVendoredPackages, type NodePackages } from "./node/package-files.js";
import {
  discoverNodeModulesPackages,
  findPackageJsonRoot,
  readEntryBareSpecifiers,
  type DiscoveredNodePackages,
} from "./node/node-modules.js";

/**
 * Read and verify the nearest Forma project's vendored dependency closure,
 * merged with `package.json#forma` packages discovered in `node_modules/`.
 * Explicit `forma.dependencies` (`vendor/` + `forma.lock`) always take precedence.
 * No network.
 */
export function readNodePackages(
  entryPath: string,
  options: { readonly specifiers?: readonly string[] } = {},
): DiscoveredNodePackages | undefined {
  const realEntry = realpathSync(entryPath);
  const entryDir = dirname(realEntry);
  const entrySpecifiers = options.specifiers ?? readEntryBareSpecifiers(realEntry);
  const formaRoot = findFormaRoot(entryDir);
  if (formaRoot !== undefined) {
    const vendored = readVendoredPackages(formaRoot);
    const rootManifest = readFormaManifest(formaRoot);
    return discoverNodeModulesPackages(formaRoot, {
      existing: vendored,
      specifiers: entrySpecifiers,
      ...(rootManifest.imports ? { rootImports: rootManifest.imports } : {}),
    });
  }
  const pkgRoot = findPackageJsonRoot(entryDir);
  const discovered = discoverNodeModulesPackages(pkgRoot ?? entryDir, {
    specifiers: entrySpecifiers,
  });
  return discovered.table.packages.length > 0 ? discovered : undefined;
}

/** Relative imports between files, and files inside installed packages by `pkg:` ID. */
export function nodeModuleResolver(packages: NodePackages | undefined): ModuleResolver {
  return Object.assign(
    (specifier: string, importer: string) => {
      if (!importer.startsWith(PACKAGE_ID_PREFIX) || !packages) return fileModuleResolver(specifier, importer);
      const id = relativeModuleId(specifier, importer);
      const name = packageOfModule(id);
      const directory = name === undefined ? undefined : packages.directories.get(name);
      if (name === undefined || directory === undefined) return undefined;
      const path = resolve(directory, id.slice(PACKAGE_ID_PREFIX.length + name.length + 1));
      if (path !== directory && !path.startsWith(directory + sep)) return undefined;
      try {
        if (!realpathSync(path).startsWith(directory + sep))
          return packageError("package-integrity", `${path} leaves its package directory.`);
        return { id, source: readFileSync(path, "utf8") };
      } catch (error) {
        if (["ENOENT", "ENOTDIR", "EISDIR"].includes(String((error as { code?: string }).code))) return undefined;
        throw error;
      }
    },
    {
      listSiblings(importer: string, specifier?: string): readonly string[] {
        if (!importer.startsWith(PACKAGE_ID_PREFIX) || !packages) {
          return fileModuleResolver.listSiblings?.(importer, specifier) ?? [];
        }
        return [];
      },
    },
  );
}

export { nodeFileResolver, type NodeFileResolver } from "./node/files.js";

/** The directory `File` paths must stay inside: the nearest Forma project, else package, else the entry's directory. */
export function projectRoot(entryPath: string): string {
  const entryDir = dirname(realpathSync(entryPath));
  return findFormaRoot(entryDir) ?? findPackageJsonRoot(entryDir) ?? entryDir;
}

/** Resolve the graph of a file, with the Forma packages its package depends on. */
export function readModuleGraph(entryPath: string): ModuleGraph {
  const id = realpathSync(entryPath);
  const packages = readNodePackages(id);
  return resolveModuleGraph(
    { id, source: readFileSync(id, "utf8") },
    nodeModuleResolver(packages),
    packages ? { packages: packages.table } : {},
  );
}

export { managePackages, verifyPackages } from "./node/package-manager.js";
export type { PackageCommand, PackageCommandOptions } from "./node/package-manager.js";
export { gitSource, defaultPackageFetcher } from "./node/package-fetch.js";
export type { GitSource, PackageFetcher } from "./node/package-fetch.js";
export {
  DEFAULT_SNAPSHOT_STORE_RELATIVE_DIR,
  FileSnapshotBackend,
  openNodeTransactionalStore,
  type NodeTransactionalStoreOptions,
} from "./node/snapshot-store.js";
export {
  DEFAULT_STORE_RELATIVE_DIR,
  FileEvidenceBackend,
  openNodeEvidenceCache,
  type NodeEvidenceCacheOptions,
} from "./node/evidence-store.js";
export {
  EvidenceCache,
  cachedTypecheck,
  type EvidenceCacheStats,
  type TypecheckEvidencePayload,
} from "./store/evidence-cache.js";
export {
  computeInputDigest,
  computeToolchainDigest,
  defaultTypecheckToolchain,
} from "./store/toolchain-digest.js";
export {
  buildPreludeBundle,
  loadPreludeFromPackage,
  readPreludeBundleFile,
  renderPreludeBundleGzip,
  renderPreludeBundleModule,
  PreludeBundleError,
  type BuildPreludeBundleOptions,
  type LoadedPackagePrelude,
  type PreludeBundleModuleFormat,
  type RenderPreludeBundleOptions,
} from "./node/bundle-prelude.js";
export { assertBuilderParity, type BuilderParityCase } from "./node/builder-parity.js";
export { generateBuilderParityCases, type BuilderExampleOptions, type GeneratedBuilderCase } from "./node/builder-examples.js";
export {
  verifyEffectSdk, type EffectSdkParityOptions, type EffectSdkParityCase,
  type EffectSdkParityReport, type EffectSdkExpressionAdapter, type EffectSdkRejection,
} from "./node/effect-sdk-parity.js";
export { migrateOptionalFields } from "./node/migrate-optional.js";
