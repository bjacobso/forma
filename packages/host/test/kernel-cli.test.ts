import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import * as Engine from "@forma-language/core/engine";
import type { CapturedKernelUnit } from "@forma-language/core/type";
import {
  KString,
  checkKernelModule,
  type KernelDiagnosticCode,
  type KernelModule,
  type KernelValueDecl,
} from "@forma-language/core/kernel";
import { JsonAbi } from "../src/json-abi.js";
import {
  KERNEL_DIAGNOSTIC_PARTITION,
  checkFileWithKernel,
  classifyKernelDiagnostic,
  formatKernelSummaryLine,
  reportKernelResults,
  verifyCapturedKernelUnits,
} from "../src/cli/kernel-check.js";
import { renderDiagnostics } from "../src/cli/output.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const cli = resolve(import.meta.dirname, "../dist/cli.mjs");
const KNOWN_REJECTIONS_PATH = resolve(repoRoot, "conformance/kernel-coverage/known-rejections.json");

const CORPUS_FOLDERS = [
  "conformance/fixtures",
  "conformance/operational-effects",
  "conformance/thesis-gate",
  "conformance/numeric",
  "conformance/row-operations",
  "examples/targets",
  "docs/snippets/home",
] as const;

interface KnownRejection {
  readonly path: string;
  readonly codes: readonly string[];
  readonly category: string;
  readonly note: string;
}

interface KnownRejectionsFile {
  readonly totals: {
    readonly corpusFiles: number;
    readonly checkerOk: number;
    readonly accepted: number;
    readonly rejected: number;
  };
  readonly rejections: readonly KnownRejection[];
}

const dirs: string[] = [];
function workspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "forma-kernel-cli-"));
  dirs.push(dir);
  for (const [name, source] of Object.entries(files)) {
    writeFileSync(join(dir, name), source, "utf8");
  }
  return dir;
}

function runCli(cwd: string, args: readonly string[]) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
  });
}

