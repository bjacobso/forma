import { Effect } from "effect";
import { generateTypeSchemas } from "@forma-language/core/mechanics";
import type { JsonResponse } from "../json-abi.js";
import { CliRuntime, NodeCliLayer, runCliEffectSync, type CliLayerInput } from "./runtime.js";

export function schemaBuildEffect(
  args: readonly string[],
): Effect.Effect<JsonResponse, Error, CliRuntime> {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    const paths: string[] = [];
    let out: string | undefined;
    let check = false;
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]!;
      if (arg === "--check") check = true;
      else if (arg === "--out" && args[index + 1] && !args[index + 1]!.startsWith("--")) out = args[++index];
      else if (arg.startsWith("-")) return yield* Effect.fail(new Error(`Unknown schema option ${arg}`));
      else paths.push(arg);
    }
    if (!out || !paths.length) {
      return yield* Effect.fail(new Error("schema requires sources and --out <dir>"));
    }
    const sources: { sourceId: string; source: string }[] = [];
    for (const path of paths) {
      const sourceId = runtime.path.resolve(runtime.cwd(), path);
      const source = yield* runtime.fs.readFileString(path);
      sources.push({ sourceId, source });
    }
    const result = generateTypeSchemas(sources);
    if (!result.ok) return { ok: false, diagnostics: [...result.diagnostics] };
    const files = Object.entries(result.files).map(([name, text]) => ({
      path: runtime.path.join(out!, name),
      text,
    }));
    if (check) {
      const diagnostics: { code: string; severity: "error"; message: string }[] = [];
      for (const file of files) {
        const exists = yield* runtime.fs.exists(file.path);
        let upToDate = false;
        if (exists) {
          const existing = yield* Effect.result(runtime.fs.readFileString(file.path));
          upToDate = existing._tag === "Success" && existing.success === file.text;
        }
        if (!upToDate) {
          diagnostics.push({
            code: "schema/stale",
            severity: "error" as const,
            message: `${file.path} is missing or stale; rerun forma schema without --check.`,
          });
        }
      }
      return { ok: diagnostics.length === 0, value: { files: files.map(file => file.path) }, diagnostics };
    }
    yield* runtime.fs.mkdir(out, { recursive: true });
    for (const file of files) {
      yield* runtime.fs.writeFileString(file.path, file.text);
    }
    return { ok: true, value: { files: files.map(file => file.path) }, diagnostics: [] };
  });
}

export function schemaBuild(
  args: readonly string[],
  layer: CliLayerInput = NodeCliLayer,
): JsonResponse {
  return runCliEffectSync(schemaBuildEffect(args), layer);
}
