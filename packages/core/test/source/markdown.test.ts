import { describe, expect, it } from "vitest";
import {
  extractMarkdownBlocks,
  extractMarkdownProgram,
  isMarkdownPath,
  markdownPositionToVirtualOffset,
  remapMarkdownDiagnostic,
  remapMarkdownDiagnostics,
  remapMarkdownOffset,
  remapMarkdownSpan,
  spliceMarkdownBlocks,
} from "../../src/Source.js";
import {
  ModuleError,
  ModuleRuntime,
  checkModuleGraph,
  resolveModuleGraph,
  sourceModuleResolver,
} from "../../src/Modules.js";
import { parse } from "../../src/Reader.js";
import type { Diagnostic } from "../../src/Diagnostic.js";

describe("isMarkdownPath", () => {
  it("recognizes .md, .markdown, and .forma.md paths case-insensitively", () => {
    expect(isMarkdownPath("ontology.md")).toBe(true);
    expect(isMarkdownPath("docs/hr/policy.forma.md")).toBe(true);
    expect(isMarkdownPath("spec.markdown")).toBe(true);
    expect(isMarkdownPath("README.MD")).toBe(true);
    expect(isMarkdownPath("DOMAIN.FORMA.MD")).toBe(true);

    expect(isMarkdownPath("main.lisp")).toBe(false);
    expect(isMarkdownPath("module.ts")).toBe(false);
    expect(isMarkdownPath("notes.md.bak")).toBe(false);
    expect(isMarkdownPath("markdown")).toBe(false);
  });
});

describe("extractMarkdownBlocks", () => {
  it("extracts forma/lisp backtick & tilde fences, skips non-Forma & opt-out fences, and captures headings/prose", () => {
    const md = [
      "---",
      "title: Order Domain",
      "module: orders",
      "---",
      "",
      "# Order Domain",
      "",
      "Orders start in draft and transition through fulfillment.",
      "",
      "```json",
      '{"example": true}',
      "```",
      "",
      "## Core Types",
      "",
      "The `OrderStatus` union represents every lifecycle state.",
      "",
      "```forma",
      "(type OrderStatus (Union Draft Paid Shipped))",
      "```",
      "",
      "An illustrative snippet that should be ignored:",
      "",
      "```forma ignore",
      "(this is intentionally invalid",
      "```",
      "",
      "```lisp no-check",
      "(+ 1 \"nope\")",
      "```",
      "",
      "```forma skip",
      "(unbound-sym)",
      "```",
      "",
      "```sh",
      "# Shell comment should not become a Markdown heading",
      "echo hello",
      "```",
      "",
      "Inline code like ```forma``` on a prose line is not a fence.",
      "",
      "~~~lisp",
      "(define tax-rate 0.08)",
      "(define (with-tax amount)",
      "  (* amount (+ 1.0 tax-rate)))",
      "~~~",
      "",
    ].join("\n");

    const blocks = extractMarkdownBlocks(md, "orders.md");
    expect(blocks).toHaveLength(2);

    const b0 = blocks[0]!;
    expect(b0.blockIndex).toBe(0);
    expect(b0.language).toBe("forma");
    expect(b0.fenceChar).toBe("`");
    expect(b0.fenceLength).toBe(3);
    expect(b0.code).toBe("(type OrderStatus (Union Draft Paid Shipped))");
    expect(b0.heading).toBe("Core Types");
    expect(b0.headingLevel).toBe(2);
    expect(b0.prose).toBe("The `OrderStatus` union represents every lifecycle state.");
    expect(b0.origin).toEqual({
      kind: "markdown-fence",
      fileId: "orders.md",
      blockIndex: 0,
      blockStartOffset: b0.contentStartOffset,
      blockStartLine: 19,
      blockStartColumn: 1,
    });
    expect(md.slice(b0.contentStartOffset, b0.contentEndOffset)).toBe(b0.code);

    const b1 = blocks[1]!;
    expect(b1.blockIndex).toBe(1);
    expect(b1.language).toBe("lisp");
    expect(b1.fenceChar).toBe("~");
    expect(b1.fenceLength).toBe(3);
    expect(b1.heading).toBe("Core Types");
    expect(b1.headingLevel).toBe(2);
    expect(b1.prose).toBe("Inline code like ```forma``` on a prose line is not a fence.");
    expect(b1.contentStartLine).toBe(44);
    expect(b1.contentStartColumn).toBe(1);
    expect(b1.code).toBe("(define tax-rate 0.08)\n(define (with-tax amount)\n  (* amount (+ 1.0 tax-rate)))");
    expect(md.slice(b1.contentStartOffset, b1.contentEndOffset)).toBe(b1.code);
  });

  it("preserves CRLF line endings, indentation, and empty fences", () => {
    const md = [
      "# Indented CRLF",
      "",
      "  ```FORMA",
      "  (define a 1)",
      "  (define b 2)",
      "  ```",
      "",
      "```forma",
      "```",
      "",
    ].join("\r\n");

    const blocks = extractMarkdownBlocks(md, "crlf.md");
    expect(blocks).toHaveLength(2);

    expect(blocks[0]!.language).toBe("forma");
    expect(blocks[0]!.fenceIndent).toBe("  ");
    expect(blocks[0]!.code).toBe("  (define a 1)\r\n  (define b 2)");
    expect(blocks[0]!.contentStartLine).toBe(4);
    expect(md.slice(blocks[0]!.contentStartOffset, blocks[0]!.contentEndOffset)).toBe(blocks[0]!.code);

    expect(blocks[1]!.code).toBe("");
    expect(blocks[1]!.contentStartOffset).toBe(blocks[1]!.contentEndOffset);
    expect(blocks[1]!.contentStartLine).toBe(9);
  });
});

