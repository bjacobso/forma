/**
 * Node-only prelude bundler.
 *
 * Compiles and validates a set of Forma prelude files (explicitly specified or
 * discovered from `package.json#forma` / `forma.json`), optionally captures a
 * portable precompiled snapshot via `setPreludeSnapshotCache`, and renders a
 * deterministic, zero-`node:*` `.ts`, `.mjs`, or `.json` bundle usable in
 * browsers, Cloudflare Edge Workers, and Node.
 *
 * @module node/bundle-prelude
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { bootstrapFromSources } from "../descriptor/bootstrap.js";
import { ElaborationFailure } from "../descriptor/elaborate.js";
import { diagnosticFromUnknown, type Diagnostic } from "../diagnostic/diagnostic.js";
import { diagnosticLocator } from "../diagnostic/locations.js";
import { parseSource } from "../engine/operations.js";
import {
  validatePreludeMetacheck,
  validatePreludeTypes,
  validateSurface,
} from "../engine/session-validation.js";
import { Env } from "../Env.js";
import { ModuleError } from "../modules/graph.js";
import {
  PORTABLE_PRELUDE_COMBINED_FORMAT,
  PORTABLE_PRELUDE_SESSION_FORMAT,
  PRELUDE_BUNDLE_FORMAT,
  hashPreludeSnapshotKey,
  isPreludeBundle,
  type PortablePreludeCombinedState,
  type PortablePreludeSessionState,
  type PreludeBundle,
  type PreludeBundleSource,
} from "../preludes/bundle.js";
import {
  encodePreludeSnapshot,
  type PortablePreludeSnapshot,
} from "../preludes/portable-snapshot.js";
import {
  preludeSnapshotCache,
  setPreludeSnapshotCache,
  type PreludeSnapshotCache,
} from "../preludes/snapshot-cache.js";
import { sha256 } from "../source/sha256.js";
import { hashSourceText } from "../source/source.js";
import { findFormaRoot, hasFormaManifest, manifestPreludePaths, readFormaManifest } from "./package-files.js";

export type PreludeBundleModuleFormat = "ts" | "mjs" | "json" | "json.gz";

export interface RenderPreludeBundleOptions {
  /** Emit compact JSON without pretty-print whitespace. Defaults to `true` when snapshots are gzip-compressed. */
  readonly compact?: boolean;
}

export type LoadedPackagePrelude =
  | { readonly preludeBundle: PreludeBundle }
  | {
      readonly preludes: readonly PreludeBundleSource[];
      readonly diagnostics?: Readonly<Record<string, unknown>>;
    };

export interface BuildPreludeBundleOptions {
  /** Base directory for resolving relative paths and discovering `package.json#forma` / `forma.json`. Defaults to `process.cwd()`. */
  readonly rootDir?: string;
  /** Explicit prelude file paths in load order. If omitted, discovered from `package.json#forma` or `forma.json` in `rootDir`. */
  readonly preludes?: readonly string[];
  /** Optional module file paths to embed in `bundle.modules`. */
  readonly modules?: readonly string[];
  /** Optional JSON file (e.g. `diagnostics.json`) to embed in `bundle.diagnostics`. */
  readonly diagnosticsPath?: string;
  /** Bundle package name override. Defaults to manifest `name` or directory basename. */
  readonly name?: string;
  /** Bundle version override. Defaults to manifest `version` if available. */
  readonly version?: string;
  /** Compile preludes and embed a portable snapshot + snapshotKey. Defaults to `true`. */
  readonly includeSnapshot?: boolean;
  /** Gzip-compress embedded snapshots (`snapshotGzip` / `sessionSnapshotGzip` / `combinedSnapshotGzip`) instead of raw JSON objects. Defaults to `false`. */
  readonly compressSnapshot?: boolean;
  /**
   * Unify descriptor and session snapshots into a single deduplicated graph
   * (`combinedSnapshot` / `combinedSnapshotGzip`) instead of two separate
   * snapshot graphs. Defaults to `false` for backwards compatibility with
   * callers expecting separate `snapshot` / `sessionSnapshot` fields.
   */
  readonly unifiedSnapshot?: boolean;
}

