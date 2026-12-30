/**
 * One-call elaboration of an Effect program written in Forma: read the
 * source, project mechanics declarations, check them, and generate Effect
 * TypeScript. Every diagnostic carries a line/column span in the author's
 * source.
 *
 * @module
 */
import type { PackageableDeclaration } from "../artifact/artifact.js";
import { InferenceError } from "../diagnostic/errors.js";
import { parse } from "../reader/parser.js";
import { toSExprMany } from "../reader/to-sexpr.js";
import { domainLowering } from "../surface/lowering.js";
import { normalizeEffectProgram } from "../surface/effect.js";
import type { SExpr } from "../reader/types.js";
import { isMechanicsArtifactForm, mechanicsPackageableDeclarations, type MechanicsArtifactDiagnostic } from "./artifact.js";
import { toCheckedEffectProgram, type CheckedEffectInfo, type CheckedEffectProgram } from "./checked-contract.js";
import { projectCheckedMechanics } from "./checked.js";
import { checkEffectForms } from "../type/effect-check.js";
import { generateCheckedEffectTypeScriptModule } from "./effect-typescript.js";
import { expandEffectLibrary } from "./effect-library.js";
import {
  isSyntheticEffectTestDeclaration,
  prepareEffectTestForms,
  remapEffectTestDiagnostics,
  validateStepOverrides,
  type EffectTestEntry,
  type StepOverrideDescriptor,
} from "./effect-test-support.js";

export interface EffectProgramSpan {
  readonly sourceId: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export interface EffectProgramDiagnostic {
  readonly details?: Readonly<Record<string, unknown>>;
  readonly phase: "read" | "project" | "check";
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
  readonly span?: EffectProgramSpan;
  readonly help?: string;
  readonly fix?: readonly { readonly span: EffectProgramSpan; readonly newText: string }[];
  readonly repairs?: readonly (Omit<import("../diagnostic/diagnostic.js").RepairPlan, "edits"> & { readonly edits: readonly { readonly span: EffectProgramSpan; readonly newText: string }[] })[];
}

export interface EffectProgramOptions {
  /** Identifies the source in spans; defaults to `"program.lisp"`. */
  readonly sourceId?: string;
}

export interface EffectProgramElaboration {
  /** True when no diagnostic is an error. */
  readonly ok: boolean;
  readonly declarations: readonly PackageableDeclaration[];
  readonly diagnostics: readonly EffectProgramDiagnostic[];
  readonly check?: CheckedEffectInfo;
  readonly program?: CheckedEffectProgram;
  readonly tests?: readonly EffectTestEntry[];
  readonly stepOverrides?: readonly StepOverrideDescriptor[];
}

export interface EffectProgramTypeScript extends EffectProgramElaboration {
  /** The generated module; present only when elaboration succeeded. */
  readonly code?: string;
  readonly operationNames?: readonly string[];
}

/** Line and column spans for offsets into `source`. */
function sourceSpans(source: string, sourceId: string): (startOffset: number, endOffset: number) => EffectProgramSpan {
  const lines = lineStarts(source);
  return (startOffset, endOffset) => {
    const start = position(lines, startOffset);
    const end = position(lines, endOffset);
    return {
      sourceId,
      startOffset,
      endOffset,
      startLine: start.line,
      startColumn: start.column,
      endLine: end.line,
      endColumn: end.column,
    };
  };
}

export function elaborateEffectProgram(
  source: string,
  options: EffectProgramOptions = {},
): EffectProgramElaboration {
  const sourceId = options.sourceId ?? "program.lisp";
  const locate = sourceSpans(source, sourceId);

  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(source);
  } catch (error) {
    // The lexer throws on characters it cannot read; report them like parse errors.
    const loc = isParseError(error) ? error.loc : undefined;
    return {
      ok: false,
      declarations: [],
      diagnostics: [
        {
          phase: "read",
          severity: "error",
          code: "read/syntax",
          message: (isParseError(error) ? error.message : String(error)),
          ...(loc ? { span: locate(loc.start, loc.end) } : {}),
        },
      ],
    };
  }
  const { redTree, errors } = parsed;
  if (errors.length > 0) {
    return {
      ok: false,
      declarations: [],
      diagnostics: errors.map((error) => ({
        phase: "read",
        severity: "error",
        code: "read/syntax",
        message: error.message,
        ...(error.loc ? { span: locate(error.loc.start, error.loc.end) } : {}),
      })),
    };
  }

