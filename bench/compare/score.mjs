// Execute reviewed submissions only. Temporary directories do not sandbox code.
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = process.env.FORMA_CLI || join(root, "packages/forma/dist/cli.mjs");
const tsc = process.env.TSC || join(root, "node_modules/.bin/tsc");
const cases = [];
for (const cents of [0, 1, 9999, 10000, 10001, 49999, 50000, 50001, 249999, 250000, 250001, 1000000]) {
  for (const meal of [false, true])
    for (const self of [false, true]) {
      // Minimum integer amounts triggering each level, from highest priority down.
      const expected = self ? 9 : cents >= 250001 ? 3 : cents >= (meal ? 10000 : 50001) ? 1 : 0;
      cases.push({ args: [cents, meal, self], expected });
    }
}

function evaluate(path) {
  const source = readFileSync(path, "utf8");
  const cwd = mkdtempSync(join(tmpdir(), "approval-grade-"));
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, timeout: 30000, encoding: "utf8" }).trim();
  const calls = cases.map((c) => "(approval " + c.args.join(" ") + ")").join(" ");
  try {
    if (path.endsWith(".ts")) {
      writeFileSync(
        join(cwd, "test.mts"),
        source +
          "\nconsole.log(JSON.stringify([" +
          cases.map((c) => "approval(" + c.args.join(",") + ")").join(",") +
          "]));",
      );
      run(tsc, "--strict", "--noEmit", "--skipLibCheck", "test.mts");
      return JSON.parse(run(process.execPath, "test.mts"));
    }
    if (path.endsWith(".clj")) {
      writeFileSync(join(cwd, "test.clj"), source + "\n(prn [" + calls + "])");
      const printed = run("clojure", "-Srepro", "-M", "test.clj");
      if (!/^\[\d+( \d+)*\]$/.test(printed)) throw Error("Expected integer vector");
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
    const values = evaluate(resolve(file));
    if (!Array.isArray(values) || values.length !== cases.length) throw Error("Wrong result count");
    const failures = cases.filter((c, i) => values[i] !== c.expected);
    console.log(file, cases.length - failures.length + "/" + cases.length, failures);
    if (failures.length) process.exitCode = 1;
  } catch (error) {
    console.error(file, error.message);
    process.exitCode = 1;
  }
}
