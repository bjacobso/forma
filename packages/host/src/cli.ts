#!/usr/bin/env node
/** Node transports; compiler and session behavior stays in FormaHost. */
import { ModuleError } from "@forma-language/core/modules";
import { enablePreludeCache } from "@forma-language/core/node";
import { JsonAbi, hostAbiSchema, type JsonResponse } from "./json-abi.js";
import { human } from "./cli/human.js";
import { machine } from "./cli/machine.js";
import { bundlePreludeCommand } from "./cli/bundle-prelude.js";
import { explainCommand } from "./cli/explain.js";
import { usage } from "./cli/help.js";
import { located, printJson, report } from "./cli/output.js";

const [command = "", ...args] = process.argv.slice(2);
// File-reading commands reuse cached prelude snapshots; a cache problem never fails compilation.
if (["file", "prelude", "check", "run", "test", "describe", "store", "assets"].includes(command)) enablePreludeCache();
const humanCommand = ["check", "run", "test", "fmt", "repl", "explain", "describe", "store", "bundle-prelude", "assets"].includes(command);
try {
  const abi = new JsonAbi();
  if (["help", "--help", "-h"].includes(command) || (args.length === 1 && ["--help", "-h"].includes(args[0]!))) process.stdout.write(usage);
  else if (command === "bundle-prelude") {
    if (!bundlePreludeCommand(args)) {
      process.stderr.write(usage);
      process.exitCode = 64;
    }
  }
  else if (command === "explain") {
    if (!explainCommand(args)) {
      process.stderr.write(usage);
      process.exitCode = 64;
    }
  }
  else if (command === "mcp" && args.length === 0) {
    try {
      await (await import("./cli/mcp.js")).mcp(abi);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND" || !String(error).includes("'@modelcontextprotocol/sdk'")) throw error;
      process.stderr.write("forma mcp needs @modelcontextprotocol/sdk. Install it: npm install @modelcontextprotocol/sdk@^1.32.2\n");
      process.exitCode = 1;
    }
  }
  else if (command === "abi-schema" && args.length === 0) process.stdout.write(`${JSON.stringify(hostAbiSchema(), null, 2)}\n`);
  else if (!(humanCommand ? await human(abi, command, args) : await machine(abi, command, args))) {
    process.stderr.write(usage);
    process.exitCode = 64;
  }
} catch (error) {
  const response: JsonResponse = { ok: false, diagnostics: error instanceof ModuleError ? [...error.diagnostics] : [{ code: (error as NodeJS.ErrnoException).code ? "io/error" : "internal/error", severity: "error", message: String(error) }] };
  if (humanCommand) report(response, args.includes("--json"));
  else printJson(command === "file" ? located(response) : response);
  process.exitCode = 1;
}
