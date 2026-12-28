import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import {
  builtinScheme,
  fnType,
  inferSource,
  mono,
  tBool,
  tInt,
  tStr,
  type BuiltinSchemeProvider,
  type Type,
} from "../src/type/index.js";
import {
  checkModuleGraph,
  ModuleError,
  resolveModuleGraph,
  sourceModuleResolver,
} from "../src/Modules.js";

type Behavior = "accept" | "reject";
type SoundExpect = Behavior | "undecided";
type Classification = "sound" | "known-leak" | "known-over-strict" | "unclear";

interface HostBuiltinSpec {
  readonly name: string;
  readonly params: readonly string[];
  readonly result: string;
}

interface FlowSoundnessCase {
  readonly id: string;
  readonly suite: "baseline" | "adversarial" | "safe-twin";
  readonly pass: "info-flow" | "linearity";
  readonly path: string;
  readonly soundExpect: SoundExpect;
  readonly currentBehavior: Behavior;
  readonly expectedDiagnosticCodes: readonly string[];
  readonly classification: Classification;
  readonly gapCategory: string | null;
  readonly sourceLocation: string | null;
  readonly designQuestion: string | null;
  readonly hostBuiltins?: readonly HostBuiltinSpec[] | undefined;
}

interface CliReachabilityCase {
  readonly path: string;
  readonly feature: "info-flow" | "linearity";
  readonly status: "known-gap" | "fixed";
  readonly currentErrorCode: string;
  readonly expectedMessageSubstring: string;
  readonly expectedDiagnosticCodesWhenFixed: readonly string[];
}

interface ExpectationsManifest {
  readonly version: number;
  readonly checkPath: string;
  readonly cliReachabilityGap: {
    readonly entryPoint: string;
    readonly sourceLocation: string;
    readonly note: string;
    readonly cases: readonly CliReachabilityCase[];
  };
  readonly cases: readonly FlowSoundnessCase[];
}

const SUITE_ROOT = new URL("../../../conformance/flow-soundness/", import.meta.url);
const MANIFEST: ExpectationsManifest = JSON.parse(
  readFileSync(new URL("expectations.json", SUITE_ROOT), "utf8"),
);

function primitiveType(name: string): Type {
  switch (name) {
    case "String":
      return tStr;
    case "Bool":
      return tBool;
    case "Int":
      return tInt;
    default:
      throw new Error(`Unsupported hostBuiltin primitive type in expectations.json: ${name}`);
  }
}

function makeBuiltinScheme(
  specs: readonly HostBuiltinSpec[] | undefined,
): BuiltinSchemeProvider | undefined {
  if (!specs || specs.length === 0) return undefined;
  const map = new Map(
    specs.map((spec) => [
      spec.name,
      mono(fnType(spec.params.map(primitiveType), primitiveType(spec.result))),
    ]),
  );
  return (name) => map.get(name) ?? builtinScheme(name);
}

function readFixture(relPath: string): string {
  return readFileSync(new URL(relPath, SUITE_ROOT), "utf8");
}

function listFixtureFiles(): string[] {
  const dirs = ["baseline", "flow", "linearity"];
  const files: string[] = [];
  for (const dir of dirs) {
    const entries = readdirSync(new URL(`${dir}/`, SUITE_ROOT))
      .filter((name) => name.endsWith(".lisp"))
      .sort();
    for (const name of entries) {
      files.push(`${dir}/${name}`);
    }
  }
  return files;
}

describe("conformance/flow-soundness manifest integrity", () => {
  test("every fixture file is recorded in expectations.json with valid metadata", () => {
    const diskFiles = listFixtureFiles();
    const manifestPaths = MANIFEST.cases.map((c) => c.path).sort();
    expect(manifestPaths).toEqual(diskFiles);

    for (const entry of MANIFEST.cases) {
      const source = readFixture(entry.path);
      const firstLine = source.split("\n")[0] ?? "";
      expect(firstLine.startsWith(";"), `${entry.path} must start with a comment line`).toBe(true);

      switch (entry.classification) {
        case "sound":
          expect(entry.soundExpect === "accept" || entry.soundExpect === "reject").toBe(true);
          expect(entry.currentBehavior).toBe(entry.soundExpect);
          expect(entry.gapCategory).toBeNull();
          expect(entry.sourceLocation).toBeNull();
          break;
        case "known-leak":
          expect(entry.soundExpect).toBe("reject");
          expect(entry.currentBehavior).toBe("accept");
          expect(entry.gapCategory).not.toBeNull();
          expect(entry.sourceLocation).not.toBeNull();
          break;
        case "known-over-strict":
          expect(entry.soundExpect).toBe("accept");
          expect(entry.currentBehavior).toBe("reject");
          expect(entry.gapCategory).not.toBeNull();
          expect(entry.sourceLocation).not.toBeNull();
          expect(entry.expectedDiagnosticCodes.length).toBeGreaterThan(0);
          break;
        case "unclear":
          expect(entry.soundExpect).toBe("undecided");
          expect(entry.gapCategory).not.toBeNull();
          expect(entry.designQuestion).not.toBeNull();
          break;
      }
    }
  });
});

