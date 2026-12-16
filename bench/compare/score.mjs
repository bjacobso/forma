// Execute reviewed submissions only. Temporary directories do not sandbox code.
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { fixtures, validateAnswer } from "./oracle.mjs";
import { tasks } from "./tasks.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = process.env.FORMA_CLI || join(root, "packages/forma/dist/cli.mjs");
const tsc = process.env.TSC || join(root, "node_modules/.bin/tsc");
const task = process.env.TASK || "approval";
const fn = tasks[task]?.fn ?? "approval";
const cases = fixtures(task);
function evaluate(path, cases, source = readFileSync(path, "utf8")) {
  const cwd = mkdtempSync(join(tmpdir(), "approval-grade-"));
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, timeout: 30000, encoding: "utf8" }).trim();
  const calls = cases.map((c) => "(" + fn + " " + c.args.join(" ") + ")").join(" ");
  try {
    if (path.endsWith(".ts")) {
      writeFileSync(
        join(cwd, "test.mts"),
        source +
          "\nconsole.log(JSON.stringify([" +
          cases.map((c) => fn + "(" + c.args.join(",") + ")").join(",") +
          "]));",
      );
      run(tsc, "--strict", "--noEmit", "--skipLibCheck", "test.mts");
      return JSON.parse(run(process.execPath, "test.mts"));
    }
    if (path.endsWith(".clj")) {
      writeFileSync(join(cwd, "test.clj"), source + "\n(prn [" + calls + "])");
      const printed = run("clojure", "-Srepro", "-M", "test.clj");
      if (!/^\[-?\d+( -?\d+)*\]$/.test(printed)) throw Error("Expected integer vector");
      return printed.slice(1, -1).split(" ").map(Number);
    }
    if (!path.endsWith(".lisp")) throw Error("Unknown submission type");
    writeFileSync(join(cwd, "test.lisp"), source + "\n[" + calls + "]");
    const report = JSON.parse(run(process.execPath, cli, "run", "test.lisp", "--json"));
    return report.value.result.value.items.map((v) => (v.kind === "int" ? v.value : null));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const files = process.argv.slice(2);
if (!files.length) throw Error("Pass reviewed submission paths");
for (const file of files) {
  try {
    const rows =
      task === "approval"
        ? cases
        : cases.concat(
            validateAnswer(task, JSON.parse(readFileSync(join(dirname(file), "answer.json"), "utf8"))),
          );
    if (task === "ledger") {
      const witness = rows.slice(-2);
      const original = evaluate(file, witness, tasks.ledger.starter[file.split(".").at(-1)]);
      if (
        original.length !== 2 ||
        original[0] + original[1] !== witness[0].expected + witness[1].expected - 1
      )
        throw Error("Witness did not reproduce the missing cent in the original implementation");
    }
    const values = evaluate(resolve(file), rows);
    if (!Array.isArray(values) || values.length !== rows.length) throw Error("Wrong result count");
    const failures = rows.filter((c, i) => values[i] !== c.expected);
    console.log(file, rows.length - failures.length + "/" + rows.length, failures);
    if (failures.length) process.exitCode = 1;
  } catch (error) {
    console.error(file, error.message);
    process.exitCode = 1;
  }
}
