import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import * as Engine from "../../src/Engine.js";
import { diagnosticCatalog } from "../../src/Diagnostic.js";
import { parseManyToSExpr } from "../../src/reader/index.js";
import { unifiedFormProvider } from "../../src/type/unified-form-provider.js";
import { resetNodeIds } from "../../src/type/core-expr.js";
import { lowerProgram } from "../../src/type/lower.js";
import { checkLoweredProgram } from "../../src/type/checked-program.js";
import {
  KERNEL_BUILTINS,
  checkKernelModule,
  elaborateToKernelModule,
  isBuiltinInstance,
} from "../../src/kernel/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../../..");
const KNOWN_REJECTIONS_PATH = resolve(ROOT, "conformance/kernel-coverage/known-rejections.json");

const CORPUS_FOLDERS = [
  "conformance/fixtures",
  "conformance/operational-effects",
  "conformance/thesis-gate",
  "conformance/numeric",
  "conformance/row-operations",
  "examples/targets",
  "docs/snippets/home",
] as const;

interface FolderStats {
  readonly total: number;
  readonly checkerOk: number;
  readonly accepted: number;
  readonly rejected: number;
}

interface KnownRejection {
  readonly path: string;
  readonly codes: readonly string[];
  readonly category: string;
  readonly note: string;
}