describe("extractMarkdownProgram and span/diagnostic remapping", () => {
  it("remaps parse errors in a multi-block .md file to exact 1-based line:col and 0-based offsets", () => {
    const md = [
      "# Multi-Block Spec",
      "",
      "First block is valid:",
      "",
      "```forma",
      "(define ok 42)",
      "```",
      "",
      "Some explanatory prose.",
      "",
      "```lisp",
      "(define broken",
      "  (+ 1 )",
      "```",
    ].join("\n");

    const program = extractMarkdownProgram(md, "spec.md");
    expect(program.blocks).toHaveLength(2);
    expect(program.code).toBe("(define ok 42)\n(define broken\n  (+ 1 )");

    const parsed = parse(program.code);
    expect(parsed.errors.length).toBeGreaterThan(0);

    const err = parsed.errors[0]!;
    const rawDiag: Diagnostic = {
      code: "read/syntax",
      severity: "error",
      phase: "parse",
      message: err.message,
      span: {
        sourceId: "spec.md",
        startOffset: err.loc?.start ?? 0,
        endOffset: err.loc?.end ?? 0,
      },
    };

    const remapped = remapMarkdownDiagnostics(program, [rawDiag])[0]!;
    expect(remapped.span?.sourceId).toBe("spec.md");
    // Error is inside block 1 (which spans lines 12-13 of spec.md)
    expect(remapped.span?.startLine).toBeGreaterThanOrEqual(12);
    expect(remapped.span?.startLine).toBeLessThanOrEqual(13);
  });

  it("remaps spans, related notes, fixes, and repairs while leaving foreign sourceIds untouched", () => {
    const md = [
      "# Math",
      "",
      "```forma",
      "(define a 1)",
      "```",
      "",
      "## Second Block",
      "",
      "```forma",
      "(define b (+ a \"oops\"))",
      "```",
    ].join("\n");

    const program = extractMarkdownProgram(md, "math.md");
    const oopsVirtualStart = program.code.indexOf('"oops"');
    const oopsVirtualEnd = oopsVirtualStart + '"oops"'.length;

    const span = remapMarkdownSpan(program, {
      sourceId: "math.md",
      startOffset: oopsVirtualStart,
      endOffset: oopsVirtualEnd,
    });

    expect(span.sourceId).toBe("math.md");
    expect(span.startLine).toBe(10);
    expect(span.startColumn).toBe(16);
    expect(span.endLine).toBe(10);
    expect(span.endColumn).toBe(22);
    expect(md.slice(span.startOffset, span.endOffset)).toBe('"oops"');

    // Verify reverse mapping from Markdown (line, col) -> virtual offset
    expect(markdownPositionToVirtualOffset(program, 10, 16)).toBe(oopsVirtualStart);
    expect(markdownPositionToVirtualOffset(program, 1, 1)).toBeUndefined(); // heading
    expect(markdownPositionToVirtualOffset(program, 7, 1)).toBeUndefined(); // heading 2

    const aVirtualStart = program.code.indexOf("a 1");
    const diag: Diagnostic = {
      code: "typecheck/type-mismatch",
      severity: "error",
      message: "Expected Int, got String",
      span: { sourceId: "math.md", startOffset: oopsVirtualStart, endOffset: oopsVirtualEnd },
      related: [
        {
          span: { sourceId: "math.md", startOffset: aVirtualStart, endOffset: aVirtualStart + 1 },
          message: "defined here",
        },
        {
          span: { sourceId: "other.lisp", startOffset: 0, endOffset: 5 },
          message: "foreign file span",
        },
      ],
      fix: [
        {
          span: { sourceId: "math.md", startOffset: oopsVirtualStart, endOffset: oopsVirtualEnd },
          newText: "2",
        },
      ],
    };

    const remapped = remapMarkdownDiagnostic(program, diag);
    expect(remapped.span?.startLine).toBe(10);
    expect(remapped.span?.startColumn).toBe(16);
    expect(remapped.related?.[0]?.span.startLine).toBe(4);
    expect(remapped.related?.[0]?.span.startColumn).toBe(9);
    // Foreign file span is untouched
    expect(remapped.related?.[1]?.span).toEqual({ sourceId: "other.lisp", startOffset: 0, endOffset: 5 });
    expect(remapped.fix?.[0]?.span.startLine).toBe(10);
    expect(remapped.fix?.[0]?.span.startColumn).toBe(16);

    // Offset remap helper
    const pos = remapMarkdownOffset(program, oopsVirtualStart);
    expect(pos).toEqual({
      offset: span.startOffset,
      line: 10,
      column: 16,
      blockIndex: 1,
    });
  });
});

