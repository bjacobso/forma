import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { ModuleError } from "@forma-language/core/modules";
import {
  buildPreludeBundle,
  PreludeBundleError,
  renderPreludeBundleModule,
  type PreludeBundleModuleFormat,
} from "@forma-language/core/node";
import type { JsonResponse } from "../json-abi.js";
import { displayPath, printJson, report } from "./output.js";

function inferFormat(outPath: string): PreludeBundleModuleFormat | undefined {
  const ext = extname(outPath).toLowerCase();
  if (ext === ".ts" || ext === ".mts") return "ts";
  if (ext === ".mjs") return "mjs";
  if (ext === ".json") return "json";
  return undefined;
}

function parseFormat(value: string): PreludeBundleModuleFormat | undefined {
  if (value === "ts" || value === "mjs" || value === "json") return value;
  return undefined;
}

function splitPaths(raw: string): string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * CLI handler for `forma bundle-prelude`.
 *
 * Returns `false` on usage errors (so `cli.ts` prints usage and exits 64),
 * or `true` when the command ran (setting `process.exitCode = 1` on failure).
 */
export function bundlePreludeCommand(args: readonly string[]): boolean {
  let outPath: string | undefined;
  let explicitFormat: PreludeBundleModuleFormat | undefined;
  let diagnosticsPath: string | undefined;
  let name: string | undefined;
  let version: string | undefined;
  let rootDir: string | undefined;
  let includeSnapshot = true;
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
  const format = explicitFormat ?? inferFormat(outPath);
  if (!format) return false;

  const resolvedOut = resolve(outPath);

  try {
    const bundle = buildPreludeBundle({
      ...(rootDir !== undefined ? { rootDir } : {}),
      ...(preludes.length > 0 ? { preludes } : {}),
      ...(modules.length > 0 ? { modules } : {}),
      ...(diagnosticsPath !== undefined ? { diagnosticsPath } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(version !== undefined ? { version } : {}),
      includeSnapshot,
    });
    const rendered = renderPreludeBundleModule(bundle, format);
    mkdirSync(dirname(resolvedOut), { recursive: true });
    writeFileSync(resolvedOut, rendered, "utf8");

    const summary = {
      out: resolvedOut,
      format,
      name: bundle.name,
      ...(bundle.version !== undefined ? { version: bundle.version } : {}),
      digest: bundle.digest,
      preludes: bundle.preludes.map((entry) => entry.id),
      modules: (bundle.modules ?? []).map((entry) => entry.id),
      hasDiagnostics: bundle.diagnostics !== undefined,
      hasSnapshot: bundle.snapshot !== undefined,
      ...(bundle.snapshotKey !== undefined ? { snapshotKey: bundle.snapshotKey } : {}),
      bytes: Buffer.byteLength(rendered, "utf8"),
    };

    if (json) {
      printJson({ ok: true, value: summary, diagnostics: [] });
    } else {
      const snapshotText = bundle.snapshot !== undefined ? "with snapshot" : "without snapshot";
      process.stdout.write(
        `Wrote ${format} prelude bundle (${bundle.name}, ${bundle.preludes.length} prelude(s), ${snapshotText}, ${bundle.digest}) to ${displayPath(resolvedOut)}\n`,
      );
    }
    return true;
  } catch (error) {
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
    report(response, json, false);
    return true;
  }
}
