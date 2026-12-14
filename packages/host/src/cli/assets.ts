/** `forma assets`: check a program and copy the files its `File` holes name (RFC 0031). */
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { FileSource } from "@forma-language/core/source";
import type { JsonAbi, JsonResponse } from "../json-abi.js";
import { withFileSession } from "./file.js";
import { readCliModuleGraph, remapResponseForMarkdown } from "./markdown.js";
import { displayPath, report } from "./output.js";

export async function assetsCommand(abi: JsonAbi, args: readonly string[]): Promise<boolean> {
  const json = args.includes("--json");
  const rest = args.filter(arg => arg !== "--json");
  const at = rest.indexOf("--out");
  const out = at < 0 ? undefined : rest[at + 1];
  const paths = rest.filter((arg, i) => i !== at && i !== at + 1);
  if (!out || out.startsWith("-") || paths.length !== 1 || paths[0]!.startsWith("-")) return false;
  const { graph, packages, markdownPrograms, fileResolver: resolver } = readCliModuleGraph(paths[0]!);
  const checked = await withFileSession(abi, graph, packages, async sessionId => {
    const response = await abi.handleJson(JSON.stringify({ op: "typecheck", sessionId, sourceId: graph.entry }));
    const assets = (await abi.host.sessionInfo({ sessionId })).assets ?? [];
    return { response, assets };
  }, resolver);
  if (!("assets" in checked)) {
    report(remapResponseForMarkdown(checked, markdownPrograms), json, false);
    return true;
  }
  const response = remapResponseForMarkdown(checked.response, markdownPrograms);
  if (!response.ok) {
    report(response, json, false);
    return true;
  }
  const target = resolve(out);
  const assets: FileSource[] = [...checked.assets];
  for (const asset of assets) {
    // Package files (`pkg:<name>/<path>`) go under `pkg/`, keeping paths portable.
    const destination = resolve(target, ...asset.id.replace(/^pkg:/, "pkg/").split("/"));
    // Ids come from the resolver; refuse any that would write outside --out.
    if (!destination.startsWith(target + sep)) throw new Error(`Asset id ${asset.id} leaves the output directory.`);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(resolver.pathOf(asset.id)!, destination);
  }
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "assets.json"), `${JSON.stringify({ assets }, null, 2)}\n`, "utf8");
  const result: JsonResponse = { ok: true, value: { out: target, assets }, diagnostics: response.diagnostics };
  report(result, json, false);
  if (!json) process.stdout.write(`Copied ${assets.length} ${assets.length === 1 ? "file" : "files"} to ${displayPath(target)}\n`);
  return true;
}
