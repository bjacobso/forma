import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect } from "vitest";
import { createMcpServer } from "../../src/cli/mcp.js";
import { SemanticJsonAbi as JsonAbi } from "../../src/json-abi.js";
import { createSemanticRepl as createRepl } from "../../src/repl.js";
import { SemanticHost as TsLanguageHost } from "../../src/ts-host.js";
import type { SemanticJsonRequest } from "../../src/host-contract.js";

type Operations = Pick<TsLanguageHost, Extract<keyof TsLanguageHost, `semantic${string}`>>;
type Experiment<T> = (host: Operations, sessionId: string) => Promise<T>;
type Call = (op: SemanticJsonRequest["op"], args: Record<string, unknown>) => Promise<unknown>;

// The only cast is at the wire boundary. Each experiment asserts the actual
// values against the SDK and independent expense oracle, including failures.
function adapter(call: Call): Operations {
  return {
    semanticPin: ({ sessionId, ...args }) => call("semantic_pin", args),
    semanticInspect: ({ sessionId, ...args }) => call("semantic_inspect", args),
    semanticTry: ({ sessionId, ...args }) => call("semantic_try", args),
    semanticCompare: ({ sessionId, ...args }) => call("semantic_compare", args),
    semanticDistinguish: ({ sessionId, ...args }) => call("semantic_distinguish", args),
    semanticPropose: ({ sessionId, ...args }) => call("semantic_propose", args),
    semanticDiscard: ({ sessionId, ...args }) => call("semantic_discard", args),
  } as Operations;
}

async function sdk<T>(run: Experiment<T>, json: boolean) {
  const abi = new JsonAbi();
  const { sessionId } = (await abi.handleJson(JSON.stringify({ op: "openSession" }))).value as { sessionId: string };
  const transport = adapter(async (op, args) => {
    const result = await abi.handleJson(JSON.stringify({ op, sessionId, ...args }));
    if (!result.value) throw new Error(JSON.stringify(result.diagnostics));
    return result.value;
  });
  try {
    return await run(json ? transport : abi.host, sessionId);
  } finally {
    await abi.host.closeSession({ sessionId });
  }
}

async function terminal<T>(run: Experiment<T>) {
  const repl = createRepl(new JsonAbi());
  const transport = adapter(async (op, args) => {
    const input = `:${op.slice("semantic_".length)} --json ${JSON.stringify(args)}`;
    const result = await repl.call({ input });
    return JSON.parse(result.text);
  });
  const capture = await run(transport, "repl");
  expect((await repl.call({ input: "required-approvals" })).result.ok).toBe(false);
  expect((await repl.call({ input: "(+ 20 22)" })).result.printed).toBe("42");
  return capture;
}

async function mcp<T>(run: Experiment<T>, disk: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forma-semantic-")));
  const server = await createMcpServer(new JsonAbi(), { root });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "forma-parity", version: "1.0.0" });
  const files = new Map<string, string>();
  const snapshot = async () => {
    const result = await client.callTool({ name: "get_snapshot", arguments: { branch: "main" } });
    expect(result.isError).not.toBe(true);
    return (result.structuredContent as { snapshot: { hash: string } }).snapshot.hash;
  };
  try {
    await Promise.all([server.server.connect(b), client.connect(a)]);
    const before = await snapshot();
    const transport = adapter(async (name, args) => {
      if (disk && name === "semantic_pin" && args.label === "base") {
        for (const { sourceId, source } of args.modules as {sourceId: string; source: string}[]) {
          files.set(sourceId, source);
          writeFileSync(join(root, sourceId), source);
        }
        args = { path: args.entryModuleId, label: args.label };
      }
      const result = await client.callTool({ name, arguments: args });
      expect(result.content).toEqual([expect.objectContaining({ type: "text", text: expect.any(String) })]);
      expect(result.isError === true).toBe((result.structuredContent as { ok: boolean }).ok === false);
      return result.structuredContent;
    });
    const capture = await run(transport, "mcp");
    expect(await snapshot()).toBe(before);
    if (disk) expect(files.size).toBe(2);
    for (const [id, source] of files) expect(readFileSync(join(root, id), "utf8")).toBe(source);
    return capture;
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
    rmSync(root, { recursive: true, force: true });
  }
}

export async function acrossTransports<T>(run: Experiment<T>) {
  const [reference, memory, disk, repl, json] = await Promise.all([
    sdk(run, false), mcp(run, false), mcp(run, true), terminal(run), sdk(run, true),
  ]);
  for (const result of [memory, disk, repl, json]) expect(result).toEqual(reference);
  return [reference, memory, disk, repl] as const;
}
