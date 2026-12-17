/**
 * `Embedded` holes (experimental): a string literal in a language the host
 * checks through a registered checker. Core knows only the language name.
 */
import type { Loc, SExpr } from "../reader/types.js";
import type { Diagnostic } from "../descriptor/ElaborationHook.js";
import { flattenRow, type Type } from "../type/types.js";
import { activeEmbeddedLanguages, type EmbeddedCheckResult } from "../source/embedded.js";
import { head } from "./effect.js";

export const isEmbeddedHole = (type: SExpr): boolean => head(type) === "Embedded";

/** The language name of `(Embedded "name" T)`, or undefined when it is not a string. */
export function embeddedLanguage(type: SExpr): string | undefined {
  const language = type._tag === "List" ? type.items[1] : undefined;
  return language?._tag === "Str" ? language.value : undefined;
}

/** The expected result type syntax of `(Embedded "name" T)`, if written. */
export const embeddedExpected = (type: SExpr): SExpr | undefined => type._tag === "List" ? type.items[2] : undefined;

/**
 * Locates offsets in a string literal's decoded value within the authored
 * source. Forma escapes are two characters (`\n`, `\t`, `\r`, `\"`, `\\`), and
 * the reader keeps no raw text, so a literal whose newlines, tabs, or carriage
 * returns are partly escaped and partly literal cannot be mapped; the result
 * is then undefined and callers report at the whole literal.
 */
export function literalLocator(literal: SExpr): ((offset: number) => Loc) | undefined {
  if (literal._tag !== "Str") return undefined;
  const { value, loc } = literal;
  const raw = loc.end - loc.start - 2;
  const forced = [...value].filter(c => c === '"' || c === "\\").length;
  const whitespace = [...value].filter(c => c === "\n" || c === "\t" || c === "\r").length;
  const escapes = raw - value.length;
  // Code units, not code points: offsets from checkers are UTF-16.
  const units = value.length;
  let escapedWhitespace: boolean;
  if (escapes === forced) escapedWhitespace = false;
  else if (escapes === forced + whitespace) escapedWhitespace = true;
  else return undefined;
  const starts: number[] = new Array(units + 1);
  const lines: number[] = new Array(units + 1);
  const cols: number[] = new Array(units + 1);
  let at = loc.start + 1, line = loc.line, col = loc.col + 1;
  for (let i = 0; i <= units; i++) {
    starts[i] = at; lines[i] = line; cols[i] = col;
    if (i === units) break;
    const c = value[i]!;
    const width = c === '"' || c === "\\" || (escapedWhitespace && (c === "\n" || c === "\t" || c === "\r")) ? 2 : 1;
    at += width;
    if (c === "\n" && !escapedWhitespace) { line++; col = 1; } else col += width;
  }
  return offset => {
    const i = Math.max(0, Math.min(units, Math.trunc(offset)));
    return { ...(loc.sourceId !== undefined ? { sourceId: loc.sourceId } : {}), start: starts[i]!, end: starts[i]!, line: lines[i]!, col: cols[i]! };
  };
}

/** Type syntax for a Forma type an embedded checker inferred; undefined for types with no written form here. */
export function typeToSyntax(type: Type, loc: Loc): SExpr | undefined {
  const sym = (name: string): SExpr => ({ _tag: "Sym", name, loc });
  switch (type._tag) {
    case "TCon": {
      if (/^".*"$/.test(type.name)) return { _tag: "Str", value: JSON.parse(type.name) as string, loc };
      return sym(type.name);
    }
    case "TApp": {
      const con = type.con._tag === "TCon" ? sym(type.con.name) : undefined;
      const args = type.args.map(arg => typeToSyntax(arg, loc));
      if (!con || args.some(arg => !arg)) return undefined;
      return { _tag: "List", items: [con, ...args as SExpr[]], loc };
    }
    case "TRow": {
      const { fields, tail } = flattenRow(type.row);
      if (tail._tag !== "REmpty") return undefined;
      const pairs: [SExpr, SExpr][] = [];
      for (const [label, field] of fields) {
        const syntax = typeToSyntax(field, loc);
        if (!syntax) return undefined;
        pairs.push([sym(label.startsWith(":") ? label : `:${label}`), syntax]);
      }
      return { _tag: "Map", pairs, loc } as SExpr;
    }
    default:
      return undefined;
  }
}

export interface EmbeddedHoleCheck {
  readonly diagnostics: readonly Diagnostic[];
  readonly result?: EmbeddedCheckResult | undefined;
}

/**
 * Check an `Embedded` hole's literal with the host's checker for its
 * language. Without registered checkers the text is accepted unchecked, as a
 * `File` path is without a resolver.
 */
export function checkEmbeddedHole(
  literal: SExpr,
  type: SExpr,
  hole: string,
  environment: ReadonlyMap<string, Type>,
  expected: Type | undefined,
): EmbeddedHoleCheck {
  if (literal._tag !== "Str") return { diagnostics: [] };
  const language = embeddedLanguage(type);
  const languages = activeEmbeddedLanguages();
  if (!languages || language === undefined) return { diagnostics: [] };
  const checker = Object.hasOwn(languages, language) ? languages[language] : undefined;
  if (!checker) {
    return {
      diagnostics: [{
        code: "embedded/unknown-language", severity: "error", loc: literal.loc,
        message: `No checker is registered for embedded language ${JSON.stringify(language)}`,
        help: `Register a checker for ${JSON.stringify(language)} when creating the language, or correct the hole type.`,
        details: { hole, language, registered: Object.keys(languages) },
      }],
    };
  }
  let result: EmbeddedCheckResult;
  try {
    result = checker({ language, text: literal.value, environment, ...(expected ? { expected } : {}) });
  } catch (error) {
    return {
      diagnostics: [{
        code: "embedded/checker-failed", severity: "error", loc: literal.loc,
        message: `The ${language} checker failed: ${error instanceof Error ? error.message : String(error)}`,
        details: { hole, language },
      }],
    };
  }
  const locate = literalLocator(literal);
  const diagnostics = result.diagnostics.map((problem): Diagnostic => {
    const start = locate?.(problem.start), end = locate?.(Math.max(problem.start, problem.end));
    const loc = start && end ? { ...start, end: end.start } : literal.loc;
    return {
      code: problem.code ? `${language}/${problem.code}` : `embedded/${language}`,
      severity: problem.severity, message: problem.message, loc,
      ...(problem.help ? { help: problem.help } : {}),
      details: { hole, language, textStart: problem.start, textEnd: problem.end, ...(locate ? {} : { located: "literal" }) },
    };
  });
  return { diagnostics, result };
}
