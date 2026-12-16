import { gunzipSync } from "node:zlib";
import { Cause, Effect, Exit } from "effect";
import { ModuleError } from "@forma-language/core/modules";
import {
  buildPreludeBundle,
  PreludeBundleError,
  renderPreludeBundleGzip,
  renderPreludeBundleModule,
  type BuildPreludeBundleOptions,
  type PreludeBundleModuleFormat,
} from "@forma-language/core/node";
import type { PreludeBundle } from "@forma-language/core/preludes";
import type { JsonResponse } from "../json-abi.js";
import { displayPathWith, printJsonEffect, reportEffect } from "./output.js";
import {
  CliRuntime,
  NodeCliLayer,
  runCliEffectSync,
  type CliLayerInput,
} from "./runtime.js";

function inferFormat(outPath: string, extnameFn: (path: string) => string): PreludeBundleModuleFormat | undefined {
  const lower = outPath.toLowerCase();
  if (lower.endsWith(".json.gz") || lower.endsWith(".gz")) return "json.gz";
  const ext = extnameFn(lower);
  if (ext === ".ts" || ext === ".mts") return "ts";
  if (ext === ".mjs") return "mjs";
  if (ext === ".json") return "json";
  return undefined;
}

function parseFormat(value: string): PreludeBundleModuleFormat | undefined {
  if (value === "ts" || value === "mjs" || value === "json" || value === "json.gz") return value;
  return undefined;
}

function splitPaths(raw: string): string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export interface BundlePreludeEffectOptions {
  readonly buildBundle?: (options: BuildPreludeBundleOptions) => PreludeBundle;
}

/**
 * Runtime-neutral Effect handler for `forma bundle-prelude`.
 *
 * Returns `false` on usage errors (so `cli.ts` prints usage and exits 64),
 * or `true` when the command ran (setting exit code `1` on failure).
 */