  const library = expandEffectLibrary(toSExprMany(redTree), sourceId);
  if (!library.ok) {
    return {
      ok: false,
      declarations: [],
      diagnostics: library.diagnostics.map((diagnostic) => ({
        phase: "project",
        severity: "error",
        code: diagnostic.code,
        message: diagnostic.message,
        ...(diagnostic.span ? { span: locate(diagnostic.span.startOffset, diagnostic.span.endOffset) } : {}),
      })),
    };
  }
  const prepared = prepareEffectTestForms(library.exprs, sourceId);
  if (!prepared.ok) {
    return {
      ok: false,
      declarations: [],
      diagnostics: prepared.diagnostics,
    };
  }
  const result = elaborateEffectForms(prepared.exprs, source, options);
  if (!prepared.hasTests) return result;
  const overrideDiags =
    result.check && prepared.overrides.length > 0
      ? validateStepOverrides(result.declarations, result.check, prepared.overrides, (_sid, s, e) => locate(s, e))
      : [];
  const diagnostics = remapEffectTestDiagnostics([...result.diagnostics, ...overrideDiags], prepared.tests);
  return {
    ...result,
    ok: !diagnostics.some((d) => d.severity === "error"),
    diagnostics,
    tests: prepared.tests,
    ...(prepared.overrides.length > 0 ? { stepOverrides: prepared.overrides } : {}),
  };
}

/**
 * Project, check, and report already-read forms located in `source`. Prelude
 * linkers call this with their own forms lowered to ordinary Effect forms, so
 * every program shares one projection and checking path.
 */
