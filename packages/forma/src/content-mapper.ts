import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node";
import { createTypeScriptMapper, type TypeScriptMapperOptions } from "./typescript-mapper.js";

// Only the TypeScript mapper protocol may write to stdout.
const rpc = createMessageConnection(new StreamMessageReader(process.stdin), new StreamMessageWriter(process.stdout));
type Project = Awaited<ReturnType<typeof createTypeScriptMapper>>;
const projects = new Map<string, Project>();
type Handle = { projectHandle: string };

rpc.onRequest("initialize", ({ positionEncodings }: { positionEncodings: string[] }) => {
  if (!positionEncodings.includes("utf-16")) throw new Error("Forma requires UTF-16 positions");
  return { positionEncoding: "utf-16", diagnosticSource: "forma" };
});
rpc.onRequest("openProject", async ({ projectHandle, configFileName, options }: Handle & {
  configFileName: string; options?: TypeScriptMapperOptions;
}) => {
  const old = projects.get(projectHandle);
  projects.delete(projectHandle);
  await old?.close();
  try {
    const root = configFileName ? dirname(configFileName) : process.cwd();
    const project = await createTypeScriptMapper(options ?? {}, root, { references: true });
    projects.set(projectHandle, project);
    return { configIdentity: project.configIdentity, watchedFiles: project.watchedFiles };
  } catch (error) {
    return { configIdentity: "invalid", optionDiagnostics: [{
      path: [], code: 1002, messageText: error instanceof Error ? error.message : String(error),
    }] };
  }
});
rpc.onRequest("transform", async ({ projectHandle, fileName, content }: Handle & { fileName: string; content: string }) => {
  const project = projects.get(projectHandle);
  if (!project) return { extension: ".ts", text: "export {};" };
  const { code, text, mappings, diagnostics } = await project.project(fileName, content);
  // Only the CLI's private staging directory receives runtime projections.
  // Never derive a write path from the incoming file name.
  const capture = process.env.FORMA_BUILD_CAPTURE;
  if (capture && code !== undefined) {
    await writeFile(join(capture, randomUUID()), JSON.stringify({ fileName, code }), { flag: "wx" });
  }
  return { extension: ".ts", text, mappings, diagnostics };
});
rpc.onRequest("closeProject", async ({ projectHandle }: Handle) => {
  const project = projects.get(projectHandle);
  projects.delete(projectHandle);
  await project?.close();
  return null;
});
rpc.listen();
