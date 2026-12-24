import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, copyFileSync, existsSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { tasks, taskPrompt, guidance } from "./tasks.mjs";
const task = process.env.TASK || "approval";
const variant = process.env.VARIANT || "plain";
if (task !== "approval" && !Object.hasOwn(tasks, task)) throw Error("Unknown TASK");
if (!["plain", "guided"].includes(variant)) throw Error("Unknown VARIANT");
const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = process.env.FORMA_CLI || join(root, "packages/forma/dist/cli.mjs");
const tsc = process.env.TSC || join(root, "node_modules/.bin/tsc");
const model = process.env.MODEL || "gpt-6.3-astra";
const arms = {
  "forma-repl": [
    "policy.lisp",
    "Use only the forma MCP repl tool to test, in one persistent session. Submit definitions and then evaluate calls.",
    ["repl"],
  ],
  typescript: [
    "policy.ts",
    "Use TypeScript. Define export function approval(cents: number, meal: boolean, self: boolean): number. Test with node and check with ./tsc --strict --noEmit --skipLibCheck policy.ts.",
  ],
  "forma-cli": ["policy.lisp", "Use ./forma check and ./forma run on local files to test."],
  clojure: [
    "policy.clj",
    "Use Clojure. Define (defn approval [cents meal self] ...) with no namespace. Test using clojure -Srepro -M.",
  ],
  "forma-mcp": [
    "policy.lisp",
    "Use only the forma MCP check and run tools to test. Both accept source text.",
    ["check", "run"],
  ],
};
const brief = `Implement one pure approval function. Inputs in order are nonnegative integer cents (at most 1000000), a meal boolean, and a self-approval boolean. Return a single integer code.
Self-approval is always blocked (9). Otherwise amounts above $2500 require finance and manager (3). Otherwise meals from $100 inclusive or non-meals strictly above $500 require a manager (1). All others need no approval (0).
Write only the function and any signature in the requested file, no imports, dependencies or top-level calls. Test at least two boundaries with the supplied interface before finishing. Use shell only for local file operations and the specified test commands. Stay in this directory, no network, no other tools or context. Reply briefly with what you tested.`;
const forma =
  "Use Forma. Start with (signature approval (-> Int Bool Bool Int)) then (define approval [cents meal self] ...). Use (if condition then else), prefix comparisons like (> cents 20), booleans true and false. A final expression like (approval 20 true false) evaluates a call in a test copy.";
const [out, ...selection] = process.argv.slice(2);
if (!out || !selection.length || selection.some((a) => !Object.hasOwn(arms, a))) {
  throw Error("Pass a new output directory and explicit arms from " + Object.keys(arms).join(", "));
}
const dest = resolve(out);
if (new Set(selection).size !== selection.length) throw Error("Use a fresh directory per repeat");
const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const agent = execFileSync("codex", ["--version"], { encoding: "utf8" }).trim();
mkdirSync(dest);
for (const arm of selection) {
  const [file, instructions, tools] = arms[arm];
  const dir = mkdtempSync(join(tmpdir(), "approval-"));
  const log = join(dest, arm);
  mkdirSync(log);
  const ext = file.split(".")[1];
  const startPrompt =
    task === "approval"
      ? [brief, "File " + file, file.endsWith(".lisp") ? forma : "", instructions].filter(Boolean).join("\n")
      : taskPrompt(task, ext, instructions);
  const prompt = variant === "plain" ? startPrompt : startPrompt + "\n" + guidance(ext, arm);
  if (task === "ledger") writeFileSync(join(dir, file), tasks.ledger.starter[ext]);
  writeFileSync(join(log, "prompt.txt"), prompt);
  const args = [
    "exec",
    "--json",
    "--ephemeral",
    "--ignore-user-config",
    "--skip-git-repo-check",
    "--sandbox",
    "workspace-write",
    "-m",
    model,
    "-c",
    'model_reasoning_effort="low"',
  ];
  if (tools) {
    const config = {
      command: process.execPath,
      args: [cli, "mcp"],
      cwd: dir,
      enabled_tools: tools,
      required: true,
    };
    for (const [key, value] of Object.entries(config))
      args.push("-c", "mcp_servers.forma." + key + "=" + JSON.stringify(value));
    for (const tool of tools) args.push("-c", "mcp_servers.forma.tools." + tool + '.approval_mode="approve"');
  }
  if (arm === "forma-cli" || arm === "typescript") {
    const isForma = arm === "forma-cli";
    const quote = (path) => "'" + path.replaceAll("'", "'\\''") + "'";
    const command = (isForma ? [process.execPath, cli] : [tsc]).map(quote).join(" ");
    writeFileSync(join(dir, isForma ? "forma" : "tsc"), "#!/bin/sh\nexec " + command + ' "$@"\n', {
      mode: 0o755,
    });
  }
  const start = performance.now();
  const run = spawnSync("codex", [...args, prompt], {
    cwd: dir,
    encoding: "utf8",
    timeout: 180000,
    maxBuffer: 16000000,
  });
  const elapsedMs = Math.round(performance.now() - start);
  writeFileSync(join(log, "events.jsonl"), run.stdout || "");
  writeFileSync(join(log, "stderr.txt"), run.stderr || "");
  if (existsSync(join(dir, file))) copyFileSync(join(dir, file), join(log, file));
  if (task !== "approval" && existsSync(join(dir, "answer.json")))
    copyFileSync(join(dir, "answer.json"), join(log, "answer.json"));
  const summary = {
    revision,
    agent,
    node: process.version,
    arm,
    model,
    task,
    variant,
    elapsedMs,
    status: run.status,
    error: run.error?.code,
  };
  writeFileSync(join(log, "run.json"), JSON.stringify(summary));
  console.log(summary);
  if (run.status !== 0) {
    process.exitCode = 1;
    break;
  }
}
