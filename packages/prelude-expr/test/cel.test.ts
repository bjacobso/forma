import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { bootstrapFromSources, elaborateProgram } from "@forma-language/core/descriptor";
import { readFormaManifest } from "@forma-language/core/node";
import { withEmbeddedLanguages } from "@forma-language/core/source";
import { celLanguages, celPrelude, formaManifest, preludeSource } from "../src/index.js";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const rota = readFileSync(new URL("./fixtures/rota.lisp", import.meta.url), "utf8");
const prelude = bootstrapFromSources(preludeSource, rota);
const check = (source: string) => withEmbeddedLanguages(celLanguages, () => elaborateProgram(source, { prelude }));
const found = (source: string, result: ReturnType<typeof check>) =>
  result.diagnostics.map(d => [d.code, d.message, source.slice(d.span!.startOffset, d.span!.endOffset)]);

describe("@forma-language/prelude-expr", () => {
  test("package.json#forma matches manifest and embedded prelude source", () => {
    expect(readFormaManifest(packageDir)).toEqual(formaManifest);
    expect(preludeSource).toBe(readFileSync(new URL("../src/prelude.lisp", import.meta.url), "utf8"));
    expect(celPrelude.sources["cel.lisp"]).toBe(preludeSource);
  });

  test("a valid rule passes and records the paths it reads", () => {
    const result = check(String.raw`(rule long-night "shift.hours > 8 && shift.kind == \"night\" && \"remote\" in shift.tags")`);
    expect(result.diagnostics).toEqual([]);
    expect(result.declarations[0]!.payload).toMatchObject({ when: { reads: ["shift.hours", "shift.kind", "shift.tags"] } });
  });

  test("an unknown property and a type mismatch are reported in the expression", () => {
    const unknown = '(rule typo "shift.hourz > 8")';
    const [code, message, at] = found(unknown, check(unknown))[0]!;
    expect([code, at]).toEqual(["cel/type", "shift.hourz"]);
    expect(message).toMatch(/^Unknown property "hourz"/);
    const mismatch = '(rule mismatch "shift.site > 8")';
    expect(found(mismatch, check(mismatch))).toEqual([["cel/type", 'Cannot compare string and number with ">"', "shift.site > 8"]]);
  });

  test("a Bool slot rejects a numeric expression", () => {
    const source = '(rule double "shift.hours * 2")';
    expect(found(source, check(source))).toEqual([["cel/result-type", "This expression produces Float; the slot expects Bool", "shift.hours * 2"]]);
  });

  test("a Forma type with no CEL equivalent is rejected where it is read", () => {
    const source = '(rule dated "shift.starts != null")';
    expect(found(source, check(source))).toEqual([["cel/unmapped-type", "shift.starts has Forma type DateTime, which has no CEL equivalent here", "shift.starts"]]);
  });

  // Recorded behavior, not a goal: the literal union reaches effect-expr as
  // "day" | "night", but equality is not checked against it.
  test("a comparison with a value the enum never has is not caught", () => {
    expect(check(String.raw`(rule typo "shift.kind == \"nights\"")`).diagnostics).toEqual([]);
  });
});
