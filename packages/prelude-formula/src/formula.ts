/**
 * Spreadsheet-formula checker for `(Embedded "formula" T)` holes
 * (experimental). Wraps effect-formula's parser and static type analysis.
 * Both are `Effect.sync`/`Effect.gen` programs without services or async
 * boundaries, so `Effect.runSync` completes them on the calling stack.
 *
 * Formulas read fields as `[name]`; a record in scope exposes its fields as
 * dotted names, such as `[shift.hours]`.
 */
import { Effect, Result } from "effect";
import { analyzeFormulaTypes, parse, type Ast, type FormulaInputType, type FormulaType } from "effect-formula";
import type { EmbeddedDiagnostic, EmbeddedLanguageChecker } from "@forma-language/core/source";
import { flattenRow, type Type } from "@forma-language/core/type";

const quoted = /^"(?:[^"\\]|\\.)*"$/;

/** One formula category per Forma scalar; Int and Float are both Number. */
function scalar(type: Type): FormulaType | undefined {
  if (type._tag === "TCon") {
    if (type.name === "String" || quoted.test(type.name)) return "Text";
    if (type.name === "Int" || type.name === "Float") return "Number";
    if (type.name === "Bool") return "Boolean";
  }
  // A union of string literals is Text to a formula: the literals are lost.
  if (type._tag === "TApp" && type.con._tag === "TCon" && type.con.name === "Union" && type.args.every(arg => scalar(arg) === "Text")) return "Text";
  return undefined;
}

/**
 * Flatten the environment into formula field names. Records contribute dotted
 * fields; `Option` adds Blank. Lists, maps, dates, and other types have no
 * formula category and are recorded as unmapped.
 */
export function formulaInputs(environment: ReadonlyMap<string, Type>): { readonly inputs: Record<string, FormulaInputType>; readonly unmapped: Map<string, string> } {
  const inputs: Record<string, FormulaInputType> = {};
  const unmapped = new Map<string, string>();
  const visit = (path: string, type: Type, blank: boolean): void => {
    if (type._tag === "TApp" && type.con._tag === "TCon" && type.con.name === "Option" && type.args[0]) return visit(path, type.args[0], true);
    if (type._tag === "TRow") {
      const { fields, tail } = flattenRow(type.row);
      if (tail._tag !== "REmpty") { unmapped.set(path, "an open record"); return; }
      for (const [label, field] of fields) visit(`${path}.${label.replace(/^:/, "")}`, field, blank);
      return;
    }
    const category = scalar(type);
    if (!category) {
      unmapped.set(path, type._tag === "TCon" ? type.name : type._tag === "TApp" && type.con._tag === "TCon" ? type.con.name : "this type");
      return;
    }
    inputs[`field:${path}`] = blank ? [category, "Blank"] : category;
  };
  for (const [name, type] of environment) visit(name, type, false);
  return { inputs, unmapped };
}

/** The Forma type for a formula's possible result categories, or undefined when there is no single one. */
export function formaType(types: readonly FormulaType[]): Type | undefined {
  const values = new Set(types.filter(type => type !== "Error"));
  if (values.size !== 1) return undefined;
  // A formula number may be fractional, so a Number result is a Float.
  const name = ({ Number: "Float", Text: "String", Boolean: "Bool" } as Partial<Record<FormulaType, string>>)[[...values][0]!];
  return name ? { _tag: "TCon", name } : undefined;
}

function referencesOf(ast: Ast): readonly { readonly key: string; readonly start: number; readonly end: number }[] {
  switch (ast._tag) {
    case "Reference": return ast.span ? [{ key: ast.key, ...ast.span }] : [];
    case "Unary": return referencesOf(ast.value);
    case "Binary": return [...referencesOf(ast.left), ...referencesOf(ast.right)];
    case "Call": return ast.args.flatMap(referencesOf);
    default: return [];
  }
}

const show = (type: Type): string => type._tag === "TCon" ? type.name : "this type";

export const checkFormula: EmbeddedLanguageChecker = ({ text, environment, expected }) => {
  const parsed = Effect.runSync(Effect.result(parse(text, { captureSpans: true, dialect: "excel" })));
  if (Result.isFailure(parsed)) {
    // An error at the end of input points at the last character.
    const at = Math.max(0, Math.min(parsed.failure.offset, text.length - 1));
    return { diagnostics: [{ severity: "error", code: "parse", message: parsed.failure.message, start: at, end: Math.min(at + 1, text.length) }] };
  }
  const ast = parsed.success;
  const { inputs, unmapped } = formulaInputs(environment);
  const diagnostics: EmbeddedDiagnostic[] = [];
  const references = referencesOf(ast);
  const unknown = new Set<string>();
  for (const { key, start, end } of references) {
    const field = key.replace(/^field:/, "");
    if (inputs[key] !== undefined) continue;
    unknown.add(key);
    const blocked = [...unmapped].find(([path]) => field === path || field.startsWith(`${path}.`));
    diagnostics.push(blocked
      ? { severity: "error", code: "unmapped-type", start, end, message: `${blocked[0]} has Forma type ${blocked[1]}, which has no formula equivalent` }
      : key.startsWith("field:")
        ? { severity: "error", code: "unknown-field", start, end, message: `Unknown field ${field}`, help: `Fields in scope: ${Object.keys(inputs).map(k => k.slice("field:".length)).join(", ") || "none"}.` }
        : { severity: "error", code: "unknown-reference", start, end, message: `${key} is not a field; write fields as [name]` });
  }
  const analysis = Effect.runSync(analyzeFormulaTypes(ast, inputs));
  for (const problem of analysis.diagnostics) {
    // Unknown references are already reported with their names.
    if (problem.message.startsWith("No declared type for ") && unknown.has(problem.message.slice("No declared type for ".length))) continue;
    diagnostics.push({ severity: problem.severity === "definite" ? "error" : "warning", code: "type", message: problem.message, start: problem.span?.start ?? 0, end: problem.span?.end ?? text.length });
  }
  const type = unknown.size ? undefined : formaType(analysis.types);
  if (!unknown.size && !type)
    diagnostics.push({ severity: "error", code: "result-type", start: 0, end: text.length, message: `This formula may produce ${analysis.types.join(" or ")}; Forma needs a single Number, Text, or Boolean result` });
  if (type && expected && !(expected._tag === "TCon" && (expected.name === "Any" || expected.name === show(type))))
    diagnostics.push({ severity: "error", code: "result-type", start: 0, end: text.length, message: `This formula produces ${show(type)}; the slot expects ${show(expected)}` });
  return { diagnostics, ...(type ? { type } : {}), paths: [...new Set(references.filter(r => r.key.startsWith("field:")).map(r => r.key.slice("field:".length)))] };
};

/** Register with `createLanguage({ embeddedLanguages })` or a session's `embeddedLanguages`. */
export const formulaLanguages = { formula: checkFormula } as const;
