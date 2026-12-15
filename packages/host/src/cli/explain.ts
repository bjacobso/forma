import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
import { printJson, report } from "./output.js";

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

function readJsonFileSilently(absPath: string): unknown {
  if (!existsSync(absPath)) return undefined;
  try {
    return JSON.parse(readFileSync(absPath, "utf8"));
  } catch {
    return undefined;
  }
}

function loadDiagnosticsFromDirectory(dir: string, checkSiblingDiagnostics = false): readonly PreludeDiagnosticEntry[] {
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
        const parsed = readJsonFileSilently(resolve(root, manifest.diagnostics));
        const entries = extractDiagnosticEntries(parsed);
        if (entries.length > 0) return entries;
      }
      if (manifest.preludeBundle !== undefined) {
        const parsed = readJsonFileSilently(resolve(root, manifest.preludeBundle));
        const entries = extractDiagnosticEntries(parsed);
        if (entries.length > 0) return entries;
      }
    }
  } catch {
    // Fall through to conventional path lookup.
  }

  const conventionalPath = join(root ?? dir, "prelude", "diagnostics.json");
  const conventionalEntries = extractDiagnosticEntries(readJsonFileSilently(conventionalPath));
  if (conventionalEntries.length > 0) return conventionalEntries;

  if (checkSiblingDiagnostics) {
    const siblingEntries = extractDiagnosticEntries(readJsonFileSilently(join(dir, "diagnostics.json")));
    if (siblingEntries.length > 0) return siblingEntries;
  }

  return [];
}

function loadDiagnosticsFromPreludePath(absPath: string): readonly PreludeDiagnosticEntry[] {
  let isDir = false;
  try {
    isDir = statSync(absPath).isDirectory();
  } catch {
    return [];
  }
  if (!isDir) {
    const parsed = readJsonFileSilently(absPath);
    if (isPreludeBundle(parsed)) {
      return extractDiagnosticEntries(parsed.diagnostics);
    }
    return loadDiagnosticsFromDirectory(dirname(absPath), true);
  }
  return loadDiagnosticsFromDirectory(absPath, true);
}

function discoverDiagnosticsFromPreludePath(absPath: string): readonly DiscoveredPreludeDiagnostic[] {
  let isDir = false;
  try {
    isDir = statSync(absPath).isDirectory();
  } catch {
    return [];
  }
  if (!isDir) {
    let rawText: string;
    try {
      rawText = readFileSync(absPath, "utf8");
    } catch {
      return [];
    }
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
  try {
    const loaded = loadPreludeFromPackage(absPath);
    const sources = "preludeBundle" in loaded ? loaded.preludeBundle.preludes : loaded.preludes;
    return discoverPreludeDiagnostics(sources.map((p) => ({ sourceId: p.id, source: p.source })));
  } catch {
    return [];
  }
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

function renderDomainEntry(entry: PreludeDiagnosticEntry, json: boolean): void {
  if (json) {
    printJson({ ok: true, value: entry, diagnostics: [] });
    return;
  }
  const heading = entry.summary ? `${entry.code}: ${entry.summary}` : entry.code;
  const body = entry.explanation ? `\n\n${entry.explanation}` : "";
  process.stdout.write(`${heading}${body}\n`);
}

export function explain(code: string, json: boolean, options: ExplainOptions = {}) {
  const normalized = normalizeCode(code);
  const builtIn = diagnosticCatalog.get(code) ?? (normalized !== code ? diagnosticCatalog.get(normalized) : undefined);
  if (builtIn) {
    if (json) printJson({ ok: true, value: builtIn, diagnostics: [] });
    else process.stdout.write(`${builtIn.code}: ${builtIn.summary}\n\n${builtIn.explanation}\n`);
    return;
  }

  const cwd = resolve(options.cwd ?? process.cwd());
  const preludePaths = [
    ...(options.preludePath !== undefined ? [options.preludePath] : []),
    ...(options.preludePaths ?? []),
  ].map((p) => resolve(cwd, p));

  const discoveredFromPreludes = (): DiscoveredPreludeDiagnostic | undefined => {
    for (const absPath of preludePaths) {
      const discovered = discoverDiagnosticsFromPreludePath(absPath);
      const hit = discovered.find((entry) => normalizeCode(entry.code) === normalized);
      if (hit) return hit;
    }
    return undefined;
  };

  if (options.diagnosticsPath !== undefined) {
    const absPath = resolve(cwd, options.diagnosticsPath);
    let rawText: string;
    try {
      rawText = readFileSync(absPath, "utf8");
    } catch (error) {
      report(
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
      parsed = JSON.parse(rawText);
    } catch (error) {
      report(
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
      renderDomainEntry(enrichWithDiscoveredForms(match, discoveredFromPreludes()), json);
      return;
    }
  }

  if (preludePaths.length > 0) {
    const discovered = discoveredFromPreludes();
    for (const absPath of preludePaths) {
      const richMatch = findEntryByCode(loadDiagnosticsFromPreludePath(absPath), normalized);
      if (richMatch) {
        renderDomainEntry(enrichWithDiscoveredForms(richMatch, discovered), json);
        return;
      }
    }
    if (discovered) {
      renderDomainEntry(discovered, json);
      return;
    }
  } else if (options.diagnosticsPath === undefined) {
    const match = findEntryByCode(loadDiagnosticsFromDirectory(cwd), normalized);
    if (match) {
      renderDomainEntry(match, json);
      return;
    }
  }

  report({ ok: false, diagnostics: [{ code: "abi/unknown-code", severity: "error", message: `Unknown diagnostic code ${code}`, details: { name: code } }] }, json);
}

/**
 * CLI handler for `forma explain`.
 *
 * Returns `false` on usage errors (so `cli.ts` prints usage and exits 64),
 * or `true` when the command ran.
 */
export function explainCommand(args: readonly string[]): boolean {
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
  explain(codes[0]!, json, {
    ...(diagnosticsPath !== undefined ? { diagnosticsPath } : {}),
    ...(preludePaths.length === 1
      ? { preludePath: preludePaths[0]! }
      : preludePaths.length > 1
        ? { preludePaths }
        : {}),
  });
  return true;
}
