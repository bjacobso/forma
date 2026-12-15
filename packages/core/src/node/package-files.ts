/** Filesystem boundary for vendored packages. This module never fetches. */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { JsonValue } from "../artifact/artifact.js";
import { canonicalJson } from "../artifact/canonical-json.js";
import { ModuleError } from "../modules/graph.js";
import { packageTableErrors, splitPackageSpecifier, type ModulePackage, type PackageTable } from "../modules/packages.js";
import { sha256 } from "../source/sha256.js";
import { retiredExtensionDiagnostic } from "../modules/retired-extension.js";

export type FormaManifestImport = string | { readonly from: string; readonly named?: boolean };

export interface FormaManifest {
  readonly name: string;
  readonly version?: string;
  readonly exports: Readonly<Record<string, string>>;
  readonly prelude?: string | readonly string[];
  readonly extends?: string | readonly string[];
  readonly diagnostics?: string;
  readonly preludeBundle?: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly imports?: Readonly<Record<string, FormaManifestImport>>;
}
export function manifestPreludePaths(prelude: FormaManifest["prelude"]): readonly string[] {
  if (prelude === undefined) return [];
  return typeof prelude === "string" ? [prelude] : prelude;
}
export function manifestExtendsNames(ext: FormaManifest["extends"]): readonly string[] {
  if (ext === undefined) return [];
  return typeof ext === "string" ? [ext] : ext;
}
export interface LockedPackage {
  readonly source: string;
  readonly resolved: string;
  /** Full git commit, or null for a live relative directory. */
  readonly commit: string | null;
  readonly files: Readonly<Record<string, string>>;
}
export interface FormaLock {
  readonly version: 1;
  readonly manifest: string;
  readonly packages: Readonly<Record<string, LockedPackage>>;
}
export interface NodePackages {
  readonly table: PackageTable;
  readonly directories: ReadonlyMap<string, string>;
  /** Declarative TypeScript/Effect imports merged from resolved package manifests. */
  readonly imports?: Readonly<Record<string, FormaManifestImport>>;
}
export function packageError(code: string, message: string): never {
  throw new ModuleError({ code: `module/${code}`, severity: "error", phase: "typecheck", message });
}
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (value: unknown): value is Record<string, string> =>
  record(value) && Object.values(value).every(v => typeof v === "string");
const validIdentifier = (name: string): boolean =>
  /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(name);
const validImportSpec = (value: unknown): value is FormaManifestImport =>
  (typeof value === "string" && value.length > 0) ||
  (record(value) && typeof value.from === "string" && value.from.length > 0 &&
    (value.named === undefined || typeof value.named === "boolean") &&
    Object.keys(value).every(k => k === "from" || k === "named"));
const validImports = (value: unknown): value is Record<string, FormaManifestImport> =>
  record(value) && Object.entries(value).every(([name, spec]) => validIdentifier(name) && validImportSpec(spec));
const validPrelude = (value: unknown): value is string | readonly string[] =>
  typeof value === "string" ||
  (Array.isArray(value) && value.length > 0 && value.every(v => typeof v === "string"));
const validExtends = (value: unknown): value is string | readonly string[] =>
  (typeof value === "string" && validPackageName(value)) ||
  (Array.isArray(value) && value.length > 0 && value.every(v => typeof v === "string" && validPackageName(v)));
export function validPackageName(name: string): boolean {
  const parsed = splitPackageSpecifier(name);
  return parsed?.name === name && parsed.subpath === ".";
}
export function readPackageJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { return packageError("package-manifest", `Cannot read ${path}: ${String(error)}`); }
}
type ManifestLocation =
  | { readonly kind: "forma.json"; readonly path: string }
  | { readonly kind: "package.json"; readonly path: string; readonly packageJson: Record<string, unknown> };