function walkLisp(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walkLisp(full, out);
    else if (name.endsWith(".lisp")) out.push(full);
  }
  return out;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("forma check --kernel (RFC 0038 Stage 3 opt-in)", { timeout: 60_000 }, () => {
  test("(a) without --kernel, output and exit codes are unchanged", () => {
    const dir = workspace({
      "ok.lisp": "(: add1 (-> Int Int))\n(define add1 [n] (+ n 1))\n(add1 41)\n",
      "bad.lisp": '(+ 1 "nope")\n',
    });

    const okHuman = runCli(dir, ["check", "ok.lisp"]);
    expect(okHuman.status).toBe(0);
    expect(okHuman.stdout).toBe("");
    expect(okHuman.stderr).toBe("0 errors, 0 warnings\n");

    const okJson = runCli(dir, ["check", "ok.lisp", "--json"]);
    expect(okJson.status).toBe(0);
    expect(okJson.stderr).toBe("");
    const parsed = JSON.parse(okJson.stdout) as { ok: boolean; value: Record<string, unknown>; diagnostics: unknown[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.value["kernel"]).toBeUndefined();

    const badHuman = runCli(dir, ["check", "bad.lisp"]);
    expect(badHuman.status).toBe(1);
    expect(badHuman.stdout).toBe("");
    expect(badHuman.stderr).toContain("error[typecheck/type-mismatch]");
    expect(badHuman.stderr).not.toContain("kernel:");
  });

  test("(b) --kernel succeeds on accepted single-file, Effect, multi-module, and literate Markdown programs and reports kernel agreement", () => {
    // Single-file accepted fixtures (including keyword literal, Effect layer, and typeclass fixtures).
    for (const fixture of [
      "conformance/fixtures/typecheck/keyword-literal-success/source.lisp",
      "conformance/fixtures/typecheck/typeclass-instance-success/source.lisp",
      "conformance/fixtures/typecheck/typeclass-superclass-success/source.lisp",
      "conformance/fixtures/typecheck/typeclass-polymorphic-no-instance-success/source.lisp",
      "examples/targets/stock.lisp",
      "conformance/operational-effects/program.lisp",
    ]) {
      const res = runCli(repoRoot, ["check", fixture, "--kernel"]);
      expect(res.status, fixture).toBe(0);
      expect(res.stdout, fixture).toBe("");
      expect(res.stderr, fixture).toContain("0 errors, 0 warnings\n");
      expect(res.stderr, fixture).toContain("kernel: agreed (forma-core-kernel/v1");
    }

    // Multi-module program (exported ADT + function + forma:kernel macros + Effect service)
    const dir = workspace({
      "math.lisp": [
        "(export double Color)",
        "(type Color (Tagged Red Blue))",
        "(: double (-> Int Int))",
        "(define double [n] (* n 2))",
      ].join("\n"),
      "main.lisp": [
        '(import "./math.lisp" [double Color])',
        '(import "forma:kernel" [cond and])',
        "(define c (Color.Red))",
        "(match c (Color.Red) (cond (and true true) (double 21) :else 0) (Color.Blue) 0)",
      ].join("\n"),
      "svc.lisp": [
        "(export Missing Stock)",
        "(error Missing {:id Int})",
        "(service Stock (: available (-> Int (Effect Bool [Missing] []))))",
      ].join("\n"),
      "eff.lisp": [
        '(import "./svc.lisp" [Missing Stock])',
        "(: can-ship (-> Int (Effect Bool [Missing] [Stock.available])))",
        "(define can-ship [id] (if (< id 0) false (Stock.available id)))",
      ].join("\n"),
      "doc.md": [
        "# Literate sample",
        "",
        "```forma",
        "(: inc (-> Int Int))",
        "(define inc [x] (+ x 1))",
        "(inc 41)",
        "```",
      ].join("\n"),
      "tc-context.lisp": [
        "(typeclass (Eq a) (: eq (-> a a Bool)))",
        "(instance (Eq Int) (define eq [a b] (= a b)))",
        "(instance [(Eq a)] (Eq (List a))",
        "  (define eq [xs ys] (if (= (count xs) 0) (= (count ys) 0) (if (= (count ys) 0) false (eq (first xs) (first ys))))))",
        "(eq [[1]] [[2]])",
      ].join("\n"),
      "bad.lisp": '(+ 1 "nope")\n',
    });

    const tcCtx = runCli(dir, ["check", "tc-context.lisp", "--kernel"]);
    expect(tcCtx.status).toBe(0);
    expect(tcCtx.stderr).toContain("kernel: agreed (forma-core-kernel/v1");

    const multi = runCli(dir, ["check", "main.lisp", "--kernel"]);
    expect(multi.status).toBe(0);
    expect(multi.stderr).toContain("kernel: agreed (forma-core-kernel/v1");

    const multiJson = runCli(dir, ["check", "main.lisp", "--kernel", "--json"]);
    expect(multiJson.status).toBe(0);
    expect(JSON.parse(multiJson.stdout)).toMatchObject({
      ok: true,
      diagnostics: [],
      value: {
        kernel: {
          status: "agreed",
          experimental: true,
          modulesChecked: 3, // math.lisp, forma:kernel, main.lisp
          gaps: 0,
          disagreements: 0,
        },
      },
    });

    const multiEff = runCli(dir, ["check", "eff.lisp", "--kernel"]);
    expect(multiEff.status).toBe(0);
    expect(multiEff.stderr).toContain("kernel: agreed (forma-core-kernel/v1");

    const md = runCli(dir, ["check", "doc.md", "--kernel"]);
    expect(md.status).toBe(0);
    expect(md.stderr).toContain("kernel: agreed (forma-core-kernel/v1");

    // When normal check fails, --kernel does not run and exits 1 with normal diagnostics.
    const bad = runCli(dir, ["check", "bad.lisp", "--kernel"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("error[typecheck/type-mismatch]");
    expect(bad.stderr).not.toContain("kernel:");
  });

  test("(c) --kernel reports coverage gaps as warnings with author spans and exits 0", () => {
    const dir = workspace({
      "form-gap.lisp": [
        '(type PingIR {:kind "Ping" :name Symbol})',
        '(form (ping name) :types {:name Symbol} :ir PingIR {:kind "Ping" :name name})',
      ].join("\n"),
      "dep-gap.lisp": "(export tag)\n(define tag 'sym)\n",
      "use-gap.lisp": '(import "./dep-gap.lisp" [tag])\ntag\n',
      "doc-gap.md": "# Gap\n\n```forma\n(define tag 'sym)\n```\n",
    });

    // Coverage gap on an unmodeled top-level `(form ...)` declaration (`form-declaration` category).
    const formGap = runCli(dir, ["check", "form-gap.lisp", "--kernel"]);
    expect(formGap.status).toBe(0);
    expect(formGap.stdout).toBe("");
    expect(formGap.stderr).toContain("warning[kernel/unsupported-construct]");
    expect(formGap.stderr).toContain("form-gap.lisp:2:1");
    expect(formGap.stderr).toContain("0 errors, 1 warnings");
    expect(formGap.stderr).toContain("kernel: coverage gap (1 warning(s), 0 disagreements; experimental)");

    // JSON output preserves ok: true, warning diagnostic, and kernel summary.
    const formGapJson = runCli(dir, ["check", "form-gap.lisp", "--kernel", "--json"]);
    expect(formGapJson.status).toBe(0);
    expect(JSON.parse(formGapJson.stdout)).toMatchObject({
      ok: true,
      value: {
        kernel: {
          status: "coverage-gap",
          experimental: true,
          gaps: 1,
          disagreements: 0,
        },
      },
      diagnostics: [
        {
          code: "kernel/unsupported-construct",
          severity: "warning",
          details: { classification: "coverage-gap" },
        },
      ],
    });

    // Multi-module coverage gap points to the imported dependency's file and line.
    const multiGap = runCli(dir, ["check", "use-gap.lisp", "--kernel"]);
    expect(multiGap.status).toBe(0);
    expect(multiGap.stderr).toContain("warning[kernel/unsupported-construct]");
    expect(multiGap.stderr).toContain("dep-gap.lisp:2:14");
    expect(multiGap.stderr).not.toContain("__forma_");

    // Literate Markdown coverage gap remaps span to the Markdown line.
    const mdGap = runCli(dir, ["check", "doc-gap.md", "--kernel"]);
    expect(mdGap.status).toBe(0);
    expect(mdGap.stderr).toContain("warning[kernel/unsupported-construct]");
    expect(mdGap.stderr).toContain("doc-gap.md:4:14");
  });

  test("(d) kernel disagreement fails with non-zero exit (injected via test seam and reporting function)", async () => {
    // 1. Exhaustive check of the single partition table: only kernel/unsupported-construct is a coverage gap.
    const allCodes = Object.keys(KERNEL_DIAGNOSTIC_PARTITION) as KernelDiagnosticCode[];
    expect(allCodes).toHaveLength(16);
    for (const code of allCodes) {
      expect(classifyKernelDiagnostic(code)).toBe(
        code === "kernel/unsupported-construct" ? "coverage-gap" : "disagreement",
      );
    }

    // 2. End-to-end disagreement injected via `transformModule` test seam on a valid file.
    const dir = workspace({
      "ok.lisp": "(: add1 (-> Int Int))\n(define add1 [n] (+ n 1))\n(add1 41)\n",
      "mixed.lisp": "(define s 'sym)\n(: n Int)\n(define n 42)\n",
    });

    const abi = new JsonAbi();
    const corrupted = await checkFileWithKernel(abi, join(dir, "ok.lisp"), {
      transformModule: (mod: KernelModule): KernelModule => ({
        ...mod,
        decls: mod.decls.map((d) =>
          d._tag === "KValueDecl" && d.name === "__expr_0"
            ? ({ ...d, type: KString } satisfies KernelValueDecl)
            : d,
        ),
      }),
    });

    expect(corrupted.response.ok).toBe(false);
    expect(corrupted.kernel).toMatchObject({
      status: "disagreed",
      gaps: 0,
      disagreements: 1,
    });
    expect(corrupted.response.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "kernel/type-mismatch",
          severity: "error",
          details: expect.objectContaining({ classification: "disagreement" }),
          span: expect.objectContaining({ startLine: 3, startColumn: 1 }),
        }),
      ]),
    );
    const rendered = renderDiagnostics(corrupted.response.diagnostics);
    expect(rendered).toContain("error[kernel/type-mismatch]");
    expect(rendered).toContain("1 errors, 0 warnings");
    expect(formatKernelSummaryLine(corrupted.kernel!)).toBe(
      "kernel: disagreed (1 disagreement(s), 0 coverage gap warning(s); experimental)\n",
    );

    // 3. A module with BOTH a coverage gap AND an injected disagreement hides neither and fails (ok: false).
    const mixed = await checkFileWithKernel(abi, join(dir, "mixed.lisp"), {
      transformModule: (mod: KernelModule): KernelModule => ({
        ...mod,
        decls: mod.decls.map((d) =>
          d._tag === "KValueDecl" && d.name === "n"
            ? ({ ...d, type: KString } satisfies KernelValueDecl)
            : d,
        ),
      }),
    });
    expect(mixed.response.ok).toBe(false);
    expect(mixed.kernel).toMatchObject({
      status: "disagreed",
      gaps: 1,
      disagreements: 1,
    });
    expect(mixed.response.diagnostics.some((d) => d.code === "kernel/unsupported-construct" && d.severity === "warning")).toBe(true);
    expect(mixed.response.diagnostics.some((d) => d.code === "kernel/type-mismatch" && d.severity === "error")).toBe(true);

    // 4. Direct unit test of `reportKernelResults` on a hand-crafted disagreement module.
    const directResult = checkKernelModule({
      name: "unit/disagree.lisp",
      decls: [
        {
          _tag: "KValueDecl",
          name: "bad",
          type: KString,
          body: { _tag: "Int", value: 7, span: { start: 0, end: 1, sourceId: "unit/disagree.lisp" } },
          span: { start: 0, end: 1, sourceId: "unit/disagree.lisp" },
        },
      ],
    });
    const directReport = reportKernelResults([directResult], {
      defaultSourceId: "unit/disagree.lisp",
      sourceText: () => "7\n",
      modulesChecked: 1,
    });
    expect(directReport.ok).toBe(false);
    expect(directReport.summary.status).toBe("disagreed");
    expect(directReport.diagnostics[0]).toMatchObject({
      code: "kernel/type-mismatch",
      severity: "error",
      span: { sourceId: "unit/disagree.lisp", startLine: 1, startColumn: 1 },
    });
  });

  test("(e) corpus parity: --kernel path agrees with conformance/kernel-coverage/known-rejections.json across all valid fixtures", async () => {
    const known = JSON.parse(readFileSync(KNOWN_REJECTIONS_PATH, "utf8")) as KnownRejectionsFile;
    const knownByPath = new Map(known.rejections.map((r) => [r.path, r]));
    const thesisPrelude = readFileSync(resolve(repoRoot, "conformance/thesis-gate/prelude.lisp"), "utf8");
    const scratchDir = workspace({});
    const abi = new JsonAbi();

    let checkedCount = 0;
    let agreedCount = 0;
    let gapOnlyCount = 0;
    let disagreedCount = 0;
    let cliCheckedCount = 0;

    const codeDrifts: string[] = [];
    const unexpectedDisagreements: string[] = [];

    for (const folder of CORPUS_FOLDERS) {
      for (const abs of walkLisp(resolve(repoRoot, folder))) {
        const rel = relative(repoRoot, abs).replaceAll("\\", "/");
        let source = readFileSync(abs, "utf8");
        let checkPath = abs;

        let captured: CapturedKernelUnit[] = [];
        let tc = Engine.typecheck({
          source,
          sourceId: rel,
          onKernelInputs: (units) => captured.push(...units),
        });
        let errs = (tc.diagnostics ?? []).filter((d) => d.severity === "error");
        if (errs.length > 0 && rel.startsWith("conformance/thesis-gate/") && !rel.endsWith("prelude.lisp")) {
          const combined = `${thesisPrelude}\n${source}`;
          const capturedWithPrelude: CapturedKernelUnit[] = [];
          const tc2 = Engine.typecheck({
            source: combined,
            sourceId: rel,
            onKernelInputs: (units) => capturedWithPrelude.push(...units),
          });
          if ((tc2.diagnostics ?? []).filter((d) => d.severity === "error").length === 0) {
            source = combined;
            captured = capturedWithPrelude;
            errs = [];
            checkPath = join(scratchDir, rel.replaceAll("/", "_"));
            writeFileSync(checkPath, combined, "utf8");
          }
        }
        if (errs.length > 0) continue;

        checkedCount++;
        const report = verifyCapturedKernelUnits(captured, {
          defaultSourceId: rel,
          sourceText: () => source,
          modulesChecked: 1,
        });
        const actualCodes = [...new Set(report.diagnostics.map((d) => d.code))].sort();
        const recorded = knownByPath.get(rel);
        const expectedCodes = recorded ? [...recorded.codes].sort() : [];

        if (JSON.stringify(actualCodes) !== JSON.stringify(expectedCodes)) {
          codeDrifts.push(`${rel}: expected [${expectedCodes.join(", ")}], got [${actualCodes.join(", ")}]`);
        }

        if (report.summary.status === "agreed") {
          agreedCount++;
          expect(report.ok, rel).toBe(true);
        } else if (report.summary.status === "coverage-gap") {
          gapOnlyCount++;
          expect(report.ok, rel).toBe(true);
        } else {
          disagreedCount++;
          expect(report.ok, rel).toBe(false);
          unexpectedDisagreements.push(`${rel}: [${actualCodes.join(", ")}]`);
        }

        // Also exercise the full CLI file-module path (`checkFileWithKernel`) whenever
        // the file is accepted by the file-module resolver, asserting zero drift.
        try {
          const cliOutcome = await checkFileWithKernel(abi, checkPath);
          if (cliOutcome.kernel) {
            cliCheckedCount++;
            const cliCodes = [
              ...new Set(
                cliOutcome.response.diagnostics
                  .filter((d) => d.code.startsWith("kernel/"))
                  .map((d) => d.code),
              ),
            ].sort();
            if (JSON.stringify(cliCodes) !== JSON.stringify(actualCodes)) {
              codeDrifts.push(
                `${rel} (CLI vs Engine): engine=[${actualCodes.join(", ")}], cli=[${cliCodes.join(", ")}]`,
              );
            }
          }
        } catch {
          // File-module resolver rejects non-module fixtures (e.g. unimported `cond` sugar
          // or slashed low-level hook names) identically with or without --kernel.
        }
      }
    }

    expect(codeDrifts).toEqual([]);
    expect(unexpectedDisagreements).toEqual([]);
    expect(disagreedCount).toBe(0);
    expect(checkedCount).toBe(known.totals.checkerOk);
    expect(agreedCount).toBe(known.totals.accepted);
    expect(gapOnlyCount).toBe(known.totals.rejected);
    // Sanity check that the CLI file-module path covered the bulk of the corpus directly.
    expect(cliCheckedCount).toBeGreaterThanOrEqual(60);
  });
});
