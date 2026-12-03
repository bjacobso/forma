import { readFile } from "node:fs/promises";
import type { JsonAbi } from "../json-abi.js";
import { descriptionMarkdown } from "../description.js";
import { report } from "./output.js";
import {
  extractMarkdownProgram,
  isMarkdownPath,
  readCliModuleGraph,
  remapDiagnosticsForMarkdown,
  type ExtractedMarkdownProgram,
} from "./markdown.js";

export async function describe(abi: JsonAbi, args: readonly string[]): Promise<boolean> {
  let format = "md";
  let entry: string | undefined;
  const preludes: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--format") {
      format = args[++i] ?? "";
      if (format !== "md" && format !== "json") return false;
    } else if (arg === "--prelude") {
      const path = args[++i];
      if (!path || path.startsWith("-")) return false;
      preludes.push(path);
    } else if (arg.startsWith("-") || entry) return false;
    else entry = arg;
  }
  if ((!entry && !preludes.length) || (entry && preludes.length)) return false;
  const { sessionId } = await abi.host.openSession();
  const markdownPrograms = new Map<string, ExtractedMarkdownProgram>();
  try {
    if (entry) {
      const resolved = readCliModuleGraph(entry);
      for (const [id, prog] of resolved.markdownPrograms) markdownPrograms.set(id, prog);
      if (resolved.packages) await abi.host.configureSession({ sessionId, packages: resolved.packages.table });
      const loaded = await abi.host.loadSourceBundle({ sessionId, sources: resolved.graph.modules.map(module => ({ sourceId: module.id, source: module.source })) });
      if (loaded.diagnostics.some(d => d.severity === "error")) {
        report({ ok: false, diagnostics: remapDiagnosticsForMarkdown(loaded.diagnostics, markdownPrograms) }, format === "json");
        return true;
      }
    } else {
      for (const path of preludes) {
        const raw = await readFile(path, "utf8");
        let source = raw;
        if (isMarkdownPath(path)) {
          const prog = extractMarkdownProgram(raw, path);
          markdownPrograms.set(path, prog);
          source = prog.code;
        }
        const loaded = await abi.host.loadSource({ sessionId, sourceId: path, source, kind: "prelude" });
        if (loaded.diagnostics.some(d => d.severity === "error")) {
          report({ ok: false, diagnostics: remapDiagnosticsForMarkdown(loaded.diagnostics, markdownPrograms) }, format === "json");
          return true;
        }
      }
    }
    const result = await abi.host.describe({ sessionId });
    if (result.diagnostics.some(d => d.severity === "error")) report({ ok: false, diagnostics: remapDiagnosticsForMarkdown(result.diagnostics, markdownPrograms) }, format === "json");
    else process.stdout.write(format === "json" ? `${JSON.stringify(result, null, 2)}\n` : descriptionMarkdown(result));
    return true;
  } finally { await abi.host.closeSession({ sessionId }); }
}
