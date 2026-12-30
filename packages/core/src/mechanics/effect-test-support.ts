/**
 * Test-only Effect elaboration and module-graph test checking (RFC 0015).
 *
 * Kept strictly outside the default host bundle: only imported by
 * `elaborate.ts`, `effect-runner.ts`, `Mechanics.ts`, and `cli/test.ts`.
 */
import type { PackageableDeclaration } from "../artifact/artifact.js";
import { authorNames, type Diagnostic } from "../diagnostic/diagnostic.js";
import { diagnosticLocator } from "../diagnostic/locations.js";
import { parse } from "../reader/parser.js";
import { toSExprMany } from "../reader/to-sexpr.js";
import type { SExpr } from "../reader/types.js";
type SourceLoc = SExpr["loc"];
import { head, list, name, normalizeEffectProgram, sym, vector } from "../surface/effect.js";
import { hasEffectDeclarations } from "./analysis.js";
import { mechanicsPackageableDeclarations } from "./artifact.js";
import { projectCheckedMechanics } from "./checked.js";
import { toCheckedEffectProgram } from "./checked-contract.js";
import { checkEffectForms } from "../type/effect-check.js";
import { expandEffectLibrary } from "./effect-library.js";
import { BUILTIN_EFFECT_ERRORS } from "../type/infer-effect.js";
import {
  ModuleError,
  resolveModuleGraph,
  sourceModuleResolver,
} from "../modules/graph.js";
import type { PackageTable } from "../modules/packages.js";
import { checkModuleGraph } from "../modules/check.js";
import { inferredModuleSignatures } from "../modules/signatures.js";
import type {
  EffectProgramDiagnostic,
  EffectProgramElaboration,
} from "./elaborate.js";
import { isRecord } from "./types.js";

export interface EffectTestEntry {
  readonly name: string;
  readonly entryName: string;
  readonly span: { readonly sourceId: string; readonly startOffset: number; readonly endOffset: number };
}

export const SYNTHETIC_TEST_HELPERS = new Set([
  "__test_is",
  "__test_eq",
  "__test_neq",
  "__test_subset",
  "__test_expected_fail",
]);

const SYNTHETIC_LOC: SourceLoc = { start: 0, end: 0, line: 1, col: 1 };

function sSym(n: string, loc: SourceLoc = SYNTHETIC_LOC): SExpr {
  return { _tag: "Sym", name: n, loc };
}
function sList(items: readonly SExpr[], loc: SourceLoc = SYNTHETIC_LOC): SExpr {
  return { _tag: "List", items, loc };
}
function sVec(items: readonly SExpr[], loc: SourceLoc = SYNTHETIC_LOC): SExpr {
  return { _tag: "Vector", items, loc };
}
function sStr(value: string, loc: SourceLoc = SYNTHETIC_LOC): SExpr {
  return { _tag: "Str", value, loc };
}

export function isSyntheticEffectTestDeclaration(decl: PackageableDeclaration): boolean {
  if (!isRecord(decl.payload)) return false;
  const n = typeof decl.payload["name"] === "string" ? decl.payload["name"] : "";
  return (
    n === "TestAssertion" ||
    SYNTHETIC_TEST_HELPERS.has(n) ||
    n.startsWith("__forma_test_")
  );
}

/** True when `exprs` contain any top-level `(test ...)` declaration. */
export function hasTopLevelEffectTests(exprs: readonly SExpr[]): boolean {
  return exprs.some((e) => head(e) === "test");
}

function collectDeclaredErrors(exprs: readonly SExpr[]): readonly string[] {
  const errors = new Set<string>([...BUILTIN_EFFECT_ERRORS, "TestAssertion"]);
  for (const e of exprs) {
    if (e._tag !== "List") continue;
    const h = head(e);
    if ((h === "error" || h === "__error") && e.items[1]?._tag === "Sym") {
      errors.add(e.items[1].name);
    }
  }
  return [...errors];
}

