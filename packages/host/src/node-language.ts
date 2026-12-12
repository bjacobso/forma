/**
 * Node-only convenience loader for creating a `Language` directly from a
 * package directory or `import.meta.url` containing `package.json#forma` or
 * `forma.json`.
 *
 * Browser-safe consumers should import `createLanguage` from
 * `@forma-language/host` (or `@forma-language/forma`) instead.
 *
 * @module node-language
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFormaManifest } from "@forma-language/core/node";
import {
  isPreludeBundle,
  PRELUDE_BUNDLE_FORMAT,
  type PreludeBundle,
  type PreludeBundleSource,
} from "@forma-language/core/preludes";
import { createLanguage, type Language, type LanguageOptions } from "./language.js";

export type CreateLanguageFromPackageOptions = Omit<LanguageOptions, "preludeBundle">;

interface ResolvedPackageManifest {
  readonly name: string;
  readonly version?: string;
  readonly preludes: readonly string[];
  readonly diagnostics?: string;
  readonly preludeBundle?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalizeJson(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeJson(entry);
    }
  }
  return sorted;
}

function canonicalJsonString(value: unknown): string {
  return JSON.stringify(canonicalizeJson(value));
}

function toPosixPath(path: string): string {
  return path.replace(/\\/g, "/");
}

function toBundleSourceId(rootDir: string, absPath: string, usedIds: Set<string>): string {
  const rel = toPosixPath(relative(rootDir, absPath));
  let candidate =
    rel && !rel.startsWith("../") && rel !== ".." && !isAbsolute(rel)
      ? rel.replace(/^\.\//, "")
      : basename(absPath);
  if (!candidate) candidate = "prelude.lisp";
  if (!usedIds.has(candidate)) {
    usedIds.add(candidate);
    return candidate;
  }
  const dot = candidate.lastIndexOf(".");
  const stem = dot > 0 ? candidate.slice(0, dot) : candidate;
  const ext = dot > 0 ? candidate.slice(dot) : "";
  let suffix = 2;
  while (usedIds.has(`${stem}-${suffix}${ext}`)) suffix++;
  const unique = `${stem}-${suffix}${ext}`;
  usedIds.add(unique);
  return unique;
}

function hasManifestInDir(directory: string): boolean {
  if (existsSync(join(directory, "forma.json"))) return true;
  const pkgPath = join(directory, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
    return isPlainRecord(parsed) && isPlainRecord(parsed["forma"]);
  } catch {
    return false;
  }
}

function resolvePackageRoot(packageUrlOrDir: string | URL): string {
  const rawPath =
    packageUrlOrDir instanceof URL
      ? fileURLToPath(packageUrlOrDir)
      : packageUrlOrDir.startsWith("file://")
        ? fileURLToPath(packageUrlOrDir)
        : resolve(packageUrlOrDir);
  let current = existsSync(rawPath) && statSync(rawPath).isFile() ? dirname(rawPath) : rawPath;
  for (;;) {
    if (hasManifestInDir(current)) return current;
    const parent = dirname(current);
    if (parent === current) {
      throw new Error(
        `No Forma manifest (package.json#forma or forma.json) found from ${rawPath}.`,
      );
    }
    current = parent;
  }
}

function readPackageFormaManifest(rootDir: string): ResolvedPackageManifest {
  const formaJsonPath = join(rootDir, "forma.json");
  const pkgJsonPath = join(rootDir, "package.json");

  let rawForma: Record<string, unknown>;
  let pkgName: string | undefined;
  let pkgVersion: string | undefined;

  if (existsSync(formaJsonPath)) {
    const parsed = JSON.parse(readFileSync(formaJsonPath, "utf8"));
    if (!isPlainRecord(parsed)) {
      throw new TypeError(`Invalid forma.json in ${rootDir}: expected a JSON object.`);
    }
    rawForma = parsed;
  } else {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed["forma"])) {
      throw new TypeError(`Invalid package.json#forma in ${rootDir}: expected an object.`);
    }
    rawForma = parsed["forma"];
    if (typeof parsed["name"] === "string" && parsed["name"]) pkgName = parsed["name"];
    if (typeof parsed["version"] === "string" && parsed["version"]) pkgVersion = parsed["version"];
  }

  // When the manifest matches the classic single-string prelude + exports schema,
  // validate it through `readFormaManifest` so standard manifest checks apply.
  if (
    (rawForma["prelude"] === undefined || typeof rawForma["prelude"] === "string") &&
    isPlainRecord(rawForma["exports"])
  ) {
    readFormaManifest(rootDir);
  }

  const rawPrelude = rawForma["prelude"];
  let preludes: readonly string[];
  if (rawPrelude === undefined) {
    preludes = [];
  } else if (typeof rawPrelude === "string") {
    preludes = [rawPrelude];
  } else if (
    Array.isArray(rawPrelude) &&
    rawPrelude.every((entry): entry is string => typeof entry === "string" && entry.length > 0)
  ) {
    preludes = rawPrelude;
  } else {
    throw new TypeError(
      `Invalid "forma.prelude" in ${rootDir}: expected a non-empty string or array of strings.`,
    );
  }

  const rawDiagnostics = rawForma["diagnostics"];
  if (rawDiagnostics !== undefined && typeof rawDiagnostics !== "string") {
    throw new TypeError(`Invalid "forma.diagnostics" in ${rootDir}: expected a string path.`);
  }

  const rawBundle = rawForma["preludeBundle"];
  if (rawBundle !== undefined && typeof rawBundle !== "string") {
    throw new TypeError(`Invalid "forma.preludeBundle" in ${rootDir}: expected a string path.`);
  }

  const name =
    (typeof rawForma["name"] === "string" && rawForma["name"]) ||
    pkgName ||
    basename(rootDir) ||
    "forma-package";
  const version =
    (typeof rawForma["version"] === "string" && rawForma["version"]) || pkgVersion;

  return {
    name,
    ...(version !== undefined ? { version } : {}),
    preludes,
    ...(rawDiagnostics !== undefined ? { diagnostics: rawDiagnostics } : {}),
    ...(rawBundle !== undefined ? { preludeBundle: rawBundle } : {}),
  };
}

function readDiagnosticsJson(absPath: string): Readonly<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(readFileSync(absPath, "utf8"));
  if (isPlainRecord(parsed)) {
    return canonicalizeJson(parsed) as Record<string, unknown>;
  }
  if (Array.isArray(parsed)) {
    if (parsed.every((item) => isPlainRecord(item) && typeof item["code"] === "string")) {
      const byCode: Record<string, unknown> = {};
      for (const item of parsed as Record<string, unknown>[]) {
        byCode[item["code"] as string] = canonicalizeJson(item);
      }
      return canonicalizeJson(byCode) as Record<string, unknown>;
    }
    return { entries: canonicalizeJson(parsed) };
  }
  throw new TypeError(
    `Diagnostics file ${absPath} must contain a JSON object or an array of diagnostic entries.`,
  );
}

function computeBundleDigest(parts: {
  readonly preludes: readonly PreludeBundleSource[];
  readonly modules?: readonly PreludeBundleSource[] | undefined;
  readonly diagnostics?: unknown;
}): string {
  const digestInput = canonicalJsonString({
    format: PRELUDE_BUNDLE_FORMAT,
    preludes: parts.preludes,
    ...(parts.modules && parts.modules.length > 0 ? { modules: parts.modules } : {}),
    ...(parts.diagnostics !== undefined ? { diagnostics: parts.diagnostics } : {}),
  });
  return `sha256:${createHash("sha256").update(digestInput).digest("hex")}`;
}

async function tryLoadBundleFile(bundlePath: string): Promise<PreludeBundle | undefined> {
  if (!existsSync(bundlePath)) return undefined;
  try {
    let candidate: unknown;
    if (bundlePath.endsWith(".json")) {
      candidate = JSON.parse(readFileSync(bundlePath, "utf8"));
    } else {
      const mod = (await import(pathToFileURL(bundlePath).href)) as Record<string, unknown>;
      candidate = mod["preludeBundle"] ?? mod["default"];
    }
    return isPreludeBundle(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function readRawPreludesIfPresent(
  rootDir: string,
  preludePaths: readonly string[],
): readonly PreludeBundleSource[] | undefined {
  const resolvedPaths = preludePaths.map((p) => resolve(rootDir, p));
  if (resolvedPaths.some((p) => !existsSync(p))) return undefined;
  const usedIds = new Set<string>();
  return resolvedPaths.map((absPath) => ({
    id: toBundleSourceId(rootDir, absPath, usedIds),
    source: readFileSync(absPath, "utf8"),
  }));
}

function preludesEqual(
  left: readonly PreludeBundleSource[],
  right: readonly PreludeBundleSource[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i]!.id !== right[i]!.id || left[i]!.source !== right[i]!.source) {
      return false;
    }
  }
  return true;
}

/**
 * Create a Forma `Language` instance from a package directory or module URL
 * (such as `import.meta.url`).
 *
 * Reads `package.json#forma` (or `forma.json`), loads and validates the
 * prebuilt `preludeBundle` when present and fresh against the raw `prelude`
 * and `diagnostics` files on disk, and falls back to compiling the raw
 * `prelude` files when the bundle is missing, invalid, or stale.
 */
