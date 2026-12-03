import { describe, expect, test } from "vitest";
import { TextDocument } from "vscode-languageserver-textdocument";

import {
  FormaWorkspace,
  formatDocument,
  getCompletions,
  getDefinition,
  getDiagnostics,
  getHover,
} from "../src/index.js";

const mdUri = "file:///workspace/spec.md";

async function setupMarkdown(markdown: string, uri = mdUri) {
  const workspace = new FormaWorkspace();
  const document = TextDocument.create(uri, "markdown", 1, markdown);
  await workspace.update(document);
  return { workspace, document };
}

describe("Literate Markdown LSP support", () => {
  test("maps diagnostics in multi-block .md files to exact Markdown line/character and ignores prose and non-Forma fences", async () => {
    // 0-based LSP lines:
    // 0: ---
    // 1: title: Spec
    // 2: ---
    // 3:
    // 4: # Spec
    // 5:
    // 6: ```json
    // 7: {"not": "forma"}
    // 8: ```
    // 9:
    // 10: ```forma
    // 11: (: double (-> Int Int))
    // 12: (define double [x] (* x 2))
    // 13: ```
    // 14:
    // 15: ```forma ignore
    // 16: (+ 1 "ignored-error")
    // 17: ```
    // 18:
    // 19: ```forma
    // 20: (define bad (+ 1 "nope"))
    // 21: ```
    const markdown = [
      "---",
      "title: Spec",
      "---",
      "",
      "# Spec",
      "",
      "```json",
      '{"not": "forma"}',
      "```",
      "",
      "```forma",
      "(: double (-> Int Int))",
      "(define double [x] (* x 2))",
      "```",
      "",
      "```forma ignore",
      '(+ 1 "ignored-error")',
      "```",
      "",
      "```forma",
      '(define bad (+ 1 "nope"))',
      "```",
      "",
    ].join("\n");

    const { workspace, document } = await setupMarkdown(markdown);
    const published = getDiagnostics(workspace, document);
    expect(published.uri).toBe(mdUri);
    expect(published.diagnostics).toHaveLength(1);
    const diag = published.diagnostics[0]!;
    expect(diag.range.start.line).toBe(20);
    // `"nope"` starts at 0-based character 17 on line 20: `(define bad (+ 1 "nope"))`
    expect(diag.range.start.character).toBe(17);
    expect(diag.range.end.line).toBe(20);
    expect(diag.range.end.character).toBe(23);
  });

  test("returns hover with exact Markdown range inside Forma fences and null in prose or non-Forma fences", async () => {
    // 0: # Math
    // 1:
    // 2: Prose mentioning double.
    // 3:
    // 4: ```json
    // 5: {"double": 2}
    // 6: ```
    // 7:
    // 8: ```forma
    // 9: (: double (-> Int Int))
    // 10: (define double [x] (* x 2))
    // 11: ```
    // 12:
    // 13: ```forma
    // 14: (double 21)
    // 15: ```
    const markdown = [
      "# Math",
      "",
      "Prose mentioning double.",
      "",
      "```json",
      '{"double": 2}',
      "```",
      "",
      "```forma",
      "(: double (-> Int Int))",
      "(define double [x] (* x 2))",
      "```",
      "",
      "```forma",
      "(double 21)",
      "```",
      "",
    ].join("\n");

    const { workspace, document } = await setupMarkdown(markdown);
    expect(getDiagnostics(workspace, document).diagnostics).toEqual([]);

    // Hover in prose -> null
    expect(
      getHover(workspace, document, {
        textDocument: { uri: mdUri },
        position: { line: 2, character: 18 },
      }),
    ).toBeNull();

    // Hover in json fence -> null
    expect(
      getHover(workspace, document, {
        textDocument: { uri: mdUri },
        position: { line: 5, character: 3 },
      }),
    ).toBeNull();

    // Hover on `double` call on line 14, char 2 -> returns type & exact Markdown range
    const hover = getHover(workspace, document, {
      textDocument: { uri: mdUri },
      position: { line: 14, character: 2 },
    });
    expect(hover).not.toBeNull();
    expect(hover!.range).toEqual({
      start: { line: 14, character: 1 },
      end: { line: 14, character: 7 },
    });
    expect(typeof hover!.contents === "object" && "value" in hover!.contents ? hover!.contents.value : "").toContain(
      "Int -> Int",
    );

    // Go-to-definition from block 2 -> points to `double` in block 1 (line 10)
    const def = getDefinition(workspace, document, {
      textDocument: { uri: mdUri },
      position: { line: 14, character: 2 },
    });
    expect(def).not.toBeNull();
    expect(def!.uri).toBe(mdUri);
    expect(def!.range.start.line).toBe(10);

    // Completions in prose -> empty; inside Forma block -> includes `double`
    expect(
      getCompletions(workspace, document, {
        textDocument: { uri: mdUri },
        position: { line: 2, character: 5 },
      }).items,
    ).toEqual([]);
    const completions = getCompletions(workspace, document, {
      textDocument: { uri: mdUri },
      position: { line: 14, character: 4 },
    });
    expect(completions.items.some((item) => item.label === "double")).toBe(true);
  });

  test("formats only fenced Forma blocks in .md documents without touching surrounding prose", async () => {
    const markdown = [
      "# Heading",
      "",
      "Keep  these   double  spaces.",
      "",
      "```forma",
      "(+   1    2)",
      "```",
      "",
      "```ts",
      "const   x   =   1;",
      "```",
      "",
    ].join("\n");

    const { workspace, document } = await setupMarkdown(markdown);
    const edits = formatDocument(workspace, document);
    expect(edits).toHaveLength(1);
    const formatted = TextDocument.applyEdits(document, edits);
    expect(formatted).toContain("(+ 1 2)");
    expect(formatted).toContain("Keep  these   double  spaces.");
    expect(formatted).toContain("const   x   =   1;");
  });

  test("returns zero diagnostics for prose-only .md files with no Forma fences", async () => {
    const { workspace, document } = await setupMarkdown("# Just Docs\n\nNothing to check here.\n");
    expect(getDiagnostics(workspace, document).diagnostics).toEqual([]);
  });
});
