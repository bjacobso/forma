import { evaluate, expand, parse, typecheck } from "@forma-language/core/engine";
import type { PassName } from "@forma-language/core/engine";
import { generateEmailProgram } from "@forma-language/prelude-email";
import { generateEffectProgram } from "@forma-language/core/mechanics";
import { compileEffectDemo } from "./effectCompiler";
import { compileMetaKitDemo } from "./metakitCompiler";
import { compilePreludeDemo } from "./preludeCompiler";
import {
  hasErrors,
  serializablePassResult,
  type RunRequest,
  type TimedPassResult,
  type WorkerResponse,
} from "./protocol";

const ctx: DedicatedWorkerGlobalScope = self as DedicatedWorkerGlobalScope;

ctx.onmessage = (event: MessageEvent<RunRequest>) => {
  void run(event.data);
};

async function run(request: RunRequest): Promise<void> {
  try {
    if (request.prelude !== undefined) {
      post({ kind: "result", result: compilePreludeDemo(request) });
      return;
    }
    if (request.dialect === "metakit") {
      post({ kind: "result", result: compileMetaKitDemo(request) });
      return;
    }
    if (request.dialect) {
      post({ kind: "result", result: compileEffectDemo(request, request.dialect === "email" ? generateEmailProgram : generateEffectProgram) });
      return;
    }
    const passResults: TimedPassResult[] = [];
    let stoppedAt: PassName | undefined;

    for (const pass of request.passes) {
      const started = performance.now();
      const result = await runPass(pass, request);
      const timed = serializablePassResult({
        ...result,
        durationMs: Math.max(0, performance.now() - started),
      } as TimedPassResult);
      passResults.push(timed as TimedPassResult);
      if (hasErrors(result)) {
        stoppedAt = pass;
        break;
      }
    }

    post({
      kind: "result",
      result: {
        id: request.id,
        sourceId: request.sourceId,
        passResults,
        diagnostics: passResults.flatMap((result) => result.diagnostics),
        ...(stoppedAt ? { stoppedAt } : {}),
      },
    });
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    post({
      kind: "fatal",
      id: request.id,
      message: err.message,
      stack: err.stack,
    });
  }
}

async function runPass(pass: PassName, request: RunRequest) {
  switch (pass) {
    case "parse":
      return parse({ sourceId: request.sourceId, source: request.source });
    case "expand":
      return expand({ sourceId: request.sourceId, source: request.source });
    case "typecheck":
      return typecheck({
        sourceId: request.sourceId,
        source: request.source,
        result: "per-expression",
      });
    case "evaluate":
      return await evaluate({
        sourceId: request.sourceId,
        source: request.source,
        stepLimit: 50_000,
      });
  }
}

function post(message: WorkerResponse): void {
  ctx.postMessage(message);
}

// Imports and handler installation have finished; execution timing can now begin.
post({ kind: "ready" });
