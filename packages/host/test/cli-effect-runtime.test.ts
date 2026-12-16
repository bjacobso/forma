/**
 * Proves that `format`, `describe`, `explain`, and `schema` execute purely
 * against the in-memory Effect 4 `CliRuntime` layer with zero `mkdtempSync`
 * temporary directories and zero disk I/O, producing output identical to live
 * Node execution.
 */
import { Effect } from "effect";
import { describe as suite, expect, it } from "vitest";
import { PRELUDE_BUNDLE_FORMAT } from "@forma-language/core/preludes";
import { JsonAbi } from "../src/json-abi.js";
import { preludeCheck, preludeCheckEffect } from "../src/prelude-check.js";
import { bundlePreludeCommandEffect } from "../src/cli/bundle-prelude.js";
import { describe, describeEffect } from "../src/cli/describe.js";
import { explainCommand, explainCommandEffect } from "../src/cli/explain.js";
import { file, fileEffect } from "../src/cli/file.js";
import { formatFiles, formatFilesEffect } from "../src/cli/format.js";
import { findMcpProjectRoot, hasPackageJsonForma } from "../src/cli/mcp.js";
import {
  CliFs,
  CliRuntime,
  NodeCliLayer,
  makeMemoryCliLayer,
  nodeCliRuntime,
  runCliEffect,
  runCliEffectSync,
} from "../src/cli/runtime.js";
import { schemaBuild, schemaBuildEffect } from "../src/cli/schema.js";
import { testFiles, testFilesEffect } from "../src/cli/test.js";

const SAMPLE_PRELUDE = `(type RungIR {:kind "Rung" :level Int :reps Int})
(type rung RungIR)
(form (rung {:keys [level reps]})
  "A single rung in a progression ladder."
  :examples [[(rung :level 1 :reps 5)]]
  :rejects [[(rung :level 0 :reps 5) :dose/min-level]]
  :types {:level Int :reps Int}
  :ir RungIR
  :check (fn [{:keys [level reps]}]
    (if (< level 1)
      [(diag/error :code :dose/min-level :message "Rung level must be at least 1.")]
      []))
  {:kind "Rung" :level level :reps reps})
`;

