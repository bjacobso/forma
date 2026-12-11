import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { bootstrapFromSources, elaborateProgram } from "@forma-language/core/descriptor";
import {
  PRELUDE_BUNDLE_FORMAT,
  createMemoryPreludeSnapshotCache,
  decodePreludeSnapshot,
  isPreludeBundle,
  setPreludeSnapshotCache,
  type PreludeBundle,
} from "@forma-language/core/preludes";
import { describe, expect, test } from "vitest";

const CLI_PATH = resolve(import.meta.dirname, "../dist/cli.mjs");

const GREETING_PRELUDE = `
(type GreetingIR {:kind "Greeting" :name Symbol :label String})
(define make-label [n] (if (= n 0) "zero" (str "n=" n)))
(form (greet name count)
  :types {:name (Declares Greeting) :count Int}
  :type (fn [holes] (quote Int))
  :ir GreetingIR {:kind "Greeting" :name name :label (make-label count)})
`.trim() + "\n";

const EXTRA_PRELUDE = `
(type TagIR {:kind "Tag" :label String})
(form (tag label)
  :types {:label String}
  :type (fn [holes] (quote String))
  :ir TagIR {:kind "Tag" :label label})
`.trim() + "\n";

const HELPER_MODULE = `
(define helper-double [x] (+ x x))
(export [helper-double])
`.trim() + "\n";

function runCli(args: readonly string[], cwd: string) {
  return spawnSync(process.execPath, [CLI_PATH, "bundle-prelude", ...args], {
    cwd,
    encoding: "utf8",
  });
}

