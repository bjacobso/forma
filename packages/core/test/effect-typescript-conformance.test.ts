/**
 * Effect TypeScript conformance suite: conformance/effect-typescript/cases.
 *
 * A positive case (program.lisp + expected.ts + harness.ts) must elaborate
 * with no diagnostics, generate exactly expected.ts, typecheck under the
 * repository's strict tsconfig with no `any` escapes, package as a validated
 * artifact, and pass its runtime harness. A negative case (program.lisp + expected-diagnostics.json) must be
 * rejected with exactly those located diagnostics; the file also records
 * whether TypeScript would reject the code generated with the checker
 * bypassed.
 *
 * Set FORMA_UPDATE_GOLDEN=1 to rewrite expected.ts and expected-diagnostics.json.
 */
import { beforeAll, describe, expect, test } from "vitest";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { Mechanics } from "../src/index.js";
import { generateElmProgram } from "@forma-language/prelude-elm";
import { generateClusterProgram } from "@forma-language/prelude-cluster";
import { generateEmailProgram } from "@forma-language/prelude-email";
import { generateHttpApiProgram, generateHttpApiBuilders } from "@forma-language/prelude-http-api";
import { generateEffectSystem } from "../src/EffectSystem.js";
import { registerDefaultEffectLibraries } from "./helpers/register-effect-libraries.js";

registerDefaultEffectLibraries();
import { parse } from "../src/reader/parser.js";
import { toSExprMany } from "../src/reader/to-sexpr.js";
import { packageArtifact, validateDeclarations } from "../src/Artifact.js";
import { openSession } from "../src/Session.js";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const suiteDir = resolve(packageDir, "../../conformance/effect-typescript");
const casesDir = resolve(suiteDir, "cases");
const update = process.env["FORMA_UPDATE_GOLDEN"] === "1";

interface ConformanceCase {
  readonly name: string;
  readonly dir: string;
  readonly source: string;
}

const cases: readonly ConformanceCase[] = readdirSync(casesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(resolve(casesDir, entry.name, "program.lisp")))
  .map((entry) => ({
    name: entry.name,
    dir: resolve(casesDir, entry.name),
    source: readFileSync(resolve(casesDir, entry.name, "program.lisp"), "utf8"),
  }))
  .sort((left, right) => left.name.localeCompare(right.name));

const positive = cases.filter((item) => existsSync(resolve(item.dir, "harness.ts")));
const negative = cases.filter((item) => existsSync(resolve(item.dir, "expected-diagnostics.json")));

function normalize(code: string): string {
  return `${code
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trimEnd()}\n`;
}

function sourceId(item: ConformanceCase): string {
  return `cases/${item.name}/program.lisp`;
}

const isHttpApiCase = (item: ConformanceCase): boolean => existsSync(resolve(item.dir, "http-api.json"));
const isElmCase = (item: ConformanceCase): boolean => existsSync(resolve(item.dir, "elm.json"));
const isEmailCase = (item: ConformanceCase): boolean => existsSync(resolve(item.dir, "email.json"));
const isClusterCase = (item: ConformanceCase): boolean => existsSync(resolve(item.dir, "cluster.json"));
const isSystemCase = (item: ConformanceCase): boolean => existsSync(resolve(item.dir, "effect-system.json"));
const generate = (item: ConformanceCase) => isSystemCase(item)
  ? generateEffectSystem(item.source, {sourceId:sourceId(item)})
  : isClusterCase(item)
  ? generateClusterProgram(item.source, {sourceId:sourceId(item)})
  : isElmCase(item)
  ? generateElmProgram(item.source, {sourceId:sourceId(item)})
  : isEmailCase(item)
  ? generateEmailProgram(item.source, {sourceId:sourceId(item)})
  : isHttpApiCase(item)
  ? generateHttpApiProgram(item.source, {sourceId:sourceId(item)})
  : Mechanics.generateEffectProgram(item.source, {sourceId:sourceId(item)});

interface DiagnosticRecord {
  readonly phase: string;
  readonly severity: string;
  readonly code: string;
  readonly message: string;
  readonly line?: number | undefined;
  readonly column?: number | undefined;
  readonly endLine?: number | undefined;
  readonly endColumn?: number | undefined;
}