function syntheticTestPrelude(hasTestAssertion: boolean): readonly SExpr[] {
  const forms: SExpr[] = [];
  if (!hasTestAssertion) {
    forms.push(
      sList([
        sSym("error"),
        sSym("TestAssertion"),
        { _tag: "Map", pairs: [[sSym(":message"), sSym("String")]], loc: SYNTHETIC_LOC },
      ]),
    );
  }
  // (: __test_is (-> Bool (Effect Unit [TestAssertion] [])))
  // (define __test_is [cond] (if cond (succeed nil) (fail (TestAssertion {:message "expected true, actual false"}))))
  const effUnitAssert = sList([sSym("Effect"), sSym("Unit"), sVec([sSym("TestAssertion")]), sVec([])]);
  const effPolyAssert = sList([sSym("Effect"), sSym("r"), sVec([sSym("TestAssertion")]), sVec([])]);

  forms.push(
    sList([sSym(":"), sSym("__test_is"), sList([sSym("->"), sSym("Bool"), effUnitAssert])]),
    sList([sSym("define"), sSym("__test_is"), sVec([sSym("cond")]), sList([sSym("succeed"), sSym("nil")])]),
    sList([sSym(":"), sSym("__test_eq"), sList([sSym("->"), sSym("a"), sSym("a"), effUnitAssert])]),
    sList([sSym("define"), sSym("__test_eq"), sVec([sSym("a"), sSym("b")]), sList([sSym("succeed"), sSym("nil")])]),
    sList([sSym(":"), sSym("__test_neq"), sList([sSym("->"), sSym("a"), sSym("a"), effUnitAssert])]),
    sList([sSym("define"), sSym("__test_neq"), sVec([sSym("a"), sSym("b")]), sList([sSym("succeed"), sSym("nil")])]),
    sList([sSym(":"), sSym("__test_subset"), sList([sSym("->"), sSym("a"), sSym("b"), effUnitAssert])]),
    sList([sSym("define"), sSym("__test_subset"), sVec([sSym("a"), sSym("b")]), sList([sSym("succeed"), sSym("nil")])]),
    sList([sSym(":"), sSym("__test_expected_fail"), sList([sSym("->"), sSym("String"), sSym("a"), effPolyAssert])]),
    sList([
      sSym("define"),
      sSym("__test_expected_fail"),
      sVec([sSym("tag"), sSym("val")]),
      sList([
        sSym("fail"),
        sList([
          sSym("TestAssertion"),
          { _tag: "Map", pairs: [[sSym(":message"), sSym("tag")]], loc: SYNTHETIC_LOC },
        ]),
      ]),
    ]),
  );
  return forms;
}

function rewriteAssertionExpr(e: SExpr, counter: { n: number }): SExpr {
  if (e._tag === "Vector") return vector(e, e.items.map((x) => rewriteAssertionExpr(x, counter)));
  if (e._tag === "Map") return { ...e, pairs: e.pairs.map(([k, v]) => [k, rewriteAssertionExpr(v, counter)] as const) };
  if (e._tag !== "List" || e.items.length === 0) return e;
  const h = head(e);
  if (h === "quote" || h === "quasiquote") return e;

  if (h === "is") {
    return list(e, [sym(e.items[0]!, "__test_is"), ...e.items.slice(1).map((x) => rewriteAssertionExpr(x, counter))]);
  }
  if (h === "is=") {
    return list(e, [sym(e.items[0]!, "__test_eq"), ...e.items.slice(1).map((x) => rewriteAssertionExpr(x, counter))]);
  }
  if (h === "is-not=") {
    return list(e, [sym(e.items[0]!, "__test_neq"), ...e.items.slice(1).map((x) => rewriteAssertionExpr(x, counter))]);
  }
  if (h === "is-subset") {
    return list(e, [sym(e.items[0]!, "__test_subset"), ...e.items.slice(1).map((x) => rewriteAssertionExpr(x, counter))]);
  }
  if (h === "is-fail" && e.items.length === 3 && e.items[1]?._tag === "Sym") {
    const errSym = e.items[1];
    const target = rewriteAssertionExpr(e.items[2]!, counter);
    const id = ++counter.n;
    const vSym = sym(e, `__is_fail_v_${id}`);
    const eSym = sym(e, `__is_fail_e_${id}`);
    return list(e, [
      sym(e, "catch"),
      list(e, [
        sym(e, "do!"),
        vector(e, [vSym, target]),
        list(e, [sym(e, "__test_expected_fail"), sStr(authorNames(errSym.name), errSym.loc), vSym]),
      ]),
      list(errSym, [errSym, eSym]),
      list(e, [sym(e, "succeed"), eSym]),
    ]);
  }
  return list(e, e.items.map((x) => rewriteAssertionExpr(x, counter)));
}