describe("spliceMarkdownBlocks", () => {
  it("losslessly replaces specified blocks while preserving all prose, frontmatter, tables, non-Forma fences, and line endings", () => {
    const md = [
      "---",
      "title: Pricing",
      "---",
      "",
      "# Pricing Rules",
      "",
      "| Tier | Discount |",
      "| ---- | -------- |",
      "| Pro  | 10%      |",
      "",
      "```forma",
      "(define   discount   10)",
      "```",
      "",
      "Example JSON payload (must stay verbatim):",
      "",
      "```json",
      '{ "discount": 10 }',
      "```",
      "",
      "Ignored block (must stay verbatim):",
      "",
      "```forma ignore",
      "(define   untouched   true)",
      "```",
      "",
      "~~~lisp",
      "(define   apply-discount   (fn [x] (- x discount)))",
      "~~~",
      "",
    ].join("\n");

    const updated = spliceMarkdownBlocks(md, [
      { blockIndex: 0, code: "(define discount 10)\n" },
      { blockIndex: 1, code: "(define apply-discount\n  (fn [x] (- x discount)))" },
    ]);

    const expected = [
      "---",
      "title: Pricing",
      "---",
      "",
      "# Pricing Rules",
      "",
      "| Tier | Discount |",
      "| ---- | -------- |",
      "| Pro  | 10%      |",
      "",
      "```forma",
      "(define discount 10)",
      "```",
      "",
      "Example JSON payload (must stay verbatim):",
      "",
      "```json",
      '{ "discount": 10 }',
      "```",
      "",
      "Ignored block (must stay verbatim):",
      "",
      "```forma ignore",
      "(define   untouched   true)",
      "```",
      "",
      "~~~lisp",
      "(define apply-discount",
      "  (fn [x] (- x discount)))",
      "~~~",
      "",
    ].join("\n");

    expect(updated).toBe(expected);
  });

  it("preserves CRLF line endings and handles empty-to-nonempty and nonempty-to-empty splices", () => {
    const crlfMd = [
      "# CRLF Doc",
      "",
      "```forma",
      "```",
      "",
      "```forma",
      "(define x 1)",
      "```",
      "",
    ].join("\r\n");

    const updated = spliceMarkdownBlocks(crlfMd, [
      { blockIndex: 0, code: "(define a 1)\n(define b 2)" },
      { blockIndex: 1, code: "" },
    ]);

    expect(updated).toBe(
      [
        "# CRLF Doc",
        "",
        "```forma",
        "(define a 1)",
        "(define b 2)",
        "```",
        "",
        "```forma",
        "```",
        "",
      ].join("\r\n"),
    );
  });

  it("throws RangeError on out-of-range or duplicate blockIndex", () => {
    const md = "```forma\n(define x 1)\n```\n";
    expect(() => spliceMarkdownBlocks(md, [{ blockIndex: 1, code: "(define x 2)" }])).toThrow(RangeError);
    expect(() =>
      spliceMarkdownBlocks(md, [
        { blockIndex: 0, code: "(define x 2)" },
        { blockIndex: 0, code: "(define x 3)" },
      ]),
    ).toThrow(RangeError);
  });
});