/** Structured error thrown when prelude bundling fails validation or I/O. */
export class PreludeBundleError extends Error {
  readonly diagnostics: readonly Diagnostic[];

  constructor(diagnostics: readonly Diagnostic[], message?: string) {
    super(message ?? diagnostics[0]?.message ?? "Failed to build prelude bundle.");
    this.name = "PreludeBundleError";
    this.diagnostics = diagnostics;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalizeJson(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeJson(entry);
    }
  }
  return sorted;
}

function canonicalJsonString(value: unknown, space?: number): string {
  return JSON.stringify(canonicalizeJson(value), null, space);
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

function readUtf8File(absPath: string, label: string): string {
  try {
    return readFileSync(absPath, "utf8");
  } catch (error) {
    throw new PreludeBundleError([
      {
        code: "bundle/io-error",
        severity: "error",
        phase: "parse",
        message: `Cannot read ${label} ${absPath}: ${error instanceof Error ? error.message : String(error)}`,
      },
    ]);
  }
}

function readDiagnosticsFile(absPath: string): Readonly<Record<string, unknown>> {
  const raw = readUtf8File(absPath, "diagnostics file");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new PreludeBundleError([
      {
        code: "bundle/invalid-diagnostics",
        severity: "error",
        phase: "parse",
        message: `Cannot parse diagnostics JSON ${absPath}: ${error instanceof Error ? error.message : String(error)}`,
      },
    ]);
  }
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
  throw new PreludeBundleError([
    {
      code: "bundle/invalid-diagnostics",
      severity: "error",
      phase: "parse",
      message: `Diagnostics file ${absPath} must contain a JSON object or an array of diagnostic entries.`,
    },
  ]);
}