interface KnownRejectionsFile {
  readonly description: string;
  readonly totals: {
    readonly corpusFiles: number;
    readonly checkerOk: number;
    readonly accepted: number;
    readonly rejected: number;
  };
  readonly folders: Readonly<Record<string, FolderStats>>;
  readonly rejections: readonly KnownRejection[];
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

function lowerAndCheck(source: string, effectMode = false) {
  const exprs = Effect.runSync(parseManyToSExpr(source));
  const dslProvider = unifiedFormProvider(source, exprs, undefined);
  resetNodeIds();
  const core = lowerProgram(exprs, dslProvider, effectMode ? { effectMode: true } : {});
  return Effect.runSync(checkLoweredProgram(core, exprs, dslProvider, { sourceText: source }));
}

function checkFixtureWithKernel(relPath: string, source: string) {
  const tc = Engine.typecheck({ source, sourceId: relPath });
  const checkerErrors = (tc.diagnostics ?? []).filter((d) => d.severity === "error");
  if (checkerErrors.length > 0) {
    return { checkerOk: false as const };
  }

  let checked: ReturnType<typeof lowerAndCheck>;
  try {
    checked = lowerAndCheck(source, false);
  } catch {
    checked = lowerAndCheck(source, true);
  }
  const mod = elaborateToKernelModule(
    checked.core,
    { nodeTypes: checked.nodeTypes, evidence: checked.evidence },
    { moduleName: relPath },
  );
  const result = checkKernelModule(mod);
  return {
    checkerOk: true as const,
    mod,
    result,
  };
}

describe("Trusted Core Kernel: corpus coverage and known rejections", () => {
  test("accepted fixtures use only fixed kernel builtins, and rejections match conformance/kernel-coverage/known-rejections.json bidirectionally", () => {
    const known = JSON.parse(readFileSync(KNOWN_REJECTIONS_PATH, "utf8")) as KnownRejectionsFile;
    const thesisPrelude = readFileSync(
      resolve(ROOT, "conformance/thesis-gate/prelude.lisp"),
      "utf8",
    );

    // Every recorded rejection code must be registered in the diagnostic catalog.
    for (const entry of known.rejections) {
      expect(entry.category.trim().length, `${entry.path}: category must be non-empty`).toBeGreaterThan(0);
      expect(entry.note.trim().length, `${entry.path}: note must be non-empty`).toBeGreaterThan(0);
      for (const code of entry.codes) {
        expect(
          diagnosticCatalog.get(code),
          `${entry.path}: unknown diagnostic code '${code}'`,
        ).toBeDefined();
      }
    }

    // Ensure known rejections are unique and sorted by path for clean diffs.
    const sortedKnownPaths = [...known.rejections.map((r) => r.path)].sort();
    expect(known.rejections.map((r) => r.path)).toEqual(sortedKnownPaths);
    expect(new Set(sortedKnownPaths).size).toBe(sortedKnownPaths.length);

    const knownByPath = new Map(known.rejections.map((r) => [r.path, r]));

    const actualFolders: Record<string, { total: number; checkerOk: number; accepted: number; rejected: number }> = {};
    const acceptedPaths = new Set<string>();
    const actualRejected = new Map<string, string[]>();
    let corpusFiles = 0;
    let checkerOk = 0;
    let accepted = 0;
    let rejected = 0;

    for (const folder of CORPUS_FOLDERS) {
      const stats = { total: 0, checkerOk: 0, accepted: 0, rejected: 0 };
      actualFolders[folder] = stats;
      for (const abs of walkLisp(resolve(ROOT, folder))) {
        const rel = relative(ROOT, abs).replaceAll("\\", "/");
        corpusFiles++;
        stats.total++;

        const raw = readFileSync(abs, "utf8");
        let outcome = checkFixtureWithKernel(rel, raw);
        if (
          !outcome.checkerOk &&
          rel.startsWith("conformance/thesis-gate/") &&
          !rel.endsWith("prelude.lisp")
        ) {
          const withPrelude = checkFixtureWithKernel(rel, `${thesisPrelude}\n${raw}`);
          if (withPrelude.checkerOk) outcome = withPrelude;
        }
        if (!outcome.checkerOk) continue;

        checkerOk++;
        stats.checkerOk++;

        if (outcome.result.ok) {
          accepted++;
          stats.accepted++;
          acceptedPaths.add(rel);

          // Invariant (a): no valid fixture is accepted via an external outside KERNEL_BUILTINS.
          for (const [extName, extType] of Object.entries(outcome.mod.externals ?? {})) {
            const sig = KERNEL_BUILTINS.get(extName);
            expect(
              sig,
              `Accepted fixture '${rel}' declared external '${extName}' outside KERNEL_BUILTINS`,
            ).toBeDefined();
            expect(
              isBuiltinInstance(sig!, extType),
              `Accepted fixture '${rel}' declared external '${extName}' at a non-instance type`,
            ).toBe(true);
          }
        } else {
          rejected++;
          stats.rejected++;
          const codes = [...new Set(outcome.result.diagnostics.map((d) => d.code))].sort();
          actualRejected.set(rel, codes);
        }
      }
    }

    // Bidirectional check 1: listed rejections that now PASS must be removed to record progress.
    const newlyPassing: string[] = [];
    const staleMissing: string[] = [];
    for (const entry of known.rejections) {
      if (acceptedPaths.has(entry.path)) {
        newlyPassing.push(entry.path);
      } else if (!actualRejected.has(entry.path)) {
        staleMissing.push(entry.path);
      }
    }
    expect(
      newlyPassing,
      `These fixtures are listed in conformance/kernel-coverage/known-rejections.json but NOW PASS the kernel. Remove them from known-rejections.json and update its folder counts/totals:\n${newlyPassing.map((p) => `  - ${p}`).join("\n")}`,
    ).toEqual([]);
    expect(
      staleMissing,
      `These fixtures are listed in conformance/kernel-coverage/known-rejections.json but are no longer cleanly-checking corpus files. Remove them from known-rejections.json:\n${staleMissing.map((p) => `  - ${p}`).join("\n")}`,
    ).toEqual([]);

    // Bidirectional check 2: unlisted fixtures that FAIL must fail the test.
    const unexpectedRejections: string[] = [];
    for (const [path, codes] of actualRejected) {
      if (!knownByPath.has(path)) {
        unexpectedRejections.push(`${path} [${codes.join(", ")}]`);
      }
    }
    expect(
      unexpectedRejections,
      `Cleanly-checking fixture(s) rejected by the kernel but missing from conformance/kernel-coverage/known-rejections.json:\n${unexpectedRejections.map((s) => `  - ${s}`).join("\n")}`,
    ).toEqual([]);

    // Diagnostic codes for each listed rejection must stay exact.
    const codeMismatches: string[] = [];
    for (const entry of known.rejections) {
      const actualCodes = actualRejected.get(entry.path) ?? [];
      if (JSON.stringify(actualCodes) !== JSON.stringify(entry.codes)) {
        codeMismatches.push(
          `${entry.path}: expected [${entry.codes.join(", ")}], got [${actualCodes.join(", ")}]`,
        );
      }
    }
    expect(
      codeMismatches,
      `Diagnostic code mismatch against conformance/kernel-coverage/known-rejections.json:\n${codeMismatches.map((s) => `  - ${s}`).join("\n")}`,
    ).toEqual([]);

    // Per-folder summary and overall totals must match the measured run.
    expect(actualFolders).toEqual(known.folders);
    expect({ corpusFiles, checkerOk, accepted, rejected }).toEqual(known.totals);
  });
});
