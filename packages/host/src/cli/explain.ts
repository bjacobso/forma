import { Effect, Exit } from "effect";
import { diagnosticCatalog } from "@forma-language/core/diagnostic";
import {
  findFormaRoot,
  loadPreludeFromPackage,
  readFormaManifest,
} from "@forma-language/core/node";
import {
  discoverPreludeDiagnostics,
  isPreludeBundle,
  normalizePreludeDiagnostics,
  type DiscoveredPreludeDiagnostic,
  type PreludeBundle,
  type PreludeDiagnosticEntry,
} from "@forma-language/core/preludes";
import { extractMarkdownProgram, isMarkdownPath } from "./markdown.js";
import { printJsonEffect, reportEffect } from "./output.js";
import {
  CliRuntime,
  NodeCliLayer,
  runCliEffectSync,
  type CliLayerInput,
  type CliRuntimeService,
} from "./runtime.js";

export interface ExplainOptions {
  readonly diagnosticsPath?: string;
  readonly preludePath?: string;
  readonly preludePaths?: readonly string[];
  readonly cwd?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeCode(code: string): string {
  return code.startsWith(":") ? code.slice(1) : code;
}

function firstNonEmptyString(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function toDiagnosticEntry(value: unknown, fallbackCode?: string): PreludeDiagnosticEntry | undefined {
  if (!isPlainRecord(value)) return undefined;
  const rawCode = typeof value["code"] === "string" && value["code"].length > 0
    ? value["code"]
    : fallbackCode;
  if (!rawCode) return undefined;
  const summary = firstNonEmptyString(value["summary"], value["title"], value["message"]);
  const explanation = firstNonEmptyString(
    value["explanation"],
    value["help"],
    value["hint"],
    value["description"],
  );
  if (summary === undefined && explanation === undefined) return undefined;
  return {
    ...value,
    code: rawCode,
    summary: summary ?? "",
    ...(explanation !== undefined ? { explanation } : {}),
  };
}

function extractDiagnosticEntries(raw: unknown): readonly PreludeDiagnosticEntry[] {
  if (raw === undefined || raw === null) return [];
  if (isPreludeBundle(raw)) {
    return extractDiagnosticEntries(raw.diagnostics);
  }
  if (Array.isArray(raw)) {
    const normalized = normalizePreludeDiagnostics(raw as PreludeBundle["diagnostics"]);
    if (normalized !== undefined && normalized.length === raw.length) {
      return normalized;
    }
    const entries: PreludeDiagnosticEntry[] = [];
    for (const item of raw) {
      const entry = toDiagnosticEntry(item);
      if (entry) entries.push(entry);
    }
    return entries;
  }
  if (isPlainRecord(raw)) {
    if (Array.isArray(raw["entries"])) {
      return extractDiagnosticEntries(raw["entries"]);
    }
    const entries: PreludeDiagnosticEntry[] = [];
    for (const [key, value] of Object.entries(raw)) {
      const entry = toDiagnosticEntry(value, key);
      if (entry) entries.push(entry);
    }
    if (entries.length > 0) return entries;
    return normalizePreludeDiagnostics(raw) ?? [];
  }
  return [];
}

function readTextSilently(runtime: CliRuntimeService, absPath: string): string | undefined {
  const exit = Effect.runSyncExit(runtime.fs.readFileString(absPath));
  return Exit.isSuccess(exit) ? exit.value : undefined;
}

function readJsonFileSilently(runtime: CliRuntimeService, absPath: string): unknown {
  const existsExit = Effect.runSyncExit(runtime.fs.exists(absPath));
  if (Exit.isFailure(existsExit) || !existsExit.value) return undefined;
  const raw = readTextSilently(runtime, absPath);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function isDirSync(runtime: CliRuntimeService, absPath: string): boolean {
  const exit = Effect.runSyncExit(runtime.fs.isDirectory(absPath));
  return Exit.isSuccess(exit) && exit.value;
}

interface VirtualFormaManifest {
  readonly root: string;
  readonly diagnostics?: string;
  readonly preludeBundle?: string;
  readonly preludePaths: readonly string[];
}

function findVirtualFormaManifest(
  runtime: CliRuntimeService,
  startDir: string,
): VirtualFormaManifest | undefined {
  let dir = runtime.path.resolve(runtime.cwd(), startDir);
  for (;;) {
    const formaJson = readJsonFileSilently(runtime, runtime.path.join(dir, "forma.json"));
    const pkgJson = readJsonFileSilently(runtime, runtime.path.join(dir, "package.json"));
    const formaBlock = isPlainRecord(formaJson)
      ? formaJson
      : isPlainRecord(pkgJson) && isPlainRecord(pkgJson["forma"])
        ? pkgJson["forma"]
        : undefined;
    if (formaBlock) {
      const preludeRaw = formaBlock["prelude"];
      const preludePaths =
        typeof preludeRaw === "string"
          ? [preludeRaw]
          : Array.isArray(preludeRaw)
            ? preludeRaw.filter((p): p is string => typeof p === "string")
            : [];
      return {
        root: dir,
        ...(typeof formaBlock["diagnostics"] === "string"
          ? { diagnostics: formaBlock["diagnostics"] }
          : {}),
        ...(typeof formaBlock["preludeBundle"] === "string"
          ? { preludeBundle: formaBlock["preludeBundle"] }
          : {}),
        preludePaths,
      };
    }
    const parent = runtime.path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function loadDiagnosticsFromDirectory(
  runtime: CliRuntimeService,
  dir: string,
  checkSiblingDiagnostics = false,
): readonly PreludeDiagnosticEntry[] {
  if (runtime.kind === "node") {
    try {
      const loaded = loadPreludeFromPackage(dir);
      const raw = "preludeBundle" in loaded ? loaded.preludeBundle.diagnostics : loaded.diagnostics;
      const entries = extractDiagnosticEntries(raw);
      if (entries.length > 0) return entries;
    } catch {
      // Fall through to manifest / conventional lookup.
    }

    let root: string | undefined;
    try {
      root = findFormaRoot(dir);
      if (root !== undefined) {
        const manifest = readFormaManifest(root);
        if (manifest.diagnostics !== undefined) {
          const parsed = readJsonFileSilently(runtime, runtime.path.resolve(root, manifest.diagnostics));
          const entries = extractDiagnosticEntries(parsed);
          if (entries.length > 0) return entries;
        }
        if (manifest.preludeBundle !== undefined) {
          const parsed = readJsonFileSilently(runtime, runtime.path.resolve(root, manifest.preludeBundle));
          const entries = extractDiagnosticEntries(parsed);
          if (entries.length > 0) return entries;
        }
      }
    } catch {
      // Fall through to conventional path lookup.
    }

    const conventionalPath = runtime.path.join(root ?? dir, "prelude", "diagnostics.json");
    const conventionalEntries = extractDiagnosticEntries(readJsonFileSilently(runtime, conventionalPath));
    if (conventionalEntries.length > 0) return conventionalEntries;

    if (checkSiblingDiagnostics) {
      const siblingEntries = extractDiagnosticEntries(
        readJsonFileSilently(runtime, runtime.path.join(dir, "diagnostics.json")),
      );
      if (siblingEntries.length > 0) return siblingEntries;
    }

    return [];
  }

  // Runtime-neutral virtual filesystem lookup
  const manifest = findVirtualFormaManifest(runtime, dir);
  if (manifest) {
    if (manifest.diagnostics !== undefined) {
      const parsed = readJsonFileSilently(runtime, runtime.path.resolve(manifest.root, manifest.diagnostics));
      const entries = extractDiagnosticEntries(parsed);
      if (entries.length > 0) return entries;
    }
    if (manifest.preludeBundle !== undefined) {
      const parsed = readJsonFileSilently(runtime, runtime.path.resolve(manifest.root, manifest.preludeBundle));
      const entries = extractDiagnosticEntries(parsed);
      if (entries.length > 0) return entries;
    }
  }

  const conventionalPath = runtime.path.join(manifest?.root ?? dir, "prelude", "diagnostics.json");
  const conventionalEntries = extractDiagnosticEntries(readJsonFileSilently(runtime, conventionalPath));
  if (conventionalEntries.length > 0) return conventionalEntries;

  if (checkSiblingDiagnostics) {
    const siblingEntries = extractDiagnosticEntries(
      readJsonFileSilently(runtime, runtime.path.join(dir, "diagnostics.json")),
    );
    if (siblingEntries.length > 0) return siblingEntries;
  }

  return [];
}

function loadDiagnosticsFromPreludePath(
  runtime: CliRuntimeService,
  absPath: string,
): readonly PreludeDiagnosticEntry[] {
  const existsExit = Effect.runSyncExit(runtime.fs.exists(absPath));
  if (Exit.isFailure(existsExit) || !existsExit.value) return [];
  const isDir = isDirSync(runtime, absPath);
  if (!isDir) {
    const parsed = readJsonFileSilently(runtime, absPath);
    if (isPreludeBundle(parsed)) {
      return extractDiagnosticEntries(parsed.diagnostics);
    }
    return loadDiagnosticsFromDirectory(runtime, runtime.path.dirname(absPath), true);
  }
  return loadDiagnosticsFromDirectory(runtime, absPath, true);
}

function discoverDiagnosticsFromPreludePath(
  runtime: CliRuntimeService,
  absPath: string,
): readonly DiscoveredPreludeDiagnostic[] {
  const existsExit = Effect.runSyncExit(runtime.fs.exists(absPath));
  if (Exit.isFailure(existsExit) || !existsExit.value) return [];
  const isDir = isDirSync(runtime, absPath);
  if (!isDir) {
    const rawText = readTextSilently(runtime, absPath);
    if (rawText === undefined) return [];
    try {
      const parsed = JSON.parse(rawText);
      if (isPreludeBundle(parsed)) {
        return discoverPreludeDiagnostics(parsed.preludes.map((p) => ({ sourceId: p.id, source: p.source })));
      }
    } catch {
      // Not JSON; treat as Forma or literate Markdown prelude source.
    }
    const source = isMarkdownPath(absPath) ? extractMarkdownProgram(rawText, absPath).code : rawText;
    return discoverPreludeDiagnostics([{ sourceId: absPath, source }]);
  }
  if (runtime.kind === "node") {
    try {
      const loaded = loadPreludeFromPackage(absPath);
      const sources = "preludeBundle" in loaded ? loaded.preludeBundle.preludes : loaded.preludes;
      return discoverPreludeDiagnostics(sources.map((p) => ({ sourceId: p.id, source: p.source })));
    } catch {
      return [];
    }
  }
  const manifest = findVirtualFormaManifest(runtime, absPath);
  if (!manifest) return [];
  if (manifest.preludeBundle !== undefined) {
    const parsed = readJsonFileSilently(runtime, runtime.path.resolve(manifest.root, manifest.preludeBundle));
    if (isPreludeBundle(parsed)) {
      return discoverPreludeDiagnostics(parsed.preludes.map((p) => ({ sourceId: p.id, source: p.source })));
    }
  }
  const sources: { sourceId: string; source: string }[] = [];
  for (const relPath of manifest.preludePaths) {
    const full = runtime.path.resolve(manifest.root, relPath);
    const raw = readTextSilently(runtime, full);
    if (raw !== undefined) {
      const source = isMarkdownPath(full) ? extractMarkdownProgram(raw, full).code : raw;
      sources.push({ sourceId: full, source });
    }
  }
  return sources.length > 0 ? discoverPreludeDiagnostics(sources) : [];
}

function enrichWithDiscoveredForms(
  entry: PreludeDiagnosticEntry,
  discovered: DiscoveredPreludeDiagnostic | undefined,
): PreludeDiagnosticEntry {
  if (!discovered || discovered.forms.length === 0 || "forms" in entry) {
    return entry;
  }
  return { ...entry, forms: discovered.forms };
}

function findEntryByCode(
  entries: readonly PreludeDiagnosticEntry[],
  normalizedCode: string,
): PreludeDiagnosticEntry | undefined {
  return entries.find((entry) => normalizeCode(entry.code) === normalizedCode);
}

function renderDomainEntryEffect(
  entry: PreludeDiagnosticEntry,
  json: boolean,
): Effect.Effect<void, never, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    if (json) {
      yield* printJsonEffect({ ok: true, value: entry, diagnostics: [] });
      return;
    }
    const heading = entry.summary ? `${entry.code}: ${entry.summary}` : entry.code;
    const body = entry.explanation ? `\n\n${entry.explanation}` : "";
    yield* runtime.stdio.writeStdout(`${heading}${body}\n`);
  });
}

export function explainEffect(
  code: string,
  json: boolean,
  options: ExplainOptions = {},
): Effect.Effect<void, never, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    const normalized = normalizeCode(code);
    const builtIn = diagnosticCatalog.get(code) ?? (normalized !== code ? diagnosticCatalog.get(normalized) : undefined);
    if (builtIn) {
      if (json) yield* printJsonEffect({ ok: true, value: builtIn, diagnostics: [] });
      else yield* runtime.stdio.writeStdout(`${builtIn.code}: ${builtIn.summary}\n\n${builtIn.explanation}\n`);
      return;
    }

    const cwd = runtime.path.resolve(options.cwd ?? runtime.cwd());
    const preludePaths = [
      ...(options.preludePath !== undefined ? [options.preludePath] : []),
      ...(options.preludePaths ?? []),
    ].map((p) => runtime.path.resolve(cwd, p));

    const discoveredFromPreludes = (): DiscoveredPreludeDiagnostic | undefined => {
      for (const absPath of preludePaths) {
        const discovered = discoverDiagnosticsFromPreludePath(runtime, absPath);
        const hit = discovered.find((entry) => normalizeCode(entry.code) === normalized);
        if (hit) return hit;
      }
      return undefined;
    };

    if (options.diagnosticsPath !== undefined) {
      const absPath = runtime.path.resolve(cwd, options.diagnosticsPath);
      const readResult = yield* Effect.result(runtime.fs.readFileString(absPath));
      if (readResult._tag === "Failure") {
        const error = readResult.failure;
        yield* reportEffect(
          {
            ok: false,
            diagnostics: [
              {
                code: "io/error",
                severity: "error",
                message: `Cannot read diagnostics file ${absPath}: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
          },
          json,
        );
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(readResult.success);
      } catch (error) {
        yield* reportEffect(
          {
            ok: false,
            diagnostics: [
              {
                code: "bundle/invalid-diagnostics",
                severity: "error",
                message: `Cannot parse diagnostics JSON ${absPath}: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
          },
          json,
        );
        return;
      }
      const match = findEntryByCode(extractDiagnosticEntries(parsed), normalized);
      if (match) {
        yield* renderDomainEntryEffect(enrichWithDiscoveredForms(match, discoveredFromPreludes()), json);
        return;
      }
    }

    if (preludePaths.length > 0) {
      const discovered = discoveredFromPreludes();
      for (const absPath of preludePaths) {
        const richMatch = findEntryByCode(loadDiagnosticsFromPreludePath(runtime, absPath), normalized);
        if (richMatch) {
          yield* renderDomainEntryEffect(enrichWithDiscoveredForms(richMatch, discovered), json);
          return;
        }
      }
      if (discovered) {
        yield* renderDomainEntryEffect(discovered, json);
        return;
      }
    } else if (options.diagnosticsPath === undefined) {
      const match = findEntryByCode(loadDiagnosticsFromDirectory(runtime, cwd), normalized);
      if (match) {
        yield* renderDomainEntryEffect(match, json);
        return;
      }
    }

    yield* reportEffect(
      {
        ok: false,
        diagnostics: [
          {
            code: "abi/unknown-code",
            severity: "error",
            message: `Unknown diagnostic code ${code}`,
            details: { name: code },
          },
        ],
      },
      json,
    );
  });
}

export function explain(
  code: string,
  json: boolean,
  options: ExplainOptions = {},
  layer: CliLayerInput = NodeCliLayer,
) {
  runCliEffectSync(explainEffect(code, json, options), layer);
}

/**
 * Runtime-neutral Effect handler for `forma explain`.
 *
 * Returns `false` on usage errors (so `cli.ts` prints usage and exits 64),
 * or `true` when the command ran.
 */
export function explainCommandEffect(
  args: readonly string[],
): Effect.Effect<boolean, never, CliRuntime> {
  return Effect.gen(function* () {
    let json = false;
    let diagnosticsPath: string | undefined;
    const preludePaths: string[] = [];
    const codes: string[] = [];

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--json") {
        json = true;
        continue;
      }
      if (arg === "--diagnostics" || arg === "--prelude") {
        const next = args[++i];
        if (!next || next.startsWith("-")) return false;
        if (arg === "--diagnostics") diagnosticsPath = next;
        else preludePaths.push(next);
        continue;
      }
      if (arg.startsWith("-")) return false;
      codes.push(arg);
    }

    if (codes.length !== 1) return false;
    yield* explainEffect(codes[0]!, json, {
      ...(diagnosticsPath !== undefined ? { diagnosticsPath } : {}),
      ...(preludePaths.length === 1
        ? { preludePath: preludePaths[0]! }
        : preludePaths.length > 1
          ? { preludePaths }
          : {}),
    });
    return true;
  });
}

/**
 * CLI handler for `forma explain`.
 *
 * Returns `false` on usage errors (so `cli.ts` prints usage and exits 64),
 * or `true` when the command ran.
 */
export function explainCommand(
  args: readonly string[],
  layer: CliLayerInput = NodeCliLayer,
): boolean {
  return runCliEffectSync(explainCommandEffect(args), layer);
}