export interface PreparedEffectTests {
  readonly ok: boolean;
  readonly hasTests: boolean;
  readonly exprs: readonly SExpr[];
  readonly tests: readonly EffectTestEntry[];
  readonly diagnostics: readonly EffectProgramDiagnostic[];
}

/**
 * Lower top-level `(test "name" body...)` forms into synthetic empty-requirement
 * Effect operations so the standard Effect HM checker validates types, errors,
 * and empty service requirements without adding test machinery to the default host.
 */
export function prepareEffectTestForms(
  authored: readonly SExpr[],
  sourceId: string,
): PreparedEffectTests {
  if (!hasTopLevelEffectTests(authored)) {
    return { ok: true, hasTests: false, exprs: authored, tests: [], diagnostics: [] };
  }

  const allErrors = collectDeclaredErrors(authored);
  const hasTestAssertion = authored.some(
    (e) => e._tag === "List" && (head(e) === "error" || head(e) === "__error") && name(e.items[1]) === "TestAssertion",
  );
  const seenNames = new Set<string>();
  const tests: EffectTestEntry[] = [];
  const out: SExpr[] = [...syntheticTestPrelude(hasTestAssertion)];
  const counter = { n: 0 };

  for (const e of authored) {
    if (e._tag === "List" && head(e) === "test") {
      const nameNode = e.items[1];
      if (!nameNode || nameNode._tag !== "Str" || e.items.length < 3) {
        return {
          ok: false,
          hasTests: true,
          exprs: [],
          tests: [],
          diagnostics: [
            {
              phase: "project",
              severity: "error",
              code: "surface/invalid-form",
              message: "test expects a literal string name and at least one body expression.",
              span: {
                sourceId: e.loc.sourceId ?? sourceId,
                startOffset: e.loc.start,
                endOffset: e.loc.end,
                startLine: e.loc.line,
                startColumn: e.loc.col,
                endLine: e.loc.line,
                endColumn: e.loc.col,
              },
            },
          ],
        };
      }
      const testName = nameNode.value;
      if (seenNames.has(testName)) {
        return {
          ok: false,
          hasTests: true,
          exprs: [],
          tests: [],
          diagnostics: [
            {
              phase: "project",
              severity: "error",
              code: "test/duplicate-name",
              message: `Duplicate test name "${testName}" in ${sourceId}.`,
              span: {
                sourceId: e.loc.sourceId ?? sourceId,
                startOffset: e.loc.start,
                endOffset: e.loc.end,
                startLine: e.loc.line,
                startColumn: e.loc.col,
                endLine: e.loc.line,
                endColumn: e.loc.col,
              },
            },
          ],
        };
      }
      seenNames.add(testName);

      let bodyStart = 2;
      if (e.items[2] && name(e.items[2]) === ":tags" && e.items[3]?._tag === "Vector") {
        bodyStart = 4;
      }
      const rawBody = e.items.slice(bodyStart);
      if (rawBody.length === 0) {
        return {
          ok: false,
          hasTests: true,
          exprs: [],
          tests: [],
          diagnostics: [
            {
              phase: "project",
              severity: "error",
              code: "surface/invalid-form",
              message: "test expects at least one body expression.",
              span: {
                sourceId: e.loc.sourceId ?? sourceId,
                startOffset: e.loc.start,
                endOffset: e.loc.end,
                startLine: e.loc.line,
                startColumn: e.loc.col,
                endLine: e.loc.line,
                endColumn: e.loc.col,
              },
            },
          ],
        };
      }

      const entryName = `__forma_test_${tests.length}`;
      const testSourceId = e.loc.sourceId ?? sourceId;
      tests.push({
        name: testName,
        entryName,
        span: { sourceId: testSourceId, startOffset: e.loc.start, endOffset: e.loc.end },
      });

      const rewrittenBody = rawBody.map((item) => rewriteAssertionExpr(item, counter));
      const errVec = vector(e, allErrors.map((en) => sym(e, en)));
      const sig = list(e, [
        sym(e, ":"),
        sym(e, entryName),
        list(e, [sym(e, "Effect"), sym(e, "Unit"), errVec, vector(e, [])]),
      ]);
      const def = list(e, [
        sym(e, "define"),
        sym(e, entryName),
        vector(e, []),
        ...rewrittenBody,
        list(e, [sym(e, "succeed"), sym(e, "nil")]),
      ]);
      out.push(sig, def);
    } else {
      out.push(e);
    }
  }

  return { ok: true, hasTests: true, exprs: out, tests, diagnostics: [] };
}

