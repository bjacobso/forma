import { createMcpServer as createServer, mcp, type McpServerOptions } from "@forma-language/host/mcp";
import { SemanticJsonAbi } from "../json-abi.js";
import { semanticCommands } from "../repl.js";
import { createSemanticMcpHandler, semanticMcpTools } from "./mcp-semantic.js";

function tools(abi: SemanticJsonAbi, options: McpServerOptions) {
  let sessionIds = (): readonly string[] => [];
  return {
    semanticSessionIds: () => sessionIds(),
    config: {
      ...options, commands: semanticCommands(abi),
      extension(context) {
        const handler = createSemanticMcpHandler({ ...context, abi });
        sessionIds = handler.sessionIds;
        return {
          tools: semanticMcpTools(),
          close: () => handler.close(),
          call(name, args) {
            if (!handler.isSemanticTool(name)) throw new Error("Unknown semantic tool");
            return handler.call(name, args);
          },
        };
      },
    } satisfies McpServerOptions,
  };
}

export async function createMcpServer(abi = new SemanticJsonAbi(), options: McpServerOptions = {}) {
  const { config, semanticSessionIds } = tools(abi, options);
  return { ...await createServer(abi, config), semanticSessionIds };
}

export async function serve() {
  const abi = new SemanticJsonAbi();
  await mcp(abi, tools(abi, {}).config);
}