function hasPackageJsonForma(directory: string): boolean {
  const pkgPath = join(directory, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
    return record(parsed) && record(parsed.forma);
  } catch {
    return false;
  }
}
export function hasFormaManifest(directory: string): boolean {
  return existsSync(join(directory, "forma.json")) || hasPackageJsonForma(directory);
}
function resolveManifestLocation(directory: string): ManifestLocation {
  const formaPath = join(directory, "forma.json");
  const pkgPath = join(directory, "package.json");
  const hasFormaJson = existsSync(formaPath);
  const hasPkgJson = existsSync(pkgPath);
  if (hasFormaJson) {
    if (hasPkgJson) {
      let parsed: unknown;
      try { parsed = JSON.parse(readFileSync(pkgPath, "utf8")); }
      catch { /* Unrelated malformed package.json does not affect standalone forma.json. */ }
      if (record(parsed) && Object.hasOwn(parsed, "forma") && parsed.forma !== undefined) {
        return packageError("package-manifest", `Ambiguous Forma manifest in ${directory}: both forma.json and package.json with a "forma" key exist; keep only one.`);
      }
    }
    return { kind: "forma.json", path: formaPath };
  }
  if (hasPkgJson) {
    const parsed = readPackageJson(pkgPath);
    if (record(parsed) && Object.hasOwn(parsed, "forma") && parsed.forma !== undefined) {
      return { kind: "package.json", path: pkgPath, packageJson: parsed };
    }
    return packageError("package-manifest", `No forma.json or package.json "forma" section found in ${directory}.`);
  }
  return packageError("package-manifest", `Cannot read ${formaPath}: no forma.json or package.json found.`);
}
function extractPackageJsonForma(pkg: Record<string, unknown>, label: string): Record<string, unknown> {
  const forma = pkg.forma;
  if (!record(forma))
    return packageError("package-manifest", `Invalid package.json "forma" section in ${label}; expected an object.`);
  if (pkg.name !== undefined && typeof pkg.name !== "string")
    return packageError("package-manifest", `Invalid package.json "name" in ${label}; expected a string.`);
  if (forma.name !== undefined && typeof forma.name !== "string")
    return packageError("package-manifest", `Invalid package.json "forma.name" in ${label}; expected a string.`);
  if (pkg.name !== undefined && forma.name !== undefined && forma.name !== pkg.name)
    return packageError("package-manifest", `In ${label}, package.json "forma.name" (${forma.name}) disagrees with top-level "name" (${pkg.name}).`);
  if (pkg.version !== undefined && typeof pkg.version !== "string")
    return packageError("package-manifest", `Invalid package.json "version" in ${label}; expected a string.`);
  if (forma.version !== undefined && typeof forma.version !== "string")
    return packageError("package-manifest", `Invalid package.json "forma.version" in ${label}; expected a string.`);
  if (pkg.version !== undefined && forma.version !== undefined && forma.version !== pkg.version)
    return packageError("package-manifest", `In ${label}, package.json "forma.version" (${forma.version}) disagrees with top-level "version" (${pkg.version}).`);
  const name = pkg.name ?? forma.name;
  const version = pkg.version ?? forma.version;
  return {
    ...forma,
    ...(name !== undefined ? { name } : {}),
    ...(version !== undefined ? { version } : {}),
  };
}
const hashFormaSection = (pkg: Record<string, unknown>, label: string): string =>
  sha256(canonicalJson(JSON.parse(JSON.stringify(extractPackageJsonForma(pkg, label))) as JsonValue));
