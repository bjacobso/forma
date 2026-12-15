import { Effect } from "effect";
import { formatLispSource } from "@forma-language/core/formatter";
import { diagnosticFromUnknown } from "@forma-language/core/diagnostic";
import type { Diagnostic } from "../types.js";
import type { JsonResponse } from "../json-abi.js";
import {
  extractMarkdownProgram,
  isMarkdownPath,
  remapMarkdownDiagnostic,
  spliceMarkdownBlocks,
  type MarkdownBlockUpdate,
} from "./markdown.js";
import { CliRuntime, NodeCliLayer, runCliEffect, type CliLayerInput } from "./runtime.js";

export function formatFilesEffect(
  paths: readonly string[],
  check: boolean,
): Effect.Effect<JsonResponse, never, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    const files: string[] = [];
    const diagnostics: Diagnostic[] = [];
    for (const path of paths) {
      const sourceId = runtime.path.resolve(runtime.cwd(), path);
      const readResult = yield* Effect.result(runtime.fs.readFileString(sourceId));
      if (readResult._tag === "Failure") {
        diagnostics.push({ code: "io/error", severity: "error", message: String(readResult.failure) });
        continue;
      }
      const source = readResult.success;
      if (isMarkdownPath(sourceId)) {
        const program = extractMarkdownProgram(source, sourceId);
        const updates: MarkdownBlockUpdate[] = [];
        let failed = false;
        for (const block of program.blocks) {
          const result = yield* Effect.result(formatLispSource(block.code));
          if (result._tag === "Failure") {
            const rawDiag = diagnosticFromUnknown(result.failure, "parse", sourceId);
            const mapping = program.mappings[block.blockIndex];
            const shifted = mapping && rawDiag.span
              ? {
                  ...rawDiag,
                  span: {
                    ...rawDiag.span,
                    startOffset: mapping.virtualStartOffset + rawDiag.span.startOffset,
                    endOffset: mapping.virtualStartOffset + rawDiag.span.endOffset,
                  },
                }
              : rawDiag;
            diagnostics.push(remapMarkdownDiagnostic(program, shifted));
            failed = true;
            continue;
          }
          const formattedBlock = result.success.replace(/\r?\n$/, "");
          if (formattedBlock !== block.code) {
            updates.push({ blockIndex: block.blockIndex, code: formattedBlock });
          }
        }
        if (failed) continue;
        const formatted = spliceMarkdownBlocks(source, updates);
        if (formatted !== source) {
          files.push(path);
          if (!check) {
            const writeResult = yield* Effect.result(runtime.fs.writeFileString(sourceId, formatted));
            if (writeResult._tag === "Failure") {
              diagnostics.push({ code: "io/error", severity: "error", message: String(writeResult.failure) });
            }
          }
        }
        continue;
      }
      const result = yield* Effect.result(formatLispSource(source));
      if (result._tag === "Failure") {
        diagnostics.push(diagnosticFromUnknown(result.failure, "parse", sourceId));
        continue;
      }
      if (result.success !== source) {
        files.push(path);
        if (!check) {
          const writeResult = yield* Effect.result(runtime.fs.writeFileString(sourceId, result.success));
          if (writeResult._tag === "Failure") {
            diagnostics.push({ code: "io/error", severity: "error", message: String(writeResult.failure) });
          }
        }
      }
    }
    return { ok: !diagnostics.length && (!check || !files.length), value: { files }, diagnostics };
  });
}

export async function formatFiles(
  paths: readonly string[],
  check: boolean,
  layer: CliLayerInput = NodeCliLayer,
): Promise<JsonResponse> {
  return runCliEffect(formatFilesEffect(paths, check), layer);
}
