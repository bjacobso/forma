/**
 * Liquid checker for `(Embedded "liquid" String)` holes (experimental).
 * Wraps effect-liquid's parser, checker, and analysis. effect-liquid's parse,
 * check, and analyze Effects need no services and are built from
 * `Effect.sync`/`Effect.gen` without async boundaries, so `Effect.runSync`
 * completes them on the calling stack in Node and in browsers.
 */
import { Effect, Result } from "effect";
import * as Analyze from "effect-liquid/Analyze";
import * as Check from "effect-liquid/Check";
import * as Parser from "effect-liquid/Parser";
import * as Liquid from "effect-liquid/Type";
import type { EmbeddedDiagnostic, EmbeddedLanguageChecker } from "@forma-language/core/source";
import { flattenRow, type Type } from "@forma-language/core/type";

/** Forma types with no Liquid counterpart, by the path that holds them. */
type Unmapped = Map<string, string>;

const quoted = /^"(?:[^"\\]|\\.)*"$/;

/**
 * Map a Forma type to the Liquid checker's type. Types Liquid cannot represent
 * faithfully (dates, durations, bytes, functions, open records, `Any`) are
 * recorded in `unmapped` and become Liquid `Unknown`; reading one is an error.
 */
export function liquidType(type: Type, path: string, unmapped: Unmapped): Liquid.Type {
  const reject = (shown: string): Liquid.Type => {
    unmapped.set(path, shown);
    return Liquid.unknown;
  };
  switch (type._tag) {
    case "TCon":
      if (type.name === "String") return Liquid.string;
      // Liquid has one number type; Int and Float both read as numbers.
      if (type.name === "Int" || type.name === "Float") return Liquid.number;
      if (type.name === "Bool") return Liquid.boolean;
      if (type.name === "Null") return Liquid.nil;
      if (quoted.test(type.name)) return Liquid.literal(JSON.parse(type.name) as string);
      return reject(type.name);
    case "TApp": {
      const con = type.con._tag === "TCon" ? type.con.name : "";
      const [first, second] = type.args;
      if (con === "List" && first) return Liquid.array(liquidType(first, `${path}[]`, unmapped));
      // None is nil at run time, so an Option reads as possibly nil.
      if (con === "Option" && first) return Liquid.union(liquidType(first, path, unmapped), Liquid.nil);
      if (con === "Union") return Liquid.union(...type.args.map(member => liquidType(member, path, unmapped)));
      if (con === "Map" && first?._tag === "TCon" && first.name === "String" && second)
        return Liquid.record({}, liquidType(second, `${path}[]`, unmapped));
      return reject(con || "a type application");
    }
    case "TRow": {
      const { fields, tail } = flattenRow(type.row);
      if (tail._tag !== "REmpty") return reject("an open record");
      return Liquid.record(Object.fromEntries([...fields].map(([label, field]) => {
        const key = label.replace(/^:/, "");
        return [key, liquidType(field, path ? `${path}.${key}` : key, unmapped)];
      })));
    }
    default:
      return reject(type._tag === "TFun" || type._tag === "TVariadic" ? "a function" : "this type");
  }
}

const startsPath = (path: string, prefix: string) =>
  path === prefix || path.startsWith(`${prefix}.`) || path.startsWith(`${prefix}[`);

/** Check Liquid text against the hole's environment. A template always renders a String. */
export const checkLiquid: EmbeddedLanguageChecker = ({ text, environment, expected }) => {
  const diagnostics: EmbeddedDiagnostic[] = [];
  if (expected && !(expected._tag === "TCon" && (expected.name === "String" || expected.name === "Any")))
    diagnostics.push({ severity: "error", code: "result-type", message: "A Liquid template renders a String; this slot expects another type", start: 0, end: text.length });
  const parsed = Effect.runSync(Effect.result(Parser.parse(text)));
  if (Result.isFailure(parsed)) {
    const { message, span } = parsed.failure;
    return { diagnostics: [...diagnostics, { severity: "error", code: "parse", message, start: span.start, end: Math.max(span.end, span.start + 1) }] };
  }
  const document = parsed.success;
  const unmapped: Unmapped = new Map();
  const contract = Liquid.record(Object.fromEntries([...environment].map(([name, type]) => [name, liquidType(type, name, unmapped)])));
  const checked = Effect.runSync(Check.check(document, contract));
  const analysis = Effect.runSync(Analyze.analyze(document));
  const blocked = new Set<string>();
  for (const occurrence of analysis.occurrences) {
    if (!occurrence.external) continue;
    for (const [path, shown] of unmapped) {
      if (!startsPath(occurrence.path, path)) continue;
      blocked.add(`${occurrence.span.start}:${occurrence.span.end}`);
      diagnostics.push({
        severity: "error", code: "unmapped-type", start: occurrence.span.start, end: occurrence.span.end,
        message: `${path} has Forma type ${shown}, which has no Liquid equivalent`,
        help: "Expose a String or number field instead, or format the value before it reaches the template.",
      });
    }
  }
  const specific = checked.diagnostics.filter(problem => problem.code !== "UnknownCoverage");
  for (const problem of checked.diagnostics) {
    // A coverage gap caused by a reported problem, such as an unknown
    // property, or by an unmapped type adds nothing to that report.
    if (problem.code === "UnknownCoverage" && (blocked.has(`${problem.span.start}:${problem.span.end}`)
      || specific.some(other => other.span.start >= problem.span.start && other.span.end <= problem.span.end))) continue;
    diagnostics.push({ severity: problem.severity, code: problem.code, message: problem.message, start: problem.span.start, end: problem.span.end });
  }
  return { diagnostics, type: { _tag: "TCon", name: "String" }, paths: analysis.externalPaths };
};

/** Register with `createLanguage({ embeddedLanguages })` or a session's `embeddedLanguages`. */
export const liquidLanguages = { liquid: checkLiquid } as const;