export async function createLanguageFromPackage(
  packageUrlOrDir: string | URL,
  options: CreateLanguageFromPackageOptions = {},
): Promise<Language> {
  const rootDir = resolvePackageRoot(packageUrlOrDir);
  const manifest = readPackageFormaManifest(rootDir);

  const rawPreludes =
    manifest.preludes.length > 0
      ? readRawPreludesIfPresent(rootDir, manifest.preludes)
      : undefined;

  const diagnosticsAbsPath = manifest.diagnostics
    ? resolve(rootDir, manifest.diagnostics)
    : undefined;
  const rawDiagnostics =
    diagnosticsAbsPath && existsSync(diagnosticsAbsPath)
      ? readDiagnosticsJson(diagnosticsAbsPath)
      : undefined;

  if (manifest.preludeBundle) {
    const bundlePath = resolve(rootDir, manifest.preludeBundle);
    const loadedBundle = await tryLoadBundleFile(bundlePath);
    if (loadedBundle) {
      if (rawPreludes === undefined) {
        // No raw prelude files on disk to check against; trust the validated bundle.
        return createLanguage({ ...options, preludeBundle: loadedBundle });
      }
      const expectedDigest = computeBundleDigest({
        preludes: rawPreludes,
        modules: loadedBundle.modules,
        diagnostics: rawDiagnostics ?? loadedBundle.diagnostics,
      });
      if (
        preludesEqual(loadedBundle.preludes, rawPreludes) &&
        loadedBundle.digest === expectedDigest
      ) {
        return createLanguage({ ...options, preludeBundle: loadedBundle });
      }
    }
  }

  // Fallback: compile directly from the raw prelude files on disk.
  const usedIds = new Set<string>();
  const fallbackPreludes: readonly PreludeBundleSource[] =
    rawPreludes ??
    manifest.preludes.map((preludeRel) => {
      const absPath = resolve(rootDir, preludeRel);
      return {
        id: toBundleSourceId(rootDir, absPath, usedIds),
        source: readFileSync(absPath, "utf8"),
      };
    });

  if (fallbackPreludes.length === 0 && !options.preludes?.length && !options.modules?.length) {
    throw new Error(
      `Manifest in ${rootDir} declares neither a usable "preludeBundle" nor any "prelude" files.`,
    );
  }

  if (rawDiagnostics !== undefined) {
    const fallbackBundle: PreludeBundle = {
      format: PRELUDE_BUNDLE_FORMAT,
      name: manifest.name,
      ...(manifest.version !== undefined ? { version: manifest.version } : {}),
      digest: computeBundleDigest({
        preludes: fallbackPreludes,
        diagnostics: rawDiagnostics,
      }),
      preludes: fallbackPreludes,
      diagnostics: rawDiagnostics,
    };
    return createLanguage({ ...options, preludeBundle: fallbackBundle });
  }

  return createLanguage({
    ...options,
    preludes: [...fallbackPreludes, ...(options.preludes ?? [])],
  });
}