/** Rewrite synthetic `__forma_test_N` requirement diagnostics into `test/requirement`. */
export function remapEffectTestDiagnostics(
  diagnostics: readonly EffectProgramDiagnostic[],
  tests: readonly EffectTestEntry[],
): readonly EffectProgramDiagnostic[] {
  if (tests.length === 0) return diagnostics;
  const byEntry = new Map(tests.map((t) => [t.entryName, t]));
  return diagnostics.map((d) => {
    const match = d.message.match(/__forma_test_\d+/);
    const matchedTest = match
      ? byEntry.get(match[0])
      : d.span
        ? tests.find(
            (t) =>
              t.span.sourceId === d.span!.sourceId &&
              d.span!.startOffset >= t.span.startOffset &&
              d.span!.endOffset <= t.span.endOffset,
          )
        : undefined;
    if (
      matchedTest &&
      (d.code === "mechanics/undeclared-requirement" || d.code === "mechanics/unhandled-effect")
    ) {
      const reqMatch = d.message.match(/requires\s+([^\s,;]+)/);
      const reqName = reqMatch ? authorNames(reqMatch[1]!) : "a service";
      return {
        ...d,
        code: "test/requirement",
        message: `Test "${matchedTest.name}" requires ${reqName}, which is not supplied by a handle or provide.`,
      };
    }
    const cleaned = authorNames(d.message);
    return cleaned === d.message ? d : { ...d, message: cleaned };
  });
}

function blankSpan(source: string, start: number, end: number): string {
  return (
    source.slice(0, start) +
    source.slice(start, end).replace(/[^\r\n]/g, " ") +
    source.slice(end)
  );
}

/**
 * Blank `(import "forma:test" ...)` (and dormant `(test ...)` in non-entry
 * modules) while preserving every byte offset and line/column number.
 */
function sanitizeEffectModuleSource(source: string, isEntry: boolean): string {
  const parsed = parse(source);
  if (parsed.errors.length > 0) return source;
  const exprs = toSExprMany(parsed.redTree);
  const blanks: (readonly [number, number])[] = [];
  for (const e of exprs) {
    if (e._tag !== "List") continue;
    const h = head(e);
    if (h === "import" && e.items[1]?._tag === "Str" && e.items[1].value === "forma:test") {
      blanks.push([e.loc.start, e.loc.end]);
    } else if (!isEntry && (h === "test" || h === "test-rejects" || h === "test-ir")) {
      blanks.push([e.loc.start, e.loc.end]);
    }
  }
  let result = source;
  for (let i = blanks.length - 1; i >= 0; i--) {
    const [start, end] = blanks[i]!;
    result = blankSpan(result, start, end);
  }
  return result;
}

function tagExprSourceId(expr: SExpr, sourceId: string): SExpr {
  const loc = expr.loc.sourceId ? expr.loc : { ...expr.loc, sourceId };
  switch (expr._tag) {
    case "List":
      return { ...expr, loc, items: expr.items.map((item) => tagExprSourceId(item, sourceId)) };
    case "Vector":
      return { ...expr, loc, items: expr.items.map((item) => tagExprSourceId(item, sourceId)) };
    case "Set":
      return { ...expr, loc, items: expr.items.map((item) => tagExprSourceId(item, sourceId)) };
    case "Map":
      return { ...expr, loc, pairs: expr.pairs.map(([k, v]) => [tagExprSourceId(k, sourceId), tagExprSourceId(v, sourceId)] as const) };
    default:
      return { ...expr, loc };
  }
}

