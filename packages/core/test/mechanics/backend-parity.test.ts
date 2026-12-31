/**
 * Cross-backend parity conformance suite: conformance/backend-parity/.
 *
 * Every `.lisp` case in `conformance/backend-parity/cases/` must elaborate
 * cleanly, generate strict TypeScript, and produce the same canonical runtime
 * observation across:
 *   1. The in-process Effect interpreter (`runElaboratedEffectProgram`), and
 *   2. Generated Effect TypeScript (`generateCheckedEffectTypeScriptModule`),
 *      transpiled and run via `Effect.runPromiseExit`.
 *
 * Known disagreements are declared in `conformance/backend-parity/divergences.json`.
 * The suite fails in both directions:
 *   - an undeclared disagreement fails, and
 *   - a declared divergence that now agrees fails with a message to remove it.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Effect, Exit } from "effect";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import {
  elaborateEffectProgram,
  generateCheckedEffectTypeScriptModule,
  runElaboratedEffectProgram,
} from "../../src/Mechanics.js";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const repoRoot = resolve(packageDir, "../..");
const suiteDir = resolve(repoRoot, "conformance/backend-parity");
const casesDir = resolve(suiteDir, "cases");
const effectTsSuiteDir = resolve(repoRoot, "conformance/effect-typescript");
const divergencesPath = resolve(suiteDir, "divergences.json");
const requireFromHere = createRequire(import.meta.url);

type CrashKind = "stack-overflow" | "int-range" | "div-zero" | "other";

export type Observation =
  | { readonly exit: "success"; readonly value: unknown }
  | { readonly exit: "failure"; readonly error: unknown }
  | { readonly exit: "crash"; readonly kind: CrashKind; readonly reason: string };

interface DeclaredOutcome {
  readonly exit: "success" | "failure" | "crash";
  readonly value?: unknown;
  readonly errorTag?: string;
  readonly kind?: CrashKind;
}

export interface DeclaredDivergence {
  readonly case: string;
  readonly category: string;
  readonly status: "undecided semantics" | "known bug, not fixed here";
  readonly location?: string;
  readonly reason: string;
  readonly interpreter: DeclaredOutcome;
  readonly effectTypeScript: DeclaredOutcome;
}

interface ParityCase {
  readonly name: string;
  readonly relPath: string;
  readonly source: string;
}

function canonicalJson(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalJson);
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, canonicalJson(record[key])]),
  );
}

function toJsonValue(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key, item) =>
      typeof item === "bigint" ? item.toString() : item === undefined ? null : item,
    ) ?? "null",
  );
}

function classifyCrash(reason: string): CrashKind {
  if (/stack|recursion/iu.test(reason)) return "stack-overflow";
  if (/safe integer range/u.test(reason)) return "int-range";
  if (/divi(de|sion) by zero|nonzero divisor/iu.test(reason)) return "div-zero";
  return "other";
}

function normalizeExit(raw: {
  readonly exit: string;
  readonly value?: unknown;
  readonly errors?: readonly unknown[];
  readonly defects?: readonly string[];
}): Observation {
  if (raw.exit === "success") {
    return { exit: "success", value: canonicalJson(raw.value ?? null) };
  }
  if (raw.exit === "failure" && raw.errors && raw.errors.length > 0) {
    return { exit: "failure", error: canonicalJson(raw.errors[0]) };
  }
  const reason = String(raw.defects?.[0] ?? raw.exit)
    .split("\n")[0]!
    .slice(0, 160);
  return { exit: "crash", kind: classifyCrash(reason), reason };
}

export function sameObservation(left: Observation, right: Observation): boolean {
  if (left.exit !== right.exit) return false;
  if (left.exit === "crash" && right.exit === "crash") {
    return left.kind === right.kind && left.kind !== "other";
  }
  return isDeepStrictEqual(left, right);
}

function matchesDeclaredOutcome(actual: Observation, declared: DeclaredOutcome): boolean {
  if (actual.exit !== declared.exit) return false;
  if (actual.exit === "success" && "value" in declared) {
    return isDeepStrictEqual(actual.value, canonicalJson(declared.value));
  }
  if (actual.exit === "failure" && declared.errorTag !== undefined) {
    const tag =
      actual.error !== null && typeof actual.error === "object" && "_tag" in actual.error
        ? (actual.error as { readonly _tag?: unknown })._tag
        : undefined;
    return tag === declared.errorTag;
  }
  if (actual.exit === "crash" && declared.kind !== undefined) {
    return actual.kind === declared.kind;
  }
  return true;
}

export function assertParity(
  casePath: string,
  interpreterObs: Observation,
  effectTsObs: Observation,
  declared: DeclaredDivergence | undefined,
): void {
  const agrees = sameObservation(interpreterObs, effectTsObs);
  if (declared) {
    if (agrees) {
      throw new Error(
        `Stale divergence declaration for ${casePath} (${declared.category}): interpreter and Effect TypeScript now agree (${JSON.stringify(interpreterObs)}). Remove this entry from conformance/backend-parity/divergences.json.`,
      );
    }
    if (!matchesDeclaredOutcome(interpreterObs, declared.interpreter)) {
      throw new Error(
        `Declared interpreter outcome mismatch for ${casePath}: expected ${JSON.stringify(declared.interpreter)}, observed ${JSON.stringify(interpreterObs)}. Update conformance/backend-parity/divergences.json.`,
      );
    }
    if (!matchesDeclaredOutcome(effectTsObs, declared.effectTypeScript)) {
      throw new Error(
        `Declared Effect TypeScript outcome mismatch for ${casePath}: expected ${JSON.stringify(declared.effectTypeScript)}, observed ${JSON.stringify(effectTsObs)}. Update conformance/backend-parity/divergences.json.`,
      );
    }
    return;
  }
  if (!agrees) {
    throw new Error(
      `Undeclared backend divergence in ${casePath}:\n  interpreter:      ${JSON.stringify(interpreterObs)}\n  effectTypeScript: ${JSON.stringify(effectTsObs)}`,
    );
  }
}

async function runGeneratedEffectTs(code: string, entry = "main"): Promise<Observation> {
  try {
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function("require", "exports", js)(requireFromHere, exports);
    const program = exports[entry] as Effect.Effect<unknown, unknown, never>;
    const exit = await Effect.runPromiseExit(program);
    if (Exit.isSuccess(exit)) {
      return normalizeExit({ exit: "success", value: toJsonValue(exit.value) });
    }
    const errors = exit.cause.reasons
      .filter((reason) => reason._tag === "Fail")
      .map((reason) => toJsonValue(reason.error));
    const defects = exit.cause.reasons
      .filter((reason) => reason._tag === "Die")
      .map((reason) => String(reason.defect));
    return normalizeExit({ exit: "failure", errors, defects });
  } catch (error) {
    return normalizeExit({ exit: "crash", defects: [String(error)] });
  }
}

const cases: readonly ParityCase[] = readdirSync(casesDir)
  .filter((file) => file.endsWith(".lisp"))
  .sort()
  .map((file) => ({
    name: file.replace(/\.lisp$/u, ""),
    relPath: `cases/${file}`,
    source: readFileSync(resolve(casesDir, file), "utf8"),
  }));

const declaredList: readonly DeclaredDivergence[] = (
  JSON.parse(readFileSync(divergencesPath, "utf8")) as { readonly divergences: readonly DeclaredDivergence[] }
).divergences;

const declaredByPath = new Map<string, DeclaredDivergence>();
for (const entry of declaredList) {
  declaredByPath.set(entry.case, entry);
}

describe("backend parity conformance suite", () => {
  test("cases and divergences.json are well-formed", () => {
    expect(cases.length).toBeGreaterThan(0);
    for (const item of cases) {
      expect(item.source.startsWith("; "), `${item.relPath} must start with a '; ' trap comment`).toBe(true);
    }
    const seen = new Set<string>();
    for (const entry of declaredList) {
      expect(seen.has(entry.case), `duplicate divergence entry: ${entry.case}`).toBe(false);
      seen.add(entry.case);
      expect(existsSync(resolve(suiteDir, entry.case)), `missing case file: ${entry.case}`).toBe(true);
      expect(entry.category.length).toBeGreaterThan(0);
      expect(entry.reason.length).toBeGreaterThan(0);
      expect(["undecided semantics", "known bug, not fixed here"]).toContain(entry.status);
      if (entry.status === "known bug, not fixed here") {
        expect(entry.location && entry.location.length > 0, `${entry.case} requires a source location`).toBe(true);
      }
    }
  });

  test("fixed codegen shapes typecheck cleanly under strict tsconfig", () => {
    const strictCases = [
      "bool-05-nullary-and",
      "bool-06-nullary-or",
      "builtin-01-reduce-operator-as-value",
      "builtin-02-map-builtin-as-value",
      "builtin-03-reduce-operator-overflow",
      "builtin-04-spelling-aliases",
      "decode-01-refinement-failure",
      "decode-02-valid-and-caught",
      "decode-03-complex-schemas",
      "decode-04-missing-field-failure",
      "decode-05-primitives-and-literals",
      "decode-06-option-and-finite-map",
      "decode-07-intersect-class-and-generic",
      "div-04-quot-by-zero",
      "div-11-quot-by-zero-first-class",
      "div-12-quot-boundary-and-negatives",
      "float-05-nan-equality",
      "float-09-signed-zero-equality",
      "float-10-nested-nan-equality",
      "int-08-lifted-overflow",
      "int-09-lifted-sum-overflow",
      "opt-04-equality",
      "rec-03-equality",
      "rec-06-includes-composite",
      "rec-07-count-record-and-map",
      "rec-08-empty-record-and-map",
      "str-10-str-unit",
      "str-12-str-unit-var",
    ];
    const files = new Map<string, string>();
    for (const name of strictCases) {
      const item = cases.find((c) => c.name === name);
      expect(item, `missing parity case ${name}`).toBeDefined();
      const elaborated = elaborateEffectProgram(item!.source, { sourceId: item!.relPath });
      expect(elaborated.diagnostics, item!.relPath).toEqual([]);
      expect(elaborated.ok && elaborated.program !== undefined, item!.relPath).toBe(true);
      const generated = generateCheckedEffectTypeScriptModule(elaborated.program!).code;
      files.set(resolve(effectTsSuiteDir, `__parity_${item!.name}__.ts`), generated);
    }
    const config = ts.readConfigFile(resolve(effectTsSuiteDir, "tsconfig.json"), ts.sys.readFile);
    if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
    const options = ts.parseJsonConfigFileContent(config.config, ts.sys, effectTsSuiteDir).options;
    const host = ts.createCompilerHost(options);
    const origGetSourceFile = host.getSourceFile.bind(host);
    const origFileExists = host.fileExists.bind(host);
    host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
      const code = files.get(fileName);
      return code === undefined
        ? origGetSourceFile(fileName, languageVersion, onError, shouldCreate)
        : ts.createSourceFile(fileName, code, languageVersion, true);
    };
    host.fileExists = (fileName) => files.has(fileName) || origFileExists(fileName);
    const program = ts.createProgram([...files.keys()], { ...options, noEmit: true }, host);
    const errors: string[] = [];
    for (const fileName of files.keys()) {
      const sf = program.getSourceFile(fileName)!;
      for (const diag of ts.getPreEmitDiagnostics(program, sf)) {
        errors.push(`${fileName}: ${ts.flattenDiagnosticMessageText(diag.messageText, "\n")}`);
      }
    }
    expect(errors).toEqual([]);
  }, 60_000);

  test.each(cases)("$name", async (item) => {
    const elaborated = elaborateEffectProgram(item.source, { sourceId: item.relPath });
    expect(elaborated.diagnostics, item.relPath).toEqual([]);
    expect(elaborated.ok && elaborated.program !== undefined, item.relPath).toBe(true);

    const interpRaw = await runElaboratedEffectProgram(elaborated, {
      entry: "main",
      stepLimit: 50_000_000,
      timeoutMs: 30_000,
    });
    const interpObs = normalizeExit(interpRaw);

    const generated = generateCheckedEffectTypeScriptModule(elaborated.program!).code;
    const tsObs = await runGeneratedEffectTs(generated, "main");

    assertParity(item.relPath, interpObs, tsObs, declaredByPath.get(item.relPath));
  }, 30_000);

  test("overflow and zero-division traps fail with the expected defect kind on both backends", async () => {
    const expectedTraps: readonly (readonly [string, CrashKind, RegExp?])[] = [
      ["builtin-03-reduce-operator-overflow", "int-range"],
      ["div-04-quot-by-zero", "div-zero", /quot requires a nonzero divisor/],
      ["div-05-mod-by-zero", "div-zero", /mod requires a nonzero divisor/],
      ["div-11-quot-by-zero-first-class", "div-zero", /quot requires a nonzero divisor/],
      ["float-07-floor-huge", "int-range"],
      ["int-02-overflow-add", "int-range"],
      ["int-03-overflow-equality", "int-range"],
      ["int-04-overflow-mul", "int-range"],
      ["int-05-underflow-sub", "int-range"],
      ["int-07-overflow-then-back", "int-range"],
      ["int-08-lifted-overflow", "int-range"],
      ["int-09-lifted-sum-overflow", "int-range"],
    ];
    for (const [name, kind, messagePattern] of expectedTraps) {
      const item = cases.find((c) => c.name === name)!;
      const elaborated = elaborateEffectProgram(item.source, { sourceId: item.relPath });
      const interpObs = normalizeExit(
        await runElaboratedEffectProgram(elaborated, { entry: "main", stepLimit: 50_000_000, timeoutMs: 30_000 }),
      );
      const tsObs = await runGeneratedEffectTs(
        generateCheckedEffectTypeScriptModule(elaborated.program!).code,
        "main",
      );
      expect(interpObs, `${name} interpreter`).toMatchObject({ exit: "crash", kind });
      expect(tsObs, `${name} effectTypeScript`).toMatchObject({ exit: "crash", kind });
      if (messagePattern && interpObs.exit === "crash" && tsObs.exit === "crash") {
        expect(interpObs.reason, `${name} interpreter reason`).toMatch(messagePattern);
        expect(tsObs.reason, `${name} effectTypeScript reason`).toMatch(messagePattern);
      }
    }
  }, 30_000);

  describe("parity guard fails in both directions", () => {
    test("fails on an undeclared disagreement", () => {
      expect(() =>
        assertParity(
          "cases/synthetic.lisp",
          { exit: "success", value: 1 },
          { exit: "success", value: 2 },
          undefined,
        ),
      ).toThrow(/Undeclared backend divergence/);
    });

    test("fails on a stale declared divergence that now agrees and instructs removal", () => {
      const stale: DeclaredDivergence = {
        case: "cases/synthetic.lisp",
        category: "int.overflow",
        status: "known bug, not fixed here",
        location: "packages/core/src/mechanics/effect-runner.ts:1",
        reason: "example stale entry",
        interpreter: { exit: "success", value: 1 },
        effectTypeScript: { exit: "crash", kind: "int-range" },
      };
      expect(() =>
        assertParity(
          stale.case,
          { exit: "crash", kind: "int-range", reason: "Int outside the safe integer range" },
          { exit: "crash", kind: "int-range", reason: "RangeError: Int outside the safe integer range" },
          stale,
        ),
      ).toThrow(/Remove this entry from conformance\/backend-parity\/divergences\.json/);
    });
  });
});
