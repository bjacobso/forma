import { describe, expect, test } from "vitest";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { elaborateProgram } from "../src/descriptor/elaborate.js";
import { SimpleSemanticEnvironment } from "../src/descriptor/SemanticEnvironment.js";
import { withEmbeddedLanguages, type EmbeddedLanguageChecker } from "../src/source/embedded.js";
import type { Type } from "../src/type/types.js";

// A toy language for the core mechanism: `{name}` reads a name; `#n` is an Int result.
const seen: { environment?: ReadonlyMap<string, Type>; expected?: Type | undefined }[] = [];
const toy: EmbeddedLanguageChecker = ({ text, environment, expected }) => {
  seen.push({ environment, expected });
  const diagnostics = [...text.matchAll(/\{([a-z.]+)\}/g)].flatMap(match => {
    const root = match[1]!.split(".")[0]!;
    return environment.has(root) ? [] : [{ severity: "error" as const, code: "unknown-name", message: `Unknown name ${root}`, start: match.index! + 1, end: match.index! + 1 + match[1]!.length }];
  });
  const type: Type = text.startsWith("#") ? { _tag: "TCon", name: "Int" } : { _tag: "TCon", name: "String" };
  return { diagnostics, type, paths: [...text.matchAll(/\{([a-z.]+)\}/g)].map(m => m[1]!) };
};

const prelude = bootstrapFromSources("", `
  (type Shift {:kind (Union "day" "night") :hours Int})
  (type NoteIR {:kind "Note" :paths (List String)})
  (form (note body)
    :types {:body (Embedded "toy" String)}
    :scope {:body (fn [holes] {:shift (quote Shift)})}
    :ir NoteIR
    {:kind "Note" :paths (embedded/paths :body)})
  (type ValueIR {:kind "Value" :name Symbol})
  (form (value name body)
    :types {:name (Declares Value) :body (Embedded "toy")}
    :type (fn [holes] (embedded/type :body))
    :ir ValueIR
    {:kind "Value" :name name})
  (type GuardIR {:kind "Guard"})
  (form (guard condition) :types {:condition (Expr Bool)} :ir GuardIR {:kind "Guard"})
`);

const check = (source: string, semanticEnv?: SimpleSemanticEnvironment) =>
  withEmbeddedLanguages({ toy }, () => elaborateProgram(source, { prelude, ...(semanticEnv ? { semanticEnv } : {}) }));
const at = (source: string, d: { span?: { startOffset: number; endOffset: number } | undefined }) =>
  source.slice(d.span!.startOffset, d.span!.endOffset);

describe("Embedded holes", () => {
  test("hands the scope and expected type to the checker and accepts valid text", () => {
    seen.length = 0;
    const result = check('(note "Hello {shift.kind}")');
    expect(result.diagnostics).toEqual([]);
    expect(seen[0]!.environment!.get("shift")!._tag).toBe("TRow");
    expect(seen[0]!.expected).toEqual({ _tag: "TCon", name: "String" });
    expect(result.declarations[0]!.payload).toMatchObject({ paths: ["shift.kind"] });
  });

  test("reports checker diagnostics inside the string literal", () => {
    const source = '(note\n  "Shift {shift.kind}\n   ends {sihft.hours}")';
    const [d, ...rest] = check(source).diagnostics;
    expect(rest).toEqual([]);
    expect(d!.code).toBe("toy/unknown-name");
    expect(at(source, d!)).toBe("sihft.hours");
    expect(d!.span).toMatchObject({ startLine: 3, startColumn: 10, endLine: 3, endColumn: 21 });
  });

  test("maps offsets across escapes", () => {
    const source = String.raw`(note "say \"hi\"\n{nme}")`;
    const [d] = check(source).diagnostics;
    expect(at(source, d!)).toBe("nme");
  });

  test("an inferred result type flows to the declared name and downstream checks", () => {
    const env = new SimpleSemanticEnvironment();
    expect(check('(value total "#1")', env).diagnostics).toEqual([]);
    expect(env.getBindingType("total")).toEqual({ _tag: "TCon", name: "Int" });
    expect(check('(value total "#1") (guard (> total 3))').diagnostics).toEqual([]);
    const mismatch = check('(value total "plain text") (guard (> total 3))').diagnostics;
    expect(mismatch.length).toBeGreaterThan(0);
  });

  test("names an unregistered language and leaves text unchecked without checkers", () => {
    const result = withEmbeddedLanguages({ other: toy }, () => elaborateProgram('(note "{nope}")', { prelude }));
    expect(result.diagnostics.map(d => d.code)).toEqual(["embedded/unknown-language"]);
    expect(elaborateProgram('(note "{nope}")', { prelude }).diagnostics).toEqual([]);
  });
});

describe("Embedded hole spans", () => {
  test("a literal mixing escaped and literal newlines falls back to the whole literal", () => {
    const source = '(note "line one\\n{nme}\nline three")';
    const [d] = check(source).diagnostics;
    expect(at(source, d!)).toBe('"line one\\n{nme}\nline three"');
    expect(d!.details).toMatchObject({ located: "literal", textStart: 10 });
  });
});