export function elaborateEffectForms(
  authored: readonly SExpr[],
  source: string,
  options: EffectProgramOptions = {},
): EffectProgramElaboration {
  const sourceId = options.sourceId ?? "program.lisp";
  const locate = sourceSpans(source, sourceId);
  let exprs: readonly SExpr[];
  const surfaceDiagnostic = (error: unknown, expression?: SExpr): EffectProgramDiagnostic => {
    const loc = error instanceof Error && "loc" in error ? error.loc as SExpr["loc"] : expression?.loc;
    const details = error instanceof InferenceError ? error.details : error instanceof Error && "details" in error && typeof error.details === "object" && error.details !== null ? error.details as Record<string, unknown> : undefined;
    const code = typeof details?.["code"] === "string" ? details["code"] : "mechanics/ontology-operation";
    const help = error instanceof InferenceError ? error.help : error instanceof Error && "help" in error && typeof error.help === "string" ? error.help : undefined;
    const advice = {
      ...(help ? {help} : {}),
      ...(error instanceof InferenceError && error.fix ? {fix:error.fix.map(edit => ({newText:edit.newText, span:locate(edit.span.startOffset, edit.span.endOffset)}))} : {}),
      ...(error instanceof InferenceError && error.repairs ? {repairs:error.repairs.map(plan => ({...plan, edits:plan.edits.map(edit => ({newText:edit.newText, span:locate(edit.span.startOffset, edit.span.endOffset)}))}))} : {}),
      ...(error instanceof InferenceError && Object.keys(error.details).length > 1 ? {details:Object.fromEntries(Object.entries(error.details).filter(([key]) => key !== "code"))} : {}),
    };
    return {phase:"project",severity:"error",code,message:error instanceof Error ? error.message : String(error), ...(loc ? {span:locate(loc.start,loc.end)} : {}), ...advice};
  };
  const surfaceErrors: EffectProgramDiagnostic[] = [];
  for (const expression of authored) {
    if (expression._tag !== "List" || expression.items[0]?._tag !== "Sym" || !["type", "class", "error", "service", "layer"].includes(expression.items[0].name)) continue;
    try { normalizeEffectProgram([expression]); }
    catch (error) { surfaceErrors.push(surfaceDiagnostic(error, expression)); }
  }
  if (surfaceErrors.length) return {ok:false,declarations:[],diagnostics:surfaceErrors};
  try { exprs = normalizeEffectProgram(domainLowering.effects(authored)); }
  catch (error) { return {ok:false, declarations:[], diagnostics:[surfaceDiagnostic(error, authored[0])]}; }
  const stray = effectProgramStrayForms(exprs);
  if (stray.length > 0) {
    return {
      ok: false,
      declarations: [],
      diagnostics: stray.map(({ expr, message }) => ({
        phase: "project",
        severity: "error",
        code: "mechanics/top-level-form",
        message,
        span: locate(expr.loc.start, expr.loc.end),
      })),
    };
  }
  const projected = mechanicsPackageableDeclarations(exprs, sourceId, true);
  if (!projected.ok) {
    return {
      ok: false,
      declarations: [],
      diagnostics: projected.diagnostics.map((diagnostic) => projectDiagnostic(diagnostic, locate)),
    };
  }

  const hm = checkEffectForms(authored, source, { sourceId });
  const checked = projectCheckedMechanics(projected.declarations, hm, sourceId);
  const program = toCheckedEffectProgram(checked);
  return {
    ok: program.ok,
    declarations: program.declarations,
    diagnostics: checked.diagnostics.map((diagnostic) => checkDiagnostic(diagnostic, locate)),
    check: program.info,
    program,
  };
}

/** Elaborates a program and, when it checks, generates its Effect TypeScript module. */
export function generateEffectProgram(
  source: string,
  options: EffectProgramOptions = {},
): EffectProgramTypeScript {
  const elaboration = elaborateEffectProgram(source, options);
  if (!elaboration.ok || !elaboration.program) return elaboration;
  const prodProgram = elaboration.tests?.length
    ? {
        ...elaboration.program,
        declarations: elaboration.program.declarations.filter((d) => !isSyntheticEffectTestDeclaration(d)),
      }
    : elaboration.program;
  const module = generateCheckedEffectTypeScriptModule(prodProgram);
  return { ...elaboration, code: module.code, operationNames: module.operationNames };
}

function projectDiagnostic(
  diagnostic: MechanicsArtifactDiagnostic,
  locate: (start: number, end: number) => EffectProgramSpan,
): EffectProgramDiagnostic {
  return {
    phase: "project",
    severity: "error",
    code: diagnostic.code,
    message: diagnostic.message,
    ...(diagnostic.span ? { span: locate(diagnostic.span.startOffset, diagnostic.span.endOffset) } : {}),
    ...(diagnostic.help ? { help: diagnostic.help } : {}),
  };
}

function checkDiagnostic(
  diagnostic: import("../diagnostic/diagnostic.js").Diagnostic,
  locate: (start: number, end: number) => EffectProgramSpan,
): EffectProgramDiagnostic {
  return {
    phase: "check",
    severity: diagnostic.severity === "info" ? "warning" : diagnostic.severity,
    code: diagnostic.code,
    message: diagnostic.message,
    ...(diagnostic.details ? {details:diagnostic.details} : {}),
    ...(diagnostic.span ? { span: locate(diagnostic.span.startOffset, diagnostic.span.endOffset) } : {}),
    ...(diagnostic.help ? { help: diagnostic.help } : {}),
    ...(diagnostic.fix ? { fix: diagnostic.fix.map(edit => ({ newText: edit.newText, span: locate(edit.span.startOffset, edit.span.endOffset) })) } : {}),
    ...(diagnostic.repairs ? { repairs: diagnostic.repairs.map(plan => ({ ...plan, edits: plan.edits.map(edit => ({ newText: edit.newText, span: locate(edit.span.startOffset, edit.span.endOffset) })) })) } : {}),
  };
}

