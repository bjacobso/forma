/**
 * CEL checker for `(Embedded "cel" T)` holes (experimental). Wraps
 * effect-expr's CEL parser, static checker, and analysis. They are
 * `Effect.sync`/`Effect.gen` programs without services or async boundaries,
 * so `Effect.runSync` completes them on the calling stack.
 */
import { Effect, Result } from "effect";
import { analyzeAst } from "effect-expr/Analyze";
import { Cel } from "effect-expr/cel";
import * as Expr from "effect-expr/Type";
import type { EmbeddedDiagnostic, EmbeddedLanguageChecker } from "@forma-language/core/source";
import { flattenRow, type Type } from "@forma-language/core/type";

const quoted = /^"(?:[^"\\]|\\.)*"$/;

/**
 * Map a Forma type to effect-expr's type. Dates and durations are not mapped:
 * CEL timestamps are not how Forma represents DateTime values at run time, so
 * treating them as equal would be a guess. Unmapped types become `Any` and are
 * recorded so a read of one is reported.
 */
export function celType(type: Type, path: string, unmapped: Map<string, string>): Expr.ExprType {
  const reject = (shown: string): Expr.ExprType => {
    unmapped.set(path, shown);
    return Expr.anyType;
  };
  switch (type._tag) {
    case "TCon":
      if (type.name === "String") return Expr.stringType;
      if (type.name === "Int" || type.name === "Float") return Expr.numberType;
      if (type.name === "Bool") return Expr.booleanType;
      if (type.name === "Null") return Expr.nullType;
      if (quoted.test(type.name)) return Expr.literalType(JSON.parse(type.name) as string);
      return reject(type.name);
    case "TApp": {
      const con = type.con._tag === "TCon" ? type.con.name : "";
      const [first, second] = type.args;
      if (con === "List" && first) return Expr.listType(celType(first, `${path}[]`, unmapped));
      if (con === "Option" && first) return Expr.unionType([celType(first, path, unmapped), Expr.nullType]);
      if (con === "Union") return Expr.unionType(type.args.map(member => celType(member, path, unmapped)));
      if (con === "Map" && first?._tag === "TCon" && first.name === "String" && second)
        return Expr.mapType(Expr.stringType, celType(second, `${path}[]`, unmapped));
      return reject(con || "a type application");
    }
    case "TRow": {
      const { fields, tail } = flattenRow(type.row);
      if (tail._tag !== "REmpty") return reject("an open record");
      return Expr.recordType(Object.fromEntries([...fields].map(([label, field]) => {
        const key = label.replace(/^:/, "");
        return [key, celType(field, `${path}.${key}`, unmapped)];
      })));
    }
    default:
      return reject("this type");
  }
}

/** The Forma type of a CEL result, or undefined when it has no single Forma counterpart. */
export function formaType(type: Expr.ExprType): Type | undefined {
  if (type._tag === "Literal") {
    if (typeof type.value === "string") return { _tag: "TCon", name: "String" };
    if (typeof type.value === "boolean") return { _tag: "TCon", name: "Bool" };
    if (typeof type.value === "number") return { _tag: "TCon", name: "Float" };
    return undefined;
  }
  if (type._tag === "String") return { _tag: "TCon", name: "String" };
  if (type._tag === "Boolean") return { _tag: "TCon", name: "Bool" };
  // CEL numbers here are JavaScript numbers; an Int result cannot be proven.
  if (type._tag === "Number") return { _tag: "TCon", name: "Float" };
  return undefined;
}

interface Read { readonly path: string; readonly start: number; readonly end: number }

/** Member-access paths with spans, outermost first. */
function reads(node: unknown, out: Read[] = []): Read[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const item of node) reads(item, out); return out; }
  const value = node as { readonly _tag?: string; readonly name?: string; readonly property?: string; readonly object?: unknown; readonly span?: { start: number; end: number } };
  const path = (n: typeof value): string | undefined =>
    n._tag === "Identifier" ? n.name : n._tag === "Member" && n.object ? (inner => inner && `${inner}.${n.property}`)(path(n.object as typeof value)) : undefined;
  const own = path(value);
  if (own && value.span) out.push({ path: own, start: value.span.start, end: value.span.end });
  for (const child of Object.values(value)) if (child && typeof child === "object" && child !== value.span) reads(child, out);
  return out;
}

const show = (type: Type): string => type._tag === "TCon" ? type.name : "this type";

export const checkCel: EmbeddedLanguageChecker = ({ text, environment, expected }) => {
  const parsed = Effect.runSync(Effect.result(Cel.parse(text)));
  if (Result.isFailure(parsed)) {
    // An error at the end of input points at the last character.
    const span = parsed.failure.span ?? { start: 0, end: text.length };
    const start = Math.max(0, Math.min(span.start, text.length - 1));
    return { diagnostics: [{ severity: "error", code: "parse", message: parsed.failure.message, start, end: Math.max(span.end, start + 1) }] };
  }
  const ast = parsed.success;
  const unmapped = new Map<string, string>();
  const env = Object.fromEntries([...environment].map(([name, type]) => [name, celType(type, name, unmapped)]));
  const diagnostics: EmbeddedDiagnostic[] = [];
  const blocked = new Set<string>();
  for (const read of reads(ast)) {
    for (const [path, shown] of unmapped) {
      if (read.path !== path || blocked.has(path)) continue;
      blocked.add(path);
      diagnostics.push({ severity: "error", code: "unmapped-type", start: read.start, end: read.end, message: `${path} has Forma type ${shown}, which has no CEL equivalent here` });
    }
  }
  const checked = Effect.runSync(Cel.checkAst(ast, env));
  for (const problem of checked.diagnostics)
    diagnostics.push({ severity: "error", code: "type", message: problem.message, start: problem.span?.start ?? 0, end: problem.span?.end ?? text.length });
  const type = checked.passed ? formaType(checked.type) : undefined;
  if (checked.passed && !type)
    diagnostics.push({ severity: "error", code: "result-type", start: 0, end: text.length, message: `This expression produces ${Expr.formatType(checked.type)}, which has no single Forma type` });
  if (type && expected && !(expected._tag === "TCon" && (expected.name === "Any" || expected.name === show(type))))
    diagnostics.push({ severity: "error", code: "result-type", start: 0, end: text.length, message: `This expression produces ${show(type)}; the slot expects ${show(expected)}` });
  return { diagnostics, ...(type ? { type } : {}), paths: analyzeAst(ast).paths };
};

/** Register with `createLanguage({ embeddedLanguages })` or a session's `embeddedLanguages`. */
export const celLanguages = { cel: checkCel } as const;
