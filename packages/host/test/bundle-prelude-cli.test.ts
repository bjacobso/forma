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
  decompressPreludeSnapshot,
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
      expect(summaryTs1.value.snapshotKey).toMatch(/^snapshot:v1:[0-9a-f]{64}$/);
      expect(summaryTs1.value.snapshotKey).not.toContain("GreetingIR");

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
      expect(bundle.snapshotKey).toMatch(/^snapshot:v1:[0-9a-f]{64}$/);
      expect(bundle.snapshotKey).not.toContain("GreetingIR");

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
      expect(bundle.snapshotKey).toMatch(/^snapshot:v1:[0-9a-f]{64}$/);
      expect(bundle.snapshotKey).not.toContain("GreetingIR");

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

  test("supports --compress compact JSON with dramatic size reduction, --check drift detection, and multi-file package.json#forma", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forma-bundle-compress-check-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/greeting.lisp"), GREETING_PRELUDE, "utf8");
      writeFileSync(join(dir, "src/tag.lisp"), EXTRA_PRELUDE, "utf8");
      writeFileSync(
        join(dir, "diagnostics.json"),
        JSON.stringify([
          {
            code: "greeting/notice",
            summary: "Greeting notice",
            stability: "unstable",
          },
        ]),
        "utf8",
      );
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify(
          {
            name: "@example/multi-compress",
            version: "2.0.0",
            forma: {
              prelude: ["./src/greeting.lisp", "./src/tag.lisp"],
              diagnostics: "./diagnostics.json",
              preludeBundle: "./dist/prelude-bundle.json",
              exports: {},
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const outUncompressed = join(dir, "dist/uncompressed.json");
      const outCompressed = join(dir, "dist/prelude-bundle.json");

      // --check fails when target file is missing
      const missingCheck = runCli(["--dir", dir, "--out", outCompressed, "--compress", "--check", "--json"], dir);
      expect(missingCheck.status).toBe(1);
      const missingBody = JSON.parse(missingCheck.stdout);
      expect(missingBody.ok).toBe(false);
      expect(missingBody.diagnostics[0].code).toBe("bundle/check-missing");

      // Build uncompressed vs compressed bundles from multi-file package.json#forma
      const resUncompressed = runCli(["--dir", dir, "--out", outUncompressed, "--json"], dir);
      expect(resUncompressed.status, resUncompressed.stdout + resUncompressed.stderr).toBe(0);

      const resCompressed = runCli(["--dir", dir, "--out", outCompressed, "--compress", "--json"], dir);
      expect(resCompressed.status, resCompressed.stdout + resCompressed.stderr).toBe(0);
      const compressedSummary = JSON.parse(resCompressed.stdout);
      expect(compressedSummary.ok).toBe(true);
      expect(compressedSummary.value.preludes).toEqual(["src/greeting.lisp", "src/tag.lisp"]);
      expect(compressedSummary.value.hasDiagnostics).toBe(true);
      expect(compressedSummary.value.hasSnapshot).toBe(true);
      expect(compressedSummary.value.compressed).toBe(true);
      expect(compressedSummary.value.snapshotKey).toMatch(/^snapshot:v1:[0-9a-f]{64}$/);

      const uncompressedRaw = readFileSync(outUncompressed, "utf8");
      const compressedRaw = readFileSync(outCompressed, "utf8");

      // Compact JSON (single line + trailing newline) and dramatic size reduction (> 3x smaller)
      expect(compressedRaw.trimEnd().includes("\n")).toBe(false);
      expect(compressedRaw.length).toBeLessThan(uncompressedRaw.length / 3);

      const compressedBundle = JSON.parse(compressedRaw) as PreludeBundle;
      expect(isPreludeBundle(compressedBundle)).toBe(true);
      expect(compressedBundle.snapshot).toBeUndefined();
      expect(compressedBundle.sessionSnapshot).toBeUndefined();
      expect(typeof compressedBundle.snapshotGzip).toBe("string");
      expect(typeof compressedBundle.sessionSnapshotGzip).toBe("string");

      // Decompressing snapshotGzip hydrates cleanly via hashed snapshotKey
      const decompressedSnapshot = await decompressPreludeSnapshot(compressedBundle.snapshotGzip!);
      const memoryCache = createMemoryPreludeSnapshotCache([
        [compressedBundle.snapshotKey!, decompressedSnapshot],
      ]);
      try {
        setPreludeSnapshotCache(memoryCache);
        const warmPrelude = bootstrapFromSources("", "", ...compressedBundle.preludes.map((p) => p.source));
        const elaborated = elaborateProgram('(greet world 3) (tag "ok")', {
          prelude: warmPrelude,
          sourceId: "sample.lisp",
        });
        expect(elaborated.ok).toBe(true);
      } finally {
        setPreludeSnapshotCache(undefined);
      }

      // --check passes when bundle is up to date
      const freshCheck = runCli(["--dir", dir, "--out", outCompressed, "--compress", "--check", "--json"], dir);
      expect(freshCheck.status, freshCheck.stdout + freshCheck.stderr).toBe(0);
      const freshBody = JSON.parse(freshCheck.stdout);
      expect(freshBody.ok).toBe(true);
      expect(freshBody.value.upToDate).toBe(true);

      // Edit a prelude file -> --check detects drift and exits non-zero without modifying bundle
      writeFileSync(join(dir, "src/tag.lisp"), EXTRA_PRELUDE + "(define extra-fn [x] x)\n", "utf8");
      const staleCheck = runCli(["--dir", dir, "--out", outCompressed, "--compress", "--check", "--json"], dir);
      expect(staleCheck.status).toBe(1);
      const staleBody = JSON.parse(staleCheck.stdout);
      expect(staleBody.ok).toBe(false);
      expect(staleBody.diagnostics[0].code).toBe("bundle/check-stale");
      expect(readFileSync(outCompressed, "utf8")).toBe(compressedRaw);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("supports binary .json.gz with unified snapshot, --check drift detection, and smaller size than base64 JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forma-bundle-jsongz-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/greeting.lisp"), GREETING_PRELUDE, "utf8");
      writeFileSync(join(dir, "src/tag.lisp"), EXTRA_PRELUDE, "utf8");
      writeFileSync(
        join(dir, "diagnostics.json"),
        JSON.stringify([{ code: "demo/warn", summary: "Demo warning." }], null, 2),
        "utf8",
      );
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify(
          {
            name: "@test/jsongz-bundle",
            version: "1.0.0",
            forma: {
              prelude: ["src/greeting.lisp", "src/tag.lisp"],
              diagnostics: "diagnostics.json",
              preludeBundle: "dist/prelude-bundle.json.gz",
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const outCompressedJson = join(dir, "dist/prelude-bundle.json");
      const outJsonGz = join(dir, "dist/prelude-bundle.json.gz");

      const resJson = runCli(["--dir", dir, "--out", outCompressedJson, "--compress", "--json"], dir);
      expect(resJson.status, resJson.stdout + resJson.stderr).toBe(0);

      const resGz = runCli(["--dir", dir, "--out", outJsonGz, "--json"], dir);
      expect(resGz.status, resGz.stdout + resGz.stderr).toBe(0);
      const gzSummary = JSON.parse(resGz.stdout);
      expect(gzSummary.ok).toBe(true);
      expect(gzSummary.value.format).toBe("json.gz");
      expect(gzSummary.value.unified).toBe(true);
      expect(gzSummary.value.compressed).toBe(true);
      expect(gzSummary.value.hasSnapshot).toBe(true);

      const rawGz = readFileSync(outJsonGz);
      // Gzip magic bytes 0x1f 0x8b
      expect(rawGz[0]).toBe(0x1f);
      expect(rawGz[1]).toBe(0x8b);
      // Binary .json.gz eliminates base64 overhead and compresses raw preludes too
      expect(rawGz.byteLength).toBeLessThan(readFileSync(outCompressedJson).byteLength);

      // --check passes when up to date
      const freshCheck = runCli(["--dir", dir, "--out", outJsonGz, "--check", "--json"], dir);
      expect(freshCheck.status, freshCheck.stdout + freshCheck.stderr).toBe(0);
      expect(JSON.parse(freshCheck.stdout).value.upToDate).toBe(true);

      // Edit prelude -> --check detects drift
      writeFileSync(join(dir, "src/tag.lisp"), EXTRA_PRELUDE + "(define drift-fn [x] x)\n", "utf8");
      const staleCheck = runCli(["--dir", dir, "--out", outJsonGz, "--check", "--json"], dir);
      expect(staleCheck.status).toBe(1);
      expect(JSON.parse(staleCheck.stdout).diagnostics[0].code).toBe("bundle/check-stale");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
