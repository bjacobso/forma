/** Check a program and copy exactly the bytes identified by its File holes. */
import { Effect } from "effect";
import { sha256Bytes } from "@forma-language/core/source";
import type { JsonAbi } from "../json-abi.js";
import { withFileSession } from "./file.js";
import { readCliModuleGraphEffect, remapResponseForMarkdown } from "./markdown.js";
import { displayPathWith, reportEffect } from "./output.js";
import { CliRuntime, NodeCliLayer, runCliEffect, type CliLayerInput } from "./runtime.js";

export function assetsEffect(abi: JsonAbi, args: readonly string[]) {
  return Effect.gen(function* () {
    const runtime = yield* CliRuntime;
    const { fs, path } = runtime;
    const json = args.includes("--json");
    const rest = args.filter(arg => arg !== "--json");
    const at = rest.indexOf("--out");
    const out = at < 0 ? undefined : rest[at + 1];
    const paths = rest.filter((_, i) => i !== at && i !== at + 1);
    if (!out || out.startsWith("-") || paths.length !== 1 || paths[0]!.startsWith("-")) return false;

    const { graph, packages, markdownPrograms, fileResolver } = yield* readCliModuleGraphEffect(paths[0]!);
    const checked = yield* Effect.tryPromise({
      try: () => withFileSession(abi, graph, packages, async sessionId => {
        const response = await abi.handleJson(JSON.stringify({ op: "typecheck", sessionId, sourceId: graph.entry }));
        const assets = (await abi.host.sessionInfo({ sessionId })).assets ?? [];
        return { response, assets };
      }, fileResolver),
      catch: error => error instanceof Error ? error : new Error(String(error)),
    });
    const response = remapResponseForMarkdown("assets" in checked ? checked.response : checked, markdownPrograms);
    if (!response.ok || !("assets" in checked)) {
      yield* reportEffect(response, json, false);
      return true;
    }

    const target = path.resolve(runtime.cwd(), out);
    const manifest = path.join(target, "assets.json");
    const seen = new Set([manifest]);
    const { assets } = checked;
    yield* fs.mkdir(target, { recursive: true });
    const root = yield* fs.realpath(target);
    for (const asset of assets) {
      const src = fileResolver?.pathOf(asset.id);
      const parts = asset.id.replace(/^pkg:/, "pkg/").split("/");
      const dest = path.resolve(target, ...parts);
      const relative = path.relative(target, dest);
      if (!src || !relative || relative === ".." || relative.startsWith(".." + path.sep) ||
          path.isAbsolute(relative) || seen.has(dest)) {
        return yield* Effect.fail(new Error("Invalid or conflicting asset destination: " + asset.id));
      }
      seen.add(dest);
      const bytes = yield* fs.readFileBytes(src);
      if (sha256Bytes(bytes) !== asset.sha256) return yield* Effect.fail(new Error("Asset changed: " + asset.id));
      let dir = root;
      for (const part of relative.split(path.sep).slice(0, -1)) {
        dir = path.join(dir, part);
        if (yield* fs.isSymbolicLink(dir)) return yield* Effect.fail(new Error("Symlink in asset output: " + dir));
        yield* fs.mkdir(dir, { recursive: true });
      }
      if (yield* fs.isSymbolicLink(dest)) return yield* Effect.fail(new Error("Symlink in asset output: " + dest));
      yield* fs.writeFileBytes(dest, bytes);
    }
    if (yield* fs.isSymbolicLink(manifest)) return yield* Effect.fail(new Error("Symlink at " + manifest));
    yield* fs.writeFileString(manifest, JSON.stringify({ assets }, null, 2) + "\n");
    yield* reportEffect({ ok: true, value: { out: target, assets }, diagnostics: response.diagnostics }, json, false);
    if (!json) yield* runtime.stdio.writeStdout(`Copied ${assets.length} ${assets.length === 1 ? "file" : "files"} to ${displayPathWith(runtime)(target)}\n`);
    return true;
  });
}

export function assetsCommand(abi: JsonAbi, args: readonly string[], layer: CliLayerInput = NodeCliLayer) {
  return runCliEffect(assetsEffect(abi, args), layer);
}
