import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import { createSemanticRepl } from "./repl.js";

import { SemanticJsonAbi } from "./json-abi.js";
import { createLeanBackend } from "./node.js";
import { createZ3CliAdapter } from "@forma-language/host/verification/z3-cli";
import { smtBackend } from "@forma-language/prelude-symbolic";

function interactiveAbi() {
  const names = (process.env.FORMA_PROVERS ?? "").split(",").map(s => s.trim()).filter(Boolean);
  const verificationBackends = [...new Set(names)].map(name => {
    if (name === "lean") return createLeanBackend();
    if (name === "z3") return smtBackend(createZ3CliAdapter());
    throw new Error("FORMA_PROVERS accepts only lean and z3");
  });
  return new SemanticJsonAbi(undefined, { verificationBackends });
}

async function semanticCli(command: string, args: string[]) {
  if (command === "mcp") {
    if (args.length) throw new Error("Usage: forma mcp --semantic");
    try {
      await (await import("./cli/mcp.js")).serve(interactiveAbi());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND" || !String(error).includes("@modelcontextprotocol/sdk")) throw error;
      process.stderr.write("forma mcp needs @modelcontextprotocol/sdk. Install it: npm install @modelcontextprotocol/sdk@^1.32.2\n");
      process.exitCode = 1;
    }
  } else {
    const { values } = parseArgs({
      args, options: { prelude: { type: "string", multiple: true } },
    });
    const repl = createSemanticRepl(interactiveAbi());
    async function loadPreludes() {
      for (const path of values.prelude ?? []) {
        const source = await readFile(path, "utf8");
        if (!source.trim()) continue;
        // :prelude takes a single token for its source name, including paths with spaces.
        const name = encodeURI(resolve(path));
        const reply = await repl.call({ input: `:prelude ${name} ${source}` });
        if (!reply.result.ok) throw new Error(reply.text);
      }
    }
    await loadPreludes();
    const lines = createInterface({ input: process.stdin, terminal: false });
    for await (const input of lines) {
      if (input.trim() === ":quit") break;
      const reply = await repl.call({ input });
      process.stdout.write(reply.text + "\n");
      if (input.trim() === ":reset") await loadPreludes();
    }
  }
}

try {
  const args = process.argv.slice(3);
  const flag = args.indexOf("--semantic");
  if (flag !== -1) args.splice(flag, 1);
  await semanticCli(process.argv[2]!, args);
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
}
