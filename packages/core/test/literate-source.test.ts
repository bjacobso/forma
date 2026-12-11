import { describe, expect, it } from "vitest";
import { extractLiterateForma, isMarkdownPath } from "../src/Source.js";
import {
  extractLiterateForma as extractLiterateFormaDirect,
  isMarkdownPath as isMarkdownPathDirect,
} from "../src/source/literate.js";
import { parse, typecheck } from "../src/Engine.js";

describe("isMarkdownPath", () => {
  it("matches .md and .markdown paths case-insensitively", () => {
    expect(isMarkdownPath("rules.md")).toBe(true);
    expect(isMarkdownPath("docs/journey.markdown")).toBe(true);
    expect(isMarkdownPath("README.MD")).toBe(true);
    expect(isMarkdownPath("SPEC.MARKDOWN")).toBe(true);
    expect(isMarkdownPath("policy.forma.md")).toBe(true);
    expect(isMarkdownPath("docs/rules.md?raw=1#section")).toBe(true);

    expect(isMarkdownPath("rules.lisp")).toBe(false);
    expect(isMarkdownPath("rules.forma")).toBe(false);
    expect(isMarkdownPath("rules.ts")).toBe(false);
    expect(isMarkdownPath("rules.md.bak")).toBe(false);
    expect(isMarkdownPath("markdown")).toBe(false);
  });

  it("re-exports the same functions from Source.ts and source/literate.ts", () => {
    expect(extractLiterateForma).toBe(extractLiterateFormaDirect);
    expect(isMarkdownPath).toBe(isMarkdownPathDirect);
  });
});

