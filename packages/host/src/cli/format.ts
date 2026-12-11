import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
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

export async function formatFiles(paths: readonly string[], check: boolean): Promise<JsonResponse> {
  const files: string[] = [], diagnostics: Diagnostic[] = [];
  for (const path of paths) {
    const sourceId = resolve(path);
    try {
      const source = readFileSync(sourceId, "utf8");
      if (isMarkdownPath(sourceId)) {
        const program = extractMarkdownProgram(source, sourceId);
        const updates: MarkdownBlockUpdate[] = [];
        let failed = false;
        for (const block of program.blocks) {
          const result = await Effect.runPromise(Effect.result(formatLispSource(block.code)));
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
          if (!check) writeFileSync(sourceId, formatted, "utf8");
        }
        continue;
      }
      const result = await Effect.runPromise(Effect.result(formatLispSource(source)));
      if (result._tag === "Failure") {
        diagnostics.push(diagnosticFromUnknown(result.failure, "parse", sourceId));
        continue;
      }
      if (result.success !== source) {
        files.push(path);
        if (!check) writeFileSync(sourceId, result.success);
      }
    } catch (error) {
      diagnostics.push({ code: "io/error", severity: "error", message: String(error) });
    }
  }
  return { ok: !diagnostics.length && (!check || !files.length), value: { files }, diagnostics };
}