export function bundlePreludeCommandEffect(
  args: readonly string[],
  options: BundlePreludeEffectOptions = {},
): Effect.Effect<boolean, never, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    const displayPath = displayPathWith(runtime);
    const build = options.buildBundle ?? buildPreludeBundle;

    let outPath: string | undefined;
    let explicitFormat: PreludeBundleModuleFormat | undefined;
    let diagnosticsPath: string | undefined;
    let name: string | undefined;
    let version: string | undefined;
    let rootDir: string | undefined;
    let includeSnapshot = true;
    let compress = false;
    let unified: boolean | undefined;
    let check = false;
    let json = false;
    const preludes: string[] = [];
    const modules: string[] = [];

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--json") {
        json = true;
        continue;
      }
      if (arg === "--no-snapshot") {
        includeSnapshot = false;
        continue;
      }
      if (arg === "--compress") {
        compress = true;
        continue;
      }
      if (arg === "--unified") {
        unified = true;
        continue;
      }
      if (arg === "--check") {
        check = true;
        continue;
      }
      if (
        arg === "--out" ||
        arg === "--format" ||
        arg === "--prelude" ||
        arg === "--module" ||
        arg === "--diagnostics" ||
        arg === "--name" ||
        arg === "--version" ||
        arg === "--dir"
      ) {
        const value = args[++i];
        if (!value || value.startsWith("-")) return false;
        if (arg === "--out") outPath = value;
        else if (arg === "--format") {
          const parsed = parseFormat(value);
          if (!parsed) return false;
          explicitFormat = parsed;
        } else if (arg === "--prelude") {
          const parts = splitPaths(value);
          if (parts.length === 0) return false;
          preludes.push(...parts);
        } else if (arg === "--module") {
          const parts = splitPaths(value);
          if (parts.length === 0) return false;
          modules.push(...parts);
        } else if (arg === "--diagnostics") diagnosticsPath = value;
        else if (arg === "--name") name = value;
        else if (arg === "--version") version = value;
        else if (arg === "--dir") rootDir = value;
        continue;
      }
      return false;
    }

    if (!outPath) return false;
    const format = explicitFormat ?? inferFormat(outPath, runtime.path.extname);
    if (!format) return false;

    const resolvedOut = runtime.path.resolve(runtime.cwd(), outPath);
    const isBinaryGzip = format === "json.gz";
    const effectiveUnified = unified ?? isBinaryGzip;
    // For binary `.json.gz`, the entire file is gzipped once — avoid double-gzip + base64 bloat.
    const effectiveCompressSnapshot = isBinaryGzip ? false : compress;

    const runBody = Effect.gen(function* () {
      const bundle = yield* Effect.try({
        try: () =>
          build({
            ...(rootDir !== undefined ? { rootDir } : {}),
            ...(preludes.length > 0 ? { preludes } : {}),
            ...(modules.length > 0 ? { modules } : {}),
            ...(diagnosticsPath !== undefined ? { diagnosticsPath } : {}),
            ...(name !== undefined ? { name } : {}),
            ...(version !== undefined ? { version } : {}),
            includeSnapshot,
            compressSnapshot: effectiveCompressSnapshot,
            unifiedSnapshot: effectiveUnified,
          }),
        catch: (error) => error,
      });
      const renderedText = isBinaryGzip
        ? renderPreludeBundleModule(bundle, "json", { compact: true })
        : renderPreludeBundleModule(bundle, format, { compact: compress });
      const renderedBuffer = isBinaryGzip
        ? renderPreludeBundleGzip(bundle)
        : Buffer.from(renderedText, "utf8");

      const hasSnapshot =
        bundle.snapshot !== undefined ||
        bundle.snapshotGzip !== undefined ||
        bundle.combinedSnapshot !== undefined ||
        bundle.combinedSnapshotGzip !== undefined;
      const isCompressed =
        isBinaryGzip ||
        bundle.snapshotGzip !== undefined ||
        bundle.combinedSnapshotGzip !== undefined;

      const summary = {
        out: resolvedOut,
        format,
        name: bundle.name,
        ...(bundle.version !== undefined ? { version: bundle.version } : {}),
        digest: bundle.digest,
        preludes: bundle.preludes.map((entry) => entry.id),
        modules: (bundle.modules ?? []).map((entry) => entry.id),
        hasDiagnostics: bundle.diagnostics !== undefined,
        hasSnapshot,
        unified: effectiveUnified,
        compressed: isCompressed,
        ...(bundle.snapshotKey !== undefined ? { snapshotKey: bundle.snapshotKey } : {}),
        bytes: renderedBuffer.byteLength,
      };

      if (check) {
        const exists = yield* runtime.fs.exists(resolvedOut);
        if (!exists) {
          const response: JsonResponse = {
            ok: false,
            diagnostics: [
              {
                code: "bundle/check-missing",
                severity: "error",
                message: `Prelude bundle ${displayPath(resolvedOut)} is missing; run \`forma bundle-prelude\` to generate it.`,
              },
            ],
          };
          yield* reportEffect(response, json, false);
          return true;
        }
        let upToDate = false;
        if (isBinaryGzip) {
          const rawExit = yield* Effect.exit(runtime.fs.readFileBytes(resolvedOut));
          if (Exit.isSuccess(rawExit)) {
            try {
              upToDate = gunzipSync(rawExit.value).toString("utf8") === renderedText;
            } catch {
              upToDate = false;
            }
          }
        } else {
          const existingText = yield* runtime.fs.readFileString(resolvedOut);
          upToDate = existingText === renderedText;
        }
        if (!upToDate) {
          const response: JsonResponse = {
            ok: false,
            diagnostics: [
              {
                code: "bundle/check-stale",
                severity: "error",
                message: `Prelude bundle ${displayPath(resolvedOut)} is out of date (expected ${bundle.digest}); run \`forma bundle-prelude\` to regenerate it.`,
              },
            ],
          };
          yield* reportEffect(response, json, false);
          return true;
        }
        if (json) {
          yield* printJsonEffect({ ok: true, value: { ...summary, upToDate: true }, diagnostics: [] });
        } else {
          yield* runtime.stdio.writeStdout(
            `Prelude bundle ${displayPath(resolvedOut)} is up to date (${bundle.digest})\n`,
          );
        }
        return true;
      }

      yield* runtime.fs.mkdir(runtime.path.dirname(resolvedOut), { recursive: true });
      if (isBinaryGzip) {
        yield* runtime.fs.writeFileBytes(resolvedOut, renderedBuffer);
      } else {
        yield* runtime.fs.writeFileString(resolvedOut, renderedText);
      }

      if (json) {
        yield* printJsonEffect({ ok: true, value: summary, diagnostics: [] });
      } else {
        const snapshotText = isBinaryGzip
          ? "binary gzip with unified snapshot"
          : bundle.combinedSnapshotGzip !== undefined
            ? "with unified compressed snapshot"
            : bundle.combinedSnapshot !== undefined
              ? "with unified snapshot"
              : bundle.snapshotGzip !== undefined
                ? "with compressed snapshot"
                : bundle.snapshot !== undefined
                  ? "with snapshot"
                  : "without snapshot";
        yield* runtime.stdio.writeStdout(
          `Wrote ${format} prelude bundle (${bundle.name}, ${bundle.preludes.length} prelude(s), ${snapshotText}, ${bundle.digest}) to ${displayPath(resolvedOut)}\n`,
        );
      }
      return true;
    });

    const exit = yield* Effect.exit(runBody);
    if (Exit.isSuccess(exit)) return exit.value;

    const error = Cause.squash(exit.cause);
    const diagnostics =
      error instanceof PreludeBundleError
        ? [...error.diagnostics]
        : error instanceof ModuleError
          ? [...error.diagnostics]
          : [
              {
                code: (error as NodeJS.ErrnoException).code ? "io/error" : "bundle/error",
                severity: "error" as const,
                message: error instanceof Error ? error.message : String(error),
              },
            ];
    const response: JsonResponse = { ok: false, diagnostics };
    yield* reportEffect(response, json, false);
    return true;
  });
}

/**
 * CLI handler for `forma bundle-prelude`.
 *
 * Returns `false` on usage errors (so `cli.ts` prints usage and exits 64),
 * or `true` when the command ran (setting `process.exitCode = 1` on failure).
 */
export function bundlePreludeCommand(
  args: readonly string[],
  layer: CliLayerInput = NodeCliLayer,
): boolean {
  return runCliEffectSync(bundlePreludeCommandEffect(args), layer);
}
