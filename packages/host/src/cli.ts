#!/usr/bin/env node
import { runCli } from "./cli-dispatch.js";

await runCli(process.argv.slice(2), async abi => {
  try {
    await (await import("./cli/mcp.js")).mcp(abi);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND" || !String(error).includes("'@modelcontextprotocol/sdk'")) throw error;
    process.stderr.write("forma mcp needs @modelcontextprotocol/sdk. Install it: npm install @modelcontextprotocol/sdk@^1.32.2\n");
    process.exitCode = 1;
  }
});
