import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";

const repoRoot = resolve(import.meta.dirname, "../../..");
const cli = resolve(import.meta.dirname, "../dist/cli.mjs");

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
  });
}

describe("forma CLI reachability for info-flow and linearity (RFC 0039 Stage 1)", { timeout: 30_000 }, () => {
  test("forma check enforces all 6 baseline fixtures with author-source diagnostics", () => {
    const b1 = runCli(["check", "conformance/flow-soundness/baseline/b1-direct-leak.lisp"]);
    expect(b1.status).toBe(1);
    expect(b1.stderr).toContain("error[flow/level-violation]");
    expect(b1.stderr).toContain("Logger.info");
    expect(b1.stderr).toContain("b1-direct-leak.lisp:8:16");
    expect(b1.stderr).not.toContain("__forma_");

    const b2 = runCli(["check", "conformance/flow-soundness/baseline/b2-declassify-ok.lisp"]);
    expect(b2.status).toBe(0);
    expect(b2.stderr).toBe("0 errors, 0 warnings\n");

    const b3 = runCli(["check", "conformance/flow-soundness/baseline/b3-linear-twice.lisp"]);
    expect(b3.status).toBe(1);
    expect(b3.stderr).toContain("error[linear/already-consumed]");
    expect(b3.stderr).toContain("Token");
    expect(b3.stderr).toContain("b3-linear-twice.lisp:6:49");
    expect(b3.stderr).not.toContain("__forma_");

    const b4 = runCli(["check", "conformance/flow-soundness/baseline/b4-linear-once.lisp"]);
    expect(b4.status).toBe(0);
    expect(b4.stderr).toBe("0 errors, 0 warnings\n");

    const b5 = runCli(["check", "conformance/flow-soundness/baseline/b5-linear-dropped.lisp"]);
    expect(b5.status).toBe(1);
    expect(b5.stderr).toContain("error[linear/unconsumed]");
    expect(b5.stderr).toContain("Token");
    expect(b5.stderr).toContain("b5-linear-dropped.lisp:4:15");
    expect(b5.stderr).not.toContain("__forma_");

    const b6 = runCli(["check", "conformance/flow-soundness/baseline/b6-implicit-flow.lisp"]);
    expect(b6.status).toBe(1);
    expect(b6.stderr).toContain("error[flow/level-violation]");
    expect(b6.stderr).toContain("b6-implicit-flow.lisp:8:48");
    expect(b6.stderr).toContain("b6-implicit-flow.lisp:8:70");
    expect(b6.stderr).not.toContain("__forma_");
  });

  test("forma run executes valid linear baseline b4-linear-once", () => {
    const b4Run = runCli(["run", "conformance/flow-soundness/baseline/b4-linear-once.lisp"]);
    expect(b4Run.status).toBe(0);
    expect(b4Run.stdout).toBe("7\n");
  });

  test("forma build --target effect-ts rejects b1 with flow/level-violation and compiles b2 cleanly", () => {
    const b1Build = runCli(["build", "conformance/flow-soundness/baseline/b1-direct-leak.lisp", "--target", "effect-ts"]);
    expect(b1Build.status).toBe(1);
    expect(b1Build.stderr).toContain("b1-direct-leak.lisp:8:16");
    expect(b1Build.stderr).toContain("Information-flow violation");
    expect(b1Build.stderr).not.toContain("_tag");

    const b2Build = runCli(["build", "conformance/flow-soundness/baseline/b2-declassify-ok.lisp", "--target", "effect-ts"]);
    expect(b2Build.status).toBe(0);
    expect(b2Build.stdout).toContain("export const Nurse");
    expect(b2Build.stdout).toContain("export const logNurse");
    expect(b2Build.stdout).not.toContain("Classified");
    expect(b2Build.stdout).not.toContain("Sensitivity");
  });
});