describe("extractLiterateForma", () => {
  it("extracts multiple forma and lisp blocks while replacing prose with blank lines", () => {
    const md = [
      "# Pricing Rules", // line 1
      "", // line 2
      "Define the base tax rate:", // line 3
      "", // line 4
      "```forma", // line 5
      "(define tax-rate 0.08)", // line 6
      "```", // line 7
      "", // line 8
      "Apply tax to an amount:", // line 9
      "", // line 10
      "```lisp", // line 11
      "(define with-tax (fn [amount]", // line 12
      "  (* amount (+ 1.0 tax-rate))))", // line 13
      "```", // line 14
      "", // line 15
      "Trailing prose.", // line 16
    ].join("\n");

    const extracted = extractLiterateForma(md);
    const lines = extracted.split("\n");
    expect(lines).toHaveLength(16);
    expect(lines[0]).toBe("");
    expect(lines[4]).toBe("");
    expect(lines[5]).toBe("(define tax-rate 0.08)");
    expect(lines[6]).toBe("");
    expect(lines[10]).toBe("");
    expect(lines[11]).toBe("(define with-tax (fn [amount]");
    expect(lines[12]).toBe("  (* amount (+ 1.0 tax-rate))))");
    expect(lines[13]).toBe("");
    expect(lines[15]).toBe("");
  });

  it("skips non-Forma fenced blocks (ts, json, bare) and preserves line count", () => {
    const md = [
      "# Mixed Languages", // 1
      "```ts", // 2
      "export const x: number = 1;", // 3
      "```", // 4
      "```json", // 5
      '{ "ok": true }', // 6
      "```", // 7
      "```", // 8
      "(not-extracted)", // 9
      "```", // 10
      "````markdown", // 11
      "```forma", // 12 (nested inside non-Forma 4-backtick fence)
      "(define nested-ignored 1)", // 13
      "```", // 14
      "````", // 15
      "```forma", // 16
      "(define kept 42)", // 17
      "```", // 18
    ].join("\n");

    const extracted = extractLiterateForma(md);
    const lines = extracted.split("\n");
    expect(lines).toHaveLength(18);
    for (let i = 0; i < lines.length; i++) {
      if (i === 16) {
        expect(lines[i]).toBe("(define kept 42)");
      } else {
        expect(lines[i]).toBe("");
      }
    }
  });

  it("handles CRLF line endings with 1:1 line count and no stray carriage returns", () => {
    const md = [
      "# CRLF Doc", // 1
      "```forma", // 2
      "(define a 1)", // 3
      "(define b (+ a 2))", // 4
      "```", // 5
      "Done.", // 6
    ].join("\r\n");

    const extracted = extractLiterateForma(md);
    expect(extracted).not.toContain("\r");
    const lines = extracted.split("\n");
    expect(lines).toHaveLength(6);
    expect(lines[2]).toBe("(define a 1)");
    expect(lines[3]).toBe("(define b (+ a 2))");
    expect(lines[0]).toBe("");
    expect(lines[1]).toBe("");
    expect(lines[4]).toBe("");
    expect(lines[5]).toBe("");
  });

  it("supports tilde fences (3+ chars) and longer backtick fences", () => {
    const md = [
      "~~~forma", // 1
      "(define t1 1)", // 2
      "~~~", // 3
      "", // 4
      "~~~~lisp", // 5
      ";;; ~~~ inside a 4-tilde fence does not close it", // 6
      "~~~", // 7
      "(define t2 2)", // 8
      "~~~~", // 9
      "", // 10
      "````forma", // 11
      "(define bt 3)", // 12
      "````", // 13
    ].join("\n");

    const extracted = extractLiterateForma(md);
    const lines = extracted.split("\n");
    expect(lines).toHaveLength(13);
    expect(lines[1]).toBe("(define t1 1)");
    expect(lines[5]).toBe(";;; ~~~ inside a 4-tilde fence does not close it");
    expect(lines[6]).toBe("~~~");
    expect(lines[7]).toBe("(define t2 2)");
    expect(lines[11]).toBe("(define bt 3)");
  });

  it("handles info strings with trailing metadata, case-insensitivity, opt-outs, and custom languages", () => {
    const md = [
      '```forma title="rules" linenums', // 1
      "(define r1 1)", // 2
      "```", // 3
      '```FORMA id="upper"', // 4
      "(define r2 2)", // 5
      "```", // 6
      "```Lisp", // 7
      "(define r3 3)", // 8
      "```", // 9
      "```forma ignore", // 10
      "(this is ignored)", // 11
      "```", // 12
      "```forma no-check", // 13
      "(also ignored)", // 14
      "```", // 15
      "```forma skip", // 16
      "(skipped)", // 17
      "```", // 18
      "Inline ```forma``` on a prose line is not a fence.", // 19
      "(define prose-after-inline 99)", // 20
    ].join("\n");

    const defaultLines = extractLiterateForma(md).split("\n");
    expect(defaultLines).toHaveLength(20);
    expect(defaultLines[1]).toBe("(define r1 1)");
    expect(defaultLines[4]).toBe("(define r2 2)");
    expect(defaultLines[7]).toBe("(define r3 3)");
    expect(defaultLines[10]).toBe("");
    expect(defaultLines[13]).toBe("");
    expect(defaultLines[16]).toBe("");
    expect(defaultLines[18]).toBe("");
    expect(defaultLines[19]).toBe("");

    const formaOnlyLines = extractLiterateForma(md, { languages: ["FORMA"] }).split("\n");
    expect(formaOnlyLines).toHaveLength(20);
    expect(formaOnlyLines[1]).toBe("(define r1 1)");
    expect(formaOnlyLines[4]).toBe("(define r2 2)");
    expect(formaOnlyLines[7]).toBe("");
  });

  it("handles unclosed fences cleanly", () => {
    const unclosedForma = [
      "# Unclosed Forma", // 1
      "```forma", // 2
      "(define x 1)", // 3
      "(+ x 2)", // 4
    ].join("\n");

    expect(extractLiterateForma(unclosedForma).split("\n")).toEqual([
      "",
      "",
      "(define x 1)",
      "(+ x 2)",
    ]);

    const unclosedTs = [
      "# Unclosed TS", // 1
      "```ts", // 2
      "const x = 1;", // 3
      "```forma", // 4
      "(define y 2)", // 5
    ].join("\n");

    expect(extractLiterateForma(unclosedTs).split("\n")).toEqual([
      "",
      "",
      "",
      "",
      "",
    ]);
  });

  it("preserves exact 1:1 line and column spans in end-to-end Forma parse and typecheck diagnostics", async () => {
    const mdWithTypeError = [
      "# Journey Spec", // line 1
      "", // line 2
      "First block defines a helper:", // line 3
      "", // line 4
      '```forma title="helpers"', // line 5
      "(define base 10)", // line 6
      "```", // line 7
      "", // line 8
      "Non-Forma context:", // line 9
      "", // line 10
      "```json", // line 11
      '{"env": "test"}', // line 12
      "```", // line 13
      "", // line 14
      "Second block contains a deliberate type error:", // line 15
      "", // line 16
      "~~~lisp", // line 17
      "  (+ base \"oops\")", // line 18: "\"oops\"" starts at column 11
      "~~~", // line 19
    ].join("\n");

    const source = extractLiterateForma(mdWithTypeError);
    const checked = await typecheck({ source, sourceId: "journey.md" });
    const errors = checked.diagnostics.filter((d) => d.severity === "error");
    expect(errors.length).toBeGreaterThan(0);

    const err = errors[0]!;
    expect(err.span).toBeDefined();
    expect(err.span?.startLine).toBe(18);
    // Line 18 is `  (+ base "oops")`:
    // col 1-2: "  ", col 3: "(", col 4: "+", col 5: " ", col 6-9: "base", col 10: " ", col 11: '"'
    expect(err.span?.startColumn).toBe(11);

    const mdWithParseError = [
      "# Broken Syntax", // line 1
      "", // line 2
      "```forma", // line 3
      "    (define broken (+ 1 2)", // line 4: unclosed list starts at column 5
      "```", // line 5
    ].join("\n");

    const parsed = parse({ source: extractLiterateForma(mdWithParseError), sourceId: "broken.md" });
    const parseErrors = parsed.diagnostics.filter((d) => d.severity === "error");
    expect(parseErrors.length).toBeGreaterThan(0);
    expect(parseErrors[0]!.span?.startLine).toBe(4);
    expect(parseErrors[0]!.span?.startColumn).toBe(5);
  });
});