suite("CLI Effect 4 runtime services (in-memory, zero temp dirs)", () => {
  it("provides CliRuntime and CliFs with pure-TS sha256 matching standard vectors", async () => {
    const mem = makeMemoryCliLayer({ "a.lisp": "(+ 1 2)\n" });
    const result = await runCliEffect(
      Effect.gen(function* () {
        const runtime = yield* CliRuntime;
        const fs = yield* CliFs;
        const text = yield* fs.readFileString("a.lisp");
        return {
          kind: runtime.kind,
          text,
          hash: runtime.sha256("hello"),
        };
      }),
      mem.layer,
    );

    expect(result).toEqual({
      kind: "memory",
      text: "(+ 1 2)\n",
      hash: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    });
    expect(nodeCliRuntime.sha256("hello")).toBe(result.hash);
  });

  suite("format", () => {
    it("checks and formats .lisp files purely in memory", async () => {
      const mem = makeMemoryCliLayer({ "main.lisp": "(+   1  2)" });

      const checkBefore = await runCliEffect(formatFilesEffect(["main.lisp"], true), mem);
      expect(checkBefore).toEqual({ ok: false, value: { files: ["main.lisp"] }, diagnostics: [] });
      expect(mem.readFile("main.lisp")).toBe("(+   1  2)");

      const formatted = await formatFiles(["main.lisp"], false, mem);
      expect(formatted).toEqual({ ok: true, value: { files: ["main.lisp"] }, diagnostics: [] });
      expect(mem.readFile("main.lisp")).toBe("(+ 1 2)\n");

      const checkAfter = await formatFiles(["main.lisp"], true, mem);
      expect(checkAfter).toEqual({ ok: true, value: { files: [] }, diagnostics: [] });
    });

    it("formats literate .forma.md fences in memory without altering prose", async () => {
      const md = "# Title\n\n```forma\n(+   1   2)\n```\n\nTrailing prose.\n";
      const mem = makeMemoryCliLayer({ "doc.forma.md": md });

      const res = await runCliEffect(formatFilesEffect(["doc.forma.md"], false), mem);
      expect(res.ok).toBe(true);
      expect(mem.readFile("doc.forma.md")).toBe("# Title\n\n```forma\n(+ 1 2)\n```\n\nTrailing prose.\n");
    });

    it("reports io/error for missing files and parse diagnostics for invalid syntax", async () => {
      const mem = makeMemoryCliLayer({ "broken.lisp": "(+ 1" });

      const missing = await formatFiles(["nope.lisp"], false, mem);
      expect(missing.ok).toBe(false);
      expect(missing.diagnostics[0]?.code).toBe("io/error");

      const broken = await formatFiles(["broken.lisp"], false, mem);
      expect(broken.ok).toBe(false);
      expect(broken.diagnostics.length).toBeGreaterThan(0);
    });
  });

  suite("describe", () => {
    it("describes modules with relative imports in Markdown and JSON purely in memory", async () => {
      const abi = new JsonAbi();
      const mem = makeMemoryCliLayer({
        "dep.lisp": "(export factor)\n(: factor Int)\n(define factor 2)\n",
        "policy.lisp":
          '; Double an integer.\n(import "./dep.lisp" [factor])\n(export double)\n(: double (-> Int Int))\n(define double [x] (* x factor))\n',
      });

      const okMd = await runCliEffect(describeEffect(abi, ["policy.lisp"]), mem);
      expect(okMd).toBe(true);
      expect(mem.stderr()).toBe("");
      expect(mem.exitCode()).toBe(0);
      expect(mem.stdout()).toContain("## Functions");
      expect(mem.stdout()).toContain("(-> Int Int)");

      mem.resetOutput();
      const okJson = await describe(abi, ["policy.lisp", "--format", "json"], mem);
      expect(okJson).toBe(true);
      expect(mem.stderr()).toBe("");
      expect(JSON.parse(mem.stdout())).toMatchObject({
        functions: [{ name: "double" }],
        diagnostics: [],
      });

      mem.resetOutput();
      expect(await describe(abi, ["policy.lisp", "--format", "xml"], mem)).toBe(false);
    });

    it("describes --prelude and discovers domain diagnostics purely in memory", async () => {
      const abi = new JsonAbi();
      const mem = makeMemoryCliLayer({ "dose.lisp": SAMPLE_PRELUDE });

      const ok = await runCliEffect(
        describeEffect(abi, ["--prelude", "dose.lisp", "--format", "json"]),
        mem,
      );
      expect(ok).toBe(true);
      expect(mem.stderr()).toBe("");
      const parsed = JSON.parse(mem.stdout()) as {
        forms?: readonly { name: string }[];
        diagnosticCatalog?: readonly { code: string; forms?: readonly string[] }[];
      };
      expect(parsed.forms?.some((f) => f.name === "rung")).toBe(true);
      expect(parsed.diagnosticCatalog).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "dose/min-level", forms: ["rung"] }),
        ]),
      );
    });
  });

  suite("explain", () => {
    it("explains built-in codes identically to live Node output", () => {
      const mem = makeMemoryCliLayer();
      const ran = runCliEffectSync(
        explainCommandEffect(["typecheck/type-mismatch", "--json"]),
        mem,
      );
      expect(ran).toBe(true);
      expect(mem.stderr()).toBe("");
      expect(mem.exitCode()).toBe(0);
      const memJson = JSON.parse(mem.stdout());
      expect(memJson).toMatchObject({
        ok: true,
        value: {
          code: "typecheck/type-mismatch",
          summary: expect.any(String),
          explanation: expect.any(String),
        },
        diagnostics: [],
      });

      // Compare directly with a fresh Node-backed explain run via captured stdout
      let nodeOut = "";
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        nodeOut += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stdout.write;
      try {
        expect(explainCommand(["typecheck/type-mismatch", "--json"], NodeCliLayer)).toBe(true);
      } finally {
        process.stdout.write = origWrite;
      }
      expect(mem.stdout()).toBe(nodeOut);
    });

    it("resolves domain diagnostics from package.json#forma.diagnostics, --diagnostics, and --prelude in memory", () => {
      const mem = makeMemoryCliLayer({
        "package.json": JSON.stringify({
          name: "dose-dsl",
          forma: {
            prelude: "prelude/dose.lisp",
            diagnostics: "prelude/diagnostics.json",
          },
        }),
        "prelude/dose.lisp": SAMPLE_PRELUDE,
        "prelude/diagnostics.json": JSON.stringify([
          {
            code: "dose/min-level",
            summary: "Rung level too low",
            explanation: "Provide an integer level >= 1.",
          },
        ]),
      });

      // Auto-discovered from virtual cwd package.json
      expect(explainCommand(["dose/min-level"], mem)).toBe(true);
      expect(mem.exitCode()).toBe(0);
      expect(mem.stdout()).toBe("dose/min-level: Rung level too low\n\nProvide an integer level >= 1.\n");

      // Enriched with discovered :forms from --prelude
      mem.resetOutput();
      expect(
        explainCommand(["dose/min-level", "--prelude", "prelude/dose.lisp", "--json"], mem),
      ).toBe(true);
      expect(JSON.parse(mem.stdout())).toMatchObject({
        ok: true,
        value: {
          code: "dose/min-level",
          summary: "Rung level too low",
          forms: ["rung"],
        },
      });

      // Explicit --diagnostics file
      mem.resetOutput();
      expect(
        explainCommand(["dose/min-level", "--diagnostics", "prelude/diagnostics.json", "--json"], mem),
      ).toBe(true);
      expect(JSON.parse(mem.stdout())).toMatchObject({
        ok: true,
        value: { code: "dose/min-level", summary: "Rung level too low" },
      });

      // Unknown code sets isolated exitCode = 1
      mem.resetOutput();
      expect(explainCommand(["dose/does-not-exist", "--json"], mem)).toBe(true);
      expect(mem.exitCode()).toBe(1);
      expect(JSON.parse(mem.stdout())).toMatchObject({
        ok: false,
        diagnostics: [{ code: "abi/unknown-code" }],
      });

      // Usage error returns false
      expect(explainCommand([], mem)).toBe(false);
    });
  });

  suite("schema", () => {
    it("generates and checks JSON schemas purely in memory", () => {
      const mem = makeMemoryCliLayer({
        "types.lisp": `(type User {:id Int :name String})\n`,
      });

      const built = runCliEffectSync(
        schemaBuildEffect(["types.lisp", "--out", "generated/schemas"]),
        mem,
      );
      expect(built.ok).toBe(true);
      const writtenFiles = (built.value as { files: string[] }).files;
      expect(writtenFiles.length).toBeGreaterThan(0);
      for (const filePath of writtenFiles) {
        expect(mem.readFile(filePath)).toBeDefined();
      }

      const checkFresh = schemaBuild(["types.lisp", "--out", "generated/schemas", "--check"], mem);
      expect(checkFresh.ok).toBe(true);
      expect(checkFresh.diagnostics).toEqual([]);

      // Mutate a generated schema in memory and verify --check flags schema/stale
      const firstFile = writtenFiles[0]!;
      mem.files.set(mem.runtime.path.resolve(firstFile), "{}\n");
      const checkStale = schemaBuild(["types.lisp", "--out", "generated/schemas", "--check"], mem);
      expect(checkStale.ok).toBe(false);
      expect(checkStale.diagnostics).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: "schema/stale" })]),
      );

      // Invalid options fail cleanly with original Error
      expect(() => schemaBuild(["--unknown"], mem)).toThrow("Unknown schema option --unknown");
      expect(() => schemaBuild(["types.lisp"], mem)).toThrow("schema requires sources and --out <dir>");
    });
  });

  suite("preludeCheck", () => {
    it("checks preludes, validates catalogs, and writes references purely in memory", () => {
      const mem = makeMemoryCliLayer({
        "dose.lisp": SAMPLE_PRELUDE,
        "diagnostics.json": JSON.stringify([
          {
            code: "dose/min-level",
            summary: "Rung level too low",
            explanation: "Rung levels must be at least 1.",
            stability: "stable",
          },
        ]),
      });

      const result = runCliEffectSync(
        preludeCheckEffect(["dose.lisp", "--catalog", "diagnostics.json", "--out", "docs/ref.md"]),
        mem,
      );
      expect(result.ok).toBe(true);
      expect(result.value).toMatchObject({
        forms: 1,
        examples: 1,
        rejects: 1,
        referencePath: "/workspace/docs/ref.md",
      });
      expect(mem.readFile("docs/ref.md")).toContain("rung");

      // Missing catalog returns catalog/invalid-json cleanly without throwing
      const missingCatalog = preludeCheck(["dose.lisp", "--catalog", "missing.json"], mem);
      expect(missingCatalog.ok).toBe(false);
      expect(missingCatalog.diagnostics[0]?.code).toBe("catalog/invalid-json");
    });
  });

  suite("file", () => {
    it("typechecks, evaluates, and records/replays journals purely in memory", async () => {
      const abi = new JsonAbi();
      const mem = makeMemoryCliLayer({
        "math.lisp": "(export inc)\n(: inc (-> Int Int))\n(define inc [x] (+ x 1))\n",
        "app.lisp": '(import "./math.lisp" [inc])\n(inc 41)\n',
        "doc.forma.md": "# Demo\n\n```forma\n(+ 20 22)\n```\n",
      });

      const checked = await runCliEffect(fileEffect(abi, "typecheck", "app.lisp"), mem);
      expect(checked.ok).toBe(true);

      const evaluated = await file(abi, "evaluate", "app.lisp", { recordPath: "run.jsonl" }, mem);
      expect(evaluated.ok).toBe(true);
      expect((evaluated.value as { result?: { value?: unknown } })?.result?.value).toEqual({
        kind: "int",
        value: 42,
      });
      expect(mem.readFile("run.jsonl")).toBeDefined();

      const replayed = await file(abi, "evaluate", "app.lisp", { replayPath: "run.jsonl" }, mem);
      expect(replayed.ok).toBe(true);
      expect((replayed.value as { result?: { value?: unknown } })?.result?.value).toEqual({
        kind: "int",
        value: 42,
      });

      const mdEval = await file(abi, "evaluate", "doc.forma.md", false, mem);
      expect(mdEval.ok).toBe(true);
      expect((mdEval.value as { result?: { value?: unknown } })?.result?.value).toEqual({
        kind: "int",
        value: 42,
      });
    });
  });

  suite("bundle-prelude", () => {
    it("writes and checks json and binary json.gz prelude bundles purely in memory", () => {
      const fakeBundle = {
        format: PRELUDE_BUNDLE_FORMAT,
        name: "dose-test",
        version: "0.1.0",
        digest: "sha256:deadbeef",
        preludes: [{ id: "dose.lisp", source: SAMPLE_PRELUDE }],
      };
      const mem = makeMemoryCliLayer({});

      // Check missing bundle
      expect(
        runCliEffectSync(
          bundlePreludeCommandEffect(["--out", "dist/bundle.json", "--check", "--json"], {
            buildBundle: () => fakeBundle,
          }),
          mem,
        ),
      ).toBe(true);
      expect(mem.exitCode()).toBe(1);
      expect(JSON.parse(mem.stdout())).toMatchObject({
        ok: false,
        diagnostics: [{ code: "bundle/check-missing" }],
      });

      // Write JSON bundle in memory, then verify --check passes
      mem.resetOutput();
      expect(
        runCliEffectSync(
          bundlePreludeCommandEffect(["--out", "dist/bundle.json", "--json"], {
            buildBundle: () => fakeBundle,
          }),
          mem,
        ),
      ).toBe(true);
      expect(mem.exitCode()).toBe(0);
      expect(mem.readFile("dist/bundle.json")).toContain("dose-test");

      mem.resetOutput();
      expect(
        runCliEffectSync(
          bundlePreludeCommandEffect(["--out", "dist/bundle.json", "--check", "--json"], {
            buildBundle: () => fakeBundle,
          }),
          mem,
        ),
      ).toBe(true);
      expect(mem.exitCode()).toBe(0);
      expect(JSON.parse(mem.stdout())).toMatchObject({
        ok: true,
        value: { upToDate: true, format: "json" },
      });

      // Write binary .json.gz bundle in memory, then verify --check passes
      mem.resetOutput();
      expect(
        runCliEffectSync(
          bundlePreludeCommandEffect(["--out", "dist/bundle.json.gz", "--json"], {
            buildBundle: () => fakeBundle,
          }),
          mem,
        ),
      ).toBe(true);
      expect(mem.exitCode()).toBe(0);
      expect(mem.readFileBytes("dist/bundle.json.gz")?.byteLength).toBeGreaterThan(0);

      mem.resetOutput();
      expect(
        runCliEffectSync(
          bundlePreludeCommandEffect(["--out", "dist/bundle.json.gz", "--check", "--json"], {
            buildBundle: () => fakeBundle,
          }),
          mem,
        ),
      ).toBe(true);
      expect(mem.exitCode()).toBe(0);
      expect(JSON.parse(mem.stdout())).toMatchObject({
        ok: true,
        value: { upToDate: true, format: "json.gz", compressed: true },
      });
    });
  });

  suite("test runner & mcp helpers", () => {
    it("discovers and runs .lisp and literate .forma.md tests with --prelude purely in memory", async () => {
      const mem = makeMemoryCliLayer({
        "dose.lisp": SAMPLE_PRELUDE,
        "test/math.lisp": [
          '(import "forma:test" [test is=])',
          '(test "adds numbers" (is= (+ 20 22) 42))',
        ].join("\n"),
        "test/literate.forma.md": [
          "# Literate Test",
          "",
          "```forma",
          '(import "forma:test" [test is=])',
          '(test "md test passes" (is= (* 6 7) 42))',
          "```",
          "",
        ].join("\n"),
      });

      const ran = await runCliEffect(
        testFilesEffect(["test", "--prelude", "dose.lisp", "--json"]),
        mem,
      );
      expect(ran).toBe(true);
      expect(mem.exitCode()).toBe(0);
      const report = JSON.parse(mem.stdout()) as {
        ok: boolean;
        results: readonly { name: string; status: string }[];
      };
      expect(report.ok).toBe(true);
      expect(report.results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "adds numbers", status: "passed" }),
          expect.objectContaining({ name: "md test passes", status: "passed" }),
        ]),
      );

      // Usage error returns false
      expect(await testFiles(["--unknown-flag"], mem)).toBe(false);
    });

    it("resolves MCP project roots purely through CliRuntime", () => {
      const mem = makeMemoryCliLayer({
        "package.json": JSON.stringify({ name: "demo", forma: { name: "demo" } }),
        "src/app.lisp": "(+ 1 2)\n",
      });
      expect(hasPackageJsonForma("/workspace", mem.runtime)).toBe(true);
      expect(findMcpProjectRoot("/workspace/src/app.lisp", "/workspace", (p) => p, mem.runtime)).toBe(
        "/workspace",
      );
    });
  });
});
