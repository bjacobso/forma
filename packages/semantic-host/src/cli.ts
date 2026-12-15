import { createInterface } from "node:readline";
import { createSemanticRepl } from "./repl.js";

async function semanticCli(command: string) {
  if (command === "mcp") {
    try {
      await (await import("./cli/mcp.js")).serve();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND" || !String(error).includes("@modelcontextprotocol/sdk")) throw error;
      process.stderr.write("forma mcp needs @modelcontextprotocol/sdk. Install it: npm install @modelcontextprotocol/sdk@^1.32.2\n");
      process.exitCode = 1;
    }
  } else {
    const repl = createSemanticRepl();
    const lines = createInterface({ input: process.stdin, terminal: false });
    for await (const input of lines) {
      if (input.trim() === ":quit") break;
      const reply = await repl.call({ input });
      process.stdout.write(reply.text + "\n");
    }
  }
}

await semanticCli(process.argv[2]!);