function diagnosticRecords(source: string, item: ConformanceCase): readonly DiagnosticRecord[] {
  return (isSystemCase(item) ? generateEffectSystem(source, { sourceId: sourceId(item) })
    : isClusterCase(item) ? generateClusterProgram(source, { sourceId: sourceId(item) })
    : isElmCase(item) ? generateElmProgram(source, { sourceId: sourceId(item) })
    : isEmailCase(item) ? generateEmailProgram(source, { sourceId: sourceId(item) }) : Mechanics.elaborateEffectProgram(source, { sourceId: sourceId(item) })).diagnostics.map((diagnostic) => ({
    phase: diagnostic.phase ?? "check",
    severity: diagnostic.severity,
    code: diagnostic.code,
    message: diagnostic.message,
    ...(diagnostic.span
      ? {
          line: diagnostic.span.startLine,
          column: diagnostic.span.startColumn,
          endLine: diagnostic.span.endLine,
          endColumn: diagnostic.span.endColumn,
        }
      : {}),
  }));
}

/**
 * What TypeScript says about a rejected program when the checker is
 * bypassed: generation is forced from the projected declarations and the
 * output is typechecked with the suite tsconfig. "accepts" marks checks
 * where Forma is stricter than TypeScript.
 */
type TypeScriptVerdict = "rejects" | "accepts" | "not-generated" | "not-projected";

let verdicts: ReadonlyMap<string, TypeScriptVerdict> | undefined;

function typescriptVerdicts(): ReadonlyMap<string, TypeScriptVerdict> {
  if (verdicts) return verdicts;
  const result = new Map<string, TypeScriptVerdict>();
  const files = new Map<string, string>();
  for (const item of negative) {
    if (isElmCase(item) || isEmailCase(item) || isClusterCase(item) || isSystemCase(item)) { result.set(item.name, "not-generated"); continue; }
    let parsed: ReturnType<typeof parse>;
    try {
      parsed = parse(item.source);
    } catch {
      result.set(item.name, "not-projected");
      continue;
    }
    const projected = Mechanics.mechanicsPackageableDeclarations(toSExprMany(parsed.redTree), sourceId(item));
    if (parsed.errors.length > 0 || !projected.ok) {
      result.set(item.name, "not-projected");
      continue;
    }
    try {
      files.set(resolve(item.dir, "__unchecked__.ts"), Mechanics.generateMechanicsEffectTypeScriptModule(projected.declarations).code);
    } catch {
      result.set(item.name, "not-generated");
    }
  }
  const config = ts.readConfigFile(resolve(suiteDir, "tsconfig.json"), ts.sys.readFile);
  const options = ts.parseJsonConfigFileContent(config.config, ts.sys, suiteDir).options;
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    const code = files.get(fileName);
    return code === undefined ? getSourceFile(fileName, languageVersion, onError, shouldCreate) : ts.createSourceFile(fileName, code, languageVersion, true);
  };
  host.fileExists = (fileName) => files.has(fileName) || fileExists(fileName);
  const unchecked = ts.createProgram([...files.keys()], options, host);
  for (const [file] of files) {
    const name = file.slice(casesDir.length + 1).split("/")[0]!;
    result.set(name, ts.getPreEmitDiagnostics(unchecked, unchecked.getSourceFile(file)).length > 0 ? "rejects" : "accepts");
  }
  verdicts = result;
  return result;
}

let program: ts.Program | undefined;

/** One TypeScript program over every golden and harness, with the suite tsconfig. */
function typescriptProgram(): ts.Program {
  if (program) return program;
  const configPath = resolve(suiteDir, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, suiteDir);
  program = ts.createProgram(parsed.fileNames, parsed.options);
  return program;
}

function location(file: ts.SourceFile, node: ts.Node): string {
  const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
  return `${line + 1}:${character + 1}`;
}

/** Identifiers in type annotations, imports, and declarations name things rather than evaluate them. */
function isValuePosition(node: ts.Node): boolean {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if (ts.isTypeNode(current) || ts.isImportDeclaration(current) || ts.isHeritageClause(current)) return false;
    if (ts.isStatement(current)) break;
  }
  const parent = node.parent;
  if (parent && (ts.isPropertyAccessExpression(parent) && parent.name === node)) return false;
  if (parent && ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (parent && (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isClassDeclaration(parent)) && parent.name === node) return false;
  return true;
}

