#!/usr/bin/env node
/**
 * Static-import CLI entry point for standalone native / single-executable builds.
 *
 * Unlike `cli.ts`, this module contains no dynamic `import()` of optional peer
 * packages (`@modelcontextprotocol/sdk`, `vscode-languageserver`). Commands that
 * require optional peers (`mcp`, `lsp`) report a clear message directing users
 * to the npm distribution.
 */
import { ModuleError } from "@forma-language/core/modules";
import { enablePreludeCache } from "@forma-language/core/node";
import { JsonAbi, hostAbiSchema, type JsonResponse } from "./json-abi.js";
import { human } from "./cli/human.js";
import { machine } from "./cli/machine.js";
import { bundlePreludeCommand } from "./cli/bundle-prelude.js";
import { explainCommand } from "./cli/explain.js";
import { usage } from "./cli/help.js";
import { located, printJson, report } from "./cli/output.js";

const OPTIONAL_PEER_COMMANDS: Record<string, string> = {
  mcp: "forma mcp requires @modelcontextprotocol/sdk and is not bundled in the standalone binary.\nInstall @forma-language/forma with @modelcontextprotocol/sdk to run the MCP server: npm install @forma-language/forma @modelcontextprotocol/sdk@^1.32.2\n",
  lsp: "forma lsp requires vscode-languageserver and is not bundled in the standalone binary.\nInstall @forma-language/forma with vscode-languageserver to run the language server: npm install @forma-language/forma vscode-languageserver@^9.0.1\n",
};

export async function runStaticCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const [command = "", ...args] = argv;
  if (["file", "prelude", "check", "run", "test", "describe", "store"].includes(command)) enablePreludeCache();
  const humanCommand = ["check", "run", "test", "fmt", "repl", "explain", "describe", "store", "bundle-prelude"].includes(command);
  try {
    const abi = new JsonAbi();
    if (["help", "--help", "-h"].includes(command) || (args.length === 1 && ["--help", "-h"].includes(args[0]!))) {
      process.stdout.write(usage);
    } else if (command === "bundle-prelude") {
      if (!bundlePreludeCommand(args)) {
        process.stderr.write(usage);
        process.exitCode = 64;
      }
    } else if (command === "explain") {
      if (!explainCommand(args)) {
        process.stderr.write(usage);
        process.exitCode = 64;
      }
    } else if (command in OPTIONAL_PEER_COMMANDS) {
      process.stderr.write(OPTIONAL_PEER_COMMANDS[command]!);
      process.exitCode = 1;
    } else if (command === "abi-schema" && args.length === 0) {
      process.stdout.write(`${JSON.stringify(hostAbiSchema(), null, 2)}\n`);
    } else if (!(humanCommand ? await human(abi, command, args) : await machine(abi, command, args))) {
      process.stderr.write(usage);
      process.exitCode = 64;
    }
  } catch (error) {
    const response: JsonResponse = {
      ok: false,
      diagnostics: error instanceof ModuleError
        ? [...error.diagnostics]
        : [{ code: (error as NodeJS.ErrnoException).code ? "io/error" : "internal/error", severity: "error", message: String(error) }],
    };
    if (humanCommand) report(response, args.includes("--json"));
    else printJson(command === "file" ? located(response) : response);
    process.exitCode = 1;
  }
}

runStaticCli().catch(error => {
  process.stderr.write(`${String(error)}\n`);
  process.exitCode = 1;
});
