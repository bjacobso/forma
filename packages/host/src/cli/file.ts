import { readFileSync, writeFileSync } from "node:fs";
import type { NodeFileResolver, NodePackages } from "@forma-language/core/node";
import { withFileResolver } from "@forma-language/core/source";
import { moduleMechanicsDeclarations, type ModuleGraph } from "@forma-language/core/modules";
import { isKFloat, isKKeyword, isKSymbol, mapKeyValue, type KValue } from "@forma-language/core/evaluator";
import { JsonAbi, type JsonResponse } from "../json-abi.js";
import { authorNames } from "@forma-language/core/diagnostic";
import { parseJournalJsonl, serializeJournalJsonl, type HostCallJournal, type JournalRequest } from "../journal.js";
import type { EvaluationState } from "../types.js";
import { readCliModuleGraph, remapDiagnosticsForMarkdown, remapResponseForMarkdown } from "./markdown.js";

/** Plain JSON for elaborated IR: records become objects keyed without the leading ':'. */
function plain(value: KValue): unknown {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (isKFloat(value)) return Number.isFinite(value.value) ? value.value : String(value.value);
  if (isKSymbol(value)) return authorNames(value.name);
  if (isKKeyword(value)) return value.name;
  if (Array.isArray(value)) return value.map(plain);
  if (value instanceof Map)
    return Object.fromEntries([...value].map(([key, v]) => [String(mapKeyValue(key)).replace(/^:/, ""), plain(v)]));
  return String(value);
}

/** Each module's form applications, after the mechanics declarations. */
function formApplications(graph: ModuleGraph) {
  return graph.modules.flatMap((module) =>
    (module.compileTime?.elaborated() ?? []).map((application) => ({
      summary: {
        kind: "FormApplication",
        form: application.form,
        ...(application.name ? { name: application.name } : {}),
        moduleId: module.id,
      },
      payload: plain(application.ir),
      span: application.span,
    })),
  );
}

export interface FileRunOptions {
  readonly unchecked?: boolean | undefined;
  readonly recordPath?: string | undefined;
  readonly replayPath?: string | undefined;
  readonly allowProgramMismatch?: boolean | undefined;
}

export async function file(
  abi: JsonAbi,
  operation: string,
  path: string,
  uncheckedOrOptions: boolean | FileRunOptions = false,
): Promise<JsonResponse> {
  const options: FileRunOptions =
    typeof uncheckedOrOptions === "boolean" ? { unchecked: uncheckedOrOptions } : uncheckedOrOptions;
  const unchecked = options.unchecked === true;
  let replayJournal: HostCallJournal | undefined;
  if (operation === "evaluate" && options.replayPath !== undefined) {
    try {
      replayJournal = parseJournalJsonl(readFileSync(options.replayPath, "utf8"));
    } catch (error) {
      return {
        ok: false,
        diagnostics: [
          {
            code: "journal/invalid",
            severity: "error",
            message: error instanceof Error ? error.message : String(error),
            phase: "evaluate",
          },
        ],
      };
    }
  }
  const { graph, packages, markdownPrograms, fileResolver } = readCliModuleGraph(path);
  const response = await withFileSession(abi, graph, packages, async (sessionId) => {
    const request = { sessionId, sourceId: graph.entry };
    if (operation === "typecheck") return await abi.handleJson(JSON.stringify({ op: "typecheck", ...request }));
    if (operation === "evaluate") {
      if (replayJournal && replayJournal.header.builtins.length > 0) {
        await abi.host.configureSession({
          sessionId,
          hostBuiltins: replayJournal.header.builtins.map((b) => ({
            name: b.name,
            arity: { min: 0 },
            typeScheme: { kind: "variadic-function", params: [], rest: { kind: "any" }, result: { kind: "any" } },
            handler: { kind: "host-effect", effect: b.effect },
          })),
        });
      }
      // Evaluation does not typecheck by itself; an ill-typed program is not run.
      if (!unchecked) {
        const checked = await abi.handleJson(JSON.stringify({ op: "typecheck", ...request }));
        if (!checked.ok) return checked;
      }
      const journal: JournalRequest | undefined = replayJournal
        ? {
            mode: "replay",
            journal: replayJournal,
            ...(options.allowProgramMismatch ? { allowProgramMismatch: true } : {}),
            ...(options.recordPath ? { record: true } : {}),
          }
        : options.recordPath
          ? { mode: "record" }
          : undefined;
      const evalResponse = await abi.handleJson(
        JSON.stringify({ op: "evaluateInSession", ...request, ...(journal ? { journal } : {}) }),
      );
      if (options.recordPath && evalResponse.value && typeof evalResponse.value === "object") {
        const state = evalResponse.value as EvaluationState;
        if ((state.status === "completed" || state.status === "failed") && state.journal) {
          writeFileSync(options.recordPath, serializeJournalJsonl(state.journal), "utf8");
        }
      }
      return evalResponse;
    }
    if (operation === "interface") return await abi.handleJson(JSON.stringify({ op: "moduleGraph", ...request }));
    const { value: { result, applications } } = withFileResolver(fileResolver, () => {
      const result = moduleMechanicsDeclarations(graph);
      return { result, applications: result.diagnostics.some(d => d.severity === "error") ? [] : formApplications(graph) };
    }, graph.entry);
    const diagnostics = remapDiagnosticsForMarkdown(result.diagnostics, markdownPrograms);
    const ok = !diagnostics.some(d => d.severity === "error");
    return { ok, value: ok ? [...result.declarations, ...applications] : result.declarations, diagnostics };
  }, fileResolver);
  return remapResponseForMarkdown(response, markdownPrograms);
}

/** Share module loading and guaranteed session cleanup across CLI transports. */
export async function withFileSession<T>(abi: JsonAbi, graph: ModuleGraph, packages: NodePackages | undefined, action: (sessionId: string) => Promise<T>, fileResolver?: NodeFileResolver): Promise<T | JsonResponse> {
  const opened = await abi.handleJson('{"op":"openSession"}');
  if (!opened.ok) return opened;
  const { sessionId } = opened.value as {sessionId:string};
  try {
    if (packages || fileResolver) await abi.host.configureSession({ sessionId, ...(fileResolver ? { fileResolver } : {}), ...(packages ? { packages: packages.table } : {}) });
    const loaded = await abi.host.loadSourceBundle({ sessionId, sources: graph.modules.map(m => ({ kind: "source", sourceId: m.id, source: m.source })) });
    if (loaded.diagnostics.some(d => d.severity === "error")) return {ok:false, diagnostics:loaded.diagnostics};
    return await action(sessionId);
  } finally { await abi.handleJson(JSON.stringify({op:"closeSession",sessionId})); }
}

