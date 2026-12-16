import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { bootstrapFromSources, elaborateProgram } from "@forma-language/core/descriptor";
import { readFormaManifest } from "@forma-language/core/node";
import { withEmbeddedLanguages } from "@forma-language/core/source";
import { createLanguage } from "@forma-language/host";
import { formaManifest, liquidLanguages, liquidPrelude, preludeSource } from "../src/index.js";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const shifts = readFileSync(new URL("./fixtures/shifts.lisp", import.meta.url), "utf8");
const prelude = bootstrapFromSources(preludeSource, shifts);
const check = (source: string) => withEmbeddedLanguages(liquidLanguages, () => elaborateProgram(source, { prelude }));
const found = (source: string, result: ReturnType<typeof check>) =>
  result.diagnostics.map(d => [d.code, d.message, source.slice(d.span!.startOffset, d.span!.endOffset)]);

describe("@forma-language/prelude-liquid", () => {
  test("package.json#forma matches manifest and embedded prelude source", () => {
    expect(readFormaManifest(packageDir)).toEqual(formaManifest);
    expect(preludeSource).toBe(readFileSync(new URL("../src/prelude.lisp", import.meta.url), "utf8"));
    expect(liquidPrelude.sources["liquid.lisp"]).toBe(preludeSource);
  });

  test("a valid template passes and its IR records the paths it reads", () => {
    const result = check('(reminder before-shift "Hi {{ worker.name }}, you work {{ shift.hours }}h at {{ shift.site }}.")');
    expect(result.diagnostics).toEqual([]);
    expect(result.declarations[0]!.payload).toEqual({
      kind: "Reminder", name: "before-shift",
      body: { text: "Hi {{ worker.name }}, you work {{ shift.hours }}h at {{ shift.site }}.", reads: ["worker.name", "shift.hours", "shift.site"] },
    });
  });

  test("an unknown path is reported at its line and column inside the string", () => {
    const source = '(reminder before-shift\n  "Hi {{ worker.name }},\n   see you at {{ shift.sit }}.")';
    const result = check(source);
    expect(found(source, result)).toEqual([["liquid/UnknownProperty", "Unknown property 'sit'", "sit"]]);
    expect(result.diagnostics[0]!.span).toMatchObject({ startLine: 3, startColumn: 24, endLine: 3, endColumn: 27 });
  });

  test("a filter given the wrong type is a type mismatch", () => {
    const source = '(reminder pay "Total: {{ worker.name | plus: 1 }}")';
    expect(found(source, check(source))).toEqual([["liquid/FilterInput", "'plus' expects number", "worker.name"]]);
  });

  test("spans stay exact across escaped quotes", () => {
    const source = String.raw`(reminder late "{% if shift.hours > \"8\" %}Long shift{% endif %}")`;
    expect(found(source, check(source))).toEqual([["liquid/InvalidComparison", "Comparison requires compatible strings or numbers", String.raw`shift.hours > \"8\"`]]);
  });

  test("an Option field reads as possibly absent", () => {
    const source = '(reminder note "{{ shift.note | upcase }}")';
    expect(found(source, check(source))).toEqual([["liquid/OptionalValue", "'shift.note' may be absent", "shift.note"]]);
  });

  test("a Forma type with no Liquid equivalent is rejected where it is read", () => {
    const source = '(reminder start "Starts {{ shift.starts }}")';
    expect(found(source, check(source))).toEqual([["liquid/unmapped-type", "shift.starts has Forma type DateTime, which has no Liquid equivalent", "shift.starts"]]);
  });

  test("a slot expecting a non-String type rejects a template", () => {
    const source = '(banner "{{ shift.site }}")';
    expect(found(source, check(source))[0]?.[0]).toBe("liquid/result-type");
  });

  test("parse errors point into the template", () => {
    const source = '(reminder broken "Hi {{ worker.name ")';
    expect(found(source, check(source))).toEqual([["liquid/parse", "Unclosed output", "{{ worker.name "]]);
  });

  // Recorded behavior, not a goal: effect-liquid does not narrow equality
  // against literal unions, so this typo passes. Forma's own (Expr T) path
  // rejects the same comparison.
  test("a comparison with a value the enum never has is not caught", () => {
    expect(check(String.raw`(reminder night "{% if shift.kind == \"nights\" %}Night shift{% endif %}")`).diagnostics).toEqual([]);
  });

  test("createLanguage registers the checker for a host", async () => {
    const language = await createLanguage({ preludes: [{ id: "liquid.lisp", source: preludeSource }, { id: "shifts.lisp", source: shifts }], embeddedLanguages: liquidLanguages });
    try {
      const source = '(reminder before-shift "Hi {{ worker.nmae }}")';
      const checked = await language.check(source, { sourceId: "main.lisp" });
      expect(checked.diagnostics.map(d => [d.code, source.slice(d.span!.startOffset, d.span!.endOffset)])).toEqual([["liquid/UnknownProperty", "nmae"]]);
    } finally {
      await language.close();
    }
  });
});