function tryReadFallbackPackageMeta(rootDir: string): { readonly name?: string; readonly version?: string } {
  const pkgPath = join(rootDir, "package.json");
  if (!existsSync(pkgPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (!isPlainRecord(parsed)) return {};
    return {
      ...(typeof parsed["name"] === "string" && parsed["name"] ? { name: parsed["name"] } : {}),
      ...(typeof parsed["version"] === "string" && parsed["version"] ? { version: parsed["version"] } : {}),
    };
  } catch {
    return {};
  }
}

function computePreludeBundleDigest(input: {
  readonly preludes: readonly PreludeBundleSource[];
  readonly modules?: readonly PreludeBundleSource[];
  readonly diagnostics?: Readonly<Record<string, unknown>>;
}): string {
  const digestInput = canonicalJsonString({
    format: PRELUDE_BUNDLE_FORMAT,
    preludes: input.preludes,
    ...(input.modules && input.modules.length > 0 ? { modules: input.modules } : {}),
    ...(input.diagnostics !== undefined ? { diagnostics: input.diagnostics } : {}),
  });
  return `sha256:${sha256(digestInput)}`;
}

/**
 * Build a portable, deterministic `PreludeBundle` from explicit prelude files
 * or a `package.json#forma` / `forma.json` manifest in `rootDir`.
 */
export function buildPreludeBundle(options: BuildPreludeBundleOptions = {}): PreludeBundle {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const includeSnapshot = options.includeSnapshot ?? true;
  const compressSnapshot = options.compressSnapshot ?? false;
  const unifiedSnapshot = options.unifiedSnapshot ?? false;

  let resolvedPreludePaths: string[];
  let resolvedModulePaths: string[];
  let resolvedDiagnosticsPath: string | undefined = options.diagnosticsPath
    ? resolve(rootDir, options.diagnosticsPath)
    : undefined;
  let manifestName: string | undefined;
  let manifestVersion: string | undefined;

  if (options.preludes && options.preludes.length > 0) {
    resolvedPreludePaths = options.preludes.map((path) => resolve(rootDir, path));
    resolvedModulePaths = (options.modules ?? []).map((path) => resolve(rootDir, path));
    if (options.name === undefined || options.version === undefined) {
      if (hasFormaManifest(rootDir)) {
        try {
          const manifest = readFormaManifest(rootDir);
          manifestName = manifest.name;
          manifestVersion = manifest.version;
        } catch {
          const fallback = tryReadFallbackPackageMeta(rootDir);
          manifestName = fallback.name;
          manifestVersion = fallback.version;
        }
      } else {
        const fallback = tryReadFallbackPackageMeta(rootDir);
        manifestName = fallback.name;
        manifestVersion = fallback.version;
      }
    }
  } else {
    let manifest;
    try {
      manifest = readFormaManifest(rootDir);
    } catch (error) {
      if (error instanceof ModuleError) {
        throw new PreludeBundleError([...error.diagnostics], error.message);
      }
      throw new PreludeBundleError([
        diagnosticFromUnknown(error, "parse", rootDir),
      ]);
    }
    manifestName = manifest.name;
    manifestVersion = manifest.version;
    const manifestPreludes = manifestPreludePaths(manifest.prelude);
    if (manifestPreludes.length === 0) {
      throw new PreludeBundleError([
        {
          code: "bundle/missing-prelude",
          severity: "error",
          phase: "parse",
          message: `No --prelude paths were provided and manifest in ${rootDir} does not declare a "prelude" field.`,
        },
      ]);
    }
    resolvedPreludePaths = manifestPreludes.map((path) => resolve(rootDir, path));
    if (resolvedDiagnosticsPath === undefined && manifest.diagnostics !== undefined) {
      resolvedDiagnosticsPath = resolve(rootDir, manifest.diagnostics);
    }
    if (options.modules !== undefined) {
      resolvedModulePaths = options.modules.map((path) => resolve(rootDir, path));
    } else {
      const seen = new Set<string>(resolvedPreludePaths);
      resolvedModulePaths = [];
      for (const key of Object.keys(manifest.exports).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
        const exportPath = resolve(rootDir, manifest.exports[key]!);
        if (!seen.has(exportPath)) {
          seen.add(exportPath);
          resolvedModulePaths.push(exportPath);
        }
      }
    }
  }

  const usedIds = new Set<string>();
  const preludes: PreludeBundleSource[] = resolvedPreludePaths.map((absPath) => ({
    id: toBundleSourceId(rootDir, absPath, usedIds),
    source: readUtf8File(absPath, "prelude file"),
  }));

  const modules: PreludeBundleSource[] = resolvedModulePaths.map((absPath) => ({
    id: toBundleSourceId(rootDir, absPath, usedIds),
    source: readUtf8File(absPath, "module file"),
  }));

  const diagnostics = resolvedDiagnosticsPath
    ? readDiagnosticsFile(resolvedDiagnosticsPath)
    : undefined;

  const sourceById = new Map<string, string>(preludes.map((entry) => [entry.id, entry.source]));
  const locate = diagnosticLocator((id) => sourceById.get(id));

  // 1. Parse and validate surface syntax of every prelude file.
  const parseErrors: Diagnostic[] = [];
  for (const prelude of preludes) {
    const parsed = parseSource({ sourceId: prelude.id, source: prelude.source });
    for (const d of parsed.diagnostics) {
      if (d.severity === "error") parseErrors.push(d);
    }
    if (!parsed.diagnostics.some((d) => d.severity === "error")) {
      for (const expr of parsed.exprs) {
        for (const d of validateSurface(prelude.id, expr)) {
          if (d.severity === "error") parseErrors.push(locate(d));
        }
      }
    }
  }
  if (parseErrors.length > 0) {
    throw new PreludeBundleError(parseErrors);
  }

  // 2. Typecheck all preludes in load order.
  const typechecked = validatePreludeTypes(
    preludes.map((entry) => ({ sourceId: entry.id, text: entry.source })),
    {},
  );
  const typeErrors = typechecked.diagnostics.filter((d) => d.severity === "error");
  if (typeErrors.length > 0) {
    throw new PreludeBundleError(typeErrors);
  }

  // 3. Bootstrap preludes with reference validation + metacheck, and capture
  //    the portable snapshot via `setPreludeSnapshotCache` when requested.
  let snapshot: PortablePreludeSnapshot | undefined;
  let snapshotGzip: string | undefined;
  let snapshotKey: string | undefined;
  let sessionSnapshot: PortablePreludeSnapshot | undefined;
  let sessionSnapshotGzip: string | undefined;
  let combinedSnapshot: PortablePreludeSnapshot | undefined;
  let combinedSnapshotGzip: string | undefined;

  const previousCache = preludeSnapshotCache;
  let capturedKey: string | undefined;
  let capturedValue: unknown;
  const captureCache: PreludeSnapshotCache = {
    get() {
      return undefined;
    },
    set(key: string, value: unknown) {
      if (key.startsWith('["descriptors",')) {
        capturedKey = key;
        capturedValue = value;
      }
    },
  };

  try {
    setPreludeSnapshotCache(includeSnapshot ? captureCache : undefined);
    const bootstrapped = bootstrapFromSources("", "", ...preludes.map((entry) => entry.source));
    const metaDiagnostics = validatePreludeMetacheck(
      Env.empty(),
      preludes.map((entry) => ({ sourceId: entry.id, source: entry.source })),
      bootstrapped,
    ).filter((d) => d.severity === "error");
    if (metaDiagnostics.length > 0) {
      throw new PreludeBundleError(metaDiagnostics);
    }
    if (includeSnapshot) {
      if (capturedKey === undefined || capturedValue === undefined) {
        throw new PreludeBundleError([
          {
            code: "bundle/snapshot-capture-failed",
            severity: "error",
            phase: "elaborate",
            message: "Prelude bootstrap completed without producing a descriptor snapshot.",
          },
        ]);
      }
      snapshotKey = hashPreludeSnapshotKey(capturedKey);

      const sessionState: PortablePreludeSessionState | undefined = typechecked.scope
        ? {
            format: PORTABLE_PRELUDE_SESSION_FORMAT,
            preludes: preludes.map((entry) => ({
              id: entry.id,
              hash: hashSourceText(entry.source),
            })),
            // Omit `parsedPreludes` from the serialized graph: raw prelude sources are
            // already in `bundle.preludes` and re-parse in ~1ms, avoiding ~30k AST nodes.
            typeEnv: typechecked.scope.typeEnv,
            macroEnv: typechecked.scope.macroEnv,
            inferenceState: typechecked.scope.inferenceState,
            mechanicsSources: typechecked.scope.mechanicsSources,
          }
        : undefined;

      if (unifiedSnapshot) {
        let encodedCombined: PortablePreludeSnapshot;
        try {
          const combinedState: PortablePreludeCombinedState = {
            format: PORTABLE_PRELUDE_COMBINED_FORMAT,
            descriptor: capturedValue as PortablePreludeCombinedState["descriptor"],
            ...(sessionState !== undefined ? { session: sessionState } : {}),
          };
          encodedCombined = encodePreludeSnapshot(combinedState);
        } catch {
          // Graceful fallback if session contains a non-portable value: keep descriptor only.
          const descriptorOnly: PortablePreludeCombinedState = {
            format: PORTABLE_PRELUDE_COMBINED_FORMAT,
            descriptor: capturedValue as PortablePreludeCombinedState["descriptor"],
          };
          encodedCombined = encodePreludeSnapshot(descriptorOnly);
        }
        if (compressSnapshot) {
          combinedSnapshotGzip = deterministicGzip(
            Buffer.from(canonicalJsonString(encodedCombined), "utf8"),
          ).toString("base64");
        } else {
          combinedSnapshot = encodedCombined;
        }
      } else {
        const encodedDescriptorSnapshot = encodePreludeSnapshot(capturedValue);

        // Also capture the compiled prelude session state (typeEnv, macroEnv,
        // inferenceState, mechanicsSources, parsedPreludes) so
        // `createLanguage({ preludeBundle })` can hydrate without re-parsing,
        // re-typechecking, or re-metachecking every prelude file.
        let encodedSessionSnapshot: PortablePreludeSnapshot | undefined;
        if (sessionState !== undefined) {
          try {
            encodedSessionSnapshot = encodePreludeSnapshot(sessionState);
          } catch {
            // Graceful fallback if a prelude contains a non-portable value.
            encodedSessionSnapshot = undefined;
          }
        }

        if (compressSnapshot) {
          snapshotGzip = deterministicGzip(
            Buffer.from(canonicalJsonString(encodedDescriptorSnapshot), "utf8"),
          ).toString("base64");
          if (encodedSessionSnapshot !== undefined) {
            sessionSnapshotGzip = deterministicGzip(
              Buffer.from(canonicalJsonString(encodedSessionSnapshot), "utf8"),
            ).toString("base64");
          }
        } else {
          snapshot = encodedDescriptorSnapshot;
          sessionSnapshot = encodedSessionSnapshot;
        }
      }
    }
  } catch (error) {
    if (error instanceof PreludeBundleError) throw error;
    if (error instanceof ElaborationFailure) {
      throw new PreludeBundleError(error.diagnostics.map(locate));
    }
    throw new PreludeBundleError([
      locate(diagnosticFromUnknown(error, "elaborate", preludes[0]?.id ?? "prelude")),
    ]);
  } finally {
    setPreludeSnapshotCache(previousCache);
  }

  const name = options.name ?? manifestName ?? (basename(rootDir) || "prelude-bundle");
  const version = options.version ?? manifestVersion;

  const digest = computePreludeBundleDigest({
    preludes,
    ...(modules.length > 0 ? { modules } : {}),
    ...(diagnostics !== undefined ? { diagnostics } : {}),
  });

  return {
    format: PRELUDE_BUNDLE_FORMAT,
    name,
    ...(version !== undefined ? { version } : {}),
    digest,
    preludes,
    ...(modules.length > 0 ? { modules } : {}),
    ...(diagnostics !== undefined ? { diagnostics } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
    ...(snapshotGzip !== undefined ? { snapshotGzip } : {}),
    ...(snapshotKey !== undefined ? { snapshotKey } : {}),
    ...(sessionSnapshot !== undefined ? { sessionSnapshot } : {}),
    ...(sessionSnapshotGzip !== undefined ? { sessionSnapshotGzip } : {}),
    ...(combinedSnapshot !== undefined ? { combinedSnapshot } : {}),
    ...(combinedSnapshotGzip !== undefined ? { combinedSnapshotGzip } : {}),
  };
}

/** Deterministic gzip compression (normalized OS header byte 0xff, level 9). */
function deterministicGzip(input: Buffer): Buffer {
  const out = gzipSync(input, { level: 9 });
  if (out.length >= 10) {
    out[9] = 0xff;
  }
  return out;
}

/**
 * Render a `PreludeBundle` as a binary gzipped JSON buffer (`.json.gz`),
 * eliminating base64 overhead and compressing preludes, diagnostics, and
 * snapshots in a single pass.
 */
export function renderPreludeBundleGzip(bundle: PreludeBundle): Buffer {
  const json = renderPreludeBundleModule(bundle, "json", { compact: true });
  return deterministicGzip(Buffer.from(json, "utf8"));
}

/**
 * Read and parse a `.json` or binary `.json.gz` `PreludeBundle` file from disk.
 * Auto-detects gzip magic bytes (`0x1f 0x8b`).
 */
export function readPreludeBundleFile(filePath: string): PreludeBundle {
  const raw = readFileSync(filePath);
  const isGzip = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
  const text = isGzip ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
  const parsed: unknown = JSON.parse(text);
  if (!isPreludeBundle(parsed)) {
    throw new TypeError(`Invalid prelude bundle in ${filePath}: expected forma-prelude-bundle:v1.`);
  }
  return parsed;
}

/**
 * Render a `PreludeBundle` into a deterministic, zero-`node:*` `.ts`, `.mjs`,
 * or `.json` module string.
 */
export function renderPreludeBundleModule(
  bundle: PreludeBundle,
  format: PreludeBundleModuleFormat,
  options: RenderPreludeBundleOptions = {},
): string {
  const compact =
    options.compact ??
    (bundle.snapshotGzip !== undefined ||
      bundle.sessionSnapshotGzip !== undefined ||
      bundle.combinedSnapshotGzip !== undefined);
  const payload = canonicalJsonString(bundle, compact ? undefined : 2)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  if (format === "json") {
    return `${payload}\n`;
  }
  if (format === "ts") {
    return [
      "// Generated by `forma bundle-prelude`. Do not edit by hand.",
      'import type { PreludeBundle } from "@forma-language/forma";',
      "",
      `export const preludeBundle: PreludeBundle = ${payload};`,
      "",
      "export default preludeBundle;",
      "",
    ].join("\n");
  }
  if (format === "mjs") {
    return [
      "// Generated by `forma bundle-prelude`. Do not edit by hand.",
      `export const preludeBundle = ${payload};`,
      "",
      "export default preludeBundle;",
      "",
    ].join("\n");
  }
  throw new TypeError(`Unsupported prelude bundle format: ${String(format)}`);
}

/**
 * Load a Forma package's prelude from `package.json#forma` (or `forma.json`).
 *
 * Accepts a `file://` URL (`import.meta.url`), `URL`, or file/directory path,
 * walks upward to the nearest Forma manifest, and checks whether the declared
 * `preludeBundle` exists and its `digest` matches the current `prelude[]` +
 * `diagnostics` sources on disk. Returns `{ preludeBundle }` when fresh, or
 * `{ preludes, diagnostics }` as a live-source fallback when absent or stale.
 */
export function loadPreludeFromPackage(packageUrlOrDir: string | URL): LoadedPackagePrelude {
  const rawPath =
    packageUrlOrDir instanceof URL
      ? fileURLToPath(packageUrlOrDir)
      : packageUrlOrDir.startsWith("file:")
        ? fileURLToPath(packageUrlOrDir)
        : resolve(packageUrlOrDir);

  let startDir = rawPath;
  try {
    if (statSync(rawPath).isFile()) {
      startDir = dirname(rawPath);
    }
  } catch {
    startDir = dirname(rawPath);
  }

  const rootDir = findFormaRoot(startDir);
  if (rootDir === undefined) {
    throw new PreludeBundleError([
      {
        code: "bundle/manifest-not-found",
        severity: "error",
        phase: "parse",
        message: `No forma.json or package.json "forma" section found at or above ${startDir}.`,
      },
    ]);
  }

  let manifest;
  try {
    manifest = readFormaManifest(rootDir);
  } catch (error) {
    if (error instanceof ModuleError) {
      throw new PreludeBundleError([...error.diagnostics], error.message);
    }
    throw new PreludeBundleError([diagnosticFromUnknown(error, "parse", rootDir)]);
  }

  const manifestPreludes = manifestPreludePaths(manifest.prelude);
  if (manifestPreludes.length === 0) {
    throw new PreludeBundleError([
      {
        code: "bundle/missing-prelude",
        severity: "error",
        phase: "parse",
        message: `Manifest in ${rootDir} does not declare a "prelude" field.`,
      },
    ]);
  }

  const resolvedPreludePaths = manifestPreludes.map((path) => resolve(rootDir, path));
  const usedIds = new Set<string>();
  const preludes: PreludeBundleSource[] = resolvedPreludePaths.map((absPath) => ({
    id: toBundleSourceId(rootDir, absPath, usedIds),
    source: readUtf8File(absPath, "prelude file"),
  }));

  const seenPaths = new Set<string>(resolvedPreludePaths);
  const modules: PreludeBundleSource[] = [];
  for (const key of Object.keys(manifest.exports).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const exportPath = resolve(rootDir, manifest.exports[key]!);
    if (!seenPaths.has(exportPath) && existsSync(exportPath)) {
      seenPaths.add(exportPath);
      modules.push({
        id: toBundleSourceId(rootDir, exportPath, usedIds),
        source: readUtf8File(exportPath, "module file"),
      });
    }
  }

  const diagnostics =
    manifest.diagnostics !== undefined
      ? readDiagnosticsFile(resolve(rootDir, manifest.diagnostics))
      : undefined;

  if (manifest.preludeBundle !== undefined) {
    const bundlePath = resolve(rootDir, manifest.preludeBundle);
    if (existsSync(bundlePath)) {
      try {
        const parsed = readPreludeBundleFile(bundlePath);
        const expectedDigest = computePreludeBundleDigest({
          preludes,
          ...(parsed.modules !== undefined && modules.length > 0 ? { modules } : {}),
          ...(diagnostics !== undefined ? { diagnostics } : {}),
        });
        if (parsed.digest === expectedDigest) {
          return { preludeBundle: parsed };
        }
      } catch {
        // Corrupt or unreadable bundle: fall back to live sources below.
      }
    }
  }

  return {
    preludes,
    ...(diagnostics !== undefined ? { diagnostics } : {}),
  };
}