describe("conformance/flow-soundness (library inferSource path)", () => {
  for (const entry of MANIFEST.cases) {
    test(`[${entry.classification}] ${entry.path}`, () => {
      const source = readFixture(entry.path);
      const extraBuiltins = makeBuiltinScheme(entry.hostBuiltins);

      let diagnostics: readonly { code?: string; severity?: string; message: string }[];
      try {
        const result = Effect.runSync(
          inferSource(source, {
            sourceId: entry.path,
            ...(extraBuiltins ? { builtinScheme: extraBuiltins } : {}),
          }),
        );
        diagnostics = result.diagnostics;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        expect.fail(
          `${entry.path} threw unexpectedly during inferSource instead of returning diagnostics: ${msg}`,
        );
        return;
      }

      const errorDiags = diagnostics.filter((d) => d.severity !== "warning");
      const observedBehavior: Behavior = errorDiags.length === 0 ? "accept" : "reject";
      const observedCodes = errorDiags.map((d) => d.code ?? "<no-code>");

      if (entry.classification === "known-leak") {
        if (observedBehavior === "reject") {
          expect.fail(
            `Known leak ${entry.path} (gap: ${entry.gapCategory}) is now REJECTED with [${observedCodes.join(", ")}]. ` +
              `Verify it is rejected for the right flow/linearity reason, then reclassify it as "sound" in ` +
              `conformance/flow-soundness/expectations.json (updating currentBehavior, expectedDiagnosticCodes, ` +
              `gapCategory, and sourceLocation) and update the counts in conformance/flow-soundness/README.md.`,
          );
        }
        expect(observedBehavior).toBe(entry.currentBehavior);
        return;
      }

      if (entry.classification === "known-over-strict") {
        if (observedBehavior === "accept") {
          expect.fail(
            `Known over-strict case ${entry.path} (gap: ${entry.gapCategory}) is now ACCEPTED. ` +
              `Reclassify it as "sound" in conformance/flow-soundness/expectations.json (setting ` +
              `currentBehavior: "accept", expectedDiagnosticCodes: [], gapCategory: null, sourceLocation: null) ` +
              `and update the counts in conformance/flow-soundness/README.md.`,
          );
        }
        expect(observedBehavior).toBe(entry.currentBehavior);
        for (const expectedCode of entry.expectedDiagnosticCodes) {
          expect(
            observedCodes,
            `${entry.path} changed diagnostic codes from [${entry.expectedDiagnosticCodes.join(", ")}] to [${observedCodes.join(", ")}]`,
          ).toContain(expectedCode);
        }
        return;
      }

      if (entry.classification === "unclear") {
        if (observedBehavior !== entry.currentBehavior) {
          expect.fail(
            `Unclear case ${entry.path} changed behavior from ${entry.currentBehavior} to ${observedBehavior} ` +
              `(diagnostics: [${observedCodes.join(", ")}]). Decide its expected semantics and reclassify it ` +
              `in conformance/flow-soundness/expectations.json and conformance/flow-soundness/README.md.`,
          );
        }
        return;
      }

      // classification === "sound": ordinary regression check.
      if (entry.currentBehavior === "accept") {
        expect(
          errorDiags,
          `Sound baseline/case ${entry.path} regressed from accept to reject: ${errorDiags.map((d) => `${d.code}: ${d.message}`).join("; ")}`,
        ).toEqual([]);
      } else {
        expect(
          observedBehavior,
          `Sound case ${entry.path} regressed from reject to accept (expected [${entry.expectedDiagnosticCodes.join(", ")}])`,
        ).toBe("reject");
        for (const expectedCode of entry.expectedDiagnosticCodes) {
          expect(
            observedCodes,
            `Sound case ${entry.path} was rejected, but without expected diagnostic code ${expectedCode}; got [${observedCodes.join(", ")}]`,
          ).toContain(expectedCode);
        }
      }
    });
  }
});

describe("conformance/flow-soundness CLI / module-resolver reachability gap", () => {
  for (const entry of MANIFEST.cliReachabilityGap.cases) {
    test(`[${entry.status}] module resolver path for documented ${entry.feature} syntax (${entry.path})`, () => {
      const source = readFixture(entry.path);
      let caught: unknown;
      let checkedCodes: string[] = [];
      try {
        const graph = resolveModuleGraph({ id: entry.path, source }, sourceModuleResolver([]));
        const checked = checkModuleGraph(graph);
        checkedCodes = checked.diagnostics
          .filter((d) => d.severity !== "warning")
          .map((d) => d.code ?? "<no-code>");
      } catch (error) {
        caught = error;
      }

      if (entry.status === "known-gap") {
        if (caught === undefined) {
          expect.fail(
            `CLI/module reachability gap for ${entry.feature} (${entry.path}) no longer throws ${entry.currentErrorCode} ` +
              `(checkModuleGraph diagnostics: [${checkedCodes.join(", ")}]). ` +
              `Set status: "fixed" for this entry in conformance/flow-soundness/expectations.json and ` +
              `update conformance/flow-soundness/README.md.`,
          );
        }
        expect(caught).toBeInstanceOf(ModuleError);
        const diag = (caught as ModuleError).diagnostic;
        expect(
          diag.code,
          `Expected ${entry.currentErrorCode} for ${entry.path} on module resolver path, got ${diag.code}: ${diag.message}`,
        ).toBe(entry.currentErrorCode);
        expect(diag.message).toContain(entry.expectedMessageSubstring);
        return;
      }

      expect(
        caught,
        `CLI/module reachability regressed for ${entry.feature} (${entry.path}): threw ${caught}`,
      ).toBeUndefined();
      for (const expectedCode of entry.expectedDiagnosticCodesWhenFixed) {
        expect(checkedCodes).toContain(expectedCode);
      }
    });
  }
});