/** Explicit escapes (`any`, casts, non-null assertions, ts-comments) and inferred `any`. */
function anyEscapes(file: ts.SourceFile, checker: ts.TypeChecker): readonly string[] {
  const problems: string[] = [];
  if (/@ts-(ignore|expect-error|nocheck)/.test(file.text)) problems.push("contains a @ts- directive");
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) problems.push(`${location(file, node)} explicit any`);
    if (node.kind === ts.SyntaxKind.UnknownKeyword) problems.push(`${location(file, node)} explicit unknown`);
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      const isConst = ts.isAsExpression(node) && node.type.getText(file) === "const";
      if (!isConst) problems.push(`${location(file, node)} type assertion ${node.getText(file)}`);
    }
    if (ts.isNonNullExpression(node)) problems.push(`${location(file, node)} non-null assertion`);
    if ((ts.isIdentifier(node) || ts.isCallExpression(node) || ts.isPropertyAccessExpression(node)) && isValuePosition(node)) {
      const type = checker.getTypeAtLocation(node);
      if (type.flags & ts.TypeFlags.Any) problems.push(`${location(file, node)} ${node.getText(file)} has type any`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return problems;
}

describe("Effect TypeScript conformance", () => {
  beforeAll(() => {
    if (!update) return;
    for (const item of positive) {
      const result = generate(item);
      if (result.code) writeFileSync(resolve(item.dir, "expected.ts"), normalize(result.code));
      if (isHttpApiCase(item)) writeFileSync(resolve(item.dir, "builders.ts"), generateHttpApiBuilders().code);
    }
  });

  test("has cases", () => {
    expect(positive.length).toBeGreaterThan(0);
    expect(negative.length).toBeGreaterThan(0);
    for (const item of cases) {
      expect(positive.includes(item) || negative.includes(item), `${item.name} needs harness.ts or expected-diagnostics.json`).toBe(true);
    }
  });

  describe.each(positive)("$name", (item) => {
    const goldenPath = resolve(item.dir, "expected.ts");

    test("elaborates with no diagnostics and matches expected.ts", () => {
      const result = generate(item);
      expect(result.diagnostics).toEqual([]);
      expect(result.code).toBeDefined();
      expect(normalize(result.code ?? "")).toBe(normalize(readFileSync(goldenPath, "utf8")));
      if (isHttpApiCase(item)) expect(generateHttpApiBuilders().code).toBe(readFileSync(resolve(item.dir,"builders.ts"),"utf8"));
    });

    test("typechecks under the strict tsconfig without any escapes", () => {
      const tsProgram = typescriptProgram();
      const files = [goldenPath, resolve(item.dir, "harness.ts"), ...(isHttpApiCase(item)?[resolve(item.dir,"builders.ts")]:[])];
      const diagnostics = files.flatMap((file) => {
        const sourceFile = tsProgram.getSourceFile(file);
        if (!sourceFile) return [`${file} is not part of the suite tsconfig`];
        return ts
          .getPreEmitDiagnostics(tsProgram, sourceFile)
          .map((diagnostic) => {
            const position = diagnostic.start === undefined ? "" : (() => {
              const { line, character } = sourceFile.getLineAndCharacterOfPosition(diagnostic.start);
              return `${line + 1}:${character + 1} `;
            })();
            return `${file.slice(casesDir.length + 1)} ${position}${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`;
          });
      });
      expect(diagnostics).toEqual([]);
      const golden = tsProgram.getSourceFile(goldenPath)!;
      expect(anyEscapes(golden, tsProgram.getTypeChecker())).toEqual([]);
      if (isHttpApiCase(item)) expect(anyEscapes(tsProgram.getSourceFile(resolve(item.dir,"builders.ts"))!,tsProgram.getTypeChecker())).toEqual([]);
    }, 60_000);

    test("packages as a validated artifact", () => {
      const result = generate(item);
      const session = openSession({ id: `conformance-${item.name}` });
      session.rememberSource({ id: sourceId(item), text: item.source });
      const validated = validateDeclarations(session, result.declarations);
      expect(validated.ok, JSON.stringify(validated)).toBe(true);
      if (!validated.ok) return;
      const artifact = packageArtifact({ engineName: "conformance", engineVersion: "0", session, declarations: validated.declarations });
      expect(artifact.ok ? [] : artifact.diagnostics).toEqual([]);
    });

    test("runs the harness", async () => {
      const harness = (await import(pathToFileURL(resolve(item.dir, "harness.ts")).href)) as {
        readonly default: () => Promise<void>;
      };
      await harness.default();
    }, 30_000);
  });

  describe.each(negative)("$name", (item) => {
    const expectedPath = resolve(item.dir, "expected-diagnostics.json");

    test("is rejected with located diagnostics", () => {
      const actual = {
        typescript: typescriptVerdicts().get(item.name),
        diagnostics: diagnosticRecords(item.source, item),
      };
      if (update) writeFileSync(expectedPath, `${JSON.stringify(actual, null, 2)}\n`);
      const expected = JSON.parse(readFileSync(expectedPath, "utf8")) as typeof actual;
      expect(actual.diagnostics.some((diagnostic) => diagnostic.severity === "error")).toBe(true);
      expect(actual.diagnostics.every((diagnostic) => diagnostic.line !== undefined)).toBe(true);
      expect(actual).toEqual(expected);
      expect(generate(item).code).toBeUndefined();
    }, 60_000);
  });
});