export function hashFormaManifestContent(kind: "forma.json" | "package.json", text: string, label: string = kind): string {
  if (kind === "forma.json") return sha256(text);
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch (error) { return packageError("package-manifest", `Cannot parse ${label}: ${String(error)}`); }
  if (!record(parsed)) return packageError("package-manifest", `Invalid package.json in ${label}.`);
  return hashFormaSection(parsed, label);
}
export function hashFormaManifest(directory: string): string {
  const location = resolveManifestLocation(directory);
  if (location.kind === "forma.json") return sha256(readFileSync(location.path, "utf8"));
  return hashFormaSection(location.packageJson, directory);
}
export function readFormaManifest(directory: string): FormaManifest {
  const location = resolveManifestLocation(directory);
  const value = location.kind === "forma.json"
    ? readPackageJson(location.path)
    : extractPackageJsonForma(location.packageJson, directory);
  const rawExports = record(value)
    ? (location.kind === "package.json" && value.exports === undefined ? {} : value.exports)
    : undefined;
  if (!record(value) || typeof value.name !== "string" || !validPackageName(value.name) ||
      !strings(rawExports) || (value.version !== undefined && typeof value.version !== "string") ||
      (value.prelude !== undefined && !validPrelude(value.prelude)) ||
      (value.extends !== undefined && !validExtends(value.extends)) ||
      (value.diagnostics !== undefined && typeof value.diagnostics !== "string") ||
      (value.preludeBundle !== undefined && typeof value.preludeBundle !== "string") ||
      (value.dependencies !== undefined && (!strings(value.dependencies) ||
        Object.entries(value.dependencies).some(([name, spec]) => !validPackageName(name) || !spec))) ||
      (value.imports !== undefined && !validImports(value.imports)))
    return packageError("package-manifest", `Invalid ${location.kind} in ${directory}; expected name, exports, and optional version, prelude, extends, diagnostics, preludeBundle, dependencies, imports.`);
  const manifest: FormaManifest = {
    name: value.name,
    ...(value.version !== undefined ? { version: value.version } : {}),
    exports: rawExports,
    ...(value.prelude !== undefined ? { prelude: Array.isArray(value.prelude) ? [...value.prelude] : value.prelude } : {}),
    ...(value.extends !== undefined ? { extends: Array.isArray(value.extends) ? [...value.extends] : value.extends } : {}),
    ...(value.diagnostics !== undefined ? { diagnostics: value.diagnostics } : {}),
    ...(value.preludeBundle !== undefined ? { preludeBundle: value.preludeBundle } : {}),
    ...(value.dependencies !== undefined ? { dependencies: value.dependencies } : {}),
    ...(value.imports !== undefined ? { imports: value.imports } : {}),
  };
  const preludePaths = manifestPreludePaths(manifest.prelude);
  const primaryPrelude = preludePaths[0];
  const errors = packageTableErrors({
    packages: [{
      name: manifest.name,
      ...(manifest.version !== undefined ? { version: manifest.version } : {}),
      exports: manifest.exports,
      ...(primaryPrelude !== undefined ? { prelude: primaryPrelude } : {}),
      dependencies: Object.keys(manifest.dependencies ?? {}),
    }],
  });
  if (errors.length) return packageError("package-manifest", errors.join(" "));
  for (const path of [...Object.values(manifest.exports), ...preludePaths]) {
    if (path.endsWith(".forma")) {
      const sourceId = location.path;
      const text = readFileSync(sourceId, "utf8");
      // Locate the export/prelude value, including JSON escapes. The same path
      // may also occur as a dependency source, which must not receive this edit.
      const baseDepth = location.kind === "forma.json" ? 1 : 2;
      let depth = 0, topField = "", field = "";
      const token = [...text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/g)].find(match => {
        const raw = match[0];
        if (raw === "{" || raw === "[") { depth++; return false; }
        if (raw === "}" || raw === "]") { depth--; return false; }
        const key = /^\s*:/.test(text.slice(match.index + raw.length));
        if (depth === 1 && key) {
          topField = JSON.parse(raw);
          if (location.kind === "forma.json") field = topField;
        } else if (location.kind === "package.json" && depth === 2 && topField === "forma" && key) {
          field = JSON.parse(raw);
        }
        return (location.kind === "forma.json" || topField === "forma") && !key && JSON.parse(raw) === path &&
          ((depth === baseDepth || depth === baseDepth + 1) && field === "prelude" || depth === baseDepth + 1 && field === "exports");
      });
      if (token) throw new ModuleError(retiredExtensionDiagnostic(path, {
        sourceId, startOffset: token.index, endOffset: token.index + token[0].length,
      }));
    }
    if (!safeFile(path.replace(/^\.\//, "")) || !path.endsWith(".lisp"))
      return packageError("package-manifest", `${manifest.name}: exports and prelude must name .lisp files inside the package.`);
  }
  if (manifest.diagnostics !== undefined && (!safeFile(manifest.diagnostics.replace(/^\.\//, "")) || !manifest.diagnostics.endsWith(".json")))
    return packageError("package-manifest", `${manifest.name}: diagnostics must name a .json file inside the package.`);
  if (manifest.preludeBundle !== undefined && (!safeFile(manifest.preludeBundle.replace(/^\.\//, "")) || !/\.(json|json\.gz|mjs|ts)$/.test(manifest.preludeBundle)))
    return packageError("package-manifest", `${manifest.name}: preludeBundle must name a .json, .json.gz, .mjs, or .ts file inside the package.`);
  return manifest;
}
export function findFormaRoot(start: string): string | undefined {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    if (hasFormaManifest(dir)) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}
export const isLocalSpec = (spec: string): boolean => spec.startsWith("./") || spec.startsWith("../");
export function safeFile(path: string): boolean {
  return !!path && !path.includes("\\") && !path.includes("\0") &&
    path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}
function hashPackageFile(path: string): string {
  try {
    // Reject invalid UTF-8 rather than hashing replacement characters. The
    // existing text SHA-256 then hashes exactly the bytes committed to vendor.
    return sha256(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path)));
  } catch (error) { return packageError("package-integrity", `Cannot hash UTF-8 package file ${path}: ${String(error)}`); }
}
/** No symlinks: neither hashing nor resolution may read outside a package. */
export function packageFiles(directory: string, vendored = false): Record<string, string> {
  const files: Record<string, string> = Object.create(null);
  const includePackageJson = !vendored && !existsSync(join(directory, "forma.json")) && hasPackageJsonForma(directory);
  const visit = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      if (!vendored && ([".git", "node_modules", "vendor"].includes(entry.name) || entry.name.startsWith(".forma-stage-"))) continue;
      const path = prefix + entry.name;
      if (entry.isSymbolicLink()) return packageError("package-integrity", `Symlink ${join(dir, entry.name)} is not a package file.`);
      if (entry.isDirectory()) visit(join(dir, entry.name), path + "/");
      else if (entry.isFile() && (vendored || path === "forma.json" || (includePackageJson && path === "package.json") || path.endsWith(".lisp")))
        files[path] = hashPackageFile(join(directory, path));
      else if (vendored) return packageError("package-integrity", `Unsupported file ${path}.`);
    }
  };
  visit(directory, "");
  return files;
}
export function readFormaLock(root: string): FormaLock {
  if (!existsSync(join(root, "forma.lock"))) return packageError("package-stale", "Missing forma.lock; materialize dependencies before compiling.");
  const value = readPackageJson(join(root, "forma.lock"));
  if (!record(value) || value.version !== 1 || typeof value.manifest !== "string" || !record(value.packages))
    return packageError("package-stale", "Invalid forma.lock format.");
  for (const [name, pkg] of Object.entries(value.packages)) {
    if (!validPackageName(name) || !record(pkg) || typeof pkg.source !== "string" ||
        typeof pkg.resolved !== "string" || !(pkg.commit === null || (typeof pkg.commit === "string" && /^[a-f0-9]{40,64}$/.test(pkg.commit))) ||
        !strings(pkg.files) || (!Object.hasOwn(pkg.files, "forma.json") && !Object.hasOwn(pkg.files, "package.json")) ||
        Object.entries(pkg.files).some(([file, hash]) => !safeFile(file) || !/^[a-f0-9]{64}$/.test(hash)))
      return packageError("package-stale", `Invalid lock entry for ${name}.`);
  }
  return value as unknown as FormaLock;
}
export function assertPackageName(name: string, manifest: FormaManifest): void {
  if (manifest.name !== name) packageError("package-name", `Dependency ${name} declares name ${manifest.name} in manifest.`);
}
/** Verify the entire closure, including unimported files, before returning a table. */
export function readVendoredPackages(root: string): NodePackages {
  const manifest = readFormaManifest(root);
  const dependencies = Object.keys(manifest.dependencies ?? {}).sort();
  if (!existsSync(join(root, "forma.lock")) && dependencies.length === 0) {
    if (existsSync(join(root, "vendor")) && Object.keys(packageFiles(join(root, "vendor"), true)).length)
      return packageError("package-stale", "Vendor files exist without forma.lock.");
    return { table: { packages: [], dependencies }, directories: new Map(), imports: manifest.imports ? { ...manifest.imports } : {} };
  }
  const lock = readFormaLock(root);
  if (lock.manifest !== hashFormaManifest(root))
    return packageError("package-stale", "Forma manifest has changed since forma.lock was written; update dependencies.");
  const directories = new Map<string, string>();
  const packages = new Map<string, ModulePackage>();
  const manifests = new Map<string, FormaManifest>();
  const visit = (name: string, spec: string, from: string) => {
    const locked = Object.hasOwn(lock.packages, name) ? lock.packages[name] : undefined;
    if (!locked) return packageError("package-stale", `Missing lock entry for ${name}.`);
    if (!(isLocalSpec(locked.source) && isLocalSpec(spec)) && !sourceSatisfies(locked.source, spec)) return packageError("package-stale", `${name}: ${spec} is not satisfied by locked source ${locked.source}.`);
    if (isLocalSpec(locked.source) ? locked.commit !== null || locked.resolved !== "local" : locked.commit === null || locked.resolved !== sourceParts(locked.source).ref)
      return packageError("package-stale", `Inconsistent source provenance for ${name}.`);
    const directory = isLocalSpec(locked.source) ? resolve(from, spec) : join(root, "vendor", ...name.split("/"));
    if (directories.has(name)) {
      if (isLocalSpec(spec) && directories.get(name) !== realpathSync(resolve(from, spec)))
        return packageError("package-version-conflict", `${name} refers to different local directories.`);
      return;
    }
    // Reject symlinks in the path to a vendored package as well as its contents.
    if (!isLocalSpec(locked.source)) {
      let path = root;
      for (const part of ["vendor", ...name.split("/")]) {
        path = join(path, part);
        if (!existsSync(path) || lstatSync(path).isSymbolicLink())
          return packageError("package-integrity", `Missing or symlinked vendor directory ${path}.`);
      }
    }
    if (!existsSync(directory)) return packageError("package-integrity", `Missing package directory ${directory}.`);
    const actual = packageFiles(directory, !isLocalSpec(locked.source));
    for (const file of [...new Set([...Object.keys(actual), ...Object.keys(locked.files)])].sort()) {
      if (actual[file] !== locked.files[file])
        return packageError("package-integrity", `${name}/${file} is missing, extra, or edited relative to forma.lock.`);
    }
    const pkg = readFormaManifest(directory);
    assertPackageName(name, pkg);
    directories.set(name, realpathSync(directory));
    manifests.set(name, pkg);
    const pkgPrimaryPrelude = manifestPreludePaths(pkg.prelude)[0];
    packages.set(name, { name, ...(pkg.version ? { version: pkg.version } : {}), exports: pkg.exports,
      ...(pkgPrimaryPrelude ? { prelude: pkgPrimaryPrelude } : {}), dependencies: Object.keys(pkg.dependencies ?? {}).sort() });
    for (const [dependency, source] of Object.entries(pkg.dependencies ?? {}).sort()) visit(dependency, source, directory);
  };
  for (const name of dependencies) visit(name, manifest.dependencies![name]!, root);
  if (Object.keys(lock.packages).some(name => !packages.has(name)))
    return packageError("package-stale", "forma.lock contains unreachable packages; update dependencies.");
  // Also reject files and directories belonging to packages absent from the lock.
  const vendor = join(root, "vendor");
  if (existsSync(vendor)) {
    const expected = new Set([...directories].filter(([name]) => !isLocalSpec(lock.packages[name]!.source))
      .flatMap(([name]) => Object.keys(lock.packages[name]!.files).map(file => `${name}/${file}`)));
    for (const file of Object.keys(packageFiles(vendor, true))) {
      if (!expected.has(file)) return packageError("package-integrity", `Extra vendored file ${file}.`);
    }
  }
  const imports: Record<string, FormaManifestImport> = Object.create(null);
  for (const [, pkg] of [...manifests.entries()].sort(([a], [b]) => a < b ? -1 : 1)) {
    if (pkg.imports) Object.assign(imports, pkg.imports);
  }
  if (manifest.imports) Object.assign(imports, manifest.imports);
  return { table: { packages: [...packages.values()].sort((a, b) => a.name < b.name ? -1 : 1), dependencies }, directories, imports };
}

/** Strict semver tags, including prereleases; ranges are deliberately unsupported. */
export function semver(ref: string): readonly [bigint, bigint, bigint, readonly string[]] | undefined {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(ref);
  if (!match || match[4]?.split(".").some(p => /^\d+$/.test(p) && p.length > 1 && p.startsWith("0"))) return undefined;
  return [BigInt(match[1]!), BigInt(match[2]!), BigInt(match[3]!), match[4]?.split(".") ?? []];
}
export function compareVersions(a: string, b: string): number {
  const x = semver(a)!, y = semver(b)!;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] as bigint) < (y[i] as bigint) ? -1 : 1;
  const xp = x[3], yp = y[3];
  if (!xp.length || !yp.length) return xp.length ? -1 : yp.length ? 1 : 0;
  for (let i = 0; i < Math.max(xp.length, yp.length); i++) {
    const u = xp[i], v = yp[i];
    if (u === undefined || v === undefined) return u === undefined ? -1 : 1;
    if (u === v) continue;
    const un = /^\d+$/.test(u), vn = /^\d+$/.test(v);
    return un && vn ? (BigInt(u) < BigInt(v) ? -1 : 1) : un !== vn ? (un ? -1 : 1) : u < v ? -1 : 1;
  }
  return 0;
}
export function sourceParts(spec: string): { location: string; ref: string } {
  const at = spec.lastIndexOf("@");
  if (at <= 0 || at === spec.length - 1) return packageError("package-source", `Expected a git source with @ref, got ${spec}.`);
  return { location: spec.slice(0, at), ref: spec.slice(at + 1) };
}
export function sourceSatisfies(selected: string, requirement: string): boolean {
  if (isLocalSpec(selected) || isLocalSpec(requirement)) return selected === requirement;
  const a = sourceParts(selected), b = sourceParts(requirement);
  return a.location === b.location && (a.ref === b.ref || !!semver(a.ref) && !!semver(b.ref) && compareVersions(a.ref, b.ref) >= 0);
}