describe("forma bundle-prelude CLI", () => {
  test("bundles explicit --prelude + --diagnostics into .ts, .mjs, and .json deterministically with zero node:* imports and valid snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forma-bundle-prelude-"));
    try {
      const preludeA = join(dir, "greeting.lisp");
      const preludeB = join(dir, "tag.lisp");
      const helperMod = join(dir, "helpers.lisp");
      const diagPath = join(dir, "diagnostics.json");

      writeFileSync(preludeA, GREETING_PRELUDE, "utf8");
      writeFileSync(preludeB, EXTRA_PRELUDE, "utf8");
      writeFileSync(helperMod, HELPER_MODULE, "utf8");
      writeFileSync(
        diagPath,
        JSON.stringify([
          {
            code: "greeting/notice",
            summary: "Greeting notice",
            explanation: "A sample diagnostic entry.",
            stability: "unstable",
          },
        ]),
        "utf8",
      );

      const outTs1 = join(dir, "out/bundle-1.ts");
      const outTs2 = join(dir, "out/bundle-2.ts");
      const outMjs = join(dir, "out/bundle.mjs");
      const outJson = join(dir, "out/bundle.json");

      const commonArgs = [
        "--prelude",
        `${preludeA},${preludeB}`,
        "--module",
        helperMod,
        "--diagnostics",
        diagPath,
        "--name",
        "@example/greeting",
        "--version",
        "1.2.3",
        "--dir",
        dir,
        "--json",
      ];

      const runTs1 = runCli([...commonArgs, "--out", outTs1], dir);
      expect(runTs1.status, runTs1.stdout + runTs1.stderr).toBe(0);
      const summaryTs1 = JSON.parse(runTs1.stdout);
      expect(summaryTs1).toMatchObject({
        ok: true,
        value: {
          format: "ts",
          name: "@example/greeting",
          version: "1.2.3",
          preludes: ["greeting.lisp", "tag.lisp"],
          modules: ["helpers.lisp"],
          hasDiagnostics: true,
          hasSnapshot: true,
        },
        diagnostics: [],
      });
      expect(summaryTs1.value.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(typeof summaryTs1.value.snapshotKey).toBe("string");

      // Second run must be byte-for-byte deterministic
      const runTs2 = runCli([...commonArgs, "--out", outTs2], dir);
      expect(runTs2.status, runTs2.stdout + runTs2.stderr).toBe(0);
      const ts1Content = readFileSync(outTs1, "utf8");
      const ts2Content = readFileSync(outTs2, "utf8");
      expect(ts1Content).toBe(ts2Content);

      // Zero node:* imports in generated .ts
      expect(ts1Content).toContain('import type { PreludeBundle } from "@forma-language/forma";');
      expect(ts1Content).toContain("export const preludeBundle: PreludeBundle =");
      expect(ts1Content).toContain("export default preludeBundle;");
      expect(ts1Content).not.toMatch(/node:/);

      // Emit .mjs and verify zero node:* imports + runtime dynamic import
      const runMjs = runCli([...commonArgs, "--out", outMjs], dir);
      expect(runMjs.status, runMjs.stdout + runMjs.stderr).toBe(0);
      const mjsContent = readFileSync(outMjs, "utf8");
      expect(mjsContent).toContain("export const preludeBundle =");
      expect(mjsContent).toContain("export default preludeBundle;");
      expect(mjsContent).not.toMatch(/node:/);

      const imported = (await import(pathToFileURL(outMjs).href)) as {
        preludeBundle: unknown;
        default: unknown;
      };
      expect(imported.preludeBundle).toBe(imported.default);
      expect(isPreludeBundle(imported.preludeBundle)).toBe(true);

      // Emit .json and verify full bundle payload + snapshot decoding + hydration
      const runJson = runCli([...commonArgs, "--out", outJson], dir);
      expect(runJson.status, runJson.stdout + runJson.stderr).toBe(0);
      const parsedJson: unknown = JSON.parse(readFileSync(outJson, "utf8"));
      expect(isPreludeBundle(parsedJson)).toBe(true);
      const bundle = parsedJson as PreludeBundle;

      expect(bundle.format).toBe(PRELUDE_BUNDLE_FORMAT);
      expect(bundle.name).toBe("@example/greeting");
      expect(bundle.version).toBe("1.2.3");
      expect(bundle.digest).toBe(summaryTs1.value.digest);
      expect(bundle.preludes).toEqual([
        { id: "greeting.lisp", source: GREETING_PRELUDE },
        { id: "tag.lisp", source: EXTRA_PRELUDE },
      ]);
      expect(bundle.modules).toEqual([{ id: "helpers.lisp", source: HELPER_MODULE }]);
      expect(bundle.diagnostics).toMatchObject({
        "greeting/notice": {
          code: "greeting/notice",
          summary: "Greeting notice",
          stability: "unstable",
        },
      });
      expect(bundle.snapshot).toBeDefined();
      expect(bundle.snapshotKey).toBeDefined();

      // Snapshot decodes cleanly with decodePreludeSnapshot
      const decoded = decodePreludeSnapshot<Record<string, unknown>>(bundle.snapshot!);
      expect(decoded).toBeTruthy();
      expect(typeof decoded).toBe("object");

      // Hydrating via createMemoryPreludeSnapshotCache produces identical elaboration
      const memoryCache = createMemoryPreludeSnapshotCache([[bundle.snapshotKey!, bundle.snapshot!]]);
      try {
        setPreludeSnapshotCache(memoryCache);
        const warmPrelude = bootstrapFromSources("", "", ...bundle.preludes.map((p) => p.source));
        const elaborated = elaborateProgram('(greet world 3) (tag "ok")', {
          prelude: warmPrelude,
          sourceId: "sample.lisp",
        });
        expect(elaborated.ok).toBe(true);
      } finally {
        setPreludeSnapshotCache(undefined);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bundles from a temp directory with package.json#forma and supports --no-snapshot", () => {
    const dir = mkdtempSync(join(tmpdir(), "forma-bundle-pkg-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/prelude.lisp"), GREETING_PRELUDE, "utf8");
      writeFileSync(join(dir, "src/helpers.lisp"), HELPER_MODULE, "utf8");
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify(
          {
            name: "@example/pkg-forma",
            version: "0.4.0",
            forma: {
              prelude: "./src/prelude.lisp",
              exports: {
                ".": "./src/helpers.lisp",
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const outWithSnapshot = join(dir, "dist/bundle.json");
      const res = runCli(["--dir", dir, "--out", outWithSnapshot, "--json"], dir);
      expect(res.status, res.stdout + res.stderr).toBe(0);
      const summary = JSON.parse(res.stdout);
      expect(summary.ok).toBe(true);
      expect(summary.value.name).toBe("@example/pkg-forma");
      expect(summary.value.version).toBe("0.4.0");
      expect(summary.value.hasSnapshot).toBe(true);

      const bundle = JSON.parse(readFileSync(outWithSnapshot, "utf8")) as PreludeBundle;
      expect(isPreludeBundle(bundle)).toBe(true);
      expect(bundle.preludes.map((p) => p.id)).toEqual(["src/prelude.lisp"]);
      expect(bundle.modules?.map((m) => m.id)).toEqual(["src/helpers.lisp"]);
      expect(bundle.snapshot).toBeDefined();
      expect(bundle.snapshotKey).toBeDefined();

      // With --no-snapshot, digest stays identical but snapshot fields are omitted
      const outNoSnapshot = join(dir, "dist/bundle-no-snap.json");
      const resNoSnap = runCli(["--dir", dir, "--out", outNoSnapshot, "--no-snapshot", "--json"], dir);
      expect(resNoSnap.status, resNoSnap.stdout + resNoSnap.stderr).toBe(0);
      const bundleNoSnap = JSON.parse(readFileSync(outNoSnapshot, "utf8")) as PreludeBundle;
      expect(isPreludeBundle(bundleNoSnap)).toBe(true);
      expect(bundleNoSnap.digest).toBe(bundle.digest);
      expect(bundleNoSnap.snapshot).toBeUndefined();
      expect(bundleNoSnap.snapshotKey).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails with non-zero exit and structured diagnostics on syntax and type errors", () => {
    const dir = mkdtempSync(join(tmpdir(), "forma-bundle-err-"));
    try {
      // Syntax error
      const syntaxBad = join(dir, "syntax-bad.lisp");
      writeFileSync(syntaxBad, "(define broken (+ 1\n", "utf8");
      const syntaxRes = runCli(
        ["--prelude", syntaxBad, "--dir", dir, "--out", join(dir, "syntax.json"), "--json"],
        dir,
      );
      expect(syntaxRes.status).toBe(1);
      const syntaxBody = JSON.parse(syntaxRes.stdout);
      expect(syntaxBody.ok).toBe(false);
      expect(syntaxBody.diagnostics.length).toBeGreaterThan(0);
      expect(syntaxBody.diagnostics[0].severity).toBe("error");

      // Type error
      const typeBad = join(dir, "type-bad.lisp");
      writeFileSync(typeBad, '(define bad-add [x] (+ "not-a-number" x))\n', "utf8");
      const typeRes = runCli(
        ["--prelude", typeBad, "--dir", dir, "--out", join(dir, "type.json"), "--json"],
        dir,
      );
      expect(typeRes.status).toBe(1);
      const typeBody = JSON.parse(typeRes.stdout);
      expect(typeBody.ok).toBe(false);
      expect(typeBody.diagnostics.length).toBeGreaterThan(0);
      expect(typeBody.diagnostics[0].severity).toBe("error");

      // Missing required --out returns usage error exit 64
      const usageRes = runCli(["--prelude", syntaxBad], dir);
      expect(usageRes.status).toBe(64);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
