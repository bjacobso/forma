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

function runDescribe(args: readonly string[], cwd: string) {
  return spawnSync(process.execPath, [CLI_PATH, "describe", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
  });
}

const DOSE_PRELUDE = `(type RungIR {:kind "Rung" :level Int :reps Int})
(type rung RungIR)
(form (rung {:keys [level reps]})
  "A single rung in a progression ladder."
  :examples [[(rung :level 1 :reps 5)]]
  :rejects [[(rung :level 0 :reps 5) :dose/min-level]
            [(rung :level "high" :reps 5) :typecheck/type-mismatch]]
  :types {:level Int :reps Int}
  :ir RungIR
  :check (fn [{:keys [level reps]}]
    (if (< level 1)
      [(diag/error :code :dose/min-level :message "Rung level must be at least 1.")]
      (if (< reps 1)
        [(diag/error :code "dose/min-reps" :message "Rung reps must be positive.")]
        [])))
  {:kind "Rung" :level level :reps reps})

(type LadderIR {:kind "Ladder" :name Symbol :rungs (List RungIR)})
(form (ladder name rungs ...)
  "A progression ladder."
  :examples [[(ladder climb (rung :level 1 :reps 5) (rung :level 2 :reps 5))]]
  :rejects [[(ladder bad (rung :level 2 :reps 5) (rung :level 1 :reps 5)) :dose/ladder-order]
            [(ladder empty) :dose/empty-ladder]]
  :types {:name (Declares Ladder) :rungs (List rung)}
  :ir LadderIR
  :check (fn [{:keys [rungs]}]
    (if (and (>= (count rungs) 2) (> (get (nth rungs 0) :level) (get (nth rungs 1) :level)))
      [(diag/error :code :dose/ladder-order :message "Ladder rungs must be in ascending order.")]
      []))
  {:kind "Ladder" :name name :rungs rungs})
`;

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

  test("discovers prelude-owned codes statically via --prelude <file.lisp> and merges with --diagnostics", () => {
    const dir = makeTempDir();
    const preludePath = join(dir, "dose.lisp");
    writeFileSync(preludePath, DOSE_PRELUDE, "utf8");

    // Code emitted by (diag/error :code :dose/ladder-order :message ...)
    const human = runExplain(["dose/ladder-order", "--prelude", preludePath], dir);
    expect(human.status, human.stderr).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("dose/ladder-order: Ladder rungs must be in ascending order.");
    expect(human.stdout).toContain("ladder");

    const json = runExplain(["dose/ladder-order", "--prelude", preludePath, "--json"], dir);
    expect(json.status, json.stderr).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({
      ok: true,
      value: {
        code: "dose/ladder-order",
        forms: ["ladder"],
        messages: ["Ladder rungs must be in ascending order."],
        summary: "Ladder rungs must be in ascending order.",
        explanation: "Emitted by form: ladder.\nMessage: Ladder rungs must be in ascending order.",
        stability: "unstable",
      },
      diagnostics: [],
    });

    // Code declared only in :rejects (no diag/error message literal) still resolves cleanly.
    const rejectsOnly = runExplain(["dose/empty-ladder", "--prelude", preludePath, "--json"], dir);
    expect(rejectsOnly.status, rejectsOnly.stderr).toBe(0);
    expect(JSON.parse(rejectsOnly.stdout)).toMatchObject({
      ok: true,
      value: {
        code: "dose/empty-ladder",
        forms: ["ladder"],
        messages: [],
        summary: "Diagnostic dose/empty-ladder emitted by ladder.",
        stability: "unstable",
      },
      diagnostics: [],
    });

    // When both --diagnostics and --prelude are given, prefer the rich catalog entry and enrich with forms.
    const diagPath = join(dir, "diagnostics.json");
    writeFileSync(
      diagPath,
      JSON.stringify([
        {
          code: "dose/ladder-order",
          summary: "Curated ladder ordering rule",
          explanation: "Rungs must ascend strictly from level 1 upward.",
          stability: "stable",
        },
      ]),
      "utf8",
    );
    const merged = runExplain(
      ["dose/ladder-order", "--diagnostics", diagPath, "--prelude", preludePath, "--json"],
      dir,
    );
    expect(merged.status, merged.stderr).toBe(0);
    expect(JSON.parse(merged.stdout)).toEqual({
      ok: true,
      value: {
        code: "dose/ladder-order",
        summary: "Curated ladder ordering rule",
        explanation: "Rungs must ascend strictly from level 1 upward.",
        stability: "stable",
        forms: ["ladder"],
      },
      diagnostics: [],
    });

    // Code missing from --diagnostics falls back to --prelude static discovery.
    const fallback = runExplain(
      ["dose/min-reps", "--diagnostics", diagPath, "--prelude", preludePath, "--json"],
      dir,
    );
    expect(fallback.status, fallback.stderr).toBe(0);
    expect(JSON.parse(fallback.stdout)).toMatchObject({
      ok: true,
      value: {
        code: "dose/min-reps",
        forms: ["rung"],
        messages: ["Rung reps must be positive."],
      },
      diagnostics: [],
    });
  });

  test("forma describe --prelude <file.lisp> --json surfaces discovered prelude codes in diagnosticCatalog", () => {
    const dir = makeTempDir();
    const preludePath = join(dir, "dose.lisp");
    writeFileSync(preludePath, DOSE_PRELUDE, "utf8");

    const json = runDescribe(["--prelude", preludePath, "--json"], dir);
    expect(json.status, json.stderr).toBe(0);
    expect(json.stderr).toBe("");
    const parsed = JSON.parse(json.stdout) as {
      diagnostics: unknown[];
      diagnosticCatalog: { code: string; forms: string[]; messages: string[]; summary: string; stability: string }[];
    };
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.diagnosticCatalog.map((d) => d.code)).toEqual([
      "dose/empty-ladder",
      "dose/ladder-order",
      "dose/min-level",
      "dose/min-reps",
    ]);
    expect(parsed.diagnosticCatalog.find((d) => d.code === "dose/ladder-order")).toMatchObject({
      code: "dose/ladder-order",
      forms: ["ladder"],
      messages: ["Ladder rungs must be in ascending order."],
      summary: "Ladder rungs must be in ascending order.",
      stability: "unstable",
    });

    // Markdown output also renders the discovered diagnostic catalog.
    const md = runDescribe(["--prelude", preludePath], dir);
    expect(md.status, md.stderr).toBe(0);
    expect(md.stdout).toContain("## Diagnostics");
    expect(md.stdout).toContain("### dose/ladder-order");
  });

  test("returns exit code 64 on invalid explain CLI usage", () => {
    const dir = makeTempDir();
    expect(runExplain([], dir).status).toBe(64);
    expect(runExplain(["--bogus", "dose/skipped-level"], dir).status).toBe(64);
    expect(runExplain(["dose/skipped-level", "--diagnostics"], dir).status).toBe(64);
  });
});
