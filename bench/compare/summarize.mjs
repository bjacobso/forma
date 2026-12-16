// Keep prompts, paths, transcripts and tool output out of the public result.
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

function summarize(dir) {
  const read = (name) => readFileSync(join(dir, name), "utf8");
  const { revision, agent, node, arm, model, task, variant, elapsedMs, status, error } = JSON.parse(
    read("run.json"),
  );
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
  let correct;
  if (grade) {
    if (!file) correct = false;
    else {
      const score = spawnSync(process.execPath, [join(import.meta.dirname, "score.mjs"), join(dir, file)], {
        encoding: "utf8",
        env: { ...process.env, TASK: task ?? "approval" },
        timeout: 75000,
      });
      if (score.error || score.status === null) throw score.error ?? Error("Grader terminated");
      if (score.status !== 0) console.error(dir, score.stderr || score.stdout);
      correct = score.status === 0;
    }
  }
  return {
    revision,
    agent,
    node,
    correct,
    arm,
    task,
    variant,
    model,
    elapsedMs,
    status,
    error,
    promptSha256: digest(read("prompt.txt")),
    sourceSha256: file ? digest(read(file)) : null,
    answerSha256: existsSync(join(dir, "answer.json")) ? digest(read("answer.json")) : undefined,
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
const grade = dirs[0] === "--grade-reviewed";
if (grade) dirs.shift();
if (!dirs.length) throw Error("Pass one or more arm directories");
console.log(JSON.stringify(dirs.map(summarize), null, 2));
