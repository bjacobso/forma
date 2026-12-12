import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PRELUDE_BUNDLE_FORMAT } from "@forma-language/core/preludes";
import { afterEach, describe, expect, test } from "vitest";

const CLI_PATH = resolve(import.meta.dirname, "../dist/cli.mjs");

const dirs: string[] = [];

function makeTempDir(prefix = "forma-explain-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function runExplain(args: readonly string[], cwd: string) {
  return spawnSync(process.execPath, [CLI_PATH, "explain", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
  });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("forma explain CLI", () => {
  test("explains built-in compiler diagnostic codes in text and JSON", () => {
    const dir = makeTempDir();

    const human = runExplain(["typecheck/type-mismatch"], dir);
    expect(human.status, human.stderr).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("typecheck/type-mismatch:");

    const json = runExplain(["typecheck/type-mismatch", "--json"], dir);
    expect(json.status, json.stderr).toBe(0);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: true,
      value: {
        code: "typecheck/type-mismatch",
        summary: expect.any(String),
        explanation: expect.any(String),
      },
      diagnostics: [],
    });

    const leadingColon = runExplain([":typecheck/type-mismatch", "--json"], dir);
    expect(leadingColon.status, leadingColon.stderr).toBe(0);
    expect(JSON.parse(leadingColon.stdout)).toMatchObject({
      ok: true,
      value: { code: "typecheck/type-mismatch" },
      diagnostics: [],
    });
  });

  test("resolves domain codes from package.json#forma.diagnostics in cwd (human and --json)", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "prelude"), { recursive: true });
    mkdirSync(join(dir, "nested", "subdir"), { recursive: true });

    writeFileSync(
      join(dir, "prelude", "dose.lisp"),
      `(define dose-version "1.0")\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "prelude", "diagnostics.json"),
      JSON.stringify([
        {
          code: "dose/skipped-level",
          summary: "Dose escalation skipped a level",
          explanation: "Escalation must proceed one dose level at a time without skipping.",
          stability: "unstable",
        },
      ]),
      "utf8",
    );
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "@example/dose-dsl",
        version: "0.1.0",
        forma: {
          prelude: ["./prelude/dose.lisp"],
          diagnostics: "./prelude/diagnostics.json",
        },
      }),
      "utf8",
    );

    const human = runExplain(["dose/skipped-level"], dir);
    expect(human.status, human.stderr).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toBe(
      "dose/skipped-level: Dose escalation skipped a level\n\nEscalation must proceed one dose level at a time without skipping.\n",
    );

    const json = runExplain(["dose/skipped-level", "--json"], dir);
    expect(json.status, json.stderr).toBe(0);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toEqual({
      ok: true,
      value: {
        code: "dose/skipped-level",
        summary: "Dose escalation skipped a level",
        explanation: "Escalation must proceed one dose level at a time without skipping.",
        stability: "unstable",
      },
      diagnostics: [],
    });

    // Also resolves when invoked from a nested subdirectory under the Forma package root.
    const nested = runExplain([":dose/skipped-level", "--json"], join(dir, "nested", "subdir"));
    expect(nested.status, nested.stderr).toBe(0);
    expect(JSON.parse(nested.stdout)).toMatchObject({
      ok: true,
      value: {
        code: "dose/skipped-level",
        summary: "Dose escalation skipped a level",
      },
      diagnostics: [],
    });
  });

  test("resolves domain codes via --diagnostics <path> with leading colon normalization and title/hint or message/help schemas", () => {
    const dir = makeTempDir();
    const diagPath = join(dir, "custom-diagnostics.json");
    writeFileSync(
      diagPath,
      JSON.stringify({
        "dose/skipped-level": {
          title: "Dose escalation skipped a level",
          hint: "Step through each intermediate dose level in order.",
        },
        "dose/exceeds-cap": {
          message: "Dose exceeds protocol maximum",
          help: "Reduce the target dose to at most the protocol cap.",
        },
      }),
      "utf8",
    );

    const withColon = runExplain([":dose/skipped-level", "--diagnostics", diagPath], dir);
    expect(withColon.status, withColon.stderr).toBe(0);
    expect(withColon.stderr).toBe("");
    expect(withColon.stdout).toBe(
      "dose/skipped-level: Dose escalation skipped a level\n\nStep through each intermediate dose level in order.\n",
    );

    const json = runExplain(["dose/exceeds-cap", "--diagnostics", diagPath, "--json"], dir);
    expect(json.status, json.stderr).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: true,
      value: {
        code: "dose/exceeds-cap",
        summary: "Dose exceeds protocol maximum",
        explanation: "Reduce the target dose to at most the protocol cap.",
      },
      diagnostics: [],
    });
  });

  test("resolves domain codes via --prelude <bundle.json>", () => {
    const dir = makeTempDir();
    const bundlePath = join(dir, "prelude-bundle.json");
    writeFileSync(
      bundlePath,
      JSON.stringify({
        format: PRELUDE_BUNDLE_FORMAT,
        name: "@example/dose-bundle",
        digest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        preludes: [{ id: "dose.lisp", source: "(define x 1)\n" }],
        diagnostics: {
          "dose/skipped-level": {
            summary: "Dose escalation skipped a level",
            explanation: "Bundle-embedded diagnostic explanation.",
          },
        },
      }),
      "utf8",
    );

    const res = runExplain(["dose/skipped-level", "--prelude", bundlePath, "--json"], dir);
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({
      ok: true,
      value: {
        code: "dose/skipped-level",
        summary: "Dose escalation skipped a level",
        explanation: "Bundle-embedded diagnostic explanation.",
      },
      diagnostics: [],
    });
  });

  test("emits abi/unknown-code for unknown codes in empty cwd or when missing from diagnostics", () => {
    const dir = makeTempDir();

    const human = runExplain(["dose/does-not-exist"], dir);
    expect(human.status).toBe(1);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain("abi/unknown-code");
    expect(human.stderr).toContain("Unknown diagnostic code dose/does-not-exist");

    const json = runExplain(["dose/does-not-exist", "--json"], dir);
    expect(json.status).toBe(1);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toEqual({
      ok: false,
      diagnostics: [
        {
          code: "abi/unknown-code",
          severity: "error",
          message: "Unknown diagnostic code dose/does-not-exist",
          details: { name: "dose/does-not-exist" },
        },
      ],
    });
  });

  test("returns exit code 64 on invalid explain CLI usage", () => {
    const dir = makeTempDir();
    expect(runExplain([], dir).status).toBe(64);
    expect(runExplain(["--bogus", "dose/skipped-level"], dir).status).toBe(64);
    expect(runExplain(["dose/skipped-level", "--diagnostics"], dir).status).toBe(64);
  });
});