const formUsage: ReadonlyMap<string, string> = new Map([
  ["__schema", "(type Name Type)"],
  ["__error", "(error Name {:field Type ...})"],
  ["__class", "(class Name {:field Type ...})"],
  ["__service", "(service Name (: method (-> Type (Effect Result))) ...)"],
]);

function isParseError(error: unknown): error is { readonly message: string; readonly loc?: { readonly start: number; readonly end: number } } {
  return typeof error === "object" && error !== null && "message" in error;
}

/**
 * Top-level forms an Effect program cannot use. Projection skips anything
 * that is not a mechanics form, which would silently drop a typo'd
 * `define-servce` or a `define` without a signature.
 */
export function effectProgramStrayForms(exprs: readonly SExpr[]): readonly { readonly expr: SExpr; readonly message: string }[] {
  const signatures = new Map<string, SExpr>();
  const defined = new Set<string>();
  for (const expr of exprs) {
    if (expr._tag !== "List") continue;
    const head = expr.items[0]?._tag === "Sym" ? expr.items[0].name : undefined;
    const name = expr.items[1]?._tag === "Sym" ? expr.items[1].name : undefined;
    if (head === ":" && name && expr.items.length === 3) signatures.set(name, expr);
    if ((head === "define" || head === "__operation" || head === "__layer") && name) defined.add(name);
  }
  const stray: { readonly expr: SExpr; readonly message: string }[] = [];
  for (const expr of exprs) {
    const head = expr._tag === "List" && expr.items[0]?._tag === "Sym" ? expr.items[0].name : undefined;
    const name = expr._tag === "List" && expr.items[1]?._tag === "Sym" ? expr.items[1].name : undefined;
    if (head === ":") {
      if (!name || expr._tag !== "List" || expr.items.length !== 3) {
        stray.push({ expr, message: "A signature is (: name Type)." });
      } else if (!defined.has(name)) {
        stray.push({ expr, message: `The signature for ${name} has no matching define or layer.` });
      }
      continue;
    }
    if (head === "define") {
      if (!name || !signatures.has(name)) {
        const subject = name ? `define ${name}` : "define";
        stray.push({ expr, message: `${subject} needs a (: ${name ?? "name"} Type) signature in an Effect program.` });
      } else if (expr._tag === "List" && expr.items.length !== 3) {
        stray.push({ expr, message: `define ${name} expects exactly a name and one value.` });
      }
      continue;
    }
    if (isMechanicsArtifactForm(expr)) continue;
    const usage = head ? formUsage.get(head) : undefined;
    if (usage) {
      stray.push({ expr, message: `${({__schema:"type",__service:"service",__error:"error",__class:"class"} as Record<string,string>)[head!] ?? head} is malformed; expected ${usage}.` });
      continue;
    }
    stray.push({
      expr,
      message: head?.startsWith("define")
        ? `${head} is not an Effect program form; expected type, error, class, service, layer, define, or a (: name Type) signature.`
        : "Top-level expressions are not part of an Effect program; put them in a define.",
    });
  }
  return stray;
}

function lineStarts(source: string): readonly number[] {
  const starts = [0];
  for (let index = 0; index < source.length; index++) {
    if (source[index] === "\n") starts.push(index + 1);
  }
  return starts;
}

/** 1-based line and column of an offset. */
function position(starts: readonly number[], offset: number): { readonly line: number; readonly column: number } {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (starts[middle]! <= offset) low = middle;
    else high = middle - 1;
  }
  return { line: low + 1, column: offset - starts[low]! + 1 };
}