/** True if any module in `modules` contains Effect declarations (`service`, `layer`, `Effect` signatures). */
export function isEffectModuleGraphSources(
  modules: readonly { readonly id: string; readonly source: string }[],
): boolean {
  for (const mod of modules) {
    const parsed = parse(mod.source);
    if (parsed.errors.length > 0) continue;
    if (hasEffectDeclarations(toSExprMany(parsed.redTree))) return true;
  }
  return false;
}

export interface CheckedEffectTestModule {
  readonly ok: boolean;
  readonly elaboration?: EffectProgramElaboration;
  readonly tests: readonly EffectTestEntry[];
  readonly sources: ReadonlyMap<string, string>;
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * Resolve, typecheck, and elaborate a multi-file (or single-file) Effect test
 * module graph for `forma test`, keeping imported tests dormant and validating
 * all test requirements before execution.
 */
export function checkEffectTestModuleGraph(
  modules: readonly { readonly id: string; readonly source: string }[],
  entryId: string,
  packages?: PackageTable,
): CheckedEffectTestModule {
  const sources = new Map(modules.map((m) => [m.id, m.source]));
  const locate = diagnosticLocator((id) => sources.get(id));
  const sanitized = modules.map((m) => ({
    id: m.id,
    source: sanitizeEffectModuleSource(m.source, m.id === entryId),
  }));
  const entry = sanitized.find((m) => m.id === entryId);
  if (!entry) {
    return {
      ok: false,
      tests: [],
      sources,
      diagnostics: [{ code: "io/error", severity: "error", message: `Entry module ${entryId} not found.` }],
    };
  }

  let resolved;
  try {
    resolved = resolveModuleGraph(
      entry,
      sourceModuleResolver(sanitized),
      packages ? { packages } : {},
    );
  } catch (error) {
    if (error instanceof ModuleError) {
      return { ok: false, tests: [], sources, diagnostics: error.diagnostics.map(locate) };
    }
    return {
      ok: false,
      tests: [],
      sources,
      diagnostics: [{ code: "typecheck/error", severity: "error", message: error instanceof Error ? error.message : String(error) }],
    };
  }

  // Run module privacy/interface checks on non-test declarations first (excluding entry tests).
  const nonTestModules = sanitized.map((m) => ({
    id: m.id,
    source: m.id === entryId ? sanitizeEffectModuleSource(m.source, false) : m.source,
  }));
  try {
    const nonTestResolved = resolveModuleGraph(
      nonTestModules.find((m) => m.id === entryId)!,
      sourceModuleResolver(nonTestModules),
      packages ? { packages } : {},
    );
    const modCheck = checkModuleGraph(nonTestResolved);
    if (!modCheck.ok) {
      return { ok: false, tests: [], sources, diagnostics: modCheck.diagnostics.map(locate) };
    }
    // Enrich any unannotated pure helper definitions with inferred signatures.
    const combinedExprs: SExpr[] = [];
    for (const mod of resolved.modules) {
      const expanded = mod.compileTime?.expand(mod.expressions) ?? mod.expressions;
      const env = modCheck.environments.get(mod.id);
      const withSigs = env
        ? inferredModuleSignatures({ ...mod, expressions: expanded }, env)
        : expanded;
      for (const expr of withSigs) {
        if (mod.id === entryId && (head(expr) === "test-rejects" || head(expr) === "test-ir")) continue;
        combinedExprs.push(tagExprSourceId(expr, mod.id));
      }
    }

    const expandedLib = expandEffectLibrary(combinedExprs, entryId);
    if (!expandedLib.ok) {
      return {
        ok: false,
        tests: [],
        sources,
        diagnostics: expandedLib.diagnostics.map((d) =>
          locate({
            code: d.code,
            severity: "error",
            phase: "elaborate",
            message: authorNames(d.message),
            ...(d.span ? { span: d.span } : {}),
          }),
        ),
      };
    }

    const prepared = prepareEffectTestForms(expandedLib.exprs, entryId);
    if (!prepared.ok) {
      return {
        ok: false,
        tests: [],
        sources,
        diagnostics: prepared.diagnostics.map((d) =>
          locate({
            code: d.code,
            severity: d.severity,
            phase: "typecheck",
            message: authorNames(d.message),
            ...(d.span ? { span: d.span } : {}),
          }),
        ),
      };
    }

    // Project each expression with its own author sourceId so spanTypes lookups match across modules.
    let normalized: readonly SExpr[];
    try {
      normalized = normalizeEffectProgram(prepared.exprs);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        tests: prepared.tests,
        sources,
        diagnostics: [{ code: "elaborate/diagnostic", severity: "error", phase: "elaborate", message: authorNames(msg) }],
      };
    }

    const bySource = new Map<string, SExpr[]>();
    for (const expr of normalized) {
      const sid = expr.loc.sourceId ?? entryId;
      let bucket = bySource.get(sid);
      if (!bucket) {
        bucket = [];
        bySource.set(sid, bucket);
      }
      bucket.push(expr);
    }
    const declarations: PackageableDeclaration[] = [];
    const projDiagnostics: Diagnostic[] = [];
    for (const [sid, exprsForSource] of bySource) {
      const proj = mechanicsPackageableDeclarations(exprsForSource, sid, true, normalized);
      if (proj.ok) declarations.push(...proj.declarations);
      else projDiagnostics.push(...proj.diagnostics.map((d) => ({ ...d, severity: "error" as const, phase: "elaborate" as const })));
    }
    if (projDiagnostics.length > 0) {
      return {
        ok: false,
        tests: prepared.tests,
        sources,
        diagnostics: projDiagnostics.map(locate),
      };
    }

    const hm = checkEffectForms(prepared.exprs, sources.get(entryId), { sourceId: entryId });
    const checked = projectCheckedMechanics(declarations, hm, entryId);
    const program = toCheckedEffectProgram(checked);
    const rawDiags: EffectProgramDiagnostic[] = checked.diagnostics.map((d) => ({
      phase: "check",
      severity: d.severity === "info" ? "warning" : d.severity,
      code: d.code,
      message: d.message,
      ...(d.details ? { details: d.details } : {}),
      ...(d.span
        ? {
            span: {
              sourceId: d.span.sourceId,
              startOffset: d.span.startOffset,
              endOffset: d.span.endOffset,
              startLine: d.span.startLine ?? 1,
              startColumn: d.span.startColumn ?? 1,
              endLine: d.span.endLine ?? 1,
              endColumn: d.span.endColumn ?? 1,
            },
          }
        : {}),
      ...(d.help ? { help: d.help } : {}),
    }));
    const remapped = remapEffectTestDiagnostics(rawDiags, prepared.tests);
    const diagnostics: Diagnostic[] = remapped.map((d) =>
      locate({
        code: d.code,
        severity: d.severity,
        phase: "typecheck",
        message: authorNames(d.message),
        ...(d.span ? { span: d.span } : {}),
        ...(d.details ? { details: d.details } : {}),
        ...(d.help ? { help: d.help } : {}),
      }),
    );

    const ok = program.ok && !diagnostics.some((d) => d.severity === "error");
    return {
      ok,
      elaboration: {
        ok,
        declarations: program.declarations,
        diagnostics: remapped,
        check: program.info,
        program,
        tests: prepared.tests,
      },
      tests: prepared.tests,
      sources,
      diagnostics,
    };
  } catch (error) {
    if (error instanceof ModuleError) {
      return { ok: false, tests: [], sources, diagnostics: error.diagnostics.map(locate) };
    }
    return {
      ok: false,
      tests: [],
      sources,
      diagnostics: [{ code: "typecheck/error", severity: "error", message: error instanceof Error ? error.message : String(error) }],
    };
  }
}
