/**
 * Parsed top-level module syntax classification.
 *
 * Classifies whether a Forma source contains top-level module directives
 * (`import`, `export`, `export-from`) from parsed syntax rather than raw text.
 * Browser-safe: uses only the lossless reader and S-expression types.
 */

import { parse, type ParseResult } from "../reader/parser.js";
import { toSExprMany } from "../reader/to-sexpr.js";
import { headSym, type SExpr } from "../reader/types.js";

/** Already-parsed top-level syntax that can be reused instead of re-parsing source. */
export type ModuleSyntaxInput = readonly SExpr[] | ParseResult;

/** Module syntax facts derived from top-level parsed forms. */
export interface ModuleSyntaxClassification {
  readonly hasTopLevelModuleForms: boolean;
  readonly hasTopLevelImportForms: boolean;
  readonly hasTopLevelExportForms: boolean;
  readonly hasParseErrors: boolean;
  readonly expressions: readonly SExpr[];
}

function resolveTopLevelForms(
  source: string,
  parsed?: ModuleSyntaxInput,
): { readonly expressions: readonly SExpr[]; readonly hasParseErrors: boolean } {
  if (parsed === undefined) {
    const result = parse(source);
    return {
      expressions: toSExprMany(result.redTree),
      hasParseErrors: result.errors.length > 0,
    };
  }
  if (Array.isArray(parsed)) {
    return { expressions: parsed, hasParseErrors: false };
  }
  const result = parsed as ParseResult;
  return {
    expressions: toSExprMany(result.redTree),
    hasParseErrors: result.errors.length > 0,
  };
}

/**
 * Classify top-level module syntax from parsed forms.
 *
 * Recognizes only top-level `(import ...)`, `(export ...)`, and `(export-from ...)`
 * list forms. Comments, string literals, quoted forms, and nested expressions are
 * ignored. Incomplete edits (such as an unclosed top-level `(import`) are still
 * recovered by the reader without throwing so callers can emit precise diagnostics.
 */
export function classifyModuleSyntax(
  source: string,
  parsed?: ModuleSyntaxInput,
): ModuleSyntaxClassification {
  const { expressions, hasParseErrors } = resolveTopLevelForms(source, parsed);
  let hasTopLevelImportForms = false;
  let hasTopLevelExportForms = false;

  for (const expr of expressions) {
    const head = headSym(expr);
    if (head === "import") {
      hasTopLevelImportForms = true;
    } else if (head === "export" || head === "export-from") {
      hasTopLevelExportForms = true;
    }
  }

  return {
    hasTopLevelModuleForms: hasTopLevelImportForms || hasTopLevelExportForms,
    hasTopLevelImportForms,
    hasTopLevelExportForms,
    hasParseErrors,
    expressions,
  };
}

/** True when `source` has at least one top-level `import`, `export`, or `export-from` form. */
export function hasTopLevelModuleForms(
  source: string,
  parsed?: ModuleSyntaxInput,
): boolean {
  return classifyModuleSyntax(source, parsed).hasTopLevelModuleForms;
}

/** True when `source` has at least one top-level `import` form. */
export function hasTopLevelImportForms(
  source: string,
  parsed?: ModuleSyntaxInput,
): boolean {
  return classifyModuleSyntax(source, parsed).hasTopLevelImportForms;
}

/** True when `source` has at least one top-level `export` or `export-from` form. */
export function hasTopLevelExportForms(
  source: string,
  parsed?: ModuleSyntaxInput,
): boolean {
  return classifyModuleSyntax(source, parsed).hasTopLevelExportForms;
}
