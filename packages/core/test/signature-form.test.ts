import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import { typecheck } from "../src/Engine.js";
import { formatLispSource } from "../src/Formatter.js";
import * as Mechanics from "../src/Mechanics.js";
import { parse, toSExprMany, type SExpr } from "../src/Reader.js";

const read = (source: string) => toSExprMany(parse(source).redTree);
const heads = (forms: readonly SExpr[]) => forms.map((form) => (form._tag === "List" && form.items[0]?._tag === "Sym" ? form.items[0].name : undefined));

describe("(signature name Type)", () => {
  test("reads as the declaration `(: name Type)` and keeps the author's span", () => {
    const source = "(signature inc (-> Int Int))";
    const [form] = read(source);
    expect(heads([form!])).toEqual([":"]);
    const head = (form as Extract<SExpr, { _tag: "List" }>).items[0]!;
    expect(source.slice(head.loc.start, head.loc.end)).toBe("signature");
  });

  test.each([
    ["a keyword subject belongs to a prelude form", '(signature :profile/value "Value")'],
    ["a non-symbol subject is not a declaration", "(signature {} (Map String Int))"],
    ["another arity is not a declaration", "(signature inc)"],
  ])("%s", (_, source) => {
    expect(heads(read(source))).toEqual(["signature"]);
  });

  test("both spellings check a definition against its declared type", () => {
    for (const head of ["signature", ":"]) {
      const ok = typecheck({ sourceId: "ok.lisp", source: `(${head} inc (-> Int Int)) (define inc [n] (+ n 1)) (inc 1)` });
      expect(ok.diagnostics).toEqual([]);
      const bad = typecheck({ sourceId: "bad.lisp", source: `(${head} n Int) (define n "no")` });
      expect(bad.diagnostics.map((d) => [d.code, d.message])).toEqual([["typecheck/type-mismatch", "Expected Int, found String"]]);
    }
  });

  test("a mismatch points at the type in the signature declaration", () => {
    const source = '(signature n Int)\n(define n "no")';
    const [diagnostic] = typecheck({ sourceId: "at.lisp", source }).diagnostics;
    const span = diagnostic!.related![0]!.span!;
    expect(source.slice(span.startOffset, span.endOffset)).toBe("Int");
  });

  test("service members and operations generate the same Effect TypeScript under both spellings", () => {
    const program = (head: string) =>
      `(error Missing {:id Int})\n(service Stock (${head} available (-> Int (Effect Bool [Missing]))))\n` +
      `(${head} can-ship (-> Int (Effect Bool [Missing] [Stock.available])))\n(define can-ship [id] (Stock.available id))\n`;
    const generated = Mechanics.generateEffectProgram(program("signature"));
    expect(generated.diagnostics).toEqual([]);
    expect(generated.code).toContain("canShip");
    expect(generated.code).toBe(Mechanics.generateEffectProgram(program(":")).code);
  });

  test("the formatter keeps the spelling the author wrote", () => {
    const source = "(signature inc (-> Int Int))\n(: dec (-> Int Int))\n(define zero (: 0 Int))\n";
    expect(Effect.runSync(formatLispSource(source))).toBe(source);
  });
});
