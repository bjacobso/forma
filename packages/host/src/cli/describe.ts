import { Effect } from "effect";
import { discoverPreludeDiagnostics, type PreludeDiagnosticEntry } from "@forma-language/core/preludes";
import type { JsonAbi } from "../json-abi.js";
import { descriptionMarkdown } from "../description.js";
import { reportEffect } from "./output.js";
import {
  extractMarkdownProgram,
  isMarkdownPath,
  readCliModuleGraphEffect,
  remapDiagnosticsForMarkdown,
  type ExtractedMarkdownProgram,
} from "./markdown.js";
import { CliRuntime, NodeCliLayer, runCliEffect, type CliLayerInput } from "./runtime.js";

export function describeEffect(
  abi: JsonAbi,
  args: readonly string[],
): Effect.Effect<boolean, Error, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    let format = "md";
    let entry: string | undefined;
    const preludes: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--format") {
        format = args[++i] ?? "";
        if (format !== "md" && format !== "json") return false;
      } else if (arg === "--json") {
        format = "json";
      } else if (arg === "--prelude") {
        const path = args[++i];
        if (!path || path.startsWith("-")) return false;
        preludes.push(path);
      } else if (arg.startsWith("-") || entry) return false;
      else entry = arg;
    }
    if ((!entry && !preludes.length) || (entry && preludes.length)) return false;

    const { sessionId } = yield* Effect.promise(() => abi.host.openSession());
    const markdownPrograms = new Map<string, ExtractedMarkdownProgram>();
    const loadedPreludes: { readonly sourceId: string; readonly source: string }[] = [];

    const runBody = Effect.gen(function* () {
      if (entry) {
        const resolved = yield* readCliModuleGraphEffect(entry);
        for (const [id, prog] of resolved.markdownPrograms) markdownPrograms.set(id, prog);
        if (resolved.packages) {
          yield* Effect.promise(() =>
            abi.host.configureSession({ sessionId, packages: resolved.packages!.table }),
          );
        }
        const loaded = yield* Effect.promise(() =>
          abi.host.loadSourceBundle({
            sessionId,
            sources: resolved.graph.modules.map(module => ({ sourceId: module.id, source: module.source })),
          }),
        );
        if (loaded.diagnostics.some(d => d.severity === "error")) {
          yield* reportEffect(
            { ok: false, diagnostics: remapDiagnosticsForMarkdown(loaded.diagnostics, markdownPrograms) },
            format === "json",
          );
          return true;
        }
      } else {
        for (const path of preludes) {
          const raw = yield* runtime.fs.readFileString(path);
          let source = raw;
          if (isMarkdownPath(path)) {
            const prog = extractMarkdownProgram(raw, path);
            markdownPrograms.set(path, prog);
            source = prog.code;
          }
          loadedPreludes.push({ sourceId: path, source });
          const loaded = yield* Effect.promise(() =>
            abi.host.loadSource({ sessionId, sourceId: path, source, kind: "prelude" }),
          );
          if (loaded.diagnostics.some(d => d.severity === "error")) {
            yield* reportEffect(
              { ok: false, diagnostics: remapDiagnosticsForMarkdown(loaded.diagnostics, markdownPrograms) },
              format === "json",
            );
            return true;
          }
        }
      }

      const result = yield* Effect.promise(() => abi.host.describe({ sessionId }));
      if (result.diagnostics.some(d => d.severity === "error")) {
        yield* reportEffect(
          { ok: false, diagnostics: remapDiagnosticsForMarkdown(result.diagnostics, markdownPrograms) },
          format === "json",
        );
      } else {
        let described = result;
        if (loadedPreludes.length > 0) {
          const discovered = discoverPreludeDiagnostics(loadedPreludes);
          const mergedByCode = new Map<string, PreludeDiagnosticEntry>();
          for (const existing of result.diagnosticCatalog ?? []) {
            mergedByCode.set(existing.code, existing);
          }
          for (const item of discovered) {
            const existing = mergedByCode.get(item.code);
            if (existing) {
              if (!("forms" in existing) && item.forms.length > 0) {
                mergedByCode.set(item.code, { ...existing, forms: item.forms });
              }
            } else {
              mergedByCode.set(item.code, item);
            }
          }
          const mergedCatalog = [...mergedByCode.values()].sort((a, b) => a.code.localeCompare(b.code));
          if (mergedCatalog.length > 0) {
            described = { ...result, diagnosticCatalog: mergedCatalog };
          }
        }
        yield* runtime.stdio.writeStdout(
          format === "json" ? `${JSON.stringify(described, null, 2)}\n` : descriptionMarkdown(described),
        );
      }
      return true;
    });

    return yield* Effect.ensuring(
      runBody,
      Effect.promise(() => abi.host.closeSession({ sessionId })),
    );
  });
}

export async function describe(
  abi: JsonAbi,
  args: readonly string[],
  layer: CliLayerInput = NodeCliLayer,
): Promise<boolean> {
  return runCliEffect(describeEffect(abi, args), layer);
}
