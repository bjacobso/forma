import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { parse } from "@forma-language/core/reader";
import type { JsonAbi } from "../json-abi.js";
import { renderDiagnostics } from "./output.js";
import { createTargetSession, type Target } from "./targets.js";

export async function repl(abi: JsonAbi, preludes: readonly string[], initial?: Target) {
  let targets = initial && createTargetSession(abi, initial);
  let sessionId = "";
  const sources = new Map<string, string>();
  const diagnostics = (list: Parameters<typeof renderDiagnostics>[0]) => {
    if (list.length) process.stderr.write(renderDiagnostics(list, id => sources.get(id)));
  };
  async function reset(): Promise<boolean> {
    if (sessionId) await abi.host.closeSession({ sessionId });
    sources.clear();
    ({ sessionId } = await abi.host.openSession());
    for (const path of preludes) {
      const sourceId = resolve(path), source = readFileSync(sourceId, "utf8");
      sources.set(sourceId, source);
      const loaded = await abi.host.loadSource({ sessionId, sourceId, source, kind: "prelude" });
      diagnostics(loaded.diagnostics);
      if (loaded.diagnostics.some(d => d.severity === "error")) return false;
    }
    return true;
  }
  let rl: ReturnType<typeof createInterface> | undefined;
  try {
    if (!await reset()) { process.exitCode = 1; return; }
    const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    rl = createInterface({ input: process.stdin, output: process.stdout, terminal, crlfDelay: Infinity });
    rl.setPrompt("forma> ");
    if (terminal) rl.prompt();
    let index = 0;
    let pending = "";
    for await (const input of rl) {
      let line = input.trim();
      if (line === ":quit") break;
      if (targets && line !== ":reset") {
        line = pending ? `${pending}\n${input}` : line;
        if (isIncomplete(line)) {
          pending = line;
          if (terminal) process.stdout.write("  ... ");
          continue;
        }
      }
      pending = "";
      if (line && (targets || /^:target(?:\s|$)/u.test(line)) && line !== ":leave") {
        targets ??= createTargetSession(abi, "effect-ts");
        try {
          process.stdout.write(`${await targets.submit(line)}\n`);
        } catch (error) {
          process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        }
      } else if (line === ":leave" && targets) {
        targets.close();
        targets = undefined;
        process.stdout.write("Returned to pure Forma; closed target session.\n");
      } else if (line === ":reset") {
        if (!await reset()) { process.exitCode = 1; break; }
      } else if (line) {
        const query = line.startsWith(":type ");
        const source = query ? line.slice(6).trim() : input;
        const sourceId = `<repl:${++index}>`;
        sources.set(sourceId, source);
        if (query) {
          const result = await abi.host.typecheck({ sessionId, sourceId, source });
          diagnostics(result.diagnostics);
          if (!result.diagnostics.some(d => d.severity === "error")) process.stdout.write(`${result.type?.display ?? result.display ?? "?"}\n`);
        } else {
          const result = await abi.host.replSubmit!({ sessionId, sourceId, source });
          if (result.status === "completed") {
            diagnostics(result.result.diagnostics);
            process.stdout.write(`${result.result.printed ?? "nil"} : ${result.result.type?.display ?? "?"}\n`);
          } else if (result.status === "failed") diagnostics(result.diagnostics);
        }
      }
      if (terminal) rl.prompt();
    }
    if (pending) process.stderr.write("Incomplete target REPL cell discarded.\n");
  } finally {
    targets?.close();
    rl?.close();
    if (sessionId) await abi.host.closeSession({ sessionId });
  }
}

function isIncomplete(line: string) {
  if (!line.startsWith("(") && !/^:(?:run|bind|compare-targets|effect|infer|type)\s/u.test(line)) return false;
  try {
    const { errors } = parse(line.replace(/^:[\w-]+\s+/u, ""));
    return errors.length > 0 && errors.every(e => /^(Unclosed|Unterminated)/u.test(e.message));
  } catch {
    // Let the regular submission path report lexer errors against the cell.
    return false;
  }
}
