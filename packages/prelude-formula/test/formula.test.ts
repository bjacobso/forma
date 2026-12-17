import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { bootstrapFromSources, elaborateProgram, SimpleSemanticEnvironment } from "@forma-language/core/descriptor";
import { readFormaManifest } from "@forma-language/core/node";
import { withEmbeddedLanguages } from "@forma-language/core/source";
import { formaManifest, formulaLanguages, formulaPrelude, preludeSource } from "../src/index.js";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const payroll = readFileSync(new URL("./fixtures/payroll.lisp", import.meta.url), "utf8");
const prelude = bootstrapFromSources(preludeSource, payroll);
const check = (source: string, semanticEnv?: SimpleSemanticEnvironment) =>
  withEmbeddedLanguages(formulaLanguages, () => elaborateProgram(source, { prelude, ...(semanticEnv ? { semanticEnv } : {}) }));
const found = (source: string, result: ReturnType<typeof check>) =>
  result.diagnostics.map(d => [d.code, d.message, source.slice(d.span!.startOffset, d.span!.endOffset)]);

describe("@forma-language/prelude-formula", () => {
  test("package.json#forma matches manifest and embedded prelude source", () => {
    expect(readFormaManifest(packageDir)).toEqual(formaManifest);
    expect(preludeSource).toBe(readFileSync(new URL("../src/prelude.lisp", import.meta.url), "utf8"));
    expect(formulaPrelude.sources["formula.lisp"]).toBe(preludeSource);
  });

  test("a valid formula passes, binds its result type, and records the fields it reads", () => {
    const env = new SimpleSemanticEnvironment();
    const result = check('(computed pay "=[shift.hours]*[shift.rate]")', env);
    expect(result.diagnostics).toEqual([]);
    expect(env.getBindingType("pay")).toEqual({ _tag: "TCon", name: "Float" });
    expect(result.declarations[0]!.payload).toEqual({ kind: "Computed", name: "pay", formula: { text: "=[shift.hours]*[shift.rate]", reads: ["shift.hours", "shift.rate"] } });
  });

  test("the inferred result type flows to a downstream Forma expression", () => {
    expect(check('(computed pay "=[shift.hours]*[shift.rate]") (alert-when (> pay 100.0))').diagnostics).toEqual([]);
    const source = '(computed label "=[shift.site]&\\" site\\"") (alert-when (> label 100.0))';
    expect(found(source, check(source))).toEqual([["elaborate/hole-type", "Argument 1 to >: Expected Int or Float, found String", "label"]]);
  });

  test("an unknown field is reported at the reference", () => {
    const source = '(computed pay\n  "=[shift.hours]*[shift.rat]")';
    const result = check(source);
    expect(found(source, result)).toEqual([["formula/unknown-field", "Unknown field shift.rat", "[shift.rat]"]]);
    expect(result.diagnostics[0]!.span).toMatchObject({ startLine: 2, startColumn: 19 });
  });

  test("a Bool slot rejects a numeric formula", () => {
    const source = '(visible-when "=[shift.hours]*2")';
    expect(found(source, check(source))).toEqual([["formula/result-type", "This formula produces Float; the slot expects Bool", "=[shift.hours]*2"]]);
  });

  test("a formula without a single result category is rejected", () => {
    const source = '(computed mixed "=IF([shift.hours]>8,1,\\"long\\")")';
    expect(found(source, check(source))[0]?.[0]).toBe("formula/result-type");
  });

  test("a Forma type with no formula equivalent is rejected where it is read", () => {
    const source = '(computed starts "=[shift.starts]+1")';
    expect(found(source, check(source))).toEqual([["formula/unmapped-type", "shift.starts has Forma type DateTime, which has no formula equivalent", "[shift.starts]"]]);
  });

  test("parse errors point into the formula", () => {
    const source = '(visible-when "=[shift.hours]>")';
    expect(found(source, check(source))).toEqual([["formula/parse", "Expected expression", ">"]]);
  });

  // Recorded behavior, not a goal: a literal union is Text to a formula.
  test("a comparison with a value the enum never has is not caught", () => {
    expect(check('(visible-when "=[shift.kind]=\\"nights\\"")').diagnostics).toEqual([]);
  });
});
