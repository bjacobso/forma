// Keep prompts, paths, transcripts and tool output out of the public result.
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

function summarize(dir) {
  const read = (name) => readFileSync(join(dir, name), "utf8");
  const { arm, model, elapsedMs, status, error } = JSON.parse(read("run.json"));
  const events = read("events.jsonl")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const usage = events.filter((e) => e.type === "turn.completed").map((e) => e.usage);
  const completed = events.filter((e) => e.type === "item.completed").map((e) => e.item);
  const calls = completed.filter((i) => i.type === "mcp_tool_call");
  const shell = completed.filter((i) => i.type === "command_execution");
  const file = ["policy.ts", "policy.clj", "policy.lisp"].find((f) => existsSync(join(dir, f)));
  const digest = (text) => createHash("sha256").update(text).digest("hex");
  return {
    arm,
    model,
    elapsedMs,
    status,
    error,
    promptSha256: digest(read("prompt.txt")),
    sourceSha256: file ? digest(read(file)) : null,
    usage,
    shellCommands: shell.length,
    failedShellCommands: shell.filter((i) => i.exit_code !== 0).length,
    mcp: calls.map((i) => ({
      tool: i.tool,
      status: i.status,
      argsSha256: digest(JSON.stringify(i.arguments)),
    })),
  };
}

const dirs = process.argv.slice(2);
if (!dirs.length) throw Error("Pass one or more arm directories");
console.log(JSON.stringify(dirs.map(summarize), null, 2));
