/** Node transports; compiler and session behavior stays in FormaHost. */
import { ModuleError } from "@forma-language/core/modules";
import { enablePreludeCache } from "@forma-language/core/node";
import { JsonAbi, hostAbiSchema, type JsonResponse } from "./json-abi.js";
import { human } from "./cli/human.js";
import { machine } from "./cli/machine.js";
import { bundlePreludeCommand } from "./cli/bundle-prelude.js";
import { explainCommand } from "./cli/explain.js";
import { usage as fullUsage } from "./cli/help.js";
import { located, printJson, report } from "./cli/output.js";

export async function runCli(argv: readonly string[], serveMcp?: (abi: JsonAbi) => Promise<void>): Promise<void> {
  const [command = "", ...args] = argv;
  // File-reading commands reuse cached prelude snapshots; a cache problem never fails compilation.
  if (["file", "prelude", "check", "run", "test", "describe", "store"].includes(command)) enablePreludeCache();
  const humanCommand = ["check", "run", "test", "fmt", "repl", "explain", "describe", "store", "bundle-prelude"].includes(command);
  const usage = serveMcp ? fullUsage : fullUsage.split("\n").filter(line => !/^  (mcp|lsp)\s/.test(line)).join("\n");
  if (!serveMcp && (command === "mcp" || command === "lsp" || (command === "repl" && args.includes("--semantic")))) {
    const request = command === "repl" ? "repl --semantic" : command;
    const peer = command === "mcp" ? " @modelcontextprotocol/sdk@^1.32.2" : command === "lsp" ? " vscode-languageserver@^9.0.1" : "";
    process.stderr.write(`forma ${request} requires the npm distribution. Install it with npm install @forma-language/forma${peer}\n`);
    process.exitCode = 1;
    return;
  }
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
    else if (serveMcp && command === "mcp" && args.length === 0) {
      await serveMcp(abi);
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
}
