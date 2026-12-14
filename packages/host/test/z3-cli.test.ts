import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createZ3CliAdapter } from "../src/verification/z3-cli.js";

const tempDirs: string[] = [];

function makeTempScript(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "forma-z3-cli-test-"));
  tempDirs.push(dir);
  const scriptPath = join(dir, name);
  writeFileSync(scriptPath, content, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function hasRealZ3(): boolean {
  try {
    execFileSync("z3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("createZ3CliAdapter", () => {
  it("handles missing binary cleanly with unavailable: true", async () => {
    const adapter = createZ3CliAdapter({
      binary: "/nonexistent/forma-definitely-missing-z3",
      timeoutMs: 1000,
    });
    const version = await adapter.probeVersion();
    expect(version).toBeUndefined();

    const res = await adapter.solve("(check-sat)\n");
    expect(res.status).toBe("unknown");
    expect(res.unavailable).toBe(true);
    expect(res.reason).toMatch(/unavailable/i);
  });

  it("spawns subprocess with -in -smt2, captures --version, and returns sat/unsat output", async () => {
    const mockZ3 = makeTempScript(
      "mock-z3.sh",
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "Z3 version 4.13.0 - 64 bit"
  exit 0
fi
INPUT=$(cat)
if echo "$INPUT" | grep -q "MAKE_UNSAT"; then
  echo "unsat"
else
  echo "sat"
  echo "(model (define-fun x () Int (- 5)))"
fi
`,
    );

    const adapter = createZ3CliAdapter({ binary: mockZ3, timeoutMs: 2000 });
    const satRes = await adapter.solve("(declare-const x Int)\n(check-sat)\n(get-model)\n");
    expect(satRes.status).toBe("sat");
    expect(satRes.solverVersion).toBe("Z3 version 4.13.0 - 64 bit");
    expect(satRes.rawOutput).toContain("(- 5)");

    const unsatRes = await adapter.solve("; MAKE_UNSAT\n(check-sat)\n");
    expect(unsatRes.status).toBe("unsat");
    expect(unsatRes.solverVersion).toBe("Z3 version 4.13.0 - 64 bit");
  });

  it("maps solver timeouts to unknown", async () => {
    const slowZ3 = makeTempScript(
      "slow-z3.sh",
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "Z3 version 4.13.0"
  exit 0
fi
sleep 5
echo "sat"
`,
    );

    const adapter = createZ3CliAdapter({ binary: slowZ3, timeoutMs: 150 });
    const res = await adapter.solve("(check-sat)\n");
    expect(res.status).toBe("unknown");
    expect(res.unavailable).toBeUndefined();
    expect(res.reason).toMatch(/timed out/i);
  });

  it.skipIf(!hasRealZ3())("runs live against system z3 when available on PATH", async () => {
    const adapter = createZ3CliAdapter({ binary: "z3", timeoutMs: 5000 });
    const version = await adapter.probeVersion();
    expect(version).toMatch(/Z3/i);

    const res = await adapter.solve(`
(declare-const x Int)
(assert (= (+ x 3) 10))
(check-sat)
(get-model)
`);
    expect(res.status).toBe("sat");
    expect(res.rawOutput).toContain("7");
  });
});

it("never accepts unsat following an invalid assertion", async () => {
  const binary = makeTempScript("rejected.sh", `#!/bin/sh
echo '(error "bad assertion")'
echo unsat
exit 1
`);
  expect((await createZ3CliAdapter({ binary }).solve("(check-sat)")).status).toBe("unknown");
});
