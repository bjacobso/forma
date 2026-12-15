/**
 * CLI Markdown integration for literate `.md` / `.forma.md` sources and ontology projection.
 *
 * Re-exports the canonical browser-safe Markdown engine from `@forma-language/core/source`
 * and Markdown ontology projection from `@forma-language/core/store-policies`, and adds
 * CLI-specific module-graph loading and diagnostic response remapping.
 */
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  resolveModuleGraph,
  type ModuleGraph,
  type ModuleResolver,
} from "@forma-language/core/modules";
import { nodeFileResolver, nodeModuleResolver, projectRoot, readNodePackages, type NodeFileResolver } from "@forma-language/core/node";
import { withFileResolver } from "@forma-language/core/source";
import {
  extractMarkdownProgram,
  isMarkdownPath,
  remapMarkdownDiagnostic,
  type ExtractedMarkdownProgram,
} from "@forma-language/core/source";
import type { Diagnostic as TsDiagnostic } from "@forma-language/core/diagnostic";
import type { Diagnostic } from "../types.js";
import type { JsonResponse } from "../json-abi.js";

export {
  isMarkdownPath,
  extractMarkdownBlocks,
  extractMarkdownProgram,
  remapMarkdownOffset,
  markdownOffsetToVirtualOffset,
  markdownPositionToVirtualOffset,
  remapMarkdownLoc,
  remapMarkdownSpan,
  remapMarkdownDiagnostic,
  remapMarkdownDiagnostics,
  spliceMarkdownBlocks,
  type MarkdownFenceOrigin,
  type ExtractedMarkdownBlock,
  type MarkdownBlockMapping,
  type ExtractedMarkdownProgram,
  type RemappedMarkdownPosition,
  type MarkdownBlockUpdate,
} from "@forma-language/core/source";

export {
  exportSnapshotToMarkdown,
  importMarkdownAsTransaction,
  moduleIdToMarkdownPath,
  type ExportMarkdownOptions,
  type ImportMarkdownOptions,
  type MarkdownDocumentInput,
  type ProjectedMarkdownModule,
} from "@forma-language/core/store-policies";

// ---------------------------------------------------------------------------
// CLI module-graph & diagnostic helpers
// ---------------------------------------------------------------------------

export interface CliModuleGraph {
  readonly graph: ModuleGraph;
  readonly packages: ReturnType<typeof readNodePackages>;
  readonly markdownPrograms: ReadonlyMap<string, ExtractedMarkdownProgram>;
  /** Resolves `File` holes inside the entry's project and installed packages (RFC 0031). */
  readonly fileResolver: NodeFileResolver;
}

/**
 * Resolve a CLI module graph supporting both `.lisp`/`.forma` and literate `.md`/`.forma.md`
 * files, returning extracted Markdown programs for exact diagnostic span remapping.
 */
export function readCliModuleGraph(entryPath: string): CliModuleGraph {
  const entryId = realpathSync(entryPath);
  const packages = readNodePackages(entryId);
  const baseResolver = nodeModuleResolver(packages);
  const markdownPrograms = new Map<string, ExtractedMarkdownProgram>();

  const loadSource = (id: string, raw: string): string => {
    if (!isMarkdownPath(id)) return raw;
    const program = extractMarkdownProgram(raw, id);
    markdownPrograms.set(id, program);
    return program.code;
  };

  const resolver: ModuleResolver = Object.assign(
    (specifier: string, importer: string) => {
      const resolved = baseResolver(specifier, importer);
      if (resolved) {
        return { id: resolved.id, source: loadSource(resolved.id, resolved.source) };
      }
      // Fallback: if a relative import omitted or used `.md`
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        const candidate = resolve(dirname(importer), specifier);
        try {
          const id = realpathSync(candidate);
          return { id, source: loadSource(id, readFileSync(id, "utf8")) };
        } catch {
          return undefined;
        }
      }
      return undefined;
    },
    baseResolver.listSiblings ? { listSiblings: baseResolver.listSiblings } : {},
  );

  const entryRaw = readFileSync(entryId, "utf8");
  const fileResolver = nodeFileResolver(projectRoot(entryId), packages);
  // Resolving the graph runs form checks, so `File` holes resolve here too.
  const { value: graph } = withFileResolver(fileResolver, () => resolveModuleGraph(
    { id: entryId, source: loadSource(entryId, entryRaw) },
    resolver,
    packages ? { packages: packages.table } : {},
  ), entryId);

  return { graph, packages, markdownPrograms, fileResolver };
}

export function remapDiagnosticsForMarkdown<
  D extends Pick<Diagnostic, "span" | "related" | "fix" | "repairs">,
>(
  diagnostics: readonly D[],
  markdownPrograms: ReadonlyMap<string, ExtractedMarkdownProgram>,
): readonly D[] {
  if (markdownPrograms.size === 0 || diagnostics.length === 0) return diagnostics;
  return diagnostics.map((diag) => {
    const sourceId = diag.span?.sourceId;
    if (sourceId) {
      const program = markdownPrograms.get(sourceId);
      if (program) return remapMarkdownDiagnostic(program, diag as unknown as TsDiagnostic) as unknown as D;
    }
    let current = diag;
    for (const program of markdownPrograms.values()) {
      current = remapMarkdownDiagnostic(program, current as unknown as TsDiagnostic) as unknown as D;
    }
    return current;
  });
}

export function remapResponseForMarkdown(
  response: JsonResponse,
  markdownPrograms: ReadonlyMap<string, ExtractedMarkdownProgram>,
): JsonResponse {
  if (markdownPrograms.size === 0) return response;
  const diagnostics = remapDiagnosticsForMarkdown(response.diagnostics, markdownPrograms);
  if (!response.value || typeof response.value !== "object" || Array.isArray(response.value)) {
    return { ...response, diagnostics };
  }
  const value = { ...(response.value as Record<string, unknown>) };
  if (Array.isArray(value["diagnostics"])) {
    value["diagnostics"] = remapDiagnosticsForMarkdown(value["diagnostics"] as Diagnostic[], markdownPrograms);
  }
  if (value["result"] && typeof value["result"] === "object" && !Array.isArray(value["result"])) {
    const result = { ...(value["result"] as Record<string, unknown>) };
    if (Array.isArray(result["diagnostics"])) {
      result["diagnostics"] = remapDiagnosticsForMarkdown(result["diagnostics"] as Diagnostic[], markdownPrograms);
    }
    value["result"] = result;
  }
  return { ...response, value, diagnostics };
}