describe("Literate Markdown module loading and diagnostic remapping", () => {
  it("resolves, typechecks, and evaluates .md and .forma.md modules alongside .lisp modules", async () => {
    const mathMd = [
      "# Math Utilities",
      "",
      "Exports pure numeric helpers.",
      "",
      "```forma",
      "(export double square)",
      "(: double (-> Int Int))",
      "(define double [x] (* x 2))",
      "```",
      "",
      "Ignored snippet:",
      "",
      "```forma ignore",
      '(define broken (+ 1 "no"))',
      "```",
      "",
      "## Squaring",
      "",
      "~~~lisp",
      "(: square (-> Int Int))",
      "(define square [x] (* x x))",
      "~~~",
      "",
    ].join("\n");

    const domainFormaMd = [
      "# Domain Calculations",
      "",
      "```forma",
      '(import "./math.md" [double square])',
      "(export compute)",
      "(: compute (-> Int Int))",
      "(define compute [n] (+ (double n) (square n)))",
      "```",
      "",
    ].join("\n");

    const mainLisp = [
      '(import "./domain.forma.md" [compute])',
      "(export answer)",
      "(define answer (compute 5))",
      "answer",
    ].join("\n");

    const sources = [
      { id: "math.md", source: mathMd },
      { id: "domain.forma.md", source: domainFormaMd },
      { id: "main.lisp", source: mainLisp },
    ];
    const resolver = sourceModuleResolver(sources);

    // Sibling discovery includes .md and .forma.md files
    expect(resolver.listSiblings?.("main.lisp")).toEqual(["./domain.forma.md", "./math.md"]);

    const graph = resolveModuleGraph({ id: "main.lisp", source: mainLisp }, resolver);
    const checked = checkModuleGraph(graph);
    expect(checked.ok).toBe(true);
    expect(checked.diagnostics).toEqual([]);

    const runtime = new ModuleRuntime();
    const { result } = await runtime.evaluate(graph);
    expect(result.value).toBe(35);
  });

  it("remaps typecheck diagnostics inside multi-block .md modules to exact Markdown line:col", () => {
    const brokenMd = [
      "# Broken Module",
      "",
      "First block is fine.",
      "",
      "```forma",
      "(export bad)",
      "(define base 10)",
      "```",
      "",
      "Second block introduces a type mismatch on line 12:",
      "",
      "```forma",
      '(define bad (+ base "not-an-int"))',
      "```",
      "",
    ].join("\n");

    const resolver = sourceModuleResolver([{ id: "broken.md", source: brokenMd }]);
    const graph = resolveModuleGraph({ id: "broken.md", source: brokenMd }, resolver);
    const checked = checkModuleGraph(graph);

    expect(checked.ok).toBe(false);
    expect(checked.diagnostics.length).toBeGreaterThan(0);

    const diag = checked.diagnostics[0]!;
    expect(diag.span?.sourceId).toBe("broken.md");
    expect(diag.span?.startLine).toBe(13);
    expect(diag.span?.startColumn).toBe(21);
    expect(diag.span?.endLine).toBe(13);
    expect(diag.span?.endColumn).toBe(33);
    expect(brokenMd.slice(diag.span!.startOffset, diag.span!.endOffset)).toBe('"not-an-int"');
  });

  it("remaps syntax errors inside .md modules to exact Markdown coordinates", () => {
    const syntaxErrMd = [
      "# Syntax Error",
      "",
      "```forma",
      "(define a 1)",
      "```",
      "",
      "```forma",
      "(define b (+ 1 2)",
      "```",
    ].join("\n");

    const resolver = sourceModuleResolver([{ id: "bad.md", source: syntaxErrMd }]);
    let caught: unknown;
    try {
      resolveModuleGraph({ id: "bad.md", source: syntaxErrMd }, resolver);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ModuleError);
    const modErr = caught as ModuleError;
    expect(modErr.diagnostic.code).toBe("read/syntax");
    expect(modErr.diagnostic.span?.sourceId).toBe("bad.md");
    expect(modErr.diagnostic.span?.startLine).toBe(8);
  });
});
